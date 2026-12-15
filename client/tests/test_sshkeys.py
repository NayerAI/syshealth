from syshealth_client import sshkeys

K1 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl alice@a"
K2 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHNoTPn1Rt6Qy7gN8b0PvFQ3Yt0bSxHjqA3Z0x6zPwzS bob@b"


def test_parse_with_options():
    k = sshkeys.parse_key_line(f'from="10.0.0.1",command="echo hi there" {K1}')
    assert k["type"] == "ssh-ed25519" and k["comment"] == "alice@a"
    assert k["fingerprint"].startswith("SHA256:")
    assert k["options"].startswith("from=")


def test_add_remove():
    content = f"# comment\n{K1}\n"
    new, added = sshkeys.add_key(content, K2)
    assert added and new.endswith(K2 + "\n")
    same, added = sshkeys.add_key(new, K2)
    assert not added and same == new
    blob = K1.split()[1]
    out, n = sshkeys.remove_keys(new, {blob})
    assert n == 1 and K1 not in out and "# comment" in out and K2 in out
