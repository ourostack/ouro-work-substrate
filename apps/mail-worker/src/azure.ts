// Azure over plain fetch: an Entra client-credentials token source, Blob Storage reads and writes, and one ARM call.
// The Worker has no managed identity, so it signs in as the `ouro-mail-worker` app registration (docs/operations.md).

export type Fetch = typeof fetch

export interface TokenSource {
  token(scope: string): Promise<string>
}

export function clientSecretTokenSource(input: {
  tenantId: string
  clientId: string
  clientSecret: string
  fetch?: Fetch
  now?: () => number
}): TokenSource {
  const fetchImpl = input.fetch ?? fetch
  const now = input.now ?? Date.now
  const cache = new Map<string, { token: string; expiresAt: number }>()
  return {
    async token(scope) {
      const cached = cache.get(scope)
      if (cached && cached.expiresAt > now()) return cached.token
      const response = await fetchImpl(`https://login.microsoftonline.com/${encodeURIComponent(input.tenantId)}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: input.clientId,
          client_secret: input.clientSecret,
          scope,
        }),
      })
      const body = await response.json().catch(() => ({})) as { access_token?: string; expires_in?: number; error?: string }
      if (!response.ok || !body.access_token) {
        throw new Error(`Azure sign-in for ${scope} failed: ${body.error ?? `HTTP ${response.status}`}`)
      }
      // Refresh five minutes early so a token never expires mid-request.
      cache.set(scope, { token: body.access_token, expiresAt: now() + ((body.expires_in ?? 3600) - 300) * 1000 })
      return body.access_token
    },
  }
}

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

function unescapeXml(value: string): string {
  return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&")
}

const STORAGE_SCOPE = "https://storage.azure.com/.default"

export function azureBlobContainer(input: { accountUrl: string; container: string; tokens: TokenSource; fetch?: Fetch }): BlobContainer {
  const fetchImpl = input.fetch ?? fetch
  const base = `${input.accountUrl.replace(/\/+$/, "")}/${encodeURIComponent(input.container)}`
  const url = (name: string) => `${base}/${name.split("/").map(encodeURIComponent).join("/")}`
  const headers = async (extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${await input.tokens.token(STORAGE_SCOPE)}`,
    "x-ms-version": "2023-11-03",
    ...extra,
  })
  return {
    async get(name) {
      const response = await fetchImpl(url(name), { headers: await headers() })
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`Blob read ${name} failed: HTTP ${response.status}`)
      return { body: new Uint8Array(await response.arrayBuffer()), etag: response.headers.get("etag") }
    },
    async put(name, body, conditions = {}) {
      const response = await fetchImpl(url(name), {
        method: "PUT",
        headers: await headers({
          "x-ms-blob-type": "BlockBlob",
          "content-type": "application/json",
          ...(conditions.ifMatch ? { "if-match": conditions.ifMatch } : {}),
          ...(conditions.ifNoneMatch ? { "if-none-match": conditions.ifNoneMatch } : {}),
        }),
        body,
      })
      if (response.status === 412 || response.status === 409) throw new PreconditionFailedError(`Blob ${name} changed underneath this write`)
      if (!response.ok) throw new Error(`Blob write ${name} failed: HTTP ${response.status}`)
    },
    async list(prefix, limit = Infinity) {
      const names: string[] = []
      let marker = ""
      do {
        const query = new URLSearchParams({ restype: "container", comp: "list", prefix, ...(marker ? { marker } : {}) })
        const response = await fetchImpl(`${base}?${query}`, { headers: await headers() })
        if (!response.ok) throw new Error(`Blob list ${prefix} failed: HTTP ${response.status}`)
        const xml = await response.text()
        for (const match of xml.matchAll(/<Name>([^<]*)<\/Name>/g)) names.push(unescapeXml(match[1]!))
        marker = xml.match(/<NextMarker>([^<]*)<\/NextMarker>/)?.[1] ?? ""
      } while (marker && names.length < limit)
      return names.slice(0, limit)
    },
  }
}

export function jsonBlob(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

export async function readJsonBlob<T>(container: BlobContainer, name: string): Promise<{ value: T; etag: string | null } | null> {
  const blob = await container.get(name)
  return blob ? { value: JSON.parse(new TextDecoder().decode(blob.body)) as T, etag: blob.etag } : null
}
