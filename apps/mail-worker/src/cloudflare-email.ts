// Cloudflare Email Sending outbound adapter: sends native agent mail through the Worker's `send_email`
// binding. It verifies the whole domain, so a new `<agent>@<domain>` needs no setup.
import { logEvent } from "./log"

export interface OutboundMailMessage {
  from: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  replyTo?: string
  subject: string
  text: string
  html?: string
}

export interface OutboundSendResult {
  provider: "cloudflare-email-sending"
  messageId: string
}

export interface OutboundMailSender {
  send(message: OutboundMailMessage): Promise<OutboundSendResult>
}

export interface CloudflareSendEmailBinding {
  send(message: {
    from: string
    to: string | string[]
    cc?: string[]
    bcc?: string[]
    replyTo?: string
    subject: string
    text: string
    html?: string
  }): Promise<{ messageId?: string } | void>
}

function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase()
}

export function validateOutboundMessage(message: OutboundMailMessage, domain: string): void {
  const expected = normalizeDomain(domain)
  const from = message.from.trim().toLowerCase()
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(from) || !from.endsWith(`@${expected}`)) {
    throw new Error(`from must be a valid address under ${expected}`)
  }
  if (!Array.isArray(message.to) || message.to.length === 0) {
    throw new Error("to must include at least one recipient")
  }
  for (const addr of [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])]) {
    if (typeof addr !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr.trim().toLowerCase())) {
      throw new Error(`invalid recipient address ${JSON.stringify(addr)}`)
    }
  }
  if (typeof message.subject !== "string" || message.subject.trim().length === 0) {
    throw new Error("subject must be a non-empty string")
  }
  if (typeof message.text !== "string" || message.text.length === 0) {
    throw new Error("text must be a non-empty string")
  }
}

export function cloudflareBindingSender(input: { binding: CloudflareSendEmailBinding; domain: string }): OutboundMailSender {
  return {
    async send(message) {
      validateOutboundMessage(message, input.domain)
      const result = await input.binding.send({
        from: message.from.trim().toLowerCase(),
        to: message.to.map((addr) => addr.trim().toLowerCase()),
        ...(message.cc?.length ? { cc: message.cc.map((addr) => addr.trim().toLowerCase()) } : {}),
        ...(message.bcc?.length ? { bcc: message.bcc.map((addr) => addr.trim().toLowerCase()) } : {}),
        ...(message.replyTo ? { replyTo: message.replyTo.trim().toLowerCase() } : {}),
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
      })
      const messageId = (result && typeof result.messageId === "string" && result.messageId) || crypto.randomUUID()
      logEvent({
        event: "cloudflare_outbound_sent",
        message: "outbound mail sent via Cloudflare Email Sending binding",
        meta: { from: message.from.trim().toLowerCase(), recipientCount: message.to.length, messageId },
      })
      return { provider: "cloudflare-email-sending", messageId }
    },
  }
}
