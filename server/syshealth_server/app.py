"""SysHealth server: agent API + dashboard API + static web UI.

Dashboard routes have no auth of their own (Caddy's basic auth sits in front).
Agent routes additionally require the shared key from ``SYSHEALTH_API``.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import os
import time
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .db import DB

DATA_DIR = Path(os.environ.get("SYSHEALTH_DATA_DIR", "/data"))
API_KEY = os.environ.get("SYSHEALTH_API") or os.environ.get("SYSHEALTH_API_KEY") or ""
INTERVAL = float(os.environ.get("SYSHEALTH_INTERVAL", "15"))
DOWN_AFTER = float(os.environ.get("SYSHEALTH_DOWN_AFTER", str(max(60.0, INTERVAL * 4))))
RETENTION_DAYS = float(os.environ.get("SYSHEALTH_RETENTION_DAYS", "30"))
REDELIVER_AFTER = 120.0
STATIC_DIR = Path(__file__).parent / "static"

db = DB(DATA_DIR / "syshealth.db")
_waiters: dict[str, asyncio.Event] = {}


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


def _check_key(key: Optional[str]) -> None:
    if not API_KEY:
        raise HTTPException(503, "Server has no SYSHEALTH_API key configured")
    if not key or not hmac.compare_digest(key.encode(), API_KEY.encode()):
        raise HTTPException(401, "Invalid API key")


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


def _system_or_404(system_id: str):
    row = db.one("SELECT * FROM systems WHERE id=?", (system_id,))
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
    _check_key(x_syshealth_key)
    now = time.time()
    m = hb.metrics or {}
    hostname = (m.get("hostname") or hb.fqdn or hb.id)[:200]
    disks = m.get("disks") or []
    procs = (m.get("files") or {}).get("processes") or []
    io = m.get("disk_io") or []
    arc = ((m.get("zfs") or {}).get("arc")) or {}
    cpu = m.get("cpu") or {}
    mem = m.get("memory") or {}
    with db.tx() as c:
        exists = c.execute("SELECT 1 FROM systems WHERE id=?", (hb.id,)).fetchone()
        state = json.dumps(m)
        ssh = json.dumps(hb.ssh or {})
        env = json.dumps(hb.env or [])
        if exists:
            c.execute("UPDATE systems SET hostname=?, username=?, client_version=?, last_seen=?, "
                      "state=?, ssh=?, env=? WHERE id=?",
                      (hostname, hb.username, hb.client_version, now, state, ssh, env, hb.id))
        else:
            c.execute("INSERT INTO systems(id, hostname, username, client_version, first_seen, last_seen, "
                      "state, ssh, env) VALUES (?,?,?,?,?,?,?,?,?)",
                      (hb.id, hostname, hb.username, hb.client_version, now, now, state, ssh, env))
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
    _check_key(x_syshealth_key)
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


@app.post("/api/agent/commands/{cid}/result")
def agent_command_result(cid: int, res: CommandResult, x_syshealth_key: Optional[str] = Header(None)):
    _check_key(x_syshealth_key)
    db.x("UPDATE commands SET status=?, result=?, updated=? WHERE id=? AND system_id=?",
         ("done" if res.ok else "failed", res.message[:2000], time.time(), cid, res.id))
    return {"ok": True}


# ========================================================= dashboard API
@app.get("/api/config")
def config():
    return {"interval": INTERVAL, "down_after": DOWN_AFTER, "retention_days": RETENTION_DAYS,
            "api_key_configured": bool(API_KEY), "now": time.time()}


@app.get("/api/systems")
def list_systems():
    now = time.time()
    rows = db.q("SELECT * FROM systems ORDER BY COALESCE(display_name, hostname) COLLATE NOCASE")
    out = []
    for r in rows:
        s = summary(r, now)
        s["pending"] = _pending_count(r["id"])
        out.append(s)
    return {"now": now, "systems": out}


@app.get("/api/systems/{system_id}")
def get_system(system_id: str):
    r = _system_or_404(system_id)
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
def patch_system(system_id: str, patch: SystemPatch):
    _system_or_404(system_id)
    name = (patch.display_name or "").strip() or None
    db.x("UPDATE systems SET display_name=? WHERE id=?", (name, system_id))
    return {"ok": True}


@app.delete("/api/systems/{system_id}")
def delete_system(system_id: str):
    _system_or_404(system_id)
    with db.tx() as c:
        for t in ("samples", "uptime", "commands"):
            c.execute(f"DELETE FROM {t} WHERE system_id=?", (system_id,))
        c.execute("DELETE FROM systems WHERE id=?", (system_id,))
    return {"ok": True}


@app.get("/api/systems/{system_id}/history")
def history(system_id: str, hours: float = Query(24, gt=0, le=24 * 90), points: int = Query(240, ge=10, le=2000)):
    _system_or_404(system_id)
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
def availability(hours: float = Query(24, gt=0, le=24 * 90), system: Optional[str] = None):
    now = time.time()
    start = now - hours * 3600
    sysrows = db.q("SELECT * FROM systems" + (" WHERE id=?" if system else ""), (system,) if system else ())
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
def list_commands(system: Optional[str] = None, limit: int = Query(50, ge=1, le=500)):
    sql = ("SELECT c.*, COALESCE(s.display_name, s.hostname) AS system_name FROM commands c "
           "LEFT JOIN systems s ON s.id=c.system_id")
    args: list = []
    if system:
        sql += " WHERE c.system_id=?"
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
def _systems_full() -> list[dict]:
    rows = db.q("SELECT * FROM systems")
    now = time.time()
    return [{"row": r, "ssh": _loads(r["ssh"], {}) or {}, "status": _status(r["last_seen"], now)} for r in rows]


def _key_brief(k: dict) -> dict:
    return {"fingerprint": k.get("fingerprint"), "type": k.get("type"), "comment": k.get("comment"),
            "file": k.get("file")}


@app.get("/api/graph")
def graph():
    systems = _systems_full()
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
    for r in db.q("SELECT id, system_id, kind, payload, status FROM commands "
                  "WHERE kind IN ('authorized_key_add','authorized_key_remove') AND status IN ('pending','sent')"):
        p = _loads(r["payload"], {})
        pending.append({"id": r["id"], "op": "add" if r["kind"] == "authorized_key_add" else "remove",
                        "source": p.get("source"), "target": r["system_id"]})
    failed = []
    for r in db.q("SELECT c.id, c.system_id, c.kind, c.payload, c.result, c.updated FROM commands c "
                  "WHERE kind IN ('authorized_key_add','authorized_key_remove') AND status='failed' "
                  "AND updated > ? ORDER BY id DESC LIMIT 20", (time.time() - 600,)):
        p = _loads(r["payload"], {})
        failed.append({"id": r["id"], "source": p.get("source"), "target": r["system_id"],
                       "op": "add" if r["kind"] == "authorized_key_add" else "remove", "result": r["result"]})
    layout = db.get_setting("graph_layout", {}) or {}
    return {"nodes": nodes, "edges": edges, "pending": pending, "failed": failed, "layout": layout}


class ConnectionIn(BaseModel):
    source: str
    target: str
    fingerprint: Optional[str] = None


@app.post("/api/connections")
def add_connection(c: ConnectionIn):
    if c.source == c.target:
        raise HTTPException(400, "A system cannot connect to itself")
    src = _system_or_404(c.source)
    _system_or_404(c.target)
    keys = (_loads(src["ssh"], {}) or {}).get("public_keys") or []
    if not keys:
        raise HTTPException(400, f"{_name(src)} has no SSH public key in ~/.ssh/*.pub")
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
def delete_connection(source: str, target: str):
    src = _system_or_404(source)
    tgt = _system_or_404(target)
    pubs = {k["blob"] for k in (_loads(src["ssh"], {}) or {}).get("public_keys") or [] if k.get("blob")}
    present = [k["blob"] for k in (_loads(tgt["ssh"], {}) or {}).get("authorized_keys") or []
               if k.get("blob") in pubs]
    if not present:
        raise HTTPException(404, "No such connection")
    cid = queue(target, "authorized_key_remove", {"blobs": sorted(set(present)), "source": source})
    return {"ok": True, "command": cid}


@app.put("/api/graph/layout")
async def save_layout(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "expected an object")
    clean = {}
    for k, v in body.items():
        if isinstance(v, dict) and isinstance(v.get("x"), (int, float)) and isinstance(v.get("y"), (int, float)):
            clean[str(k)[:64]] = {"x": float(v["x"]), "y": float(v["y"])}
    db.set_setting("graph_layout", clean)
    return {"ok": True}


# -------------------------------------------------------------- env vars
class EnvOp(BaseModel):
    systems: list[str] | Literal["all"]
    action: Literal["set", "delete", "rename"]
    name: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]*$")
    value: Optional[str] = None
    new_name: Optional[str] = Field(None, pattern=r"^[A-Za-z_][A-Za-z0-9_]*$")


@app.post("/api/env")
def env_op(op: EnvOp):
    rows = db.q("SELECT id, hostname, display_name, env FROM systems")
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
