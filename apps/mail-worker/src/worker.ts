import type { BlobContainer } from "./blobs"
import {
  cloudflareApiSender,
  cloudflareBindingSender,
  type CloudflareSendEmailBinding,
  type OutboundMailSender,
} from "./cloudflare-email"
import { handleControlRequest, type ControlStorageDescriptor } from "./control"
import { receiveInboundMail, type InboundEmail } from "./inbound"
import { r2BlobContainer, type R2BucketLike } from "./r2"
import { RegistryStore } from "./registry"

/** wrangler.jsonc `vars`, bindings, and secrets. */
export interface MailWorkerEnv {
  MAIL_DOMAIN: string
  MAIL_CONTAINER: string
  MAIL_REGISTRY_BLOB: string
  MAIL_CONTROL_ADMIN_TOKEN: string
  MAIL_R2: R2BucketLike
  SEND_EMAIL?: CloudflareSendEmailBinding
  CLOUDFLARE_ACCOUNT_ID?: string
  CLOUDFLARE_EMAIL_API_TOKEN?: string
}

function resolveOutboundSender(env: MailWorkerEnv, fetchImpl: typeof fetch): OutboundMailSender | undefined {
  if (env.SEND_EMAIL) return cloudflareBindingSender({ binding: env.SEND_EMAIL, domain: env.MAIL_DOMAIN })
  if (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_EMAIL_API_TOKEN) {
    return cloudflareApiSender({
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      apiToken: env.CLOUDFLARE_EMAIL_API_TOKEN,
      domain: env.MAIL_DOMAIN,
      fetch: fetchImpl,
    })
  }
  return undefined
}

export function services(env: MailWorkerEnv, fetchImpl: typeof fetch = fetch): {
  blobs: BlobContainer
  registry: RegistryStore
  storage: ControlStorageDescriptor
  outboundSender?: OutboundMailSender
} {
  const blobs = r2BlobContainer(env.MAIL_R2)
  const outboundSender = resolveOutboundSender(env, fetchImpl)
  return {
    blobs,
    registry: new RegistryStore(blobs, env.MAIL_REGISTRY_BLOB, env.MAIL_DOMAIN),
    storage: { bucket: env.MAIL_CONTAINER, registryBlob: env.MAIL_REGISTRY_BLOB },
    ...(outboundSender ? { outboundSender } : {}),
  }
}

export const mailWorker = {
  async email(message: InboundEmail, env: MailWorkerEnv): Promise<void> {
    const { blobs, registry } = services(env)
    await receiveInboundMail({ email: message, registry: (await registry.read()).registry, blobs })
  },

  async fetch(request: Request, env: MailWorkerEnv): Promise<Response> {
    const { blobs, registry, storage, outboundSender } = services(env)
    return handleControlRequest(request, {
      registry,
      blobs,
      adminToken: env.MAIL_CONTROL_ADMIN_TOKEN,
      domain: env.MAIL_DOMAIN,
      storage,
      ...(outboundSender ? { outboundSender } : {}),
    })
  },
}
