"""Slurm: the user's jobs, fair share and partitions, when the system has Slurm.

Only read-only Slurm commands run here, as the managed user, in a background
thread, so a slow ``slurmctld`` never delays a heartbeat. The heartbeat sends
the latest result. The queries are spaced out so the controller sees no more
load than a user who runs ``squeue`` now and then:

* ``squeue -u USER`` every 30 s (the jobs, like ``squeue | grep $USER``),
* ``sshare -U -u USER`` and ``sinfo`` every 2 min (fair share, partitions),
* ``sacct -u USER`` every 5 min (jobs that ended in the last 24 h),
* ``scontrol show config`` once an hour (cluster name, fair-share decay),
* ``sacct -u USER`` over the decay window every 10 min, to estimate which
  jobs make up the user's decayed usage (what pushes fair share down).

The dashboard can ask for a refresh right away.
"""

from __future__ import annotations

import logging
import math
import os
import re
import subprocess
import threading
import time
from datetime import datetime
from typing import Callable, Optional

log = logging.getLogger("syshealth")

JOBS_EVERY = 30.0
SHARE_EVERY = 120.0
SACCT_EVERY = 300.0
CONFIG_EVERY = 3600.0
USAGE_EVERY = 600.0
USAGE_MAX_DAYS = 28.0       # sacct look-back for the usage breakdown (4 half-lives, at most this)
USAGE_GROUPS = 25
DETECT_EVERY = 600.0
MAX_JOBS = 500
MAX_RECENT = 100
SEARCH_DIRS = ("/usr/bin", "/usr/local/bin", "/opt/slurm/bin", "/usr/local/slurm/bin", "/opt/slurm/current/bin",
               "/cm/shared/apps/slurm/current/bin", "/run/current-system/sw/bin")

# squeue: the job name goes last because it may contain the separator.
SQUEUE_FIELDS = ("id", "partition", "state", "state_long", "elapsed", "limit", "nodes", "cpus", "start", "end",
                 "submit", "tres", "priority", "where", "name")
SQUEUE_FORMAT = "|".join(("%i", "%P", "%t", "%T", "%M", "%l", "%D", "%C", "%S", "%e", "%V", "%b", "%Q", "%R", "%j"))
SACCT_FIELDS = ("JobID", "Partition", "State", "ExitCode", "Elapsed", "Start", "End", "AllocCPUS", "NodeList",
                "JobName")
USAGE_FIELDS = ("JobID", "Partition", "State", "Start", "End", "AllocCPUS", "AllocTRES", "JobName")
SSHARE_FIELDS = ("Account", "User", "RawShares", "NormShares", "RawUsage", "EffectvUsage", "FairShare")

Runner = Callable[..., subprocess.CompletedProcess]


