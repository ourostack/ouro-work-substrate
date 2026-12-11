import * as fs from "node:fs"
import * as path from "node:path"
import { describe, expect, it } from "vitest"

function readFile(relativePath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relativePath), "utf-8")
}

function parseJsonc(relativePath: string): Record<string, unknown> {
  const raw = readFile(relativePath)
  const stripped = raw
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
  return JSON.parse(stripped) as Record<string, unknown>
}

describe("Cloudflare-only deployment and probe contract", () => {
  it("retires deploy-azure.yml and deploys all production Workers via deploy-cloudflare.yml", () => {
    expect(fs.existsSync(path.resolve(process.cwd(), ".github/workflows/deploy-azure.yml"))).toBe(false)

    const deployWorkflow = readFile(".github/workflows/deploy-cloudflare.yml")
    expect(deployWorkflow).toContain("--config apps/mail-worker/wrangler.jsonc")
    expect(deployWorkflow).toContain("--config apps/vault-control/wrangler.jsonc")
    expect(deployWorkflow).toContain("--config apps/trip-control/wrangler.jsonc")
    expect(deployWorkflow).not.toContain("wrangler.cloudflare.jsonc")
  })

  it("configures ouro-mail and staging ouro-mail-cf with pure Cloudflare R2 and Email Sending", () => {
    for (const configPath of ["apps/mail-worker/wrangler.jsonc", "apps/mail-worker/wrangler.cloudflare.jsonc"]) {
      const config = parseJsonc(configPath) as {
        r2_buckets?: Array<{ binding: string; bucket_name: string }>
        send_email?: Array<{ name: string }>
        vars?: Record<string, string>
      }

      expect(config.r2_buckets).toEqual([{ binding: "MAIL_R2", bucket_name: "ouro-mailroom" }])
      expect(config.send_email).toEqual([{ name: "SEND_EMAIL" }])
      expect(config.vars).toEqual({
        MAIL_DOMAIN: "ouro.bot",
        MAIL_STORAGE_BACKEND: "r2",
        MAIL_CONTAINER: "ouro-mailroom",
        MAIL_REGISTRY_BLOB: "registry/mailroom.json",
      })
      for (const key of Object.keys(config.vars ?? {})) {
        expect(key).not.toMatch(/^(AZURE_|ACS_)/)
      }
    }
  })

  it("probes ouro.bot MX and round-trip delivery exclusively through Cloudflare", () => {
    const probe = readFile(".github/workflows/mx-probe.yml")
    expect(probe).toContain("\\.mx\\.cloudflare\\.net\\.$")
    expect(probe).toContain("https://mail.ouro.bot")
    expect(probe).toContain("/v1/outbound/send")
    expect(probe).toContain("/v1/blobs?prefix=message-index/$PROBE/")
    expect(probe).toContain("secrets.MAIL_CONTROL_ADMIN_TOKEN")
    expect(probe).not.toContain("azure/login")
    expect(probe).not.toContain("az communication")
    expect(probe).not.toContain("az storage")
  })
})
