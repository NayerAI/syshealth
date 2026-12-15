"""Collect the system state sent with every heartbeat.

Besides the usual CPU / memory / disk numbers this collects what is needed to
spot the two problems seen on the agent VMs:

* file-descriptor exhaustion: per-process open fds vs. the ``RLIMIT_NOFILE``
  soft/hard limit (what ``ls /proc/<pid>/fd | wc -l`` and
  ``/proc/<pid>/limits`` show), plus the kernel-wide ``file-nr``;
* disk I/O contention: per-device throughput, IOPS, ``%util`` and ``await``
  (like ``iostat -x``), per-process I/O rates (like ``iotop -o``), ZFS pool
  I/O (like ``zpool iostat``) and the ARC hit rate (like ``arcstat``).
"""

from __future__ import annotations

import os
import platform
import re
import shutil
import socket
import subprocess
import time
from pathlib import Path

import psutil

TOP_N = 15
_SKIP_FS = {
    "tmpfs", "devtmpfs", "squashfs", "overlay", "proc", "sysfs", "cgroup", "cgroup2",
    "devpts", "mqueue", "debugfs", "tracefs", "securityfs", "pstore", "bpf", "autofs",
    "fusectl", "configfs", "hugetlbfs", "efivarfs", "binfmt_misc", "nsfs", "ramfs",
}
_DISK_RE = re.compile(r"^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+|md\d+|dm-\d+|zd\d+)$")


def _read(path: str) -> str | None:
    try:
        return Path(path).read_text()
    except OSError:
        return None


def _short_cmd(proc_info: dict) -> str:
    cmd = proc_info.get("cmdline") or []
    text = " ".join(cmd) if cmd else (proc_info.get("name") or "")
    return text[:300]


