"""Self-update: upgrade the installed package, then restart in place."""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import sys
from pathlib import Path

log = logging.getLogger("syshealth")

PYPI_NAME = "syshealth-client"


def _find_uv(home: Path) -> str | None:
    for cand in (shutil.which("uv"), home / ".local/bin/uv", home / ".cargo/bin/uv"):
        if cand and os.access(str(cand), os.X_OK):
            return str(cand)
    return None


def _installed_by_uv_tool() -> bool:
    return f"{os.sep}uv{os.sep}tools{os.sep}" in sys.prefix


def upgrade(spec: str, home: Path, run_as: str | None = None) -> tuple[bool, str]:
    """Install ``spec`` (e.g. ``syshealth-client==0.1.2`` or a URL) over the current install."""
    prefix = ["runuser", "-u", run_as, "--"] if run_as and os.geteuid() == 0 and shutil.which("runuser") else []
    env = dict(os.environ, HOME=str(home))
    env["PATH"] = os.pathsep.join([str(home / ".local/bin"), str(home / ".cargo/bin"), env.get("PATH", "/usr/bin:/bin")])
    uv = _find_uv(home)
    if _installed_by_uv_tool() and uv:
        cmd = [*prefix, uv, "tool", "install", "--upgrade", "--quiet", "--python", ">=3.9", spec]
    else:
        cmd = [*prefix, sys.executable, "-m", "pip", "install", "--quiet", "--upgrade", spec]
    log.info("updating: %s", " ".join(cmd))
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=600, env=env)
    except (OSError, subprocess.SubprocessError) as e:
        return False, f"update failed: {e}"
    if r.returncode != 0:
        tail = (r.stderr or r.stdout).strip().splitlines()[-3:]
        return False, "update failed: " + " | ".join(tail)
    try:
        v = subprocess.run([sys.executable, "-c", "import syshealth_client as m; print(m.__version__)"],
                           capture_output=True, text=True, timeout=60).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        v = "?"
    return True, f"installed {v}, restarting"


def restart() -> None:
    """Replace this process with a fresh one running the new code (same pid)."""
    args = list(getattr(sys, "orig_argv", []))[1:] or ["-m", "syshealth_client", *sys.argv[1:]]
    if args and args[0] != "-m" and args[0].endswith(("__main__.py", "syshealth-client")):
        args = ["-m", "syshealth_client", *args[1:]]
    log.info("restarting: %s %s", sys.executable, " ".join(args))
    logging.shutdown()
    os.execv(sys.executable, [sys.executable, *args])
