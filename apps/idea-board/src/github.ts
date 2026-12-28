// The board and GitHub: starting the workflow whose agent answers ideas, and knowing that workflow when it calls.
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
const AUDIENCE = "https://ideas.ouro.bot"
/** GitHub's clock and ours can differ this much. */
const SKEW_S = 60
/** The least time between two looks at GitHub's keys, so tokens with made-up keys can't have us asking all day. */
const KEYS_MS = 60 * 1000

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

/** Thrown with a status only: a reply of GitHub's could hold anything. */
async function github(fetcher: Fetch, path: string, token: string, body: unknown): Promise<Response> {
  const response = await fetcher(`${API}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "ouro-idea-board" },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
  return response
}

/** Starts one run of the workflow that answers ideas. It's told nothing: its page is public, and it asks the board for what's waiting. */
export async function startDeciding(privateKey: string, now: number, fetcher: Fetch): Promise<void> {
  const seconds = Math.floor(now / 1000)
  const claims = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: APP_ID, iat: seconds - SKEW_S, exp: seconds + 9 * SKEW_S })}`
  const jwt = `${claims}.${createSign("RSA-SHA256").update(claims).sign(privateKey, "base64url")}`
  const narrowed = await github(fetcher, `/app/installations/${INSTALLATION}/access_tokens`, jwt, { repository_ids: [Number(REPO_ID)], permissions: { actions: "write" } })
  const { token } = await narrowed.json() as { token: string }
  await github(fetcher, `/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, token, { ref: "main" })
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
  const right = alg === "RS256" && claims.iss === ISSUER && claims.aud === AUDIENCE && String(claims.repository_id) === REPO_ID &&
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
