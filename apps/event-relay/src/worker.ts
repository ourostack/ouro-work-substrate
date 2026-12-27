// Cloudflare Worker entrypoint for the Ouro event relay. The Worker checks routes, the admin token and body size,
// then hands each request to the agent's Durable Object (`AgentEvents`), which owns the agent's secrets and events.
// Contract: docs/event-relay.md.
import { reposFor } from "./agent-repos"
import { EVENT_SOURCES, EventLog, RelayError, sameSecret, type EventSource, type SqlLike } from "./event-log"
import { logEvent } from "./log"

export const MAX_BODY_BYTES = 1024 * 1024
export const MAX_WAIT_SECONDS = 50
const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/
const SHA256_HEX = /^[0-9a-f]{64}$/

interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown
  get(id: never): DurableObjectStubLike
}

export interface EventRelayEnv {
  AGENT_EVENTS: DurableObjectNamespaceLike
  EVENTS_ADMIN_TOKEN?: string
}

type Route =
  | { kind: "register"; agent: string }
  | { kind: "hook"; agent: string; source: EventSource }
  | { kind: "events"; agent: string }
  | { kind: "sources"; agent: string }

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

function failure(status: number, error: string): Response {
  return json({ ok: false, error }, status)
}

/** Matches a request to a route, or says why it doesn't. */
function route(request: Request): Route | Response {
  const parts = new URL(request.url).pathname.split("/").filter(Boolean)
  const agent = parts[2] ?? ""
  if (parts[0] !== "v1") return failure(404, "not found")
  if (parts[1] === "agents" && parts.length === 3) {
    if (request.method !== "PUT") return failure(405, "use PUT to register an agent")
    if (!AGENT_NAME.test(agent)) {
      return failure(400, "the agent name must be 1-63 lowercase letters, digits or hyphens, starting with a letter or digit")
    }
    return { kind: "register", agent }
  }
  if (parts[1] === "agents" && parts.length === 4 && parts[3] === "sources") {
    if (request.method !== "GET") return failure(405, "use GET to read an agent's sources")
    if (!AGENT_NAME.test(agent)) return failure(404, "no such agent")
    return { kind: "sources", agent }
  }
  if (parts[1] === "hooks" && parts.length === 4 && EVENT_SOURCES.includes(parts[3] as EventSource)) {
    if (request.method !== "POST") return failure(405, "webhooks are POSTed")
    if (!AGENT_NAME.test(agent)) return failure(404, "no such agent")
    return { kind: "hook", agent, source: parts[3] as EventSource }
  }
  if (parts[1] === "events" && parts.length === 3) {
    if (request.method !== "GET") return failure(405, "use GET to pull events")
    if (!AGENT_NAME.test(agent)) return failure(404, "no such agent")
    return { kind: "events", agent }
  }
  return failure(404, "not found")
}

function bearer(request: Request): string {
  return request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? ""
}

async function readLimitedBody(request: Request): Promise<ArrayBuffer> {
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY_BYTES) {
    throw new RelayError(413, `the body is over ${MAX_BODY_BYTES} bytes`)
  }
  const body = await request.arrayBuffer()
  if (body.byteLength > MAX_BODY_BYTES) throw new RelayError(413, `the body is over ${MAX_BODY_BYTES} bytes`)
  return body
}

function relayErrorResponse(error: unknown, meta: Record<string, unknown>): Response {
  const status = error instanceof RelayError ? error.status : 500
  const reason = error instanceof Error ? error.message : String(error)
  logEvent({
    level: status >= 500 ? "error" : "warn",
    component: "event-relay",
    event: "request_rejected",
    message: "event relay request rejected",
    meta: { ...meta, status, reason },
  })
  return failure(status, reason)
}

export function createEventRelayWorker() {
  return {
    async fetch(request: Request, env: EventRelayEnv): Promise<Response> {
      const { pathname } = new URL(request.url)
      if (pathname === "/health") {
        return json({ ok: true, service: "ouro-event-relay" })
      }
      const matched = route(request)
      if (matched instanceof Response) return matched
      try {
        let forwarded: Request = request
        if (matched.kind === "register") {
          if (!env.EVENTS_ADMIN_TOKEN) {
            return failure(503, "EVENTS_ADMIN_TOKEN is not set on this Worker, so agents cannot be registered yet")
          }
          if (!sameSecret(bearer(request), env.EVENTS_ADMIN_TOKEN)) {
            return failure(401, "registering an agent needs Authorization: Bearer <EVENTS_ADMIN_TOKEN>")
          }
        }
        if (matched.kind === "register" || matched.kind === "hook") {
          forwarded = new Request(request.url, { method: request.method, headers: request.headers, body: await readLimitedBody(request) })
        }
        const namespace = env.AGENT_EVENTS
        return await namespace.get(namespace.idFromName(matched.agent) as never).fetch(forwarded)
      } catch (error) {
        return relayErrorResponse(error, { agent: matched.agent, route: matched.kind })
      }
    },
  }
}


