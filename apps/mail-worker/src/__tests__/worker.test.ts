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
})
