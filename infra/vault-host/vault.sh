#!/usr/bin/env bash
# The vault's two copies, on ouroboros-host and on sanctuary. The same script is installed on both.
#   vault.sh status             which side serves vault.ouro.bot, how old the other copy is, what differs
#   vault.sh to sanctuary       move it (from ouroboros-host; `to ouroboros-host` brings it back)
#   vault.sh serve              serve from this side, when the other one is dead
#   vault.sh settle "..."       record what you chose for the entries `status` lists as set aside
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
  export DOCKER_HOST="unix://$HOME/.colima/ouro-vault/docker.sock"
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
  local near_live far_live
  read -r near near_live <<< "$("$0" state)"
  [ -n "$near" ] || die "this side's containers can't be read"
  read -r far far_live <<< "$(at sanctuary state || echo unreachable)"
  newest=ouroboros-host
  if [ "$far" = unreachable ]; then runs ouro-vaultwarden || newest=unknown
  elif [[ "$far_live" > "$near_live" ]]; then newest=sanctuary; fi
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

# Gives a copy the live name, in one transaction; what had it stays as was_<time>. `newer` picks the newest copy, and
# only if it was taken after this side's own vault was.
swap() {
  sql postgres <<SQL
DO \$\$
DECLARE pick text := '$1'; live text;
BEGIN
  SELECT coalesce(shobj_description(oid, 'pg_database'), '') INTO live FROM pg_database WHERE datname = 'vaultwarden';
  IF pick = 'newer' THEN
    SELECT max(datname::text COLLATE "C") INTO pick FROM pg_database WHERE datname ~ '^copy_\d{14}\$';
    IF substr(pick, 6) COLLATE "C" <= greatest(split_part(live, ' ', 1) COLLATE "C", split_part(live, ' ', 2) COLLATE "C") THEN RETURN; END IF;
  END IF;
  IF pick IS NULL THEN RETURN; END IF;
  EXECUTE format('ALTER DATABASE vaultwarden RENAME TO %I', 'was_' || to_char(clock_timestamp() AT TIME ZONE 'utc', 'YYYYMMDDHH24MISSUS'));
  EXECUTE format('ALTER DATABASE %I RENAME TO vaultwarden', pick);
  EXECUTE format('COMMENT ON DATABASE vaultwarden IS %L', ' ' || substr(pick, 6));
END \$\$;
SQL
}
# Writes on this side's database that it went live now, before when its copy was taken.
mark() {
  sql postgres <<'SQL'
DO $$ BEGIN
  EXECUTE format('COMMENT ON DATABASE vaultwarden IS %L', to_char(clock_timestamp() AT TIME ZONE 'utc', 'YYYYMMDDHH24MISSUS') || ' ' ||
    (SELECT split_part(coalesce(shobj_description(oid, 'pg_database'), ''), ' ', 2) FROM pg_database WHERE datname = 'vaultwarden'));
END $$;
SQL
}
# What to run when only a person or agent can tell which vault to keep.
choose() {
  echo "Entries last changed $("$0" last) on ouroboros-host ($near) and $(at sanctuary last) on sanctuary ($far). Run serve on the side with the later one: $0 serve here, or $FAR/vault.sh serve on sanctuary, which needs this Mac's stopped first ($0 idle)"
}
# After look, with both sides reachable: entries written on the older side since the two databases parted (the later of
# the times their copies were taken) that the newest doesn't have as they are, and that no agent has settled yet. Each
# one found is kept in set-aside.log, so a later move can't put it out of sight.
set_aside() {
  local here there split old="" new log="$ROOT/backups/set-aside.log" settled="$ROOT/backups/settled.log"
  here="$("$0" taken)" || die "can't tell when this side's copy was taken"
  there="$(at sanctuary taken)" || die "can't tell when sanctuary's copy was taken"
  split="$(printf '%s\n' "$here" "$there" | sort | tail -1)"
  if [ -n "$split" ]; then old="$(at "$(other "$newest")" late "$split")" || die "can't list what was written on $(other "$newest")"; fi
  new="$(at "$newest" late 19700101000000)" || die "can't list what $newest has"
  touch "$log" "$settled" && old="$( (cat "$log" && echo "$old") | sort -u)" || die "can't read $log"
  old="$({ echo "$new"; cat "$settled"; } | awk 'NR == FNR { known[$0]; next } $0 != "" && !($0 in known)' - <(echo "$old"))" ||
    die "can't compare the two sides"
  { printf '%s' "${old:+$old$'\n'}" | tee "$log.$$" && mv "$log.$$" "$log"; } || die "can't write $log"
}
# With `newest`, writes down that this side goes live before anybody can reach it, so no side ever serves unmarked.
# If nobody can then reach it, the old mark comes back: the other side may be serving.
start() {
  local before
  docker start ouro-vaultwarden >/dev/null || return 1
  answers http://127.0.0.1:8222/alive 60 || die "Vaultwarden doesn't answer on $ME; see docker logs ouro-vaultwarden"
  if [ -n "${1:-}" ]; then
    before="$(sql postgres <<< "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = 'vaultwarden'")" || return 1
    mark || return 1
  fi
  if ! docker start ouro-vault-tunnel >/dev/null || ! answers https://vault.ouro.bot/alive 60; then
    [ -z "${1:-}" ] || sql postgres <<< "COMMENT ON DATABASE vaultwarden IS '$before'"
    die "vault.ouro.bot doesn't answer through $ME's connector; see docker logs ouro-vault-tunnel"
  fi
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
    if [ -z "${2:-}" ]; then
      up="$(code https://vault.ouro.bot/alive)"
      if [[ "$("$0" state)" = serves* ]]; then
        [ "$up" = 200 ] || die "$ME runs the vault, but vault.ouro.bot doesn't answer; see docker logs ouro-vault-tunnel"
        mark # whoever runs this has chosen this side, even if the other went live later
        echo "$ME already serves vault.ouro.bot"; exit 0
      fi
      [ "$up" != 200 ] || die "$(other "$ME") still serves vault.ouro.bot. To move it, run vault.sh to $ME on ouroboros-host"
    fi
    [ -n "$(sql postgres <<< "SELECT 1 FROM pg_database WHERE datname ~ '^copy_\d{14}$' LIMIT 1")" ] || has_users ||
      die "nothing to serve: $ME has no vault with users in it and no copy of one"
    "$0" idle
    if [ -n "${2:-}" ]; then swap "copy_$2"; else swap newer; fi
    (start newest) || { "$0" idle; die "$ME doesn't serve; nothing was left running"; }
    taken="$("$0" taken)"
    echo "$ME serves vault.ouro.bot${taken:+, from the copy taken $taken UTC}"
    ;;
  resume) # serves what this side already has; `resume newest` also makes it count as the newest, as after a restore
    has_users || die "nothing to resume: $ME's vault has no users"
    start "${2:-}"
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
  last) ! has_users || sql vaultwarden <<< "SELECT max(updated_at) FROM ciphers" ;; # when an entry here last changed
  late) # stamp: entries written here since then
    stamp_ok "${2:-}"
    there="$(sql vaultwarden <<< "SELECT to_regclass('ciphers') IS NOT NULL")" # a new side has no tables yet
    [ "$there" = f ] || sql vaultwarden <<< "SELECT uuid, updated_at FROM ciphers WHERE updated_at >= to_timestamp('$2', 'YYYYMMDDHH24MISS')::timestamp ORDER BY 2"
    ;;

  vm) # starts the VM, or restarts one whose Docker this Mac can't reach, as when Lima's network process has died
    docker_up() { # tries. A busy Mac gets 10 seconds for each; when the network is dead they fail at once.
      for _ in $(seq "$1"); do
        ! curl -sf -o /dev/null -m 10 --unix-socket "${DOCKER_HOST#unix://}" http://docker/_ping || return 0
        sleep 1
      done
      return 1
    }
    # Two repairs at once break each other, so the oldest run repairs and the others wait for it.
    until docker_up 1 || [ "$(pgrep -aof '^([^ ]*/)?bash [^ ]*vault\.sh vm$')" = $$ ]; do :; done
    if grep -q '^ouro-vault  *Running' <<< "$(colima list)" && ! docker_up 60; then
      say "the VM runs, but its Docker can't be reached, so it's being restarted"
      # Presses the VM's power button, which needs no network. `colima stop` can wait forever on ssh first.
      LIMA_HOME="$HOME/.colima/_lima" timeout 60 limactl stop colima-ouro-vault || true
    fi
    docker_up 1 || colima start ouro-vault --cpus 2 --memory 2 --disk 10 --vm-type vz --mount-type virtiofs --activate=false
    for _ in $(seq 60); do ! docker exec ouro-vault-db pg_isready -q -U vaultwarden 2>/dev/null || break; sleep 1; done
    ;;
  tick) # makes this Mac serve if it has the newest vault, and stops the side that hasn't. It never starts sanctuary's.
    "$0" vm
    moving() { pgrep -f '^([^ ]*/)?bash [^ ]*vault\.sh to (sanctuary|ouroboros-host)$' >/dev/null; }
    # `to` cleans up after itself. If it was killed, this does.
    ! moving || { say "a move is running, so nothing was changed"; exit 0; }
    look
    ! moving || { say "a move is running, so nothing was changed"; exit 0; }
    case "$newest $far" in
      "sanctuary serves") [ "$near" = idle ] || { "$0" idle; say "sanctuary serves the newest vault, so this Mac stopped serving"; } ;;
      sanctuary*) die "$(say "sanctuary's vault went live last but isn't serving, so nothing was changed. $(choose)")" ;;
      "ouroboros-host unreachable")
        # Only Cloudflare can say whether sanctuary serves. 530 is its answer when no connector runs at all.
        connect() {
          runs ouro-vault-tunnel || docker start ouro-vault-tunnel >/dev/null
          say "WARNING: this Mac serves and sanctuary can't be asked. If sanctuary served while this Mac was off, it has newer writes, and it wins when it returns unless you run $0 serve"
        }
        case "$(sanctuary_connected)" in
          yes) ! runs ouro-vault-tunnel || { docker stop ouro-vault-tunnel >/dev/null; say "Cloudflare lists sanctuary's connector, so this Mac's stopped"; } ;;
          no) connect ;;
          unknown) if runs ouro-vault-tunnel || [ "$(code https://vault.ouro.bot/alive)" = 530 ]; then connect; fi ;;
        esac
        ;;
      ouroboros-host*)
        [ "$far" = idle ] || { at sanctuary idle; say "this Mac has the newest vault, so sanctuary stopped serving"; }
        [ "$near" = serves ] || { "$0" resume; say "this Mac serves again"; }
        ;;
      *) die "$(say "sanctuary can't be reached and may have the newest vault, so nothing was started. If sanctuary is dead, run $0 serve")" ;;
    esac
    if [ "$far" != unreachable ]; then
      list="$(set_aside)"
      # doctor goes red when this file is missing or old: something is set aside, or this can't be checked
      if [ -z "$list" ]; then say "ok" > "$ROOT/backups/nothing-set-aside"
      else rm -f "$ROOT/backups/nothing-set-aside"; say "entries are set aside: $0 status lists them, $0 settle records what was chosen"; fi
    fi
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
    case "$newest $near $far" in
      "ouroboros-host serves "* | "sanctuary "*" serves") at "$newest" dump ;;
      *) die "no dump: the side with the newest vault doesn't serve (ouroboros-host $near, sanctuary $far)" ;;
    esac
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
      *) die "not moved: ouroboros-host $near, sanctuary $far. $0 status says what to do; then run this again" ;;
    esac
    list="$(set_aside)"
    [ -z "$list" ] || die "not moved: $to has entries that $from lacks, and the move would leave them behind. $0 status lists them; settle them first"
    back() {
      # The move worked if the new side serves, or if it can't be asked but vault.ouro.bot answers with the old side stopped.
      local is newest=newest
      is="$(at "$to" state || echo unreachable)"
      if [[ "$is" = serves* || "$is $(at "$from" state)" = "unreachable idle"* ]] && [ "$(code https://vault.ouro.bot/alive)" = 200 ]; then
        echo "lost touch with $to, but it serves vault.ouro.bot" >&2; return
      fi
      at "$to" idle || true
      # Offline, this Mac can't know whether the new side serves, so the old mark stays and the 5-minute job settles it.
      [ "$(code https://vault.ouro.bot/alive)" != 000 ] || newest=
      if at "$from" resume $newest; then echo "the move failed, and $from is running again. Run $0 status to see which side serves" >&2
      else echo "the move failed, and vault.ouro.bot doesn't answer. Once both sides can be reached, run $0 status" >&2; fi
    }
    trap back EXIT
    # From here until the other side answers, nobody can write, so nothing is left behind.
    at "$from" idle || die "couldn't stop $from"
    copy "$from" "$to"
    [[ "$(at "$from" state)" = idle* ]] || die "$from started again during the copy"
    at "$to" serve "$stamp"
    trap - EXIT
    ;;
  settle) # what you chose, for the entries `status` last showed and no others
    [ "$ME" = ouroboros-host ] || { echo "run this on ouroboros-host" >&2; exit 2; }
    [ -n "${2:-}" ] || { echo "say what you chose and why: vault.sh settle \"...\"" >&2; exit 2; }
    shown="$ROOT/backups/shown"
    [ -s "$shown" ] || die "nothing to settle: $0 status hasn't shown any entries since the last time"
    { echo "# $(date -u +%FT%TZ) ${2//$'\n'/ }"; cat "$shown"; } >> "$ROOT/backups/settled.log" || die "not settled: can't write $ROOT/backups/settled.log"
    echo "settled, and recorded in $ROOT/backups/settled.log:"; cat "$shown"; rm "$shown"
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
    list=
    if [ "$far" != unreachable ]; then
      list="$(set_aside)"
      printf '%s' "${list:+$list$'\n'}" > "$ROOT/backups/shown"
      [ -z "$list" ] || { echo "set aside: written on the older side after the two parted, so missing on $newest (entry id, time):"; echo "$list"
        echo "Add the ones worth keeping to the vault that serves, then run $0 settle \"what you chose\""; }
    fi
    case "$newest $near $far" in
      "ouroboros-host serves idle" | "sanctuary idle serves") [ -z "$list" ] || exit 1 ;;
      "sanctuary "*" idle" | "sanctuary "*" partial") die "sanctuary's vault went live last but isn't serving. $(choose)" ;;
      *) die "not as it should be: $0 tick settles it, or says what to run" ;;
    esac
    ;;
  *) sed -n '2,7s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
