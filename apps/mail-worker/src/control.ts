import { createHash, timingSafeEqual } from "node:crypto"
import {
  buildSenderPolicy,
  ensurePublicMailboxRegistry,
  normalizeMailAddress,
  rotatePublicMailboxRegistryKeys,
  safeAddressPart,
  type MailroomPublicEnsureResult,
  type MailroomRegistry,
  type StoredMailMessage,
} from "@ouro.bot/work-protocol"
import { PreconditionFailedError, readJsonBlob, type BlobContainer } from "./blobs"
import { MAX_HEADER_BYTES, validateOutboundMessage, type OutboundMailMessage, type OutboundMailSender } from "./cloudflare-email"
import { logEvent } from "./log"
import type { RegistryStore } from "./registry"

// Mail control: the authenticated door `ouro connect mail` and `ouro account ensure` use to give an agent its mailbox
// and delegated source grants. It writes public keys to the registry and returns new private keys exactly once; the
// caller stores them in the owning agent's vault. Nothing here keeps a private key.

export interface ControlStorageDescriptor {
  bucket: string
  registryBlob: string
}

export interface ControlOptions {
  registry: RegistryStore
  blobs: BlobContainer
  adminToken: string
  domain: string
  /** Where the registry and mail live, returned so the harness can read mail without more config. */
  storage: ControlStorageDescriptor
  outboundSender?: OutboundMailSender
}

class BadRequest extends Error {}

// The registry functions are pure: anything they throw is about the request, not the service.
function fromRequest<T>(change: () => T): T {
  try {
    return change()
  } catch (error) {
    throw new BadRequest((error as Error).message)
  }
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status })
}

function agentIdField(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,62}$/.test(value)) {
    throw new BadRequest("agentId must be 2-63 characters of letters, numbers, underscore, or hyphen")
  }
  return value
}

function emailField(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : ""
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalized)) throw new BadRequest("ownerEmail must be a valid email address")
  return normalized
}

function textField(value: unknown, name: string, maxLength: number, fallback?: string): string | undefined {
  if (value === undefined || value === null || value === "") return fallback
  if (typeof value !== "string" || value.length > maxLength) throw new BadRequest(`${name} must be a string of at most ${maxLength} characters`)
  return value
}

function booleanField(value: unknown, name: string): boolean {
  if (value === undefined || value === null) return false
  if (typeof value !== "boolean") throw new BadRequest(`${name} must be true or false`)
  return value
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text()
  if (text.length > 1024 * 1024) throw new BadRequest("request body must be at most 1 MiB")
  try {
    return JSON.parse(text)
  } catch {
    throw new BadRequest("request body must be JSON")
  }
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = await readJson(request)
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new BadRequest("request body must be a JSON object")
  return body as Record<string, unknown>
}

function sameToken(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest()
  return timingSafeEqual(digest(given), digest(expected))
}

function storageFields(storage: ControlStorageDescriptor, domain: string, revision: string) {
  return {
    publicRegistry: { kind: "cloudflare-r2", bucket: storage.bucket, blob: storage.registryBlob, domain, revision },
    blobStore: { kind: "cloudflare-r2", bucket: storage.bucket },
  }
}

function mailboxResponse(options: ControlOptions, result: MailroomPublicEnsureResult & { revision: string }, extra: Record<string, unknown>): Response {
  const mailbox = result.registry.mailboxes.find((entry) => normalizeMailAddress(entry.canonicalAddress) === normalizeMailAddress(result.mailboxAddress))
  const sourceGrant = result.sourceAlias
    ? result.registry.sourceGrants.find((entry) => normalizeMailAddress(entry.aliasAddress) === normalizeMailAddress(result.sourceAlias!))
    : undefined
  return json(200, {
    ok: true,
    mailboxAddress: result.mailboxAddress,
    sourceAlias: result.sourceAlias,
    addedMailbox: result.addedMailbox,
    addedSourceGrant: result.addedSourceGrant,
    ...extra,
    generatedPrivateKeys: result.generatedPrivateKeys,
    revision: result.revision,
    mailbox,
    ...(sourceGrant ? { sourceGrant } : {}),
    ...storageFields(options.storage, options.domain, result.revision),
  })
}

function stringListField(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new BadRequest(`${name} must be an array of strings`)
  }
  return value as string[]
}

function decodeBlobKey(pathname: string): string {
  const raw = pathname.slice("/v1/blobs/".length)
  const key = decodeURIComponent(raw)
  if (!key || key.startsWith("/") || key.includes("..")) throw new BadRequest("invalid blob key")
  return key
}

// The mail sense's read door (`sense-mail` polls it): the agent's newest native-mailbox messages, newest first, still
// sealed to the mailbox key, with who is let in or turned away, so a decision takes effect at the next read. The
// message index sorts newest first, so one short list finds them among delegated mail.
const MAIL_READ_PATH = /^\/v1\/mail\/([a-zA-Z0-9][a-zA-Z0-9_-]{1,62})\/messages$/
const MAIL_READ_INDEX_SCAN = 200
const MAIL_READ_LIMIT = 25

