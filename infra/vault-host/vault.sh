#!/usr/bin/env bash
# The vault's two copies, on ouroboros-host and on sanctuary. The same script is installed on both.
#   vault.sh status             which side serves vault.ouro.bot, how old the other copy is, what differs
#   vault.sh to sanctuary       move it (from ouroboros-host; `to ouroboros-host` brings it back)
#   vault.sh serve              serve from this side, when the other one is dead
# Run by launchd on ouroboros-host: `tick` and `copy`. Run by the ones above: dump, load, quiet, idle, state, taken, late.
#
# Nothing here waits for permission. A copy is loaded into a new database and never over another one, so a load that
# comes late can't erase a write. The side that doesn't serve has its Vaultwarden stopped, which Docker keeps across
# reboots. If both ever serve, both keep what was written, and `status` lists it.
set -euo pipefail
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
umask 077
FAR=/mnt/cache/appdata/ouro-vault
if [ "$(uname)" = Darwin ]; then
  ME=ouroboros-host ROOT="$HOME/ouro-vault-stack"
  export DOCKER_CONTEXT=colima-ouro-vault
else
  ME=sanctuary ROOT=$FAR
fi

say() { echo "$(date -u +%FT%TZ) $*"; }
code() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$1" || true; }
answers() { # url, seconds
  for _ in $(seq "$2"); do [ "$(code "$1")" = 200 ] && return 0; sleep 1; done
  return 1
}
runs() { [ "$(docker inspect -f '{{.State.Running}}' "$1")" = true ]; }
sql() { docker exec -i ouro-vault-db psql -qAtX -v ON_ERROR_STOP=1 -U vaultwarden -d "$1"; }
at() { # side, verb, args...: runs this script there
  local side="$1"; shift
  if [ "$side" = "$ME" ]; then "$0" "$@"; else
    ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 "$side" "$FAR/vault.sh" "$@"
  fi
}
other() { if [ "$1" = sanctuary ]; then echo ouroboros-host; else echo sanctuary; fi; }

# Whether sanctuary's connector runs, as Cloudflare sees it: yes, no or unknown. The two differ in architecture.
sanctuary_connected() {
  local seen mine
  mine="linux_$(docker version -f '{{.Server.Arch}}')"
  seen="$(cloudflared tunnel info --output json ouro-vault 2>/dev/null | tr ',{}' '\n\n\n' | sed -n 's/.*"arch": *"\([^"]*\)".*/\1/p')" ||
    { echo unknown; return; }
  if grep -qvx -e "$mine" -e '' <<< "$seen"; then echo yes; else echo no; fi
}

copy() { # from, to
  local stamp; stamp="$(date -u +%Y%m%d%H%M%S)"
  # Holds the key that signs sessions. Added to, never deleted from.
  if [ "$2" = sanctuary ]; then rsync -a "$ROOT/data/" "sanctuary:$FAR/data/"; else rsync -a "sanctuary:$FAR/data/" "$ROOT/data/"; fi
  at "$1" dump | at "$2" load "$stamp"
  say "ok $1's vault, loaded on $2 as copy_$stamp" | tee "$ROOT/backups/second-copy-ok" # doctor reads this file's age
}

case "${1:-status}" in
  dump) docker exec ouro-vault-db pg_dump -Fc --no-owner --no-acl -U vaultwarden vaultwarden ;;
  load) # stamp; the dump is on stdin
    [[ "${2:-}" =~ ^[0-9]{14}$ ]] || { echo "load needs a UTC stamp, YYYYMMDDHHMMSS" >&2; exit 2; }
    new="loading_$2_$$"
    sql postgres <<< "CREATE DATABASE $new"
    if ! docker exec -i ouro-vault-db pg_restore --exit-on-error --no-owner --no-acl --single-transaction -U vaultwarden -d "$new"; then
      sql postgres <<< "DROP DATABASE $new"
      echo "not loaded: the dump is incomplete" >&2
      exit 1
    fi
    sql postgres <<< "ALTER DATABASE $new RENAME TO copy_$2"
    # The newest 8 copies stay, and what a killed load left goes after a day.
    sql postgres <<'SQL' | sql postgres
SELECT format('DROP DATABASE IF EXISTS %I;', datname) FROM (
  SELECT datname, row_number() OVER (ORDER BY datname DESC) AS n FROM pg_database WHERE datname ~ '^copy_\d{14}$') c WHERE n > 8
UNION ALL
SELECT format('DROP DATABASE IF EXISTS %I;', datname) FROM pg_database
WHERE datname ~ '^loading_\d{14}_' AND substr(datname, 9, 14) < to_char(now() AT TIME ZONE 'utc' - interval '1 day', 'YYYYMMDDHH24MISS');
SQL
    ;;
  serve)
    if runs ouro-vault-tunnel && runs ouro-vaultwarden; then echo "$ME already serves vault.ouro.bot"; exit 0; fi
    docker stop ouro-vaultwarden >/dev/null
    # The newest copy takes the live name if it is newer than the one that has it. What had it stays, as was_<time>.
    sql postgres <<'SQL'
DO $$
DECLARE newest text; live text;
BEGIN
  SELECT max(datname::text COLLATE "C") INTO newest FROM pg_database WHERE datname ~ '^copy_\d{14}$';
  SELECT coalesce(shobj_description(oid, 'pg_database'), '') INTO live FROM pg_database WHERE datname = 'vaultwarden';
  IF newest COLLATE "C" > live THEN
    EXECUTE format('ALTER DATABASE vaultwarden RENAME TO %I', 'was_' || to_char(now() AT TIME ZONE 'utc', 'YYYYMMDDHH24MISS'));
    EXECUTE format('ALTER DATABASE %I RENAME TO vaultwarden', newest);
    EXECUTE format('COMMENT ON DATABASE vaultwarden IS %L', newest);
  END IF;
