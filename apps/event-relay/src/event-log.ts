// One agent's event log, kept in its Durable Object's SQLite storage. Webhooks append; the agent's daemon on
// each of its Macs pulls from a cursor of its own. A pull deletes nothing another Mac may still need: only age and count do.
import { createHash, createHmac, timingSafeEqual } from "node:crypto"

/** The part of Cloudflare's `SqlStorage` this log uses. */
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): Iterable<Record<string, unknown>>
}

export const EVENT_SOURCES = ["github", "appstore", "desk"] as const
export type EventSource = (typeof EVENT_SOURCES)[number]

export interface RelayedEvent {
  seq: number
  id: string
  source: EventSource
  type: string
  received_at_ms: number
  /** The hook URL's query parameters, such as `{"app": "Anyhoo"}`, so one source can feed several hooks. */
  query: Record<string, string>
  payload: unknown
}

export interface EventLogLimits {
  /** Most of the newest events GitHub's may be among to be kept. App Store events, a few a day, go only by age. */
  maxEvents: number
  /** Oldest event kept, in milliseconds. A delivery id is a duplicate while its event is kept. */
  maxAgeMs: number
  /** Payload bytes one pull returns before it stops (it always returns at least one event). */
  maxPullBytes: number
}

export const DEFAULT_LIMITS: EventLogLimits = {
  // 9 days or more of Slugger's events in December 2026 (up to 32,000 a day, 14 KB each): 4.5 GB of the 10 GB a Durable Object holds.
  maxEvents: 300_000,
  maxAgeMs: 14 * 24 * 60 * 60 * 1000,
  maxPullBytes: 8 * 1024 * 1024,
}

export class RelayError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export interface Registration {
  pullTokenSha256?: string
  secrets: Partial<Record<EventSource, string>>
}

export interface IncomingHook {
  source: EventSource
  body: Uint8Array
  headers: Headers
  query?: Record<string, string>
}

export interface AcceptedHook {
  seq: number
  id: string
  type: string
  duplicate: boolean
}

function sha256(value: string | Uint8Array): Buffer {
  return createHash("sha256").update(value).digest()
}

/** Compares two strings in constant time (over their SHA-256, so lengths may differ). */
export function sameSecret(given: string, expected: string): boolean {
  return timingSafeEqual(sha256(given), sha256(expected))
}

function hmacHex(secret: string, body: Uint8Array): string {
  return createHmac("sha256", secret).update(body).digest("hex")
}

/** The signature header each source sends, and the prefix before its hex HMAC-SHA256 of the raw body. */
const SIGNATURES: Record<EventSource, { header: string; prefix: string }> = {
  // https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
  github: { header: "x-hub-signature-256", prefix: "sha256=" },
  // https://developer.apple.com/documentation/appstoreconnectapi/configuring-webhook-notifications
  appstore: { header: "x-apple-signature", prefix: "hmacsha256=" },
  // https://github.com/ourostack/desk/blob/main/hosted/open/src/news.js
  desk: { header: "x-hub-signature-256", prefix: "sha256=" },
}

export function signatureMatches(source: EventSource, secret: string, body: Uint8Array, headers: Headers): boolean {
  const { header, prefix } = SIGNATURES[source]
  const given = headers.get(header)?.trim() ?? ""
  if (!given.toLowerCase().startsWith(prefix)) return false
  return sameSecret(given.slice(prefix.length).toLowerCase(), hmacHex(secret, body))
}

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body))
  } catch {
    throw new RelayError(400, "the webhook body must be JSON (set the webhook's content type to application/json)")
  }
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : undefined
}

/** The event's type and delivery id (undefined when the source gives none, so it is not deduped). */
function describe(source: EventSource, headers: Headers, payload: unknown): { type: string; id: string | undefined } {
  if (source !== "appstore") {
    return {
      type: nonEmpty(headers.get(`x-${source}-event`)) ?? "unknown",
      id: nonEmpty(headers.get(`x-${source}-delivery`)),
    }
  }
  const data = field(payload, "data")
  return { type: nonEmpty(field(data, "type")) ?? "unknown", id: nonEmpty(field(data, "id")) }
}

export class EventLog {
  private readonly waiters = new Set<() => void>()

  constructor(
    private readonly sql: SqlLike,
    private readonly now: () => number = Date.now,
    private readonly limits: EventLogLimits = DEFAULT_LIMITS,
  ) {
    sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
    sql.exec(
      "CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL, source TEXT NOT NULL, type TEXT NOT NULL, received_at_ms INTEGER NOT NULL, query TEXT NOT NULL, payload TEXT NOT NULL)",
    )
    sql.exec("DROP TABLE IF EXISTS seen") // Delivery ids, from when a pull deleted events; the kept events hold them now.
    sql.exec("CREATE INDEX IF NOT EXISTS events_by_age ON events (received_at_ms)")
    sql.exec("CREATE INDEX IF NOT EXISTS events_by_id ON events (id, source)")
  }

