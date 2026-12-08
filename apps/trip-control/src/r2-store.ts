// Cloudflare R2 backing for TripLedgerStore, replacing AzureBlobTripLedgerStore with zero Azure dependencies.
import {
  emptyTripLedgerRegistry,
  ensureAgentTripLedger,
  tripLedgerRegistryRevision,
  type EncryptedPayload,
  type TripLedgerRegistry,
} from "@ouro.bot/work-protocol"
import {
  TripNotFoundError,
  type EnsureLedgerInput,
  type EnsureLedgerResult,
  type GetTripResult,
  type ListTripsResult,
  type TripLedgerStore,
  type UpsertTripInput,
} from "./store"

export interface TripR2ObjectLike {
  text(): Promise<string>
  httpEtag?: string
  etag?: string
}

export interface TripR2ListResultLike {
  objects: Array<{ key: string }>
  truncated: boolean
  cursor?: string
}

export interface TripR2BucketLike {
  get(key: string): Promise<TripR2ObjectLike | null>
  put(
    key: string,
    value: string,
    options?: {
      httpMetadata?: { contentType?: string }
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string }
    },
  ): Promise<unknown | null>
  list(options?: { prefix?: string; cursor?: string }): Promise<TripR2ListResultLike>
}

const REGISTRY_KEY = "registry/trip-ledgers.json"
const TRIPS_PREFIX = "trips/"

export class R2TripLedgerStore implements TripLedgerStore {
  constructor(private readonly bucket: TripR2BucketLike) {}

  private async readRegistryWithEtag(): Promise<{ registry: TripLedgerRegistry; etag?: string }> {
    const object = await this.bucket.get(REGISTRY_KEY)
    if (!object) return { registry: emptyTripLedgerRegistry() }
    const registry = JSON.parse(await object.text()) as TripLedgerRegistry
    const etag = object.httpEtag ?? object.etag
    return { registry, ...(etag ? { etag } : {}) }
  }

  async readRegistry(): Promise<{ registry: TripLedgerRegistry; revision: string }> {
    const { registry } = await this.readRegistryWithEtag()
    return { registry, revision: tripLedgerRegistryRevision(registry) }
  }

  async ensureLedger(input: EnsureLedgerInput): Promise<EnsureLedgerResult> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = await this.readRegistryWithEtag()
      const updated = ensureAgentTripLedger(existing.registry, {
        agentId: input.agentId,
        label: input.label,
      })
      if (!updated.added) {
        return {
          ledger: updated.ledger,
          added: false,
          registryRevision: tripLedgerRegistryRevision(updated.registry),
        }
      }
      const payload = `${JSON.stringify(updated.registry, null, 2)}\n`
      const written = await this.bucket.put(REGISTRY_KEY, payload, {
        httpMetadata: { contentType: "application/json" },
        onlyIf: existing.etag ? { etagMatches: existing.etag } : { etagDoesNotMatch: "*" },
      })
      if (written !== null) {
        return {
          ledger: updated.ledger,
          added: true,
          generatedPrivateKeyPem: updated.generatedPrivateKeyPem,
          registryRevision: tripLedgerRegistryRevision(updated.registry),
        }
      }
    }
    throw new Error("trip ledger registry update failed after retries")
  }

  async upsertTrip(input: UpsertTripInput): Promise<{ revision: string }> {
    await this.bucket.put(`${TRIPS_PREFIX}${input.agentId}/${input.tripId}.json`, `${JSON.stringify(input.payload, null, 2)}\n`, {
      httpMetadata: { contentType: "application/json" },
    })
    return { revision: input.payload.keyId }
  }

  async getTrip(input: { agentId: string; tripId: string }): Promise<GetTripResult> {
    const object = await this.bucket.get(`${TRIPS_PREFIX}${input.agentId}/${input.tripId}.json`)
    if (!object) throw new TripNotFoundError(input)
    return { payload: JSON.parse(await object.text()) as EncryptedPayload }
  }

  async listTrips(input: { agentId: string }): Promise<ListTripsResult> {
    const prefix = `${TRIPS_PREFIX}${input.agentId}/`
    const tripIds: string[] = []
    let cursor: string | undefined
    do {
      const page = await this.bucket.list({ prefix, ...(cursor ? { cursor } : {}) })
      for (const entry of page.objects) {
        if (!entry.key.endsWith(".json")) continue
        const stem = entry.key.slice(prefix.length, -".json".length)
        if (stem) tripIds.push(stem)
      }
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    return { agentId: input.agentId, tripIds: tripIds.sort() }
  }
}
