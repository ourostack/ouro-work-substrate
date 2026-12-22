// Runs infra/vault-host/vault.sh for both sides against two real Postgres servers, with stand-ins for docker, ssh,
// Cloudflare and the rest. Each side is a folder: `run/<container>` exists while that container runs.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { afterEach, test } from "node:test"

const script = path.resolve(import.meta.dirname, "../../infra/vault-host/vault.sh")
const pgBin = ["/opt/homebrew/opt/postgresql@17/bin", ...["18", "17", "16", "15", "14"].map((v) => `/usr/lib/postgresql/${v}/bin`)]
  .find((dir) => fs.existsSync(path.join(dir, "initdb")))
if (!pgBin && process.env.CI) throw new Error("these tests need Postgres, and this runner has none")

const stubs: Record<string, string> = {
  uname: '[ "$SIDE" = near ] && echo Darwin || echo Linux',
  colima: "exit 0",
  sleep: "exit 0",
  rsync: `[ ! -e $W/kill ] || kill -9 $PPID; [ ! -e $W/far/unreachable ]`,
  pgrep: "[ -e $W/moving ]",
  curl: `[ ! -e $W/$SIDE/offline ] || case "$*" in *127.0.0.1*) ;; *) printf 000; exit 0 ;; esac
    up() { [ -e $W/$1/run/ouro-vault-tunnel ]; }
    case "$*" in
      *127.0.0.1*) [ -e $W/$SIDE/run/ouro-vaultwarden ] && printf 200 || printf 000 ;;
      *) if ! up near && ! up far; then printf 530
         elif { up near && [ -e $W/near/run/ouro-vaultwarden ]; } || { up far && [ -e $W/far/run/ouro-vaultwarden ]; }; then printf 200
         else printf 502; fi ;;
    esac`,
  cloudflared: `[ ! -e $W/no-cloudflare ] || exit 1
    [ ! -e $W/near/run/ouro-vault-tunnel ] || echo '{"conns":[{"id":"1","arch":"linux_arm64","version":"1"}]}'
    [ ! -e $W/far/run/ouro-vault-tunnel ] && [ ! -e $W/lingers ] || echo '{"conns":[{"id":"2","arch":"linux_amd64"}]}'`,
  ssh: `[ ! -e $W/far/unreachable ] || exit 255
    while [ "$1" != sanctuary ]; do shift; done; shift 2
    [ ! -e $W/ssh-loses-$1 ] || exit 255
    [ ! -e $W/offline-after-$1 ] || { SIDE=far ${script} "$@"; touch $W/far/unreachable $W/near/offline; exit 255; }
    [ ! -e $W/ssh-drops-after-$1 ] || { SIDE=far ${script} "$@"; touch $W/far/unreachable; exit 255; }
    export SIDE=far; exec ${script} "$@"`,
  docker: `D=$W/$SIDE verb=$1; shift
    case "$verb" in
      version) [ $SIDE = near ] && echo arm64 || echo amd64 ;;
      inspect) shift 2; for c in "$@"; do [ -e $D/run/$c ] && echo true || echo false; done ;;
      start) [ ! -e $D/dies-at-$1 ] || { kill -9 $(ps -o ppid= -p $PPID) $PPID; exit 1; }
        [ "$1" != ouro-vault-tunnel ] || [ ! -e $D/online-at-start ] || rm -f $D/offline $D/online-at-start $W/far/unreachable
        [ -e $D/no-start-$1 ] || touch $D/run/$1 ;;
      stop) for c in "$@"; do rm -f $D/run/$c; done ;;
      exec) [ "$1" = -i ] && shift; shift
        [ "$1" = pg_dump ] && [ -e $W/cut-dump ] && { ${pgBin}/"$@" -h $D/pg | head -c 600; exit 0; }
        tool=$1; shift; exec ${pgBin}/$tool -h $D/pg "$@" ;;
    esac`,
}

const worlds: string[] = []
// After each test, not at the end: a Mac has shared memory for only about 30 Postgres servers.
afterEach(() => {
  for (const w of worlds.splice(0)) {
    for (const side of ["near", "far"]) spawnSync(`${pgBin}/pg_ctl`, ["-D", `${w}/${side}/pg`, "-m", "immediate", "stop"])
    fs.rmSync(w, { recursive: true, force: true })
  }
})

