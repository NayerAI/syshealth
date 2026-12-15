#!/usr/bin/env bash
# SysHealth client installer. No root needed.
#
#   curl -fsSL https://raw.githubusercontent.com/NayerAI/syshealth/main/install.sh | bash
#
# or from the server itself (pre-fills that server's URL):
#
#   curl -fsSL -u USER https://syshealth.wsbrg.com/install.sh | bash
#
# It asks for the server URL, the basic auth user and password and the API key,
# writes them as exports into ~/.bashrc (and ~/.zshrc if you use zsh), installs
# the syshealth-client package with uv, checks the connection and sets it up to
# start at boot. Any SYSHEALTH_* variable already in the environment skips its
# question, so it can also run unattended.

set -euo pipefail

DEFAULT_URL="__SYSHEALTH_DEFAULT_URL__"
case "$DEFAULT_URL" in __*) DEFAULT_URL="https://syshealth.wsbrg.com" ;; esac
PACKAGE="${SYSHEALTH_PACKAGE:-syshealth-client}"
FALLBACK_PACKAGE="syshealth-client @ https://github.com/NayerAI/syshealth/archive/refs/heads/main.tar.gz#subdirectory=client"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '  %s\n' "$*"; }
fail() { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }

# When piped into bash, stdin is the script, so questions go to the terminal.
if [ -r /dev/tty ] && { : < /dev/tty; } 2>/dev/null; then TTY=/dev/tty; else TTY=""; fi

# current value of an exported variable in ~/.bashrc (last one wins)
current() {
  [ -f "$HOME/.bashrc" ] || return 0
  sed -n -E "s/^[[:space:]]*export[[:space:]]+$1=//p" "$HOME/.bashrc" | tail -n1 | sed -E 's/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/'
}

ask() {  # ask VAR "Question" default secret
  local var="$1" question="$2" def="$3" secret="${4:-}" answer=""
  if [ -n "${!var:-}" ]; then return 0; fi
  [ -n "$TTY" ] || { [ -n "$def" ] && { printf -v "$var" '%s' "$def"; return 0; }; fail "$var is not set and there is no terminal to ask."; }
  while :; do
    if [ -n "$secret" ]; then
      if [ -n "$def" ]; then printf '%s [keep current]: ' "$question" > "$TTY"; else printf '%s: ' "$question" > "$TTY"; fi
      IFS= read -rs answer < "$TTY"; printf '\n' > "$TTY"
    else
      if [ -n "$def" ]; then printf '%s [%s]: ' "$question" "$def" > "$TTY"; else printf '%s: ' "$question" > "$TTY"; fi
      IFS= read -r answer < "$TTY"
    fi
    answer="${answer:-$def}"
    [ -n "$answer" ] && break
    printf '  This one is required.\n' > "$TTY"
  done
  printf -v "$var" '%s' "$answer"
}

bold "SysHealth client setup"

# ------------------------------------------------------------------ questions
ask_all() {
  local url_default
  url_default="$(current SYSHEALTH_URL || true)"
  ask SYSHEALTH_URL "Server URL" "${url_default:-$DEFAULT_URL}"
  SYSHEALTH_URL="${SYSHEALTH_URL%/}"
  ask SYSHEALTH_USER "Basic auth user" "$(current SYSHEALTH_USER || true)"
  ask SYSHEALTH_PASSWORD "Basic auth password" "$(current SYSHEALTH_PASSWORD || true)" secret
  ask SYSHEALTH_API "API key (from the dashboard: create or open a session)" "$(current SYSHEALTH_API || true)" secret
}
ask_all
export SYSHEALTH_URL SYSHEALTH_USER SYSHEALTH_PASSWORD SYSHEALTH_API

# ------------------------------------------------------------------ install
bold "Installing the client"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if ! command -v uv >/dev/null 2>&1; then
  info "Installing uv into ~/.local/bin"
  curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh >/dev/null
  command -v uv >/dev/null 2>&1 || fail "uv could not be installed."
fi
if ! uv tool install --quiet --upgrade --python ">=3.9" "$PACKAGE" 2>/tmp/syshealth-install.$$; then
  if [ -z "${SYSHEALTH_PACKAGE:-}" ]; then
    info "Not on PyPI yet, installing from GitHub instead"
    uv tool install --quiet --upgrade --python ">=3.9" "$FALLBACK_PACKAGE" || { cat /tmp/syshealth-install.$$ >&2; fail "Installing the client failed."; }
  else
    cat /tmp/syshealth-install.$$ >&2; fail "Installing $PACKAGE failed."
  fi
fi
rm -f /tmp/syshealth-install.$$
BIN="$(uv tool dir --bin 2>/dev/null)/syshealth-client"
[ -x "$BIN" ] || BIN="$(command -v syshealth-client || true)"
[ -x "$BIN" ] || fail "syshealth-client was installed but can't be found."
info "Installed $("$BIN" --version)"

# ------------------------------------------------------------------ settings
bold "Saving settings"
RC_ARGS=()
case "${SHELL:-}" in */zsh) RC_ARGS+=(--rc "$HOME/.zshrc") ;; esac
[ -f "$HOME/.zshrc" ] && [[ " ${RC_ARGS[*]-} " != *".zshrc"* ]] && RC_ARGS+=(--rc "$HOME/.zshrc")
"$BIN" configure ${RC_ARGS[@]+"${RC_ARGS[@]}"} | sed 's/^/  /'

# ------------------------------------------------------------------ check
bold "Checking the connection"
tries=0
until "$BIN" check 2>&1 | sed 's/^/  /'; [ "${PIPESTATUS[0]}" -eq 0 ]; do
  tries=$((tries + 1))
  [ -n "$TTY" ] && [ "$tries" -lt 3 ] || { info "Continuing anyway; the client keeps retrying. Fix the values in ~/.bashrc."; break; }
  printf 'Enter the values again? [Y/n]: ' > "$TTY"; IFS= read -r yn < "$TTY"
  case "$yn" in [nN]*) break ;; esac
  unset SYSHEALTH_URL SYSHEALTH_USER SYSHEALTH_PASSWORD SYSHEALTH_API
  ask_all
  export SYSHEALTH_URL SYSHEALTH_USER SYSHEALTH_PASSWORD SYSHEALTH_API
  "$BIN" configure ${RC_ARGS[@]+"${RC_ARGS[@]}"} >/dev/null
done

# ------------------------------------------------------------------ service
bold "Starting at boot"
"$BIN" install 2>&1 | sed 's/^/  /'

bold "Done. This system shows up in the dashboard within a few seconds."
info "Status: syshealth-client status    Remove: syshealth-client uninstall"
