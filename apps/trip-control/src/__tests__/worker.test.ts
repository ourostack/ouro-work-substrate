import { describe, expect, it } from "vitest"
import type { TripR2BucketLike } from "../r2-store"
import defaultWorker, { createTripControlWorker, type TripControlWorkerEnv } from "../worker"

class MemoryTripR2 implements TripR2BucketLike {
  readonly items = new Map<string, { text: string; etag: string }>()
  private version = 0

  async get(key: string) {
    const entry = this.items.get(key)
    return entry ? { text: async () => entry.text, httpEtag: entry.etag } : null
  }

  async put(key: string, value: string) {
    this.version += 1
    const etag = `"v${this.version}"`
    this.items.set(key, { text: value, etag })
    return { key, etag }
  }

  async list(options?: { prefix?: string }) {
    const prefix = options?.prefix ?? ""
    return {
      objects: [...this.items.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key })),
      truncated: false,
    }
  }
}

const VALID_PAYLOAD = {
  algorithm: "RSA-OAEP-SHA256+A256GCM",
  keyId: "key-1",
  wrappedKey: "wk",
  iv: "iv",
  authTag: "tag",
  ciphertext: "ct",
}

function makeReq(path: string, method = "POST", body?: string, headers: Record<string, string> = {}) {
  return new Request(`https://trip-control.example.test${path}`, {
    method,
    headers: { authorization: "Bearer trip-secret", ...headers },
    ...(body === undefined ? {} : { body }),
  })
}

