"""Command line: ``syshealth-client run|install|uninstall|status|show``."""

from __future__ import annotations

import argparse
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
from pathlib import Path

from . import __version__, bashrc
from .agent import Agent, Config, Target, acquire_lock, running_pid, setup_logging, state_dir, write_atomic

SERVICE = "syshealth-client"


def _unit(exec_start: str, system: bool) -> str:
    return f"""[Unit]
Description=SysHealth client (heartbeats to the SysHealth dashboard)
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
ExecStart={exec_start}
Restart=always
RestartSec=10
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy={"multi-user.target" if system else "default.target"}
"""


def _run(cmd: list[str], check: bool = True) -> subprocess.CompletedProcess:
    print("+", " ".join(shlex.quote(c) for c in cmd))
    return subprocess.run(cmd, check=check)


CRON_TAG = "# syshealth-client"


def _ok(cmd: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True)


def _python_cmd(*extra: str) -> list[str]:
    return [sys.executable, "-m", "syshealth_client", *extra]


def _user_systemd_available() -> bool:
    return bool(shutil.which("systemctl")) and _ok(["systemctl", "--user", "show-environment"]).returncode == 0


def _linger_enabled(user: str) -> bool:
    if not shutil.which("loginctl"):
        return False
    return _ok(["loginctl", "show-user", user, "-p", "Linger", "--value"]).stdout.strip() == "yes"


def _crontab_lines() -> list[str]:
    r = _ok(["crontab", "-l"])
    return r.stdout.splitlines() if r.returncode == 0 else []


def _write_crontab(lines: list[str]) -> None:
    text = "\n".join(lines).strip("\n")
    subprocess.run(["crontab", "-"], input=(text + "\n") if text else "", text=True, check=True)


def _install_cron(target: Target) -> None:
    log_file = state_dir(target) / "client.log"
    cmd = " ".join(shlex.quote(c) for c in _python_cmd("run", "--single", "--log-file", str(log_file)))
    lines = [ln for ln in _crontab_lines() if CRON_TAG not in ln]
    # @reboot starts it at boot; the per-minute entry restarts it if it ever dies
    # (it exits immediately while another instance is running).
    lines += [f"@reboot {cmd} {CRON_TAG}", f"* * * * * {cmd} {CRON_TAG}"]
    _write_crontab(lines)
    print(f"Added @reboot and per-minute watchdog entries to your crontab. Logs: {log_file}")


def _stop_running(target: Target) -> None:
    """Stop a running client (e.g. an older version) so the new one takes over."""
    import time

    pid = running_pid(target)
    if not pid or pid <= 0:
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    for _ in range(50):
        if not running_pid(target):
            break
        time.sleep(0.1)
    print(f"Stopped the running client (pid {pid}).")


def _start_background(target: Target) -> None:
    log_file = state_dir(target) / "client.log"
    subprocess.Popen(_python_cmd("run", "--single", "--log-file", str(log_file)),
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True)


