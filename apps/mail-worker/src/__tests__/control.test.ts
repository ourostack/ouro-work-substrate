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
      body: { ok: true, service: "ouro-mail", domain: DOMAIN, storage: "azure-blob", mailboxes: 0, sourceGrants: 0, revision: expect.any(String) },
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

  it("serves the mail sense its newest native mail, newest first, still sealed", async () => {
    const { call, blobs } = setup()
    const sealed = { algorithm: "RSA-OAEP-SHA256+A256GCM", keyId: "k1", wrappedKey: "w", iv: "i", authTag: "t", ciphertext: "c" }
    const store = async (sortKey: string, kind: string, id: string, extra: Record<string, unknown> = {}) => {
      await blobs.put(`message-index/ada/${sortKey}__${kind}__imbox__~__${id}.json`, "{}")
      await blobs.put(`messages/${id}.json`, JSON.stringify({
        id, recipient: "ada@ouro.example.test", envelope: { mailFrom: "ari@example.test", rcptTo: [] },
        rawSize: 42, privateEnvelope: sealed, receivedAt: "2026-12-20T14:00:00.000Z", ...extra,
      }))
    }
    await store("8000000000002", "native", "mail_old")
    await store("8000000000001", "delegated", "mail_hey")
    await store("8000000000000", "native", "mail_new", { authentication: { spf: "pass", dkim: "pass", dmarc: "pass", arc: "none" } })
    await blobs.put("message-index/ada/8000000000003__native__imbox__~__mail_gone.json", "{}")

    const read = await call("GET", "/v1/mail/ada/messages")
    expect(read.status).toBe(200)
    expect(read.body.messages.map((m: { messageId: string }) => m.messageId)).toEqual(["mail_new", "mail_old"])
    expect(read.body.messages[0]).toEqual({
      messageId: "mail_new", sender: "ari@example.test", recipient: "ada@ouro.example.test",
      receivedAtMs: Date.parse("2026-12-20T14:00:00.000Z"), rawSize: 42,
      authentication: { spf: "pass", dkim: "pass", dmarc: "pass", arc: "none" }, encrypted: sealed,
    })
    expect(read.body.messages[1].authentication).toBeNull()
    expect((await call("GET", "/v1/mail/ada/messages", undefined, "wrong")).status).toBe(401)
    expect((await call("GET", "/v1/mail/../messages")).status).toBe(404)
  })

  it("answers 404 for anything else", async () => {
    const { call } = setup()
    expect((await call("GET", "/v1/mailboxes/ensure")).status).toBe(404)
  })

  it("reports cloudflare-r2 descriptors and serves authenticated blob list/get/put routes", async () => {
    const { call, options } = setup({ storage: { kind: "cloudflare-r2", bucket: "ouro-mailroom", registryBlob: "registry/mailroom.json" } })
    expect((await call("GET", "/health", undefined, "")).body.storage).toBe("cloudflare-r2")
    const ensured = await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })
    expect(ensured.body.publicRegistry).toMatchObject({ kind: "cloudflare-r2", bucket: "ouro-mailroom", blob: "registry/mailroom.json", domain: DOMAIN })
    expect(ensured.body.blobStore).toEqual({ kind: "cloudflare-r2", bucket: "ouro-mailroom" })

    // Blob list/get/put routes
    expect((await call("GET", "/v1/blobs?prefix=registry/")).body).toEqual({ ok: true, blobs: ["registry/mailroom.json"] })
    expect((await call("GET", "/v1/blobs")).body.blobs).toContain("registry/mailroom.json")
    expect((await call("GET", "/v1/blobs/missing.json")).status).toBe(404)
    expect((await call("GET", "/v1/blobs/..%2Fsecret")).status).toBe(400)

    const put1 = await handleControlRequest(
      new Request("https://mail.example.test/v1/blobs/raw/item.json", {
        method: "PUT",
        headers: { authorization: "Bearer secret-token", "if-none-match": "*" },
        body: '{"sealed":true}',
      }),
      options,
    )
    expect(put1.status).toBe(200)
    const putConflict = await handleControlRequest(
      new Request("https://mail.example.test/v1/blobs/raw/item.json", {
        method: "PUT",
        headers: { authorization: "Bearer secret-token", "if-none-match": "*" },
        body: '{"sealed":false}',
      }),
      options,
    )
    expect(putConflict.status).toBe(412)

    const got = await handleControlRequest(
      new Request("https://mail.example.test/v1/blobs/raw/item.json", {
        headers: { authorization: "Bearer secret-token" },
      }),
      options,
    )
    expect(got.status).toBe(200)
    const etag = got.headers.get("etag")!
    expect(await got.text()).toBe('{"sealed":true}')

    const putMatch = await handleControlRequest(
      new Request("https://mail.example.test/v1/blobs/raw/item.json", {
        method: "PUT",
        headers: { authorization: "Bearer secret-token", "if-match": etag },
        body: '{"sealed":"v2"}',
      }),
      options,
    )
    expect(putMatch.status).toBe(200)

    // Non-PreconditionFailedError bubbles to 500 and blob with null etag omits etag header
    const noEtagOptions: ControlOptions = {
      ...options,
      blobs: {
        get: async () => ({ body: new TextEncoder().encode("{}"), etag: null }),
        put: async () => { throw new Error("r2 unavailable") },
        list: async () => [],
      },
    }
    const noEtagGet = await handleControlRequest(
      new Request("https://mail.example.test/v1/blobs/x.json", { headers: { authorization: "Bearer secret-token" } }),
      noEtagOptions,
    )
    expect(noEtagGet.headers.get("etag")).toBeNull()
    const failedPut = await handleControlRequest(
      new Request("https://mail.example.test/v1/blobs/x.json", { method: "PUT", headers: { authorization: "Bearer secret-token" }, body: "{}" }),
      noEtagOptions,
    )
    expect(failedPut.status).toBe(500)
  })

  it("handles POST /v1/outbound/send when configured and returns 501 otherwise", async () => {
    const unconfigured = setup()
    expect((await unconfigured.call("POST", "/v1/outbound/send", {})).status).toBe(501)

    const send = vi.fn(async () => ({ provider: "cloudflare-email-sending" as const, messageId: "msg-42" }))
    const configured = setup({ outboundSender: { send } })
    expect((await configured.call("POST", "/v1/outbound/send", { from: `ada@${DOMAIN}`, to: "not-array", subject: "hi", text: "ok" })).status).toBe(400)
    expect((await configured.call("POST", "/v1/outbound/send", { from: 123, to: null, subject: 5, text: 6 })).status).toBe(400)
    const sent = await configured.call("POST", "/v1/outbound/send", {
      from: `ada@${DOMAIN}`,
      to: ["friend@example.test"],
      cc: ["cc@example.test"],
      bcc: ["bcc@example.test"],
      replyTo: `ada@${DOMAIN}`,
      subject: "Hello",
      text: "Body",
      html: "<p>Body</p>",
    })
    expect(sent).toEqual({ status: 202, body: { ok: true, provider: "cloudflare-email-sending", messageId: "msg-42" } })
  })
})
