import { describe, expect, it, vi } from "vitest"
import defaultWorker, { createVaultControlWorker, type VaultControlWorkerEnv } from "../worker"

const baseEnv: VaultControlWorkerEnv = {
  VAULT_SERVER_URL: "https://vault.ouro.bot",
  ALLOWED_EMAIL_DOMAIN: "ouro.bot",
  VAULT_CONTROL_ADMIN_TOKEN: "vault-secret",
}

function makeRequest(path: string, init: RequestInit = {}) {
  return new Request(`https://vault-control.example.test${path}`, init)
}

describe("vault-control Cloudflare Worker", () => {
  it("answers GET /health and returns 404 for unknown routes", async () => {
    const health = await defaultWorker.fetch(makeRequest("/health"), baseEnv)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true, service: "ouro-vault-control" })

    expect((await defaultWorker.fetch(makeRequest("/unknown"), baseEnv)).status).toBe(404)
    expect((await defaultWorker.fetch(makeRequest("/v1/vaults", { method: "GET" }), baseEnv)).status).toBe(404)
  })

  it("requires valid bearer auth", async () => {
    expect((await defaultWorker.fetch(makeRequest("/v1/vaults", { method: "POST" }), baseEnv)).status).toBe(401)
    expect((await defaultWorker.fetch(makeRequest("/v1/vaults", { method: "POST", headers: { authorization: "Bearer wrong" } }), baseEnv)).status).toBe(401)
    expect((await defaultWorker.fetch(makeRequest("/v1/vaults", { method: "POST", headers: { authorization: "Bearer x" } }), { ...baseEnv, VAULT_CONTROL_ADMIN_TOKEN: "" })).status).toBe(401)
  })

  it("validates payload size, JSON shape, agentId, email, domain, and masterPassword", async () => {
    const worker = createVaultControlWorker()
    const post = (body: string) =>
      worker.fetch(
        makeRequest("/v1/vaults", {
          method: "POST",
          headers: { authorization: "Bearer vault-secret" },
          body,
        }),
        baseEnv,
      )

    expect((await post("x".repeat(1024 * 1024 + 1))).status).toBe(413)
    expect((await post("{bad")).status).toBe(400)
    expect((await post("[]")).status).toBe(400)
    expect((await post(JSON.stringify({ agentId: "a", email: "ada@ouro.bot", masterPassword: "a".repeat(16) }))).status).toBe(400)
    expect((await post(JSON.stringify({ agentId: "ada", email: 123, masterPassword: "a".repeat(16) }))).status).toBe(400)
    expect((await post(JSON.stringify({ agentId: "ada", email: "not-an-email", masterPassword: "a".repeat(16) }))).status).toBe(400)
    expect((await post(JSON.stringify({ agentId: "ada", email: "ada@other.test", masterPassword: "a".repeat(16) }))).status).toBe(400)
    expect((await post(JSON.stringify({ agentId: "ada", email: "ada@ouro.bot", masterPassword: "short" }))).status).toBe(400)
  })

  it("creates a vault account, reports 502 on upstream failure, enforces rate limits, and isolates unexpected 500s", async () => {
    const fetchImpl = vi.fn()
      // 1st call: send-verification-email returns token, then finish succeeds
      .mockResolvedValueOnce(new Response(JSON.stringify("tok-1"), { status: 200 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }))
      // 2nd call: upstream failure -> 502
      .mockResolvedValueOnce(Response.json({ message: "registration not allowed" }, { status: 400 }))

    const worker = createVaultControlWorker({ fetchImpl: fetchImpl as unknown as typeof fetch, now: () => 1_000 })
    const validBody = JSON.stringify({ agentId: "ada", email: "ada@ouro.bot", masterPassword: "super-strong-password-123" })

    const ok = await worker.fetch(
      makeRequest("/v1/vaults", {
        method: "POST",
        headers: { authorization: "Bearer vault-secret", "cf-connecting-ip": "203.0.113.5" },
        body: validBody,
      }),
      { ...baseEnv, RATE_LIMIT_WINDOW_MS: "60000", RATE_LIMIT_MAX: "2" },
    )
    expect(ok.status).toBe(201)
    expect(ok.headers.get("x-ratelimit-remaining")).toBe("1")
    expect(await ok.json()).toEqual({ ok: true, email: "ada@ouro.bot", serverUrl: "https://vault.ouro.bot" })

    const fail = await worker.fetch(
      makeRequest("/v1/vaults", {
        method: "POST",
        headers: { authorization: "Bearer vault-secret", "cf-connecting-ip": "203.0.113.5" },
        body: validBody,
      }),
      { ...baseEnv, RATE_LIMIT_WINDOW_MS: "60000", RATE_LIMIT_MAX: "2" },
    )
    expect(fail.status).toBe(502)

    const limited = await worker.fetch(
      makeRequest("/v1/vaults", {
        method: "POST",
        headers: { authorization: "Bearer vault-secret", "cf-connecting-ip": "203.0.113.5" },
        body: validBody,
      }),
      { ...baseEnv, RATE_LIMIT_WINDOW_MS: "60000", RATE_LIMIT_MAX: "2" },
    )
    expect(limited.status).toBe(429)

    // Default worker with mocked global fetch and no cf-connecting-ip header
    const spy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify("tok-2"), { status: 200 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }))
    const globalOk = await defaultWorker.fetch(
      makeRequest("/v1/vaults", {
        method: "POST",
        headers: { authorization: "Bearer vault-secret" },
        body: validBody,
      }),
      baseEnv,
    )
    expect(globalOk.status).toBe(201)
    spy.mockRestore()

    // Non-HttpInputError throws -> 500 (both Error and non-Error)
    const badReq = {
      method: "POST",
      url: "https://vault-control.example.test/v1/vaults",
      headers: new Headers({ authorization: "Bearer vault-secret" }),
      text: () => Promise.reject(new Error("boom")),
    } as unknown as Request
    expect((await worker.fetch(badReq, baseEnv)).status).toBe(500)

    const badReq2 = {
      method: "POST",
      url: "https://vault-control.example.test/v1/vaults",
      headers: new Headers({ authorization: "Bearer vault-secret" }),
      text: () => Promise.reject("plain-failure"),
    } as unknown as Request
    expect((await worker.fetch(badReq2, baseEnv)).status).toBe(500)
  })
})