class Collector:
    """Keeps the previous counters so rates are computed between heartbeats."""

    def __init__(self) -> None:
        self._last_t: float | None = None
        self._last_disk: dict | None = None
        self._last_proc_io: dict[int, tuple[int, int]] = {}
        self._last_arc: dict | None = None
        psutil.cpu_percent(interval=None)
        psutil.cpu_percent(interval=None, percpu=True)
        psutil.cpu_times_percent(interval=None)

    # ------------------------------------------------------------------ basics
    def _basics(self) -> dict:
        vm = psutil.virtual_memory()
        sw = psutil.swap_memory()
        ctp = psutil.cpu_times_percent(interval=None)
        try:
            load = list(os.getloadavg())
        except OSError:
            load = [0.0, 0.0, 0.0]
        ips = []
        for ifname, addrs in psutil.net_if_addrs().items():
            if ifname == "lo":
                continue
            for a in addrs:
                if a.family == socket.AF_INET and not a.address.startswith("127."):
                    ips.append(a.address)
        disks = []
        seen_dev = set()
        for p in psutil.disk_partitions(all=False):
            if p.fstype in _SKIP_FS or p.mountpoint.startswith(("/snap", "/boot/efi")):
                continue
            key = (p.device, p.fstype)
            if key in seen_dev and p.fstype != "zfs":
                continue
            seen_dev.add(key)
            try:
                u = psutil.disk_usage(p.mountpoint)
            except OSError:
                continue
            if u.total == 0:
                continue
            disks.append({
                "mount": p.mountpoint, "device": p.device, "fstype": p.fstype,
                "total": u.total, "used": u.used, "free": u.free, "percent": u.percent,
            })
        return {
            "hostname": socket.gethostname(),
            "os": _os_name(),
            "kernel": platform.release(),
            "boot_time": psutil.boot_time(),
            "ips": ips,
            "cpu": {
                "percent": psutil.cpu_percent(interval=None),
                "per_cpu": psutil.cpu_percent(interval=None, percpu=True),
                "count": psutil.cpu_count() or 0,
                "load": load,
                "iowait": getattr(ctp, "iowait", 0.0),
                "steal": getattr(ctp, "steal", 0.0),
            },
            "memory": {
                "total": vm.total, "used": vm.total - vm.available, "available": vm.available,
                "percent": vm.percent, "cached": getattr(vm, "cached", 0),
                "swap_total": sw.total, "swap_used": sw.used, "swap_percent": sw.percent,
            },
            "disks": disks,
        }

    # --------------------------------------------------------------- disk I/O
    def _disk_io(self, dt: float | None) -> list[dict]:
        try:
            cur = psutil.disk_io_counters(perdisk=True) or {}
        except Exception:
            cur = {}
        cur = {k: v for k, v in cur.items() if _DISK_RE.match(k)}
        out = []
        if self._last_disk is not None and dt and dt > 0:
            for dev, c in cur.items():
                p = self._last_disk.get(dev)
                if not p:
                    continue
                dr, dw = c.read_count - p.read_count, c.write_count - p.write_count
                rt, wt = c.read_time - p.read_time, c.write_time - p.write_time
                busy = getattr(c, "busy_time", 0) - getattr(p, "busy_time", 0)
                ops = dr + dw
                out.append({
                    "device": dev,
                    "read_bps": max(0, c.read_bytes - p.read_bytes) / dt,
                    "write_bps": max(0, c.write_bytes - p.write_bytes) / dt,
                    "read_iops": max(0, dr) / dt,
                    "write_iops": max(0, dw) / dt,
                    "util": min(100.0, max(0.0, busy / (dt * 1000) * 100)),
                    "await_ms": (rt + wt) / ops if ops > 0 else 0.0,
                    "r_await_ms": rt / dr if dr > 0 else 0.0,
                    "w_await_ms": wt / dw if dw > 0 else 0.0,
                })
        self._last_disk = cur
        out.sort(key=lambda d: d["util"], reverse=True)
        return out

    # ------------------------------------------------- open files & proc I/O
    def _processes(self, dt: float | None) -> tuple[dict, list[dict]]:
        fr = _read("/proc/sys/fs/file-nr")
        sys_files = None
        if fr:
            parts = fr.split()
            if len(parts) >= 3:
                sys_files = {"allocated": int(parts[0]), "max": int(parts[2])}
        rows, io_rows = [], []
        denied = scanned = 0
        cur_io: dict[int, tuple[int, int]] = {}
        for proc in psutil.process_iter(["pid", "name", "username", "cmdline"]):
            info = proc.info
            pid = info["pid"]
            scanned += 1
            try:
                nfds = proc.num_fds()
            except (psutil.AccessDenied, psutil.ZombieProcess):
                denied += 1
                nfds = None
            except psutil.NoSuchProcess:
                continue
            if nfds is not None:
                try:
                    soft, hard = proc.rlimit(psutil.RLIMIT_NOFILE)
                except (psutil.Error, OSError, AttributeError):
                    soft, hard = _limits_from_proc(pid)
                if soft is not None and soft >= 0:
                    rows.append({
                        "pid": pid, "name": info.get("name") or "", "user": info.get("username") or "",
                        "cmd": _short_cmd(info), "fds": nfds, "soft": soft, "hard": hard,
                        "percent": (nfds / soft * 100) if soft and soft > 0 else 0.0,
                    })
            try:
                ioc = proc.io_counters()
                cur_io[pid] = (ioc.read_bytes, ioc.write_bytes)
                prev = self._last_proc_io.get(pid)
                if prev and dt and dt > 0:
                    r = max(0, ioc.read_bytes - prev[0]) / dt
                    w = max(0, ioc.write_bytes - prev[1]) / dt
                    if r + w > 0:
                        io_rows.append({
                            "pid": pid, "name": info.get("name") or "", "user": info.get("username") or "",
                            "cmd": _short_cmd(info), "read_bps": r, "write_bps": w,
                        })
            except (psutil.Error, OSError, AttributeError):
                pass
        self._last_proc_io = cur_io
        by_fds = sorted(rows, key=lambda r: r["fds"], reverse=True)[:TOP_N]
        by_pct = sorted(rows, key=lambda r: r["percent"], reverse=True)[:TOP_N]
        merged: dict[int, dict] = {r["pid"]: r for r in by_fds + by_pct}
        procs = sorted(merged.values(), key=lambda r: r["percent"], reverse=True)
        io_rows.sort(key=lambda r: r["read_bps"] + r["write_bps"], reverse=True)
        files = {
            "system": sys_files,
            "processes": procs,
            "scanned": scanned,
            "permission_denied": denied,
            "total_fds": sum(r["fds"] for r in rows),
        }
        return files, io_rows[:TOP_N]

    # -------------------------------------------------------------------- ZFS
    def _zfs(self, dt: float | None) -> dict | None:
        raw = _read("/proc/spl/kstat/zfs/arcstats")
        if raw is None and not shutil.which("zpool"):
            return None
        result: dict = {"arc": None, "pools": []}
        if raw:
            stats: dict[str, int] = {}
            for ln in raw.splitlines()[2:]:
                parts = ln.split()
                if len(parts) == 3:
                    try:
                        stats[parts[0]] = int(parts[2])
                    except ValueError:
                        pass
            arc = {
                "size": stats.get("size", 0), "target": stats.get("c", 0),
                "max": stats.get("c_max", 0), "min": stats.get("c_min", 0), "hits": stats.get("hits", 0),
                "misses": stats.get("misses", 0),
                "l2_size": stats.get("l2_size", 0),
            }
            total = arc["hits"] + arc["misses"]
            arc["hit_rate_total"] = arc["hits"] / total * 100 if total else None
            arc["hit_rate"] = arc["hit_rate_total"]
            arc["reads_per_s"] = None
            dmh, dmm = stats.get("demand_data_hits", 0), stats.get("demand_data_misses", 0)
            if self._last_arc and dt:
                dh = arc["hits"] - self._last_arc["hits"]
                dm = arc["misses"] - self._last_arc["misses"]
                if dh + dm > 0:
                    arc["hit_rate"] = dh / (dh + dm) * 100
                arc["reads_per_s"] = max(0, dh + dm) / dt
                ddh = dmh - self._last_arc["dmh"]
                ddm = dmm - self._last_arc["dmm"]
                arc["demand_hit_rate"] = ddh / (ddh + ddm) * 100 if ddh + ddm > 0 else None
            self._last_arc = {"hits": arc["hits"], "misses": arc["misses"], "dmh": dmh, "dmm": dmm}
            result["arc"] = arc
        if shutil.which("zpool"):
            result["pools"] = _zpool_stats()
        return result

    def collect(self) -> dict:
        now = time.time()
        dt = now - self._last_t if self._last_t else None
        data = self._basics()
        data["disk_io"] = self._disk_io(dt)
        data["files"], data["proc_io"] = self._processes(dt)
        data["zfs"] = self._zfs(dt)
        _discount_arc(data["memory"], data["zfs"])
        data["ts"] = now
        data["interval"] = dt
        self._last_t = now
        return data


