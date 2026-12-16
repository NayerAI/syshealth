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
                db.prune(RETENTION_DAYS)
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
        if exists:
            c.execute("UPDATE systems SET hostname=?, username=?, client_version=?, last_seen=?, "
                      "state=?, ssh=?, env=? WHERE id=?",
                      (hostname, hb.username, hb.client_version, now, state, ssh, env, hb.id))
        else:
            c.execute("INSERT INTO systems(id, session_id, hostname, username, client_version, first_seen, "
                      "last_seen, state, ssh, env) VALUES (?,?,?,?,?,?,?,?,?,?)",
                      (hb.id, sid, hostname, hb.username, hb.client_version, now, now, state, ssh, env))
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
            "now": time.time()}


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
           "JOIN systems s ON s.id=c.system_id WHERE s.session_id=?")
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
GITHUB_INIT = "https://raw.githubusercontent.com/NayerAI/syshealth/main/client/src/syshealth_client/__init__.py"
GITHUB_SPEC = "syshealth-client @ https://github.com/NayerAI/syshealth/archive/refs/heads/main.tar.gz#subdirectory=client"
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


def latest_client() -> dict:
    """Newest client on PyPI or GitHub main (cached 30 min, failures 5 min)."""
    pinned_v, pinned_spec = os.environ.get("SYSHEALTH_CLIENT_VERSION"), os.environ.get("SYSHEALTH_CLIENT_SPEC")
    if pinned_v:  # pin clients to a version (and optionally a pip/uv spec)
        return {"version": pinned_v, "source": "pinned", "spec": pinned_spec or f"syshealth-client=={pinned_v}"}
    with _latest_lock:
        if time.time() - _latest["at"] < (1800 if _latest.get("version") else 300):
            return {k: v for k, v in _latest.items() if k != "at"}
        found = []
        try:
            found.append((json.loads(_fetch(PYPI_JSON))["info"]["version"], "pypi"))
        except Exception:
            pass
        try:
            m = re.search(r'__version__\s*=\s*"([^"]+)"', _fetch(GITHUB_INIT))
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
def clients_info(sid: str = Depends(current_session)):
    info = latest_client()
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


# ------------------------------------------------------------------ FTST
# The Progress tab shows an ftst dashboard (github.com/NayerAI/ftst, unchanged).
# The browser never talks to ftst directly: this server calls it over the
# internal Docker network (no Caddy basic auth there). ftst has its own
# dashboard keys, so each session remembers one ftst key (in the settings
# table): the key the systems already use, one pasted in the dialog, or a
# fresh dashboard created on first use.
FTST_URL = os.environ.get("SYSHEALTH_FTST_URL", "http://ftst:8000").rstrip("/")
FTST_VARS = ("FTST_HOST", "FTST_USER", "FTST_PASSWORD", "FTST_API")
_ftst_probed: dict[str, float] = {}  # session -> last time we looked for a usable key in the systems' env


class FtstError(Exception):
    pass


def _ftst_call(method: str, path: str, key: str = "", body: Optional[dict] = None) -> tuple[int, Any]:
    if not FTST_URL:
        raise FtstError("FTST is not configured (set SYSHEALTH_FTST_URL in app.env)")
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json", "User-Agent": "syshealth-server"}
    if key:
        headers["X-FTST-API"] = key
    req = urllib.request.Request(FTST_URL + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=4) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}
    except (OSError, ValueError) as e:
        reason = getattr(e, "reason", None) or e
        raise FtstError(f"Can't reach the FTST service at {FTST_URL}: {reason}") from None


def _ftst_key_valid(key: str) -> bool:
    code, _ = _ftst_call("POST", "/api/dashboards/check", key, {})
    return code == 200


