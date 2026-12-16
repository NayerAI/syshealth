# syshealth-client

The agent for the SysHealth dashboard. It runs as a systemd service that starts
at boot and

* sends a heartbeat every 15 seconds with CPU, memory, disk usage, per-process
  open files vs. their `RLIMIT_NOFILE` limits, disk I/O (`iostat -x` style
  throughput, IOPS, `%util`, `await`), per-process I/O (`iotop -o` style), and
  ZFS pool I/O plus the ARC hit rate when ZFS is present;
* reports the user's SSH public keys (`~/.ssh/*.pub`) and
  `~/.ssh/authorized_keys`, so the dashboard can draw who can SSH where;
* reports the variables exported in `~/.bashrc`;
* applies changes made in the dashboard: adding or removing keys in
  `authorized_keys`, and setting or deleting `export` lines in `~/.bashrc`
  (a backup of the previous version is kept as `*.syshealth.bak`).
* starts coding agents (Claude Code remote control, opencode) in tmux
  sessions when asked from the dashboard's Agents tab, reports the user's
  tmux sessions and which agent tools are installed, and, while someone has
  a session open in the dashboard, sends its screen and types the keys sent
  back. Only fixed commands are started: the two agents, their official
  installers and `claude auth login`.

## Configuration

The client reads its settings from the managed user's `~/.bashrc` on every
cycle, so changing them there takes effect without a restart:

```bash
export SYSHEALTH_URL="https://syshealth.wsbrg.com"   # optional, this is the default
export SYSHEALTH_API="the session's API key from the dashboard"
export SYSHEALTH_USER="caddy basic auth user"
export SYSHEALTH_PASSWORD="caddy basic auth password"
```

## Install (no sudo needed)

```bash
curl -fsSL https://raw.githubusercontent.com/NayerAI/syshealth/main/install.sh | bash
```

The script asks for the URL, basic auth user/password and API key, writes
them into your shell rc files, installs this package with uv and runs
`syshealth-client install`. Done by hand, that is:

```bash
uv tool install syshealth-client
SYSHEALTH_USER=… SYSHEALTH_PASSWORD=… SYSHEALTH_API=… syshealth-client configure --rc ~/.zshrc
syshealth-client check
syshealth-client install
```

`install` works without root and picks what the machine allows:

1. a systemd **user** service, if `systemctl --user` works and lingering is on
   (it tries `loginctl enable-linger` for you, which many systems allow
   without sudo), so it starts at boot and restarts on crashes;
2. otherwise **cron**: an `@reboot` entry starts it at boot, and a per-minute
   watchdog entry restarts it if it dies. The client holds a lock file, so the
   watchdog never starts a second copy.

Force one with `--method systemd` or `--method cron`. With cron, logs go to
`~/.config/syshealth/client.log` (rotated at 5 MB).

Without root the client sees open files and I/O of your own processes only,
which covers the jobs you run yourself. If you ever do have root,
`sudo "$(which syshealth-client)" install` installs a system service that
sees every process.

`install` also accepts `--url https://…` to write `SYSHEALTH_URL` into the bashrc.

Other commands:

```bash
syshealth-client status      # running? how is it installed? last log lines
syshealth-client show        # print the heartbeat this machine would send
syshealth-client run -v      # run in the foreground
syshealth-client uninstall
```

## Publishing

```bash
cd client
uv build
uv publish
```

Bump `__version__` in `src/syshealth_client/__init__.py` before each release.