class Slurm:
    def __init__(self, user: str, run: Runner, login_path: Optional[Callable[[], str]] = None):
        """``run(args, timeout=...)`` runs a command as the user; ``login_path()`` returns the
        PATH of a login shell, to find Slurm when it lives in a module or a site directory."""
        self.user = user
        self._run = run
        self._login_path = login_path
        self._bin: Optional[str] = None
        self._detected_at = 0.0
        self._due: dict[str, float] = {}
        self._data: dict = {}
        self._lock = threading.Lock()
        self._busy = False

    # ------------------------------------------------------------ detection
    def find(self) -> Optional[str]:
        """The directory that holds ``squeue``, or None when there is no Slurm here."""
        now = time.time()
        if self._bin or now - self._detected_at < DETECT_EVERY:
            return self._bin
        self._detected_at = now
        dirs = [p for p in (os.environ.get("PATH") or "").split(os.pathsep) if p] + list(SEARCH_DIRS)
        found = _find_in(dirs, "squeue")
        if not found and self._login_path:
            try:
                found = _find_in(self._login_path().split(os.pathsep), "squeue")
            except Exception as e:  # a broken login shell is not our problem
                log.debug("login PATH lookup failed: %s", e)
        self._bin = os.path.dirname(found) if found else None
        if self._bin:
            log.info("Slurm found in %s", self._bin)
        return self._bin

    # -------------------------------------------------------------- queries
    def _cmd(self, name: str, *args: str, timeout: float = 20) -> Optional[str]:
        try:
            r = self._run([os.path.join(self._bin or "", name), *args], timeout=timeout)
        except (OSError, subprocess.SubprocessError) as e:
            self._error(name, str(e))
            return None
        if r.returncode != 0:
            self._error(name, (r.stderr or r.stdout or f"exit code {r.returncode}").strip().splitlines()[-1:])
            return None
        return r.stdout or ""

    def _error(self, name: str, msg) -> None:
        if isinstance(msg, list):
            msg = msg[0] if msg else ""
        with self._lock:
            self._data.setdefault("errors", {})[name] = str(msg)[:300]

    def _ok(self, name: str) -> None:
        with self._lock:
            (self._data.get("errors") or {}).pop(name, None)

    def jobs(self) -> Optional[list[dict]]:
        out = self._cmd("squeue", "-h", "-u", self.user, "-o", SQUEUE_FORMAT)
        return None if out is None else parse_squeue(out)

    def fairshare(self) -> Optional[list[dict]]:
        out = self._cmd("sshare", "-n", "-P", "-U", "-u", self.user, "-o", ",".join(SSHARE_FIELDS))
        return None if out is None else parse_sshare(out, self.user)

    def partitions(self) -> Optional[list[dict]]:
        out = self._cmd("sinfo", "-h", "-o", "%P|%a|%l|%F|%C|%G")
        return None if out is None else parse_sinfo(out)

    def recent(self) -> Optional[list[dict]]:
        since = datetime.fromtimestamp(time.time() - 86400).strftime("%Y-%m-%dT%H:%M:%S")
        out = self._cmd("sacct", "-u", self.user, "-X", "-n", "-P", "-S", since, "-s",
                        "CD,F,TO,CA,NF,OOM,PR,BF,DL", "-o", ",".join(SACCT_FIELDS), timeout=30)
        return None if out is None else parse_sacct(out)

    def cluster_name(self) -> Optional[str]:
        out = self._cmd("scontrol", "show", "config")
        if out is None:
            return None
        cfg = parse_config(out)
        with self._lock:
            self._data["priority"] = {"half_life": cfg.get("half_life"), "type": cfg.get("type"),
                                      "flags": cfg.get("flags")}
        return cfg.get("cluster")

    def usage(self) -> Optional[dict]:
        """Each job's part of the user's decayed usage, grouped by job (array tasks together)."""
        hl = (self._data.get("priority") or {}).get("half_life")
        days = USAGE_MAX_DAYS if not hl else min(USAGE_MAX_DAYS, 4 * hl / 86400)
        now = time.time()
        since = datetime.fromtimestamp(now - days * 86400).strftime("%Y-%m-%dT%H:%M:%S")
        out = self._cmd("sacct", "-u", self.user, "-X", "-n", "-P", "-S", since, "-E", "now",
                        "-o", ",".join(USAGE_FIELDS), timeout=60)
        if out is None:
            return None
        return usage_breakdown(out, now, hl, days)

    # --------------------------------------------------------------- refresh
    def refresh(self, force: bool = False) -> None:
        """Run the queries that are due (all of them with ``force``)."""
        if not self.find():
            return
        now = time.time()
        plan = (("cluster", CONFIG_EVERY, self.cluster_name), ("jobs", JOBS_EVERY, self.jobs),
                ("fairshare", SHARE_EVERY, self.fairshare), ("partitions", SHARE_EVERY, self.partitions),
                ("recent", SACCT_EVERY, self.recent), ("usage", USAGE_EVERY, self.usage))
        for key, every, fn in plan:
            if not force and now - self._due.get(key, 0) < every:
                continue
            # sacct without accounting fails every time: try it once an hour then
            failed_before = key in (self._data.get("errors") or {})
            if key in ("recent", "usage") and failed_before and not force and now - self._due.get(key, 0) < CONFIG_EVERY:
                continue
            self._due[key] = now
            value = fn()
            name = {"cluster": "scontrol", "jobs": "squeue", "fairshare": "sshare",
                    "partitions": "sinfo", "recent": "sacct", "usage": "sacct"}[key]
            if value is None:
                continue
            self._ok(name)
            with self._lock:
                self._data[key] = value
                self._data[key + "_at"] = time.time()

    def report(self) -> Optional[dict]:
        """The latest data for the heartbeat (None without Slurm). Starts a refresh when one is due."""
        if not self.find():
            return None
        with self._lock:
            if not self._busy:
                self._busy = True
                threading.Thread(target=self._refresh_bg, daemon=True, name="slurm").start()
            d = dict(self._data)
        d["bin"] = self._bin
        d["user"] = self.user
        jobs = d.get("jobs")
        if jobs is not None and len(jobs) > MAX_JOBS:
            d["jobs"] = jobs[:MAX_JOBS]
            d["jobs_truncated"] = len(jobs)
        return d

    def _refresh_bg(self) -> None:
        try:
            self.refresh()
        except Exception as e:  # never let Slurm kill the client
            log.warning("slurm refresh failed: %s", e)
        finally:
            self._busy = False


