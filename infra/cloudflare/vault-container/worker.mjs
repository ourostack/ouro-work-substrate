// Cloudflare Worker + Durable Object Container router for Vaultwarden (`vault.ouro.bot`).
// Requires external Postgres (`DATABASE_URL` secret) and `RSA_KEY_PEM` secret so container restarts keep tokens valid.
import { DurableObject } from "cloudflare:workers";

const PORT = 8080;
const SLEEP_AFTER_MS = 15 * 60 * 1000;
const START_TIMEOUT_MS = 25_000;

export class VaultContainer extends DurableObject {
  async ensureStarted() {
    const container = this.ctx.container;
    const tcp = container.getTcpPort(PORT);
    const deadline = Date.now() + START_TIMEOUT_MS;
    let lastError = "container not ready";
    while (Date.now() < deadline) {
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
        try {
          container.start({ enableInternet: true, env });
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          await new Promise((resolve) => setTimeout(resolve, 400));
          continue;
        }
      }
      try {
        const probe = await tcp.fetch("http://container/alive");
        if (probe.ok) {
          await this.ctx.storage.setAlarm(Date.now() + SLEEP_AFTER_MS);
          return tcp;
        }
        lastError = `alive HTTP ${probe.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    throw new Error(`Vaultwarden container did not become ready on /alive: ${lastError}`);
  }

  async alarm() {
    if (this.ctx.container?.running) {
      this.ctx.container.signal(15);
    }
  }

  async fetch(request) {
    try {
      const tcp = await this.ensureStarted();
      const upstream = new URL(request.url);
      upstream.protocol = "http:";
      const headers = new Headers(request.headers);
      headers.set("x-forwarded-proto", "https");
      return await tcp.fetch(
        new Request(upstream.toString(), {
          method: request.method,
          headers,
          body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
          redirect: "manual",
        }),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return new Response(`Vaultwarden container unavailable: ${reason}`, { status: 503, headers: { "content-type": "text/plain" } });
    }
  }
}

export default {
  async fetch(request, env) {
    const stub = env.VAULT_CONTAINER.get(env.VAULT_CONTAINER.idFromName("vault-primary"));
    return stub.fetch(request);
  },
};
