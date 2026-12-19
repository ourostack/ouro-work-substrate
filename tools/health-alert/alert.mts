// Tells Slugger when something this repo runs is down, so an outage doesn't sit unseen until an agent trips on it.
// GitHub can't reach this host, so a launchd job on ouroboros-host runs every check every 10 minutes and, on the first
// failure of a streak, sends Slugger a message starting "Blocked:" with send_message over `ouro-v2 mcp-serve` (he runs on
// the v2 daemon). Each check reports once per streak (its key is the dedupe key) and tells Slugger when it passes again. Checks:
//   mx1-probe-failing   the newest mx-probe workflow run failed: ouro.bot inbound mail is probably down
//   vault-down          https://vault.ouro.bot/alive does not answer 200 (infra/vault-host)
//   vault-backup-stale  the newest nightly vault dump is missing, empty or older than 26 hours
//
//   node tools/health-alert/alert.mts install   copy this file to ~/Library/Application Support and load the job
//   node tools/health-alert/alert.mts check     what the job runs: check once and report if needed
//   node tools/health-alert/alert.mts uninstall unload the job and remove the copy
import { spawn, execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const REPO = "ourostack/ouro-work-substrate"
const LABEL = "bot.ouro.health-alert"
const HOME_DIR = join(homedir(), "Library", "Application Support", "ouro-health-alert")
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`)
const VAULT_BACKUPS = join(homedir(), "ouro-vault-stack", "backups")

export interface Result { ok: boolean; detail: string }
export interface Check { key: string; run(): Promise<Result | undefined>; blocker(detail: string): string }

/** What to do about a check's newest result: report it, clear an old report, or nothing. `reported` is the detail last reported. */
export function decide(result: Result | undefined, reported: string | null): { action: "report" | "clear" | "none"; reported: string | null } {
  if (!result) return { action: "none", reported }
  if (result.ok) return { action: reported ? "clear" : "none", reported: null }
  if (reported) return { action: "none", reported }
  return { action: "report", reported: result.detail }
}

const vaultFirstChecks = "First check: `colima list` (is `ouro-vault` Running?), `launchctl print gui/$(id -u)/bot.ouro.vault-vm`, then `docker --context colima-ouro-vault ps`. Runbook: infra/vault-host/README.md in ourostack/ouro-work-substrate."

export const CHECKS: Check[] = [
  {
    key: "mx1-probe-failing",
    async run() {
      const out = execFileSync("gh", ["run", "list", "--repo", REPO, "--workflow", "mx-probe.yml", "--branch", "main", "--status", "completed", "--limit", "1", "--json", "conclusion,createdAt,url"], { encoding: "utf8" })
      const run = (JSON.parse(out) as { conclusion: string; createdAt: string; url: string }[])[0]
      return run && { ok: run.conclusion === "success", detail: `the mx-probe run at ${run.createdAt} (${run.url})` }
    },
    blocker: (detail) => [
      `${detail} failed: ouro.bot's MX records are no longer Cloudflare's, or a probe message to ouro.bot never landed. Inbound mail is probably down; the run's failed job says which.`,
      "Urgency: now. dedupe key: mx1-probe-failing.",
      "First check: is Email Routing still on for ouro.bot, with its catch-all rule sending to the ouro-mail Worker? (Cloudflare dashboard, ouro.bot, Email, Email Routing)",
      "Then `dig MX ouro.bot +short`, https://mail.ouro.bot/health and `npx wrangler@4.170.0 tail ouro-mail`. Runbook: docs/mail-recovery-runbook.md in ourostack/ouro-work-substrate.",
    ].join("\n"),
  },
  {
    key: "vault-down",
    async run() {
      let status = "no answer"
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await sleep(20_000)
        try { status = String((await fetch("https://vault.ouro.bot/alive", { signal: AbortSignal.timeout(15_000) })).status) } catch { status = "no answer" }
        if (status === "200") return { ok: true, detail: "vault.ouro.bot answers 200" }
      }
      return { ok: false, detail: `https://vault.ouro.bot/alive answered ${status} three times, 20 s apart` }
    },
    blocker: (detail) => [
      `${detail}. Agents can't read their vaults, so their credentials and runtime config are out of reach. 530 with error 1033 means the Cloudflare Tunnel has no connector: the vault's VM or its containers on ouroboros-host are down.`,
      "Urgency: now. dedupe key: vault-down.",
      vaultFirstChecks,
    ].join("\n"),
  },
  {
    key: "vault-backup-stale",
    async run() {
      const dumps = readdirSync(VAULT_BACKUPS).filter((name) => /^vault-pg-.*\.dump$/.test(name)).map((name) => ({ name, ...statSync(join(VAULT_BACKUPS, name)) }))
      const newest = dumps.sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
      if (!newest) return { ok: false, detail: `no vault dumps in ${VAULT_BACKUPS}` }
      const hours = (Date.now() - newest.mtimeMs) / 3_600_000
      return { ok: newest.size > 0 && hours < 26, detail: `the newest vault dump, ${newest.name}, is ${newest.size} bytes and ${hours.toFixed(1)} hours old` }
    },
    blocker: (detail) => [
      `${detail}; the nightly 03:15 job should leave a non-empty dump under 26 hours old. Old dumps are pruned after 14 days, so a long gap loses the last good restore point.`,
      "Urgency: today. dedupe key: vault-backup-stale.",
      `First check: the log of bot.ouro.vault-backup at ${join(VAULT_BACKUPS, "bot.ouro.vault-backup.log")}. ${vaultFirstChecks}`,
    ].join("\n"),
  },
]

