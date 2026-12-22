#!/usr/bin/env bash
# Installs the vault on ouroboros-host and its second copy on sanctuary. Safe to rerun; it never moves which one serves. Usage: infra/vault-host/install.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)" STACK="$HOME/ouro-vault-stack" AGENTS="$HOME/Library/LaunchAgents"
mkdir -p "$STACK/backups"
install -m 600 "$HERE/docker-compose.yml" "$STACK/docker-compose.yml"
install -m 700 "$HERE/backup.sh" "$STACK/backup-vault.sh"
install -m 700 "$HERE/vault.sh" "$STACK/vault.sh"
test -f "$STACK/.env" || { echo "missing $STACK/.env (VAULT_PG_PASSWORD, VAULT_ADMIN_TOKEN, CLOUDFLARE_TUNNEL_TOKEN)" >&2; exit 1; }

job() { # label, schedule xml, program args...
  local label="$1" schedule="$2"; shift 2
  local args=""; for a in "$@"; do args+="<string>$a</string>"; done
  cat > "$AGENTS/$label.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array>$args</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  $schedule
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>$STACK/backups/$label.log</string>
  <key>StandardErrorPath</key><string>$STACK/backups/$label.log</string>
</dict></plist>
PLIST
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$AGENTS/$label.plist"
  echo "loaded $label"
}

# Sanctuary gets the same compose file. Only its database runs until `vault.sh to sanctuary` or `serve`. Its secrets go
# from .env into the containers over ssh; the one file there that holds any is data/rsa_key.pem, which `copy` brings.
FAR=/mnt/cache/appdata/ouro-vault
ssh -o BatchMode=yes sanctuary "umask 077; mkdir -p $FAR/data"
scp -pq "$HERE/vault.sh" "sanctuary:$FAR/vault.sh"
far() { DOCKER_HOST=ssh://sanctuary VAULT_DATA="$FAR/data" TUNNEL_RESTART=unless-stopped /opt/homebrew/bin/docker-compose --env-file "$STACK/.env" -f "$STACK/docker-compose.yml" "$@"; }
far up --no-start --no-recreate
far start vault-db
docker --context colima-ouro-vault update --restart=on-failure ouro-vault-tunnel >/dev/null

# Every 5 minutes: `colima start`, a no-op when the VM runs, then this Mac's connector unless sanctuary serves.
# The other containers come back by their restart policy.
job bot.ouro.vault-vm "<key>RunAtLoad</key><true/><key>StartInterval</key><integer>300</integer>" \
  "$STACK/vault.sh" tick
job bot.ouro.vault-copy "<key>StartInterval</key><integer>900</integer>" "$STACK/vault.sh" copy
job bot.ouro.vault-backup "<key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>15</integer></dict>" \
  "$STACK/backup-vault.sh"
