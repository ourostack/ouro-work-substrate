import { createHmac, generateKeyPairSync } from "node:crypto"
import { describe, expect, it } from "vitest"
import { AGENTS, EVENT_TYPES, wireHooks } from "../appstore-hooks"

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
const env = {
  ASC_API_KEY_ID: "KEY",
  ASC_API_ISSUER_ID: "issuer",
  ASC_API_KEY_P8_BASE64: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
  APPSTORE_HOOK_SECRET: "hook-secret",
  EVENTS_ADMIN_TOKEN: "admin",
}
const version = (id: string, platform: string, versionString: string, appVersionState: string, createdDate: string) =>
  ({ id, attributes: { platform, versionString, appVersionState, createdDate } })

/** App Store Connect and the relay, holding the webhooks made so far. */
function world() {
  const hooks: { id: string; attributes: Record<string, unknown> }[] = []
  const calls: { method: string; url: string; headers: Record<string, string>; body: string }[] = []
  const broken = { states: false }
  const fetcher = (async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    calls.push({ method: init.method, url, headers: init.headers, body: init.body ?? "" })
    if (url.endsWith("/apps?limit=200")) return Response.json({ data: [{ id: "1", attributes: { name: "Tea Time: Brew Better" } }] })
    if (url.includes("/apps/1/webhooks")) return Response.json({ data: hooks })
    if (url.includes("/appStoreVersions")) {
      return Response.json({ data: [
        version("old", "IOS", "1.0", "READY_FOR_DISTRIBUTION", "2026-01-01T00:00:00Z"),
        version("new", "IOS", "1.1", "IN_REVIEW", "2026-02-01T00:00:00Z"),
        version("mac", "MAC_OS", "1.0", "READY_FOR_DISTRIBUTION", "2026-01-01T00:00:00Z"),
      ] })
    }
    if (url.endsWith("/v1/webhooks")) {
      const hook = { id: `h${hooks.length}`, attributes: JSON.parse(init.body!).data.attributes }
      hooks.push(structuredClone(hook))
      return Response.json({ data: hook })
    }
    if (init.method === "PATCH") {
      Object.assign(hooks.find((h) => url.endsWith(`/webhooks/${h.id}`))!.attributes, JSON.parse(init.body!).data.attributes)
    }
    if (broken.states && url.includes("/v1/hooks/")) return new Response("down", { status: 503 })
    return Response.json({})
  }) as unknown as typeof fetch
  return { hooks, calls, fetcher, broken }
}

const sent = (calls: { url: string; body: string }[]) =>
  calls.filter((c) => c.url.includes("/v1/hooks/")).map((c) => JSON.parse(c.body).data.id)

describe("App Store Connect hooks", () => {
  it("hooks every app for every agent, says its state now, and says nothing on the next run", async () => {
    const { hooks, calls, fetcher } = world()
    expect(await wireHooks(env, fetcher)).toEqual({ apps: 1, wired: AGENTS.length })
    expect(hooks.map((h) => h.attributes)).toEqual(AGENTS.map((agent) => ({
      enabled: true,
      eventTypes: EVENT_TYPES,
      name: `${agent} events`,
      secret: "hook-secret",
      url: `https://events.ouro.bot/v1/hooks/${agent}/appstore?app=Tea%20Time`,
    })))
    expect(sent(calls)).toEqual(AGENTS.flatMap(() => ["new:IN_REVIEW", "mac:READY_FOR_DISTRIBUTION"]))
    const state = calls.find((c) => c.url.includes("/v1/hooks/"))!
    expect(state.headers["x-apple-signature"]).toBe(
      `hmacsha256=${createHmac("sha256", "hook-secret").update(state.body).digest("hex")}`)
    // The webhook exists before the state is read, so a change in between is not missed.
    const at = (part: string) => calls.findIndex((c) => c.url.includes(part))
    expect(calls.findIndex((c) => c.url.endsWith("/v1/webhooks"))).toBeLessThan(at("/appStoreVersions"))

    calls.length = 0
    expect(await wireHooks(env, fetcher)).toEqual({ apps: 1, wired: 0 })
    expect(hooks).toHaveLength(AGENTS.length)
    expect(sent(calls)).toEqual([])
  })

  it("finishes a webhook that a failed run or a person left half done", async () => {
    const { hooks, calls, fetcher, broken } = world()
    broken.states = true
    await expect(wireHooks(env, fetcher)).rejects.toThrow("POST /v1/hooks/slugger/appstore: 503")
    expect(hooks).toHaveLength(1)
    broken.states = false
    calls.length = 0
    expect(await wireHooks(env, fetcher)).toEqual({ apps: 1, wired: AGENTS.length })
    expect(hooks).toHaveLength(AGENTS.length)
    expect(sent(calls)).toHaveLength(2 * AGENTS.length)
  })

  it("fails with the request and Apple's error code, and nothing else, since the logs are public", async () => {
    const refuse = (async () =>
      Response.json({ errors: [{ code: "NOT_AUTHORIZED", detail: "Tea Time" }] }, { status: 401 })) as unknown as typeof fetch
    await expect(wireHooks(env, refuse)).rejects.toThrow(/^PUT \/v1\/agents\/slugger: 401 NOT_AUTHORIZED$/)
  })
})
