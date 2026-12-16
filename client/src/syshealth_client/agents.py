"""Coding agents (Claude Code, opencode) in tmux sessions, started from the dashboard.

Each agent runs in its own detached tmux session of the managed user, so it
keeps running when nobody watches and can be attached with
``tmux attach -t NAME`` over SSH. The dashboard sees the sessions through the
heartbeat and can show a live view of one session's screen and type into it:
while someone watches, a small thread here sends the screen whenever it
changes and receives the keys typed in the browser.

Only fixed commands are started (the agents, their installers and the Claude
Code sign-in); the dashboard picks one and passes a name, a folder and a few
checked options.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shlex
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Callable, Optional

log = logging.getLogger("syshealth")

NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
KEY_RE = re.compile(r"^(C-[a-z]|M-[a-z]|Enter|Escape|Tab|BTab|BSpace|DC|Up|Down|Left|Right|Home|End|PPage|NPage|Space|F[1-9]|F1[0-2])$")
PERMISSION_MODES = {"default", "acceptEdits", "plan", "auto", "bypassPermissions"}
CLAUDE_URL_RE = re.compile(r"https://claude\.ai/code[^\s'\"<>|│]*")
PROMPT_RE = re.compile(r"\((?:y/n|Y/n|y/N)\)|\[(?:y/N|Y/n|y/n)\]|Paste code|Press Enter", re.I)
PROBE_MAX_AGE = 600.0
SCREEN_SIZE = (140, 40)

# What each kind runs. Setup kinds end the session when they succeed, so a
# failure stays on screen.
COMMANDS = {
    "install_claude": "curl -fsSL https://claude.ai/install.sh | bash",
    "login_claude": "claude auth login",
    "install_opencode": "curl -fsSL https://opencode.ai/v2/install | bash",
}
AGENT_KINDS = ("claude", "opencode", "shell")
SETUP_KINDS = tuple(COMMANDS)
SETUP_SESSION = {"install_claude": "setup-claude", "login_claude": "login-claude",
                 "install_opencode": "setup-opencode"}
PROVIDER_VARS = ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY",
                 "GOOGLE_GENERATIVE_AI_API_KEY", "GROQ_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY",
                 "MISTRAL_API_KEY", "OPENCODE_API_KEY")


class Agents:
    def __init__(self, target, state_dir: Path, bashrc_env: Callable[[], dict]):
        self.target = target
        self.meta_path = state_dir / "agents.json"
        self.bashrc_env = bashrc_env
        self._probe: dict = {}
        self._probe_lock = threading.Lock()
        self._probing = False
        self._watchers: dict[str, "Watcher"] = {}
        self._lock = threading.Lock()

    # ------------------------------------------------------------ processes
    def _env(self) -> list[str]:
        """A clean login-like environment for the user (the service's own is minimal)."""
        h = str(self.target.home)
        try:
            import pwd
            shell = pwd.getpwnam(self.target.name).pw_shell or "/bin/bash"
        except (KeyError, ImportError):
            shell = "/bin/bash"
        path = [f"{h}/.local/bin", f"{h}/.opencode/bin", f"{h}/.claude/local", f"{h}/.bun/bin",
                f"{h}/.npm-global/bin", f"{h}/.cargo/bin", "/usr/local/bin", "/usr/bin", "/bin",
                "/usr/local/sbin", "/usr/sbin", "/sbin"]
        for p in (os.environ.get("PATH") or "").split(os.pathsep):
            if p and p not in path and not p.startswith("/root"):
                path.append(p)
        env = {"HOME": h, "USER": self.target.name, "LOGNAME": self.target.name, "SHELL": shell,
               "PATH": os.pathsep.join(path), "TERM": "xterm-256color",
               "LANG": os.environ.get("LANG") or "C.UTF-8"}
        run_dir = f"/run/user/{self.target.uid}"
        if os.path.isdir(run_dir):
            env["XDG_RUNTIME_DIR"] = run_dir
        return [f"{k}={v}" for k, v in env.items()]

    def _as_user(self) -> list[str]:
        if os.geteuid() == 0 and self.target.uid != 0 and shutil.which("runuser"):
            return ["runuser", "-u", self.target.name, "--"]
        return []

    def _cmd(self, args: list[str]) -> list[str]:
        return [*self._as_user(), "env", "-i", *self._env(), *args]

    def run(self, args: list[str], timeout: float = 15, cwd: Optional[str] = None) -> subprocess.CompletedProcess:
        return subprocess.run(self._cmd(args), capture_output=True, text=True, timeout=timeout,
                              cwd=cwd or str(self.target.home))

    def which(self, name: str) -> Optional[str]:
        for part in dict(e.split("=", 1) for e in self._env())["PATH"].split(os.pathsep):
            cand = os.path.join(part, name)
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                return cand
        return None

    def tmux(self, *args: str, timeout: float = 10) -> subprocess.CompletedProcess:
        return self.run(["tmux", *args], timeout=timeout)

    # ----------------------------------------------------------------- meta
    def _meta(self) -> dict:
        try:
            data = json.loads(self.meta_path.read_text())
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save_meta(self, data: dict) -> None:
        tmp = self.meta_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1))
        os.replace(tmp, self.meta_path)
        if os.geteuid() == 0:
            try:
                os.chown(self.meta_path, self.target.uid, self.target.gid)
            except OSError:
                pass

    # ---------------------------------------------------------------- probe
    def probe(self) -> dict:
        """Which tools are installed, and is Claude Code signed in? Takes a few seconds."""
        out: dict = {"at": time.time()}
        tmux = self.which("tmux")
        out["tmux"] = _first_line(self._try(["tmux", "-V"])) if tmux else None
        claude = self.which("claude")
        if claude:
            info: dict = {"version": _version(self._try(["claude", "--version"], 30))}
            raw = self._try(["claude", "auth", "status"], 30, any_code=True)
            try:
                st = json.loads(raw[raw.index("{"):]) if "{" in raw else {}
            except ValueError:
                st = {}
            info["logged_in"] = bool(st.get("loggedIn") or st.get("logged_in"))
            info["auth_method"] = st.get("authMethod") or ("unknown" if info["logged_in"] else "none")
            out["claude"] = info
        else:
            out["claude"] = None
        opencode = self.which("opencode")
        if opencode:
            info = {"version": _version(self._try(["opencode", "--version"], 30))}
            info["providers"] = self._opencode_providers()
            out["opencode"] = info
        else:
            out["opencode"] = None
        with self._probe_lock:
            self._probe = out
        return out

    def _opencode_providers(self) -> list[str]:
        found = []
        for p in (self.target.home / ".local/share/opencode/auth.json",):
            try:
                data = json.loads(p.read_text())
                if isinstance(data, dict):
                    found += [str(k) for k in data]
            except (OSError, ValueError):
                pass
        env = self.bashrc_env()
        found += [v for v in PROVIDER_VARS if env.get(v) or os.environ.get(v)]
        return sorted(set(found))

    def _try(self, args: list[str], timeout: float = 15, any_code: bool = False) -> str:
        try:
            r = self.run(args, timeout=timeout)
        except (OSError, subprocess.SubprocessError):
            return ""
        return (r.stdout or "") if (r.returncode == 0 or any_code) else ""

    def probe_cached(self) -> dict:
        with self._probe_lock:
            p = dict(self._probe)
            stale = not p or time.time() - p.get("at", 0) > PROBE_MAX_AGE
            if stale and not self._probing:
                self._probing = True
                threading.Thread(target=self._probe_bg, daemon=True, name="agent-probe").start()
        return p

    def _probe_bg(self) -> None:
        try:
            self.probe()
        except Exception as e:  # never let a probe kill the client
            log.warning("agent probe failed: %s", e)
        finally:
            self._probing = False

    # ------------------------------------------------------------- sessions
    def sessions(self) -> list[dict]:
        """All tmux sessions of the user; those started from the dashboard carry their kind."""
        if not self.which("tmux"):
            return []
        fmt = "\t".join(["#{session_name}", "#{session_created}", "#{session_attached}",
                         "#{pane_current_command}", "#{pane_current_path}", "#{pane_dead}", "#{pane_pid}"])
        try:
            r = self.tmux("list-sessions", "-F", fmt)
        except (OSError, subprocess.SubprocessError):
            return []
        meta = self._meta()
        live = {}
        if r.returncode == 0:
            for line in r.stdout.splitlines():
                parts = line.split("\t")
                if len(parts) < 7:
                    continue
                live[parts[0]] = parts
        out, changed, reprobe = [], False, False
        for name, (sname, created, attached, cmd, cwd, dead, pid) in live.items():
            m = meta.get("sessions", {}).get(name) or {}
            kind = m.get("kind")
            item = {"name": name, "kind": kind or "tmux", "created": _int(created), "attached": _int(attached),
                    "command": cmd, "dir": cwd, "title": m.get("title")}
            if kind in ("claude", "opencode") or kind in SETUP_KINDS:
                # the pane runs `bash -ic "AGENT; exec bash -i"`: while the agent runs, that bash has children
                item["state"] = "running" if dead != "1" and _has_children(pid) else "exited"
                lines = [ln for ln in (self.capture(name, history=0) or "").splitlines() if ln.strip()]
                item["needs_input"] = item["state"] == "running" and bool(lines and PROMPT_RE.search(lines[-1]))
                if kind == "claude":
                    urls = CLAUDE_URL_RE.findall(self.capture(name, history=400) or "")
                    if urls and urls[-1] != m.get("url"):
                        m["url"] = urls[-1].rstrip(".,)")
                        changed = True
                    item["url"] = m.get("url")
            out.append(item)
        # forget sessions that ended; a finished install or sign-in means the tools changed
        for name in list((meta.get("sessions") or {}).keys()):
            if name not in live:
                if meta["sessions"][name].get("kind") in SETUP_KINDS:
                    reprobe = True
                del meta["sessions"][name]
                changed = True
        if changed:
            self._save_meta(meta)
        if reprobe:
            with self._probe_lock:
                self._probe["at"] = 0
        return sorted(out, key=lambda s: s["created"])

    def report(self) -> dict:
        try:
            sessions = self.sessions()
        except Exception as e:
            log.debug("listing tmux sessions failed: %s", e)
            sessions = []
        return {"tools": self.probe_cached(), "sessions": sessions,
                "dirs": (self._meta().get("dirs") or [])[:12], "home": str(self.target.home)}

    def capture(self, name: str, history: int = 300) -> Optional[str]:
        args = ["capture-pane", "-p", "-J", "-t", f"={name}:"]
        if history:
            args += ["-S", f"-{history}"]
        try:
            r = self.tmux(*args)
        except (OSError, subprocess.SubprocessError):
            return None
        return r.stdout if r.returncode == 0 else None

    def exists(self, name: str) -> bool:
        try:
            return self.tmux("has-session", "-t", f"={name}").returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False

    # --------------------------------------------------------------- launch
    def launch(self, p: dict) -> tuple[bool, str, Optional[dict]]:
        kind = p.get("kind")
        if kind not in AGENT_KINDS and kind not in SETUP_KINDS:
            return False, f"unknown agent kind {kind!r}", None
        if not self.which("tmux"):
            return False, "tmux is not installed on this system", None
        name = p.get("name") or SETUP_SESSION.get(kind) or kind
        if not NAME_RE.match(name):
            return False, "names use letters, digits, - and _ (at most 40)", None
        if self.exists(name):
            if kind in SETUP_KINDS:
                return True, f"{name} is already running", {"name": name}
            return False, f"a tmux session called {name} already exists", None
        folder = self._folder(p.get("dir") or "~")
        if not os.path.isdir(folder):
            if not p.get("create_dir"):
                return False, f"folder {folder} does not exist", None
            r = self.run(["mkdir", "-p", folder])
            if r.returncode != 0:
                return False, f"could not create {folder}: {(r.stderr or '').strip()}", None
        if kind == "claude":
            title = (p.get("title") or name).strip()[:80]
            cmd = f"claude remote-control --name {shlex.quote(title)}"
            mode = p.get("permission_mode")
            if mode and mode != "default":
                if mode not in PERMISSION_MODES:
                    return False, f"unknown permission mode {mode!r}", None
                cmd += f" --permission-mode {mode}"
        elif kind == "opencode":
            cmd = "opencode"
        elif kind == "shell":
            cmd = ""
        else:
            cmd = COMMANDS[kind]
        w, h = SCREEN_SIZE
        new = ["tmux", "new-session", "-d", "-s", name, "-c", folder, "-x", str(w), "-y", str(h)]
        if cmd:
            # an interactive bash reads ~/.bashrc (PATH, API keys). Agents leave a shell behind when
            # they exit; setup commands end the session when they succeed and keep a shell otherwise.
            after = " || exec bash -i" if kind in SETUP_KINDS else "; exec bash -i"
            new.append("bash -ic " + shlex.quote(cmd + after))
        r = None
        scope = self._scope()
        if scope:
            try:
                r = subprocess.run([*scope, *self._cmd(new)], capture_output=True, text=True, timeout=20,
                                   cwd=str(self.target.home))
            except (OSError, subprocess.SubprocessError):
                r = None
        if r is None or r.returncode != 0 or not self.exists(name):
            r = self.run(new, timeout=20)
        if r.returncode != 0:
            return False, "tmux: " + ((r.stderr or r.stdout).strip() or f"exit {r.returncode}"), None
        meta = self._meta()
        meta.setdefault("sessions", {})[name] = {"kind": kind, "started": time.time(), "dir": folder,
                                                 "title": p.get("title") or None}
        if kind in AGENT_KINDS:
            dirs = [d for d in meta.get("dirs") or [] if d != folder]
            meta["dirs"] = [folder, *dirs][:12]
        self._save_meta(meta)
        what = {"claude": "Claude Code", "opencode": "opencode", "shell": "a shell"}.get(kind, kind.replace("_", " "))
        return True, f"started {what} in tmux session {name} ({folder})", {"name": name}

    def _folder(self, raw: str) -> str:
        raw = raw.strip()
        if raw == "~" or raw.startswith("~/"):
            raw = str(self.target.home) + raw[1:]
        if not raw.startswith("/"):
            raw = str(self.target.home / raw)
        return os.path.normpath(raw)

    def _scope(self) -> list[str]:
        """Start tmux outside the client's systemd unit, so restarting the client never kills the agents."""
        if not shutil.which("systemd-run"):
            return []
        try:
            cg = Path("/proc/self/cgroup").read_text()
        except OSError:
            return []
        if ".service" not in cg or "syshealth" not in cg:
            return []
        if self.exists_server():
            return []  # a tmux server already runs elsewhere and will host the session
        if os.geteuid() == 0:
            return ["systemd-run", "--scope", "--quiet", "--collect"]
        return ["systemd-run", "--user", "--scope", "--quiet", "--collect"]

    def exists_server(self) -> bool:
        try:
            return self.tmux("list-sessions").returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False

    def stop(self, name: str) -> tuple[bool, str]:
        if not NAME_RE.match(name or ""):
            return False, "bad session name"
        if not self.exists(name):
            return True, f"{name} was not running"
        r = self.tmux("kill-session", "-t", f"={name}")
        if r.returncode != 0:
            return False, (r.stderr or "").strip() or "tmux kill-session failed"
        return True, f"stopped {name}"

    def send_keys(self, name: str, keys: list) -> None:
        for k in keys[:200]:
            if not isinstance(k, dict):
                continue
            if isinstance(k.get("text"), str) and k["text"]:
                self.tmux("send-keys", "-t", f"={name}:", "-l", k["text"][:4000])
            elif isinstance(k.get("key"), str) and KEY_RE.match(k["key"]):
                self.tmux("send-keys", "-t", f"={name}:", k["key"])

    # ---------------------------------------------------------------- watch
    def watch(self, name: str, post: Callable[[dict], dict]) -> str:
        if not NAME_RE.match(name or ""):
            return "bad session name"
        with self._lock:
            w = self._watchers.get(name)
            if w and w.is_alive():
                w.poke()
                return f"already sending {name}"
            w = Watcher(self, name, post)
            self._watchers[name] = w
            w.start()
        return f"sending {name}"


