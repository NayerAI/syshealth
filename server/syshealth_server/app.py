"""SysHealth server: agent API + dashboard API + static web UI.

Dashboard routes have no auth of their own (Caddy's basic auth sits in front).
Agent routes additionally require the shared key from ``SYSHEALTH_API``.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import re
import threading
import urllib.error
import urllib.parse
import urllib.request
import secrets
import uuid
import json
import os
import time
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .db import DB

DATA_DIR = Path(os.environ.get("SYSHEALTH_DATA_DIR", "/data"))
# Optional: a key from app.env becomes a ready-made session called "Default".
LEGACY_KEY = os.environ.get("SYSHEALTH_API") or os.environ.get("SYSHEALTH_API_KEY") or ""
INTERVAL = float(os.environ.get("SYSHEALTH_INTERVAL", "15"))
DOWN_AFTER = float(os.environ.get("SYSHEALTH_DOWN_AFTER", str(max(60.0, INTERVAL * 4))))
RETENTION_DAYS = float(os.environ.get("SYSHEALTH_RETENTION_DAYS", "30"))
REDELIVER_AFTER = 120.0
STATIC_DIR = Path(__file__).parent / "static"

db = DB(DATA_DIR / "syshealth.db")
_waiters: dict[str, asyncio.Event] = {}


def _hash(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def _ensure_legacy_session() -> None:
    if not LEGACY_KEY:
        return
    h = _hash(LEGACY_KEY)
    row = db.one("SELECT id FROM sessions WHERE key_hash=?", (h,))
    sid = row["id"] if row else str(uuid.uuid4())
    if not row:
        db.x("INSERT INTO sessions(id, key_hash, name, created) VALUES (?,?,?,?)", (sid, h, "Default", time.time()))
    db.x("UPDATE systems SET session_id=? WHERE session_id IS NULL", (sid,))


_ensure_legacy_session()


@contextlib.asynccontextmanager
async def lifespan(_app: FastAPI):
    async def pruner():
        while True:
            try:
                db.prune(RETENTION_DAYS, FTST_RETENTION_DAYS)
            except Exception as e:  # pragma: no cover - keep the loop alive
                print("prune failed:", e)
            await asyncio.sleep(3600)

    task = asyncio.create_task(pruner())
    yield
    task.cancel()


app = FastAPI(title="SysHealth", lifespan=lifespan)


# =============================================================== helpers
def _loads(s: Optional[str], default: Any = None) -> Any:
    if not s:
        return default
    try:
        return json.loads(s)
    except ValueError:
        return default


def _check_key(key: Optional[str]) -> str:
    """Map an API key to its session id, or reject it."""
    if not key:
        raise HTTPException(401, "Missing API key")
    row = db.one("SELECT id FROM sessions WHERE key_hash=?", (_hash(key.strip()),))
    if not row:
        raise HTTPException(401, "Invalid API key")
    return row["id"]


def current_session(x_syshealth_key: Optional[str] = Header(None)) -> str:
    return _check_key(x_syshealth_key)


def _status(last_seen: float, now: Optional[float] = None) -> str:
    return "up" if (now or time.time()) - last_seen <= DOWN_AFTER else "down"


def _name(row) -> str:
    return row["display_name"] or row["hostname"]


def alerts_for(state: dict) -> list[dict]:
    """Warnings for the problems we care about (fd exhaustion, I/O contention)."""
    out: list[dict] = []
    if not state:
        return out
    add = lambda level, text, kind: out.append({"level": level, "text": text, "kind": kind})  # noqa: E731
    files = state.get("files") or {}
    for p in files.get("processes") or []:
        pct = p.get("percent") or 0
        if pct >= 80:
            add("critical" if pct >= 95 else "warning",
                f"{p.get('name')} (pid {p.get('pid')}) has {p.get('fds')} of {p.get('soft')} open files",
                "fds")
    sysf = files.get("system") or {}
    if sysf.get("max") and sysf.get("allocated", 0) / sysf["max"] >= 0.8:
        add("warning", f"System-wide file handles at {sysf['allocated']} of {sysf['max']}", "fds")
    for d in state.get("disk_io") or []:
        if d.get("util", 0) >= 90:
            add("critical" if d.get("await_ms", 0) >= 20 else "warning",
                f"Disk {d['device']} {d['util']:.0f}% busy, await {d.get('await_ms', 0):.1f} ms", "io")
    arc = ((state.get("zfs") or {}).get("arc")) or {}
    hr = arc.get("hit_rate")
    if hr is not None and (arc.get("reads_per_s") or 0) > 50 and hr < 80:
        add("critical" if hr < 50 else "warning", f"ZFS ARC hit rate {hr:.0f}%", "arc")
    for p in (state.get("zfs") or {}).get("pools") or []:
        if p.get("health") and p["health"] != "ONLINE":
            add("critical", f"ZFS pool {p['name']} is {p['health']}", "zfs")
    mem = state.get("memory") or {}
    if mem.get("percent", 0) >= 90:
        add("critical" if mem["percent"] >= 97 else "warning", f"Memory at {mem['percent']:.0f}%", "mem")
    for d in state.get("disks") or []:
        if d.get("percent", 0) >= 90:
            add("critical" if d["percent"] >= 97 else "warning",
                f"{d['mount']} is {d['percent']:.0f}% full", "disk")
    return out


def summary(row, now: float) -> dict:
    st = _loads(row["state"], {}) or {}
    disks = st.get("disks") or []
    procs = (st.get("files") or {}).get("processes") or []
    io = st.get("disk_io") or []
    arc = ((st.get("zfs") or {}).get("arc")) or {}
    env = _loads(row["env"], []) or []
    ssh = _loads(row["ssh"], {}) or {}
    return {
        "id": row["id"],
        "name": _name(row),
        "hostname": row["hostname"],
        "display_name": row["display_name"],
        "username": row["username"],
        "client_version": row["client_version"],
        "status": _status(row["last_seen"], now),
        "first_seen": row["first_seen"],
        "last_seen": row["last_seen"],
        "os": st.get("os"),
        "kernel": st.get("kernel"),
        "ips": st.get("ips") or [],
        "boot_time": st.get("boot_time"),
        "cpu": (st.get("cpu") or {}).get("percent"),
        "cpu_count": (st.get("cpu") or {}).get("count"),
        "load": (st.get("cpu") or {}).get("load"),
        "iowait": (st.get("cpu") or {}).get("iowait"),
        "mem": (st.get("memory") or {}).get("percent"),
        "mem_total": (st.get("memory") or {}).get("total"),
        "mem_used": (st.get("memory") or {}).get("used"),
        "disk": max((d.get("percent", 0) for d in disks), default=None),
        "fd_max_pct": max((p.get("percent", 0) for p in procs), default=None),
        "io_util": max((d.get("util", 0) for d in io), default=None),
        "arc_hit": arc.get("hit_rate"),
        "has_zfs": bool(st.get("zfs")),
        "env_count": len(env),
        "key_count": len(ssh.get("public_keys") or []),
        "alerts": alerts_for(st) if _status(row["last_seen"], now) == "up" else [],
    }


def _pending_count(system_id: str) -> int:
    r = db.one("SELECT COUNT(*) AS n FROM commands WHERE system_id=? AND status IN ('pending','sent')",
               (system_id,))
    return r["n"] if r else 0


def queue(system_id: str, kind: str, payload: dict) -> int:
    now = time.time()
    cid = db.x("INSERT INTO commands(system_id, kind, payload, created, updated) VALUES (?,?,?,?,?)",
               (system_id, kind, json.dumps(payload), now, now))
    ev = _waiters.get(system_id)
    if ev:
        ev.set()
    return cid


def _system_or_404(system_id: str, sid: str):
    row = db.one("SELECT * FROM systems WHERE id=? AND session_id=?", (system_id, sid))
    if not row:
        raise HTTPException(404, "Unknown system")
    return row


# ============================================================ agent API
class Heartbeat(BaseModel):
    id: str = Field(min_length=8, max_length=64)
    client_version: Optional[str] = None
    username: Optional[str] = None
    fqdn: Optional[str] = None
    metrics: dict = Field(default_factory=dict)
    ssh: dict = Field(default_factory=dict)
    env: list = Field(default_factory=list)
    bashrc_exists: Optional[bool] = None
    agents: Optional[dict] = None
    slurm: Optional[dict] = None


@app.post("/api/agent/heartbeat")
def heartbeat(hb: Heartbeat, x_syshealth_key: Optional[str] = Header(None)):
    sid = _check_key(x_syshealth_key)
    now = time.time()
    m = hb.metrics or {}
    hostname = (m.get("hostname") or hb.fqdn or hb.id)[:200]
    disks = m.get("disks") or []
    procs = (m.get("files") or {}).get("processes") or []
    io = m.get("disk_io") or []
    arc = ((m.get("zfs") or {}).get("arc")) or {}
    cpu = m.get("cpu") or {}
    mem = m.get("memory") or {}
    _discount_arc(mem, arc)
    with db.tx() as c:
        exists = c.execute("SELECT session_id FROM systems WHERE id=?", (hb.id,)).fetchone()
        if exists and exists["session_id"] != sid:
            # the client was switched to another session's key: start fresh there
            for t in ("samples", "uptime", "commands"):
                c.execute(f"DELETE FROM {t} WHERE system_id=?", (hb.id,))
            c.execute("UPDATE systems SET session_id=?, first_seen=?, display_name=NULL WHERE id=?", (sid, now, hb.id))
        state = json.dumps(m)
        ssh = json.dumps(hb.ssh or {})
        env = json.dumps(hb.env or [])
        agents = json.dumps(hb.agents) if hb.agents is not None else None
        slurm = json.dumps(hb.slurm) if hb.slurm is not None else None
        if exists:
            c.execute("UPDATE systems SET hostname=?, username=?, client_version=?, last_seen=?, "
                      "state=?, ssh=?, env=?, agents=?, slurm=? WHERE id=?",
                      (hostname, hb.username, hb.client_version, now, state, ssh, env, agents, slurm, hb.id))
        else:
            c.execute("INSERT INTO systems(id, session_id, hostname, username, client_version, first_seen, "
                      "last_seen, state, ssh, env, agents, slurm) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                      (hb.id, sid, hostname, hb.username, hb.client_version, now, now, state, ssh, env, agents,
                       slurm))
        c.execute("INSERT INTO samples(system_id, ts, cpu, mem, swap, disk, load1, iowait, fd_pct, io_util, "
                  "arc_hit) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                  (hb.id, now, cpu.get("percent"), mem.get("percent"), mem.get("swap_percent"),
                   max((d.get("percent", 0) for d in disks), default=None),
                   (cpu.get("load") or [None])[0], cpu.get("iowait"),
                   max((p.get("percent", 0) for p in procs), default=None),
                   max((d.get("util", 0) for d in io), default=None),
                   arc.get("hit_rate")))
        last = c.execute("SELECT id, end FROM uptime WHERE system_id=? ORDER BY end DESC LIMIT 1",
                         (hb.id,)).fetchone()
        if last and now - last["end"] <= DOWN_AFTER:
            c.execute("UPDATE uptime SET end=? WHERE id=?", (now, last["id"]))
        else:
            c.execute("INSERT INTO uptime(system_id, start, end) VALUES (?,?,?)", (hb.id, now, now))
        if isinstance(hb.slurm, dict):
            _cluster_sample(c, sid, hb.slurm, hostname, hb.username, now)
    return {"ok": True, "interval": INTERVAL}


def _discount_arc(mem: dict, arc: dict) -> None:
    """For clients before 0.1.1: don't count the ZFS ARC as used memory (htop doesn't)."""
    if mem.get("arc_adjusted") or not arc.get("size") or not mem.get("total"):
        return
    reclaimable = max(0, arc["size"] - (arc.get("min") or 0))
    avail = min(mem["total"], (mem.get("available") or 0) + reclaimable)
    mem.update(available=avail, used=mem["total"] - avail, percent=round((mem["total"] - avail) / mem["total"] * 100, 1),
               arc=arc["size"], arc_adjusted=True)


def _take_commands(system_id: str) -> list[dict]:
    now = time.time()
    with db.tx() as c:
        c.execute("UPDATE commands SET status='failed', result='No response from client', updated=? "
                  "WHERE system_id=? AND status='sent' AND updated<? AND attempts>=3",
                  (now, system_id, now - REDELIVER_AFTER))
        c.execute("UPDATE commands SET status='pending' WHERE system_id=? AND status='sent' AND updated<?",
                  (system_id, now - REDELIVER_AFTER))
        rows = c.execute("SELECT id, kind, payload FROM commands WHERE system_id=? AND status='pending' "
                         "ORDER BY id", (system_id,)).fetchall()
        for r in rows:
            c.execute("UPDATE commands SET status='sent', attempts=attempts+1, updated=? WHERE id=?",
                      (now, r["id"]))
    return [{"id": r["id"], "kind": r["kind"], "payload": _loads(r["payload"], {})} for r in rows]


@app.get("/api/agent/commands")
async def agent_commands(id: str, wait: float = 25, x_syshealth_key: Optional[str] = Header(None)):
    sid = _check_key(x_syshealth_key)
    if not db.one("SELECT 1 FROM systems WHERE id=? AND session_id=?", (id, sid)):
        await asyncio.sleep(min(wait, 5.0))  # not registered yet (no heartbeat) or other session
        return {"commands": []}
    wait = max(0.0, min(wait, 30.0))
    deadline = time.time() + wait
    while True:
        cmds = _take_commands(id)
        if cmds or time.time() >= deadline:
            return {"commands": cmds}
        ev = _waiters.setdefault(id, asyncio.Event())
        ev.clear()
        try:
            await asyncio.wait_for(ev.wait(), timeout=max(0.1, min(5.0, deadline - time.time())))
        except asyncio.TimeoutError:
            pass


class CommandResult(BaseModel):
    id: str
    ok: bool
    message: str = ""
    data: Optional[dict] = None


@app.post("/api/agent/commands/{cid}/result")
def agent_command_result(cid: int, res: CommandResult, x_syshealth_key: Optional[str] = Header(None)):
    sid = _check_key(x_syshealth_key)
    db.x("UPDATE commands SET status=?, result=?, updated=? WHERE id=? AND system_id=? "
         "AND system_id IN (SELECT id FROM systems WHERE session_id=?)",
         ("done" if res.ok else "failed", res.message[:2000], time.time(), cid, res.id, sid))
    cmd = db.one("SELECT kind, payload FROM commands WHERE id=? AND system_id=?", (cid, res.id))
    if cmd and cmd["kind"] == "agent_probe" and res.ok and res.data:
        _store_agent_tools(res.id, res.data)
    if cmd and cmd["kind"] == "ssh_keygen":
        p = _loads(cmd["payload"], {})
        line = ((res.data or {}).get("public_key") or "").strip()
        for target in p.get("then_connect") or []:
            if not res.ok or not line:
                continue
            if db.one("SELECT 1 FROM systems WHERE id=? AND session_id=?", (target, sid)):
                queue(target, "authorized_key_add", {"key": line, "source": res.id})
    return {"ok": True}


# ========================================================= dashboard API
@app.get("/api/config")
def config():
    return {"interval": INTERVAL, "down_after": DOWN_AFTER, "retention_days": RETENTION_DAYS,
            "install_url": INSTALL_URL, "now": time.time()}


# -------------------------------------------------------------- sessions
class SessionIn(BaseModel):
    name: str = Field("", max_length=80)


@app.post("/api/sessions")
def create_session(body: SessionIn):
    """Anyone who can reach the dashboard can open a new, empty session."""
    key = "sh_" + secrets.token_urlsafe(24)
    sid = str(uuid.uuid4())
    name = body.name.strip() or "My systems"
    db.x("INSERT INTO sessions(id, key_hash, name, created) VALUES (?,?,?,?)", (sid, _hash(key), name, time.time()))
    return {"id": sid, "name": name, "key": key}


@app.get("/api/session")
def get_session(sid: str = Depends(current_session)):
    r = db.one("SELECT id, name, created FROM sessions WHERE id=?", (sid,))
    n = db.one("SELECT COUNT(*) AS n FROM systems WHERE session_id=?", (sid,))
    return {"id": r["id"], "name": r["name"], "created": r["created"], "systems": n["n"]}


@app.patch("/api/session")
def rename_session(body: SessionIn, sid: str = Depends(current_session)):
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "Name can't be empty")
    db.x("UPDATE sessions SET name=? WHERE id=?", (name, sid))
    return {"ok": True}


@app.get("/api/systems")
def list_systems(sid: str = Depends(current_session)):
    now = time.time()
    rows = db.q("SELECT * FROM systems WHERE session_id=? ORDER BY COALESCE(display_name, hostname) COLLATE NOCASE",
                (sid,))
    out = []
    for r in rows:
        s = summary(r, now)
        s["pending"] = _pending_count(r["id"])
        out.append(s)
    return {"now": now, "systems": out}


@app.get("/api/systems/{system_id}")
def get_system(system_id: str, sid: str = Depends(current_session)):
    r = _system_or_404(system_id, sid)
    now = time.time()
    s = summary(r, now)
    s["state"] = _loads(r["state"], {})
    s["ssh"] = _loads(r["ssh"], {})
    s["env"] = _loads(r["env"], [])
    s["pending"] = _pending_count(system_id)
    return s


class SystemPatch(BaseModel):
    display_name: Optional[str] = None


@app.patch("/api/systems/{system_id}")
def patch_system(system_id: str, patch: SystemPatch, sid: str = Depends(current_session)):
    _system_or_404(system_id, sid)
    name = (patch.display_name or "").strip() or None
    db.x("UPDATE systems SET display_name=? WHERE id=?", (name, system_id))
    return {"ok": True}


@app.delete("/api/systems/{system_id}")
def delete_system(system_id: str, sid: str = Depends(current_session)):
    _system_or_404(system_id, sid)
    with db.tx() as c:
        for t in ("samples", "uptime", "commands"):
            c.execute(f"DELETE FROM {t} WHERE system_id=?", (system_id,))
        c.execute("DELETE FROM systems WHERE id=?", (system_id,))
    return {"ok": True}


@app.get("/api/systems/{system_id}/history")
def history(system_id: str, hours: float = Query(24, gt=0, le=24 * 90), points: int = Query(240, ge=10, le=2000),
            sid: str = Depends(current_session)):
    _system_or_404(system_id, sid)
    now = time.time()
    start = now - hours * 3600
    bucket = max(1.0, hours * 3600 / points)
    rows = db.q(
        "SELECT CAST((ts - ?) / ? AS INTEGER) AS b, MAX(ts) AS ts, AVG(cpu) AS cpu, AVG(mem) AS mem, "
        "AVG(swap) AS swap, MAX(disk) AS disk, AVG(load1) AS load1, AVG(iowait) AS iowait, "
        "MAX(fd_pct) AS fd_pct, MAX(io_util) AS io_util, MIN(arc_hit) AS arc_hit "
        "FROM samples WHERE system_id=? AND ts>=? GROUP BY b ORDER BY b",
        (start, bucket, system_id, start))
    keys = ["ts", "cpu", "mem", "swap", "disk", "load1", "iowait", "fd_pct", "io_util", "arc_hit"]
    return {"start": start, "end": now, "bucket": bucket, "samples": [{k: r[k] for k in keys} for r in rows]}


@app.get("/api/availability")
def availability(hours: float = Query(24, gt=0, le=24 * 90), system: Optional[str] = None,
                 sid: str = Depends(current_session)):
    now = time.time()
    start = now - hours * 3600
    sysrows = db.q("SELECT * FROM systems WHERE session_id=?" + (" AND id=?" if system else ""),
                   (sid, system) if system else (sid,))
    out = []
    for s in sysrows:
        ivs = db.q("SELECT start, end FROM uptime WHERE system_id=? AND end>=? ORDER BY start",
                   (s["id"], start - INTERVAL))
        up: list[list[float]] = []
        for iv in ivs:
            a = max(iv["start"], start)
            # a heartbeat vouches for the system until the next one is due
            b = min(now, iv["end"] + INTERVAL)
            if now - iv["end"] <= DOWN_AFTER:
                b = now
            if b <= a:
                continue
            if up and a <= up[-1][1]:
                up[-1][1] = max(up[-1][1], b)
            else:
                up.append([a, b])
        known_from = max(start, s["first_seen"])
        span = now - known_from
        up_total = sum(b - a for a, b in up)
        down = []
        cursor = known_from
        for a, b in up:
            if a - cursor > 1:
                down.append([cursor, a])
            cursor = max(cursor, b)
        if now - cursor > 1:
            down.append([cursor, now])
        out.append({
            "id": s["id"], "name": _name(s), "status": _status(s["last_seen"], now),
            "known_from": known_from, "up": up, "down": down,
            "uptime_pct": (up_total / span * 100) if span > 0 else None,
        })
    out.sort(key=lambda r: r["name"].lower())
    return {"start": start, "end": now, "systems": out}


@app.get("/api/commands")
def list_commands(system: Optional[str] = None, limit: int = Query(50, ge=1, le=500),
                  sid: str = Depends(current_session)):
    sql = ("SELECT c.*, COALESCE(s.display_name, s.hostname) AS system_name FROM commands c "
           "JOIN systems s ON s.id=c.system_id WHERE s.session_id=? AND c.kind NOT IN ('agent_watch','agent_probe')")
    args: list = [sid]
    if system:
        sql += " AND c.system_id=?"
        args.append(system)
    sql += " ORDER BY c.id DESC LIMIT ?"
    args.append(limit)
    rows = db.q(sql, args)
    out = []
    for r in rows:
        p = _loads(r["payload"], {})
        out.append({"id": r["id"], "system_id": r["system_id"], "system_name": r["system_name"],
                    "kind": r["kind"], "payload": p, "status": r["status"], "result": r["result"],
                    "created": r["created"], "updated": r["updated"]})
    return {"commands": out}


# ----------------------------------------------------------- connections
def _systems_full(sid: str) -> list[dict]:
    rows = db.q("SELECT * FROM systems WHERE session_id=?", (sid,))
    now = time.time()
    return [{"row": r, "ssh": _loads(r["ssh"], {}) or {}, "status": _status(r["last_seen"], now)} for r in rows]


def _key_brief(k: dict) -> dict:
    return {"fingerprint": k.get("fingerprint"), "type": k.get("type"), "comment": k.get("comment"),
            "file": k.get("file")}


@app.get("/api/graph")
def graph(sid: str = Depends(current_session)):
    systems = _systems_full(sid)
    nodes, edges = [], []
    for s in systems:
        r = s["row"]
        st = _loads(r["state"], {}) or {}
        nodes.append({
            "id": r["id"], "name": _name(r), "hostname": r["hostname"], "username": r["username"],
            "status": s["status"], "ips": st.get("ips") or [],
            "keys": [_key_brief(k) for k in s["ssh"].get("public_keys") or []],
        })
    for a in systems:
        pubs = {k["blob"]: k for k in a["ssh"].get("public_keys") or [] if k.get("blob")}
        if not pubs:
            continue
        for b in systems:
            if a["row"]["id"] == b["row"]["id"]:
                continue
            shared = [pubs[k["blob"]] for k in b["ssh"].get("authorized_keys") or [] if k.get("blob") in pubs]
            if shared:
                edges.append({"source": a["row"]["id"], "target": b["row"]["id"],
                              "keys": [_key_brief(k) for k in shared]})
    pending = []
    for r in db.q("SELECT id, system_id, payload FROM commands WHERE kind='ssh_keygen' AND status IN ('pending','sent') "
                  "AND system_id IN (SELECT id FROM systems WHERE session_id=?)", (sid,)):
        for t in _loads(r["payload"], {}).get("then_connect") or []:
            pending.append({"id": r["id"], "op": "add", "source": r["system_id"], "target": t})
    for r in db.q("SELECT id, system_id, kind, payload, status FROM commands "
                  "WHERE kind IN ('authorized_key_add','authorized_key_remove') AND status IN ('pending','sent') "
                  "AND system_id IN (SELECT id FROM systems WHERE session_id=?)", (sid,)):
        p = _loads(r["payload"], {})
        pending.append({"id": r["id"], "op": "add" if r["kind"] == "authorized_key_add" else "remove",
                        "source": p.get("source"), "target": r["system_id"]})
    failed = []
    for r in db.q("SELECT c.id, c.system_id, c.kind, c.payload, c.result, c.updated FROM commands c "
                  "WHERE kind IN ('authorized_key_add','authorized_key_remove') AND status='failed' "
                  "AND updated > ? AND system_id IN (SELECT id FROM systems WHERE session_id=?) "
                  "ORDER BY id DESC LIMIT 20", (time.time() - 600, sid)):
        p = _loads(r["payload"], {})
        failed.append({"id": r["id"], "source": p.get("source"), "target": r["system_id"],
                       "op": "add" if r["kind"] == "authorized_key_add" else "remove", "result": r["result"]})
    layout = db.get_setting(f"graph_layout:{sid}", {}) or {}
    return {"nodes": nodes, "edges": edges, "pending": pending, "failed": failed, "layout": layout}


class ConnectionIn(BaseModel):
    source: str
    target: str
    fingerprint: Optional[str] = None
    generate_key: bool = False  # source has no key: create one first, then connect


@app.post("/api/connections")
def add_connection(c: ConnectionIn, sid: str = Depends(current_session)):
    if c.source == c.target:
        raise HTTPException(400, "A system cannot connect to itself")
    src = _system_or_404(c.source, sid)
    _system_or_404(c.target, sid)
    keys = (_loads(src["ssh"], {}) or {}).get("public_keys") or []
    if not keys and c.generate_key:
        if _vtuple(src["client_version"]) < KEYGEN_SINCE:
            raise HTTPException(400, f"{_name(src)} runs client {src['client_version']}; update it to "
                                     f"{'.'.join(map(str, KEYGEN_SINCE))} or newer to generate keys")
        cid = queue(c.source, "ssh_keygen", {"then_connect": [c.target]})
        return {"ok": True, "command": cid, "generating": True}
    if not keys:
        return JSONResponse({"detail": "no_key", "name": _name(src),
                             "can_generate": _vtuple(src["client_version"]) >= KEYGEN_SINCE}, status_code=409)
    if c.fingerprint:
        keys = [k for k in keys if k.get("fingerprint") == c.fingerprint]
        if not keys:
            raise HTTPException(400, "Unknown key")
    elif len(keys) > 1:
        return JSONResponse({"detail": "choose_key", "keys": [_key_brief(k) for k in keys]}, status_code=409)
    k = keys[0]
    comment = k.get("comment") or f"{src['username'] or 'user'}@{src['hostname']}"
    line = f"{k['type']} {k['blob']} {comment}".strip()
    cid = queue(c.target, "authorized_key_add",
                {"key": line, "source": c.source, "fingerprint": k.get("fingerprint")})
    return {"ok": True, "command": cid}


@app.delete("/api/connections")
def delete_connection(source: str, target: str, sid: str = Depends(current_session)):
    src = _system_or_404(source, sid)
    tgt = _system_or_404(target, sid)
    pubs = {k["blob"] for k in (_loads(src["ssh"], {}) or {}).get("public_keys") or [] if k.get("blob")}
    present = [k["blob"] for k in (_loads(tgt["ssh"], {}) or {}).get("authorized_keys") or []
               if k.get("blob") in pubs]
    if not present:
        raise HTTPException(404, "No such connection")
    cid = queue(target, "authorized_key_remove", {"blobs": sorted(set(present)), "source": source})
    return {"ok": True, "command": cid}


@app.put("/api/graph/layout")
async def save_layout(request: Request, sid: str = Depends(current_session)):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "expected an object")
    clean = {}
    for k, v in body.items():
        if isinstance(v, dict) and isinstance(v.get("x"), (int, float)) and isinstance(v.get("y"), (int, float)):
            clean[str(k)[:64]] = {"x": float(v["x"]), "y": float(v["y"])}
    db.set_setting(f"graph_layout:{sid}", clean)
    return {"ok": True}


# -------------------------------------------------------------- env vars
class EnvOp(BaseModel):
    systems: list[str] | Literal["all"]
    action: Literal["set", "delete", "rename"]
    name: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]*$")
    value: Optional[str] = None
    new_name: Optional[str] = Field(None, pattern=r"^[A-Za-z_][A-Za-z0-9_]*$")


@app.post("/api/env")
def env_op(op: EnvOp, sid: str = Depends(current_session)):
    rows = db.q("SELECT id, hostname, display_name, env FROM systems WHERE session_id=?", (sid,))
    if op.systems != "all":
        wanted = set(op.systems)
        rows = [r for r in rows if r["id"] in wanted]
    if not rows:
        raise HTTPException(400, "No systems selected")
    if op.value is not None and "\n" in op.value:
        raise HTTPException(400, "Values cannot contain newlines")
    results = []
    for r in rows:
        current = {e.get("name"): e.get("value") for e in _loads(r["env"], []) or []}
        has = op.name in current
        if op.action == "set":
            if op.value is None:
                raise HTTPException(400, "value is required")
            queue(r["id"], "env_set", {"name": op.name, "value": op.value})
            results.append({"id": r["id"], "name": _name(r), "result": "update" if has else "add"})
        elif op.action == "delete":
            if has:
                queue(r["id"], "env_delete", {"name": op.name})
                results.append({"id": r["id"], "name": _name(r), "result": "delete"})
            else:
                results.append({"id": r["id"], "name": _name(r), "result": "skip"})
        else:  # rename (optionally with a new value)
            if not op.new_name:
                raise HTTPException(400, "new_name is required")
            if not has:
                results.append({"id": r["id"], "name": _name(r), "result": "skip"})
                continue
            value = op.value if op.value is not None else current[op.name]
            queue(r["id"], "env_rename", {"name": op.name, "new_name": op.new_name, "value": value})
            results.append({"id": r["id"], "name": _name(r), "result": "rename"})
    return {"ok": True, "results": results}


# --------------------------------------------------------- client updates
PYPI_JSON = "https://pypi.org/pypi/syshealth-client/json"
# Optional: a GitHub repository ("owner/name") whose main branch also offers the client
GITHUB_REPO = os.environ.get("SYSHEALTH_GITHUB_REPO", "").strip().strip("/")
GITHUB_INIT = (f"https://raw.githubusercontent.com/{GITHUB_REPO}/main/client/src/syshealth_client/__init__.py"
               if GITHUB_REPO else "")
GITHUB_SPEC = (f"syshealth-client @ https://github.com/{GITHUB_REPO}/archive/refs/heads/main.tar.gz#subdirectory=client"
               if GITHUB_REPO else "")
# Optional: where the dashboard's install command fetches install.sh (default: this server's /install.sh)
INSTALL_URL = os.environ.get("SYSHEALTH_INSTALL_URL", "").strip()
SELF_UPDATE_SINCE = (0, 1, 2)
KEYGEN_SINCE = (0, 1, 3)  # first client version that can run ssh-keygen  # first client version that understands "self_update"
_latest: dict = {"at": 0.0}
_latest_lock = threading.Lock()


def _vtuple(v: Optional[str]) -> tuple:
    try:
        return tuple(int(x) for x in re.findall(r"\d+", v or "")[:3])
    except ValueError:
        return ()


def _fetch(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "syshealth-server"})
    with urllib.request.urlopen(req, timeout=6) as r:
        return r.read().decode()


def latest_client(force: bool = False) -> dict:
    """Newest client on PyPI or GitHub main (cached 5 min; 30 s when the Systems tab asks)."""
    pinned_v, pinned_spec = os.environ.get("SYSHEALTH_CLIENT_VERSION"), os.environ.get("SYSHEALTH_CLIENT_SPEC")
    if pinned_v:  # pin clients to a version (and optionally a pip/uv spec)
        return {"version": pinned_v, "source": "pinned", "spec": pinned_spec or f"syshealth-client=={pinned_v}"}
    with _latest_lock:
        # PyPI's CDN can serve a stale answer for minutes after a release, so ask
        # with a cache-busting query and don't trust an answer for long
        age = time.time() - _latest["at"]
        if age < (30 if force else 300):
            return {k: v for k, v in _latest.items() if k != "at"}
        found = []
        try:
            found.append((json.loads(_fetch(f"{PYPI_JSON}?t={int(time.time())}"))["info"]["version"], "pypi"))
        except Exception:
            pass
        try:
            m = GITHUB_INIT and re.search(r'__version__\s*=\s*"([^"]+)"', _fetch(f"{GITHUB_INIT}?t={int(time.time())}"))
            if m:
                found.append((m.group(1), "github"))
        except Exception:
            pass
        if found:
            # prefer PyPI when both have the newest version
            version, source = max(found, key=lambda f: (_vtuple(f[0]), f[1] == "pypi"))
            spec = f"syshealth-client=={version}" if source == "pypi" else GITHUB_SPEC
            _latest.update(version=version, source=source, spec=spec)
        else:
            _latest.update(version=None, source=None, spec=None)
        _latest["at"] = time.time()
        return {k: v for k, v in _latest.items() if k != "at"}


@app.get("/api/clients")
def clients_info(refresh: bool = False, sid: str = Depends(current_session)):
    info = latest_client(force=refresh)
    return {"latest": info.get("version"), "source": info.get("source"),
            "self_update_since": ".".join(map(str, SELF_UPDATE_SINCE))}


class UpdateIn(BaseModel):
    systems: list[str] | Literal["all"]


@app.post("/api/clients/update")
def update_clients(body: UpdateIn, sid: str = Depends(current_session)):
    info = latest_client()
    if not info.get("version"):
        raise HTTPException(503, "Could not look up the latest client version (PyPI and GitHub unreachable)")
    latest = _vtuple(info["version"])
    rows = db.q("SELECT id, hostname, display_name, client_version FROM systems WHERE session_id=?", (sid,))
    if body.systems != "all":
        wanted = set(body.systems)
        rows = [r for r in rows if r["id"] in wanted]
    results = []
    for r in rows:
        v = _vtuple(r["client_version"])
        if v >= latest:
            res = "current"
        elif v < SELF_UPDATE_SINCE:
            res = "manual"  # too old to update itself: re-run the install command once
        else:
            db.x("DELETE FROM commands WHERE system_id=? AND kind='self_update' AND status='pending'", (r["id"],))
            queue(r["id"], "self_update", {"spec": info["spec"], "version": info["version"]})
            res = "queued"
        results.append({"id": r["id"], "name": _name(r), "version": r["client_version"], "result": res})
    return {"latest": info["version"], "results": results}


# --------------------------------------------------------------- clusters
# Slurm. A client that finds squeue reports the user's jobs, fair share,
# partitions and recently ended jobs with every heartbeat. Several systems can
# be login nodes of one cluster: they are shown as one cluster, with the
# freshest report.
SLURM_SINCE = (0, 3, 0)  # first client version that reports Slurm


CLUSTER_SAMPLE_EVERY = 25.0  # several login nodes of one cluster report the same queue: keep one sample
_GPU_RE = re.compile(r"gpu(?::[^:,()]+)?:(\d+)")


def _cluster_key(d: dict, hostname: str, username: Optional[str]) -> tuple:
    return ((d.get("cluster") or hostname).lower(), d.get("user") or username or "")


def job_gpus(job: dict) -> int:
    """GPUs of a squeue line: its per-node TRES (``gres/gpu:4``, ``gres/gpu:a100:2``) times its nodes."""
    per_node = sum(int(n) for n in _GPU_RE.findall(job.get("tres") or ""))
    return per_node * max(1, int(job.get("nodes") or 1))


def _cluster_sample(c, sid: str, d: dict, hostname: str, username: Optional[str], now: float) -> None:
    jobs = d.get("jobs")
    if not isinstance(jobs, list):
        return
    cluster, user = _cluster_key(d, hostname, username)
    last = c.execute("SELECT MAX(ts) FROM cluster_samples WHERE session_id=? AND cluster=? AND user=?",
                     (sid, cluster, user)).fetchone()[0]
    if last and now - last < CLUSTER_SAMPLE_EVERY:
        return
    run = [j for j in jobs if isinstance(j, dict) and j.get("state") != "PD"]
    pend = [j for j in jobs if isinstance(j, dict) and j.get("state") == "PD"]
    tasks = lambda j: max(1, int(j.get("array_tasks") or 1))  # noqa: E731
    shares = d.get("fairshare") or []
    fs = shares[-1] if shares and isinstance(shares[-1], dict) else {}
    c.execute("INSERT INTO cluster_samples(session_id, cluster, user, ts, fairshare, eff_usage, norm_shares, run_jobs, "
              "run_cpus, run_gpus, run_nodes, pend_jobs, pend_cpus, pend_gpus) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
              (sid, cluster, user, now, fs.get("fairshare"), fs.get("effective_usage"), fs.get("norm_shares"),
               len(run), sum(int(j.get("cpus") or 0) for j in run), sum(job_gpus(j) for j in run),
               sum(int(j.get("nodes") or 0) for j in run), sum(tasks(j) for j in pend),
               sum(int(j.get("cpus") or 0) * tasks(j) for j in pend), sum(job_gpus(j) * tasks(j) for j in pend)))


@app.get("/api/clusters/history")
def clusters_history(cluster: str, user: str, hours: float = Query(24, gt=0, le=24 * 90),
                     points: int = Query(300, ge=10, le=2000), sid: str = Depends(current_session)):
    now = time.time()
    start = now - hours * 3600
    bucket = max(1.0, hours * 3600 / points)
    rows = db.q(
        "SELECT CAST((ts - ?) / ? AS INTEGER) AS b, MAX(ts) AS ts, AVG(fairshare) AS fairshare, "
        "AVG(eff_usage) AS eff_usage, AVG(norm_shares) AS norm_shares, AVG(run_jobs) AS run_jobs, "
        "AVG(run_cpus) AS run_cpus, AVG(run_gpus) AS run_gpus, AVG(run_nodes) AS run_nodes, "
        "AVG(pend_jobs) AS pend_jobs, AVG(pend_cpus) AS pend_cpus, AVG(pend_gpus) AS pend_gpus "
        "FROM cluster_samples WHERE session_id=? AND cluster=? AND user=? AND ts>=? GROUP BY b ORDER BY b",
        (start, bucket, sid, cluster.lower(), user, start))
    keys = ["ts", "fairshare", "eff_usage", "norm_shares", "run_jobs", "run_cpus", "run_gpus", "run_nodes",
            "pend_jobs", "pend_cpus", "pend_gpus"]
    return {"start": start, "end": now, "bucket": bucket, "samples": [{k: r[k] for k in keys} for r in rows]}


@app.get("/api/clusters")
def list_clusters(sid: str = Depends(current_session)):
    now = time.time()
    rows = db.q("SELECT id, hostname, display_name, username, client_version, last_seen, slurm FROM systems "
                "WHERE session_id=? ORDER BY COALESCE(display_name, hostname) COLLATE NOCASE", (sid,))
    refreshing = {r["system_id"] for r in db.q(
        "SELECT system_id FROM commands WHERE kind='slurm_refresh' AND status IN ('pending','sent') "
        "AND system_id IN (SELECT id FROM systems WHERE session_id=?)", (sid,))}
    groups: dict[tuple, dict] = {}
    old = []
    without = 0
    for r in rows:
        status = _status(r["last_seen"], now)
        d = _loads(r["slurm"])
        if not isinstance(d, dict):
            if _vtuple(r["client_version"]) < SLURM_SINCE:
                old.append({"id": r["id"], "name": _name(r), "client_version": r["client_version"]})
            else:
                without += 1
            continue
        key = _cluster_key(d, r["hostname"], r["username"])
        g = groups.setdefault(key, {"name": d.get("cluster") or r["hostname"], "key": key[0], "user": key[1], "systems": [],
                                    "data": None, "source": None, "_rank": None})
        g["systems"].append({"id": r["id"], "name": _name(r), "status": status, "refreshing": r["id"] in refreshing})
        rank = (status == "up", d.get("jobs_at") or 0)
        if g["_rank"] is None or rank > g["_rank"]:
            g.update(data=d, source=r["id"], _rank=rank)
    clusters = []
    for g in sorted(groups.values(), key=lambda g: g["name"].lower()):
        g.pop("_rank")
        clusters.append(g)
    return {"now": now, "since": ".".join(map(str, SLURM_SINCE)), "clusters": clusters,
            "old_clients": old, "without_slurm": without}


class ClusterRefreshIn(BaseModel):
    system: str


@app.post("/api/clusters/refresh")
def clusters_refresh(body: ClusterRefreshIn, sid: str = Depends(current_session)):
    row = _system_or_404(body.system, sid)
    if _vtuple(row["client_version"]) < SLURM_SINCE:
        raise HTTPException(400, f"{_name(row)} runs client {row['client_version'] or '?'}; update it to "
                                 f"{'.'.join(map(str, SLURM_SINCE))} or newer for Slurm")
    if not db.one("SELECT 1 FROM commands WHERE system_id=? AND kind='slurm_refresh' AND status IN ('pending','sent')",
                  (body.system,)):
        queue(body.system, "slurm_refresh", {})
    return {"ok": True}


# ---------------------------------------------------------------- agents
# Coding agents (Claude Code remote control, opencode) in tmux sessions on the
# systems. The client reports its tmux sessions and which tools are installed in
# every heartbeat. While someone has a session open in the dashboard, the
# client sends that session's screen here and picks up the keys typed in the
# browser (all in memory; nothing about screens is stored).
AGENTS_SINCE = (0, 2, 0)  # first client version that can run agents
AGENT_KINDS = ("claude", "opencode", "shell")
AGENT_SETUP = ("install_claude", "login_claude", "install_opencode")
SETUP_SESSION = {"install_claude": "setup-claude", "login_claude": "login-claude", "install_opencode": "setup-opencode"}
PERMISSION_MODES = ("default", "acceptEdits", "plan", "auto", "bypassPermissions")
_SESSION_NAME = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
_KEY_NAME = re.compile(r"^(C-[a-z]|M-[a-z]|Enter|Escape|Tab|BTab|BSpace|DC|Up|Down|Left|Right|Home|End|PPage|NPage|Space|F[1-9]|F1[0-2])$")
SCREEN_VIEWER_TTL = 20.0   # the client stops sending a screen nobody has looked at for this long
SCREEN_WAIT = 1.2          # how long a screen post waits for keys before returning
_screens: dict[tuple, dict] = {}


def _store_agent_tools(system_id: str, tools: dict) -> None:
    r = db.one("SELECT agents FROM systems WHERE id=?", (system_id,))
    if not r:
        return
    a = _loads(r["agents"], {}) or {}
    a["tools"] = tools
    db.x("UPDATE systems SET agents=? WHERE id=?", (json.dumps(a), system_id))


def _screen(system_id: str, name: str) -> dict:
    s = _screens.get((system_id, name))
    if s is None:
        s = _screens[(system_id, name)] = {"text": None, "at": 0.0, "gone": False, "viewer_at": 0.0,
                                           "watch_at": 0.0, "keys": [], "event": None}
    return s


def _agent_system(system_id: str, sid: str):
    row = _system_or_404(system_id, sid)
    if _vtuple(row["client_version"]) < AGENTS_SINCE:
        raise HTTPException(400, f"{_name(row)} runs client {row['client_version'] or '?'}; update it to "
                                 f"{'.'.join(map(str, AGENTS_SINCE))} or newer to run agents")
    return row


@app.get("/api/agents")
def list_agents(sid: str = Depends(current_session)):
    now = time.time()
    rows = db.q("SELECT id, hostname, display_name, username, client_version, last_seen, agents FROM systems "
                "WHERE session_id=? ORDER BY COALESCE(display_name, hostname) COLLATE NOCASE", (sid,))
    cmds: dict[str, list] = {}
    for c in db.q("SELECT c.id, c.system_id, c.kind, c.payload, c.status, c.result, c.updated FROM commands c "
                  "JOIN systems s ON s.id=c.system_id WHERE s.session_id=? AND c.kind IN ('agent_launch','agent_stop') "
                  "AND (c.status IN ('pending','sent') OR c.updated > ?) ORDER BY c.id", (sid, now - 600)):
        p = _loads(c["payload"], {})
        cmds.setdefault(c["system_id"], []).append({"id": c["id"], "kind": c["kind"], "name": p.get("name"),
                                                    "agent": p.get("kind"), "status": c["status"],
                                                    "result": c["result"], "updated": c["updated"]})
    probing = {r["system_id"] for r in db.q(
        "SELECT system_id FROM commands WHERE kind='agent_probe' AND status IN ('pending','sent') "
        "AND system_id IN (SELECT id FROM systems WHERE session_id=?)", (sid,))}
    out = []
    for r in rows:
        a = _loads(r["agents"], {}) or {}
        out.append({"id": r["id"], "name": _name(r), "hostname": r["hostname"], "username": r["username"],
                    "client_version": r["client_version"], "status": _status(r["last_seen"], now),
                    "supported": _vtuple(r["client_version"]) >= AGENTS_SINCE,
                    "tools": a.get("tools") or {}, "sessions": a.get("sessions") or [], "dirs": a.get("dirs") or [],
                    "home": a.get("home"), "commands": cmds.get(r["id"], []), "probing": r["id"] in probing})
    return {"now": now, "since": ".".join(map(str, AGENTS_SINCE)), "systems": out}


class AgentProbeIn(BaseModel):
    system: str


@app.post("/api/agents/probe")
def agents_probe(body: AgentProbeIn, sid: str = Depends(current_session)):
    _agent_system(body.system, sid)
    if not db.one("SELECT 1 FROM commands WHERE system_id=? AND kind='agent_probe' AND status IN ('pending','sent')",
                  (body.system,)):
        queue(body.system, "agent_probe", {})
    return {"ok": True}


class AgentLaunchIn(BaseModel):
    system: str
    kind: str
    name: str = Field("", max_length=40)
    dir: str = Field("~", max_length=500)
    title: str = Field("", max_length=80)
    permission_mode: str = "default"
    create_dir: bool = False


def _slug(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]+", "-", s).strip("-")[:30]


@app.post("/api/agents/launch")
def agents_launch(body: AgentLaunchIn, sid: str = Depends(current_session)):
    row = _agent_system(body.system, sid)
    if body.kind not in AGENT_KINDS + AGENT_SETUP:
        raise HTTPException(400, "Unknown agent")
    if body.permission_mode not in PERMISSION_MODES:
        raise HTTPException(400, "Unknown permission mode")
    if any(ch in body.dir + body.title for ch in "\n\r\0"):
        raise HTTPException(400, "Folder and title can't contain line breaks")
    a = _loads(row["agents"], {}) or {}
    taken = {s.get("name") for s in a.get("sessions") or []}
    taken |= {(_loads(c["payload"], {}) or {}).get("name") for c in db.q(
        "SELECT payload FROM commands WHERE system_id=? AND kind='agent_launch' AND status IN ('pending','sent')",
        (body.system,))}
    if body.kind in AGENT_SETUP:
        name = SETUP_SESSION[body.kind]
        if name in taken:  # already running: just show it
            return {"ok": True, "name": name, "existing": True}
    else:
        name = body.name.strip()
        if name:
            if not _SESSION_NAME.match(name):
                raise HTTPException(400, "Names use letters, digits, - and _ (at most 40)")
            if name in taken:
                raise HTTPException(409, f"{_name(row)} already has a tmux session called {name}")
        else:
            folder = body.dir.strip().rstrip("/")
            base = _slug(f"{body.kind}-{folder.rsplit('/', 1)[-1]}") if folder not in ("", "~") else body.kind
            name, n = base, 2
            while name in taken:
                name, n = f"{base}-{n}", n + 1
    payload = {"kind": body.kind, "name": name, "dir": body.dir.strip() or "~", "title": body.title.strip(),
               "permission_mode": body.permission_mode, "create_dir": body.create_dir}
    _screens.pop((body.system, name), None)  # forget the screen of an earlier session with this name
    cid = queue(body.system, "agent_launch", payload)
    return {"ok": True, "name": name, "command": cid}


@app.delete("/api/agents/{system_id}/{name}")
def agents_stop(system_id: str, name: str, sid: str = Depends(current_session)):
    _agent_system(system_id, sid)
    if not _SESSION_NAME.match(name):
        raise HTTPException(400, "Bad session name")
    cid = queue(system_id, "agent_stop", {"name": name})
    return {"ok": True, "command": cid}


@app.get("/api/agents/{system_id}/{name}/screen")
def agents_screen(system_id: str, name: str, sid: str = Depends(current_session)):
    """The latest screen of a session. Asking for it keeps the client sending it."""
    _agent_system(system_id, sid)
    if not _SESSION_NAME.match(name):
        raise HTTPException(400, "Bad session name")
    now = time.time()
    s = _screen(system_id, name)
    s["viewer_at"] = now
    live = now - s["at"] < 6
    if not live and now - s["watch_at"] > 8:
        s["watch_at"] = now
        queue(system_id, "agent_watch", {"name": name})
    return {"text": s["text"], "at": s["at"], "gone": s["gone"], "live": live, "now": now}


class AgentKeysIn(BaseModel):
    keys: list[dict] = Field(max_length=200)


@app.post("/api/agents/{system_id}/{name}/keys")
async def agents_keys(system_id: str, name: str, body: AgentKeysIn, sid: str = Depends(current_session)):
    _agent_system(system_id, sid)
    clean = []
    for k in body.keys:
        if isinstance(k.get("text"), str) and k["text"] and len(k["text"]) <= 4000:
            clean.append({"text": k["text"]})
        elif isinstance(k.get("key"), str) and _KEY_NAME.match(k["key"]):
            clean.append({"key": k["key"]})
    if not clean:
        raise HTTPException(400, "No keys")
    s = _screen(system_id, name)
    s["keys"].extend(clean)
    s["viewer_at"] = time.time()
    if s["event"]:
        s["event"].set()
    return {"ok": True, "live": time.time() - s["at"] < 6}


class ScreenIn(BaseModel):
    id: str
    name: str
    hash: str = ""
    text: Optional[str] = Field(None, max_length=400_000)
    gone: bool = False


@app.post("/api/agent/screen")
async def agent_screen(body: ScreenIn, x_syshealth_key: Optional[str] = Header(None)):
    sid = _check_key(x_syshealth_key)
    if not db.one("SELECT 1 FROM systems WHERE id=? AND session_id=?", (body.id, sid)):
        raise HTTPException(404, "Unknown system")
    s = _screen(body.id, body.name)
    now = time.time()
    s["at"], s["gone"] = now, body.gone
    if body.text is not None:
        s["text"] = body.text
    resend = s["text"] is None and not body.gone
    if not s["keys"] and not body.gone and now - s["viewer_at"] < SCREEN_VIEWER_TTL:
        s["event"] = ev = asyncio.Event()
        try:
            await asyncio.wait_for(ev.wait(), timeout=SCREEN_WAIT)
        except asyncio.TimeoutError:
            pass
        s["event"] = None
    keys, s["keys"] = s["keys"], []
    watch = not body.gone and time.time() - s["viewer_at"] < SCREEN_VIEWER_TTL
    if not watch:
        s["watch_at"] = 0.0
    return {"keys": keys, "watch": watch, "resend": resend}


# ------------------------------------------------------------------ FTST
# SysHealth is the server for ftst (the drop-in tqdm
# replacement). It speaks the same HTTP API as `ftst serve`, so unmodified ftst
# clients report here: FTST_HOST is this server, FTST_USER/FTST_PASSWORD are the
# Caddy login, and FTST_API is the session's SysHealth API key.
FTST_VARS = ("FTST_HOST", "FTST_USER", "FTST_PASSWORD", "FTST_API")
FTST_RETENTION_DAYS = float(os.environ.get("SYSHEALTH_FTST_RETENTION_DAYS", "7"))
FTST_STALE_AFTER = 30.0  # seconds without a report until a run counts as lost
FTST_MAX_BARS = 2000
_FTST_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_SELF_KEY_REFS = ("$SYSHEALTH_API", "${SYSHEALTH_API}")
_SELF_URL_REFS = ("$SYSHEALTH_URL", "${SYSHEALTH_URL}")


def _clip(value: Any, limit: int) -> str:
    value = "" if value is None else str(value)
    return value if len(value) <= limit else value[: limit - 1] + "…"


def _fnum(value: Any, default: Any = None) -> Any:
    if isinstance(value, bool):
        return float(value)
    if isinstance(value, (int, float)) and value == value and value not in (float("inf"), float("-inf")):
        return value
    return default


def _clean_bar(raw: Any) -> Optional[dict]:
    """Keep only known fields with sane types from a client-sent bar (same rules as ftst serve)."""
    if not isinstance(raw, dict) or not isinstance(raw.get("id"), str) or not _FTST_ID.match(raw["id"]):
        return None
    return {
        "id": raw["id"], "desc": _clip(raw.get("desc"), 200), "n": _fnum(raw.get("n"), 0),
        "total": _fnum(raw.get("total")), "elapsed": _fnum(raw.get("elapsed"), 0.0), "rate": _fnum(raw.get("rate")),
        "unit": _clip(raw.get("unit") or "it", 40), "unit_scale": bool(raw.get("unit_scale")),
        "unit_divisor": _fnum(raw.get("unit_divisor"), 1000), "postfix": _clip(raw.get("postfix"), 300),
        "position": _fnum(raw.get("position"), 0), "leave": bool(raw.get("leave", True)),
        "closed": bool(raw.get("closed")), "created": _fnum(raw.get("created")), "order": _fnum(raw.get("order"), 0),
    }


def _ftst_err(code: int, message: str) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=code)


def _ftst_sid(key: Optional[str]) -> Optional[str]:
    if not key or not key.strip():
        return None
    row = db.one("SELECT id FROM sessions WHERE key_hash=?", (_hash(key.strip()),))
    return row["id"] if row else None


def ftst_runs(sid: str, now: float, limit: int = 200) -> list[dict]:
    runs = db.q("SELECT id, info, first_seen, last_seen, exited FROM ftst_runs WHERE session_id=? "
                "ORDER BY first_seen DESC LIMIT ?", (sid, limit))
    bars: dict[str, list] = {}
    if runs:
        marks = ",".join("?" * len(runs))
        for r in db.q(f"SELECT run_id, state, updated FROM ftst_bars WHERE session_id=? AND run_id IN ({marks})",
                      [sid] + [r["id"] for r in runs]):
            bar = _loads(r["state"], {})
            bar["updated"] = r["updated"]
            bars.setdefault(r["run_id"], []).append(bar)
    out = []
    for r in runs:
        rb = sorted(bars.get(r["id"], []), key=lambda b: b.get("order") or 0)
        if r["exited"]:
            status = "finished" if all(b.get("closed") for b in rb) else "stopped"
        elif now - r["last_seen"] > FTST_STALE_AFTER:
            status = "lost"
        elif rb and all(b.get("closed") for b in rb):
            status = "idle"
        else:
            status = "running"
        item = _loads(r["info"], {}) or {}
        item.update(id=r["id"], first_seen=r["first_seen"], last_seen=r["last_seen"], exited=bool(r["exited"]),
                    status=status, bars=rb)
        out.append(item)
    return out


# --- the ftst client API (what `ftst serve` offers), keyed by X-FTST-API ---
@app.post("/api/report")
async def ftst_report(request: Request, x_ftst_api: Optional[str] = Header(None)):
    sid = _ftst_sid(x_ftst_api)
    if not sid:
        return _ftst_err(404, "unknown dashboard key")
    try:
        payload = await request.json()
    except ValueError:
        return _ftst_err(400, "invalid JSON body")
    run = payload.get("run") if isinstance(payload, dict) else None
    if not isinstance(run, dict) or not isinstance(run.get("id"), str) or not _FTST_ID.match(run["id"]):
        return _ftst_err(400, "report needs a run with a valid id")
    raw_bars = payload.get("bars") or []
    if not isinstance(raw_bars, list):
        return _ftst_err(400, "bars must be a list")
    bars = [b for b in (_clean_bar(b) for b in raw_bars[:FTST_MAX_BARS]) if b is not None]
    info = {"host": _clip(run.get("host"), 120), "pid": _fnum(run.get("pid")), "argv": _clip(run.get("argv"), 400),
            "name": _clip(run.get("name"), 120) if run.get("name") else None, "started": _fnum(run.get("started"))}
    now = time.time()
    with db.tx() as c:
        c.execute("INSERT INTO ftst_runs(session_id, id, info, first_seen, last_seen, exited) VALUES (?,?,?,?,?,?) "
                  "ON CONFLICT(session_id, id) DO UPDATE SET info=excluded.info, last_seen=excluded.last_seen, "
                  "exited=MAX(ftst_runs.exited, excluded.exited)",
                  (sid, run["id"], json.dumps(info), now, now, 1 if run.get("exited") else 0))
        c.executemany("INSERT INTO ftst_bars(session_id, run_id, id, state, updated) VALUES (?,?,?,?,?) "
                      "ON CONFLICT(session_id, run_id, id) DO UPDATE SET state=excluded.state, updated=excluded.updated",
                      [(sid, run["id"], b["id"], json.dumps(b), now) for b in bars])
    return {"ok": True}


@app.post("/api/dashboards/check")
def ftst_check(x_ftst_api: Optional[str] = Header(None)):
    return {"ok": True} if _ftst_sid(x_ftst_api) else _ftst_err(404, "unknown dashboard key")


@app.get("/api/dashboard")
def ftst_dashboard(x_ftst_api: Optional[str] = Header(None)):
    sid = _ftst_sid(x_ftst_api)
    if not sid:
        return _ftst_err(404, "unknown dashboard key")
    now = time.time()
    return {"now": now, "runs": ftst_runs(sid, now)}


# --- the Progress tab ---
def _host_of(url: Optional[str]) -> str:
    u = (url or "").strip().lower()
    if "://" not in u:
        u = "http://" + u
    return (urllib.parse.urlsplit(u).hostname or "")


def ftst_support(vals: dict, key: str, here: str) -> dict:
    """Does a system export all FTST_* variables, pointing at this server with this session's key?"""
    missing = [v for v in FTST_VARS if not (vals.get(v) or "").strip()]
    api = (vals.get("FTST_API") or "").strip()
    host = (vals.get("FTST_HOST") or "").strip()
    key_ok = None if not api else (api == key or (api in _SELF_KEY_REFS and (vals.get("SYSHEALTH_API") or key) == key))
    if not host:
        host_ok = None
    elif host in _SELF_URL_REFS:
        host_ok = _host_of(vals.get("SYSHEALTH_URL")) in ("", here)
    else:
        host_ok = _host_of(host) == here
    return {"ok": not missing and key_ok is not False and host_ok is not False, "missing": missing,
            "key_ok": key_ok, "host_ok": host_ok, "host": host or None}


