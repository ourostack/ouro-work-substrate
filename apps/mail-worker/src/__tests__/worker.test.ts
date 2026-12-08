import { describe, expect, it, vi } from "vitest"
import worker from "../index"
import { services, type MailWorkerEnv } from "../worker"

const env: MailWorkerEnv = {
  MAIL_DOMAIN: "ouro.example.test",
  AZURE_TENANT_ID: "tenant",
  AZURE_CLIENT_ID: "client",
  AZURE_CLIENT_SECRET: "secret",
  MAIL_STORAGE_ACCOUNT_URL: "https://acct.blob.core.windows.net",
  MAIL_CONTAINER: "mailroom",
  MAIL_REGISTRY_BLOB: "registry/mailroom.json",
  ACS_SUBSCRIPTION_ID: "sub",
  ACS_RESOURCE_GROUP: "rg",
  ACS_EMAIL_SERVICE: "svc",
  MAIL_CONTROL_ADMIN_TOKEN: "token",
}

function azure() {
  return vi.fn(async (url: string) => {
    if (url.startsWith("https://login.microsoftonline.com/")) return Response.json({ access_token: "tok", expires_in: 3600 })
    return new Response(null, { status: 404 })
  })
}

describe("mail worker", () => {
  it("serves health from the Azure registry, reusing one token across requests", async () => {
    const fetch = azure()
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetch as unknown as typeof globalThis.fetch)
    const response = await worker.fetch(new Request("https://mail.example.test/health"), env)
    expect(await response.json()).toMatchObject({ ok: true, domain: "ouro.example.test", mailboxes: 0 })
    await worker.fetch(new Request("https://mail.example.test/health"), env)
    expect(fetch.mock.calls.filter(([url]) => String(url).includes("login.microsoftonline.com"))).toHaveLength(1)
    expect(fetch.mock.calls.at(-1)![0]).toBe("https://acct.blob.core.windows.net/mailroom/registry/mailroom.json")
    spy.mockRestore()
  })

  it("refuses mail for an address the registry does not know", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(azure() as unknown as typeof globalThis.fetch)
    const setReject = vi.fn()
    await worker.email({ from: "a@example.test", to: "nobody@ouro.example.test", raw: new Response("x").body!, rawSize: 1, setReject }, { ...env, AZURE_CLIENT_SECRET: "other" })
    expect(setReject).toHaveBeenCalledWith("550 5.1.1 unknown recipient nobody@ouro.example.test")
    spy.mockRestore()
  })

  it("builds the ACS sender-username client for the mail domain", () => {
    expect(services(env, azure() as unknown as typeof globalThis.fetch).senderUsernames.ensure).toBeTypeOf("function")
  })

  it("supports pure Cloudflare R2 mode, dual-read migration mode, and Cloudflare Email Sending", async () => {
    const store = new Map<string, string>()
    const r2 = {
      async get(key: string) {
        const value = store.get(key)
        if (!value) return null
        const bytes = new TextEncoder().encode(value)
        return { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), httpEtag: '"e1"' }
      },
      async put(key: string, value: string) {
        store.set(key, value)
        return { key }
      },
      async list() {
        return { objects: [...store.keys()].map((key) => ({ key })), truncated: false }
      },
    }

    // Auto-selects r2 when MAIL_R2 is bound and AZURE_CLIENT_SECRET is absent
    const r2Env: MailWorkerEnv = {
      MAIL_DOMAIN: "ouro.example.test",
      MAIL_CONTAINER: "ouro-mailroom",
      MAIL_REGISTRY_BLOB: "registry/mailroom.json",
      MAIL_CONTROL_ADMIN_TOKEN: "token",
      MAIL_R2: r2,
      SEND_EMAIL: { send: vi.fn(async () => ({ messageId: "m-1" })) },
    }
    const r2Health = await worker.fetch(new Request("https://mail.example.test/health"), r2Env)
    expect(await r2Health.json()).toMatchObject({ ok: true, storage: "cloudflare-r2", mailboxes: 0 })
    const r2Ensure = await worker.fetch(
      new Request("https://mail.example.test/v1/mailboxes/ensure", {
        method: "POST",
        headers: { authorization: "Bearer token" },
        body: JSON.stringify({ agentId: "ada" }),
      }),
      r2Env,
    )
    expect(r2Ensure.status).toBe(200)
    expect(services(r2Env).outboundSender).toBeDefined()
    expect(services({ ...r2Env, SEND_EMAIL: undefined }).outboundSender).toBeUndefined()
    expect(services({ ...env, SEND_EMAIL: r2Env.SEND_EMAIL }, azure() as unknown as typeof globalThis.fetch).outboundSender).toBeDefined()

    // Explicit r2 without MAIL_R2 throws
    expect(() => services({ ...r2Env, MAIL_STORAGE_BACKEND: "r2", MAIL_R2: undefined })).toThrow("MAIL_R2 binding is required")
    // Explicit r2-dual without MAIL_R2 throws
    expect(() => services({ ...env, MAIL_STORAGE_BACKEND: "r2-dual", MAIL_R2: undefined }, azure() as unknown as typeof globalThis.fetch)).toThrow("MAIL_R2 binding is required")

    // Dual-read mode with and without Cloudflare Email Sending API
    const dualNoSend = services({ ...env, MAIL_STORAGE_BACKEND: "r2-dual", MAIL_R2: r2 }, azure() as unknown as typeof globalThis.fetch)
    expect(dualNoSend.storage.kind).toBe("cloudflare-r2")
    expect(dualNoSend.outboundSender).toBeUndefined()

    const dualApiSend = services(
      { ...env, MAIL_STORAGE_BACKEND: "r2-dual", MAIL_R2: r2, CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_EMAIL_API_TOKEN: "tok", AZURE_TENANT_ID: undefined, AZURE_CLIENT_ID: undefined, AZURE_CLIENT_SECRET: undefined },
      azure() as unknown as typeof globalThis.fetch,
    )
    expect(dualApiSend.outboundSender).toBeDefined()
    await expect(dualApiSend.senderUsernames.ensure("ada")).resolves.toBeUndefined()
  })
})