/** The message a failing check sends: what broke, its urgency and dedupe key, what to check first. */
export function alertMessage(check: Check, detail: string): string {
  return `Blocked: ${check.blocker(detail)}\nAsk: find the cause and fix it, or say what is needed and from whom. This alert sends once per failing streak and resets when the check passes.`
}

/** One MCP tool call over `ouro-v2 mcp-serve`'s stdio: initialize, then tools/call, then exit. */
function callSlugger(tool: string, args: Record<string, string>): Promise<void> {
  const friend = process.env.OURO_FRIEND_ID
  const child = spawn("ouro-v2", ["mcp-serve", "--agent", "slugger", ...(friend ? ["--friend", friend] : [])], { stdio: ["pipe", "pipe", "inherit"] })
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${tool} got no answer in 10 minutes`)) }, 600_000)
    let buffer = ""
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString()
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1)
        let message: { id?: number; error?: { message: string }; result?: { isError?: boolean; content?: { text?: string }[] } }
        try { message = JSON.parse(line) } catch { continue }
        if (message.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" })
          send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } })
        } else if (message.id === 2) {
          clearTimeout(timer); child.kill()
          if (message.error) reject(new Error(`${tool} failed: ${message.error.message}`))
          else if (message.result?.isError) reject(new Error(`${tool} failed: ${message.result.content?.[0]?.text ?? "tool error"}`))
          else resolve()
        }
      }
    })
    child.on("error", reject)
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`ouro-v2 mcp-serve exited (${code}) before ${tool} answered`)) })
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "health-alert", version: "1" } } })
  })
}

async function check(): Promise<void> {
  const stateFile = join(HOME_DIR, "state.json")
  let state: Record<string, string | null> = {}
  try { state = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, string | null> } catch { /* first run */ }
  mkdirSync(HOME_DIR, { recursive: true })
  for (const item of CHECKS) {
    const { key, run } = item
    // A check that can't run (gh signed out, backups folder gone) is itself a failure, so it alerts too.
    const result = await run().catch((error: Error) => ({ ok: false, detail: `the ${key} check could not run: ${error.message}` }))
    const next = decide(result, state[key] ?? null)
    try {
      if (next.action === "report") await callSlugger("send_message", { message: alertMessage(item, result!.detail) })
      if (next.action === "clear") await callSlugger("send_message", { message: `Cleared (${key}): ${result!.detail}.` })
    } catch (error) {
      // Keep the old state so the next run tries again, and go on to the other checks.
      console.error(`${new Date().toISOString()} ${key}: telling Slugger failed: ${(error as Error).message}`)
      continue
    }
    state[key] = next.reported
    writeFileSync(stateFile, JSON.stringify(state))
    console.log(`${new Date().toISOString()} ${key} ${result ? (result.ok ? "ok" : "failing") : "no result"}: ${next.action}`)
  }
}

function unload(label: string): void {
  try { execFileSync("launchctl", ["bootout", `gui/${process.getuid!()}/${label}`], { stdio: "ignore" }) } catch { /* not loaded */ }
}

function install(): void {
  // Replace the job this one grew out of.
  unload("bot.ouro.mx-probe-alert")
  rmSync(join(homedir(), "Library", "LaunchAgents", "bot.ouro.mx-probe-alert.plist"), { force: true })
  rmSync(join(homedir(), "Library", "Application Support", "ouro-mx-probe-alert"), { recursive: true, force: true })
  mkdirSync(HOME_DIR, { recursive: true })
  const script = join(HOME_DIR, "alert.mts")
  copyFileSync(fileURLToPath(import.meta.url), script)
  const path = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin"), join(homedir(), ".ouro-cli", "bin"), "/usr/bin", "/bin"].join(":")
  const friend = process.env.OURO_FRIEND_ID ? `<key>OURO_FRIEND_ID</key><string>${process.env.OURO_FRIEND_ID}</string>` : ""
  writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>${script}</string><string>check</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${path}</string>${friend}</dict>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${join(HOME_DIR, "alert.log")}</string>
  <key>StandardErrorPath</key><string>${join(HOME_DIR, "alert.log")}</string>
</dict></plist>
`)
  unload(LABEL)
  execFileSync("launchctl", ["bootstrap", `gui/${process.getuid!()}`, PLIST])
  console.log(`Installed ${LABEL}: runs ${CHECKS.map((c) => c.key).join(", ")} every 10 minutes; log at ${join(HOME_DIR, "alert.log")}`)
}

function uninstall(): void {
  unload(LABEL)
  rmSync(PLIST, { force: true })
  rmSync(HOME_DIR, { recursive: true, force: true })
  console.log(`Removed ${LABEL}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2]
  if (command === "check") await check()
  else if (command === "install") install()
  else if (command === "uninstall") uninstall()
  else { console.error("usage: alert.mts install | check | uninstall"); process.exit(2) }
}
