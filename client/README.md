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

## Configuration

The client reads its settings from the managed user's `~/.bashrc` on every
cycle, so changing them there takes effect without a restart:

```bash
export SYSHEALTH_URL="https://syshealth.example.com"   # where the server is
export SYSHEALTH_API="the key from the server's app.env"
export SYSHEALTH_USER="caddy basic auth user"
export SYSHEALTH_PASSWORD="caddy basic auth password"
```

## Install

```bash
uv tool install syshealth-client        # or: pipx install syshealth-client

# Recommended: a system service. Runs as root so it can read every process's
# open files and I/O, and manages the bashrc/ssh files of the user who ran sudo.
sudo "$(which syshealth-client)" install

# Without root: a user service (needs `loginctl enable-linger` to start at boot,
# which install tries to turn on). Only your own processes are visible.
syshealth-client install
```

`install` accepts `--url https://…` to write `SYSHEALTH_URL` into the bashrc,
and `--user NAME` to manage a different user than the one running sudo.

Other commands:

```bash
syshealth-client status      # systemctl status of the service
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
