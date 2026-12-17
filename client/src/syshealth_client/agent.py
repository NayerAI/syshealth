"""The SysHealth agent: heartbeats, command polling and file edits."""

from __future__ import annotations

import base64
import fcntl
import json
import logging
import os
import pwd
import shutil
import socket
import ssl
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass
from pathlib import Path

from . import __version__, agents, bashrc, slurm, sshkeys, update
from .metrics import Collector

log = logging.getLogger("syshealth")
DEFAULT_URL = "https://syshealth.wsbrg.com"


@dataclass
class Target:
    """The user whose ~/.bashrc and ~/.ssh are reported and managed."""

    name: str
    uid: int
    gid: int
    home: Path

    @classmethod
    def resolve(cls, name: str | None) -> "Target":
        if name:
            pw = pwd.getpwnam(name)
        else:
            pw = pwd.getpwuid(os.getuid())
        return cls(pw.pw_name, pw.pw_uid, pw.pw_gid, Path(pw.pw_dir))

    @property
    def bashrc(self) -> Path:
        return self.home / ".bashrc"

    @property
    def ssh_dir(self) -> Path:
        return self.home / ".ssh"

    @property
    def authorized_keys(self) -> Path:
        return self.ssh_dir / "authorized_keys"


def state_dir(target: Target) -> Path:
    d = target.home / ".config" / "syshealth"
    d.mkdir(parents=True, exist_ok=True)
    _chown(d, target)
    return d


def agent_id(target: Target) -> str:
    p = state_dir(target) / "agent_id"
    if p.exists():
        v = p.read_text().strip()
        if v:
            return v
    v = str(uuid.uuid4())
    p.write_text(v + "\n")
    _chown(p, target)
    return v


def _chown(path: Path, target: Target) -> None:
    if os.geteuid() == 0:
        try:
            os.chown(path, target.uid, target.gid)
        except OSError:
            pass


def write_atomic(path: Path, content: str, target: Target, mode: int, backup: bool = True) -> None:
    """Write ``content`` to ``path`` atomically, keeping a one-step backup."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if backup and path.exists():
        bak = path.with_name(path.name + ".syshealth.bak")
        shutil.copy2(path, bak)
        _chown(bak, target)
    if path.exists():
        mode = path.stat().st_mode & 0o777
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(content)
        os.chmod(tmp, mode)
        if os.geteuid() == 0:
            os.chown(tmp, target.uid, target.gid)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


class Config:
    """Settings come from the target user's ~/.bashrc (re-read every cycle)."""

    def __init__(self, target: Target, server: str | None = None):
        self.target = target
        self._server_override = server

    def values(self) -> dict[str, str]:
        try:
            content = self.target.bashrc.read_text(errors="replace")
        except OSError:
            content = ""
        found = {v["name"]: v["value"] for v in bashrc.env_vars(content)}
        out = {}
        for k in ("SYSHEALTH_URL", "SYSHEALTH_API", "SYSHEALTH_USER", "SYSHEALTH_PASSWORD"):
            v = found.get(k) or os.environ.get(k)
            if v:
                out[k] = os.path.expandvars(v)
        out.setdefault("SYSHEALTH_URL", DEFAULT_URL)
        if self._server_override:
            out["SYSHEALTH_URL"] = self._server_override
        return out


class Api:
    def __init__(self, config: Config):
        self.config = config
        self._ctx = ssl.create_default_context()

    def request(self, method: str, path: str, body: dict | None = None, timeout: float = 30) -> dict:
        cfg = self.config.values()
        base = cfg.get("SYSHEALTH_URL")
        if not base:
            raise RuntimeError("SYSHEALTH_URL is not set in ~/.bashrc")
        if not cfg.get("SYSHEALTH_API"):
            raise RuntimeError("SYSHEALTH_API is not set in ~/.bashrc")
        headers = {
            "Content-Type": "application/json",
            "X-SysHealth-Key": cfg["SYSHEALTH_API"],
            "User-Agent": f"syshealth-client/{__version__}",
        }
        if cfg.get("SYSHEALTH_USER"):
            tok = f"{cfg['SYSHEALTH_USER']}:{cfg.get('SYSHEALTH_PASSWORD', '')}"
            headers["Authorization"] = "Basic " + base64.b64encode(tok.encode()).decode()
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(base.rstrip("/") + path, data=data, method=method, headers=headers)
        with urllib.request.urlopen(req, timeout=timeout, context=self._ctx) as resp:
            raw = resp.read()
        return json.loads(raw) if raw else {}


