// Tells Slugger when the mx-probe workflow fails, so dead ouro.bot inbound mail doesn't sit unseen in the Actions tab.
// GitHub can't reach this host, so a launchd job here checks the newest mx-probe run every 10 minutes and, on the
// first failure of a streak, calls Slugger's report_blocker over `ouro mcp-serve`. It reports once per streak
// (dedupe key mx1-probe-failing) and resets when a run passes.
//
//   node tools/mx-probe-alert/alert.mts install   copy this file to ~/Library/Application Support and load the job
//   node tools/mx-probe-alert/alert.mts check     what the job runs: check once and report if needed
//   node tools/mx-probe-alert/alert.mts uninstall unload the job and remove the copy
import { spawn, execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const DEDUPE_KEY = "mx1-probe-failing"
const REPO = "ourostack/ouro-work-substrate"
const LABEL = "bot.ouro.mx-probe-alert"
const HOME_DIR = join(homedir(), "Library", "Application Support", "ouro-mx-probe-alert")
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`)

export interface ProbeRun { conclusion: string; createdAt: string; url: string }
export interface AlertState { reportedRunUrl: string | null }

/** What to do about the newest finished probe run: report it, clear an old report, or nothing. */
export function decide(run: ProbeRun | undefined, state: AlertState): { action: "report" | "clear" | "none"; state: AlertState } {
  if (!run) return { action: "none", state }
  if (run.conclusion === "success") return { action: state.reportedRunUrl ? "clear" : "none", state: { reportedRunUrl: null } }
  if (state.reportedRunUrl) return { action: "none", state }
  return { action: "report", state: { reportedRunUrl: run.url } }
}

export function blockerText(run: ProbeRun): string {
  return [
    `Urgency: now. dedupe key: ${DEDUPE_KEY}.`,
    `The mx-probe run at ${run.createdAt} failed (${run.url}): ouro.bot's MX records are no longer Cloudflare's, or a probe message to ouro.bot never landed. Inbound mail is probably down; the run's failed job says which.`,
    "First check: is Email Routing still on for ouro.bot, with its catch-all rule sending to the ouro-mail Worker? (Cloudflare dashboard, ouro.bot, Email, Email Routing)",
    "Then `dig MX ouro.bot +short`, https://mail.ouro.bot/health and `npx wrangler@4.156.2 tail ouro-mail`. Runbook: docs/mail-recovery-runbook.md in ourostack/ouro-work-substrate.",
    "This alert sends once per failing streak and resets when a probe passes.",
  ].join("\n")
}

function latestRun(): ProbeRun | undefined {
  const out = execFileSync("gh", ["run", "list", "--repo", REPO, "--workflow", "mx-probe.yml", "--branch", "main", "--status", "completed", "--limit", "1", "--json", "conclusion,createdAt,url"], { encoding: "utf8" })
  return (JSON.parse(out) as ProbeRun[])[0]
}

/** One MCP tool call over `ouro mcp-serve`'s stdio: initialize, then tools/call, then exit. */
function callSlugger(tool: string, args: Record<string, string>): Promise<void> {
  const friend = process.env.OURO_FRIEND_ID
  const child = spawn("ouro", ["mcp-serve", "--agent", "slugger", ...(friend ? ["--friend", friend] : [])], { stdio: ["pipe", "pipe", "inherit"] })
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${tool} got no answer in 10 minutes`)) }, 600_000)
    let buffer = ""
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString()
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1)
        const message = JSON.parse(line) as { id?: number; error?: { message: string } }
        if (message.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" })
          send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } })
        } else if (message.id === 2) {
          clearTimeout(timer); child.kill()
          if (message.error) reject(new Error(`${tool} failed: ${message.error.message}`)); else resolve()
        }
      }
    })
    child.on("error", reject)
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mx-probe-alert", version: "1" } } })
  })
}

async function check(): Promise<void> {
  const stateFile = join(HOME_DIR, "state.json")
  let state: AlertState = { reportedRunUrl: null }
  try { state = JSON.parse(readFileSync(stateFile, "utf8")) as AlertState } catch { /* first run */ }
  const run = latestRun()
  const next = decide(run, state)
  if (next.action === "report") await callSlugger("report_blocker", { blocker: blockerText(run!) })
  if (next.action === "clear") await callSlugger("send_message", { message: `Cleared (${DEDUPE_KEY}): ouro.bot took mail again in the mx-probe run at ${run!.createdAt} (${run!.url}).` })
  mkdirSync(HOME_DIR, { recursive: true })
  writeFileSync(stateFile, JSON.stringify(next.state))
  console.log(`${new Date().toISOString()} ${run?.conclusion ?? "no run"}: ${next.action}`)
}

function install(): void {
  mkdirSync(HOME_DIR, { recursive: true })
  const script = join(HOME_DIR, "alert.mts")
  copyFileSync(fileURLToPath(import.meta.url), script)
  const path = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".ouro-cli", "bin"), "/usr/bin", "/bin"].join(":")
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
  try { execFileSync("launchctl", ["bootout", `gui/${process.getuid!()}/${LABEL}`], { stdio: "ignore" }) } catch { /* not loaded */ }
  execFileSync("launchctl", ["bootstrap", `gui/${process.getuid!()}`, PLIST])
  console.log(`Installed ${LABEL}: checks every 10 minutes; log at ${join(HOME_DIR, "alert.log")}`)
}

function uninstall(): void {
  try { execFileSync("launchctl", ["bootout", `gui/${process.getuid!()}/${LABEL}`], { stdio: "ignore" }) } catch { /* not loaded */ }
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
