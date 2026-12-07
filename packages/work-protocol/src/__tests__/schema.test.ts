import * as fs from "node:fs"
import * as path from "node:path"
import Ajv2020 from "ajv/dist/2020"
import addFormats from "ajv-formats"
import { describe, expect, it } from "vitest"
import {
  buildSenderPolicy,
  buildStoredMailMessage,
  classifyResolvedMailPlacement,
  decryptMailPayload,
  encryptForMailKey,
  ensureMailboxRegistry,
  evaluateNativeMailSendPolicy,
  generateMailKeyPair,
  mailAuthenticationFailed,
  mailThreadingHeaders,
  normalizeMailAddress,
  resolveMailAddress,
  type MailOutboundRecord,
  type EncryptedPayload,
  type MailAutonomyPolicy,
  type MailAuthenticationSummary,
  type MailSenderPolicyRecord,
  type ResolvedMailAddress,
  type PrivateMailEnvelope,
} from "../mail"
import { encryptTripRecord, generateTripKeyPair, newTripId, type TripRecord } from "../trip"

const root = path.resolve(__dirname, "..", "..")
const schema = JSON.parse(fs.readFileSync(path.join(root, "schemas", "work-protocol.v1.schema.json"), "utf8")) as {
  $id: string
  $defs: Record<string, unknown>
}
const openapi = JSON.parse(fs.readFileSync(path.join(root, "schemas", "work-api.v1.openapi.json"), "utf8")) as {
  paths: Record<string, Record<string, { requestBody?: unknown; responses: Record<string, unknown> }>>
}
const golden = JSON.parse(fs.readFileSync(path.join(root, "fixtures", "golden.v1.json"), "utf8")) as {
  valid: Array<{ def: string; name: string; value: unknown }>
  invalid: Array<{ def: string; name: string; value: unknown }>
}

const ajv = new Ajv2020({ strict: true, allErrors: true })
addFormats(ajv)
ajv.addSchema(schema)

