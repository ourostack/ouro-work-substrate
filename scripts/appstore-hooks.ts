// Points every app on our App Store Connect team at the event relay, once per agent. A new app or agent is picked up
// on the next run (.github/workflows/appstore-hooks.yml). Apple sends only what changes after a webhook exists, so a
// new webhook is followed by one signed event per platform with the state its newest version is in now. A webhook takes
// its final name only once that is sent, so a run that failed halfway is finished by the next one.
// This repository's logs are public: nothing here prints an app's name, version or state.
import { createHmac, createPrivateKey, sign } from "node:crypto"

/** The agents registered at the relay that hear App Store Connect events. */
export const AGENTS = ["slugger", "ouroboros"]
const RELAY = "https://events.ouro.bot"
const APPLE = "https://api.appstoreconnect.apple.com"
export const EVENT_TYPES = [
  "APP_STORE_VERSION_APP_VERSION_STATE_UPDATED",
  "BUILD_UPLOAD_STATE_UPDATED",
  "BUILD_BETA_DETAIL_EXTERNAL_BUILD_STATE_UPDATED",
  "BETA_FEEDBACK_CRASH_SUBMISSION_CREATED",
  "BETA_FEEDBACK_SCREENSHOT_SUBMISSION_CREATED",
]

type Env = Record<"ASC_API_KEY_ID" | "ASC_API_ISSUER_ID" | "ASC_API_KEY_P8_BASE64" | "APPSTORE_HOOK_SECRET" | "EVENTS_ADMIN_TOKEN", string>
type Resource = { id: string; attributes: Record<string, string> }

function appleToken(env: Env): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const now = Math.floor(Date.now() / 1000)
  const claims = { iss: env.ASC_API_ISSUER_ID, iat: now, exp: now + 600, aud: "appstoreconnect-v1" }
  const unsigned = `${part({ alg: "ES256", kid: env.ASC_API_KEY_ID, typ: "JWT" })}.${part(claims)}`
  const key = createPrivateKey(Buffer.from(env.ASC_API_KEY_P8_BASE64, "base64"))
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`
}

/** Wires every app for every agent, and returns how many apps there are and how many webhooks it finished setting up. */
export async function wireHooks(env: Env, fetcher: typeof fetch = fetch): Promise<{ apps: number; wired: number }> {
  const send = async (method: string, url: string, headers: Record<string, string>, body?: string) => {
    const response = await fetcher(url, { method, headers: { "content-type": "application/json", ...headers }, body })
    const text = await response.text()
    if (!response.ok) {
      const code = text.match(/"code"\s*:\s*"([\w.]+)"/)?.[1] ?? ""
      throw new Error(`${method} ${new URL(url).pathname}: ${response.status} ${code}`)
    }
    return JSON.parse(text)
  }
  const authorization = `Bearer ${appleToken(env)}`
  const apple = (method: string, path: string, data?: object) =>
    send(method, `${APPLE}/v1/${path}`, { authorization }, data && JSON.stringify({ data }))
  const list = async (path: string): Promise<Resource[]> => (await apple("GET", path)).data

  for (const agent of AGENTS) {
    await send("PUT", `${RELAY}/v1/agents/${agent}`, { authorization: `Bearer ${env.EVENTS_ADMIN_TOKEN}` },
      JSON.stringify({ secrets: { appstore: env.APPSTORE_HOOK_SECRET } }))
  }
  const apps = await list("apps?limit=200")
  let wired = 0
  for (const app of apps) {
    const hooks = await list(`apps/${app.id}/webhooks?limit=200`)
    for (const agent of AGENTS) {
      const hookUrl = `${RELAY}/v1/hooks/${agent}/appstore`
      const url = `${hookUrl}?app=${encodeURIComponent(app.attributes.name!.split(":")[0]!)}`
      const name = `${agent} events`
      const attributes = { enabled: true, eventTypes: EVENT_TYPES, secret: env.APPSTORE_HOOK_SECRET, url }
      const hook: Resource = hooks.find((h) => h.attributes.url!.split("?")[0] === hookUrl) ??
        (await apple("POST", "webhooks", {
          type: "webhooks",
          attributes: { ...attributes, name: `${name} (state not sent yet)` },
          relationships: { app: { data: { type: "apps", id: app.id } } },
        })).data
      if (hook.attributes.name !== name) {
        const versions = await list(`apps/${app.id}/appStoreVersions?limit=200`)
        versions.sort((a, b) => Date.parse(b.attributes.createdDate!) - Date.parse(a.attributes.createdDate!))
        const newest = versions.filter((v, i) => versions.findIndex((w) => w.attributes.platform === v.attributes.platform) === i)
        for (const { id, attributes: v } of newest) {
          const state = { platform: v.platform, versionString: v.versionString, newState: v.appVersionState }
          const body = JSON.stringify({ data: { type: "appStoreVersionState", id: `${id}:${v.appVersionState}`, attributes: state } })
          const signature = createHmac("sha256", env.APPSTORE_HOOK_SECRET).update(body).digest("hex")
          await send("POST", url, { "x-apple-signature": `hmacsha256=${signature}` }, body)
        }
        wired += 1
      }
      await apple("PATCH", `webhooks/${hook.id}`, { type: "webhooks", id: hook.id, attributes: { ...attributes, name } })
    }
  }
  return { apps: apps.length, wired }
}
