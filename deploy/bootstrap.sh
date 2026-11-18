#!/usr/bin/env bash
# One-time (and safely repeatable) setup of a fresh Ubuntu 24.04 box. Run as root:
#   DEPLOY_SSH_PUBKEY="<your public key line>" bash deploy/bootstrap.sh
# If DEPLOY_SSH_PUBKEY is unset, root's existing authorized_keys are copied to the deploy user.
#
# What it does, in order:
#   1. the `deploy` user, SSH keys only (refuses to continue with no key: it would lock you out)
#   2. sshd: no password logins, no root login
#   3. ufw: allow 22, 80 and 443 only
#   4. unattended-upgrades, fail2ban, Docker Engine with the compose plugin
#   5. /srv/settle/{staging,production}, mode 700, owned by deploy, and the Docker networks
#      settle-{staging,production} (Caddy joins both, so it can start before any deploy)
#   6. a nightly backup systemd timer per environment
# Idempotent: every step checks before it changes. Contains no secret.
set -euo pipefail

[ "${EUID:-$(id -u)}" -eq 0 ] || { echo "bootstrap: run as root" >&2; exit 1; }
# shellcheck disable=SC1091
. /etc/os-release
[ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = "24.04" ] || { echo "bootstrap: this is for Ubuntu 24.04 (found ${PRETTY_NAME:-unknown})" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

DEPLOY_USER=deploy
ENVIRONMENTS=(staging production)
SRV=/srv/settle
log() { echo "bootstrap: $*"; }

# --- 1. deploy user, keys only -----------------------------------------------------------------
if ! id "$DEPLOY_USER" >/dev/null 2>&1; then
  log "creating user $DEPLOY_USER"
  adduser --disabled-password --gecos "" "$DEPLOY_USER"
fi
passwd -l "$DEPLOY_USER" >/dev/null 2>&1 || true # no password at all: keys only
HOME_DIR="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)"
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$HOME_DIR/.ssh"
AUTH="$HOME_DIR/.ssh/authorized_keys"
touch "$AUTH"
if [ -n "${DEPLOY_SSH_PUBKEY:-}" ]; then
  [[ "$DEPLOY_SSH_PUBKEY" =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp[0-9]+|sk-ssh-ed25519@openssh.com)\ [A-Za-z0-9+/=]+ ]] \
    || { echo "bootstrap: DEPLOY_SSH_PUBKEY is not a public key line" >&2; exit 1; }
  grep -qxF "$DEPLOY_SSH_PUBKEY" "$AUTH" || printf '%s\n' "$DEPLOY_SSH_PUBKEY" >> "$AUTH"
elif [ ! -s "$AUTH" ] && [ -s /root/.ssh/authorized_keys ]; then
  log "copying root's authorized_keys to $DEPLOY_USER"
  cat /root/.ssh/authorized_keys >> "$AUTH"
fi
chown "$DEPLOY_USER:$DEPLOY_USER" "$AUTH"
chmod 600 "$AUTH"
[ -s "$AUTH" ] || { echo "bootstrap: no SSH key for $DEPLOY_USER. Set DEPLOY_SSH_PUBKEY; disabling passwords now would lock you out." >&2; exit 1; }

# --- 2. sshd: keys only, no root -----------------------------------------------------------------
# sshd uses the first value it reads, and conf.d files are read in name order, so 10- beats the
# provider's 50-cloud-init.conf (which often sets PasswordAuthentication yes).
SSHD_DROPIN=/etc/ssh/sshd_config.d/10-settle-hardening.conf
install -d -m 755 /etc/ssh/sshd_config.d
want_sshd="$(cat <<'CONF'
# Managed by deploy/bootstrap.sh
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PubkeyAuthentication yes
CONF
)"
if [ ! -f "$SSHD_DROPIN" ] || [ "$(cat "$SSHD_DROPIN")" != "$want_sshd" ]; then
  backup=""
  if [ -f "$SSHD_DROPIN" ]; then backup="$(mktemp)"; cp -p "$SSHD_DROPIN" "$backup"; fi
  printf '%s\n' "$want_sshd" > "$SSHD_DROPIN"
  chmod 644 "$SSHD_DROPIN"
  if ! sshd -t; then # a broken config must never be reloaded: put the previous state back
    if [ -n "$backup" ]; then mv "$backup" "$SSHD_DROPIN"; else rm -f "$SSHD_DROPIN"; fi
    echo "bootstrap: sshd -t rejected the hardening drop-in; it was reverted and sshd was not reloaded" >&2
    exit 1
  fi
  [ -z "$backup" ] || rm -f "$backup"
  log "reloading sshd"
  systemctl reload ssh
