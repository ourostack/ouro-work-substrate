import { PreconditionFailedError, type BlobContainer } from "../azure"

/** An in-memory Blob container with ETags, enough to exercise conditional writes. */
export class MemoryBlobs implements BlobContainer {
  readonly blobs = new Map<string, { body: string; etag: string }>()
  private version = 0
  failPutsMatching?: RegExp
  conflictsLeft = 0

  async get(name: string) {
    const blob = this.blobs.get(name)
    return blob ? { body: new TextEncoder().encode(blob.body), etag: blob.etag } : null
  }

  async put(name: string, body: string, conditions: { ifMatch?: string; ifNoneMatch?: string } = {}) {
    if (this.failPutsMatching?.test(name)) throw new Error(`write to ${name} failed`)
    const existing = this.blobs.get(name)
    if (this.conflictsLeft > 0) {
      this.conflictsLeft -= 1
      throw new PreconditionFailedError("raced")
    }
    if (conditions.ifMatch && existing?.etag !== conditions.ifMatch) throw new PreconditionFailedError("etag")
    if (conditions.ifNoneMatch === "*" && existing) throw new PreconditionFailedError("exists")
    this.version += 1
    this.blobs.set(name, { body, etag: `"${this.version}"` })
  }

  async list(prefix: string, limit = Infinity) {
    return this.names(prefix).slice(0, limit)
  }

  json<T>(name: string): T {
    return JSON.parse(this.blobs.get(name)!.body) as T
  }

  names(prefix = ""): string[] {
    return [...this.blobs.keys()].filter((name) => name.startsWith(prefix)).sort()
  }
}
