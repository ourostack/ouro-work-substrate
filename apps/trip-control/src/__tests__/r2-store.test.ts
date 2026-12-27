import { describe, expect, it } from "vitest"
import type { EncryptedPayload } from "@ouro.bot/work-protocol"
import { R2TripLedgerStore, type TripR2BucketLike } from "../r2-store"
import { TripNotFoundError } from "../store"

class FakeTripR2 implements TripR2BucketLike {
  readonly items = new Map<string, { text: string; etag: string }>()
  private version = 0
  pageSize = 2
  failNextPuts = 0

  async get(key: string) {
    const entry = this.items.get(key)
    if (!entry) return null
    return {
      text: async () => entry.text,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
    }
  }

  async put(key: string, value: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
    if (this.failNextPuts > 0) {
      this.failNextPuts -= 1
      return null
    }
    const existing = this.items.get(key)
    // Like R2: conditions take the bare ETag and refuse a quoted one.
    if (options?.onlyIf?.etagMatches?.startsWith('"')) throw new Error("Conditional ETag should not be wrapped in quotes")
    if (options?.onlyIf?.etagMatches && existing?.etag !== options.onlyIf.etagMatches) return null
    if (options?.onlyIf?.etagDoesNotMatch === "*" && existing) return null
    this.version += 1
    const etag = `v${this.version}`
    this.items.set(key, { text: value, etag })
    return { key, etag }
  }

  async list(options?: { prefix?: string; cursor?: string }) {
    const prefix = options?.prefix ?? ""
    const keys = [...this.items.keys()].filter((k) => k.startsWith(prefix)).sort()
    const start = options?.cursor ? Number(options.cursor) : 0
    const slice = keys.slice(start, start + this.pageSize)
    const next = start + slice.length
    return {
      objects: slice.map((key) => ({ key })),
      truncated: next < keys.length,
      ...(next < keys.length ? { cursor: String(next) } : {}),
    }
  }
}

const SAMPLE_PAYLOAD: EncryptedPayload = {
  algorithm: "RSA-OAEP-SHA256+A256GCM",
  keyId: "k1",
  wrappedKey: "wk",
  iv: "iv",
  authTag: "tag",
  ciphertext: "ct",
}

describe("R2TripLedgerStore", () => {
  it("reads empty registry, ensures ledgers idempotently, retries conditional writes, and handles trips", async () => {
    const bucket = new FakeTripR2()
    const store = new R2TripLedgerStore(bucket)

    expect((await store.readRegistry()).registry.ledgers).toEqual([])

    // First write conflicts once then succeeds on retry
    bucket.failNextPuts = 1
    const first = await store.ensureLedger({ agentId: "ada", label: "Ada trips" })
    expect(first.added).toBe(true)
    expect(first.generatedPrivateKeyPem).toBeTruthy()

    // Second ensure is idempotent
    const second = await store.ensureLedger({ agentId: "ada" })
    expect(second.added).toBe(false)
    expect(second.generatedPrivateKeyPem).toBeUndefined()

    bucket.failNextPuts = 3
    await expect(store.ensureLedger({ agentId: "cara" })).rejects.toThrow("failed after retries")

    // Trips upsert, get, 404, paginated list ignoring non-json and empty stems
    await expect(store.getTrip({ agentId: "ada", tripId: "trip_missing" })).rejects.toBeInstanceOf(TripNotFoundError)
    await store.upsertTrip({ agentId: "ada", tripId: "trip_b", payload: SAMPLE_PAYLOAD })
    await store.upsertTrip({ agentId: "ada", tripId: "trip_a", payload: SAMPLE_PAYLOAD })
    await store.upsertTrip({ agentId: "ada", tripId: "trip_c", payload: SAMPLE_PAYLOAD })
    bucket.items.set("trips/ada/readme.txt", { text: "ignore", etag: "x" })
    bucket.items.set("trips/ada/.json", { text: "{}", etag: "y" })

    expect((await store.getTrip({ agentId: "ada", tripId: "trip_a" })).payload).toEqual(SAMPLE_PAYLOAD)
    expect(await store.listTrips({ agentId: "ada" })).toEqual({
      agentId: "ada",
      tripIds: ["trip_a", "trip_b", "trip_c"],
    })
  })

  it("adds a second agent's ledger beside the first", async () => {
    const store = new R2TripLedgerStore(new FakeTripR2())
    await store.ensureLedger({ agentId: "ada" })

    expect((await store.ensureLedger({ agentId: "bob" })).added).toBe(true)
    expect((await store.readRegistry()).registry.ledgers.map((ledger) => ledger.agentId)).toEqual(["ada", "bob"])
  })

  it("keeps a ledger another writer added between its read and its write", async () => {
    const bucket = new FakeTripR2()
    const store = new R2TripLedgerStore(bucket)
    await store.ensureLedger({ agentId: "ada" })

    const read = bucket.get.bind(bucket)
    bucket.get = async (key) => {
      const stale = await read(key)
      bucket.get = read
      await store.ensureLedger({ agentId: "bob" })
      return stale
    }

    expect((await store.ensureLedger({ agentId: "cara" })).added).toBe(true)
    expect((await store.readRegistry()).registry.ledgers.map((ledger) => ledger.agentId)).toEqual(["ada", "bob", "cara"])
  })
})
