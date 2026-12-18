import math
import subprocess
from datetime import datetime

from syshealth_client import slurm

SQUEUE = """\
5507422_[23-29]|gpu-2d|PD|PENDING|0:00|2-00:00:00|1|40|2026-12-19T14:22:05|2026-12-21T14:22:05|2026-12-17T10:00:00|gres/gpu:4|0.00001234|(Nodes required for job are DOWN, DRAINED or reserved for jobs in higher priority partitions)|zapdos-h
5511659_[0-4]|gpu-2d|PD|PENDING|0:00|2-00:00:00|1|40|N/A|N/A|2026-12-17T11:00:00|N/A|0.00001|(Priority)|zapdos-h
5507422_14|gpu-2d|R|RUNNING|3:46:53|2-00:00:00|1|40|2026-12-17T14:22:05|2026-12-19T14:22:05|2026-12-17T10:00:00|gres/gpu:4|0.0|head024|zapdos-h
5507999|cpu|R|RUNNING|1-02:03:04|UNLIMITED|2|80|2026-12-16T14:22:05|N/A|2026-12-16T10:00:00|N/A|0.0|head[001-002]|name|with|pipes
"""


def test_duration():
    assert slurm.duration("0:00") == 0
    assert slurm.duration("19:57") == 19 * 60 + 57
    assert slurm.duration("3:46:53") == 3 * 3600 + 46 * 60 + 53
    assert slurm.duration("1-02:03:04") == 86400 + 2 * 3600 + 3 * 60 + 4
    assert slurm.duration("2-00") == 2 * 86400
    assert slurm.duration("UNLIMITED") is None
    assert slurm.duration("INVALID") is None


def test_parse_squeue():
    jobs = slurm.parse_squeue(SQUEUE)
    assert len(jobs) == 4
    pd, pd2, r, r2 = jobs
    assert pd["state"] == "PD" and pd["reason"].startswith("Nodes required") and pd["nodelist"] is None
    assert pd["array_tasks"] == 7 and pd2["array_tasks"] == 5
    assert pd["start"] == datetime(2026, 12, 19, 14, 22, 5).timestamp()
    assert pd2["start"] is None and pd2["tres"] == ""
    assert r["nodelist"] == "head024" and r["reason"] is None and r["elapsed"] == 13613
    assert r["cpus"] == 40 and r["limit"] == 2 * 86400 and r["tres"] == "gres/gpu:4"
    assert r2["name"] == "name|with|pipes" and r2["limit"] is None and r2["array_tasks"] == 1


def test_array_count():
    assert slurm._array_count("12_[1,3,5-7%2]") == 5
    assert slurm._array_count("12_7") == 1


def test_parse_sshare():
    out = "proj|weissberg|1|0.25|123456|0.1|0.473328\nproj|other|1|0.25|1|0.1|0.9\n"
    rows = slurm.parse_sshare(out, "weissberg")
    assert rows == [{"account": "proj", "raw_shares": 1.0, "norm_shares": 0.25, "raw_usage": 123456.0,
                     "effective_usage": 0.1, "fairshare": 0.473328}]


def test_parse_sinfo_merges_lines():
    out = "gpu-2d*|up|2-00:00:00|10/2/1/13|400/80/40/520|gpu:4\ngpu-2d*|up|2-00:00:00|1/0/0/1|40/0/0/40|gpu:8\ncpu|up|infinite|0/5/0/5|0/200/0/200|(null)\n"
    parts = slurm.parse_sinfo(out)
    assert [p["name"] for p in parts] == ["gpu-2d", "cpu"]
    g = parts[0]
    assert g["default"] and g["nodes"] == [11, 2, 1, 14] and g["cpus"] == [440, 80, 40, 560]
    assert g["gres"] == ["gpu:4", "gpu:8"] and parts[1]["gres"] == []


def test_parse_sacct():
    out = ("1|cpu|COMPLETED|0:0|00:10:00|2026-12-17T10:00:00|2026-12-17T10:10:00|4|n1|a\n"
           "2|cpu|CANCELLED by 123|0:15|00:01:00|2026-12-17T11:00:00|2026-12-17T11:01:00|4|n1|b\n")
    rows = slurm.parse_sacct(out)
    assert [r["id"] for r in rows] == ["2", "1"]
    assert rows[0]["state"] == "CANCELLED" and rows[0]["exit_code"] == "0:15"


