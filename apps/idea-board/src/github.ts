// The board and GitHub: starting the workflow whose agent answers ideas, knowing that workflow when it calls, and the issues a yes becomes.
// The App is "Ouro Idea Boards". The workflow's file and branch are fixed here, because its token could start any other.
import { createSign, createVerify, createPublicKey, type webcrypto } from "node:crypto"
import { BoardError } from "./board"

const APP_ID = "6427222"
const INSTALLATION = "198374888"
const API = "https://api.github.com"
const REPO = "ourostack/ouro-work-substrate"
/** The repository's id, which stays when it moves or a new one takes its name. */
const REPO_ID = "1217624991"
const WORKFLOW = "decide-ideas.yml"
const ISSUER = "https://token.actions.githubusercontent.com"
/** Who the issues are opened by. */
const LOGIN = "ouro-idea-boards[bot]"
/** The most issues GitHub lists at once. */
const LISTED = 100
/** Where the board is, which GitHub's tokens for it name too. */
export const ADDRESS = "https://ideas.ouro.bot"
/** GitHub's clock and ours can differ this much. */
const SKEW_S = 60
/** The least time between two looks at GitHub's keys, so tokens with made-up keys can't have us asking all day. */
const KEYS_MS = 60 * 1000

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

/** Holds a status only: a reply of GitHub's could hold anything. */
class GitHubError extends Error {
  constructor(readonly status: number) {
    super(`GitHub answered ${status}`)
  }
}

async function github(fetcher: Fetch, method: string, path: string, token: string, body?: unknown): Promise<Response> {
  const response = await fetcher(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "ouro-idea-board" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!response.ok) throw new GitHubError(response.status)
  return response
}

/** A token for the App that reaches one repository and does one kind of thing there. It lasts an hour. */
async function narrowed(privateKey: string, now: number, fetcher: Fetch, to: Record<string, unknown>): Promise<string> {
  const seconds = Math.floor(now / 1000)
  const claims = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: APP_ID, iat: seconds - SKEW_S, exp: seconds + 9 * SKEW_S })}`
  const jwt = `${claims}.${createSign("RSA-SHA256").update(claims).sign(privateKey, "base64url")}`
  const { token } = await (await github(fetcher, "POST", `/app/installations/${INSTALLATION}/access_tokens`, jwt, to)).json() as { token: string }
  return token
}

/** Starts one run of the workflow that answers ideas. It's told nothing: its page is public, and it asks the board for what's waiting. */
export async function startDeciding(privateKey: string, now: number, fetcher: Fetch): Promise<void> {
  const token = await narrowed(privateKey, now, fetcher, { repository_ids: [Number(REPO_ID)], permissions: { actions: "write" } })
  await github(fetcher, "POST", `/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, token, { ref: "main" })
}

export interface Issue {
  number: number
  open: boolean
  assigned: boolean
  /** Why it's closed, or `reopened`. */
  reason: string | null
  body: string
}

export interface Comment {
  at: number
  by: string
  line: string
}

/** The issues our App opened in one app's repository. */
export interface Issues {
  open(title: string, body: string): Promise<number>
  /** The one whose body holds `marker`, among those touched since. */
  find(marker: string, since: number): Promise<number | null>
  /** Null when it's been deleted or moved away. */
  read(number: number): Promise<Issue | null>
  change(number: number, to: Record<string, unknown>): Promise<void>
  changedSince(since: number): Promise<Issue[]>
  /** The comments `pick` finds a line in, oldest first. */
  comments(number: number, pick: (body: string) => string | null): Promise<Comment[]>
  /** Whether somebody can change the repository. Anybody at all can comment on a public one. */
  works(login: string): Promise<boolean>
  /** When it was reopened, each time. */
  reopened(number: number): Promise<number[]>
}

type Raw = { number: number; state: string; state_reason?: string | null; assignees: unknown[]; body: string | null }

/** Null for what isn't there, or isn't any more. */
async function ifThere(ask: () => Promise<Response>): Promise<Response | null> {
  try {
    return await ask()
  } catch (error) {
    if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) return null
    throw error
  }
}

