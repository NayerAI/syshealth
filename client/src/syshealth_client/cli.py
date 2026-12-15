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
from .agent import Agent, Config, Target, setup_logging, write_atomic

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


def cmd_install(args: argparse.Namespace) -> int:
    if not shutil.which("systemctl"):
        print("systemd is required for the boot service (systemctl not found).", file=sys.stderr)
        return 1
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
    exec_start = " ".join(shlex.quote(c) for c in
                          [sys.executable, "-m", "syshealth_client", "run", "--user", target.name])
    if root:
        unit_path = Path(f"/etc/systemd/system/{SERVICE}.service")
        unit_path.write_text(_unit(exec_start, system=True))
        _run(["systemctl", "daemon-reload"])
        _run(["systemctl", "enable", "--now", SERVICE])
        _run(["systemctl", "restart", SERVICE])
        print(f"\nInstalled system service {SERVICE} (runs as root, manages user {target.name}).")
        print(f"Logs: journalctl -u {SERVICE} -f")
    else:
        unit_dir = target.home / ".config" / "systemd" / "user"
        unit_dir.mkdir(parents=True, exist_ok=True)
        (unit_dir / f"{SERVICE}.service").write_text(_unit(exec_start, system=False))
        _run(["systemctl", "--user", "daemon-reload"])
        _run(["systemctl", "--user", "enable", "--now", SERVICE])
        _run(["systemctl", "--user", "restart", SERVICE])
        linger = _run(["loginctl", "enable-linger", target.name], check=False)
        print(f"\nInstalled user service {SERVICE} for {target.name}.")
        if linger.returncode != 0:
            print(f"Could not enable lingering. Run `sudo loginctl enable-linger {target.name}` "
                  "so the service starts at boot without a login.")
        print("Tip: install with sudo instead to also see other users' open files and I/O.")
        print(f"Logs: journalctl --user -u {SERVICE} -f")
    return 0


def cmd_uninstall(args: argparse.Namespace) -> int:
    if os.geteuid() == 0:
        _run(["systemctl", "disable", "--now", SERVICE], check=False)
        Path(f"/etc/systemd/system/{SERVICE}.service").unlink(missing_ok=True)
        _run(["systemctl", "daemon-reload"], check=False)
    else:
        _run(["systemctl", "--user", "disable", "--now", SERVICE], check=False)
        (Path.home() / ".config/systemd/user" / f"{SERVICE}.service").unlink(missing_ok=True)
        _run(["systemctl", "--user", "daemon-reload"], check=False)
    print("Uninstalled.")
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    scope = [] if os.geteuid() == 0 else ["--user"]
    return subprocess.run(["systemctl", *scope, "status", SERVICE]).returncode


def cmd_run(args: argparse.Namespace) -> int:
    setup_logging(args.verbose)
    agent = Agent(Target.resolve(args.user), server=args.url, interval=args.interval)
    signal.signal(signal.SIGTERM, lambda *_: agent.stop())
    try:
        agent.run()
    except KeyboardInterrupt:
        agent.stop()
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
    p.set_defaults(func=cmd_run)

    p = sub.add_parser("install", help="install and start a systemd service that starts at boot")
    common(p)
    p.set_defaults(func=cmd_install)

    p = sub.add_parser("uninstall", help="stop and remove the service")
    p.set_defaults(func=cmd_uninstall)

    p = sub.add_parser("status", help="show the service status")
    p.set_defaults(func=cmd_status)

    p = sub.add_parser("show", help="print the heartbeat this machine would send")
    common(p)
    p.add_argument("--send", action="store_true", help="also send it once")
    p.set_defaults(func=cmd_show)

    args = ap.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
