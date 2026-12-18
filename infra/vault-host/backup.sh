#!/usr/bin/env bash
# Nightly pg_dump of vault.ouro.bot's Postgres. Keeps a dump only if pg_dump succeeded and wrote bytes,
# and prunes old dumps only after a good one, so a stopped VM can never replace good backups with empty files.
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" DOCKER_CONTEXT=colima-ouro-vault
DIR="$HOME/ouro-vault-stack/backups"
OUT="$DIR/vault-pg-$(date -u +%Y%m%d-%H%M).dump"
umask 077
trap 'rm -f "$OUT.partial"' EXIT
docker exec ouro-vault-db pg_dump -Fc --no-owner --no-acl -U vaultwarden vaultwarden > "$OUT.partial"
test -s "$OUT.partial"
mv "$OUT.partial" "$OUT"
find "$DIR" -name "vault-pg-*.dump" -mtime +14 -delete
echo "$(date -u +%FT%TZ) ok $(basename "$OUT") $(wc -c < "$OUT") bytes"
