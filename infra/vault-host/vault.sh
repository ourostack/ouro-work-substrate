#!/usr/bin/env bash
# The vault's two copies, on ouroboros-host and on sanctuary. The same script is installed on both.
#   vault.sh status             which side serves vault.ouro.bot, how old the other copy is, what differs
#   vault.sh to sanctuary       move it (from ouroboros-host; `to ouroboros-host` brings it back)
#   vault.sh serve              serve from this side, when the other one is dead
# launchd runs `tick` and `copy` on ouroboros-host. The rest are steps these run, here or on the other side.
#
# Which side should serve is worked out each time from the databases: the one that went live last has the newest
# vault. A copy is loaded into a new database and never over another one, so a load that comes late can't erase a write.
# If both ever serve, both keep what was written, and `status` lists it.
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
die() { echo "$*" >&2; exit 1; }
code() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$1" || true; }
answers() { # url, seconds
  for _ in $(seq "$2"); do [ "$(code "$1")" = 200 ] && return 0; sleep 1; done
  return 1
}
runs() { [ "$(docker inspect -f '{{.State.Running}}' "$1")" = true ]; }
sql() { docker exec -i ouro-vault-db psql -qAtX -v ON_ERROR_STOP=1 -U vaultwarden -d "$1"; }
has_users() { [ "$(sql vaultwarden 2>/dev/null <<< "SELECT EXISTS (SELECT 1 FROM users)")" = t ]; }
at() { # side, verb, args...: runs this script there
  local side="$1"; shift
  if [ "$side" = "$ME" ]; then "$0" "$@"; else
    ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 "$side" "$FAR/vault.sh" "$@"
  fi
}
other() { if [ "$1" = sanctuary ]; then echo ouroboros-host; else echo sanctuary; fi; }
stamp_ok() { [[ "$1" =~ ^[0-9]{14}$ ]] || { echo "needs a UTC stamp, YYYYMMDDHHMMSS" >&2; exit 2; }; }

# Sets near and far to what each side runs (serves, partial, idle or unreachable), and newest to the side whose vault
# went live last. A side that can't be asked may have the newest, so with nothing running here newest is unknown.
look() {
  local mine theirs
  read -r near mine <<< "$("$0" state)"
  [ -n "$near" ] || die "this side's containers can't be read"
  read -r far theirs <<< "$(at sanctuary state || echo unreachable)"
  newest=ouroboros-host
  if [ "$far" = unreachable ]; then runs ouro-vaultwarden || newest=unknown
  elif [[ "$theirs" > "$mine" ]]; then newest=sanctuary; fi
}

