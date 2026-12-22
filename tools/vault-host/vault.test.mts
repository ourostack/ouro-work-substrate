// Runs infra/vault-host/vault.sh for both sides against two real Postgres servers, with stand-ins for docker, ssh,
// Cloudflare and the rest. Each side is a folder: `run/<container>` exists while that container runs.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { after, test } from "node:test"

const script = path.resolve(import.meta.dirname, "../../infra/vault-host/vault.sh")
const pgBin = ["/opt/homebrew/opt/postgresql@17/bin", ...["18", "17", "16", "15", "14"].map((v) => `/usr/lib/postgresql/${v}/bin`)]
  .find((dir) => fs.existsSync(path.join(dir, "initdb")))
if (!pgBin && process.env.CI) throw new Error("these tests need Postgres, and this runner has none")

const stubs: Record<string, string> = {
  uname: '[ "$SIDE" = near ] && echo Darwin || echo Linux',
  colima: "exit 0",
  sleep: "exit 0",
  rsync: '[ ! -e $W/far/unreachable ]',
  curl: `up() { [ -e $W/$1/run/ouro-vault-tunnel ]; }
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
    export SIDE=far; exec ${script} "$@"`,
  docker: `D=$W/$SIDE verb=$1; shift
    case "$verb" in
      version) [ $SIDE = near ] && echo arm64 || echo amd64 ;;
      inspect) [ -e $D/run/$3 ] && echo true || echo false ;;
      start) [ -e $D/no-start-$1 ] || touch $D/run/$1 ;;
      stop) for c in "$@"; do rm -f $D/run/$c; done ;;
      exec) [ "$1" = -i ] && shift; shift
        [ "$1" = pg_dump ] && [ -e $W/cut-dump ] && { ${pgBin}/"$@" -h $D/pg | head -c 600; exit 0; }
        tool=$1; shift; exec ${pgBin}/$tool -h $D/pg "$@" ;;
    esac`,
}

const worlds: string[] = []
after(() => {
  for (const w of worlds) {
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
  w.sql("near", "SELECT pg_sleep(1)") // the next copy's name is a later second
  w.ok("near", "to", "ouroboros-host")
  assert.deepEqual([w.serving(), w.entries("near")], ["near", "a b"])
  assert.equal(w.databases("near", "was_%").length, 1, "what this side had is kept")
})

vault("when ouroboros-host dies, sanctuary serves the last copy, and a late copy can't replace it", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "copy")
  w.clear("near/run/ouro-vault-tunnel")
  w.ok("far", "serve")
  w.write("far", "b")
  const dump = spawnSync("bash", ["-c", `${script} dump | SIDE=far ${script} load 20990101000000`], { env: { ...w.env, SIDE: "near" } })
  assert.equal(dump.status, 0)
  assert.match(w.ok("far", "serve"), /already serves/)
  assert.equal(w.entries("far"), "a b")
})

vault("a Mac that comes back stops serving, and what was written there meanwhile is listed", () => {
  const w = world()
  w.write("near", "a")
  w.ok("near", "copy")
  w.clear("near/run/ouro-vault-tunnel")
  w.ok("far", "serve")
  w.set("near/run/ouro-vault-tunnel")
  w.sql("near", "INSERT INTO ciphers VALUES ('late', now() AT TIME ZONE 'utc' + interval '1 hour')")
  w.ok("near", "tick")
  assert.equal(w.serving(), "far")
  const status = w.run("near", "status")
  assert.equal(status.status, 1)
  assert.match(status.stdout, /missing on sanctuary[^]*late\|/)
})

vault("after a reboot the connector starts only if sanctuary's doesn't run", () => {
  const w = world()
  w.clear("near/run/ouro-vault-tunnel")
  w.ok("near", "tick")
  assert.equal(w.serving(), "near")
  w.set("lingers")
  w.ok("near", "tick")
  assert.equal(w.serving(), "near", "Cloudflare still lists sanctuary, which says it is idle")
  w.clear("lingers")
  w.clear("near/run/ouro-vault-tunnel")
  w.set("no-cloudflare")
  w.ok("near", "tick")
  assert.equal(w.serving(), "near", "530 says no connector runs")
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
  for (let n = 1; n <= 10; n++) {
    const load = spawnSync("bash", ["-c", `${script} dump | SIDE=far ${script} load ${20260101000000 + n}`], { env: { ...w.env, SIDE: "near" }, encoding: "utf8" })
    assert.equal(load.status, 0, load.stderr)
  }
  assert.deepEqual([w.databases("far", "copy_%").length, w.databases("far", "copy_%")[0]], [8, "copy_20260101000003"])
})
