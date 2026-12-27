import { createHash, createHmac } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { AGENT_REPOS } from "../agent-repos"
import { DEFAULT_LIMITS, EventLog, signatureMatches, type SqlLike } from "../event-log"
import { AgentEventsHandler, createEventRelayWorker, hookQuery, MAX_BODY_BYTES, type EventRelayEnv } from "../worker"

/** Cloudflare's SqlStorage shape over an in-memory SQLite database. */
function memorySql(): SqlLike {
  const db = new DatabaseSync(":memory:")
  return { exec: (query, ...bindings) => db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[] }
}

const BASE = "https://events.example.test"
const ADMIN = "admin-token"
const PULL = "pull-token"
const PULL_SHA = createHash("sha256").update(PULL).digest("hex")

function relay(now?: () => number) {
  const objects = new Map<string, AgentEventsHandler>()
  const env: EventRelayEnv = {
    EVENTS_ADMIN_TOKEN: ADMIN,
    AGENT_EVENTS: {
      idFromName: (name: string) => name,
      get: (id: never) => {
        const name = id as string
        if (!objects.has(name)) {
          const sql = memorySql()
          objects.set(name, new AgentEventsHandler({ storage: { sql } }, now ? new EventLog(sql, now) : undefined))
        }
        return objects.get(name)!
      },
    },
  }
  const worker = createEventRelayWorker()
  const call = (path: string, init: RequestInit = {}, overrides: Partial<EventRelayEnv> = {}) =>
    worker.fetch(new Request(`${BASE}${path}`, init), { ...env, ...overrides })
  const register = (agent: string, body: unknown, token = ADMIN) =>
    call(`/v1/agents/${agent}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
  const pull = (agent: string, query = "", token = PULL) =>
    call(`/v1/events/${agent}${query}`, { headers: { authorization: `Bearer ${token}` } })
  const sources = (agent: string, token = PULL) =>
    call(`/v1/agents/${agent}/sources`, { headers: { authorization: `Bearer ${token}` } })
  return { call, register, pull, sources, objects }
}

function github(body: string, secret: string, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "ping",
      "x-github-delivery": "delivery-1",
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      ...headers,
    },
    body,
  }
}

function appstore(body: string, secret: string): RequestInit {
  return {
    method: "POST",
    headers: { "x-apple-signature": `hmacsha256=${createHmac("sha256", secret).update(body).digest("hex")}` },
    body,
  }
}

describe("event relay", () => {
  it("answers health and refuses unknown routes and methods", async () => {
    const { call } = relay()
    const health = await call("/health")
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true, service: "ouro-event-relay" })
    expect((await call("/")).status).toBe(404)
    expect((await call("/v2/agents/a")).status).toBe(404)
    expect((await call("/v1/hooks/a/gitlab", { method: "POST" })).status).toBe(404)
    expect((await call("/v1/agents/a", { method: "POST" })).status).toBe(405)
    expect((await call("/v1/hooks/a/github")).status).toBe(405)
    expect((await call("/v1/events/a", { method: "POST" })).status).toBe(405)
    expect((await call("/v1/hooks/Bad_Name/github", { method: "POST" })).status).toBe(404)
    expect((await call("/v1/events/-bad")).status).toBe(404)
    expect((await call("/v1/agents/a/sources", { method: "PUT" })).status).toBe(405)
    expect((await call("/v1/agents/-bad/sources")).status).toBe(404)
    expect((await call("/v1/agents/a/secrets")).status).toBe(404)
  })

  it("tells an agent which repositories send it GitHub events", async () => {
    const { register, sources } = relay()
    const secrets = { github: "gh" }
    await register("ouroboros", { pull_token_sha256: PULL_SHA, secrets })
    const listed = await sources("ouroboros")
    expect(listed.status).toBe(200)
    expect(AGENT_REPOS.ouroboros).toContain("ourostack/ouroboros")
    expect(await listed.json()).toEqual({ agent: "ouroboros", github: { configured: true, repositories: AGENT_REPOS.ouroboros } })

    // Slugger hears every repository, and the relay doesn't know them all: null, never an empty list.
    await register("slugger", { pull_token_sha256: PULL_SHA, secrets })
    expect(await (await sources("slugger")).json()).toEqual({ agent: "slugger", github: { configured: true, repositories: null } })

    // An agent with no list hears none, even one named after something every object has.
    await register("constructor", { pull_token_sha256: PULL_SHA, secrets: { appstore: "apple" } })
    expect(await (await sources("constructor")).json()).toEqual({ agent: "constructor", github: { configured: false, repositories: [] } })
  })

  it("answers sources only to the agent asking, with its own pull token", async () => {
    const { call, register, sources } = relay()
    const sha = (token: string) => createHash("sha256").update(token).digest("hex")
    await register("ouroboros", { pull_token_sha256: sha("ouroboros-token"), secrets: { github: "gh" } })
    await register("slugger", { pull_token_sha256: sha("slugger-token"), secrets: { github: "gh" } })
    expect((await sources("ouroboros", "ouroboros-token")).status).toBe(200)
    for (const token of ["slugger-token", "wrong", ADMIN]) {
      const refused = await sources("ouroboros", token)
      expect(refused.status).toBe(401)
      expect(await refused.text()).not.toContain("ourostack/")
    }
    expect((await sources("slugger", "ouroboros-token")).status).toBe(401)
    expect((await call("/v1/agents/ouroboros/sources")).status).toBe(401)
    expect((await sources("ghost", "ouroboros-token")).status).toBe(404)
  })

  it("registers agents behind the admin token and returns hook URLs", async () => {
    const { register, call } = relay()
    expect((await register("slugger", { pull_token_sha256: PULL_SHA }, "wrong")).status).toBe(401)
    expect((await call("/v1/agents/slugger", { method: "PUT", body: "{}" })).status).toBe(401)
    const unset = await call("/v1/agents/slugger", { method: "PUT", body: "{}" }, { EVENTS_ADMIN_TOKEN: "" })
    expect(unset.status).toBe(503)
    expect(((await unset.json()) as { error: string }).error).toContain("EVENTS_ADMIN_TOKEN")
    expect((await register("Slugger", {})).status).toBe(400)

    expect((await register("slugger", { secrets: { github: "gh" } })).status).toBe(400)
    expect((await register("slugger", { pull_token_sha256: "nothex" })).status).toBe(400)
    expect((await register("slugger", [])).status).toBe(400)
    expect((await register("slugger", { pull_token_sha256: PULL_SHA, secrets: [] })).status).toBe(400)
    expect((await register("slugger", { pull_token_sha256: PULL_SHA, secrets: { gitlab: "x" } })).status).toBe(400)
    expect((await register("slugger", { pull_token_sha256: PULL_SHA, secrets: { github: "" } })).status).toBe(400)
    expect(
      (await call("/v1/agents/slugger", { method: "PUT", headers: { authorization: `Bearer ${ADMIN}` }, body: "{" })).status,
    ).toBe(400)

    const created = await register("slugger", { pull_token_sha256: PULL_SHA.toUpperCase(), secrets: { github: "gh" } })
    expect(created.status).toBe(200)
    expect(await created.json()).toEqual({
      agent: "slugger",
      created: true,
      configured: ["github"],
      hooks: { github: `${BASE}/v1/hooks/slugger/github`, appstore: `${BASE}/v1/hooks/slugger/appstore`, desk: `${BASE}/v1/hooks/slugger/desk` },
    })
    const updated = await register("slugger", { secrets: { appstore: "apple" } })
    expect(await updated.json()).toMatchObject({ created: false, configured: ["github", "appstore"] })
  })

  it("verifies, dedupes, stores and serves github webhooks", async () => {
    const { register, call, pull } = relay()
    const body = JSON.stringify({ zen: "Keep it logically awesome.", hook_id: 1 })
    expect((await call("/v1/hooks/ghost/github", github(body, "gh"))).status).toBe(404)
    await register("slugger", { pull_token_sha256: PULL_SHA })
    expect((await call("/v1/hooks/slugger/github", github(body, "gh"))).status).toBe(404)
    await register("slugger", { secrets: { github: "gh" } })

    expect((await call("/v1/hooks/slugger/github", github(body, "wrong"))).status).toBe(401)
    expect((await call("/v1/hooks/slugger/github", github(body, "gh", { "x-hub-signature-256": "sha1=abc" }))).status).toBe(401)
    const unsigned = github(body, "gh")
    delete (unsigned.headers as Record<string, string>)["x-hub-signature-256"]
    expect((await call("/v1/hooks/slugger/github", unsigned)).status).toBe(401)
    expect((await call("/v1/hooks/slugger/github", github("payload=%7B%7D", "gh"))).status).toBe(400)

    const accepted = await call("/v1/hooks/slugger/github", github(body, "gh"))
    expect(accepted.status).toBe(202)
    expect(await accepted.json()).toEqual({ accepted: true, seq: 1, id: "delivery-1", type: "ping", duplicate: false })
    const again = await call("/v1/hooks/slugger/github", github(body, "gh"))
    expect(await again.json()).toMatchObject({ duplicate: true })
    const anonymous = github(body, "gh", { "x-github-delivery": "" })
    delete (anonymous.headers as Record<string, string>)["x-github-event"]
    expect(await (await call("/v1/hooks/slugger/github", anonymous)).json()).toMatchObject({ seq: 2, type: "unknown", duplicate: false })

    expect((await pull("ghost")).status).toBe(404)
    expect((await pull("slugger", "", "wrong")).status).toBe(401)
    expect((await pull("slugger", "?wait=51")).status).toBe(400)
    expect((await pull("slugger", "?after=-1")).status).toBe(400)
    expect((await pull("slugger", "?after=1.5")).status).toBe(400)

    const first = (await (await pull("slugger", "?after=")).json()) as { events: { seq: number; id: string; payload: unknown }[]; cursor: number }
    expect(first.cursor).toBe(2)
    expect(first.events[0]).toMatchObject({ seq: 1, id: "delivery-1", source: "github", type: "ping", payload: JSON.parse(body) })
    expect(first.events[1]!.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(typeof (first.events[0] as unknown as { received_at_ms: number }).received_at_ms).toBe("number")

    const acked = (await (await pull("slugger", "?after=2")).json()) as { events: unknown[]; cursor: number }
    expect(acked).toEqual({ events: [], cursor: 2 })
    // Redelivery after the pull is still a duplicate, and seq keeps climbing.
    expect(await (await call("/v1/hooks/slugger/github", github(body, "gh"))).json()).toMatchObject({ duplicate: true })
    expect(await (await call("/v1/hooks/slugger/github", github(body, "gh", { "x-github-delivery": "d2" }))).json()).toMatchObject({ seq: 3 })
  })

  it("serves every event on one issue, dropping only a repeated delivery id", async () => {
    // ouro-ui#6927 on 2026-12-22: opened, labeled, closed and reopened within 77 seconds; here within 60.
    let now = Date.parse("2026-12-22T14:06:11Z")
    const { register, call, pull } = relay(() => now)
    await register("slugger", { pull_token_sha256: PULL_SHA, secrets: { github: "gh" } })
    const actions = ["opened", "labeled", "closed", "reopened"]
    for (const action of actions) {
      const body = JSON.stringify({ action, issue: { number: 6927 }, repository: { full_name: "ourostack/ouro-ui" } })
      const delivery = github(body, "gh", { "x-github-event": "issues", "x-github-delivery": action })
      expect(await (await call("/v1/hooks/slugger/github", delivery)).json()).toMatchObject({ duplicate: false })
      expect(await (await call("/v1/hooks/slugger/github", delivery)).json()).toMatchObject({ duplicate: true })
      now += 15_000
    }
    const { events } = (await (await pull("slugger")).json()) as { events: { type: string; payload: { action: string } }[] }
    expect(events.map((event) => `${event.type} ${event.payload.action}`)).toEqual(actions.map((action) => `issues ${action}`))
  })

  it("verifies App Store Connect webhooks with x-apple-signature", async () => {
    // Apple's documented example: HMAC-SHA256 of "Hello, World!" with "This is my secret".
    const headers = new Headers({ "x-apple-signature": "hmacsha256=7f062172b01cb00b53ca068614674a3d982a34062a0f5d37687d5e3377e54657" })
    expect(signatureMatches("appstore", "This is my secret", new TextEncoder().encode("Hello, World!"), headers)).toBe(true)

    const { register, call, pull } = relay()
    await register("slugger", { pull_token_sha256: PULL_SHA, secrets: { appstore: "apple" } })
    const body = JSON.stringify({ data: { type: "appStoreVersionAppVersionStateUpdated", id: "7c813492", attributes: { newValue: "READY_FOR_REVIEW" } } })
    expect((await call("/v1/hooks/slugger/appstore", appstore(body, "nope"))).status).toBe(401)
    expect(await (await call("/v1/hooks/slugger/appstore", appstore(body, "apple"))).json()).toMatchObject({
      seq: 1,
      id: "7c813492",
      type: "appStoreVersionAppVersionStateUpdated",
    })
    expect(await (await call("/v1/hooks/slugger/appstore", appstore(body, "apple"))).json()).toMatchObject({ duplicate: true })
    expect(await (await call("/v1/hooks/slugger/appstore", appstore("[]", "apple"))).json()).toMatchObject({ seq: 2, type: "unknown" })
    const withApp = JSON.stringify({ data: { type: "webhookPingCreated", id: "ping-1" } })
    expect((await call("/v1/hooks/slugger/appstore?app=Anyhoo", appstore(withApp, "apple"))).status).toBe(202)
    const pulled = (await (await pull("slugger")).json()) as { events: { source: string; query: Record<string, string> }[] }
    expect(pulled.events.map((event) => event.source)).toEqual(["appstore", "appstore", "appstore"])
    expect(pulled.events.map((event) => event.query)).toEqual([{}, {}, { app: "Anyhoo" }])
  })

  it("takes my.ouro.bot's news, whose type is a sentence", async () => {
    const { register, call, pull } = relay()
    await register("slugger", { pull_token_sha256: PULL_SHA, secrets: { desk: "news" } })
    const body = JSON.stringify({ what: "people", number: 3 })
    const sent = (secret: string): RequestInit => ({
      method: "POST",
      headers: {
        "x-desk-event": "3 people have signed up",
        "x-desk-delivery": "people-3",
        "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      },
      body,
    })
    expect((await call("/v1/hooks/slugger/desk", sent("nope"))).status).toBe(401)
    expect(await (await call("/v1/hooks/slugger/desk", sent("news"))).json()).toMatchObject({ type: "3 people have signed up", duplicate: false })
    expect(await (await call("/v1/hooks/slugger/desk", sent("news"))).json()).toMatchObject({ duplicate: true })
    const pulled = (await (await pull("slugger")).json()) as { events: unknown[] }
    expect(pulled.events).toMatchObject([{ source: "desk", id: "people-3", payload: { what: "people", number: 3 } }])
  })

  it("keeps at most 8 hook query parameters, each cut to 64 characters", () => {
    const long = "k".repeat(70)
    const url = new URL(`${BASE}/v1/hooks/a/appstore?app=Anyhoo&app=Other&constructor=1&${long}=${long}&c=3&d=4&e=5&f=6&g=7&h=8`)
    const query = hookQuery(url)
    expect(Object.keys(query)).toHaveLength(8)
    expect(query).toMatchObject({ app: "Anyhoo", constructor: "1", ["k".repeat(64)]: "k".repeat(64), g: "7" })
    expect(query.h).toBeUndefined()
  })

  it("refuses bodies over 1 MiB", async () => {
    const { register, call } = relay()
    await register("slugger", { pull_token_sha256: PULL_SHA, secrets: { github: "gh" } })
    const big = "x".repeat(MAX_BODY_BYTES + 1)
    expect((await call("/v1/hooks/slugger/github", github(big, "gh"))).status).toBe(413)
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big))
        controller.close()
      },
    })
    const streamed = await call("/v1/hooks/slugger/github", { method: "POST", body: stream, duplex: "half" } as RequestInit)
    expect(streamed.status).toBe(413)
    const declared = await call("/v1/hooks/slugger/github", { method: "POST", headers: { "content-length": String(MAX_BODY_BYTES + 1) }, body: "{}" })
    expect(declared.status).toBe(413)
  })

  it("holds a pull open until an event arrives or the wait ends", async () => {
    const { register, call, pull, objects } = relay()
    await register("slugger", { pull_token_sha256: PULL_SHA, secrets: { github: "gh" } })
    const started = Date.now()
    const empty = (await (await pull("slugger", "?wait=1")).json()) as { events: unknown[]; cursor: number }
    expect(empty).toEqual({ events: [], cursor: 0 })
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)

    const waiting = pull("slugger", "?wait=50")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(objects.get("slugger")!.log.waiting).toBe(1)
    await call("/v1/hooks/slugger/github", github("{}", "gh"))
    const woken = (await (await waiting).json()) as { events: unknown[]; cursor: number }
    expect(woken.cursor).toBe(1)
    expect(objects.get("slugger")!.log.waiting).toBe(0)
  })

  it("serves a reader that was away every event another reader already took", async () => {
    const { register, call, pull } = relay()
    await register("slugger", { pull_token_sha256: PULL_SHA, secrets: { github: "gh" } })
    const deliver = (id: string) => call("/v1/hooks/slugger/github", github("{}", "gh", { "x-github-delivery": id }))
    const ids = async (after: number) =>
      ((await (await pull("slugger", `?after=${after}`)).json()) as { events: { id: string }[] }).events.map((event) => event.id)
    await deliver("a")
    expect(await ids(0)).toEqual(["a"]) // Both readers have "a"; then one goes away.
    await deliver("b")
    expect(await ids(1)).toEqual(["b"])
    await deliver("c")
    expect(await ids(2)).toEqual(["c"])
    expect(await ids(3)).toEqual([])
    expect(await ids(1)).toEqual(["b", "c"])
    expect(await ids(0)).toEqual(["a", "b", "c"]) // A reader with no cursor gets all that is kept.
  })

  it("keeps an App Store event through a flood of GitHub's, and a returning reader can count what it missed", async () => {
    const log = new EventLog(memorySql(), () => 1, { ...DEFAULT_LIMITS, maxEvents: 10_000 })
    log.register({ pullTokenSha256: PULL_SHA, secrets: { github: "gh", appstore: "as" } })
    const body = new TextEncoder().encode(JSON.stringify({ data: { type: "appStoreVersionAppVersionStateUpdated", id: "apple" } }))
    const github = new Headers({ "x-hub-signature-256": `sha256=${createHmac("sha256", "gh").update(body).digest("hex")}` })
    const apple = new Headers({ "x-apple-signature": `hmacsha256=${createHmac("sha256", "as").update(body).digest("hex")}` })
    log.accept({ source: "github", body, headers: github })
    let after = (await log.pull(0, 0)).cursor // The reader goes away here.
    for (let i = 0; i < 20; i++) log.accept({ source: "github", body, headers: github })
    log.accept({ source: "appstore", body, headers: apple })
    for (let i = 0; i < 10_005; i++) log.accept({ source: "github", body, headers: github })

    const heard: string[] = []
    let missed = 0
    for (;;) {
      const { events, cursor } = await log.pull(after, 0)
      if (events.length === 0) break
      missed += cursor - after - events.length
      heard.push(...events.map((event) => event.source))
      after = cursor
    }
    expect(heard.filter((source) => source === "appstore")).toHaveLength(1)
    expect(heard).toHaveLength(10_001)
    expect(missed).toBe(25)
  })

  it("finds old events and repeated ids without reading the whole log", () => {
    const sql = memorySql()
    new EventLog(sql)
    const plan = (query: string) => [...sql.exec(`EXPLAIN QUERY PLAN ${query}`)].map((row) => String(row.detail)).join()
    expect(plan("DELETE FROM events WHERE received_at_ms < 1")).toMatch(/USING .*INDEX/)
    expect(plan("SELECT 1 FROM events WHERE id = 'a' AND source = 'github'")).toMatch(/USING .*INDEX/)
  })

  it("keeps at most the newest events for at most the retention window", async () => {
    let now = 1_000
    const log = new EventLog(memorySql(), () => now, { maxEvents: 3, maxAgeMs: 100, maxPullBytes: 10 })
    log.register({ pullTokenSha256: PULL_SHA, secrets: { github: "gh" } })
    const deliver = (id: string, body = "{}") =>
      log.accept({
        source: "github",
        body: new TextEncoder().encode(body),
        headers: new Headers({
          "x-github-delivery": id,
          "x-hub-signature-256": `sha256=${createHmac("sha256", "gh").update(body).digest("hex")}`,
        }),
      })
    for (const id of ["a", "b", "c", "d"]) deliver(id)
    expect((await log.pull(0, 0)).events.map((event) => event.id)).toEqual(["b", "c", "d"])
    expect((await log.pull(2, 0)).events.map((event) => event.id)).toEqual(["c", "d"])
    expect((await log.pull(3, 0)).events.map((event) => event.id)).toEqual(["d"])
    now += 101
    expect(deliver("a").duplicate).toBe(false)
    // One pull stops at its byte budget; a payload bigger than the budget still comes through on its own.
    deliver("big", JSON.stringify({ text: "x".repeat(50) }))
    expect((await log.pull(0, 0)).events.map((event) => event.id)).toEqual(["a"])
    expect((await log.pull(5, 0)).events.map((event) => event.id)).toEqual(["big"])
    expect(log.pullTokenMatches(PULL)).toBe(true)
    expect(DEFAULT_LIMITS).toMatchObject({ maxEvents: 300_000, maxAgeMs: 14 * 24 * 60 * 60 * 1000 })
  })

  it("rejects pull tokens for an unregistered log and reports unexpected failures as 500", async () => {
    expect(new EventLog(memorySql()).pullTokenMatches(PULL)).toBe(false)
    const broken = new AgentEventsHandler({ storage: { sql: memorySql() } }, {
      registered: true,
      pullTokenMatches: () => {
        throw "boom"
      },
    } as unknown as EventLog)
    const response = await broken.fetch(new Request(`${BASE}/v1/events/slugger`))
    expect(response.status).toBe(500)
    const { call } = relay()
    const failing = await call("/v1/events/slugger", {}, {
      AGENT_EVENTS: {
        idFromName: () => "x",
        get: () => ({
          fetch: async () => {
            throw new Error("object unavailable")
          },
        }),
      },
    })
    expect(failing.status).toBe(500)
  })
})