describe("trip-control Cloudflare Worker", () => {
  it("handles health, auth, rate limits, ledger ensure, and trip CRUD on R2", async () => {
    const bucket = new MemoryTripR2()
    let now = 10_000
    const worker = createTripControlWorker({ now: () => now })
    const env: TripControlWorkerEnv = { TRIPS_R2: bucket, TRIP_CONTROL_ADMIN_TOKEN: "trip-secret", RATE_LIMIT_WINDOW_MS: "1000", RATE_LIMIT_MAX: "20" }

    // Health and 404s
    const health = await worker.fetch(new Request("https://trip-control.example.test/health"), env)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true, service: "ouro-trip-control", storage: "cloudflare-r2", ledgers: 0 })
    expect((await worker.fetch(new Request("https://trip-control.example.test/nope"), env)).status).toBe(404)
    expect((await worker.fetch(makeReq("/v1/unknown", "POST", "{}"), env)).status).toBe(404)

    // Auth failures
    expect((await worker.fetch(new Request("https://trip-control.example.test/v1/trips/list", { method: "POST" }), env)).status).toBe(401)
    expect((await worker.fetch(makeReq("/v1/trips/list", "POST", "{}", { authorization: "Bearer wrong" }), env)).status).toBe(401)
    expect((await worker.fetch(makeReq("/v1/trips/list", "POST", "{}"), { ...env, TRIP_CONTROL_ADMIN_TOKEN: "" })).status).toBe(401)

    // Ensure ledger twice (first returns key, second idempotent)
    const e1 = await worker.fetch(makeReq("/v1/ledgers/ensure", "POST", JSON.stringify({ agentId: "ada", label: "Ada" })), env)
    expect(e1.status).toBe(200)
    expect((await e1.json() as { added: boolean; generatedPrivateKeyPem?: string }).generatedPrivateKeyPem).toBeTruthy()
    const e2 = await worker.fetch(makeReq("/v1/ledgers/ensure", "POST", JSON.stringify({ agentId: "ada" })), env)
    expect((await e2.json() as { added: boolean }).added).toBe(false)

    // Upsert, get, list, 404 on missing trip
    expect((await worker.fetch(makeReq("/v1/trips/get", "POST", JSON.stringify({ agentId: "ada", tripId: "trip_missing" })), env)).status).toBe(404)
    const up = await worker.fetch(makeReq("/v1/trips/upsert", "POST", JSON.stringify({ agentId: "ada", tripId: "trip_nyc", payload: VALID_PAYLOAD })), env)
    expect(up.status).toBe(200)
    const got = await worker.fetch(makeReq("/v1/trips/get", "POST", JSON.stringify({ agentId: "ada", tripId: "trip_nyc" })), env)
    expect(got.status).toBe(200)
    expect((await got.json() as { payload: unknown }).payload).toEqual(VALID_PAYLOAD)
    const listed = await worker.fetch(makeReq("/v1/trips/list", "POST", JSON.stringify({ agentId: "ada" })), env)
    expect((await listed.json() as { tripIds: string[] }).tripIds).toEqual(["trip_nyc"])

    // Rate limit 429 and window reset
    const tightEnv: TripControlWorkerEnv = { TRIPS_R2: bucket, TRIP_CONTROL_ADMIN_TOKEN: "trip-secret", RATE_LIMIT_WINDOW_MS: "100", RATE_LIMIT_MAX: "1" }
    const tightWorker = createTripControlWorker({ now: () => now })
    expect((await tightWorker.fetch(makeReq("/v1/trips/list", "POST", JSON.stringify({ agentId: "ada" }), { "cf-connecting-ip": "1.2.3.4" }), tightEnv)).status).toBe(200)
    expect((await tightWorker.fetch(makeReq("/v1/trips/list", "POST", JSON.stringify({ agentId: "ada" }), { "cf-connecting-ip": "1.2.3.4" }), tightEnv)).status).toBe(429)
    now += 200
    expect((await tightWorker.fetch(makeReq("/v1/trips/list", "POST", JSON.stringify({ agentId: "ada" }), { "cf-connecting-ip": "1.2.3.4" }), tightEnv)).status).toBe(200)
  })

  it("validates request sizes, JSON, ids, labels, encrypted payload, and 500 error isolation", async () => {
    const bucket = new MemoryTripR2()
    const env: TripControlWorkerEnv = { TRIPS_R2: bucket, TRIP_CONTROL_ADMIN_TOKEN: "trip-secret" }

    expect((await defaultWorker.fetch(makeReq("/v1/trips/list", "POST", "x".repeat(1024 * 1024 + 1)), env)).status).toBe(413)
    expect((await defaultWorker.fetch(makeReq("/v1/trips/list", "POST", "{bad"), env)).status).toBe(400)
    expect((await defaultWorker.fetch(makeReq("/v1/trips/list", "POST", "[]"), env)).status).toBe(400)
    expect((await defaultWorker.fetch(makeReq("/v1/trips/list", "POST", JSON.stringify({ agentId: "a" })), env)).status).toBe(400)
    expect((await defaultWorker.fetch(makeReq("/v1/ledgers/ensure", "POST", JSON.stringify({ agentId: "ada", label: "x".repeat(65) })), env)).status).toBe(400)
    expect((await defaultWorker.fetch(makeReq("/v1/trips/get", "POST", JSON.stringify({ agentId: "ada", tripId: "bad" })), env)).status).toBe(400)
    expect((await defaultWorker.fetch(makeReq("/v1/trips/upsert", "POST", JSON.stringify({ agentId: "ada", tripId: "trip_1", payload: null })), env)).status).toBe(400)
    expect((await defaultWorker.fetch(makeReq("/v1/trips/upsert", "POST", JSON.stringify({ agentId: "ada", tripId: "trip_1", payload: { ...VALID_PAYLOAD, algorithm: "WRONG" } })), env)).status).toBe(400)
    expect((await defaultWorker.fetch(makeReq("/v1/trips/upsert", "POST", JSON.stringify({ agentId: "ada", tripId: "trip_1", payload: { ...VALID_PAYLOAD, iv: "" } })), env)).status).toBe(400)

    const brokenBucket: TripR2BucketLike = {
      get: () => Promise.reject(new Error("r2 down")),
      put: () => Promise.reject("plain-fail"),
      list: () => Promise.reject(new Error("r2 down")),
    }
    expect((await defaultWorker.fetch(new Request("https://trip-control.example.test/health"), { TRIPS_R2: brokenBucket, TRIP_CONTROL_ADMIN_TOKEN: "trip-secret" })).status).toBe(500)
    expect((await defaultWorker.fetch(makeReq("/v1/trips/upsert", "POST", JSON.stringify({ agentId: "ada", tripId: "trip_1", payload: VALID_PAYLOAD })), { TRIPS_R2: brokenBucket, TRIP_CONTROL_ADMIN_TOKEN: "trip-secret" })).status).toBe(500)
  })
})
