// Runs decide.mts for real. In GitHub's workflow (.github/workflows/decide-ideas.yml) it proves who it is with the
// token GitHub signs for the job, and the agent runs as another user with nothing of the job's in reach. Anywhere else
// it needs IDEAS_AGENT_TOKEN, and the agent runs as you.
import { spawn } from "node:child_process"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { drawIdea } from "../idea-drawing/idea-drawing.mts"
import { decideAll, type Board } from "./decide.mts"
import { drawingModel } from "./draw.mts"
import { madeUp } from "./made-up.mts"
import { openDoor } from "./model.mts"
import { pagesOf } from "./pages.mts"

const BOARDS = "https://ideas.ouro.bot/v1/agents/boards"
/** Cloudflare runs it, and it's asked through the board. The ones the board will ask are in apps/idea-board/src/model.ts. */
const MODEL = process.env.DECIDER_MODEL || "@cf/deepseek-ai/deepseek-v4.1-flash-1214"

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

/** Runs a command that gets `input`, and gives back what it wrote. What it wrote never reaches the log, unless `open` says nobody's words can be in it. */
function run(command: string, args: string[], options: { cwd?: string; env?: Record<string, string>; input?: string; timeout?: number; open?: boolean } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? { PATH: process.env.PATH! }, timeout: options.timeout, stdio: ["pipe", "pipe", options.open ? "inherit" : "ignore"] })
    let out = ""
    child.stdout.setEncoding("utf8").on("data", (text: string) => { out += text })
    child.stdin.on("error", () => {})
    child.on("error", reject)
    child.on("close", (code, signal) => code === 0 ? resolve(out) : reject(new Error(`${command === "sudo" ? "the agent" : command} ended with ${code ?? signal}`)))
    child.stdin.end(options.input ?? "")
  })
}

const MODEL_URL = new URL("model/chat/completions", BOARDS).href

/** Points Copilot's command line at the model. It signs in nowhere. */
const provider: Record<string, string> = {
  COPILOT_OFFLINE: "true",
  COPILOT_PROVIDER_BASE_URL: (await openDoor({ to: MODEL_URL, token, log: (line) => console.log(line) })).url,
  COPILOT_PROVIDER_VISION: "true",
  COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "110000",
  COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "16000",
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

/** Each app's saved pages, fetched once, into a folder the agent can't read. */
const pages = new Map<string, ReturnType<typeof pagesOf>>()

async function drawer({ app, repo }: Board) {
  if (!pages.has(app)) pages.set(app, pagesOf(repo, join(needed("PAGES_DIR"), app), needed("GITHUB_TOKEN")))
  const saved = await pages.get(app)!
  return saved && ((idea: string, ms: number) => drawIdea({ ask: drawingModel({ url: MODEL_URL, token, signal: AbortSignal.timeout(ms) }), log }, idea, saved))
}

async function ask(board: Board, prompt: string, photo: Uint8Array | null, ms: number): Promise<string> {
  if (!code.has(board.app)) code.set(board.app, folder(board))
  return copilotIn(await code.get(board.app)!, prompt, photo, ms)
}

async function copilotIn(cwd: string, prompt: string, photo: Uint8Array | null, ms: number, open = false): Promise<string> {
  const picture = join(cwd, "the-picture-that-came-with-it.jpg")
  if (photo !== null) await writeFile(picture, photo)
  const args = [
    "--silent", "--model", MODEL, "--available-tools", "view", "grep", "glob", "--disable-builtin-mcps", "--no-custom-instructions", "--no-ask-user",
    "--no-auto-update", "--disallow-temp-dir", "--sync-session=off", "--disable-client-telemetry", "--log-level", "none", ...(photo === null ? [] : ["--attachment", picture]),
  ]
  try {
    // sudo swaps the PATH for its own, and only its own user can stop what it started.
    if (!agentUser) return await run(copilot, args, { cwd, input: prompt, timeout: ms, open, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...provider } })
    return await run("sudo", ["--user", agentUser, "--set-home", "--", "timeout", `${Math.ceil(ms / 1000)}`, "env", `PATH=${process.env.PATH}`, ...Object.entries(provider).map(([name, value]) => `${name}=${value}`), copilot, ...args], { cwd, input: prompt, open })
  } finally {
    await rm(picture, { force: true })
  }
}

const log = (line: string) => console.log(line)

// An agent that can't answer this can't answer anybody, so no idea is taken. Nobody's words are in it, so the log can say what went wrong.
await mkdir(work, { recursive: true })
await copilotIn(work, "Answer with the one word: ready", null, 2 * 60 * 1000, true)

const left = await decideAll({
  ask,
  drawer,
  call: process.env.MADE_UP === "true" ? madeUp(log, Date.now, needed("DRAWN_DIR")) : async (method, path, body) => {
    const response = await fetch(`${BOARDS}${path}`, {
      method, headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    // The parser's own error quotes what it couldn't read.
    const json = () => response.json().catch(() => { throw new Error(`the board answered ${response.status} with something that isn't JSON`) })
    return { status: response.status, json, bytes: async () => new Uint8Array(await response.arrayBuffer()) }
  },
  secrets: ourToken ? [ourToken] : [],
  log,
  now: Date.now,
})
if (left > 0) process.exitCode = 1
