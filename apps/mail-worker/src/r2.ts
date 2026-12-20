// Cloudflare R2 adapter for BlobContainer, plus a dual-read migration wrapper that reads R2 first and falls back to
// Azure Blob Storage during the zero-downtime cutover from Azure to R2.
import { PreconditionFailedError, type BlobContainer, type BlobObject } from "./azure"

export interface R2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>
  httpEtag?: string
  etag?: string
}

export interface R2ListResultLike {
  objects: Array<{ key: string }>
  truncated: boolean
  cursor?: string
}

export interface R2PutOptionsLike {
  httpMetadata?: { contentType?: string }
  onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string }
}

/** Structural subset of Cloudflare's R2Bucket binding so tests can run without @cloudflare/workers-types. */
export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>
  put(key: string, value: string, options?: R2PutOptionsLike): Promise<unknown | null>
  list(options?: { prefix?: string; cursor?: string }): Promise<R2ListResultLike>
}

export function r2BlobContainer(bucket: R2BucketLike): BlobContainer {
  return {
    async get(name: string): Promise<BlobObject | null> {
      const object = await bucket.get(name)
      if (!object) return null
      return {
        body: new Uint8Array(await object.arrayBuffer()),
        etag: object.httpEtag ?? object.etag ?? null,
      }
    },
    async put(name: string, body: string, conditions = {}): Promise<void> {
      // get() hands out the quoted HTTP ETag; R2's conditions take it bare.
      const onlyIf = conditions.ifMatch
        ? { etagMatches: conditions.ifMatch.replace(/^"(.*)"$/, "$1") }
        : conditions.ifNoneMatch
          ? { etagDoesNotMatch: conditions.ifNoneMatch }
          : undefined
      const written = await bucket.put(name, body, {
        httpMetadata: { contentType: "application/json" },
        ...(onlyIf ? { onlyIf } : {}),
      })
      if (written === null) {
        throw new PreconditionFailedError(`R2 object ${name} changed underneath this write`)
      }
    },
    async list(prefix: string, limit = Infinity): Promise<string[]> {
      const names: string[] = []
      let cursor: string | undefined
      do {
        const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) })
        for (const entry of page.objects) names.push(entry.key)
        cursor = page.truncated ? page.cursor : undefined
      } while (cursor && names.length < limit)
      return names.slice(0, limit)
    },
  }
}

/**
 * Dual-read container for Azure Blob -> Cloudflare R2 migration: writes always land in `primary` (R2); reads check
 * `primary` first and fall back to `fallback` (Azure Blob). A fallback hit strips the Azure ETag (`etag: null`) so an
 * optimistic registry update seeds R2 cleanly with `ifNoneMatch: "*"`.
 */
export function dualReadBlobContainer(input: { primary: BlobContainer; fallback: BlobContainer }): BlobContainer {
  return {
    async get(name: string): Promise<BlobObject | null> {
      const hit = await input.primary.get(name)
      if (hit) return hit
      const legacy = await input.fallback.get(name)
      return legacy ? { body: legacy.body, etag: null } : null
    },
    async put(name, body, conditions) {
      await input.primary.put(name, body, conditions)
    },
    async list(prefix: string, limit = Infinity): Promise<string[]> {
      const [primaryNames, fallbackNames] = await Promise.all([input.primary.list(prefix, limit), input.fallback.list(prefix, limit)])
      return [...new Set([...primaryNames, ...fallbackNames])].sort().slice(0, limit)
    },
  }
}
