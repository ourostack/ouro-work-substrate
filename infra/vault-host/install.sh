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
  for _ in 1 2 3 4 5 6 7 8 9 10; do # the old job can take a moment to go
    launchctl bootstrap "gui/$(id -u)" "$AGENTS/$label.plist" 2>/dev/null && { echo "loaded $label"; return; }
    sleep 1
  done
  echo "launchd didn't load $label" >&2; exit 1
}

compose() { /opt/homebrew/bin/docker-compose --env-file "$STACK/.env" -f "$STACK/docker-compose.yml" "$@"; }

# This Mac. Containers that exist are left as they are; on a new Mac only the database starts, and the 5-minute job
# starts the rest if this side has the newest vault.
"$STACK/vault.sh" vm
export DOCKER_CONTEXT=colima-ouro-vault
compose up --no-start --no-recreate
compose start vault-db
docker update --restart=no ouro-vault-tunnel >/dev/null

# Every 5 minutes: starts the VM if it's down, then makes the side with the newest vault serve and the other one stop.
job bot.ouro.vault-vm "<key>RunAtLoad</key><true/><key>StartInterval</key><integer>300</integer>" \
  "$STACK/vault.sh" tick
job bot.ouro.vault-copy "<key>StartInterval</key><integer>900</integer>" "$STACK/vault.sh" copy
job bot.ouro.vault-backup "<key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>15</integer></dict>" \
  "$STACK/backup-vault.sh"

# Sanctuary gets the same compose file. Only its database runs until `vault.sh to sanctuary` or `serve`. .env isn't
# copied there, but Docker keeps what the containers need from it (the database password, the admin token and the tunnel
# token) in its own files on sanctuary, readable by root. data/rsa_key.pem comes with `copy`.
FAR=/mnt/cache/appdata/ouro-vault
ssh -o BatchMode=yes sanctuary "umask 077; mkdir -p $FAR/data"
scp -pq "$HERE/vault.sh" "sanctuary:$FAR/vault.sh"
unset DOCKER_CONTEXT
far() { DOCKER_HOST=ssh://sanctuary VAULT_DATA="$FAR/data" TUNNEL_RESTART=unless-stopped compose "$@"; }
has="$(ssh -o BatchMode=yes sanctuary "docker ps -aq --filter name=ouro-vault")"
state="$([ -z "$has" ] || ssh -o BatchMode=yes sanctuary "$FAR/vault.sh" state)"
case "${has:+has }$state" in
  "" | "has idle"*) far up --no-start ;; # also takes a changed image or setting
  *) echo "sanctuary isn't idle ($state), so its containers were left as they are" ;;
esac
far start vault-db