def cmd_install(args: argparse.Namespace) -> int:
    root = os.geteuid() == 0
    user = args.user or (os.environ.get("SUDO_USER") if root else None)
    target = Target.resolve(user)
    if args.url:
        content = target.bashrc.read_text() if target.bashrc.exists() else ""
        new, _ = bashrc.set_var(content, "SYSHEALTH_URL", args.url)
        write_atomic(target.bashrc, new, target, 0o644)
        print(f"Set SYSHEALTH_URL in {target.bashrc}")
    missing = [k for k in ("SYSHEALTH_URL", "SYSHEALTH_API") if k not in Config(target).values()]
    if missing:
        print(f"Warning: {', '.join(missing)} not exported in {target.bashrc}; "
              "the client will keep retrying until they are.", file=sys.stderr)
    exec_start = " ".join(shlex.quote(c) for c in _python_cmd("run", "--user", target.name))

    if root and args.method in ("auto", "systemd"):
        if not shutil.which("systemctl"):
            print("systemctl not found.", file=sys.stderr)
            return 1
        unit_path = Path(f"/etc/systemd/system/{SERVICE}.service")
        unit_path.write_text(_unit(exec_start, system=True))
        _run(["systemctl", "daemon-reload"])
        _run(["systemctl", "enable", "--now", SERVICE])
        _run(["systemctl", "restart", SERVICE])
        print(f"\nInstalled system service {SERVICE} (runs as root, manages user {target.name}).")
        print(f"Logs: journalctl -u {SERVICE} -f")
        return 0

    # ---- no root: a user service if systemd allows it, cron otherwise
    use_systemd = args.method in ("auto", "systemd") and _user_systemd_available()
    if args.method == "systemd" and not use_systemd:
        print("systemd user services are not available here; use --method cron.", file=sys.stderr)
        return 1
    boot_ok = False
    if use_systemd:
        unit_dir = target.home / ".config" / "systemd" / "user"
        unit_dir.mkdir(parents=True, exist_ok=True)
        (unit_dir / f"{SERVICE}.service").write_text(_unit(exec_start, system=False))
        _run(["systemctl", "--user", "daemon-reload"])
        _run(["systemctl", "--user", "enable", "--now", SERVICE])
        _run(["systemctl", "--user", "restart", SERVICE])
        if not _linger_enabled(target.name):
            _ok(["loginctl", "enable-linger", target.name])  # often allowed for yourself
        boot_ok = _linger_enabled(target.name)
        print(f"Installed user service {SERVICE}. Logs: journalctl --user -u {SERVICE} -f")
        if not boot_ok:
            print("Lingering is off, so systemd would only start it after you log in. "
                  "Adding a cron fallback so it also starts at boot.")
    if not boot_ok:
        if not shutil.which("crontab"):
            print("crontab not found, so nothing can start the client at boot without root.", file=sys.stderr)
            if not use_systemd:
                _start_background(target)
                print("Started it in the background for now.")
            return 1
        _install_cron(target)
        if not use_systemd:
            _stop_running(target)
            _start_background(target)
            print("Started it in the background.")
    print("\nOnly your own processes' open files and I/O are visible without root.")
    return 0


def cmd_uninstall(args: argparse.Namespace) -> int:
    if os.geteuid() == 0 and Path(f"/etc/systemd/system/{SERVICE}.service").exists():
        _run(["systemctl", "disable", "--now", SERVICE], check=False)
        Path(f"/etc/systemd/system/{SERVICE}.service").unlink(missing_ok=True)
        _run(["systemctl", "daemon-reload"], check=False)
    unit = Path.home() / ".config/systemd/user" / f"{SERVICE}.service"
    if unit.exists():
        _ok(["systemctl", "--user", "disable", "--now", SERVICE])
        unit.unlink(missing_ok=True)
        _ok(["systemctl", "--user", "daemon-reload"])
        print("Removed the user service.")
    if shutil.which("crontab"):
        lines = _crontab_lines()
        kept = [ln for ln in lines if CRON_TAG not in ln]
        if len(kept) != len(lines):
            _write_crontab(kept)
            print("Removed the crontab entries.")
    pid = running_pid(Target.resolve(None))
    if pid and pid > 0:
        os.kill(pid, signal.SIGTERM)
        print(f"Stopped the running client (pid {pid}).")
    print("Uninstalled.")
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    target = Target.resolve(args.user)
    pid = running_pid(target)
    print(f"Client: {'running, pid ' + str(pid) if pid else 'not running'}")
    if Path(f"/etc/systemd/system/{SERVICE}.service").exists():
        print("Installed as: system service")
    if (target.home / ".config/systemd/user" / f"{SERVICE}.service").exists():
        print(f"Installed as: user service (linger {'on' if _linger_enabled(target.name) else 'off'})")
    if shutil.which("crontab") and any(CRON_TAG in ln for ln in _crontab_lines()):
        print("Installed as: crontab (@reboot + per-minute watchdog)")
    log_file = state_dir(target) / "client.log"
    if log_file.exists():
        print(f"\nLast log lines ({log_file}):")
        print("\n".join(log_file.read_text(errors="replace").splitlines()[-10:]))
    return 0 if pid else 3


def cmd_run(args: argparse.Namespace) -> int:
    setup_logging(args.verbose, args.log_file)
    target = Target.resolve(args.user)
    lock = acquire_lock(target, wait=not args.single)
    if lock is None:
        return 0  # another instance is already running
    agent = Agent(target, server=args.url, interval=args.interval)
    signal.signal(signal.SIGTERM, lambda *_: agent.stop())
    try:
        agent.run()
    except KeyboardInterrupt:
        agent.stop()
    return 0


CONFIG_KEYS = ("SYSHEALTH_URL", "SYSHEALTH_USER", "SYSHEALTH_PASSWORD", "SYSHEALTH_API")