def test_refresh_with_fake_commands(tmp_path, monkeypatch):
    for name in ("squeue", "sshare", "sinfo", "sacct", "scontrol"):
        f = tmp_path / name
        f.write_text("#!/bin/sh\n")
        f.chmod(0o755)
    outputs = {"squeue": SQUEUE, "sshare": "proj|me|1|0.5|1|0.1|0.47\n", "sinfo": "cpu|up|infinite|0/5/0/5|0/200/0/200|(null)\n",
               "scontrol": "ClusterName             = hydra\n"}
    calls = []

    def run(args, timeout=0):
        name = args[0].rsplit("/", 1)[-1]
        calls.append(name)
        if name == "sacct":
            return subprocess.CompletedProcess(args, 1, "", "sacct: error: Slurm accounting storage is disabled\n")
        return subprocess.CompletedProcess(args, 0, outputs[name], "")

    s = slurm.Slurm("me", run)
    s._detected_at = 0
    monkeypatch.setenv("PATH", str(tmp_path))
    assert s.find() == str(tmp_path)
    s.refresh()
    d = s.report()
    assert d["cluster"] == "hydra" and len(d["jobs"]) == 4 and d["fairshare"][0]["fairshare"] == 0.47
    assert "accounting storage is disabled" in d["errors"]["sacct"]
    n = len(calls)
    s.refresh()  # nothing due yet
    assert len(calls) == n


def test_no_slurm(tmp_path, monkeypatch):
    monkeypatch.setattr(slurm, "SEARCH_DIRS", ())
    monkeypatch.setenv("PATH", str(tmp_path))
    s = slurm.Slurm("me", lambda *a, **k: None, lambda: str(tmp_path))
    assert s.report() is None


def test_parse_config():
    out = "ClusterName             = hydra\nPriorityDecayHalfLife   = 7-00:00:00\nPriorityFlags           = FAIR_TREE\nPriorityType            = priority/multifactor\n"
    cfg = slurm.parse_config(out)
    assert cfg == {"cluster": "hydra", "half_life": 7 * 86400, "type": "priority/multifactor", "flags": "FAIR_TREE"}
    assert slurm.parse_config("PriorityDecayHalfLife = 00:00:00\n")["half_life"] is None


def test_usage_breakdown():
    now = datetime(2026, 12, 18, 12, 0, 0).timestamp()
    out = (
        # two array tasks, one week ago for 1 day each, billing 40
        "100_1|gpu|COMPLETED|2026-12-11T12:00:00|2026-12-12T12:00:00|40|billing=40,cpu=40,gres/gpu=4|a\n"
        "100_2|gpu|COMPLETED|2026-12-11T12:00:00|2026-12-12T12:00:00|40|billing=40,cpu=40,gres/gpu=4|a\n"
        # running for the last hour, no billing in TRES -> CPUs
        "200|cpu|RUNNING|2026-12-18T11:00:00|Unknown|8|cpu=8,mem=1G|b\n"
        # pending: no start
        "300|cpu|PENDING|Unknown|Unknown|8|cpu=8|c\n"
    )
    hl = 7 * 86400
    u = slurm.usage_breakdown(out, now, hl, 28)
    g = {x["id"]: x for x in u["groups"]}
    assert set(g) == {"100", "200"}
    assert g["100"]["tasks"] == 2 and g["100"]["running"] == 0 and g["200"]["running"] == 1 and g["200"]["rate"] == 8
    lam = math.log(2) / hl
    one = 40 / lam * (math.exp(-lam * 6 * 86400) - math.exp(-lam * 7 * 86400))
    assert abs(g["100"]["usage"] - 2 * one) < 1e-6 * one
    assert abs(g["200"]["usage"] - 8 / lam * (1 - math.exp(-lam * 3600))) < 1e-3
    assert u["groups"][0]["id"] == "100" and abs(u["total"] - sum(x["usage"] for x in u["groups"])) < 1e-6
    nodecay = slurm.usage_breakdown(out, now, None, 28)
    assert {x["id"]: x["usage"] for x in nodecay["groups"]}["200"] == 8 * 3600