export async function issuesIn(repo: string, privateKey: string, now: number, fetcher: Fetch): Promise<Issues> {
  const token = await narrowed(privateKey, now, fetcher, { repositories: [repo.split("/")[1]], permissions: { issues: "write" } })
  const at = `/repos/${repo}/issues`
  const asIssue = (found: Raw): Issue =>
    ({ number: found.number, open: found.state === "open", assigned: found.assignees.length > 0, reason: found.state_reason ?? null, body: found.body ?? "" })
  // Each page is cut down before the next is read, since strangers can fill many.
  const every = async <T, U>(path: string, keep: (one: T) => U[], asked: Record<string, string> = {}): Promise<U[]> => {
    const all: U[] = []
    for (let page = 1; ; page++) {
      const found = await (await github(fetcher, "GET", `${path}?${new URLSearchParams({ ...asked, per_page: `${LISTED}`, page: `${page}` })}`, token)).json() as T[]
      all.push(...found.flatMap(keep))
      if (found.length < LISTED) return all
    }
  }
  const changedSince = async (since: number) =>
    every(at, (found: Raw) => [asIssue(found)], { state: "all", creator: LOGIN, since: new Date(since).toISOString(), sort: "created", direction: "asc" })
  const allowed = new Map<string, boolean>()
  return {
    changedSince,
    open: async (title, body) => (await (await github(fetcher, "POST", at, token, { title, body })).json() as { number: number }).number,
    find: async (marker, since) => (await changedSince(since)).find(({ body }) => body.includes(marker))?.number ?? null,
    read: async (number) => {
      const found = await ifThere(() => github(fetcher, "GET", `${at}/${number}`, token))
      return found && asIssue(await found.json() as Raw)
    },
    change: async (number, to) => { await github(fetcher, "PATCH", `${at}/${number}`, token, to) },
    comments: (number, pick) => every(`${at}/${number}/comments`, ({ created_at, user, body }: { created_at: string; user: { login: string } | null; body: string | null }) => {
      const line = pick(body ?? "")
      return line === null ? [] : [{ at: Date.parse(created_at), by: user?.login ?? "ghost", line }]
    }),
    works: async (login) => {
      const known = allowed.get(login)
      if (known !== undefined) return known
      const found = await ifThere(() => github(fetcher, "GET", `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, token))
      const works = found !== null && ["admin", "write"].includes((await found.json() as { permission: string }).permission)
      allowed.set(login, works)
      return works
    },
    reopened: (number) => every(`${at}/${number}/events`, ({ event, created_at }: { event: string; created_at: string }) => event === "reopened" ? [Date.parse(created_at)] : []),
  }
}

let keys: { found: (webcrypto.JsonWebKey & { kid: string })[]; at: number } = { found: [], at: -Infinity }

/** For the tests: forgets GitHub's keys. */
export function forgetKeys(): void {
  keys = { found: [], at: -Infinity }
}

function decode(text: string): Record<string, unknown> {
  try {
    return Object(JSON.parse(Buffer.from(text, "base64url").toString("utf8"))) as Record<string, unknown>
  } catch {
    return {}
  }
}

/** Lets in the workflow that answers ideas, run from `main`, by the token GitHub signs for each of its jobs. */
export async function checkWorkflow(token: string, now: number, fetcher: Fetch): Promise<void> {
  const refused = new BoardError(401, "not_an_agent", "that isn't a token GitHub gave the workflow that answers ideas, or it's too old")
  const [head, body, signature] = token.split(".") as [string, string, string]
  const { alg, kid } = decode(head)
  const claims = decode(body)
  const seconds = now / 1000
  const right = alg === "RS256" && claims.iss === ISSUER && claims.aud === ADDRESS && String(claims.repository_id) === REPO_ID &&
    String(claims.workflow_ref).endsWith(`/.github/workflows/${WORKFLOW}@refs/heads/main`) && claims.ref === "refs/heads/main" &&
    Number(claims.exp) > seconds - SKEW_S && Number(claims.nbf) < seconds + SKEW_S
  if (!right) throw refused
  const find = () => keys.found.find((key) => key.kid === kid)
  if (!find() && now - keys.at >= KEYS_MS) {
    const response = await fetcher(`${ISSUER}/.well-known/jwks`)
    if (!response.ok) throw new BoardError(503, "no_keys", "GitHub's keys couldn't be read, so try again")
    keys = { found: (await response.json() as { keys: typeof keys.found }).keys, at: now }
  }
  const key = find()
  if (!key || !createVerify("RSA-SHA256").update(`${head}.${body}`).verify(createPublicKey({ key, format: "jwk" }), signature, "base64url")) throw refused
}