function world() {
  const w = fs.mkdtempSync("/tmp/vt-") // short, since a Postgres socket path holds about 100 characters
  worlds.push(w)
  for (const dir of ["bin", "near/run", "far/run", "home/ouro-vault-stack/backups"]) fs.mkdirSync(`${w}/${dir}`, { recursive: true })
  for (const [name, body] of Object.entries(stubs)) fs.writeFileSync(`${w}/bin/${name}`, `#!/bin/bash\n${body}\n`, { mode: 0o755 })
  const env = { ...process.env, W: w, HOME: `${w}/home`, PATH: `${w}/bin:${process.env.PATH}` }
  const sql = (side: string, text: string, db = "vaultwarden") =>
    execFileSync(`${pgBin}/psql`, ["-qAtX", "-v", "ON_ERROR_STOP=1", "-h", `${w}/${side}/pg`, "-U", "vaultwarden", "-d", db, "-c", text], { encoding: "utf8" }).trim()
  for (const side of ["near", "far"]) {
    const pg = `${w}/${side}/pg`
    execFileSync(`${pgBin}/initdb`, ["-D", pg, "-U", "vaultwarden", "-A", "trust", "--no-sync"], { stdio: "ignore" })
    execFileSync(`${pgBin}/pg_ctl`, ["-D", pg, "-w", "-l", `${pg}.log`, "-o", `-k ${pg} -c listen_addresses= -c fsync=off`, "start"], { stdio: "ignore" })
    sql(side, "CREATE DATABASE vaultwarden", "postgres")
  }
  sql("near", "CREATE TABLE users (uuid text); INSERT INTO users VALUES ('ari')")
  sql("near", "CREATE TABLE ciphers (uuid text PRIMARY KEY, updated_at timestamp NOT NULL)")
  for (const c of ["ouro-vault-tunnel", "ouro-vaultwarden"]) fs.writeFileSync(`${w}/near/run/${c}`, "")
  const run = (side: string, ...args: string[]) => spawnSync(script, args, { env: { ...env, SIDE: side }, encoding: "utf8" })
  return {
    env,
    run,
    ok: (side: string, ...args: string[]) => {
      const r = run(side, ...args)
      assert.equal(r.status, 0, `${side} ${args.join(" ")}: ${r.stdout}${r.stderr}`)
      return r.stdout
    },
    set: (file: string) => fs.writeFileSync(`${w}/${file}`, ""),
    clear: (file: string) => fs.rmSync(`${w}/${file}`, { force: true }),
    write: (side: string, id: string) => sql(side, `INSERT INTO ciphers VALUES ('${id}', now() AT TIME ZONE 'utc' + interval '1 second')`),
    entries: (side: string) => sql(side, "SELECT string_agg(uuid, ' ' ORDER BY uuid) FROM ciphers"),
    databases: (side: string, like: string) => sql(side, `SELECT datname FROM pg_database WHERE datname LIKE '${like}' ORDER BY 1`, "postgres").split("\n").filter(Boolean),
    sql,
    serving: () => ["near", "far"].filter((s) => ["ouro-vault-tunnel", "ouro-vaultwarden"].every((c) => fs.existsSync(`${w}/${s}/run/${c}`))).join("+") || "nobody",
  }
}
const vault = (name: string, body: () => void) => test(name, { skip: pgBin ? false : "no Postgres here" }, body)

vault("a copy lands beside what sanctuary has, and nothing there serves it", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "copy")
  assert.equal(w.databases("far", "copy_%").length, 1)
  assert.equal(w.serving(), "near")
})

vault("moving there and back carries every entry, and running it twice changes nothing", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "to", "sanctuary")
  assert.deepEqual([w.serving(), w.entries("far")], ["far", "a"])
  assert.match(w.ok("near", "to", "sanctuary"), /already serves/)
  w.ok("near", "tick")
  assert.equal(w.serving(), "far", "the 5-minute job leaves a moved vault alone")
  w.write("far", "b")
  nextSecond(w)
  w.ok("near", "to", "ouroboros-host")
  assert.deepEqual([w.serving(), w.entries("near")], ["near", "a b"])
  assert.equal(w.databases("near", "was_%").length, 1, "what this side had is kept")
})

const load = (w: ReturnType<typeof world>, stamp: string) =>
  spawnSync("bash", ["-c", `${script} dump | SIDE=far ${script} load ${stamp}`], { env: { ...w.env, SIDE: "near" }, encoding: "utf8" })
const nextSecond = (w: ReturnType<typeof world>) => w.sql("near", "SELECT pg_sleep(1.1)") // copies are named by the second

vault("when ouroboros-host dies, sanctuary serves the last copy, and a late one is refused", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "copy")
  w.ok("near", "idle")
  w.ok("far", "serve")
  w.write("far", "b")
  assert.match(load(w, "20990101000000").stderr, /its own vault is the newest/)
  assert.match(w.ok("far", "serve"), /already serves/)
  assert.deepEqual([w.entries("far"), w.databases("far", "loading_%")], ["a b", []])
})

