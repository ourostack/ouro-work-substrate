import { describe, expect, it, vi } from "vitest"
import worker from "../index"
import { services, type MailWorkerEnv } from "../worker"

function setup(overrides: Partial<MailWorkerEnv> = {}): MailWorkerEnv {
  const store = new Map<string, string>()
  return {
    MAIL_DOMAIN: "ouro.example.test",
    MAIL_CONTAINER: "ouro-mailroom",
    MAIL_REGISTRY_BLOB: "registry/mailroom.json",
    MAIL_CONTROL_ADMIN_TOKEN: "token",
    MAIL_R2: {
      async get(key) {
        const value = store.get(key)
        return value === undefined ? null : { arrayBuffer: () => new Response(value).arrayBuffer(), httpEtag: '"e1"' }
      },
      async put(key, value) {
        store.set(key, value)
        return { key }
      },
      async list() {
        return { objects: [...store.keys()].map((key) => ({ key })), truncated: false }
      },
    },
    ...overrides,
  }
}

describe("mail worker", () => {
  it("sets up a mailbox in R2 and counts it in health", async () => {
    const env = setup({ SEND_EMAIL: { send: vi.fn(async () => ({ messageId: "m-1" })) } })
    const ensured = await worker.fetch(new Request("https://mail.example.test/v1/mailboxes/ensure", {
      method: "POST",
      headers: { authorization: "Bearer token" },
      body: JSON.stringify({ agentId: "ada" }),
    }), env)
    expect(ensured.status).toBe(200)
    const health = await worker.fetch(new Request("https://mail.example.test/health"), env)
    expect(await health.json()).toMatchObject({ ok: true, domain: "ouro.example.test", storage: "cloudflare-r2", mailboxes: 1 })
  })

  it("refuses mail for an address the registry does not know", async () => {
    const setReject = vi.fn()
    await worker.email({ from: "a@example.test", to: "nobody@ouro.example.test", raw: new Response("x").body!, rawSize: 1, setReject }, setup())
    expect(setReject).toHaveBeenCalledWith("550 5.1.1 unknown recipient nobody@ouro.example.test")
  })

  it("sends through the binding or the API, or not at all", () => {
    expect(services(setup({ SEND_EMAIL: { send: vi.fn() } })).outboundSender).toBeDefined()
    expect(services(setup({ CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_EMAIL_API_TOKEN: "tok" })).outboundSender).toBeDefined()
    expect(services(setup()).outboundSender).toBeUndefined()
  })
})
