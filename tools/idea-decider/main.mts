// Runs decide.mts for real. In GitHub's workflow (.github/workflows/decide-ideas.yml) it proves who it is with the
// token GitHub signs for the job, and the agent runs as another user with nothing of the job's in reach. Anywhere else
// it needs IDEAS_AGENT_TOKEN, and the agent runs as you.
import { spawn } from "node:child_process"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { decideAll, type Board } from "./decide.mts"

const BOARDS = "https://ideas.ouro.bot/v1/agents/boards"
/** GitHub runs this one on its own machines, so no other company reads what somebody typed. Change `READ_BY` in apps/idea-board/src/boards.ts with it. */
const MODEL = process.env.DECIDER_MODEL ?? "mai-code-2"
/** An agent this slow is stuck. */
const ASK_MS = 8 * 60 * 1000

function needed(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} isn't set`)
  return value
}

const { AGENT_USER: agentUser, IDEAS_AGENT_TOKEN: ourToken } = process.env
const copilot = process.env.COPILOT_BIN ?? "copilot"
const work = needed("AGENT_DIR")

/** GitHub's tokens last a few minutes, so each call gets its own. */
async function token(): Promise<string> {
  if (ourToken) return ourToken
  const response = await fetch(`${needed("ACTIONS_ID_TOKEN_REQUEST_URL")}&audience=${encodeURIComponent(new URL(BOARDS).origin)}`, {
    headers: { authorization: `Bearer ${needed("ACTIONS_ID_TOKEN_REQUEST_TOKEN")}` },
  })
  if (!response.ok) throw new Error(`GitHub answered ${response.status} when asked who this job is`)
  return (await response.json() as { value: string }).value
}

/** Runs a command that gets `input`, and gives back what it wrote. What it wrote never reaches the log. */
function run(command: string, args: string[], options: { cwd?: string; env?: Record<string, string>; input?: string; timeout?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? { PATH: process.env.PATH! }, timeout: options.timeout, stdio: ["pipe", "pipe", "ignore"] })
    let out = ""
    child.stdout.setEncoding("utf8").on("data", (text: string) => { out += text })
    child.stdin.on("error", () => {})
    child.on("error", reject)
    child.on("close", (code, signal) => code === 0 ? resolve(out) : reject(new Error(`${command === "sudo" ? "the agent" : command} ended with ${code ?? signal}`)))
    child.stdin.end(options.input ?? "")
  })
}

/** Each app's code, fetched once. */
const code = new Map<string, Promise<string>>()

async function folder({ app, repo }: Board): Promise<string> {
  const at = join(work, app)
  await rm(at, { recursive: true, force: true })
  await mkdir(work, { recursive: true })
  await run("git", ["clone", "--quiet", "--depth", "1", `https://github.com/${repo}.git`, at])
  return at
}

async function ask(board: Board, prompt: string, photo: Uint8Array | null): Promise<string> {
  if (!code.has(board.app)) code.set(board.app, folder(board))
  const cwd = await code.get(board.app)!
  const picture = join(cwd, "the-picture-that-came-with-it.jpg")
  if (photo !== null) await writeFile(picture, photo)
  const args = [
    "--silent", "--model", MODEL, "--available-tools", "view", "grep", "glob", "--disable-builtin-mcps", "--no-custom-instructions", "--no-ask-user",
    "--no-auto-update", "--disallow-temp-dir", "--sync-session=off", "--disable-client-telemetry", "--log-level", "none", ...(photo === null ? [] : ["--attachment", picture]),
  ]
  const secret = process.env.COPILOT_GITHUB_TOKEN
  try {
    // sudo swaps the PATH for its own, and only its own user can stop what it started.
    if (!agentUser) return await run(copilot, args, { cwd, input: prompt, timeout: ASK_MS, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...(secret ? { COPILOT_GITHUB_TOKEN: secret } : {}) } })
    return await run("sudo", ["--user", agentUser, "--set-home", "--preserve-env=COPILOT_GITHUB_TOKEN", "--", "timeout", `${ASK_MS / 1000}`, "env", `PATH=${process.env.PATH}`, copilot, "--secret-env-vars=COPILOT_GITHUB_TOKEN", ...args], {
      cwd, input: prompt, env: { PATH: process.env.PATH!, COPILOT_GITHUB_TOKEN: needed("COPILOT_GITHUB_TOKEN") },
    })
  } finally {
    await rm(picture, { force: true })
  }
}

const left = await decideAll({
  ask,
  call: async (method, path, body) => {
    const response = await fetch(`${BOARDS}${path}`, {
      method, headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    // The parser's own error quotes what it couldn't read.
    const json = () => response.json().catch(() => { throw new Error(`the board answered ${response.status} with something that isn't JSON`) })
    return { status: response.status, json, bytes: async () => new Uint8Array(await response.arrayBuffer()) }
  },
  secrets: [process.env.COPILOT_GITHUB_TOKEN, ourToken].filter((secret) => secret !== undefined && secret !== ""),
  log: (line) => console.log(line),
  now: Date.now,
})
if (left > 0) process.exitCode = 1
