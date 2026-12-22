// The mail container the Worker reads and writes (R2 in production, memory in tests).

export class PreconditionFailedError extends Error {}

export interface BlobObject {
  body: Uint8Array
  etag: string | null
}

export interface BlobContainer {
  get(name: string): Promise<BlobObject | null>
  put(name: string, body: string, conditions?: { ifMatch?: string; ifNoneMatch?: string }): Promise<void>
  /** Names under `prefix` in key order; with `limit`, only the first `limit` (pages stop early). */
  list(prefix: string, limit?: number): Promise<string[]>
}

export function jsonBlob(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

export async function readJsonBlob<T>(container: BlobContainer, name: string): Promise<{ value: T; etag: string | null } | null> {
  const blob = await container.get(name)
  return blob ? { value: JSON.parse(new TextDecoder().decode(blob.body)) as T, etag: blob.etag } : null
}