async function newestNativeMail(blobs: BlobContainer, agentId: string) {
  const ids = (await blobs.list(`message-index/${agentId}/`, MAIL_READ_INDEX_SCAN))
    .map((name) => name.split("__"))
    .filter((parts) => parts[1] === "native")
    .map((parts) => parts[4]!.replace(/\.json$/, ""))
    .slice(0, MAIL_READ_LIMIT)
  return sealedMail(blobs, ids)
}

async function sealedMail(blobs: BlobContainer, ids: string[]) {
  const records = await Promise.all(ids.map((id) => readJsonBlob<StoredMailMessage>(blobs, `messages/${id}.json`)))
  return records.flatMap((record) => record ? [{
    messageId: record.value.id,
    sender: record.value.envelope.mailFrom,
    recipient: record.value.recipient,
    receivedAtMs: Date.parse(record.value.receivedAt),
    rawSize: record.value.rawSize,
    authentication: record.value.authentication ?? null,
    encrypted: record.value.privateEnvelope,
  }] : [])
}

// What one sender wrote that started nothing when it came, because nobody had let them in or they were turned away:
// oldest first, back to when senders were first proven. `sense-mail` asks when it lets someone in. The index doesn't
// name the sender, so each waiting message is opened to see. `next` goes back as `after` for the rest.
const WAITING_MAIL_PATH = /^\/v1\/mail\/([a-zA-Z0-9][a-zA-Z0-9_-]{1,62})\/senders\/([^/]+)\/messages$/
// Chosen by the agent fixing ouroboros#4079 on 2026-12-27: a Worker request may make 1,000 storage calls, so 200 leaves
// ample room, and a page of 25 sealed messages is what the read door above already answers with.
const WAITING_MAIL_SCAN = 200
const WAITING_MAIL_BATCH = 25
// When #1110 was live. Before it, a stored sender was the bounce address, which anyone can write, so letting someone in
// must not bring what only claims to be theirs.
const SENDERS_PROVEN_SINCE_MS = Date.parse("2026-12-23T23:10:00Z")

async function waitingMailFrom(blobs: BlobContainer, agentId: string, sender: string, after: string | null) {
  const names = (await blobs.list(`message-index/${agentId}/`))
    .map((name) => name.slice(`message-index/${agentId}/`.length))
    .filter((name) => /^[^_]+__native__(screener|discarded)__/.test(name) && (!after || name < after))
    .reverse()
  const messages: Awaited<ReturnType<typeof sealedMail>> = []
  for (let opened = 0; opened < names.length && opened < WAITING_MAIL_SCAN; opened += WAITING_MAIL_BATCH) {
    const batch = names.slice(opened, opened + WAITING_MAIL_BATCH)
    const mail = await Promise.all(batch.map((name) => sealedMail(blobs, [name.split("__")[4]!.replace(/\.json$/, "")])))
    for (const [n, [message]] of mail.entries()) {
      if (!message || message.receivedAtMs < SENDERS_PROVEN_SINCE_MS || !isFrom(message.sender, sender)) continue
      messages.push(message)
      if (messages.length === WAITING_MAIL_BATCH) return { messages, next: batch[n]! }
    }
  }
  return { messages, next: names.length > WAITING_MAIL_SCAN ? names[WAITING_MAIL_SCAN - 1]! : null }
}

function isFrom(mailFrom: string, sender: string): boolean {
  try {
    return normalizeMailAddress(mailFrom) === sender
  } catch {
    return false // nothing proves who wrote it, so no decision on an address reaches it
  }
}

// The decision door: lets a sender in to the agent's own mailbox, or turns one away. The newest decision goes first,
// because the first policy that matches decides. A repeat of the decision in force changes nothing.
const SENDER_PATH = /^\/v1\/mail\/([a-zA-Z0-9][a-zA-Z0-9_-]{1,62})\/senders\/([^/]+)$/

// Mail is filed under the id's address form (`My_Agent` is `my-agent`), and older decisions kept the id as it was given.
function isFor(policy: { agentId: string }, agentId: string): boolean {
  return safeAddressPart(policy.agentId) === agentId
}

