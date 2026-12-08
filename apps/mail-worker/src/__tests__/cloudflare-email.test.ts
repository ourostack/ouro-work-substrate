import { describe, expect, it, vi } from "vitest"
import {
  cloudflareApiSender,
  cloudflareBindingSender,
  cloudflareSenderUsernames,
  validateOutboundMessage,
} from "../cloudflare-email"

describe("cloudflareSenderUsernames", () => {
  it("succeeds as a no-op because Cloudflare Email Sending authenticates the domain", async () => {
    await expect(cloudflareSenderUsernames().ensure("slugger")).resolves.toBeUndefined()
  })
})

describe("validateOutboundMessage", () => {
  it("rejects invalid sender, recipients, subject, and text", () => {
    expect(() => validateOutboundMessage({ from: "bad@other.example", to: ["a@b.test"], subject: "hi", text: "ok" }, "ouro.bot")).toThrow(/from must be/)
    expect(() => validateOutboundMessage({ from: "a@ouro.bot", to: [], subject: "hi", text: "ok" }, "ouro.bot")).toThrow(/at least one recipient/)
    expect(() => validateOutboundMessage({ from: "a@ouro.bot", to: ["nope"], subject: "hi", text: "ok" }, "ouro.bot")).toThrow(/invalid recipient/)
    expect(() => validateOutboundMessage({ from: "a@ouro.bot", to: ["a@b.test"], cc: ["bad"], subject: "hi", text: "ok" }, "ouro.bot")).toThrow(/invalid recipient/)
    expect(() => validateOutboundMessage({ from: "a@ouro.bot", to: ["a@b.test"], subject: "   ", text: "ok" }, "ouro.bot")).toThrow(/subject/)
    expect(() => validateOutboundMessage({ from: "a@ouro.bot", to: ["a@b.test"], subject: "hi", text: "" }, "ouro.bot")).toThrow(/text/)
  })
})

describe("cloudflareBindingSender", () => {
  it("sends full and minimal messages via the Cloudflare send_email binding", async () => {
    const send = vi.fn()
      .mockResolvedValueOnce({ messageId: "cf-msg-1" })
      .mockResolvedValueOnce(undefined)
    const sender = cloudflareBindingSender({ binding: { send }, domain: "ouro.bot" })

    const full = await sender.send({
      from: "Slugger@Ouro.Bot",
      to: ["Friend@Example.Test"],
      cc: ["Cc@Example.Test"],
      bcc: ["Bcc@Example.Test"],
      replyTo: "Reply@Ouro.Bot",
      subject: "Hello",
      text: "Body",
      html: "<p>Body</p>",
    })
    expect(full).toEqual({ provider: "cloudflare-email-sending", messageId: "cf-msg-1" })
    expect(send).toHaveBeenCalledWith({
      from: "slugger@ouro.bot",
      to: ["friend@example.test"],
      cc: ["cc@example.test"],
      bcc: ["bcc@example.test"],
      replyTo: "reply@ouro.bot",
      subject: "Hello",
      text: "Body",
      html: "<p>Body</p>",
    })

    const minimal = await sender.send({
      from: "slugger@ouro.bot",
      to: ["friend@example.test"],
      subject: "Minimal",
      text: "Body",
    })
    expect(minimal.provider).toBe("cloudflare-email-sending")
    expect(minimal.messageId.length).toBeGreaterThan(0)
  })
})

describe("cloudflareApiSender", () => {
  it("sends messages through the Cloudflare Email Sending REST API and reports failures", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ success: true, result: { message_id: "api-msg-1" } }))
      .mockResolvedValueOnce(Response.json({ success: true, result: {} }))
      .mockResolvedValueOnce(Response.json({ success: false, errors: [{ message: "domain not verified" }] }, { status: 403 }))
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))

    const sender = cloudflareApiSender({
      accountId: "acct-1",
      apiToken: "cf-tok",
      domain: "ouro.bot",
      fetch: fetchMock as unknown as typeof fetch,
    })

    const r1 = await sender.send({
      from: "slugger@ouro.bot",
      to: ["friend@example.test"],
      cc: ["cc@example.test"],
      bcc: ["bcc@example.test"],
      replyTo: "reply@ouro.bot",
      subject: "Hi",
      text: "Hello",
      html: "<p>Hello</p>",
    })
    expect(r1).toEqual({ provider: "cloudflare-email-sending", messageId: "api-msg-1" })

    const r2 = await sender.send({ from: "slugger@ouro.bot", to: ["friend@example.test"], subject: "Hi", text: "Hello" })
    expect(r2.messageId.length).toBeGreaterThan(0)

    await expect(sender.send({ from: "slugger@ouro.bot", to: ["friend@example.test"], subject: "Hi", text: "Hello" })).rejects.toThrow("domain not verified")
    await expect(sender.send({ from: "slugger@ouro.bot", to: ["friend@example.test"], subject: "Hi", text: "Hello" })).rejects.toThrow("HTTP 502")
  })

  it("uses global fetch when no custom fetch is provided", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ success: true, result: { message_id: "g-1" } }))
    const sender = cloudflareApiSender({ accountId: "acct-1", apiToken: "cf-tok", domain: "ouro.bot" })
    expect(await sender.send({ from: "slugger@ouro.bot", to: ["a@b.test"], subject: "Hi", text: "Ok" })).toEqual({
      provider: "cloudflare-email-sending",
      messageId: "g-1",
    })
    spy.mockRestore()
  })
})
