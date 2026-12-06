import { describe, expect, it, vi } from "vitest"
import { handleControlRequest, type ControlOptions } from "../control"
import { RegistryStore } from "../registry"
import { MemoryBlobs } from "./fakes"

const DOMAIN = "ouro.example.test"

function setup(overrides: Partial<ControlOptions> = {}) {
  const blobs = new MemoryBlobs()
  const senderUsernames = { ensure: vi.fn(async () => undefined) }
  const options: ControlOptions = {
    registry: new RegistryStore(blobs, "registry/mailroom.json", DOMAIN),
    blobs,
    adminToken: "secret-token",
    domain: DOMAIN,
    storage: { azureAccountUrl: "https://acct.blob.core.windows.net", container: "mailroom", registryBlob: "registry/mailroom.json" },
    senderUsernames,
    ...overrides,
  }
  const call = async (method: string, path: string, body?: unknown, token = "secret-token") => {
    const response = await handleControlRequest(new Request(`https://mail.example.test${path}`, {
      method,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }), options)
    return { status: response.status, body: await response.json() as Record<string, any> }
  }
  return { blobs, senderUsernames, options, call }
}

describe("handleControlRequest", () => {
  it("routes Event Grid delivery reports without a token", async () => {
    const { call } = setup()
    const handshake = [{ eventType: "Microsoft.EventGrid.SubscriptionValidationEvent", data: { validationCode: "code-1" } }]
    expect(await call("POST", "/v1/outbound/events/azure-communication-services", handshake, "")).toEqual({
      status: 200,
      body: { validationResponse: "code-1" },
    })
  })

  it("answers health with the registry's counts, without a token", async () => {
    const { call } = setup()
    expect(await call("GET", "/health", undefined, "")).toEqual({
      status: 200,
      body: { ok: true, service: "ouro-mail", domain: DOMAIN, mailboxes: 0, sourceGrants: 0, revision: expect.any(String) },
    })
  })

  it("sets up a mailbox once, returning new private keys only the first time", async () => {
    const { call, senderUsernames } = setup()
    const first = await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({
      ok: true,
      mailboxAddress: `ada@${DOMAIN}`,
      addedMailbox: true,
      addedSourceGrant: false,
      mailbox: { canonicalAddress: `ada@${DOMAIN}` },
      publicRegistry: { kind: "azure-blob", azureAccountUrl: "https://acct.blob.core.windows.net", container: "mailroom", blob: "registry/mailroom.json", domain: DOMAIN },
      blobStore: { kind: "azure-blob", container: "mailroom" },
    })
    expect(Object.keys(first.body.generatedPrivateKeys)).toHaveLength(1)
    expect(first.body).not.toHaveProperty("sourceGrant")
    expect(senderUsernames.ensure).toHaveBeenCalledWith("ada")
    const second = await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })
    expect(second.body).toMatchObject({ addedMailbox: false, generatedPrivateKeys: {} })
  })

  it("adds a delegated source grant, defaulting the source to hey", async () => {
    const { call } = setup({ senderUsernames: undefined })
    const result = await call("POST", "/v1/mailboxes/ensure", { agentId: "ada", ownerEmail: " Owner@Example.Test ", sourceTag: "work" })
    expect(result.body).toMatchObject({ addedSourceGrant: true, sourceGrant: { ownerEmail: "owner@example.test", source: "hey" } })
    expect(result.body.sourceAlias).toMatch(/@ouro\.example\.test$/)
  })

  it("rotates only the keys it is asked to", async () => {
    const { call } = setup()
    const ensured = await call("POST", "/v1/mailboxes/ensure", { agentId: "ada", ownerEmail: "owner@example.test", source: "hey" })
    const rotated = await call("POST", "/v1/mailboxes/rotate-keys", { agentId: "ada", ownerEmail: "owner@example.test", source: "hey", rotateMailbox: true, reason: "lost key" })
    await call("POST", "/v1/mailboxes/rotate-keys", { agentId: "ada", rotateSourceGrant: true, ownerEmail: "owner@example.test", source: "hey" })
    expect(rotated.body).toMatchObject({ ok: true, rotatedMailbox: true, rotatedSourceGrant: false })
    expect(Object.keys(rotated.body.generatedPrivateKeys)).toHaveLength(1)
    expect(rotated.body.mailbox.keyId).not.toBe(ensured.body.mailbox.keyId)
    const none = await call("POST", "/v1/mailboxes/rotate-keys", { agentId: "ada", rotateMailbox: null })
    expect(none).toEqual({ status: 400, body: { ok: false, error: "at least one key rotation target is required" } })
  })

  it("refuses requests without the admin token", async () => {
    const { call } = setup()
    expect((await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" }, "")).status).toBe(401)
    expect((await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" }, "wrong")).status).toBe(401)
    const open = setup({ adminToken: "" })
    expect((await open.call("POST", "/v1/mailboxes/ensure", { agentId: "ada" }, "")).status).toBe(401)
  })

  it("explains bad input with a 400", async () => {
    const { call } = setup()
    const cases: Array<[unknown, string]> = [
      ["not json", "request body must be JSON"],
      [[1], "request body must be a JSON object"],
      ["x".repeat(1024 * 1024 + 1), "at most 1 MiB"],
      [{ agentId: "a" }, "agentId must be"],
      [{ agentId: "ada", ownerEmail: 7 }, "ownerEmail must be a valid email address"],
      [{ agentId: "ada", ownerEmail: "nope" }, "ownerEmail must be a valid email address"],
      [{ agentId: "ada", source: "x".repeat(65) }, "source must be a string"],
      [{ agentId: "ada", sourceTag: 5 }, "sourceTag must be a string"],
    ]
    for (const [body, error] of cases) {
      const result = await call("POST", "/v1/mailboxes/ensure", body)
      expect(result.status, error).toBe(400)
      expect(result.body.error).toContain(error)
    }
    const rotate = await call("POST", "/v1/mailboxes/rotate-keys", { agentId: "ada", rotateMailbox: "yes" })
    expect(rotate).toMatchObject({ status: 400, body: { error: "rotateMailbox must be true or false" } })
  })

  it("reports a failure it did not expect with a 500", async () => {
    const { call, senderUsernames } = setup()
    senderUsernames.ensure.mockRejectedValueOnce(new Error("ACS down"))
    expect(await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })).toEqual({ status: 500, body: { ok: false, error: "ACS down" } })
    senderUsernames.ensure.mockRejectedValueOnce("plain")
    expect((await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })).body.error).toBe("plain")
  })

  it("answers 404 for anything else", async () => {
    const { call } = setup()
    expect((await call("GET", "/v1/mailboxes/ensure")).status).toBe(404)
  })
})
