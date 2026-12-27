import { describe, expect, it, vi } from "vitest"
import { PreconditionFailedError } from "../blobs"
import { r2BlobContainer, type R2BucketLike, type R2PutOptionsLike } from "../r2"

class MemoryR2Bucket implements R2BucketLike {
  private readonly items = new Map<string, { value: string; etag: string }>()
  private version = 0
  usePlainEtag = false
  omitEtag = false
  pageSize = 2

  async get(key: string) {
    const entry = this.items.get(key)
    if (!entry) return null
    const bytes = new TextEncoder().encode(entry.value)
    return {
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      ...(this.omitEtag ? {} : this.usePlainEtag ? { etag: entry.etag } : { httpEtag: `"${entry.etag}"` }),
    }
  }

  async put(key: string, value: string, options?: R2PutOptionsLike) {
    const existing = this.items.get(key)
    // Like R2: conditions take the bare ETag and refuse a quoted one.
    if (options?.onlyIf?.etagMatches?.startsWith('"')) throw new Error("Conditional ETag should not be wrapped in quotes")
    if (options?.onlyIf?.etagMatches && existing?.etag !== options.onlyIf.etagMatches) return null
    if (options?.onlyIf?.etagDoesNotMatch === "*" && existing) return null
    this.version += 1
    const etag = `v${this.version}`
    this.items.set(key, { value, etag })
    return { key, etag }
  }

  async list(options?: { prefix?: string; cursor?: string }) {
    const prefix = options?.prefix ?? ""
    const keys = [...this.items.keys()].filter((key) => key.startsWith(prefix)).sort()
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

describe("r2BlobContainer", () => {
  it("reads, writes with conditional ETags, handles missing objects, and paginates list", async () => {
    const bucket = new MemoryR2Bucket()
    const blobs = r2BlobContainer(bucket)

    expect(await blobs.get("missing.json")).toBeNull()

    await blobs.put("a/1.json", '{"n":1}', { ifNoneMatch: "*" })
    await expect(blobs.put("a/1.json", '{"n":2}', { ifNoneMatch: "*" })).rejects.toBeInstanceOf(PreconditionFailedError)

    const first = await blobs.get("a/1.json")
    expect(first?.etag).toBe('"v1"')
    expect(new TextDecoder().decode(first!.body)).toBe('{"n":1}')

    await blobs.put("a/1.json", '{"n":2}', { ifMatch: first!.etag! })
    await expect(blobs.put("a/1.json", '{"n":3}', { ifMatch: first!.etag! })).rejects.toBeInstanceOf(PreconditionFailedError)

    bucket.usePlainEtag = true
    expect((await blobs.get("a/1.json"))?.etag).toBe("v2")
    bucket.omitEtag = true
    expect((await blobs.get("a/1.json"))?.etag).toBeNull()

    await blobs.put("a/2.json", "{}")
    await blobs.put("a/3.json", "{}")
    await blobs.put("b/1.json", "{}")
    expect(await blobs.list("a/")).toEqual(["a/1.json", "a/2.json", "a/3.json"])
    const listCalls = vi.spyOn(bucket, "list")
    expect(await blobs.list("a/", 1)).toEqual(["a/1.json"])
    expect(listCalls).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["strong", (etag: string) => etag],
    // Cloudflare weakens a strong ETag when it compresses the answer on its way out.
    ["weak", (etag: string) => `W/${etag}`],
  ])("takes back its own ETag in the %s form, and refuses it once the object has changed", async (_form, asReceived) => {
    const blobs = r2BlobContainer(new MemoryR2Bucket())
    await blobs.put("a/1.json", '{"n":1}')
    const ifMatch = asReceived((await blobs.get("a/1.json"))!.etag!)

    await blobs.put("a/1.json", '{"n":2}', { ifMatch })
    await expect(blobs.put("a/1.json", '{"n":3}', { ifMatch })).rejects.toBeInstanceOf(PreconditionFailedError)
    expect(new TextDecoder().decode((await blobs.get("a/1.json"))!.body)).toBe('{"n":2}')
  })
})