def _ftst_session_key(sid: str, envs: list[dict]) -> Optional[str]:
    """The session's ftst key; adopts the key most systems already use if none is stored."""
    key = db.get_setting(f"ftst_key:{sid}")
    if key:
        return key
    if time.time() - _ftst_probed.get(sid, 0) < 60:
        return None
    _ftst_probed[sid] = time.time()
    seen = [(v.get("FTST_API") or "").strip() for v in envs]
    for cand in sorted({c for c in seen if c}, key=seen.count, reverse=True)[:5]:
        if _ftst_key_valid(cand):
            db.set_setting(f"ftst_key:{sid}", cand)
            return cand
    return None


def ftst_support(env: list, ftst_key: Optional[str]) -> dict:
    """Which FTST_* variables a system's ~/.bashrc exports, and whether FTST_API is the session's ftst key."""
    vals = {e.get("name"): e.get("value") for e in env or [] if isinstance(e, dict)}
    missing = [v for v in FTST_VARS if not (vals.get(v) or "").strip()]
    api = (vals.get("FTST_API") or "").strip()
    key_ok = (api == ftst_key) if api and ftst_key else None
    return {"ok": not missing and key_ok is not False, "missing": missing, "key_ok": key_ok,
            "host": vals.get("FTST_HOST"), "user": vals.get("FTST_USER")}


def _most_common(values: list) -> Optional[str]:
    values = [v for v in values if v]
    return max(set(values), key=values.count) if values else None


def _ftst_key_or_400(sid: str) -> str:
    key = db.get_setting(f"ftst_key:{sid}")
    if not key:
        raise HTTPException(400, "This session has no FTST dashboard yet")
    return key


@app.get("/api/ftst")
def ftst_overview(sid: str = Depends(current_session)):
    now = time.time()
    rows = db.q("SELECT id, hostname, display_name, last_seen, env FROM systems WHERE session_id=? "
                "ORDER BY COALESCE(display_name, hostname) COLLATE NOCASE", (sid,))
    envs = [{e.get("name"): e.get("value") for e in _loads(r["env"], []) or [] if isinstance(e, dict)} for r in rows]
    out = {"now": now, "url": FTST_URL, "ok": False, "error": None, "runs": [], "systems": [], "api_key": None}
    key = None
    try:
        key = _ftst_session_key(sid, envs)
        if key:
            code, data = _ftst_call("GET", "/api/dashboard", key)
            if code == 404:  # the dashboard was deleted on the ftst side
                db.x("DELETE FROM settings WHERE key=?", (f"ftst_key:{sid}",))
                key = None
                out["error"] = "The FTST dashboard of this session no longer exists. Set the FTST variables again."
            elif code != 200:
                out["error"] = f"FTST answered {code}: {data.get('error') or ''}".strip()
            else:
                out.update(ok=True, runs=data.get("runs") or [], ftst_now=data.get("now"), version=data.get("version"))
        else:
            out["ok"] = True
            out["no_key"] = True
    except FtstError as e:
        out["error"] = str(e)
    out["api_key"] = key
    by_host: dict[str, str] = {}
    for r, vals in zip(rows, envs):
        env = [{"name": k, "value": v} for k, v in vals.items()]
        out["systems"].append({"id": r["id"], "name": _name(r), "hostname": r["hostname"],
                               "status": _status(r["last_seen"], now), "ftst": ftst_support(env, key)})
        by_host.setdefault((r["hostname"] or "").lower(), r["id"])
        by_host.setdefault((r["hostname"] or "").lower().split(".")[0], r["id"])
    for run in out["runs"]:
        host = (run.get("host") or "").lower()
        run["system_id"] = by_host.get(host) or by_host.get(host.split(".")[0])
    unlit = lambda v: v.replace("\\$", "$") if v else v  # noqa: E731  (undo the escaping of ftst_propagate)
    out["defaults"] = {k: unlit(_most_common([v.get(n) for v in envs]))
                       for k, n in (("host", "FTST_HOST"), ("user", "FTST_USER"), ("password", "FTST_PASSWORD"))}
    return out


