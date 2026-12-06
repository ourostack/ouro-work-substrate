import { describe, expect, it } from "vitest"
import { jsonBlob } from "../azure"
import { handleOutboundEvents } from "../outbound"
import { MemoryBlobs } from "./fakes"

function report(id: string, messageId: string, status = "Delivered") {
  return {
    id,
    eventType: "Microsoft.Communication.EmailDeliveryReportReceived",
    eventTime: "2026-12-06T10:00:00.000Z",
    data: { messageId, status, recipient: "Friend@Example.com", deliveryAttemptTimeStamp: "2026-12-06T09:59:58.000Z" },
  }
}

async function post(body: unknown, blobs = new MemoryBlobs()) {
  const response = await handleOutboundEvents(body, blobs)
  return { status: response.status, body: await response.json() as Record<string, any>, blobs }
}

describe("handleOutboundEvents", () => {
  it("answers the Event Grid subscription handshake", async () => {
    const handshake = [{ eventType: "Microsoft.EventGrid.SubscriptionValidationEvent", data: { validationCode: "abc" } }]
    expect(await post(handshake)).toMatchObject({ status: 200, body: { validationResponse: "abc" } })
  })

  it("rejects a body that is not an Event Grid array", async () => {
    expect(await post({ eventType: "x" })).toMatchObject({ status: 400, body: { ok: false } })
  })

  it("marks the matching outbound record delivered and ignores other event types", async () => {
    const blobs = new MemoryBlobs()
    await blobs.put("outbound/notes.txt", "not a record")
    await blobs.put("outbound/broken.json", "{")
    await blobs.put("outbound/other.json", jsonBlob({ id: "other", providerMessageId: "acs-2", status: "submitted" }))
    await blobs.put("outbound/out_1.json", jsonBlob({ id: "out_1", providerMessageId: "acs-1", status: "submitted" }))
    const result = await post([report("evt-1", "acs-1"), { eventType: "Microsoft.Communication.Other" }, null], blobs)
    expect(result).toMatchObject({ status: 202, body: { ok: true, accepted: 1 } })
    expect(blobs.json("outbound/out_1.json")).toMatchObject({
      status: "delivered",
      deliveredAt: "2026-12-06T09:59:58.000Z",
      deliveryEvents: [{ providerEventId: "evt-1", recipient: "friend@example.com" }],
    })
    expect(blobs.json("outbound/other.json")).toMatchObject({ status: "submitted" })
  })

  it("keeps a report with no matching record for audit", async () => {
    const { blobs } = await post([report("evt/9", "<acs 9>", "Bounced")])
    expect(blobs.names("outbound-events/")).toEqual(["outbound-events/unmatched/acs-9/evt-9.json"])
    expect(blobs.json("outbound-events/unmatched/acs-9/evt-9.json")).toMatchObject({ schemaVersion: 1, event: { outcome: "bounced" } })
  })

  it("names an unmatched report 'unknown' when its ids have no safe characters", async () => {
    const { blobs } = await post([report("///", "<>")])
    expect(blobs.names("outbound-events/")).toEqual(["outbound-events/unmatched/unknown/unknown.json"])
  })
})