class Watcher(threading.Thread):
    """Sends one session's screen while someone watches it, and types the keys they send."""

    MAX_SECONDS = 4 * 3600

    def __init__(self, agents: Agents, name: str, post: Callable[[dict], dict]):
        super().__init__(daemon=True, name=f"watch-{name}")
        self.agents, self.name_, self.post = agents, name, post
        self._poke = threading.Event()

    def poke(self) -> None:
        self._poke.set()

    def run(self) -> None:
        last_hash, failures, start = None, 0, time.time()
        while time.time() - start < self.MAX_SECONDS:
            text = self.agents.capture(self.name_)
            gone = text is None and not self.agents.exists(self.name_)
            h = hashlib.sha1((text or "").encode()).hexdigest()[:16]
            body = {"name": self.name_, "hash": h, "gone": gone,
                    "text": text if h != last_hash else None}
            try:
                res = self.post(body)
                failures = 0
                last_hash = h
            except Exception as e:
                failures += 1
                log.debug("screen post failed: %s", e)
                if failures >= 4:
                    return
                time.sleep(2 * failures)
                continue
            if gone or not res.get("watch"):
                return
            keys = res.get("keys") or []
            if keys:
                self.agents.send_keys(self.name_, keys)
                time.sleep(0.12)  # let the program redraw before the next capture
            elif res.get("resend"):
                last_hash = None


def _first_line(s: str) -> Optional[str]:
    s = (s or "").strip()
    return s.splitlines()[0][:80] if s else None


def _version(s: str) -> Optional[str]:
    m = re.search(r"\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?", s or "")
    return m.group(0) if m else _first_line(s)


def _has_children(pid: str) -> bool:
    try:
        import psutil
        return bool(psutil.Process(int(pid)).children())
    except Exception:
        return True  # can't tell: assume it still runs


def _int(s: str) -> int:
    try:
        return int(s)
    except (TypeError, ValueError):
        return 0