export interface DurableObjectStateLike {
  storage: { sql: SqlLike }
}

function parseRegistration(body: Uint8Array) {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(body))
  } catch {
    throw new RelayError(400, "the body must be JSON")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new RelayError(400, "the body must be a JSON object")
  const record = parsed as Record<string, unknown>
  const hash = record.pull_token_sha256
  if (hash !== undefined && (typeof hash !== "string" || !SHA256_HEX.test(hash.toLowerCase()))) {
    throw new RelayError(400, "pull_token_sha256 must be 64 hex characters")
  }
  const secretsField = record.secrets ?? {}
  if (typeof secretsField !== "object" || secretsField === null || Array.isArray(secretsField)) {
    throw new RelayError(400, 'secrets must be an object like {"github": "...", "appstore": "..."}')
  }
  const secrets: Partial<Record<EventSource, string>> = {}
  for (const [key, value] of Object.entries(secretsField)) {
    if (!EVENT_SOURCES.includes(key as EventSource)) throw new RelayError(400, `secrets.${key} is not a source; use one of: ${EVENT_SOURCES.join(", ")}`)
    if (typeof value !== "string" || value.length === 0 || value.length > 1024) {
      throw new RelayError(400, `secrets.${key} must be a string of 1-1024 characters`)
    }
    secrets[key as EventSource] = value
  }
  return { ...(typeof hash === "string" ? { pullTokenSha256: hash.toLowerCase() } : {}), secrets }
}

export const MAX_QUERY_PARAMS = 8
export const MAX_QUERY_CHARS = 64

/** The hook URL's first 8 query parameters, keys and values cut to 64 characters; a repeated key keeps its first value. */
export function hookQuery(url: URL): Record<string, string> {
  const query: Record<string, string> = {}
  for (const [rawKey, value] of url.searchParams) {
    const key = rawKey.slice(0, MAX_QUERY_CHARS)
    if (Object.hasOwn(query, key)) continue
    if (Object.keys(query).length === MAX_QUERY_PARAMS) break
    query[key] = value.slice(0, MAX_QUERY_CHARS)
  }
  return query
}

function parseWholeNumber(raw: string | null, name: string, max: number): number {
  if (raw === null || raw === "") return 0
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0 || value > max) throw new RelayError(400, `${name} must be a whole number from 0 to ${max}`)
  return value
}

/** What one agent's Durable Object does: it owns the agent's secrets, pull-token hash and queued events. */
export class AgentEventsHandler {
  readonly log: EventLog

  constructor(state: DurableObjectStateLike, log?: EventLog) {
    this.log = log ?? new EventLog(state.storage.sql)
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const matched = route(request) as Route
    try {
      if (matched.kind === "register") {
        const created = this.log.register(parseRegistration(new Uint8Array(await request.arrayBuffer())))
        const configured = this.log.configuredSources()
        logEvent({ component: "event-relay", event: "agent_registered", message: "agent registered", meta: { agent: matched.agent, created, configured } })
        const hooks = Object.fromEntries(EVENT_SOURCES.map((source) => [source, `${url.origin}/v1/hooks/${matched.agent}/${source}`]))
        return json({ agent: matched.agent, created, configured, hooks })
      }
      if (matched.kind === "hook") {
        const accepted = this.log.accept({
          source: matched.source,
          body: new Uint8Array(await request.arrayBuffer()),
          headers: request.headers,
          query: hookQuery(url),
        })
        logEvent({
          component: "event-relay",
          event: "hook_accepted",
          message: "webhook accepted",
          meta: { agent: matched.agent, source: matched.source, ...accepted },
        })
        return json({ accepted: true, ...accepted }, 202)
      }
      if (!this.log.registered) throw new RelayError(404, "no such agent")
      if (!this.log.pullTokenMatches(bearer(request))) throw new RelayError(401, "this needs Authorization: Bearer <this agent's pull token>")
      if (matched.kind === "sources") {
        const configured = this.log.configuredSources().includes("github")
        const repositories = reposFor(matched.agent)
        logEvent({
          component: "event-relay",
          event: "sources_read",
          message: "sources read",
          meta: { agent: matched.agent, configured, repositories: repositories?.length ?? null },
        })
        return json({ agent: matched.agent, github: { configured, repositories } })
      }
      const after = parseWholeNumber(url.searchParams.get("after"), "after", Number.MAX_SAFE_INTEGER)
      const wait = parseWholeNumber(url.searchParams.get("wait"), "wait", MAX_WAIT_SECONDS)
      const result = await this.log.pull(after, wait * 1000)
      logEvent({
        component: "event-relay",
        event: "events_pulled",
        message: "events pulled",
        meta: { agent: matched.agent, after, cursor: result.cursor, count: result.events.length },
      })
      return json(result)
    } catch (error) {
      return relayErrorResponse(error, { agent: matched.agent, route: matched.kind })
    }
  }
}