def _most_common(values: list) -> Optional[str]:
    values = [v for v in values if v]
    return max(set(values), key=values.count) if values else None


@app.get("/api/ftst")
def ftst_overview(request: Request, sid: str = Depends(current_session), x_syshealth_key: str = Header("")):
    now = time.time()
    here = request.url.hostname or ""
    rows = db.q("SELECT id, hostname, display_name, last_seen, env FROM systems WHERE session_id=? "
                "ORDER BY COALESCE(display_name, hostname) COLLATE NOCASE", (sid,))
    systems, envs, by_host = [], [], {}
    for r in rows:
        vals = {e.get("name"): e.get("value") for e in _loads(r["env"], []) or [] if isinstance(e, dict)}
        envs.append(vals)
        systems.append({"id": r["id"], "name": _name(r), "hostname": r["hostname"],
                        "status": _status(r["last_seen"], now), "ftst": ftst_support(vals, x_syshealth_key.strip(), here)})
        by_host.setdefault((r["hostname"] or "").lower(), r["id"])
        by_host.setdefault((r["hostname"] or "").lower().split(".")[0], r["id"])
    runs = ftst_runs(sid, now)
    for run in runs:
        h = (run.get("host") or "").lower()
        run["system_id"] = by_host.get(h) or by_host.get(h.split(".")[0])
    # the Caddy login the clients already use for SysHealth is the one FTST needs too
    unlit = lambda v: v.replace("\\$", "$") if v else v  # noqa: E731
    defaults = {"user": unlit(_most_common([v.get("SYSHEALTH_USER") for v in envs])),
                "password": unlit(_most_common([v.get("SYSHEALTH_PASSWORD") for v in envs]))}
    return {"now": now, "runs": runs, "systems": systems, "defaults": defaults}


