import { acsSenderUsernames } from "./acs"
import { azureBlobContainer, clientSecretTokenSource, type Fetch, type TokenSource } from "./azure"
import { handleControlRequest } from "./control"
import { receiveInboundMail, type InboundEmail } from "./inbound"
import { RegistryStore } from "./registry"

/** wrangler.jsonc `vars`, plus the two secrets set with `wrangler secret put`. */
export interface MailWorkerEnv {
  MAIL_DOMAIN: string
  AZURE_TENANT_ID: string
  AZURE_CLIENT_ID: string
  AZURE_CLIENT_SECRET: string
  MAIL_STORAGE_ACCOUNT_URL: string
  MAIL_CONTAINER: string
  MAIL_REGISTRY_BLOB: string
  ACS_SUBSCRIPTION_ID: string
  ACS_RESOURCE_GROUP: string
  ACS_EMAIL_SERVICE: string
  MAIL_CONTROL_ADMIN_TOKEN: string
}

// One token source per isolate, so its cached Azure tokens outlive a single message.
const tokenSources = new Map<string, TokenSource>()

export function services(env: MailWorkerEnv, fetchImpl: Fetch = fetch) {
  const key = `${env.AZURE_TENANT_ID}/${env.AZURE_CLIENT_ID}/${env.AZURE_CLIENT_SECRET}`
  const tokens = tokenSources.get(key) ?? clientSecretTokenSource({
    tenantId: env.AZURE_TENANT_ID,
    clientId: env.AZURE_CLIENT_ID,
    clientSecret: env.AZURE_CLIENT_SECRET,
    fetch: fetchImpl,
  })
  tokenSources.set(key, tokens)
  const blobs = azureBlobContainer({ accountUrl: env.MAIL_STORAGE_ACCOUNT_URL, container: env.MAIL_CONTAINER, tokens, fetch: fetchImpl })
  return {
    blobs,
    registry: new RegistryStore(blobs, env.MAIL_REGISTRY_BLOB, env.MAIL_DOMAIN),
    senderUsernames: acsSenderUsernames({
      subscriptionId: env.ACS_SUBSCRIPTION_ID,
      resourceGroup: env.ACS_RESOURCE_GROUP,
      emailService: env.ACS_EMAIL_SERVICE,
      domain: env.MAIL_DOMAIN,
      tokens,
      fetch: fetchImpl,
    }),
  }
}

export const mailWorker = {
  async email(message: InboundEmail, env: MailWorkerEnv): Promise<void> {
    const { blobs, registry } = services(env)
    await receiveInboundMail({ email: message, registry: (await registry.read()).registry, blobs })
  },

  async fetch(request: Request, env: MailWorkerEnv): Promise<Response> {
    const { blobs, registry, senderUsernames } = services(env)
    return handleControlRequest(request, {
      registry,
      blobs,
      senderUsernames,
      adminToken: env.MAIL_CONTROL_ADMIN_TOKEN,
      domain: env.MAIL_DOMAIN,
      storage: { azureAccountUrl: env.MAIL_STORAGE_ACCOUNT_URL, container: env.MAIL_CONTAINER, registryBlob: env.MAIL_REGISTRY_BLOB },
    })
  },
}