@app.delete("/api/ftst/runs")
def ftst_clear_finished(sid: str = Depends(current_session)):
    try:
        code, data = _ftst_call("DELETE", "/api/runs?finished=1", _ftst_key_or_400(sid))
    except FtstError as e:
        raise HTTPException(502, str(e))
    if code != 200:
        raise HTTPException(code, data.get("error") or "FTST error")
    return data


@app.delete("/api/ftst/runs/{run_id}")
def ftst_delete_run(run_id: str, sid: str = Depends(current_session)):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", run_id):
        raise HTTPException(400, "Invalid run id")
    try:
        code, data = _ftst_call("DELETE", f"/api/runs/{run_id}", _ftst_key_or_400(sid))
    except FtstError as e:
        raise HTTPException(502, str(e))
    if code != 200:
        raise HTTPException(code, data.get("error") or "FTST error")
    return data


class FtstPropagate(BaseModel):
    systems: list[str] | Literal["all"]
    host: str = Field(min_length=1, max_length=500)
    user: str = Field("", max_length=200)
    password: str = Field("", max_length=500)
    api_key: str = Field("", max_length=300)  # empty: keep the session's key, or create a dashboard


@app.post("/api/ftst/propagate")
def ftst_propagate(body: FtstPropagate, sid: str = Depends(current_session)):
    """Write FTST_HOST/USER/PASSWORD/API into ~/.bashrc of the systems."""
    if not body.user.strip() or not body.password:
        raise HTTPException(400, "User and password are required")
    rows = db.q("SELECT id, hostname, display_name, env FROM systems WHERE session_id=?", (sid,))
    if body.systems != "all":
        wanted = set(body.systems)
        rows = [r for r in rows if r["id"] in wanted]
    if not rows:
        raise HTTPException(400, "No systems selected")
    key = body.api_key.strip() or db.get_setting(f"ftst_key:{sid}") or ""
    try:
        if key and not _ftst_key_valid(key):
            raise HTTPException(400, "The FTST service doesn't know that API key")
        if not key:
            code, data = _ftst_call("POST", "/api/dashboards", "", {})
            if code != 201 or not data.get("key"):
                raise HTTPException(502, f"FTST could not create a dashboard: {data.get('error') or code}")
            key = data["key"]
    except FtstError as e:
        raise HTTPException(502, str(e))
    db.set_setting(f"ftst_key:{sid}", key)
    # bashrc values are double-quoted, so a literal "$" (e.g. in a password) must be written as "\$"
    lit = lambda v: v.replace("$", "\\$")  # noqa: E731
    want = {"FTST_HOST": lit(body.host.strip()), "FTST_USER": lit(body.user.strip()),
            "FTST_PASSWORD": lit(body.password), "FTST_API": key}
    if any("\n" in v or "\r" in v for v in want.values()):
        raise HTTPException(400, "Values cannot contain newlines")
    results = []
    for r in rows:
        current = {e.get("name"): e.get("value") for e in _loads(r["env"], []) or []}
        changed = [n for n, v in want.items() if current.get(n) != v]
        for n in changed:
            queue(r["id"], "env_set", {"name": n, "value": want[n]})
        results.append({"id": r["id"], "name": _name(r), "changed": changed})
    return {"ok": True, "api_key": key, "results": results}


_HERE = Path(__file__).resolve().parent


@app.get("/install.sh")
def install_script(request: Request):
    """The client installer, with this server's URL filled in as the default."""
    for cand in (_HERE.parent / "install.sh", _HERE.parent.parent / "install.sh"):
        if cand.is_file():
            base = str(request.base_url).rstrip("/")
            text = cand.read_text().replace("__SYSHEALTH_DEFAULT_URL__", base)
            return PlainTextResponse(text, media_type="text/x-shellscript")
    raise HTTPException(404, "install.sh not found")


@app.get("/api/health")
def health():
    return {"ok": True}


app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