END $$;
SQL
    docker start ouro-vaultwarden >/dev/null
    answers http://127.0.0.1:8222/alive 60 || { echo "not serving: Vaultwarden doesn't answer here; see docker logs ouro-vaultwarden" >&2; exit 1; }
    docker start ouro-vault-tunnel >/dev/null
    answers https://vault.ouro.bot/alive 60 || { docker stop ouro-vault-tunnel >/dev/null; echo "not serving: vault.ouro.bot didn't answer through this side's connector, so it is stopped again" >&2; exit 1; }
    taken="$("$0" taken)"
    echo "$ME serves vault.ouro.bot${taken:+, from the copy taken $taken UTC}"
    ;;
  quiet) docker stop ouro-vaultwarden >/dev/null ;;
  idle) docker stop ouro-vault-tunnel ouro-vaultwarden >/dev/null ;;
  state) if runs ouro-vault-tunnel; then echo serves; else echo idle; fi ;;
  taken) sql postgres <<< "SELECT substr(shobj_description(oid, 'pg_database'), 6) FROM pg_database WHERE datname = 'vaultwarden'" ;;
  late) # stamp: entries written here after the other side's copy was taken
    [[ "${2:-}" =~ ^[0-9]{14}$ ]] || exit 2
    sql vaultwarden <<< "SELECT uuid, updated_at FROM ciphers WHERE updated_at >= to_timestamp('$2', 'YYYYMMDDHH24MISS')::timestamp ORDER BY 2"
    ;;

  tick) # keeps the VM up, and this Mac's connector on unless sanctuary's is
    colima start ouro-vault --cpus 2 --memory 2 --disk 10 --vm-type vz --mount-type virtiofs --activate=false
    runs ouro-vaultwarden || exit 0 # moved to sanctuary by hand
    case "$(sanctuary_connected)" in
      # Cloudflare can list a connector a little after it stops, so sanctuary is asked too.
      yes) [ "$(at sanctuary state)" = idle ] || { "$0" idle; say "sanctuary serves the vault, so this Mac stopped serving"; } ;;
      no) runs ouro-vault-tunnel || { docker start ouro-vault-tunnel >/dev/null; say "started the connector"; } ;;
      # 530 is Cloudflare's answer when no connector runs at all.
      unknown) runs ouro-vault-tunnel || [ "$(code https://vault.ouro.bot/alive)" != 530 ] || { docker start ouro-vault-tunnel >/dev/null; say "started the connector"; } ;;
    esac
    ;;
  copy)
    if [ "$("$0" state)" = serves ]; then copy ouroboros-host sanctuary
    elif [ "$(at sanctuary state)" = serves ]; then copy sanctuary ouroboros-host
    else say "nothing copied: neither side serves the vault" >&2; exit 1; fi
    ;;
  dump-serving) if [ "$("$0" state)" = serves ]; then "$0" dump; else at sanctuary dump; fi ;;
  to)
    to="${2:-}"
    case "$to" in sanctuary | ouroboros-host) ;; *) echo "to sanctuary, or to ouroboros-host" >&2; exit 2 ;; esac
    [ "$ME" = ouroboros-host ] || { echo "run this on ouroboros-host. If that Mac is dead, run: $0 serve" >&2; exit 2; }
    from="$(other "$to")"
    here="$(at "$to" state)" there="$(at "$from" state)"
    [ "$here $there" != "serves idle" ] || { echo "$to already serves vault.ouro.bot"; exit 0; }
    [ "$there" = serves ] || { echo "neither side serves vault.ouro.bot: run serve on the one with the newest data (status shows it)" >&2; exit 1; }
    # From here until the other side answers, nobody can write, so nothing is left behind.
    trap 'at "$from" serve; echo "the move failed, so $from still serves vault.ouro.bot" >&2' EXIT
    at "$from" quiet
    copy "$from" "$to"
    at "$to" serve
    trap - EXIT
    at "$from" idle
    # The 5-minute job may have seen both connectors for a moment and stopped this one.
    answers https://vault.ouro.bot/alive 30 || at "$to" serve
    ;;
  status)
    [ "$ME" = ouroboros-host ] || { echo "$ME: $("$0" state), vault.ouro.bot answers $(code https://vault.ouro.bot/alive)"; exit 0; }
    near="$("$0" state)" far="$(at sanctuary state 2>/dev/null)" || far=unreachable
    echo "vault.ouro.bot answers $(code https://vault.ouro.bot/alive)"
    echo "ouroboros-host: $near"
    echo "sanctuary: $far (its connector, as Cloudflare sees it: $(sanctuary_connected))"
    echo "last copied: $(cat "$ROOT/backups/second-copy-ok" 2>/dev/null || echo never)"
    case "$near $far" in
      "serves idle") serving=ouroboros-host ;;
      "idle serves") serving=sanctuary ;;
      "serves serves") echo "BOTH SERVE: the next tick stops this Mac's side"; serving=sanctuary ;;
      "idle idle") echo "NOTHING SERVES THE VAULT: run $0 serve"; exit 1 ;;
      *) exit 1 ;;
    esac
    taken="$(at "$serving" taken)"
    [ -n "$taken" ] || exit 0
    late="$(at "$(other "$serving")" late "$taken")"
    [ -z "$late" ] || { echo "written on $(other "$serving") after $serving's copy was taken, so missing on $serving (entry id, time):"; echo "$late"; exit 1; }
    ;;
  *) sed -n '2,6s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