vault("a Mac that comes back stops serving, and what was written there meanwhile is listed", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "copy")
  w.clear("near/run/ouro-vault-tunnel") // cut off, so Cloudflare can't reach it
  w.ok("far", "serve")
  w.set("near/run/ouro-vault-tunnel")
  w.sql("near", "INSERT INTO ciphers VALUES ('late', now() AT TIME ZONE 'utc' + interval '1 hour')")
  assert.equal(w.serving(), "near+far")
  w.ok("near", "tick")
  assert.equal(w.serving(), "far")
  const status = w.run("near", "status")
  assert.equal(status.status, 1)
  assert.match(status.stdout, /missing on sanctuary[^]*late\|/)
  assert.doesNotMatch(status.stdout, /^a\|/m, "sanctuary has this one")
  const ok = `${w.env.HOME}/ouro-vault-stack/backups/nothing-set-aside`
  assert.equal(fs.existsSync(ok), false, "doctor goes red")
  assert.match(w.run("near", "to", "ouroboros-host").stderr, /settle them first/)
  assert.equal(w.run("near", "settle").status, 2, "it wants to know what was chosen")
  w.ok("near", "settle", "kept sanctuary's; late was a test")
  assert.match(fs.readFileSync(`${w.env.HOME}/ouro-vault-stack/backups/settled.log`, "utf8"), /late was a test\nlate\|/)
  w.ok("near", "status")
  w.ok("near", "tick")
  assert.equal(fs.existsSync(ok), true)
  w.sql("near", "INSERT INTO ciphers VALUES ('later', now() AT TIME ZONE 'utc' + interval '1 hour')")
  w.ok("near", "tick")
  assert.equal(fs.existsSync(ok), false, "red again at once for an entry nobody has settled")
  assert.match(w.run("near", "settle", "unseen").stderr, /nothing to settle/, "status hasn't shown it")
  assert.match(w.run("near", "status").stdout, /^later\|/m)
  w.ok("near", "settle", "a test too")
  nextSecond(w)
  w.ok("near", "to", "ouroboros-host")
})

vault("a second outage doesn't put a set-aside entry out of sight", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "copy")
  w.clear("near/run/ouro-vault-tunnel")
  w.ok("far", "serve")
  w.sql("near", "INSERT INTO ciphers VALUES ('late', now() AT TIME ZONE 'utc' + interval '1 hour')")
  w.ok("near", "tick")
  nextSecond(w)
  w.ok("near", "copy")
  w.set("far/unreachable")
  w.clear("far/run/ouro-vault-tunnel")
  w.ok("near", "serve") // takes sanctuary's copy, so the entry goes with the old database
  assert.equal(w.entries("near"), "a")
  w.clear("far/unreachable")
  w.ok("near", "tick")
  assert.equal(fs.existsSync(`${w.env.HOME}/ouro-vault-stack/backups/nothing-set-aside`), false)
  assert.match(w.run("near", "status").stdout, /^late\|/m)
  w.ok("near", "settle", "a test")
  w.ok("near", "status")
})

vault("a check that can't read a side never says nothing is set aside", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "to", "sanctuary")
  w.sql("near", "ALTER TABLE ciphers RENAME COLUMN updated_at TO unreadable")
  assert.notEqual(w.run("near", "tick").status, 0)
  assert.equal(fs.existsSync(`${w.env.HOME}/ouro-vault-stack/backups/nothing-set-aside`), false)
})

vault("sanctuary coming back from the dead doesn't win over the Mac that took over", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "to", "sanctuary")
  w.set("far/unreachable")
  w.clear("far/run/ouro-vault-tunnel")
  assert.match(w.run("near", "tick").stderr, /may have the newest vault/)
  assert.equal(w.serving(), "nobody", "only a person or agent moves the vault to an older copy")
  w.ok("near", "serve")
  w.write("near", "new")
  w.clear("far/unreachable")
  w.set("far/run/ouro-vault-tunnel")
  w.ok("near", "tick")
  assert.deepEqual([w.serving(), w.entries("near")], ["near", "a new"])
})

