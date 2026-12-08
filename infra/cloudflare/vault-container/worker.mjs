// Cloudflare Worker + Durable Object Container router for Vaultwarden (`vault.ouro.bot`).
// Requires external Postgres (`DATABASE_URL` secret) and `RSA_KEY_PEM` secret so container restarts keep tokens valid.
import { DurableObject } from "cloudflare:workers";

const PORT = 8080;
const SLEEP_AFTER_MS = 15 * 60 * 1000;
const START_TIMEOUT_MS = 25_000;

export class VaultContainer extends DurableObject {
  async ensureStarted() {
    const container = this.ctx.container;
    if (!container.running) {
      const env = {
        DOMAIN: this.env.VAULT_DOMAIN || "https://vault.ouro.bot",
        ROCKET_PORT: String(PORT),
        ROCKET_ADDRESS: "0.0.0.0",
        SIGNUPS_ALLOWED: "false",
        INVITATIONS_ALLOWED: "true",
        ...(this.env.DATABASE_URL ? { DATABASE_URL: this.env.DATABASE_URL } : {}),
        ...(this.env.ADMIN_TOKEN ? { ADMIN_TOKEN: this.env.ADMIN_TOKEN } : {}),
        ...(this.env.RSA_KEY_PEM ? { RSA_KEY_PEM: this.env.RSA_KEY_PEM } : {}),
      };
      container.start({ enableInternet: true, env });
    }
    await this.ctx.storage.setAlarm(Date.now() + SLEEP_AFTER_MS);
    const tcp = container.getTcpPort(PORT);
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const probe = await tcp.fetch("http://127.0.0.1/alive");
        if (probe.ok) return tcp;
      } catch {
        // Container is still booting; retry briefly.
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    throw new Error("Vaultwarden container did not become ready on /alive");
  }

  async alarm() {
    if (this.ctx.container?.running) {
      this.ctx.container.signal(15);
    }
  }

  async fetch(request) {
    const tcp = await this.ensureStarted();
    return tcp.fetch(request);
  }
}

export default {
  async fetch(request, env) {
    const stub = env.VAULT_CONTAINER.get(env.VAULT_CONTAINER.idFromName("vault-primary"));
    return stub.fetch(request);
  },
};