@app.delete("/api/ftst/runs")
def ftst_clear_finished(sid: str = Depends(current_session)):
    done = [r["id"] for r in ftst_runs(sid, time.time(), limit=100000) if r["status"] in ("finished", "stopped", "lost")]
    with db.tx() as c:
        for rid in done:
            c.execute("DELETE FROM ftst_bars WHERE session_id=? AND run_id=?", (sid, rid))
            c.execute("DELETE FROM ftst_runs WHERE session_id=? AND id=?", (sid, rid))
    return {"deleted": len(done)}


@app.delete("/api/ftst/runs/{run_id}")
def ftst_delete_run(run_id: str, sid: str = Depends(current_session)):
    with db.tx() as c:
        c.execute("DELETE FROM ftst_bars WHERE session_id=? AND run_id=?", (sid, run_id))
        n = c.execute("DELETE FROM ftst_runs WHERE session_id=? AND id=?", (sid, run_id)).rowcount
    if not n:
        raise HTTPException(404, "Unknown run")
    return {"ok": True}


class FtstPropagate(BaseModel):
    systems: list[str] | Literal["all"]
    host: str = Field(min_length=1, max_length=500)
    user: str = Field("", max_length=200)
    password: str = Field("", max_length=500)


@app.post("/api/ftst/propagate")
def ftst_propagate(body: FtstPropagate, sid: str = Depends(current_session), x_syshealth_key: str = Header("")):
    """Write FTST_HOST/USER/PASSWORD and FTST_API (= this session's key) into ~/.bashrc of the systems."""
    if not body.user.strip() or not body.password:
        raise HTTPException(400, "User and password are required")
    # bashrc values are double-quoted, so a literal "$" (e.g. in a password) must be written as "\$"
    lit = lambda v: v.replace("$", "\\$")  # noqa: E731
    want = {"FTST_HOST": lit(body.host.strip().rstrip("/")), "FTST_USER": lit(body.user.strip()),
            "FTST_PASSWORD": lit(body.password), "FTST_API": x_syshealth_key.strip()}
    if any("\n" in v or "\r" in v for v in want.values()):
        raise HTTPException(400, "Values cannot contain newlines")
    rows = db.q("SELECT id, hostname, display_name, env FROM systems WHERE session_id=?", (sid,))
    if body.systems != "all":
        wanted = set(body.systems)
        rows = [r for r in rows if r["id"] in wanted]
    if not rows:
        raise HTTPException(400, "No systems selected")
    results = []
    for r in rows:
        current = {e.get("name"): e.get("value") for e in _loads(r["env"], []) or []}
        changed = [n for n, v in want.items() if current.get(n) != v]
        for n in changed:
            queue(r["id"], "env_set", {"name": n, "value": want[n]})
        results.append({"id": r["id"], "name": _name(r), "changed": changed})
    return {"ok": True, "results": results}


_HERE = Path(__file__).resolve().parent


@app.get("/install.sh")
def install_script(request: Request):
    """The client installer, with this server's URL filled in as the default."""
    for cand in (_HERE.parent / "install.sh", _HERE.parent.parent / "install.sh"):
        if cand.is_file():
            base = str(request.base_url).rstrip("/")
            text = (cand.read_text().replace("__SYSHEALTH_DEFAULT_URL__", base)
                    .replace("__SYSHEALTH_FALLBACK_PACKAGE__", GITHUB_SPEC))
            return PlainTextResponse(text, media_type="text/x-shellscript")
    raise HTTPException(404, "install.sh not found")


@app.get("/api/health")
def health():
    return {"ok": True}


app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
