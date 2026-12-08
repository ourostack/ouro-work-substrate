// Cloudflare Email Sending outbound adapter: sends native agent mail via Cloudflare Workers' `send_email` binding or
// the Cloudflare Email Sending REST API, replacing Azure Communication Services (ACS).
import type { AcsSenderUsernames } from "./acs"
import type { Fetch } from "./azure"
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

/**
 * Cloudflare Email Sending authenticates the domain as a whole (SPF/DKIM), so individual `<agent>@<domain>` sender
 * usernames need no per-agent provisioning call (unlike ACS).
 */
export function cloudflareSenderUsernames(): AcsSenderUsernames {
  return {
    async ensure() {
      // No-op: any address under the verified Cloudflare Email Sending domain is authorized.
    },
  }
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

export function cloudflareApiSender(input: { accountId: string; apiToken: string; domain: string; fetch?: Fetch }): OutboundMailSender {
  const fetchImpl = input.fetch ?? fetch
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(input.accountId)}/email/sending/send`
  return {
    async send(message) {
      validateOutboundMessage(message, input.domain)
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: message.from.trim().toLowerCase(),
          to: message.to.map((addr) => addr.trim().toLowerCase()),
          ...(message.cc?.length ? { cc: message.cc.map((addr) => addr.trim().toLowerCase()) } : {}),
          ...(message.bcc?.length ? { bcc: message.bcc.map((addr) => addr.trim().toLowerCase()) } : {}),
          ...(message.replyTo ? { reply_to: message.replyTo.trim().toLowerCase() } : {}),
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
        }),
      })
      const payload = await response.json().catch(() => ({})) as { success?: boolean; result?: { message_id?: string }; errors?: Array<{ message?: string }> }
      if (!response.ok || payload.success === false) {
        const reason = payload.errors?.[0]?.message || `HTTP ${response.status}`
        logEvent({ level: "error", event: "cloudflare_outbound_failed", message: "Cloudflare Email Sending API failed", meta: { reason } })
        throw new Error(`Cloudflare Email Sending failed: ${reason}`)
      }
      const messageId = payload.result?.message_id || crypto.randomUUID()
      logEvent({
        event: "cloudflare_outbound_sent",
        message: "outbound mail sent via Cloudflare Email Sending API",
        meta: { from: message.from.trim().toLowerCase(), recipientCount: message.to.length, messageId },
      })
      return { provider: "cloudflare-email-sending", messageId }
    },
  }
}