vault("after a reboot the connector starts only if sanctuary doesn't serve", () => {
  const w = world()
  w.clear("near/run/ouro-vault-tunnel")
  w.set("lingers")
  w.ok("near", "tick")
  assert.equal(w.serving(), "near", "sanctuary says it is idle, whatever Cloudflare still lists")
  w.set("far/unreachable")
  w.ok("near", "tick")
  assert.equal(w.serving(), "nobody", "sanctuary can't be asked and Cloudflare lists it")
  w.clear("lingers")
  w.ok("near", "tick")
  assert.equal(w.serving(), "near")
  w.clear("near/run/ouro-vault-tunnel")
  w.set("no-cloudflare")
  w.ok("near", "tick")
  assert.equal(w.serving(), "near", "530 says no connector runs")
})

vault("a move killed or cut off part-way is put right by the 5-minute job", () => {
  const w = world()
  w.write("near", "a")
  w.set("kill")
  assert.equal(w.run("near", "to", "sanctuary").signal, "SIGKILL")
  w.clear("kill")
  assert.equal(w.serving(), "nobody")
  w.set("moving")
  w.ok("near", "tick")
  assert.equal(w.serving(), "nobody", "a move still running is left alone")
  w.clear("moving")
  w.ok("near", "tick")
  assert.equal(w.serving(), "near")

  w.ok("near", "to", "sanctuary")
  w.write("far", "b")
  for (const verb of ["dump", "resume"]) w.set(`ssh-loses-${verb}`)
  assert.notEqual(w.run("near", "to", "ouroboros-host").status, 0)
  for (const verb of ["dump", "resume"]) w.clear(`ssh-loses-${verb}`)
  assert.equal(w.serving(), "nobody")
  assert.match(w.run("near", "tick").stderr, /isn't serving, so nothing was changed/)
  assert.equal(w.serving(), "nobody", "only a person or agent starts sanctuary's vault")
  w.ok("far", "resume", "newest")
  assert.deepEqual([w.serving(), w.entries("far")], ["far", "a b"])

  w.set("near/run/ouro-vault-tunnel")
  w.ok("near", "tick")
  assert.equal(fs.existsSync(`${w.env.W}/near/run/ouro-vault-tunnel`), false, "a connector left over here is stopped")
})

vault("a copy that lands during a move is never served over newer writes", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "to", "sanctuary")
  const live = w.ok("far", "state").split(" ")[1]
  w.sql("far", `CREATE DATABASE copy_${live.slice(0, 14)} TEMPLATE vaultwarden`, "postgres") // landed as it went live
  w.write("far", "b")
  w.set("ssh-loses-dump")
  assert.notEqual(w.run("near", "to", "ouroboros-host").status, 0)
  assert.deepEqual([w.serving(), w.entries("far")], ["far", "a b"])
  w.ok("far", "idle")
  w.ok("far", "serve")
  assert.equal(w.entries("far"), "a b")
})

vault("an empty vault is never dumped or served, and the nightly dump comes from the newest side", () => {
  const w = world()
  assert.notEqual(w.run("far", "serve").status, 0)
  assert.notEqual(w.run("far", "dump").status, 0)
  w.write("near", "a")
  assert.match(w.ok("near", "dump-newest"), /ciphers/)
  w.ok("near", "to", "sanctuary")
  w.set("far/unreachable")
  assert.notEqual(w.run("near", "dump-newest").status, 0)
})

vault("losing touch with sanctuary after it serves doesn't undo the move", () => {
  const w = world()
  w.write("near", "a")
  w.set("ssh-drops-after-serve")
  assert.match(w.run("near", "to", "sanctuary").stderr, /lost touch with sanctuary, but it serves/)
  assert.deepEqual([w.serving(), w.entries("far")], ["far", "a"])
})

vault("a write only on the side that died is listed when it comes back", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "to", "sanctuary")
  w.sql("far", "INSERT INTO ciphers VALUES ('only-far', now() AT TIME ZONE 'utc' + interval '1 hour')")
  w.set("far/unreachable")
  w.clear("far/run/ouro-vault-tunnel")
  w.ok("near", "serve") // sanctuary died before any copy came back
  w.clear("far/unreachable")
  w.set("far/run/ouro-vault-tunnel")
  w.ok("near", "tick")
  assert.match(w.run("near", "status").stdout, /missing on ouroboros-host[^]*only-far\|/)
})

vault("a rebuilt Mac doesn't bring back sanctuary's old vault, and serve there takes the newest copy", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "to", "sanctuary")
  nextSecond(w)
  w.ok("near", "to", "ouroboros-host")
  w.write("near", "new")
  nextSecond(w)
  w.ok("near", "copy")
  w.ok("near", "idle")
  w.sql("near", "DROP DATABASE vaultwarden", "postgres")
  w.sql("near", "CREATE DATABASE vaultwarden", "postgres")
  assert.notEqual(w.run("near", "tick").status, 0)
  assert.equal(w.serving(), "nobody")
  w.ok("far", "serve")
  assert.deepEqual([w.serving(), w.entries("far")], ["far", "a new"])
})

