"""Read the user's SSH public keys and authorized_keys, and edit authorized_keys."""

from __future__ import annotations

import base64
import binascii
import hashlib
import os
import re
import shutil
import socket
import subprocess
from pathlib import Path

KEY_TYPE_RE = re.compile(r"^(ssh-(rsa|dss|ed25519)|ecdsa-sha2-nistp\d+|sk-[a-z0-9@.-]+|ssh-ed448)")


def fingerprint(blob: str) -> str:
    try:
        raw = base64.b64decode(blob.encode(), validate=True)
    except (binascii.Error, ValueError):
        return ""
    return "SHA256:" + base64.b64encode(hashlib.sha256(raw).digest()).decode().rstrip("=")


def _tokens(line: str) -> list[str]:
    """Split on whitespace, but keep double-quoted option values together."""
    out, cur, q = [], [], False
    for ch in line:
        if ch == '"':
            q = not q
        if ch in " \t" and not q:
            if cur:
                out.append("".join(cur))
                cur = []
            continue
        cur.append(ch)
    if cur:
        out.append("".join(cur))
    return out


def parse_key_line(line: str) -> dict | None:
    s = line.strip()
    if not s or s.startswith("#"):
        return None
    toks = _tokens(s)
    for i, t in enumerate(toks):
        if KEY_TYPE_RE.match(t) and i + 1 < len(toks):
            blob = toks[i + 1]
            fp = fingerprint(blob)
            if not fp:
                continue
            return {
                "type": t,
                "blob": blob,
                "fingerprint": fp,
                "comment": " ".join(toks[i + 2 :]),
                "options": " ".join(toks[:i]),
            }
    return None


def public_keys(ssh_dir: Path) -> list[dict]:
    keys: list[dict] = []
    seen: set[str] = set()
    if not ssh_dir.is_dir():
        return keys
    for p in sorted(ssh_dir.glob("*.pub")):
        try:
            k = parse_key_line(p.read_text(errors="replace").splitlines()[0])
        except (OSError, IndexError):
            continue
        if k and k["blob"] not in seen:
            seen.add(k["blob"])
            k["file"] = p.name
            keys.append(k)
    return keys


def generate_key(ssh_dir: Path, user: str, uid: int = -1, gid: int = -1) -> tuple[bool, str, str | None]:
    """Create ~/.ssh/id_ed25519 (no passphrase) unless it exists. Returns (ok, message, public key line)."""
    key = ssh_dir / "id_ed25519"
    pub = key.with_suffix(".pub")
    if pub.exists():
        return True, f"{pub.name} already exists", pub.read_text().strip()
    if key.exists():
        return False, f"{key} exists without {pub.name}; not overwriting it", None
    tool = shutil.which("ssh-keygen")
    if not tool:
        return False, "ssh-keygen is not installed on this system", None
    if not ssh_dir.exists():
        ssh_dir.mkdir(mode=0o700)
    comment = f"{user}@{socket.gethostname()}"
    r = subprocess.run([tool, "-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", str(key)],
                       capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        return False, "ssh-keygen failed: " + (r.stderr or r.stdout).strip()[:300], None
    if os.geteuid() == 0 and uid >= 0:
        for p in (ssh_dir, key, pub):
            os.chown(p, uid, gid)
    return True, f"created {pub.name}", pub.read_text().strip()


def authorized_keys(path: Path) -> list[dict]:
    try:
        text = path.read_text(errors="replace")
    except OSError:
        return []
    out = []
    for ln in text.splitlines():
        k = parse_key_line(ln)
        if k:
            out.append(k)
    return out


def add_key(content: str, key_line: str) -> tuple[str, bool]:
    new = parse_key_line(key_line)
    if not new:
        raise ValueError("not a valid public key line")
    for ln in content.splitlines():
        k = parse_key_line(ln)
        if k and k["blob"] == new["blob"]:
            return content, False
    if content and not content.endswith("\n"):
        content += "\n"
    return content + key_line.strip() + "\n", True


def remove_keys(content: str, blobs: set[str]) -> tuple[str, int]:
    kept, removed = [], 0
    for ln in content.splitlines(keepends=True):
        k = parse_key_line(ln)
        if k and k["blob"] in blobs:
            removed += 1
            continue
        kept.append(ln)
    return "".join(kept), removed