function validator(def: string) {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${def}`)
  if (!validate) throw new Error(`no such $defs entry: ${def}`)
  return validate
}

function expectValid(def: string, value: unknown): void {
  const validate = validator(def)
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true)
}

describe("work-protocol v1 schema", () => {
  it("compiles every definition", () => {
    for (const def of Object.keys(schema.$defs)) expect(validator(def)).toBeTypeOf("function")
  })

  it("accepts every golden valid payload", () => {
    expect(golden.valid.length).toBeGreaterThan(30)
    for (const entry of golden.valid) {
      const validate = validator(entry.def)
      expect(validate(entry.value), `${entry.def}/${entry.name}: ${JSON.stringify(validate.errors)}`).toBe(true)
    }
  })

  it("rejects every golden invalid payload", () => {
    expect(golden.invalid.length).toBeGreaterThan(15)
    for (const entry of golden.invalid) {
      expect(validator(entry.def)(entry.value), `${entry.def}/${entry.name} should be rejected`).toBe(false)
    }
  })

  it("covers every wire-facing definition with at least one golden payload", () => {
    const structural = new Set([
      "IsoTimestamp", "NonEmptyString", "AgentId", "TripId", "TrustLevel", "MailCompartmentKind", "MailAuthenticationState",
      "MailSenderPolicyAction", "MailSenderPolicyScope", "MailDecisionAction", "MailScreenerCandidateStatus", "MailOutboundStatus",
      "MailboxRole", "MailSendAuthority", "MailSendMode", "MailOutboundProvider", "MailOutboundDeliveryEventOutcome", "MailIngestKind",
      "MailAutonomyDecisionMode", "MailAutonomyDecisionFallback", "MailAuthenticationSummary", "MailDecisionActor", "MailSenderPolicyMatch",
      "MailClassification", "MailOutboundDeliveryEvent", "AgentMailboxRecord", "SourceGrantRecord", "MailEnvelopeInput", "MailIngestProvenance",
      "StoredMailMessageBase", "StoredMailMessageEncrypted", "StoredMailMessagePlaintext", "TripStatus", "LegKind", "LegStatus",
      "EvidenceDiscoveryMethod", "TripParty", "TripMoney", "TripEvidence", "TripLegBase", "TripLeg", "AgentTripLedgerRecord", "AcsEventGridEvent",
    ])
    const covered = new Set(golden.valid.map((entry) => entry.def))
    const missing = Object.keys(schema.$defs).filter((def) => !structural.has(def) && !covered.has(def))
    expect(missing).toEqual([])
  })

  it("accepts every TripLeg kind in the trip schema", () => {
    const base = { status: "confirmed", evidence: [], createdAt: "2026-01-02T03:04:05Z", updatedAt: "2026-01-02T03:04:05Z" }
    const kinds = ["lodging", "flight", "train", "ground-transport", "rental-car", "ferry", "event"]
    for (const kind of kinds) expectValid("TripLeg", { ...base, legId: `leg_${kind}`, kind })
  })

  it("keeps the OpenAPI document wired to schema definitions and the real routes", () => {
    const refs = JSON.stringify(openapi).match(/work-protocol\.v1\.schema\.json#\/\$defs\/([A-Za-z]+)/g) ?? []
    expect(refs.length).toBeGreaterThan(10)
    for (const ref of refs) expect(schema.$defs).toHaveProperty(ref.split("/").pop() as string)
    expect(Object.keys(openapi.paths).sort()).toEqual([
      "/health",
      "/v1/ledgers/ensure",
      "/v1/mailboxes/ensure",
      "/v1/mailboxes/rotate-keys",
      "/v1/outbound/events/azure-communication-services",
      "/v1/trips/get",
      "/v1/trips/list",
      "/v1/trips/upsert",
    ])
    for (const operations of Object.values(openapi.paths)) {
      for (const operation of Object.values(operations)) expect(operation.responses).toBeDefined()
    }
  })
})

describe("work-protocol outputs conform to the schema", () => {
  const privateEnvelope: PrivateMailEnvelope = {
    messageId: "<m2@example.test>",
    ...mailThreadingHeaders({ inReplyTo: " <m1@example.test> ", references: "<m0@example.test>  <m1@example.test>" }),
    from: ["friend@example.test"],
    to: ["example-agent@mail.example.test"],
    cc: [],
    subject: "Hello",
    text: "Body",
    snippet: "Body",
    attachments: [],
    untrustedContentWarning: "untrusted",
  }

  it("validates a real registry, stored message, candidate and policy", () => {
    const keyed = ensureMailboxRegistry({ agentId: "example-agent", domain: "mail.example.test" })
    expectValid("MailroomRegistry", keyed.registry)
    const delegated = ensureMailboxRegistry({
      agentId: "example-agent",
      registry: keyed.registry,
      keys: keyed.keys,
      ownerEmail: "owner@example.test",
      source: "forwarder",
    })
    expectValid("MailroomRegistry", delegated.registry)
    const mailboxResponse = {
      ok: true,
      mailboxAddress: delegated.mailboxAddress,
      sourceAlias: delegated.sourceAlias,
      addedMailbox: delegated.addedMailbox,
      addedSourceGrant: delegated.addedSourceGrant,
      generatedPrivateKeys: delegated.keys,
      revision: "rev1",
      mailbox: delegated.registry.mailboxes[0],
      sourceGrant: delegated.registry.sourceGrants[0],
    }
    expectValid("MailboxEnsureResponse", mailboxResponse)

    for (const address of [delegated.mailboxAddress, delegated.sourceAlias as string]) {
      const resolved = resolveMailAddress(delegated.registry, address)!
      const classification = classifyResolvedMailPlacement({ registry: delegated.registry, resolved, sender: "friend@example.test" })
      expectValid("MailClassification", classification)
      const { message, candidate } = buildStoredMailMessage({
        resolved,
        envelope: { mailFrom: "friend@example.test", rcptTo: [address] },
        rawMime: Buffer.from("raw"),
        privateEnvelope,
        classification,
      })
      expectValid("StoredMailMessage", message)
      expect(message.bodyForm).toBe("encrypted")
      if (candidate) expectValid("MailScreenerCandidate", candidate)
    }

    expectValid("MailSenderPolicyRecord", buildSenderPolicy({
      agentId: "example-agent",
      scope: "source:forwarder",
      match: { kind: "source", value: "forwarder" },
      action: "allow",
      actor: { kind: "human" },
      reason: "trusted",
    }))
    expectValid("PrivateMailEnvelope", privateEnvelope)
    expect(privateEnvelope.references).toEqual(["<m0@example.test>", "<m1@example.test>"])
  })

  it("validates real autonomy decisions, including the reconciled codes", () => {
    const policy: MailAutonomyPolicy = {
      schemaVersion: 1,
      policyId: "autonomy_1",
      agentId: "example-agent",
      mailboxAddress: "example-agent@mail.example.test",
      enabled: true,
      killSwitch: false,
      allowedRecipients: ["friend@example.test"],
      allowedDomains: [],
      maxRecipientsPerMessage: 2,
      rateLimit: { maxSends: 3, windowMs: 60_000 },
    }
    expectValid("MailAutonomyPolicy", policy)
    const draft: MailOutboundRecord = {
      schemaVersion: 1,
      id: "outbound_1",
      agentId: "example-agent",
      status: "draft",
      sendAuthority: "agent-native",
      from: "example-agent@mail.example.test",
      to: ["friend@example.test"],
      cc: [],
      bcc: [],
      subject: "Hi",
      text: "Hi",
      actor: { kind: "agent", agentId: "example-agent" },
      reason: "reply",
      createdAt: "2026-01-02T03:04:05.000Z",
      updatedAt: "2026-01-02T03:04:05.000Z",
    }
    expectValid("MailOutboundRecord", draft)
    const sendable = evaluateNativeMailSendPolicy({ draft, policy, recentOutbound: [] })
    expectValid("MailAutonomyDecision", sendable)
    const notNative = evaluateNativeMailSendPolicy({
      draft: { ...draft, sendAuthority: "someone-else" as never },
      policy,
      recentOutbound: [],
    })
    expect(notNative.code).toBe("send-authority-not-agent-native")
    expectValid("MailAutonomyDecision", notNative)
    const delegated = evaluateNativeMailSendPolicy({ draft: { ...draft, ownerEmail: "owner@example.test" }, policy, recentOutbound: [] })
    expect(delegated.code).toBe("delegated-send-as-human-not-authorized")
    expectValid("MailAutonomyDecision", delegated)
  })

  it("validates a real encrypted trip upsert body", () => {
    const keys = generateTripKeyPair("example-agent")
    const createdAt = "2026-01-02T03:04:05.000Z"
    const trip: TripRecord = {
      schemaVersion: 1,
      tripId: newTripId("example-agent", "Weekend away", createdAt),
      agentId: "example-agent",
      ownerEmail: "owner@example.test",
      name: "Weekend away",
      status: "planned",
      travellers: [],
      legs: [],
      createdAt,
      updatedAt: createdAt,
    }
    expectValid("TripRecord", trip)
    expectValid("TripUpsertRequest", {
      agentId: "example-agent",
      tripId: trip.tripId,
      payload: encryptTripRecord(trip, keys.publicKeyPem, keys.keyId),
    })
    expectValid("EncryptedPayload", encryptTripRecord(trip, generateMailKeyPair("x").publicKeyPem, "k"))
  })
})

describe("reconciled behavior", () => {
  it("normalizes threading headers", () => {
    expect(mailThreadingHeaders({})).toEqual({})
    expect(mailThreadingHeaders({ inReplyTo: "  ", references: "" })).toEqual({})
    expect(mailThreadingHeaders({ inReplyTo: "<a>", references: ["<b>", " ", " <c> "] })).toEqual({
      inReplyTo: "<a>",
      references: ["<b>", "<c>"],
    })
  })

  it("detects authentication failure like the harness: DMARC fail, or SPF and DKIM both failing", () => {
    expect(mailAuthenticationFailed()).toBe(false)
    const none = { spf: "none", dkim: "none", dmarc: "none", arc: "none" } as const
    expect(mailAuthenticationFailed(none)).toBe(false)
    expect(mailAuthenticationFailed({ ...none, dmarc: "fail" })).toBe(true)
    expect(mailAuthenticationFailed({ ...none, spf: "fail" })).toBe(false)
    expect(mailAuthenticationFailed({ ...none, spf: "fail", dkim: "fail" })).toBe(true)
  })

  it("quarantines failed native authentication before any sender policy, but not delegated mail", () => {
    const keyed = ensureMailboxRegistry({ agentId: "example-agent", domain: "mail.example.test", ownerEmail: "owner@example.test", source: "forwarder" })
    const allow = buildSenderPolicy({
      agentId: "example-agent",
      scope: "all",
      match: { kind: "email", value: "friend@example.test" },
      action: "allow",
      actor: { kind: "human" },
      reason: "trusted",
    })
    const registry = { ...keyed.registry, senderPolicies: [allow] }
    const failed = { spf: "fail", dkim: "fail", dmarc: "fail", arc: "none" } as const
    const native = classifyResolvedMailPlacement({
      registry,
      resolved: resolveMailAddress(registry, keyed.mailboxAddress)!,
      sender: "friend@example.test",
      authentication: failed,
    })
    expect(native).toMatchObject({ placement: "quarantine", candidate: false, trustReason: "mail authentication failed" })
    const delegated = classifyResolvedMailPlacement({
      registry,
      resolved: resolveMailAddress(registry, keyed.sourceAlias as string)!,
      sender: "friend@example.test",
      authentication: failed,
    })
    expect(delegated.placement).not.toBe("quarantine")
  })
})

// fixtures/behavior.v1.json is also asserted by the Rust crate (crates/ouro-work-protocol/tests/parity.rs).
describe("cross-language behavior vectors", () => {
  const behavior = JSON.parse(fs.readFileSync(path.join(root, "fixtures", "behavior.v1.json"), "utf8")) as {
    key: { keyId: string; publicKeyPem: string; privateKeyPkcs8DerBase64: string }
    plaintext: string
    tsSealed: EncryptedPayload
    rustSealed: EncryptedPayload
    pkcs1V15Wrapped: EncryptedPayload
    classification: Array<{
      name: string
      resolved: ResolvedMailAddress
      senderPolicies: MailSenderPolicyRecord[]
      sender: string
      authentication?: MailAuthenticationSummary
      expected: unknown
    }>
    normalizeMailAddress: { valid: Array<[string, string]>; invalid: string[] }
    threadingHeaders: Array<{ name: string; input: { inReplyTo?: string; references?: string | string[] }; expected: unknown }>
  }
  const privatePem = `-----BEGIN PRIVATE KEY-----\n${behavior.key.privateKeyPkcs8DerBase64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`

  it("opens payloads sealed by either language with RSA-OAEP (SHA-256)", () => {
    expect(decryptMailPayload(behavior.tsSealed, privatePem).toString("utf8")).toBe(behavior.plaintext)
    expect(decryptMailPayload(behavior.rustSealed, privatePem).toString("utf8")).toBe(behavior.plaintext)
    expectValid("EncryptedPayload", behavior.rustSealed)
    const fresh = encryptForMailKey(Buffer.from("again"), behavior.key.publicKeyPem, behavior.key.keyId)
    expect(decryptMailPayload(fresh, privatePem).toString("utf8")).toBe("again")
  })

  it("refuses a PKCS#1 v1.5 wrapped key and tampered ciphertext", () => {
    expect(() => decryptMailPayload(behavior.pkcs1V15Wrapped, privatePem)).toThrow()
    expect(() => decryptMailPayload({ ...behavior.tsSealed, authTag: behavior.rustSealed.authTag }, privatePem)).toThrow()
    expect(() => decryptMailPayload({ ...behavior.tsSealed, ciphertext: behavior.rustSealed.ciphertext }, privatePem)).toThrow()
  })

  it("classifies mail exactly as the shared vectors say, quarantining failed native authentication first", () => {
    expect(behavior.classification.length).toBeGreaterThanOrEqual(10)
    for (const vector of behavior.classification) {
      const got = classifyResolvedMailPlacement({
        registry: { schemaVersion: 1, domain: "mail.example.test", mailboxes: [], sourceGrants: [], senderPolicies: vector.senderPolicies },
        resolved: vector.resolved,
        sender: vector.sender,
        ...(vector.authentication ? { authentication: vector.authentication } : {}),
      })
      expect(got, vector.name).toEqual(vector.expected)
    }
  })

  it("normalizes addresses and threading headers as the shared vectors say", () => {
    for (const [input, expected] of behavior.normalizeMailAddress.valid) expect(normalizeMailAddress(input)).toBe(expected)
    for (const input of behavior.normalizeMailAddress.invalid) expect(() => normalizeMailAddress(input), input).toThrow(/Invalid email address/)
    for (const vector of behavior.threadingHeaders) expect(mailThreadingHeaders(vector.input), vector.name).toEqual(vector.expected)
  })
})
