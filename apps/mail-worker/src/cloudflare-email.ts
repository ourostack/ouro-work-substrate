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
  /** The Message-ID this answers, and the thread's ids oldest first: they keep a reply in its thread. */
  inReplyTo?: string
  references?: string[]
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
    headers?: Record<string, string>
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

/** Cloudflare refuses the whole message when one header is longer (its email headers reference, read 2026-12-23). */
export const MAX_HEADER_BYTES = 2048

/** The headers that thread a reply. A long thread keeps its first id and its newest, as RFC 5322 clients do. */
function threadingHeaders(message: OutboundMailMessage): Record<string, string> {
  const [root, ...later] = (message.references ?? []).map((id) => id.trim()).filter(Boolean)
  const references = (ids: string[]) => [root, ...ids].join(" ")
  while (later.length && Buffer.byteLength(references(later)) > MAX_HEADER_BYTES) later.shift()
  return {
    ...(message.inReplyTo ? { "In-Reply-To": message.inReplyTo } : {}),
    ...(root ? { References: references(later) } : {}),
  }
}

export function cloudflareBindingSender(input: { binding: CloudflareSendEmailBinding; domain: string }): OutboundMailSender {
  return {
    async send(message) {
      validateOutboundMessage(message, input.domain)
      const headers = threadingHeaders(message)
      const result = await input.binding.send({
        from: message.from.trim().toLowerCase(),
        to: message.to.map((addr) => addr.trim().toLowerCase()),
        ...(message.cc?.length ? { cc: message.cc.map((addr) => addr.trim().toLowerCase()) } : {}),
        ...(message.bcc?.length ? { bcc: message.bcc.map((addr) => addr.trim().toLowerCase()) } : {}),
        ...(message.replyTo ? { replyTo: message.replyTo.trim().toLowerCase() } : {}),
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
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
