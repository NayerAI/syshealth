import os
import pwd
import shutil
import time
import uuid
from pathlib import Path

import pytest

from syshealth_client.agent import Target
from syshealth_client.agents import Agents


def _agents(tmp_path: Path) -> Agents:
    pw = pwd.getpwuid(os.getuid())
    target = Target(pw.pw_name, pw.pw_uid, pw.pw_gid, Path(pw.pw_dir))
    return Agents(target, tmp_path, lambda: {})


def test_rejects_bad_names_and_kinds(tmp_path):
    a = _agents(tmp_path)
    assert a.launch({"kind": "rm -rf", "name": "x"})[0] is False
    if shutil.which("tmux"):
        assert a.launch({"kind": "shell", "name": "bad name;"})[0] is False
    assert a.stop("../x")[0] is False


def test_folder_expansion(tmp_path):
    a = _agents(tmp_path)
    home = str(a.target.home)
    assert a._folder("~") == home
    assert a._folder("~/code/x") == f"{home}/code/x"
    assert a._folder("code") == f"{home}/code"
    assert a._folder("/srv/a/../b") == "/srv/b"


@pytest.mark.skipif(not shutil.which("tmux"), reason="needs tmux")
def test_launch_watch_keys_stop(tmp_path):
    a = _agents(tmp_path)
    name = "t-" + uuid.uuid4().hex[:8]
    ok, msg, data = a.launch({"kind": "shell", "name": name, "dir": str(tmp_path)})
    assert ok, msg
    try:
        assert any(s["name"] == name and s["kind"] == "shell" for s in a.sessions())
        a.send_keys(name, [{"text": "echo hi-$((40+2))"}, {"key": "Enter"}, {"key": "not a key"}])
        for _ in range(30):
            if "hi-42" in (a.capture(name) or ""):
                break
            time.sleep(0.1)
        assert "hi-42" in a.capture(name)
        assert a.launch({"kind": "shell", "name": name})[0] is False  # name taken
    finally:
        assert a.stop(name)[0]
    assert not a.exists(name)