# ------------------------------------------------------------------ parsing
def _find_in(dirs, name: str) -> Optional[str]:
    for d in dirs:
        cand = os.path.join(d, name)
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None


def duration(s: str) -> Optional[int]:
    """Slurm durations: ``MM:SS``, ``HH:MM:SS``, ``D-HH[:MM[:SS]]``. None for UNLIMITED / INVALID."""
    s = (s or "").strip()
    if not s or not s[0].isdigit():
        return None
    days = 0
    if "-" in s:
        d, s = s.split("-", 1)
        days = int(d)
        parts = [int(x) for x in s.split(":")]
        parts += [0] * (3 - len(parts))  # D-HH, D-HH:MM
    else:
        parts = [int(x) for x in s.split(":")]
        parts = [0] * (3 - len(parts)) + parts  # MM:SS, SS
    h, m, sec = parts[:3]
    return days * 86400 + h * 3600 + m * 60 + sec


def timestamp(s: str) -> Optional[float]:
    """A Slurm time (local time of the cluster, ``2026-12-19T14:22:05``) as epoch seconds."""
    s = (s or "").strip()
    if not s or not s[0].isdigit():
        return None
    try:
        return datetime.strptime(s, "%Y-%m-%dT%H:%M:%S").timestamp()
    except ValueError:
        return None


def _int(s: str) -> Optional[int]:
    try:
        return int(s)
    except (TypeError, ValueError):
        return None


def _float(s: str) -> Optional[float]:
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


def parse_squeue(out: str) -> list[dict]:
    jobs = []
    for line in out.splitlines():
        if not line.strip():
            continue
        parts = line.split("|", len(SQUEUE_FIELDS) - 1)
        if len(parts) < len(SQUEUE_FIELDS):
            continue
        r = dict(zip(SQUEUE_FIELDS, (p.strip() for p in parts)))
        where = r.pop("where")
        pending = where.startswith("(") and where.endswith(")")
        jobs.append({
            "id": r["id"], "name": r["name"], "partition": r["partition"],
            "state": r["state"], "state_long": r["state_long"],
            "elapsed": duration(r["elapsed"]), "limit": duration(r["limit"]), "limit_raw": r["limit"],
            "nodes": _int(r["nodes"]), "cpus": _int(r["cpus"]),
            "start": timestamp(r["start"]), "end": timestamp(r["end"]), "submit": timestamp(r["submit"]),
            "tres": "" if r["tres"] in ("N/A", "(null)") else r["tres"],
            "priority": _float(r["priority"]),
            "reason": where[1:-1] if pending else None,
            "nodelist": None if pending else where,
            "array_tasks": _array_count(r["id"]),
        })
    return jobs


def _array_count(job_id: str) -> int:
    """How many tasks a pending array line like ``5507422_[23-29,31%4]`` stands for (1 otherwise)."""
    m = re.search(r"_\[([^\]]+)\]", job_id)
    if not m:
        return 1
    n = 0
    for part in m.group(1).split("%")[0].split(","):
        part = part.split(":")[0]  # step syntax 1-9:2 counts as the range
        if "-" in part:
            a, b = part.split("-", 1)
            if a.isdigit() and b.isdigit():
                n += int(b) - int(a) + 1
        elif part.isdigit():
            n += 1
    return max(n, 1)


def parse_sshare(out: str, user: str) -> list[dict]:
    rows = []
    for line in out.splitlines():
        parts = [p.strip() for p in line.split("|")]
        if len(parts) < len(SSHARE_FIELDS):
            continue
        r = dict(zip(SSHARE_FIELDS, parts))
        if r["User"] != user:
            continue
        rows.append({"account": r["Account"], "raw_shares": _float(r["RawShares"]),
                     "norm_shares": _float(r["NormShares"]), "raw_usage": _float(r["RawUsage"]),
                     "effective_usage": _float(r["EffectvUsage"]), "fairshare": _float(r["FairShare"])})
    return rows


def _split4(s: str) -> list[int]:
    v = [_int(x) or 0 for x in s.split("/")]
    return (v + [0, 0, 0, 0])[:4]


