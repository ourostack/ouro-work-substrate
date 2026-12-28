import { describe, expect, it, vi } from "vitest"
import { handleControlRequest, type ControlOptions } from "../control"
import { RegistryStore } from "../registry"
import { MemoryBlobs } from "./fakes"

const DOMAIN = "ouro.example.test"

function setup(overrides: Partial<ControlOptions> = {}) {
  const blobs = new MemoryBlobs()
  const options: ControlOptions = {
    registry: new RegistryStore(blobs, "registry/mailroom.json", DOMAIN),
    blobs,
    adminToken: "secret-token",
    domain: DOMAIN,
    storage: { bucket: "ouro-mailroom", registryBlob: "registry/mailroom.json" },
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
  return { blobs, options, call }
}

describe("handleControlRequest", () => {
  it("no longer takes the retired Azure delivery reports, which needed no token", async () => {
    const { call, blobs } = setup()
    expect((await call("POST", "/v1/outbound/events/azure-communication-services", [], "")).status).toBe(404)
    expect(blobs.names()).toEqual([])
  })

  it("answers health with the registry's counts, without a token", async () => {
    const { call } = setup()
    expect(await call("GET", "/health", undefined, "")).toEqual({
      status: 200,
      body: { ok: true, service: "ouro-mail", domain: DOMAIN, storage: "cloudflare-r2", mailboxes: 0, sourceGrants: 0, revision: expect.any(String) },
    })
  })

  it("sets up a mailbox once, returning new private keys only the first time", async () => {
    const { call } = setup()
    const first = await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({
      ok: true,
      mailboxAddress: `ada@${DOMAIN}`,
      addedMailbox: true,
      addedSourceGrant: false,
      mailbox: { canonicalAddress: `ada@${DOMAIN}` },
      publicRegistry: { kind: "cloudflare-r2", bucket: "ouro-mailroom", blob: "registry/mailroom.json", domain: DOMAIN },
      blobStore: { kind: "cloudflare-r2", bucket: "ouro-mailroom" },
    })
    expect(Object.keys(first.body.generatedPrivateKeys)).toHaveLength(1)
    expect(first.body).not.toHaveProperty("sourceGrant")
    const second = await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })
    expect(second.body).toMatchObject({ addedMailbox: false, generatedPrivateKeys: {} })
  })

  it("adds a delegated source grant, defaulting the source to hey", async () => {
    const { call } = setup()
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
    expect(none).toEqual({ status: 400, body: { ok: false, error: "choose rotateMailbox or rotateSourceGrant" } })
  })

  it("never creates a missing mailbox or source grant while rotating", async () => {
    const { call, options } = setup()
    const missing = await call("POST", "/v1/mailboxes/rotate-keys", { agentId: "missing", rotateMailbox: true })
    expect(missing).toMatchObject({ status: 400, body: { error: "mailbox for missing not found; ensure it before rotating keys" } })
    expect((await options.registry.read()).registry.mailboxes).toEqual([])
    await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })
    const before = (await options.registry.read()).registry
    const grant = await call("POST", "/v1/mailboxes/rotate-keys", { agentId: "ada", ownerEmail: "owner@example.test", rotateMailbox: true, rotateSourceGrant: true })
    expect(grant).toMatchObject({ status: 400, body: { error: "source grant for ada not found; ensure it before rotating keys" } })
    expect((await options.registry.read()).registry).toEqual(before)
    expect((await call("POST", "/v1/mailboxes/rotate-keys", { agentId: "ada", rotateSourceGrant: true })).body.error).toContain("ownerEmail is required")
  })

  it("rotates a source grant named the way ensure accepted it", async () => {
    const { call } = setup()
    const named = { agentId: "ada", ownerEmail: "<Sam@example.test>", source: " " }
    expect((await call("POST", "/v1/mailboxes/ensure", named)).body).toMatchObject({ addedSourceGrant: true, sourceGrant: { ownerEmail: "sam@example.test", source: "hey" } })
    expect((await call("POST", "/v1/mailboxes/rotate-keys", { ...named, rotateSourceGrant: true })).body).toMatchObject({ ok: true, rotatedSourceGrant: true })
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
      [{ agentId: "ada", source: "gmail" }, "ownerEmail is required"],
      [{ agentId: "ada", sourceTag: "work" }, "ownerEmail is required"],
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
    const { call, blobs } = setup()
    const put = vi.spyOn(blobs, "put").mockRejectedValueOnce(new Error("R2 down"))
    expect(await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })).toEqual({ status: 500, body: { ok: false, error: "R2 down" } })
    put.mockRejectedValueOnce("plain")
    expect((await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })).body.error).toBe("plain")
  })

  it("serves the mail sense its newest native mail, newest first, still sealed", async () => {
    const { call, blobs } = setup()
    // A 200, because `ouro connect mail` reads here before it makes the mailbox.
    expect(await call("GET", "/v1/mail/missing/messages")).toEqual({ status: 200, body: { ok: true, problem: "there is no mailbox for missing", messages: [], senderPolicies: [] } })
    await call("POST", "/v1/mailboxes/ensure", { agentId: "ada" })
    expect((await call("GET", "/v1/mail/ada/messages")).body).not.toHaveProperty("problem")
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

  it("finds one sender's waiting mail however old it is, oldest first, a page at a time", async () => {
    const { call, blobs } = setup()
    // The index sorts newest first, so a higher key is older.
    const store = async (age: number, id: string, sender = "bo@example.test", placement = "screener", kind = "native", receivedAt = "2026-12-24T14:00:00.000Z") => {
      await blobs.put(`message-index/ada/${8_000_000_000_000 + age}__${kind}__${placement}__~__${id}.json`, "{}")
      await blobs.put(`messages/${id}.json`, JSON.stringify({
        id, recipient: "ada@ouro.example.test", envelope: { mailFrom: sender, rcptTo: [] },
        rawSize: 42, privateEnvelope: { keyId: "k1" }, receivedAt,
      }))
    }
    await store(901, "mail_before_senders_were_proven", "bo@example.test", "screener", "native", "2026-12-20T14:00:00.000Z")
    await store(900, "mail_oldest", "Bo@Example.test")
    await store(899, "mail_turned_away", "bo@example.test", "discarded")
    await store(898, "mail_delivered", "bo@example.test", "imbox")
    await store(897, "mail_delegated", "bo@example.test", "screener", "delegated")
    await store(896, "mail_unproven", "bo@example.test (unverified)")
    for (let n = 0; n < 240; n += 1) await store(100 + n, `mail_other_${n}`, "cy@example.test")
    await store(1, "mail_newest")
    await blobs.put("message-index/ada/8000000000000__native__screener__~__mail_gone.json", "{}")

    const page = async (query = "") => {
      const { status, body } = await call("GET", `/v1/mail/ada/senders/${encodeURIComponent("Bo@example.test")}/messages${query}`)
      expect(status).toBe(200)
      return { ids: body.messages.map((m: { messageId: string }) => m.messageId), next: body.next as string | null }
    }
    const first = await page()
    expect(first.ids).toEqual(["mail_oldest", "mail_turned_away"])
    expect(await page(`?after=${encodeURIComponent(first.next!)}`)).toEqual({ ids: ["mail_newest"], next: null })

    // A page also ends at its 25th match, even among other people's mail, and the next goes on from there.
    for (let n = 0; n < 30; n += 1) {
      await store(1000 + 2 * n, `mail_many_${n}`)
      await store(1001 + 2 * n, `mail_between_${n}`, "cy@example.test")
    }
    const many = await page()
    expect(many.ids).toEqual(Array.from({ length: 25 }, (_, n) => `mail_many_${29 - n}`))
    expect((await page(`?after=${encodeURIComponent(many.next!)}`)).ids.slice(0, 6)).toEqual([4, 3, 2, 1, 0].map((n) => `mail_many_${n}`).concat("mail_oldest"))

    expect((await call("GET", "/v1/mail/ada/senders/bo@example.test/messages", undefined, "wrong")).status).toBe(401)
    expect((await call("GET", "/v1/mail/ada/senders/nobody/messages")).status).toBe(400)
  })

  it("lets a sender in or turns one away at the next read, and changes nothing the second time", async () => {
    const { call, blobs } = setup()
    const stored = (id: string, agentId: string, value: string, action: string, scope = "native") =>
      ({ schemaVersion: 1, policyId: id, agentId, scope, match: { kind: "email", value }, action, reason: "earlier" })
    const kept = [stored("p_ari", "ada", "ari@example.test", "allow"), stored("p_all", "ada", "bo@example.test", "discard", "all"), stored("p_other", "eve", "bo@example.test", "discard")]
    await blobs.put("registry/mailroom.json", JSON.stringify({ schemaVersion: 1, domain: DOMAIN, mailboxes: [], sourceGrants: [], senderPolicies: kept }))
    const inForce = async () => (await call("GET", "/v1/mail/ada/messages")).body.senderPolicies
      .map((p: { match: { value: string }; action: string }) => `${p.action} ${p.match.value}`)
    const decide = (action: unknown, reason: unknown = "Ari asked", sender = "Bo@Example.test") =>
      call("PUT", `/v1/mail/ada/senders/${encodeURIComponent(sender)}`, { action, reason })

    const letIn = await decide("allow")
    expect(letIn).toMatchObject({ status: 200, body: { changed: true, policy: { match: { value: "bo@example.test" }, action: "allow", reason: "Ari asked", actor: { kind: "agent", agentId: "ada" } } } })
    expect(await inForce()).toEqual(["allow bo@example.test", "allow ari@example.test", "discard bo@example.test"])
    expect((await decide("allow", "again")).body).toEqual({ ok: true, changed: false, policy: letIn.body.policy })

    // Turning them away replaces the decision; two copies deciding at once still leave one.
    expect((await Promise.all([decide("discard"), decide("discard")])).map((r) => r.status)).toEqual([200, 200])
    expect(await inForce()).toEqual(["discard bo@example.test", "allow ari@example.test", "discard bo@example.test"])

    // Someone let in long ago is already let in, whoever was decided on since. A wider rule in front of a decision is
    // what decides, so deciding again goes in front of it.
    expect((await decide("allow", "x", "ari@example.test")).body.changed).toBe(false)
    await blobs.put("registry/mailroom.json", JSON.stringify({ schemaVersion: 1, domain: DOMAIN, mailboxes: [], sourceGrants: [], senderPolicies: [kept[1], stored("p_bo", "ada", "bo@example.test", "allow")] }))
    expect((await decide("allow")).body.changed).toBe(true)
    expect(await inForce()).toEqual(["allow bo@example.test", "discard bo@example.test"])

    expect((await decide("maybe")).body.error).toBe("action must be allow or discard")
    expect((await decide("allow", " ")).body.error).toBe("reason must say who decided and why")
    expect((await decide("allow", "x", "bo@example.test (unverified)")).status).toBe(400)
    expect((await call("PUT", "/v1/mail/ada/senders/bo%40example.test", { action: "allow", reason: "x" }, "wrong")).status).toBe(401)
  })

  it("serves an agent whose id has capitals or underscores the mail filed under its address", async () => {
    const { call, blobs } = setup()
    await call("POST", "/v1/mailboxes/ensure", { agentId: "My_Agent" })
    await blobs.put("message-index/my-agent/8000000000001__native__screener__~__mail_bo.json", "{}")
    await blobs.put("messages/mail_bo.json", JSON.stringify({
      id: "mail_bo", recipient: "my-agent@ouro.example.test", envelope: { mailFrom: "bo@example.test", rcptTo: [] },
      rawSize: 42, privateEnvelope: { keyId: "k1" }, receivedAt: "2026-12-24T14:00:00.000Z",
    }))
    const letIn = await call("PUT", "/v1/mail/My_Agent/senders/bo@example.test", { action: "allow", reason: "Ari asked" })
    expect(letIn.body).toMatchObject({ changed: true, policy: { agentId: "My_Agent", action: "allow" } })
    const read = (await call("GET", "/v1/mail/My_Agent/messages")).body
    expect(read).not.toHaveProperty("problem")
    expect(read.messages).toHaveLength(1)
    expect(read.senderPolicies).toEqual([letIn.body.policy])
    expect((await call("GET", "/v1/mail/My_Agent/senders/bo@example.test/messages")).body.messages).toHaveLength(1)
  })

  it("starts the let-in list in a registry that has none", async () => {
    const { call } = setup()
    expect((await call("GET", "/v1/mail/ada/messages")).body.senderPolicies).toEqual([])
    expect((await call("PUT", "/v1/mail/ada/senders/bo@example.test", { action: "allow", reason: "Ari asked" })).body.changed).toBe(true)
  })

  it("answers 404 for anything else", async () => {
    const { call } = setup()
    expect((await call("GET", "/v1/mailboxes/ensure")).status).toBe(404)
  })

  it("reports cloudflare-r2 descriptors and serves authenticated blob list/get/put routes", async () => {
    const { call, options } = setup()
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
      inReplyTo: "<m2@example.test>",
      references: ["<m1@example.test>", "<m2@example.test>"],
    })
    expect(sent).toEqual({ status: 202, body: { ok: true, provider: "cloudflare-email-sending", messageId: "msg-42" } })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ inReplyTo: "<m2@example.test>", references: ["<m1@example.test>", "<m2@example.test>"] }))
  })
})
