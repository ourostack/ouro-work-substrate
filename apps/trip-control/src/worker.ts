// Cloudflare Worker entrypoint for Trip Control backed by Cloudflare R2.
import { createHash, timingSafeEqual } from "node:crypto"
import { logEvent } from "./log"
import { R2TripLedgerStore, type TripR2BucketLike } from "./r2-store"
import { TripNotFoundError } from "./store"

export interface TripControlWorkerEnv {
  TRIPS_R2: TripR2BucketLike
  TRIP_CONTROL_ADMIN_TOKEN: string
  RATE_LIMIT_WINDOW_MS?: string
  RATE_LIMIT_MAX?: string
}

interface Bucket {
  count: number
  resetAt: number
}

class HttpInputError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message)
  }
}

const MAX_BODY_BYTES = 1024 * 1024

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

function validateTripId(value: unknown): string {
  if (typeof value !== "string" || !/^trip_[a-zA-Z0-9._-]{1,128}$/.test(value)) {
    throw new HttpInputError(400, "tripId must be the canonical trip_ id form (alphanumeric / dot / underscore / dash, ≤128 chars after the prefix)")
  }
  return value
}

function validateOptionalLabel(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string" || value.length > 64) throw new HttpInputError(400, "label must be a short string")
  return value
}

function validateEncryptedPayload(value: unknown) {
  if (!value || typeof value !== "object") throw new HttpInputError(400, "payload must be an EncryptedPayload object")
  const record = value as Record<string, unknown>
  if (record.algorithm !== "RSA-OAEP-SHA256+A256GCM") {
    throw new HttpInputError(400, "payload algorithm must be RSA-OAEP-SHA256+A256GCM")
  }
  for (const field of ["keyId", "wrappedKey", "iv", "authTag", "ciphertext"] as const) {
    if (typeof record[field] !== "string" || (record[field] as string).length === 0) {
      throw new HttpInputError(400, `payload.${field} must be a non-empty string`)
    }
  }
  return {
    algorithm: "RSA-OAEP-SHA256+A256GCM" as const,
    keyId: record.keyId as string,
    wrappedKey: record.wrappedKey as string,
    iv: record.iv as string,
    authTag: record.authTag as string,
    ciphertext: record.ciphertext as string,
  }
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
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
  return parsed as Record<string, unknown>
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

export function createTripControlWorker(deps: { now?: () => number } = {}) {
  const now = deps.now ?? Date.now
  const buckets = new Map<string, Bucket>()

  function takeRateLimit(key: string, windowMs: number, max: number): boolean {
    const t = now()
    const bucket = buckets.get(key)
    if (!bucket || bucket.resetAt <= t) {
      buckets.set(key, { count: 1, resetAt: t + windowMs })
      return true
    }
    if (bucket.count >= max) return false
    bucket.count += 1
    return true
  }

  return {
    async fetch(request: Request, env: TripControlWorkerEnv): Promise<Response> {
      const { pathname } = new URL(request.url)
      const store = new R2TripLedgerStore(env.TRIPS_R2)
      try {
        if (request.method === "GET" && pathname === "/health") {
          const { registry, revision } = await store.readRegistry()
          return Response.json({
            ok: true,
            service: "ouro-trip-control",
            storage: "cloudflare-r2",
            ledgers: registry.ledgers.length,
            revision,
          })
        }
        if (request.method !== "POST") {
          return Response.json({ ok: false, error: "not found" }, { status: 404 })
        }
        const isKnownRoute =
          pathname === "/v1/ledgers/ensure" ||
          pathname === "/v1/trips/upsert" ||
          pathname === "/v1/trips/get" ||
          pathname === "/v1/trips/list"
        if (!isKnownRoute) {
          return Response.json({ ok: false, error: "not found" }, { status: 404 })
        }

        const supplied = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? ""
        if (!env.TRIP_CONTROL_ADMIN_TOKEN || !sameToken(supplied, env.TRIP_CONTROL_ADMIN_TOKEN)) {
          return Response.json({ ok: false, error: "unauthorized" }, { status: 401 })
        }
        const rateKey = request.headers.get("cf-connecting-ip") ?? "unknown"
        if (!takeRateLimit(rateKey, positiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000), positiveInt(env.RATE_LIMIT_MAX, 60))) {
          return Response.json({ ok: false, error: "rate limited" }, { status: 429 })
        }

        const body = await readBody(request)
        if (pathname === "/v1/ledgers/ensure") {
          const agentId = validateAgentId(body.agentId)
          const label = validateOptionalLabel(body.label)
          const result = await store.ensureLedger({ agentId, ...(label ? { label } : {}) })
          logEvent({
            component: "trip-control",
            event: "ledger_ensured",
            message: "agent trip ledger ensured",
            meta: { agentId, added: result.added, generatedPrivateKey: result.generatedPrivateKeyPem !== undefined },
          })
          return Response.json({
            ok: true,
            ledger: result.ledger,
            added: result.added,
            ...(result.generatedPrivateKeyPem ? { generatedPrivateKeyPem: result.generatedPrivateKeyPem } : {}),
            registryRevision: result.registryRevision,
          })
        }
        if (pathname === "/v1/trips/upsert") {
          const agentId = validateAgentId(body.agentId)
          const tripId = validateTripId(body.tripId)
          const payload = validateEncryptedPayload(body.payload)
          const result = await store.upsertTrip({ agentId, tripId, payload })
          logEvent({
            component: "trip-control",
            event: "trip_upserted",
            message: "trip ledger record upserted",
            meta: { agentId, tripId, keyId: payload.keyId },
          })
          return Response.json({ ok: true, tripId, agentId, revision: result.revision })
        }
        if (pathname === "/v1/trips/get") {
          const agentId = validateAgentId(body.agentId)
          const tripId = validateTripId(body.tripId)
          const result = await store.getTrip({ agentId, tripId })
          return Response.json({ ok: true, tripId, agentId, payload: result.payload })
        }
        const agentId = validateAgentId(body.agentId)
        const result = await store.listTrips({ agentId })
        return Response.json({ ok: true, agentId: result.agentId, tripIds: result.tripIds })
      } catch (error) {
        const status = error instanceof HttpInputError ? error.statusCode : error instanceof TripNotFoundError ? error.statusCode : 500
        const reason = error instanceof Error ? error.message : String(error)
        logEvent({
          level: "error",
          component: "trip-control",
          event: "request_error",
          message: "trip control request failed",
          meta: { reason },
        })
        return Response.json({ ok: false, error: reason }, { status })
      }
    },
  }
}

export default createTripControlWorker()