def parse_sinfo(out: str) -> list[dict]:
    parts_by: dict[str, dict] = {}
    for line in out.splitlines():
        f = [p.strip() for p in line.split("|")]
        if len(f) < 6:
            continue
        name, avail, limit, nodes, cpus, gres = f[:6]
        default = name.endswith("*")
        name = name.rstrip("*")
        p = parts_by.setdefault(name, {"name": name, "default": default, "avail": avail, "limit": duration(limit),
                                       "limit_raw": limit, "nodes": [0, 0, 0, 0], "cpus": [0, 0, 0, 0], "gres": []})
        p["nodes"] = [a + b for a, b in zip(p["nodes"], _split4(nodes))]
        p["cpus"] = [a + b for a, b in zip(p["cpus"], _split4(cpus))]
        if gres and gres != "(null)" and gres not in p["gres"]:
            p["gres"].append(gres)
    return list(parts_by.values())


def parse_sacct(out: str) -> list[dict]:
    rows = []
    for line in out.splitlines():
        parts = line.split("|", len(SACCT_FIELDS) - 1)
        if len(parts) < len(SACCT_FIELDS):
            continue
        r = dict(zip(SACCT_FIELDS, (p.strip() for p in parts)))
        rows.append({"id": r["JobID"], "name": r["JobName"], "partition": r["Partition"],
                     "state": r["State"].split()[0] if r["State"] else "", "exit_code": r["ExitCode"],
                     "elapsed": duration(r["Elapsed"]), "start": timestamp(r["Start"]), "end": timestamp(r["End"]),
                     "cpus": _int(r["AllocCPUS"]), "nodelist": r["NodeList"]})
    rows.sort(key=lambda r: r["end"] or 0, reverse=True)
    return rows[:MAX_RECENT]


def parse_config(out: str) -> dict:
    """ClusterName, PriorityDecayHalfLife (seconds, None when 0 = no decay), PriorityType and PriorityFlags."""
    vals = {}
    for line in out.splitlines():
        k, sep, v = line.partition("=")
        if sep:
            vals[k.strip()] = v.strip()
    hl = duration(vals.get("PriorityDecayHalfLife", ""))
    return {"cluster": vals.get("ClusterName") or None, "half_life": hl or None,
            "type": vals.get("PriorityType") or None, "flags": vals.get("PriorityFlags") or None}


_BILLING_RE = re.compile(r"(?:^|,)billing=(\d+(?:\.\d+)?)")


def usage_breakdown(out: str, now: float, half_life: Optional[float], days: float) -> dict:
    """Estimate each job's part of the decayed usage behind fair share.

    Slurm adds billing x seconds to a user's usage while a job runs and halves
    all usage every ``half_life``. So a job that ran from s to e (e = now if it
    still runs) with billing b now accounts for
    b * integral_s^e 2^(-(now - t) / half_life) dt. Without a half-life there is no decay.
    """
    lam = math.log(2) / half_life if half_life else 0.0
    groups: dict[str, dict] = {}
    for line in out.splitlines():
        parts = line.split("|", len(USAGE_FIELDS) - 1)
        if len(parts) < len(USAGE_FIELDS):
            continue
        r = dict(zip(USAGE_FIELDS, (p.strip() for p in parts)))
        start = timestamp(r["Start"])
        if not start or start > now:
            continue
        running = r["State"].startswith("RUNNING")
        end = now if running else timestamp(r["End"])
        if not end or end <= start:
            continue
        m = _BILLING_RE.search(r["AllocTRES"])
        billing = float(m.group(1)) if m else float(_int(r["AllocCPUS"]) or 0)
        if billing <= 0:
            continue
        if lam:
            used = billing / lam * (math.exp(-lam * (now - end)) - math.exp(-lam * (now - start)))
        else:
            used = billing * (end - start)
        gid = re.split(r"[_+.]", r["JobID"], maxsplit=1)[0]
        g = groups.setdefault(gid, {"id": gid, "name": r["JobName"], "partition": r["Partition"], "tasks": 0,
                                    "running": 0, "rate": 0.0, "usage": 0.0, "billing_seconds": 0.0,
                                    "last_end": 0.0})
        g["tasks"] += 1
        g["usage"] += used
        g["billing_seconds"] += billing * (end - start)
        g["last_end"] = max(g["last_end"], end)
        if running:
            g["running"] += 1
            g["rate"] += billing
    ranked = sorted(groups.values(), key=lambda g: g["usage"], reverse=True)
    total = sum(g["usage"] for g in ranked)
    top, rest = ranked[:USAGE_GROUPS], ranked[USAGE_GROUPS:]
    other = None
    if rest:
        other = {"jobs": len(rest), "tasks": sum(g["tasks"] for g in rest), "usage": sum(g["usage"] for g in rest),
                 "rate": sum(g["rate"] for g in rest), "running": sum(g["running"] for g in rest)}
    return {"at": now, "half_life": half_life, "days": days, "total": total,
            "rate": sum(g["rate"] for g in ranked), "groups": top, "other": other}
