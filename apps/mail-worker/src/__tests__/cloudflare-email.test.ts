import { describe, expect, it, vi } from "vitest"
import { cloudflareBindingSender, validateOutboundMessage } from "../cloudflare-email"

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