def cmd_configure(args: argparse.Namespace) -> int:
    """Write the SYSHEALTH_* settings into shell rc files.

    Values come from the environment (so secrets never show up in ``ps``).
    """
    target = Target.resolve(args.user)
    values = {k: os.environ[k] for k in CONFIG_KEYS if os.environ.get(k)}
    if not values:
        print("Nothing to write: set SYSHEALTH_URL / _USER / _PASSWORD / _API in the environment.", file=sys.stderr)
        return 1
    rcs = [Path(p).expanduser() for p in (args.rc or [])] or [target.bashrc]
    if target.bashrc not in rcs:
        rcs.insert(0, target.bashrc)  # the client always reads ~/.bashrc
    for rc in rcs:
        content = rc.read_text() if rc.exists() else ""
        for k, v in values.items():
            content, _ = bashrc.set_var(content, k, v)
        write_atomic(rc, content, target, 0o644)
        print(f"Updated {rc}: {', '.join(values)}")
    return 0


def cmd_check(args: argparse.Namespace) -> int:
    """Send one heartbeat and explain what went wrong, if anything."""
    import urllib.error

    agent = Agent(Target.resolve(args.user), server=args.url)
    cfg = agent.config.values()
    missing = [k for k in ("SYSHEALTH_URL", "SYSHEALTH_API") if k not in cfg]
    if missing:
        print(f"Missing in ~/.bashrc: {', '.join(missing)}", file=sys.stderr)
        return 1
    try:
        agent.heartbeat()
    except urllib.error.HTTPError as e:
        body = e.read().decode(errors="replace")[:200]
        if e.code == 401 and "API key" in body:
            print("The server doesn't know this API key (SYSHEALTH_API). Copy it from the dashboard's session menu.", file=sys.stderr)
        elif e.code == 401:
            print("Basic auth failed: check SYSHEALTH_USER / SYSHEALTH_PASSWORD.", file=sys.stderr)
        else:
            print(f"Server answered HTTP {e.code}: {body}", file=sys.stderr)
        return 1
    except Exception as e:
        print(f"Could not reach {cfg['SYSHEALTH_URL']}: {e}", file=sys.stderr)
        return 1
    print(f"Connected to {cfg['SYSHEALTH_URL']}: heartbeat accepted.")
    return 0


def cmd_show(args: argparse.Namespace) -> int:
    agent = Agent(Target.resolve(args.user), server=args.url)
    import time
    agent.collector.collect()
    time.sleep(1)
    print(json.dumps(agent.snapshot(), indent=2))
    if args.send:
        print(json.dumps(agent.heartbeat(), indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="syshealth-client", description="SysHealth agent")
    ap.add_argument("--version", action="version", version=__version__)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--user", help="user whose ~/.bashrc and ~/.ssh to manage (default: current / sudo user)")
        p.add_argument("--url", help="server URL (default: SYSHEALTH_URL from ~/.bashrc)")

    p = sub.add_parser("run", help="run in the foreground (what the service runs)")
    common(p)
    p.add_argument("--interval", type=float, default=15, help="seconds between heartbeats")
    p.add_argument("-v", "--verbose", action="store_true")
    p.add_argument("--single", action="store_true", help="exit right away if another instance is running")
    p.add_argument("--log-file", help="log to this file (rotated at 5 MB) instead of stderr")
    p.set_defaults(func=cmd_run)

    p = sub.add_parser("install", help="install so the client starts at boot and restarts if it dies")
    common(p)
    p.add_argument("--method", choices=["auto", "systemd", "cron"], default="auto",
                   help="auto: system service as root; otherwise a user service, with a cron "
                        "fallback when lingering is off (default)")
    p.set_defaults(func=cmd_install)

    p = sub.add_parser("configure", help="write SYSHEALTH_* from the environment into rc files")
    p.add_argument("--user")
    p.add_argument("--rc", action="append", help="rc file to update (repeatable); ~/.bashrc is always included")
    p.set_defaults(func=cmd_configure)

    p = sub.add_parser("check", help="send one heartbeat to test the settings")
    common(p)
    p.set_defaults(func=cmd_check)

    p = sub.add_parser("uninstall", help="stop and remove the service")
    p.set_defaults(func=cmd_uninstall)

    p = sub.add_parser("status", help="show whether the client is running and how it is installed")
    p.add_argument("--user")
    p.set_defaults(func=cmd_status)

    p = sub.add_parser("show", help="print the heartbeat this machine would send")
    common(p)
    p.add_argument("--send", action="store_true", help="also send it once")
    p.set_defaults(func=cmd_show)

    args = ap.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