vault("a serve that fails on sanctuary doesn't keep the returning Mac down", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "copy")
  w.ok("near", "idle")
  w.set("far/no-start-ouro-vaultwarden")
  assert.notEqual(w.run("far", "serve").status, 0)
  w.ok("near", "tick")
  assert.equal(w.serving(), "near")
})

vault("serve on a Mac that already serves makes its vault count as the newest", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "copy")
  w.ok("near", "idle")
  w.ok("far", "serve")
  w.set("far/unreachable") // sanctuary took over, then died
  w.clear("far/run/ouro-vault-tunnel")
  w.ok("near", "resume")
  assert.match(w.ok("near", "serve"), /already serves/)
  w.write("near", "b")
  w.clear("far/unreachable")
  w.set("far/run/ouro-vault-tunnel")
  w.ok("near", "tick")
  assert.deepEqual([w.serving(), w.entries("near")], ["near", "a b"])
})

vault("a Mac that loses its network during a move doesn't win when it's back", () => {
  const w = world()
  w.write("near", "a")
  w.set("offline-after-serve")
  assert.match(w.run("near", "to", "sanctuary").stderr, /Once both sides can be reached/)
  w.write("far", "b")
  w.clear("near/offline")
  w.clear("far/unreachable")
  w.ok("near", "tick")
  assert.deepEqual([w.serving(), w.entries("far")], ["far", "a b"])
})

vault("a Mac whose network returns while it undoes a move doesn't win either", () => {
  const w = world()
  w.write("near", "a")
  w.set("offline-after-serve")
  w.set("near/online-at-start")
  assert.match(w.run("near", "to", "sanctuary").stderr, /to see which side serves/)
  w.write("far", "b")
  w.ok("near", "tick")
  assert.deepEqual([w.serving(), w.entries("far")], ["far", "a b"])
})

vault("a side that dies while it starts never serves without a mark", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "to", "sanctuary")
  w.write("far", "b")
  nextSecond(w)
  w.set("near/dies-at-ouro-vault-tunnel")
  assert.notEqual(w.run("near", "to", "ouroboros-host").status, 0)
  assert.deepEqual([w.serving(), w.entries("far")], ["far", "a b"], "the move is undone")
  w.clear("near/dies-at-ouro-vault-tunnel")
  w.ok("near", "tick")
  assert.equal(w.serving(), "far")

  const v = world()
  v.write("near", "a")
  v.ok("near", "copy")
  v.ok("near", "idle")
  v.set("far/dies-at-ouro-vault-tunnel")
  assert.notEqual(v.run("far", "serve").status, 0)
  v.clear("far/dies-at-ouro-vault-tunnel")
  assert.match(v.run("near", "tick").stderr, /last changed 20.* on ouroboros-host \(idle\) and 20.* on sanctuary/)
  v.ok("far", "serve")
  v.ok("near", "tick")
  assert.equal(v.serving(), "far")
})

vault("a serve that fails leaves nothing running, and serve is refused while the other side answers", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "copy")
  assert.match(w.run("far", "serve").stderr, /ouroboros-host still serves/)
  w.ok("near", "idle")
  w.set("far/no-start-ouro-vault-tunnel")
  assert.match(w.run("far", "serve").stderr, /nothing was left running/)
  assert.equal(w.ok("far", "state").trim(), "idle", "and no mark")
  w.ok("near", "tick")
  assert.equal(w.serving(), "near")
})

vault("a move that fails leaves the vault where it was", () => {
  for (const broken of ["cut-dump", "far/no-start-ouro-vaultwarden", "far/no-start-ouro-vault-tunnel", "far/unreachable"]) {
    const w = world()
    w.write("near", "a")
    w.set(broken)
    assert.notEqual(w.run("near", "to", "sanctuary").status, 0, broken)
    assert.deepEqual([w.serving(), w.entries("near")], ["near", "a"], broken)
    if (broken === "cut-dump") assert.deepEqual([w.databases("far", "copy_%"), w.databases("far", "loading_%")], [[], []])
  }
})

vault("only the newest 8 copies stay", () => {
  const w = world()
  for (let n = 1; n <= 10; n++) assert.equal(load(w, `${20260101000000 + n}`).status, 0)
  assert.deepEqual([w.databases("far", "copy_%").length, w.databases("far", "copy_%")[0]], [8, "copy_20260101000003"])
})
