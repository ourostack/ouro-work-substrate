#!/usr/bin/env bash
# Installs the vault.ouro.bot host pieces on ouroboros-host. Safe to rerun. Usage: infra/vault-host/install.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)" STACK="$HOME/ouro-vault-stack" AGENTS="$HOME/Library/LaunchAgents"
mkdir -p "$STACK/backups"
install -m 600 "$HERE/docker-compose.yml" "$STACK/docker-compose.yml"
install -m 700 "$HERE/backup.sh" "$STACK/backup-vault.sh"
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

# The vault's own Colima VM. `colima start` is a no-op when it is running, so this starts it at login
# and restarts it within 5 minutes if anything stops it. The containers come back by their restart policy.
job bot.ouro.vault-vm "<key>RunAtLoad</key><true/><key>StartInterval</key><integer>300</integer>" \
  /opt/homebrew/bin/colima start ouro-vault --cpus 2 --memory 2 --disk 10 --vm-type vz --mount-type virtiofs --activate=false
job bot.ouro.vault-backup "<key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>15</integer></dict>" \
  "$STACK/backup-vault.sh"