fi

# --- 3. firewall: 22, 80, 443 ----------------------------------------------------------------------
apt-get update -qq
apt-get install -y -qq ufw ca-certificates curl gnupg >/dev/null
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

# --- 4. upgrades, fail2ban, Docker -------------------------------------------------------------------
apt-get install -y -qq unattended-upgrades fail2ban >/dev/null
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
install -d -m 755 /etc/fail2ban/jail.d
cat > /etc/fail2ban/jail.d/settle.local <<'CONF'
[sshd]
enabled = true
maxretry = 5
bantime = 1h
CONF
systemctl enable --now fail2ban >/dev/null
systemctl restart fail2ban

DOCKER_KEY=/etc/apt/keyrings/docker.asc
DOCKER_FPR=9DC858229FC7DD38854AE2D88D81803C0EBFCD88 # Docker's published apt signing key
if [ ! -f "$DOCKER_KEY" ]; then
  install -d -m 755 /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o "$DOCKER_KEY"
  gpg --show-keys --with-colons "$DOCKER_KEY" | awk -F: '$1=="fpr"{print $10}' | grep -qx "$DOCKER_FPR" \
    || { rm -f "$DOCKER_KEY"; echo "bootstrap: Docker's signing key does not match the published fingerprint" >&2; exit 1; }
  chmod 644 "$DOCKER_KEY"
fi
echo "deb [arch=$(dpkg --print-architecture) signed-by=$DOCKER_KEY] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
apt-get update -qq
apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
# Bounded container logs, so a chatty service cannot fill the disk.
if [ ! -f /etc/docker/daemon.json ]; then
  install -d -m 755 /etc/docker
  cat > /etc/docker/daemon.json <<'CONF'
{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "5" } }
CONF
  systemctl restart docker
fi
systemctl enable --now docker >/dev/null
# docker group membership is root-equivalent on this box: the deploy key must be guarded like a root key.
usermod -aG docker "$DEPLOY_USER"

# --- 5. directories ---------------------------------------------------------------------------------
install -d -m 755 "$SRV"
for e in "${ENVIRONMENTS[@]}"; do
  install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$SRV/$e"
  # External to every compose project (see deploy/compose.{env}.yml), so creating it here is safe.
  docker network inspect "settle-$e" >/dev/null 2>&1 || docker network create "settle-$e" >/dev/null
done

# --- 6. nightly backup timers -------------------------------------------------------------------------
# The service runs the compose `backup` job (base backup + retention of the newest 14 full backups) as
# the deploy user. It is skipped until the first deploy has put the checkout in place. Each run reports
# to Sentry as pg-backup-{environment} when SENTRY_DSN is set in the owner env file.
backup_minute() { case "$1" in staging) echo 15 ;; *) echo 30 ;; esac; }
for e in "${ENVIRONMENTS[@]}"; do
  cat > "/etc/systemd/system/settle-backup-$e.service" <<UNIT
[Unit]
Description=Settle $e Postgres base backup (WAL-G)
After=docker.service
Requires=docker.service
ConditionPathExists=$SRV/$e/repo/deploy/compose.yml

[Service]
Type=oneshot
User=$DEPLOY_USER
Group=docker
WorkingDirectory=$SRV/$e/repo/deploy
Environment=SETTLE_TAG=$e
ExecStart=/usr/bin/docker compose -f compose.yml -f compose.$e.yml --profile tools run --rm backup
TimeoutStartSec=2h
UNIT
  cat > "/etc/systemd/system/settle-backup-$e.timer" <<UNIT
[Unit]
Description=Nightly Settle $e backup

[Timer]
OnCalendar=*-*-* 02:$(backup_minute "$e"):00 UTC
Persistent=true

[Install]
WantedBy=timers.target
UNIT
done
systemctl daemon-reload
for e in "${ENVIRONMENTS[@]}"; do
  systemctl enable --now "settle-backup-$e.timer"
done

log "done. Next: clone the repository into $SRV/{staging,production}/repo as $DEPLOY_USER, fill deploy/.env and deploy/env/*.env (docs/runbooks/server.md)."