# Whether sanctuary's connector runs, as Cloudflare sees it: yes, no or unknown. The two differ in architecture.
sanctuary_connected() {
  local seen mine
  mine="linux_$(docker version -f '{{.Server.Arch}}')"
  seen="$(cloudflared tunnel info --output json ouro-vault 2>/dev/null | tr ',{}' '\n\n\n' | sed -n 's/.*"arch": *"\([^"]*\)".*/\1/p')" ||
    { echo unknown; return; }
  if grep -qvx -e "$mine" -e '' <<< "$seen"; then echo yes; else echo no; fi
}

# Vaultwarden's files: attachments, and the key that signs sessions. Added to, never deleted from.
files() {
  if [ "$1" = sanctuary ]; then rsync -a "sanctuary:$FAR/data/" "$ROOT/data/"; else rsync -a "$ROOT/data/" "sanctuary:$FAR/data/"; fi
}
copy() { # from, to; sets stamp
  stamp="$(date -u +%Y%m%d%H%M%S)"
  files "$1"
  at "$1" dump | at "$2" load "$stamp"
  files "$1" # again, for an attachment added just before the dump
  say "ok $1's vault, loaded on $2 as copy_$stamp" | tee "$ROOT/backups/second-copy-ok" # doctor reads this file's age
}

# Marks this side's database live now. With a copy's name, that copy takes the live name first, and what had it stays as
# was_<time>. `newer` picks the newest copy, if it was taken after this side last went live.
go_live() {
  sql postgres <<SQL
DO \$\$
DECLARE pick text := '$1'; live text; now_utc text := to_char(clock_timestamp() AT TIME ZONE 'utc', 'YYYYMMDDHH24MISSUS');
BEGIN
  SELECT coalesce(shobj_description(oid, 'pg_database'), '') INTO live FROM pg_database WHERE datname = 'vaultwarden';
  IF pick = 'newer' THEN
    SELECT max(datname::text COLLATE "C") INTO pick FROM pg_database WHERE datname ~ '^copy_\d{14}\$';
    IF substr(pick, 6) COLLATE "C" <= split_part(live, ' ', 1) THEN pick := NULL; END IF;
  END IF;
  IF pick <> '' THEN
    EXECUTE format('ALTER DATABASE vaultwarden RENAME TO %I', 'was_' || now_utc);
    EXECUTE format('ALTER DATABASE %I RENAME TO vaultwarden', pick);
    live := '- ' || substr(pick, 6);
  END IF;
  EXECUTE format('COMMENT ON DATABASE vaultwarden IS %L', now_utc || ' ' || split_part(live, ' ', 2));
END \$\$;
SQL
}
start() {
  docker start ouro-vaultwarden >/dev/null
  answers http://127.0.0.1:8222/alive 60 || die "Vaultwarden doesn't answer on $ME; see docker logs ouro-vaultwarden"
  docker start ouro-vault-tunnel >/dev/null
  answers https://vault.ouro.bot/alive 60 || die "vault.ouro.bot doesn't answer through $ME's connector; see docker logs ouro-vault-tunnel"
}

case "${1:-status}" in
  dump) has_users || die "no dump: this side's vault has no users"; docker exec ouro-vault-db pg_dump -Fc --no-owner --no-acl -U vaultwarden vaultwarden ;;
  load) # stamp; the dump is on stdin
    stamp_ok "${2:-}"
    new="loading_$2_$$"
    sql postgres <<< "CREATE DATABASE $new"
    if ! docker exec -i ouro-vault-db pg_restore --exit-on-error --no-owner --no-acl --single-transaction -U vaultwarden -d "$new"; then
      sql postgres <<< "DROP DATABASE $new"
      die "not loaded: the dump is incomplete"
    fi
    if [[ "$("$0" state)" = serves* ]]; then
      sql postgres <<< "DROP DATABASE $new"
      die "not loaded: $ME serves, so its own vault is the newest"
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
  serve) # with a stamp: that copy and no other
    [ -z "${2:-}" ] || stamp_ok "$2"
    if [ -z "${2:-}" ] && [[ "$("$0" state)" = serves* ]]; then echo "$ME already serves vault.ouro.bot"; exit 0; fi
    [ -n "$(sql postgres <<< "SELECT 1 FROM pg_database WHERE datname ~ '^copy_\d{14}$' LIMIT 1")" ] || has_users ||
      die "nothing to serve: $ME has no vault with users in it and no copy of one"
    "$0" idle
    if [ -n "${2:-}" ]; then go_live "copy_$2"; else go_live newer; fi
    start
    taken="$("$0" taken)"
    echo "$ME serves vault.ouro.bot${taken:+, from the copy taken $taken UTC}"
    ;;
  resume) # serves what this side already has; `resume newest` also marks it the newest
    has_users || die "nothing to resume: $ME's vault has no users"
    [ "${2:-}" != newest ] || go_live ""
    start
    ;;
  idle) docker stop ouro-vault-tunnel ouro-vaultwarden >/dev/null ;;
  state) # what runs, then when this side's database went live
    case "$(docker inspect -f '{{.State.Running}}' ouro-vaultwarden ouro-vault-tunnel | tr '\n' ' ')" in
      "true true ") is=serves ;;
      "false false ") is=idle ;;
      "true false " | "false true ") is=partial ;;
      *) die "docker can't say what runs on $ME" ;;
    esac
    live="$(sql postgres <<< "SELECT split_part(shobj_description(oid, 'pg_database'), ' ', 1) FROM pg_database WHERE datname = 'vaultwarden'")"
    echo "$is $live"
    ;;
  taken) sql postgres <<< "SELECT split_part(shobj_description(oid, 'pg_database'), ' ', 2) FROM pg_database WHERE datname = 'vaultwarden'" ;;
  late) # stamp: entries written here after the other side's copy was taken
    stamp_ok "${2:-}"
    ! has_users || sql vaultwarden <<< "SELECT uuid, updated_at FROM ciphers WHERE updated_at >= to_timestamp('$2', 'YYYYMMDDHH24MISS')::timestamp ORDER BY 2"
    ;;

  vm) docker version >/dev/null 2>&1 || colima start ouro-vault --cpus 2 --memory 2 --disk 10 --vm-type vz --mount-type virtiofs --activate=false ;;
  tick) # makes the side with the newest vault serve, and the other one stop
    "$0" vm
    moving() { pgrep -f 'vault\.sh to ' >/dev/null; } # `to` cleans up after itself; if it was killed, this does
    ! moving || exit 0
    look
    ! moving || exit 0
    case "$newest" in
      sanctuary)
        [ "$far" = serves ] || { at sanctuary resume; say "sanctuary has the newest vault and wasn't serving it, so it serves again"; }
        [ "$near" = idle ] || { "$0" idle; say "sanctuary has the newest vault, so this Mac stopped serving"; }
        ;;
      ouroboros-host)
        if [ "$far" = unreachable ]; then
          # Only Cloudflare can say whether sanctuary serves. 530 is its answer when no connector runs at all.
          case "$(sanctuary_connected)" in
            yes) ! runs ouro-vault-tunnel || { docker stop ouro-vault-tunnel >/dev/null; say "Cloudflare lists sanctuary's connector, so this Mac's stopped"; } ;;
            no) runs ouro-vault-tunnel || { docker start ouro-vault-tunnel >/dev/null; say "started the connector"; } ;;
            unknown) runs ouro-vault-tunnel || [ "$(code https://vault.ouro.bot/alive)" != 530 ] || { docker start ouro-vault-tunnel >/dev/null; say "started the connector"; } ;;
          esac
        else
          [ "$far" = idle ] || { at sanctuary idle; say "this Mac has the newest vault, so sanctuary stopped serving"; }
          [ "$near" = serves ] || { "$0" resume; say "this Mac serves again"; }
        fi
        ;;
      *) die "$(say "sanctuary can't be reached and may have the newest vault, so nothing starts here. If sanctuary is dead, run $0 serve")" ;;
    esac
    ;;
  copy)
    look
    case "$newest $near $far" in
      "ouroboros-host serves idle") copy ouroboros-host sanctuary ;;
      "sanctuary idle serves") copy sanctuary ouroboros-host ;;
      *) die "$(say "nothing copied: ouroboros-host $near, sanctuary $far")" ;;
    esac
    ;;
  dump-newest)
    look
    [ "$newest" != unknown ] || die "no dump: sanctuary can't be reached and may have the newest vault"
    at "$newest" dump
    ;;
  to)
    to="${2:-}"
    case "$to" in sanctuary | ouroboros-host) ;; *) echo "to sanctuary, or to ouroboros-host" >&2; exit 2 ;; esac
    [ "$ME" = ouroboros-host ] || { echo "run this on ouroboros-host. If that Mac is dead, run: $0 serve" >&2; exit 2; }
    from="$(other "$to")"
    look
    case "$to $newest $near $far" in
      "sanctuary sanctuary idle serves" | "ouroboros-host ouroboros-host serves idle") echo "$to already serves vault.ouro.bot"; exit 0 ;;
      "sanctuary ouroboros-host serves idle" | "ouroboros-host sanctuary idle serves") ;;
      *) die "not moved: ouroboros-host $near, sanctuary $far. If both can be reached, $0 tick settles it; then run this again" ;;
    esac
    taken="$(at "$from" taken)"
    late="${taken:+$(at "$to" late "$taken")}"
    back() {
      at "$to" idle || true
      if at "$from" resume newest; then echo "the move failed, so $from still serves vault.ouro.bot" >&2
      else echo "the move failed, and $from doesn't serve yet; the 5-minute job starts the side with the newest vault" >&2; fi
    }
    trap back EXIT
    # From here until the other side answers, nobody can write, so nothing is left behind.
    at "$from" idle
    copy "$from" "$to"
    [[ "$(at "$from" state)" = idle* ]] || die "$from started again during the copy"
    at "$to" serve "$stamp"
    trap - EXIT
    [ -z "$late" ] || { echo "written on $to before, never on $from, and now only in $to's newest was_ database (entry id, time):"; echo "$late"; }
    ;;
  status)
    [ "$ME" = ouroboros-host ] || { echo "$ME: $("$0" state), vault.ouro.bot answers $(code https://vault.ouro.bot/alive)"; exit 0; }
    look
    echo "vault.ouro.bot answers $(code https://vault.ouro.bot/alive)"
    echo "ouroboros-host: $near"
    echo "sanctuary: $far (its connector, as Cloudflare sees it: $(sanctuary_connected))"
    echo "newest vault: $newest"
    echo "last copied: $(cat "$ROOT/backups/second-copy-ok" 2>/dev/null || echo never)"
    [ "$newest" != unknown ] || die "sanctuary can't be reached. If it is dead, run $0 serve"
    if [ "$far" != unreachable ]; then
      taken="$(at "$newest" taken)"
      late="${taken:+$(at "$(other "$newest")" late "$taken")}"
      [ -z "$late" ] || { echo "written on $(other "$newest") after $newest's copy was taken, so missing on $newest (entry id, time):"; echo "$late"; exit 1; }
    fi
    case "$newest $near $far" in
      "ouroboros-host serves idle" | "sanctuary idle serves") ;;
      *) die "not as it should be; the 5-minute job (or $0 tick) settles it once both sides can be reached" ;;
    esac
    ;;
  *) sed -n '2,6s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
