import { acsSenderUsernames, type AcsSenderUsernames } from "./acs"
import { azureBlobContainer, clientSecretTokenSource, type BlobContainer, type Fetch, type TokenSource } from "./azure"
import {
  cloudflareApiSender,
  cloudflareBindingSender,
  cloudflareSenderUsernames,
  type CloudflareSendEmailBinding,
  type OutboundMailSender,
} from "./cloudflare-email"
import { handleControlRequest, type ControlStorageDescriptor } from "./control"
import { receiveInboundMail, type InboundEmail } from "./inbound"
import { dualReadBlobContainer, r2BlobContainer, type R2BucketLike } from "./r2"
import { RegistryStore } from "./registry"

/** wrangler.jsonc `vars`, bindings, and secrets. Supports pure Cloudflare R2 + Email Sending, dual-read migration, or legacy Azure Blob + ACS. */
export interface MailWorkerEnv {
  MAIL_DOMAIN: string
  MAIL_CONTAINER: string
  MAIL_REGISTRY_BLOB: string
  MAIL_CONTROL_ADMIN_TOKEN: string
  MAIL_STORAGE_BACKEND?: "azure" | "r2" | "r2-dual"
  MAIL_R2?: R2BucketLike
  SEND_EMAIL?: CloudflareSendEmailBinding
  CLOUDFLARE_ACCOUNT_ID?: string
  CLOUDFLARE_EMAIL_API_TOKEN?: string
  AZURE_TENANT_ID?: string
  AZURE_CLIENT_ID?: string
  AZURE_CLIENT_SECRET?: string
  MAIL_STORAGE_ACCOUNT_URL?: string
  ACS_SUBSCRIPTION_ID?: string
  ACS_RESOURCE_GROUP?: string
  ACS_EMAIL_SERVICE?: string
}

// One token source per isolate, so its cached Azure tokens outlive a single message.
const tokenSources = new Map<string, TokenSource>()

function azureTokens(env: MailWorkerEnv, fetchImpl: Fetch): TokenSource {
  const tenantId = env.AZURE_TENANT_ID ?? ""
  const clientId = env.AZURE_CLIENT_ID ?? ""
  const clientSecret = env.AZURE_CLIENT_SECRET ?? ""
  const key = `${tenantId}/${clientId}/${clientSecret}`
  const tokens = tokenSources.get(key) ?? clientSecretTokenSource({ tenantId, clientId, clientSecret, fetch: fetchImpl })
  tokenSources.set(key, tokens)
  return tokens
}

function resolveOutboundSender(env: MailWorkerEnv, fetchImpl: Fetch): OutboundMailSender | undefined {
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

export function services(env: MailWorkerEnv, fetchImpl: Fetch = fetch): {
  blobs: BlobContainer
  registry: RegistryStore
  senderUsernames: AcsSenderUsernames
  storage: ControlStorageDescriptor
  outboundSender?: OutboundMailSender
} {
  const mode = env.MAIL_STORAGE_BACKEND ?? (env.MAIL_R2 && !env.AZURE_CLIENT_SECRET ? "r2" : "azure")
  const outboundSender = resolveOutboundSender(env, fetchImpl)

  if (mode === "r2") {
    if (!env.MAIL_R2) throw new Error("MAIL_R2 binding is required when MAIL_STORAGE_BACKEND is r2")
    const blobs = r2BlobContainer(env.MAIL_R2)
    return {
      blobs,
      registry: new RegistryStore(blobs, env.MAIL_REGISTRY_BLOB, env.MAIL_DOMAIN),
      senderUsernames: cloudflareSenderUsernames(),
      storage: { kind: "cloudflare-r2", bucket: env.MAIL_CONTAINER, registryBlob: env.MAIL_REGISTRY_BLOB },
      ...(outboundSender ? { outboundSender } : {}),
    }
  }

  const tokens = azureTokens(env, fetchImpl)
  const azureBlobs = azureBlobContainer({ accountUrl: env.MAIL_STORAGE_ACCOUNT_URL!, container: env.MAIL_CONTAINER, tokens, fetch: fetchImpl })

  if (mode === "r2-dual") {
    if (!env.MAIL_R2) throw new Error("MAIL_R2 binding is required when MAIL_STORAGE_BACKEND is r2-dual")
    const blobs = dualReadBlobContainer({ primary: r2BlobContainer(env.MAIL_R2), fallback: azureBlobs })
    return {
      blobs,
      registry: new RegistryStore(blobs, env.MAIL_REGISTRY_BLOB, env.MAIL_DOMAIN),
      senderUsernames: outboundSender
        ? cloudflareSenderUsernames()
        : acsSenderUsernames({
            subscriptionId: env.ACS_SUBSCRIPTION_ID!,
            resourceGroup: env.ACS_RESOURCE_GROUP!,
            emailService: env.ACS_EMAIL_SERVICE!,
            domain: env.MAIL_DOMAIN,
            tokens,
            fetch: fetchImpl,
          }),
      storage: { kind: "cloudflare-r2", bucket: env.MAIL_CONTAINER, registryBlob: env.MAIL_REGISTRY_BLOB },
      ...(outboundSender ? { outboundSender } : {}),
    }
  }

  return {
    blobs: azureBlobs,
    registry: new RegistryStore(azureBlobs, env.MAIL_REGISTRY_BLOB, env.MAIL_DOMAIN),
    senderUsernames: acsSenderUsernames({
      subscriptionId: env.ACS_SUBSCRIPTION_ID!,
      resourceGroup: env.ACS_RESOURCE_GROUP!,
      emailService: env.ACS_EMAIL_SERVICE!,
      domain: env.MAIL_DOMAIN,
      tokens,
      fetch: fetchImpl,
    }),
    storage: { kind: "azure-blob", azureAccountUrl: env.MAIL_STORAGE_ACCOUNT_URL!, container: env.MAIL_CONTAINER, registryBlob: env.MAIL_REGISTRY_BLOB },
    ...(outboundSender ? { outboundSender } : {}),
  }
}

export const mailWorker = {
  async email(message: InboundEmail, env: MailWorkerEnv): Promise<void> {
    const { blobs, registry } = services(env)
    await receiveInboundMail({ email: message, registry: (await registry.read()).registry, blobs })
  },

  async fetch(request: Request, env: MailWorkerEnv): Promise<Response> {
    const { blobs, registry, senderUsernames, storage, outboundSender } = services(env)
    return handleControlRequest(request, {
      registry,
      blobs,
      senderUsernames,
      adminToken: env.MAIL_CONTROL_ADMIN_TOKEN,
      domain: env.MAIL_DOMAIN,
      storage,
      ...(outboundSender ? { outboundSender } : {}),
    })
  },
}