function decideSender(registry: MailroomRegistry, input: { agentId: string; sender: string; action: "allow" | "discard"; reason: string }) {
  const { agentId, sender, action, reason } = input
  const policies = registry.senderPolicies ?? []
  const own = policies.filter((policy) => isFor(policy, agentId) && policy.scope === "native" && policy.match.kind === "email" && normalizeMailAddress(policy.match.value) === sender)
  const inForce = policies.find((policy) => isFor(policy, agentId) && (own.includes(policy) || policy.scope !== "native" || policy.match.kind !== "email"))
  if (inForce && own.includes(inForce) && inForce.action === action) return { registry, policy: inForce, changed: false }
  const policy = buildSenderPolicy({ agentId, scope: "native", match: { kind: "email", value: sender }, action, actor: { kind: "agent", agentId }, reason })
  return { registry: { ...registry, senderPolicies: [policy, ...policies.filter((entry) => !own.includes(entry))] }, policy, changed: true }
}

function isAuthorized(request: Request, adminToken: string): boolean {
  const token = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? ""
  return Boolean(adminToken) && sameToken(token, adminToken)
}

export async function handleControlRequest(request: Request, options: ControlOptions): Promise<Response> {
  const url = new URL(request.url)
  const { pathname } = url
  try {
    if (request.method === "GET" && pathname === "/health") {
      const { registry, revision } = await options.registry.read()
      return json(200, {
        ok: true,
        service: "ouro-mail",
        domain: registry.domain,
        storage: "cloudflare-r2",
        mailboxes: registry.mailboxes.length,
        sourceGrants: registry.sourceGrants.length,
        revision,
      })
    }

    const isEnsure = request.method === "POST" && pathname === "/v1/mailboxes/ensure"
    const isRotate = request.method === "POST" && pathname === "/v1/mailboxes/rotate-keys"
    const isOutboundSend = request.method === "POST" && pathname === "/v1/outbound/send"
    const isBlobList = request.method === "GET" && pathname === "/v1/blobs"
    const isBlobObject = (request.method === "GET" || request.method === "PUT") && pathname.startsWith("/v1/blobs/")
    const mailReadAgent = request.method === "GET" ? pathname.match(MAIL_READ_PATH)?.[1] : undefined

    const senderDecision = request.method === "PUT" ? pathname.match(SENDER_PATH) : null
    const waitingMail = request.method === "GET" ? pathname.match(WAITING_MAIL_PATH) : null

    if (!isEnsure && !isRotate && !isOutboundSend && !isBlobList && !isBlobObject && !mailReadAgent && !senderDecision && !waitingMail) {
      return json(404, { ok: false, error: "not found" })
    }
    if (!isAuthorized(request, options.adminToken)) return json(401, { ok: false, error: "unauthorized" })

    if (mailReadAgent) {
      const agentId = safeAddressPart(mailReadAgent)
      const { registry } = await options.registry.read()
      const messages = await newestNativeMail(options.blobs, agentId)
      // Still a 200: `ouro connect mail` reads the mailbox to check its token before it makes the mailbox.
      const problem = registry.mailboxes.some((mailbox) => mailbox.agentId === agentId) ? undefined : `there is no mailbox for ${agentId}`
      return json(200, { ok: true, problem, messages, senderPolicies: (registry.senderPolicies ?? [])
        .filter((policy) => isFor(policy, agentId))
        // `sense-mail` applies only policies that carry its own id, as it writes it.
        .map((policy) => ({ ...policy, agentId: mailReadAgent })) })
    }

    if (waitingMail) {
      const sender = fromRequest(() => normalizeMailAddress(decodeURIComponent(waitingMail[2]!)))
      return json(200, { ok: true, ...await waitingMailFrom(options.blobs, safeAddressPart(waitingMail[1]!), sender, url.searchParams.get("after")) })
    }

    if (senderDecision) {
      const agentId = safeAddressPart(senderDecision[1]!)
      const sender = fromRequest(() => normalizeMailAddress(decodeURIComponent(senderDecision[2]!)))
      const { action, reason } = await readBody(request)
      if (action !== "allow" && action !== "discard") throw new BadRequest("action must be allow or discard")
      if (typeof reason !== "string" || !reason.trim()) throw new BadRequest("reason must say who decided and why")
      const { policy, changed } = await options.registry.update((registry) => decideSender(registry, { agentId, sender, action, reason: reason.trim() }))
      logEvent({ event: "sender_decided", message: "mail sender let in or turned away", meta: { agentId, action, changed } })
      return json(200, { ok: true, policy: { ...policy, agentId: senderDecision[1]! }, changed })
    }

    if (isBlobList) {
      const prefix = url.searchParams.get("prefix") ?? ""
      return json(200, { ok: true, blobs: await options.blobs.list(prefix) })
    }

    if (isBlobObject) {
      const key = decodeBlobKey(pathname)
      if (request.method === "GET") {
        const blob = await options.blobs.get(key)
        if (!blob) return json(404, { ok: false, error: "blob not found" })
        return new Response(new Uint8Array(blob.body), {
          status: 200,
          headers: {
            "content-type": "application/json",
            ...(blob.etag ? { etag: blob.etag } : {}),
          },
        })
      }
      const text = await request.text()
      const ifMatch = request.headers.get("if-match") ?? undefined
      const ifNoneMatch = request.headers.get("if-none-match") ?? undefined
      try {
        await options.blobs.put(key, text, { ...(ifMatch ? { ifMatch } : {}), ...(ifNoneMatch ? { ifNoneMatch } : {}) })
      } catch (error) {
        if (error instanceof PreconditionFailedError) return json(412, { ok: false, error: error.message })
        throw error
      }
      return json(200, { ok: true, key })
    }

    if (isOutboundSend) {
      if (!options.outboundSender) return json(501, { ok: false, error: "outbound mail sender is not configured" })
      const body = await readBody(request)
      const message: OutboundMailMessage = {
        from: typeof body.from === "string" ? body.from : "",
        to: stringListField(body.to, "to") ?? [],
        cc: stringListField(body.cc, "cc"),
        bcc: stringListField(body.bcc, "bcc"),
        replyTo: textField(body.replyTo, "replyTo", 320),
        subject: typeof body.subject === "string" ? body.subject : "",
        text: typeof body.text === "string" ? body.text : "",
        html: typeof body.html === "string" ? body.html : undefined,
        inReplyTo: textField(body.inReplyTo, "inReplyTo", MAX_HEADER_BYTES),
        references: stringListField(body.references, "references"),
      }
      fromRequest(() => validateOutboundMessage(message, options.domain))
      const sent = await options.outboundSender.send(message)
      return json(202, { ok: true, ...sent })
    }

    const body = await readBody(request)
    const agentId = agentIdField(body.agentId)
    const ownerEmail = emailField(body.ownerEmail)
    const source = textField(body.source, "source", 64, ownerEmail ? "hey" : undefined)
    const sourceTag = textField(body.sourceTag, "sourceTag", 64)
    if (!ownerEmail && (source || sourceTag)) throw new BadRequest("ownerEmail is required when specifying source or sourceTag")
    const target = {
      agentId,
      domain: options.domain,
      ...(ownerEmail ? { ownerEmail } : {}),
      ...(source ? { source } : {}),
      ...(sourceTag ? { sourceTag } : {}),
    }

    if (isRotate) {
      const rotateMailbox = booleanField(body.rotateMailbox, "rotateMailbox")
      const rotateSourceGrant = booleanField(body.rotateSourceGrant, "rotateSourceGrant")
      const reason = textField(body.reason, "reason", 256)
      if (!rotateMailbox && !rotateSourceGrant) throw new BadRequest("choose rotateMailbox or rotateSourceGrant")
      if (rotateSourceGrant && !ownerEmail) throw new BadRequest("ownerEmail is required when rotating a source grant key")
      const result = await options.registry.update((registry) => {
        const normalizedAgent = safeAddressPart(agentId)
        const grantSource = (source?.trim() || "hey").toLowerCase()
        if (!registry.mailboxes.some((mailbox) => mailbox.agentId === normalizedAgent)) {
          throw new BadRequest(`mailbox for ${normalizedAgent} not found; ensure it before rotating keys`)
        }
        const grantOwner = ownerEmail && fromRequest(() => normalizeMailAddress(ownerEmail))
        if (grantOwner && !registry.sourceGrants.some((grant) =>
          grant.agentId === normalizedAgent && normalizeMailAddress(grant.ownerEmail) === grantOwner && grant.source.toLowerCase() === grantSource)) {
          throw new BadRequest(`source grant for ${normalizedAgent} not found; ensure it before rotating keys`)
        }
        return fromRequest(() => rotatePublicMailboxRegistryKeys({ ...target, registry, rotateMailbox, rotateSourceGrant }))
      })
      logEvent({
        event: "mailbox_keys_rotated",
        message: "mailbox registry keys rotated",
        meta: {
          agentId,
          rotatedMailbox: result.rotatedMailbox,
          rotatedSourceGrant: result.rotatedSourceGrant,
          generatedPrivateKeys: Object.keys(result.generatedPrivateKeys).length,
          ...(reason ? { reason } : {}),
        },
      })
      return mailboxResponse(options, result, { rotatedMailbox: result.rotatedMailbox, rotatedSourceGrant: result.rotatedSourceGrant })
    }

    const result = await options.registry.update((registry) => fromRequest(() => ensurePublicMailboxRegistry({ ...target, registry })))
    logEvent({
      event: "mailbox_ensured",
      message: "mailbox registry ensured",
      meta: { agentId, addedMailbox: result.addedMailbox, addedSourceGrant: result.addedSourceGrant, generatedPrivateKeys: Object.keys(result.generatedPrivateKeys).length },
    })
    return mailboxResponse(options, result, {})
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logEvent({ level: "error", event: "request_error", message: "mail control request failed", meta: { path: pathname, reason } })
    return json(error instanceof BadRequest ? 400 : 500, { ok: false, error: reason })
  }
}
