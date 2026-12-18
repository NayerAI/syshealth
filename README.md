# SysHealth

A management dashboard for agent VMs: live health, availability history,
an SSH connection graph you can edit by dragging, and `~/.bashrc` variable
editing across many systems at once.

```
┌────────────── agent VM ──────────────┐        ┌───────── server (docker) ─────────┐
│ syshealth-client (starts at boot)    │ HTTPS  │ Caddy (basic auth) → syshealth    │
│  • heartbeat every 15 s ─────────────┼───────►│   FastAPI + SQLite in /data       │
│  • long-polls for changes ◄──────────┼────────┤   web UI at /                     │
│  • edits ~/.bashrc, authorized_keys  │        └───────────────────────────────────┘
└──────────────────────────────────────┘
```

* **Dashboard**: systems up/down, alerts, CPU/memory/disk per system, and an
  availability timeline (24 h / 7 d / 30 d).
* **Connections**: a directed graph. `A → B` means one of A's public keys is in
  B's `authorized_keys`. Drag from A to B to add A's key to B (a dialog asks
  which key if A has several). Click a line to remove one or both directions.
  Switch to *Arrange* (or hold Shift) to move systems; the layout is saved.
* **Systems**: one collapsed row per system. Open it for usage, history charts,
  open files per process vs. their limits, disk I/O, process I/O, ZFS pools and
  ARC, filesystems, SSH connections, and the exported variables in `~/.bashrc`
  with add / edit / rename / delete. Tick several systems (or all) to set or
  delete a variable everywhere at once: it is updated where it exists and
  added where it doesn't.
* **Sessions**: opening the site offers *Create a new session* (you get an API
  key) or *Join a session* (paste a key you have). The browser remembers the
  session; the session button top right shows the key and a ready-to-copy
  install command, and lets you leave. Each session sees only its own
  systems, so several people can share one server. Keys are stored hashed.
* **Client updates**: every system shows its client version, with an
  "update to x.y.z" badge when PyPI (or GitHub main, with `SYSHEALTH_GITHUB_REPO`) has a newer one. *Update
  clients* in the Systems tab (all, or only the ticked systems) or the button
  on a system's page makes the clients upgrade themselves and restart.
  Clients older than 0.1.2 need the install command re-run once.
