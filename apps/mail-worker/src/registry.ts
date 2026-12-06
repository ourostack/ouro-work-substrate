import type { MailroomRegistry } from "@ouro.bot/work-protocol"
import { PreconditionFailedError, jsonBlob, readJsonBlob, type BlobContainer } from "./azure"

// The public mail registry: mailboxes, source grants and their public keys. Mail control writes it; inbound mail
// reads it fresh on every message, so a rotated key takes effect for the next message.

export interface RegistrySnapshot {
  registry: MailroomRegistry
  revision: string
}

export function emptyRegistry(domain: string): MailroomRegistry {
  return { schemaVersion: 1, domain, mailboxes: [], sourceGrants: [] }
}

export function registryRevision(registry: MailroomRegistry): string {
  return `${registry.mailboxes.length}:${registry.sourceGrants.length}:${new TextEncoder().encode(JSON.stringify(registry)).byteLength}`
}

export class RegistryStore {
  constructor(
    private readonly blobs: BlobContainer,
    private readonly blobName: string,
    private readonly domain: string,
  ) {}

  async read(): Promise<RegistrySnapshot> {
    const stored = await readJsonBlob<MailroomRegistry>(this.blobs, this.blobName)
    const registry = stored?.value ?? emptyRegistry(this.domain)
    return { registry, revision: registryRevision(registry) }
  }

  // Read, change and write with the blob's ETag, retrying when another writer got there first.
  async update<T extends { registry: MailroomRegistry }>(change: (registry: MailroomRegistry) => T): Promise<T & { revision: string }> {
    for (let attempt = 1; ; attempt += 1) {
      const stored = await readJsonBlob<MailroomRegistry>(this.blobs, this.blobName)
      const updated = change(stored?.value ?? emptyRegistry(this.domain))
      try {
        await this.blobs.put(this.blobName, jsonBlob(updated.registry), stored?.etag ? { ifMatch: stored.etag } : { ifNoneMatch: "*" })
        return { ...updated, revision: registryRevision(updated.registry) }
      } catch (error) {
        if (!(error instanceof PreconditionFailedError) || attempt === 3) throw error
      }
    }
  }
}
