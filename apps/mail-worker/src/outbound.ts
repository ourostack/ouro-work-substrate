import {
  parseAcsEmailDeliveryReportEvent,
  reconcileMailDeliveryEvent,
  type MailOutboundDeliveryEvent,
  type MailOutboundRecord,
} from "@ouro.bot/work-protocol"
import { jsonBlob, readJsonBlob, type BlobContainer } from "./azure"
import { logEvent } from "./log"

// Delivery reports for mail the harness sent through Azure Communication Services. Event Grid posts them here; each one
// updates the matching `outbound/<id>.json` record the harness wrote, so `mail_status` can say delivered or bounced.
// A report with no matching record is kept under `outbound-events/unmatched/` for audit, never dropped.

export const OUTBOUND_EVENTS_PATH = "/v1/outbound/events/azure-communication-services"

function safeSegment(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown"
}

async function recordDeliveryEvent(blobs: BlobContainer, event: MailOutboundDeliveryEvent): Promise<void> {
  for (const name of await blobs.list("outbound/")) {
    if (!name.endsWith(".json")) continue
    const record = await readJsonBlob<MailOutboundRecord>(blobs, name).catch(() => null)
    if (record?.value.providerMessageId !== event.providerMessageId) continue
    const updated = reconcileMailDeliveryEvent({ outbound: record.value, event })
    await blobs.put(name, jsonBlob(updated))
    logEvent({
      event: "outbound_delivery_event_reconciled",
      message: "outbound delivery event reconciled",
      meta: { providerMessageId: event.providerMessageId, outcome: event.outcome, outboundId: updated.id, status: updated.status },
    })
    return
  }
  await blobs.put(
    `outbound-events/unmatched/${safeSegment(event.providerMessageId)}/${safeSegment(event.providerEventId)}.json`,
    jsonBlob({ schemaVersion: 1, recordedAt: new Date().toISOString(), event }),
  )
  logEvent({
    event: "outbound_delivery_event_unmatched",
    message: "outbound delivery event had no matching outbound record",
    meta: { providerMessageId: event.providerMessageId, outcome: event.outcome },
  })
}

/** Handles an Event Grid post: answers the subscription handshake, or records each ACS delivery report. */
export async function handleOutboundEvents(body: unknown, blobs: BlobContainer): Promise<Response> {
  if (!Array.isArray(body)) return Response.json({ ok: false, error: "Event Grid body must be an array" }, { status: 400 })
  const validationCode = body.find((event) => event?.eventType === "Microsoft.EventGrid.SubscriptionValidationEvent")?.data?.validationCode
  if (typeof validationCode === "string") return Response.json({ validationResponse: validationCode })
  const events = body
    .filter((event) => event?.eventType === "Microsoft.Communication.EmailDeliveryReportReceived")
    .map(parseAcsEmailDeliveryReportEvent)
  for (const event of events) await recordDeliveryEvent(blobs, event)
  logEvent({ event: "outbound_delivery_events_received", message: "outbound delivery events received", meta: { count: events.length } })
  return Response.json({ ok: true, accepted: events.length }, { status: 202 })
}