class Agent:
    def __init__(self, target: Target, server: str | None = None, interval: float = 15):
        self.target = target
        self.config = Config(target, server)
        self.api = Api(self.config)
        self.collector = Collector()
        self.interval = interval
        self.id = agent_id(target)
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._file_lock = threading.Lock()
        self._restart = False
        self._result_data: dict | None = None
        self.agents = agents.Agents(target, state_dir(target), self._bashrc_env)
        self.slurm = slurm.Slurm(target.name, self.agents.run, self._login_path)

    def _login_path(self) -> str:
        r = self.agents.run(["bash", "-lc", 'printf %s "$PATH"'], timeout=20)
        return r.stdout if r.returncode == 0 else ""

    def _bashrc_env(self) -> dict:
        try:
            content = self.target.bashrc.read_text(errors="replace")
        except OSError:
            return {}
        return {v["name"]: v["value"] for v in bashrc.env_vars(content)}

    # --------------------------------------------------------------- payload
    def snapshot(self) -> dict:
        data = self.collector.collect()
        try:
            content = self.target.bashrc.read_text(errors="replace")
        except OSError:
            content = ""
        return {
            "id": self.id,
            "client_version": __version__,
            "username": self.target.name,
            "fqdn": socket.getfqdn(),
            "metrics": data,
            "ssh": {
                "public_keys": sshkeys.public_keys(self.target.ssh_dir),
                "authorized_keys": sshkeys.authorized_keys(self.target.authorized_keys),
            },
            "env": bashrc.env_vars(content),
            "bashrc_exists": self.target.bashrc.exists(),
            "agents": self.agents.report(),
            "slurm": self.slurm.report(),
        }

    # -------------------------------------------------------------- commands
    def execute(self, cmd: dict) -> tuple[bool, str]:
        kind, p = cmd.get("kind"), cmd.get("payload") or {}
        if kind == "agent_probe":
            self._result_data = self.agents.probe()
            return True, "checked agent tools"
        if kind == "agent_launch":
            ok, msg, data = self.agents.launch(p)
            self._result_data = data
            return ok, msg
        if kind == "agent_stop":
            return self.agents.stop(p.get("name", ""))
        if kind == "slurm_refresh":
            if not self.slurm.find():
                return False, "Slurm was not found on this system"
            self.slurm.refresh(force=True)
            return True, "Slurm data refreshed"
        if kind == "agent_watch":
            return True, self.agents.watch(p.get("name", ""), self._post_screen)
        with self._file_lock:
            if kind == "env_set":
                content = _read_or_empty(self.target.bashrc)
                new, what = bashrc.set_var(content, p["name"], p.get("value", ""))
                write_atomic(self.target.bashrc, new, self.target, 0o644)
                return True, f"{p['name']} {what}"
            if kind == "env_delete":
                content = _read_or_empty(self.target.bashrc)
                new, removed = bashrc.delete_var(content, p["name"])
                if not removed:
                    return True, f"{p['name']} was not set"
                write_atomic(self.target.bashrc, new, self.target, 0o644)
                return True, f"{p['name']} removed"
            if kind == "env_rename":
                content = _read_or_empty(self.target.bashrc)
                new, done = bashrc.rename_var(content, p["name"], p["new_name"], p.get("value"))
                if not done:
                    return True, f"{p['name']} was not set"
                write_atomic(self.target.bashrc, new, self.target, 0o644)
                return True, f"{p['name']} renamed to {p['new_name']}"
            if kind == "self_update":
                spec = p.get("spec") or update.PYPI_NAME
                if p.get("version") and p["version"] == __version__:
                    return True, f"already on {__version__}"
                ok, msg = update.upgrade(spec, self.target.home, run_as=self.target.name)
                self._restart = ok
                return ok, msg
            if kind == "ssh_keygen":
                ok, msg, line = sshkeys.generate_key(self.target.ssh_dir, self.target.name,
                                                     uid=self.target.uid, gid=self.target.gid)
                if line:
                    self._result_data = {"public_key": line}
                return ok, msg
            if kind == "authorized_key_add":
                ak = self.target.authorized_keys
                if not self.target.ssh_dir.exists():
                    self.target.ssh_dir.mkdir(mode=0o700)
                    _chown(self.target.ssh_dir, self.target)
                new, added = sshkeys.add_key(_read_or_empty(ak), p["key"])
                if not added:
                    return True, "key already authorized"
                write_atomic(ak, new, self.target, 0o600)
                return True, "key added"
            if kind == "authorized_key_remove":
                ak = self.target.authorized_keys
                new, n = sshkeys.remove_keys(_read_or_empty(ak), set(p.get("blobs") or []))
                if n:
                    write_atomic(ak, new, self.target, 0o600)
                return True, f"removed {n} key(s)"
        return False, f"unknown command {kind!r}"

    def _command_loop(self) -> None:
        backoff = 5
        while not self._stop.is_set():
            try:
                res = self.api.request("GET", f"/api/agent/commands?id={self.id}&wait=25", timeout=40)
                backoff = 5
                cmds = res.get("commands") or []
                for cmd in cmds:
                    try:
                        self._result_data = None
                        ok, msg = self.execute(cmd)
                    except Exception as e:  # report every failure back to the dashboard
                        ok, msg = False, f"{type(e).__name__}: {e}"
                    log.info("command %s %s: %s", cmd.get("id"), cmd.get("kind"), msg)
                    try:
                        self.api.request("POST", f"/api/agent/commands/{cmd['id']}/result",
                                         {"id": self.id, "ok": ok, "message": msg, "data": self._result_data})
                    except Exception as e:
                        log.warning("could not report command result: %s", e)
                    if self._restart:
                        update.restart()
                if cmds:
                    self._wake.set()  # send fresh state right away
            except Exception as e:
                log.debug("command poll failed: %s", e)
                self._stop.wait(backoff)
                backoff = min(backoff * 2, 60)

    def _post_screen(self, body: dict) -> dict:
        return self.api.request("POST", "/api/agent/screen", dict(body, id=self.id), timeout=20)

    def heartbeat(self) -> dict:
        res = self.api.request("POST", "/api/agent/heartbeat", self.snapshot())
        iv = res.get("interval")
        if isinstance(iv, (int, float)) and 2 <= iv <= 3600:
            self.interval = float(iv)
        return res

    def run(self) -> None:
        log.info("syshealth-client %s starting (id %s, user %s)", __version__, self.id, self.target.name)
        threading.Thread(target=self._command_loop, daemon=True, name="commands").start()
        failures = 0
        while not self._stop.is_set():
            try:
                self.heartbeat()
                if failures:
                    log.info("heartbeat ok again after %d failure(s)", failures)
                failures = 0
            except urllib.error.HTTPError as e:
                failures += 1
                log.warning("heartbeat rejected: HTTP %s %s", e.code, e.reason)
            except Exception as e:
                failures += 1
                log.warning("heartbeat failed: %s", e)
            self._wake.wait(self.interval)
            self._wake.clear()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()


def _read_or_empty(p: Path) -> str:
    try:
        return p.read_text()
    except FileNotFoundError:
        return ""


def acquire_lock(target: Target, wait: bool):
    """Single-instance lock. Returns the open lock file, or None if taken and not waiting."""
    f = open(state_dir(target) / "agent.lock", "a+")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
    except BlockingIOError:
        f.close()
        return None
    f.seek(0)
    f.truncate()
    f.write(str(os.getpid()))
    f.flush()
    return f


def running_pid(target: Target) -> int | None:
    p = state_dir(target) / "agent.lock"
    if not p.exists():
        return None
    with open(p, "a+") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            f.seek(0)
            txt = f.read().strip()
            return int(txt) if txt.isdigit() else -1
        fcntl.flock(f, fcntl.LOCK_UN)
    return None


def setup_logging(verbose: bool, log_file: str | None = None) -> None:
    from logging.handlers import RotatingFileHandler

    handler: logging.Handler
    if log_file:
        handler = RotatingFileHandler(log_file, maxBytes=5 << 20, backupCount=2)
    else:
        handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(logging.DEBUG if verbose else logging.INFO)
