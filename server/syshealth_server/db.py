"""SQLite storage. Everything lives in one file under the data directory."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS systems (
    id TEXT PRIMARY KEY,
    hostname TEXT NOT NULL,
    display_name TEXT,
    username TEXT,
    client_version TEXT,
    first_seen REAL NOT NULL,
    last_seen REAL NOT NULL,
    state TEXT,          -- latest metrics (JSON)
    ssh TEXT,            -- public_keys + authorized_keys (JSON)
    env TEXT             -- exported bashrc variables (JSON)
);
CREATE TABLE IF NOT EXISTS samples (
    system_id TEXT NOT NULL,
    ts REAL NOT NULL,
    cpu REAL, mem REAL, swap REAL, disk REAL, load1 REAL, iowait REAL,
    fd_pct REAL, io_util REAL, arc_hit REAL
);
CREATE INDEX IF NOT EXISTS samples_sys_ts ON samples(system_id, ts);
CREATE TABLE IF NOT EXISTS uptime (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id TEXT NOT NULL,
    start REAL NOT NULL,
    end REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS uptime_sys ON uptime(system_id, end);
CREATE TABLE IF NOT EXISTS commands (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',  -- pending | sent | done | failed
    attempts INTEGER NOT NULL DEFAULT 0,
    result TEXT,
    created REAL NOT NULL,
    updated REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS commands_sys ON commands(system_id, status);
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    key_hash TEXT NOT NULL UNIQUE,   -- sha256 of the API key; the key itself is never stored
    name TEXT NOT NULL,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS ftst_runs (      -- ftst progress reports (FTST_API = session key)
    session_id TEXT NOT NULL,
    id TEXT NOT NULL,
    info TEXT NOT NULL,
    first_seen REAL NOT NULL,
    last_seen REAL NOT NULL,
    exited INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, id)
);
CREATE INDEX IF NOT EXISTS ftst_runs_seen ON ftst_runs(last_seen);
CREATE TABLE IF NOT EXISTS ftst_bars (
    session_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    id TEXT NOT NULL,
    state TEXT NOT NULL,
    updated REAL NOT NULL,
    PRIMARY KEY (session_id, run_id, id)
);
CREATE TABLE IF NOT EXISTS cluster_samples (   -- Slurm history per cluster and user (login nodes merged)
    session_id TEXT NOT NULL,
    cluster TEXT NOT NULL,
    user TEXT NOT NULL,
    ts REAL NOT NULL,
    fairshare REAL, eff_usage REAL, norm_shares REAL,
    run_jobs INTEGER, run_cpus INTEGER, run_gpus INTEGER, run_nodes INTEGER,
    pend_jobs INTEGER, pend_cpus INTEGER, pend_gpus INTEGER
);
CREATE INDEX IF NOT EXISTS cluster_samples_key ON cluster_samples(session_id, cluster, user, ts);
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


class DB:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA synchronous=NORMAL")
        self.conn.executescript(SCHEMA)
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(systems)")}
        if "session_id" not in cols:
            self.conn.execute("ALTER TABLE systems ADD COLUMN session_id TEXT")
        if "agents" not in cols:
            self.conn.execute("ALTER TABLE systems ADD COLUMN agents TEXT")  # tmux sessions + agent tools (JSON)
        if "slurm" not in cols:
            self.conn.execute("ALTER TABLE systems ADD COLUMN slurm TEXT")  # Slurm jobs, fair share, partitions (JSON)
        self.conn.execute("CREATE INDEX IF NOT EXISTS systems_session ON systems(session_id)")
        self.lock = threading.RLock()

    def q(self, sql: str, args: tuple | list = ()) -> list[sqlite3.Row]:
        with self.lock:
            return self.conn.execute(sql, args).fetchall()

    def one(self, sql: str, args: tuple | list = ()) -> sqlite3.Row | None:
        rows = self.q(sql, args)
        return rows[0] if rows else None

    def x(self, sql: str, args: tuple | list = ()) -> int:
        with self.lock:
            cur = self.conn.execute(sql, args)
            return cur.lastrowid or cur.rowcount

    def tx(self):
        return _Tx(self)

    # ---------------------------------------------------------------- helpers
    def get_setting(self, key: str, default=None):
        r = self.one("SELECT value FROM settings WHERE key=?", (key,))
        return json.loads(r["value"]) if r else default

    def set_setting(self, key: str, value) -> None:
        self.x("INSERT INTO settings(key, value) VALUES(?, ?) "
               "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, json.dumps(value)))

    def prune(self, retention_days: float, ftst_retention_days: float = 7) -> None:
        cutoff = time.time() - retention_days * 86400
        with self.tx():
            if ftst_retention_days > 0:
                old = time.time() - ftst_retention_days * 86400
                self.conn.execute("DELETE FROM ftst_bars WHERE (session_id, run_id) IN "
                                  "(SELECT session_id, id FROM ftst_runs WHERE last_seen < ?)", (old,))
                self.conn.execute("DELETE FROM ftst_runs WHERE last_seen < ?", (old,))
            self.conn.execute("DELETE FROM samples WHERE ts < ?", (cutoff,))
            self.conn.execute("DELETE FROM cluster_samples WHERE ts < ?", (cutoff,))
            self.conn.execute("DELETE FROM uptime WHERE end < ?", (cutoff,))
            self.conn.execute("DELETE FROM commands WHERE updated < ? AND status IN ('done','failed')",
                              (cutoff,))


class _Tx:
    def __init__(self, db: DB):
        self.db = db

    def __enter__(self):
        self.db.lock.acquire()
        self.db.conn.execute("BEGIN")
        return self.db.conn

    def __exit__(self, exc_type, *_):
        try:
            self.db.conn.execute("ROLLBACK" if exc_type else "COMMIT")
        finally:
            self.db.lock.release()
