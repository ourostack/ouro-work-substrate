// Cloudflare Worker entrypoint for Vault Control: authenticated Vaultwarden account creation on the edge, replacing
// the Azure Container App (`ouro-prod-vault-control`).
import { createHash, timingSafeEqual } from "node:crypto"
import { createVaultAccount } from "./bitwarden-registration"
import { logEvent } from "./log"
import { InMemoryRateLimiter } from "./rate-limit"

export interface VaultControlWorkerEnv {
  VAULT_SERVER_URL: string
  ALLOWED_EMAIL_DOMAIN: string
  VAULT_CONTROL_ADMIN_TOKEN: string
  RATE_LIMIT_WINDOW_MS?: string
  RATE_LIMIT_MAX?: string
}

interface CreateVaultPayload {
  agentId?: unknown
  email?: unknown
  masterPassword?: unknown
}

const MAX_BODY_BYTES = 1024 * 1024

class HttpInputError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message)
  }
}

function sameToken(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest()
  return timingSafeEqual(digest(given), digest(expected))
}

function validateAgentId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,62}$/.test(value)) {
    throw new HttpInputError(400, "agentId must be 2-63 characters of letters, numbers, underscore, or hyphen")
  }
  return value
}

function validateEmail(value: unknown, allowedDomain: string): string {
  if (typeof value !== "string") throw new HttpInputError(400, "email must be a string")
  const normalized = value.trim().toLowerCase()
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalized)) throw new HttpInputError(400, "email must be valid")
  if (!normalized.endsWith(`@${allowedDomain.toLowerCase()}`)) throw new HttpInputError(400, `email must be under ${allowedDomain}`)
  return normalized
}

function validatePassword(value: unknown): string {
  if (typeof value !== "string" || value.length < 16) {
    throw new HttpInputError(400, "masterPassword must be at least 16 characters")
  }
  return value
}

async function readJsonBody(request: Request): Promise<CreateVaultPayload> {
  const text = await request.text()
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new HttpInputError(413, "request body too large")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpInputError(400, "request body must be valid JSON")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpInputError(400, "request body must be a JSON object")
  }
  return parsed as CreateVaultPayload
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

export function createVaultControlWorker(deps: { fetchImpl?: typeof fetch; now?: () => number } = {}) {
  let limiter: { key: string; instance: InMemoryRateLimiter } | null = null

  function limiterFor(env: VaultControlWorkerEnv): InMemoryRateLimiter {
    const windowMs = positiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000)
    const max = positiveInt(env.RATE_LIMIT_MAX, 20)
    const key = `${windowMs}:${max}`
    if (!limiter || limiter.key !== key) {
      limiter = { key, instance: new InMemoryRateLimiter(windowMs, max, deps.now) }
    }
    return limiter.instance
  }

  return {
    async fetch(request: Request, env: VaultControlWorkerEnv): Promise<Response> {
      const { pathname } = new URL(request.url)
      try {
        if (request.method === "GET" && pathname === "/health") {
          return Response.json({ ok: true, service: "ouro-vault-control" })
        }
        if (request.method !== "POST" || pathname !== "/v1/vaults") {
          return Response.json({ ok: false, error: "not found" }, { status: 404 })
        }
        const supplied = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? ""
        if (!env.VAULT_CONTROL_ADMIN_TOKEN || !sameToken(supplied, env.VAULT_CONTROL_ADMIN_TOKEN)) {
          return Response.json({ ok: false, error: "unauthorized" }, { status: 401 })
        }

        const body = await readJsonBody(request)
        const agentId = validateAgentId(body.agentId)
        const email = validateEmail(body.email, env.ALLOWED_EMAIL_DOMAIN)
        const masterPassword = validatePassword(body.masterPassword)
        const clientIp = request.headers.get("cf-connecting-ip") ?? "unknown"
        const rate = limiterFor(env).take(`${clientIp}:${email}`)
        const rateHeaders = {
          "x-ratelimit-remaining": String(rate.remaining),
          "x-ratelimit-reset": String(rate.resetAt),
        }
        if (!rate.allowed) {
          return Response.json({ ok: false, error: "rate limited" }, { status: 429, headers: rateHeaders })
        }

        const result = await createVaultAccount({
          agentName: agentId,
          serverUrl: env.VAULT_SERVER_URL,
          email,
          masterPassword,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        })
        if (!result.success) {
          logEvent({
            level: "warn",
            component: "vault-control",
            event: "create_failed",
            message: "vault account creation failed",
            meta: { agentId, email, reason: result.error },
          })
          return Response.json({ ok: false, email, serverUrl: result.serverUrl, error: result.error }, { status: 502, headers: rateHeaders })
        }
        logEvent({
          component: "vault-control",
          event: "create_succeeded",
          message: "vault account created",
          meta: { agentId, email },
        })
        return Response.json({ ok: true, email, serverUrl: result.serverUrl }, { status: 201, headers: rateHeaders })
      } catch (error) {
        const status = error instanceof HttpInputError ? error.statusCode : 500
        const reason = error instanceof Error ? error.message : String(error)
        logEvent({
          level: "error",
          component: "vault-control",
          event: "request_error",
          message: "vault control request failed",
          meta: { reason },
        })
        return Response.json({ ok: false, error: reason }, { status })
      }
    },
  }
}

export default createVaultControlWorker()
