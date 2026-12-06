import { createHash, timingSafeEqual } from "node:crypto"
import {
  ensurePublicMailboxRegistry,
  normalizeMailAddress,
  rotatePublicMailboxRegistryKeys,
  type MailroomPublicEnsureResult,
} from "@ouro.bot/work-protocol"
import type { AcsSenderUsernames } from "./acs"
import type { BlobContainer } from "./azure"
import { logEvent } from "./log"
import { handleOutboundEvents, OUTBOUND_EVENTS_PATH } from "./outbound"
import type { RegistryStore } from "./registry"

// Mail control: the authenticated door `ouro connect mail` and `ouro account ensure` use to give an agent its mailbox
// and delegated source grants. It writes public keys to the registry and returns new private keys exactly once; the
// caller stores them in the owning agent's vault. Nothing here keeps a private key.

export interface ControlOptions {
  registry: RegistryStore
  /** The mail container, where ACS delivery reports update the harness's outbound records. */
  blobs: BlobContainer
  adminToken: string
  domain: string
  /** Where the registry and mail live, returned so the harness can read mail without more config. */
  storage: { azureAccountUrl: string; container: string; registryBlob: string }
  senderUsernames?: AcsSenderUsernames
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
    publicRegistry: {
      kind: "azure-blob",
      azureAccountUrl: options.storage.azureAccountUrl,
      container: options.storage.container,
      blob: options.storage.registryBlob,
      domain: options.domain,
      revision: result.revision,
    },
    blobStore: { kind: "azure-blob", azureAccountUrl: options.storage.azureAccountUrl, container: options.storage.container },
  })
}

export async function handleControlRequest(request: Request, options: ControlOptions): Promise<Response> {
  const { pathname } = new URL(request.url)
  try {
    if (request.method === "GET" && pathname === "/health") {
      const { registry, revision } = await options.registry.read()
      return json(200, {
        ok: true,
        service: "ouro-mail",
        domain: registry.domain,
        mailboxes: registry.mailboxes.length,
        sourceGrants: registry.sourceGrants.length,
        revision,
      })
    }
    if (request.method === "POST" && pathname === OUTBOUND_EVENTS_PATH) {
      return await handleOutboundEvents(await readJson(request), options.blobs)
    }
    const isEnsure = request.method === "POST" && pathname === "/v1/mailboxes/ensure"
    const isRotate = request.method === "POST" && pathname === "/v1/mailboxes/rotate-keys"
    if (!isEnsure && !isRotate) return json(404, { ok: false, error: "not found" })
    const token = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? ""
    if (!options.adminToken || !sameToken(token, options.adminToken)) return json(401, { ok: false, error: "unauthorized" })

    const body = await readBody(request)
    const agentId = agentIdField(body.agentId)
    const ownerEmail = emailField(body.ownerEmail)
    const source = textField(body.source, "source", 64, ownerEmail ? "hey" : undefined)
    const sourceTag = textField(body.sourceTag, "sourceTag", 64)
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
      const result = await options.registry.update((registry) => fromRequest(() => rotatePublicMailboxRegistryKeys({ ...target, registry, rotateMailbox, rotateSourceGrant })))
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

    await options.senderUsernames?.ensure(agentId)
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