* **Progress**: SysHealth is also the server for
  ftst, the drop-in tqdm replacement. It
  answers the same API as `ftst serve` (`POST /api/report` etc.), so plain
  ftst clients report here with `FTST_HOST` = this server, `FTST_USER` /
  `FTST_PASSWORD` = the Caddy login and `FTST_API` = the session's SysHealth
  API key. The tab shows the live bars with the systems below them; click a
  system to see only its bars. Systems are split into those with FTST support
  (all four variables exported in `~/.bashrc`, pointing here with this
  session's key) and those without. *Set FTST variables…* writes all four to
  every system, or only to the ones missing them. The tab polls every 2 s
  only while it is open and visible. Runs not heard from for
  `SYSHEALTH_FTST_RETENTION_DAYS` (7) are deleted.
* **Agents**: start a coding agent on a system in its own tmux session, so
  it keeps running when the page is closed (`tmux attach -t NAME` over SSH
  works too). *New agent* asks three things: the agent (Claude Code or
  opencode), the system and the folder. Only if the system is missing
  something does a setup step appear, with one button per missing piece:
  install Claude Code or opencode (official installers, no sudo) or sign
  Claude Code in with a claude.ai account. tmux itself has to be installed by
  you. Claude Code runs as `claude remote-control`, so its session appears at
  claude.ai/code and in the Claude app; the row gets an *Open in Claude*
  link. opencode runs its terminal UI. *Terminal* shows a session's screen
  live and sends what you type (keys, paste, quick Yes/No for prompts); the
  screen is only sent while someone has it open. Needs client 0.2.0.
* **Clusters**: when the client finds Slurm (`squeue` on the PATH, in a
  login shell's PATH or in a usual Slurm directory) it reports the user's
  jobs, and the Clusters tab shows them per cluster: running jobs with
  elapsed time against the limit and node list, pending jobs with reason and
  expected start (array tasks counted), fair share from `sshare` (the
  "quota"), jobs that ended in the last 24 h from `sacct`, and the
  partitions' busy/idle nodes and CPUs from `sinfo`. A *History* section
  plots fair share and the CPUs and GPUs you had running and pending over
  24 h / 7 d / 30 d, with one crosshair across all charts, so you can see
  how allocation drives fair share down, plus the fair share's change per
  day. *What used your fair share* estimates each job's part of your decayed
  usage from `sacct` (billing x run time, decayed with the cluster's
  `PriorityDecayHalfLife`; array tasks grouped). Login nodes of the same
  cluster are merged. Only read-only commands run, as the user, in the
  background: `squeue -u USER` every 30 s, `sshare`/`sinfo` every 2 min,
  `sacct` every 5 min (and every 10 min for the usage breakdown); *Refresh* asks for all of it right away. Needs
  client 0.3.0 (0.3.1 for the usage breakdown).
* **Down detection**: a system without a heartbeat for 60 s is shown as Down.

### What the heartbeat measures for the two known problems

| Problem | Measured as | Same as |
|---|---|---|
| Too many open files | open fds per process vs. its soft/hard `RLIMIT_NOFILE`, alert at 80% / 95% | `ls /proc/<pid>/fd \| wc -l`, `/proc/<pid>/limits` |
| Disk contention | per-device MB/s, IOPS, `%util`, `await`, alert at 90% util | `iostat -x 1` |
| | per-process read/write rates | `iotop -o` |
| | ZFS pool ops and bandwidth, health | `zpool iostat -v 1` |
| | ARC hit rate (overall and demand), ARC size, alert below 80% | `arcstat 1` |

The client needs no root. Without it, open files and I/O are measured for the
user's own processes (which includes jobs like dataset.py and wrap.py that
the user runs).

## Server

```bash
cp app.env.example app.env     # can stay empty
docker compose up -d --build
```

Everything persistent is in `./data` (`data/syshealth.db`, SQLite). The
container listens on port 8000 on the `caddy_net` network. Example Caddyfile:

```
syshealth.example.com {
    basic_auth {
        admin <bcrypt hash from `caddy hash-password`>
    }
    reverse_proxy syshealth:8000
}
```

Caddy's basic auth guards the whole site. Behind it, every API call needs a
session's API key (`X-SysHealth-Key`); clients send it from `SYSHEALTH_API`.

Optional settings in `app.env`: `SYSHEALTH_INTERVAL` (heartbeat seconds, 15),
`SYSHEALTH_DOWN_AFTER` (seconds without heartbeat until Down, 60),
`SYSHEALTH_RETENTION_DAYS` (30), `SYSHEALTH_INSTALL_URL` (where the
dashboard's install command fetches `install.sh`; default this server's own
`/install.sh`, which needs `-u USER` behind basic auth, so a public copy such as
the raw GitHub URL of `install.sh` is handier), `SYSHEALTH_GITHUB_REPO`
(`owner/name`: also offer client updates from that repository's main branch,
and let the installer fall back to it when the client isn't on PyPI).

## Client

On each agent (no sudo needed), run the install command from the session
menu, which already contains the session's key:

```bash
curl -fsSL -u USER https://syshealth.example.com/install.sh | SYSHEALTH_API=sh_… bash
```

It asks for the server URL (pre-filled when fetched from the server), the
Caddy basic auth user and password, and the API key if it wasn't passed; writes them as exports
into `~/.bashrc` (and `~/.zshrc` if you use zsh); installs the client with
uv; checks the connection; and sets it up to start at boot (systemd user
service, or cron `@reboot` + watchdog when that isn't possible). The script is
`install.sh` in this repository; the server serves it at `/install.sh`. Details in
[client/README.md](client/README.md).

Publish a new version with `cd client && uv build && uv publish`.

## Development

```bash
pip install -r server/requirements.txt
cd server && SYSHEALTH_DATA_DIR=../data SYSHEALTH_API=dev uvicorn syshealth_server.app:app --reload
cd client && uv run --with pytest pytest
```
