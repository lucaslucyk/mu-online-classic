#!/usr/bin/env bash
# Installs the auto-deploy timer (docs/DOCKER.md, "Auto-deploy"). Run it from
# your normal user, in the repository, with sudo; running it again updates the units:
#   sudo docker/install-autodeploy.sh               install or update, and start the timer
#   sudo docker/install-autodeploy.sh --uninstall   stop and remove it (keeps .deploy/ and the pin)
set -euo pipefail

UNIT_DIR=/etc/systemd/system
REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)

die() {
    printf 'ERROR: %s\n' "$*" >&2
    exit 1
}

[[ $EUID -eq 0 ]] || die "run it with sudo: sudo $0 $*"

if [[ ${1:-} == --uninstall ]]; then
    systemctl disable --now mu-deploy.timer 2>/dev/null || true
    systemctl stop mu-deploy.service 2>/dev/null || true
    rm -f -- "$UNIT_DIR/mu-deploy.timer" "$UNIT_DIR/mu-deploy.service"
    systemctl daemon-reload
    echo "Removed mu-deploy.timer and mu-deploy.service. The running containers, .deploy/ and"
    echo "compose.override.yaml stay; delete the pin to go back to compose.yaml's MU_IMAGE_TAG."
    exit 0
fi
[[ $# -eq 0 ]] || die "unknown argument: $1 (only --uninstall)"

user=${SUDO_USER:-}
[[ -n $user && $user != root ]] || die "run it with sudo from the user that owns the repository, not as root"
# The values end up in unit files: keep them free of spaces, quotes and systemd's % specifiers.
[[ $REPO_DIR =~ ^/[A-Za-z0-9._/+-]+$ ]] || die "the repository path '$REPO_DIR' has characters the unit files cannot hold: clone it to a plain path"
[[ $user =~ ^[a-z_][a-z0-9_-]*$ ]] || die "unexpected user name '$user'"
id -nG "$user" | tr ' ' '\n' | grep -qx docker ||
    die "$user is not in the docker group: sudo usermod -aG docker $user, then log out and back in"
owner=$(stat -c %U "$REPO_DIR")
[[ $owner == "$user" ]] || die "$REPO_DIR belongs to $owner, not $user: the deploy runs git as $user, so run this as the user that cloned it"
[[ -f $REPO_DIR/.env ]] || echo "WARNING: no .env yet: cp .env.example .env (docs/DOCKER.md, First run)" >&2

for unit in mu-deploy.service mu-deploy.timer; do
    sed -e "s|@USER@|$user|g" -e "s|@REPO@|$REPO_DIR|g" "$REPO_DIR/docker/$unit" >"$UNIT_DIR/$unit.tmp"
    chmod 0644 "$UNIT_DIR/$unit.tmp"
    mv -f -- "$UNIT_DIR/$unit.tmp" "$UNIT_DIR/$unit"
done
systemctl daemon-reload
systemctl enable --quiet mu-deploy.timer
# restart, not start: a re-run applies changed timer settings at once.
systemctl restart mu-deploy.timer

cat <<EOF
Installed: mu-deploy.timer runs $REPO_DIR/docker/deploy.sh as $user every 2 minutes.
  Next run:   systemctl list-timers mu-deploy.timer
  Logs:       journalctl -u mu-deploy.service -f
  Deploy now: sudo systemctl start mu-deploy.service    (waits until it is done)
  Pause:      sudo systemctl disable --now mu-deploy.timer
  Resume:     sudo systemctl enable --now mu-deploy.timer
  Uninstall:  sudo $REPO_DIR/docker/install-autodeploy.sh --uninstall
EOF
