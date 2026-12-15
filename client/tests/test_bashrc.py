from syshealth_client import bashrc

SAMPLE = """# ~/.bashrc
[ -z "$PS1" ] && return
export SYSHEALTH_API="abc123"
export PATH="$HOME/bin:$PATH"   # keep
export A=1 B='two words'
alias ll='ls -l'
if [ -f ~/.x ]; then
    export INNER=yes
fi
export SYSHEALTH_API="override"
export -n NOPE
export JUST_NAME
"""


def env(content):
    return {e["name"]: e["value"] for e in bashrc.env_vars(content)}


def test_parse():
    e = env(SAMPLE)
    assert e["SYSHEALTH_API"] == "override"  # last export wins
    assert e["PATH"] == "$HOME/bin:$PATH"
    assert e["A"] == "1" and e["B"] == "two words"
    assert e["INNER"] == "yes"
    assert "NOPE" not in e and "JUST_NAME" not in e


def test_set_updates_every_occurrence_and_keeps_rest():
    new, what = bashrc.set_var(SAMPLE, "SYSHEALTH_API", "new value")
    assert what == "updated"
    assert new.count('export SYSHEALTH_API="new value"') == 2
    assert "alias ll='ls -l'" in new and '# keep' in new
    assert env(new)["SYSHEALTH_API"] == "new value"


def test_set_in_multi_assignment_line():
    new, _ = bashrc.set_var(SAMPLE, "B", "x")
    assert 'export A=1 B="x"' in new


def test_add():
    new, what = bashrc.set_var(SAMPLE, "NEW_VAR", 'quote " and $HOME')
    assert what == "added"
    assert new.endswith('export NEW_VAR="quote \\" and $HOME"\n')
    assert env(new)["NEW_VAR"] == 'quote " and $HOME'


def test_add_to_empty():
    new, _ = bashrc.set_var("", "X", "1")
    assert new == 'export X="1"\n'


def test_delete():
    new, removed = bashrc.delete_var(SAMPLE, "SYSHEALTH_API")
    assert removed and "SYSHEALTH_API" not in new
    new, removed = bashrc.delete_var(SAMPLE, "A")
    assert "export B='two words'" in new and "A" not in env(new)
    _, removed = bashrc.delete_var(SAMPLE, "MISSING")
    assert not removed


def test_roundtrip_value():
    for v in ["plain", "with space", 'dq"', "back\\slash", "$VAR/x", "lit\\$eral"]:
        new, _ = bashrc.set_var("", "V", v)
        assert env(new)["V"] == v, (v, new)


def test_rename_in_place():
    new, ok = bashrc.rename_var(SAMPLE, "PATH", "MYPATH")
    assert ok and 'export MYPATH="$HOME/bin:$PATH"   # keep' in new
    new, ok = bashrc.rename_var(SAMPLE, "A", "B", "9")  # replaces existing B
    assert env(new)["B"] == "9" and "A" not in env(new)