def _discount_arc(mem: dict, zfs: dict | None) -> None:
    """Count the shrinkable part of the ZFS ARC as free, like htop does.

    Linux reports the ARC as used memory (it is not in MemAvailable), so a box
    with a big ARC looks almost full although the ARC gives memory back on demand.
    """
    arc = (zfs or {}).get("arc") or {}
    size = arc.get("size") or 0
    reclaimable = max(0, size - (arc.get("min") or 0))
    mem["arc"] = size
    mem["arc_adjusted"] = True
    if not reclaimable or not mem.get("total"):
        return
    mem["available"] = min(mem["total"], mem["available"] + reclaimable)
    mem["used"] = mem["total"] - mem["available"]
    mem["percent"] = round(mem["used"] / mem["total"] * 100, 1)


def _limits_from_proc(pid: int) -> tuple[int | None, int | None]:
    txt = _read(f"/proc/{pid}/limits")
    if not txt:
        return None, None
    for ln in txt.splitlines():
        if ln.startswith("Max open files"):
            parts = ln.split()
            try:
                soft = -1 if parts[3] == "unlimited" else int(parts[3])
                hard = -1 if parts[4] == "unlimited" else int(parts[4])
                return soft, hard
            except (IndexError, ValueError):
                break
    return None, None


def _os_name() -> str:
    txt = _read("/etc/os-release") or ""
    m = re.search(r'^PRETTY_NAME="?([^"\n]+)"?', txt, re.M)
    return m.group(1) if m else platform.system()


def _zpool_stats() -> list[dict]:
    pools: dict[str, dict] = {}
    try:
        lst = subprocess.run(["zpool", "list", "-Hp", "-o", "name,size,alloc,free,health,frag,cap"],
                             capture_output=True, text=True, timeout=10)
        for ln in lst.stdout.splitlines():
            p = ln.split("\t")
            if len(p) >= 7:
                pools[p[0]] = {
                    "name": p[0], "size": _int(p[1]), "alloc": _int(p[2]), "free": _int(p[3]),
                    "health": p[4], "frag": _int(p[5]), "cap": _int(p[6]),
                }
        # one 1-second sample (-y skips the "since boot" line)
        io = subprocess.run(["zpool", "iostat", "-Hpy", "1", "1"],
                            capture_output=True, text=True, timeout=15)
        for ln in io.stdout.splitlines():
            p = ln.split("\t")
            if len(p) >= 7 and p[0] in pools:
                pools[p[0]].update({
                    "read_ops": _int(p[3]), "write_ops": _int(p[4]),
                    "read_bps": _int(p[5]), "write_bps": _int(p[6]),
                })
    except (OSError, subprocess.SubprocessError):
        pass
    return list(pools.values())


def _int(s: str) -> int | None:
    try:
        return int(s)
    except (TypeError, ValueError):
        return None
