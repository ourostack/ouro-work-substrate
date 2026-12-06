import { safeAddressPart } from "@ouro.bot/work-protocol"
import type { Fetch, TokenSource } from "./azure"
import { logEvent } from "./log"

// Outbound mail leaves through Azure Communication Services, which sends only from sender usernames it knows. Setting
// up an agent's mailbox creates `<agent>@<domain>` there, so the harness can send as the agent straight away.

export interface AcsSenderUsernames {
  ensure(agentId: string): Promise<void>
}

export interface AcsTarget {
  subscriptionId: string
  resourceGroup: string
  emailService: string
  domain: string
}

function displayName(agentId: string): string {
  return agentId.replace(/[_-]+/g, " ").trim().split(/\s+/).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ")
}

export function acsSenderUsernames(input: AcsTarget & { tokens: TokenSource; fetch?: Fetch }): AcsSenderUsernames {
  const fetchImpl = input.fetch ?? fetch
  const domain = input.domain.toLowerCase()
  return {
    async ensure(agentId) {
      const username = safeAddressPart(agentId)
      if (!username) throw new Error(`cannot derive an ACS sender username from agent id ${JSON.stringify(agentId)}`)
      const url = `https://management.azure.com/subscriptions/${encodeURIComponent(input.subscriptionId)}` +
        `/resourceGroups/${encodeURIComponent(input.resourceGroup)}` +
        `/providers/Microsoft.Communication/emailServices/${encodeURIComponent(input.emailService)}` +
        `/domains/${encodeURIComponent(domain)}/senderUsernames/${encodeURIComponent(username)}?api-version=2026-03-18`
      const response = await fetchImpl(url, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${await input.tokens.token("https://management.azure.com/.default")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ properties: { displayName: displayName(agentId), username } }),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as { error?: { message?: string } }
        const reason = payload.error?.message?.trim() || `HTTP ${response.status}`
        logEvent({ level: "error", event: "acs_sender_username_failed", message: "ACS sender username ensure failed", meta: { agentId, username, domain, reason } })
        throw new Error(`ACS sender username ensure failed for ${username}@${domain}: ${reason}`)
      }
      logEvent({ event: "acs_sender_username_ensured", message: "ACS sender username ensured", meta: { agentId, username, domain } })
    },
  }
}