  private meta(key: string): string | undefined {
    const [row] = this.sql.exec("SELECT v FROM meta WHERE k = ?", key)
    return row ? String(row.v) : undefined
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", key, value)
  }

  get registered(): boolean {
    return this.meta("pull_token_sha256") !== undefined
  }

  configuredSources(): EventSource[] {
    return EVENT_SOURCES.filter((source) => this.meta(`secret_${source}`) !== undefined)
  }

  /** Creates or updates the agent. Returns whether it was new. */
  register(registration: Registration): boolean {
    const created = !this.registered
    if (created && !registration.pullTokenSha256) {
      throw new RelayError(400, "a new agent needs pull_token_sha256 (the hex SHA-256 of its pull token)")
    }
    if (registration.pullTokenSha256) this.setMeta("pull_token_sha256", registration.pullTokenSha256)
    for (const source of EVENT_SOURCES) {
      const secret = registration.secrets[source]
      if (secret !== undefined) this.setMeta(`secret_${source}`, secret)
    }
    return created
  }

  /** Checks a pull token against the stored SHA-256 in constant time. */
  pullTokenMatches(token: string): boolean {
    const stored = this.meta("pull_token_sha256")
    if (!stored) return false
    return timingSafeEqual(sha256(token), Buffer.from(stored, "hex"))
  }

  /** Verifies and stores one webhook delivery. */
  accept(hook: IncomingHook): AcceptedHook {
    const secret = this.registered ? this.meta(`secret_${hook.source}`) : undefined
    if (secret === undefined) throw new RelayError(404, `this agent takes no ${hook.source} webhooks`)
    if (!signatureMatches(hook.source, secret, hook.body, hook.headers)) {
      throw new RelayError(401, `the ${hook.source} signature does not match this agent's secret`)
    }
    const payload = parseJson(hook.body)
    const { type, id: deliveryId } = describe(hook.source, hook.headers, payload)
    const now = this.now()
    this.prune(now)
    if (deliveryId !== undefined) {
      const [kept] = this.sql.exec("SELECT 1 FROM events WHERE id = ? AND source = ?", deliveryId, hook.source)
      if (kept) return { seq: 0, id: deliveryId, type, duplicate: true }
    }
    const seq = Number(this.meta("next_seq") ?? "1")
    this.setMeta("next_seq", String(seq + 1))
    const id = deliveryId ?? crypto.randomUUID()
    this.sql.exec(
      "INSERT INTO events (seq, id, source, type, received_at_ms, query, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
      seq,
      id,
      hook.source,
      type,
      now,
      JSON.stringify(hook.query ?? {}),
      JSON.stringify(payload),
    )
    this.sql.exec("DELETE FROM events WHERE seq <= ? AND source = 'github'", seq - this.limits.maxEvents)
    for (const wake of [...this.waiters]) wake()
    return { seq, id, type, duplicate: false }
  }

  private prune(now: number): void {
    this.sql.exec("DELETE FROM events WHERE received_at_ms < ?", now - this.limits.maxAgeMs)
  }

  /** Returns the events after `after`, holding up to `waitMs` for one to arrive. */
  async pull(after: number, waitMs: number): Promise<{ events: RelayedEvent[]; cursor: number }> {
    this.prune(this.now())
    let events = this.list(after)
    if (events.length === 0 && waitMs > 0) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          this.waiters.delete(wake)
          resolve()
        }
        const timer = setTimeout(wake, waitMs)
        this.waiters.add(wake)
      })
      events = this.list(after)
    }
    const cursor = events.length > 0 ? events[events.length - 1]!.seq : after
    return { events, cursor }
  }

  private list(after: number): RelayedEvent[] {
    // Read row by row, so a long log is never in memory whole.
    const rows = this.sql.exec("SELECT seq, id, source, type, received_at_ms, query, payload FROM events WHERE seq > ? ORDER BY seq LIMIT 1000", after)
    const events: RelayedEvent[] = []
    let bytes = 0
    for (const row of rows) {
      const payload = String(row.payload)
      if (events.length > 0 && bytes + payload.length > this.limits.maxPullBytes) break
      bytes += payload.length
      events.push({
        seq: Number(row.seq),
        id: String(row.id),
        source: row.source as EventSource,
        type: String(row.type),
        received_at_ms: Number(row.received_at_ms),
        query: JSON.parse(String(row.query)) as Record<string, string>,
        payload: JSON.parse(payload),
      })
    }
    return events
  }

  get waiting(): number {
    return this.waiters.size
  }
}
