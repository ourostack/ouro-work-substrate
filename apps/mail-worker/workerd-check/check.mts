// Run: node apps/mail-worker/workerd-check/check.mts (after npm run build). Starts the check Worker in workerd with
// wrangler dev, then decrypts what it sealed with Node, the way the harness reads mail.
import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import protocol from "@ouro.bot/work-protocol"

// A port nothing else on the machine holds.
const port = await new Promise<number>((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number }
    probe.close(() => resolve(port))
  })
})
const config = fileURLToPath(new URL("wrangler.jsonc", import.meta.url))
const dev = spawn("npx", ["--yes", "wrangler@4.156.2", "dev", "--config", config, "--port", String(port)], {
  stdio: ["ignore", "inherit", "inherit"],
})
try {
  let body: { privateKeyPem: string; payload: Parameters<typeof protocol.decryptMailPayload>[0] } | undefined
  for (let attempt = 0; attempt < 90 && !body; attempt += 1) {
    body = await fetch(`http://127.0.0.1:${port}/`).then((response) => response.json(), () => undefined)
    if (!body) await sleep(2000)
  }
  if (!body?.payload) throw new Error(`the check Worker answered ${JSON.stringify(body).slice(0, 300)}`)
  const opened = protocol.decryptMailPayload(body.payload, body.privateKeyPem).toString("utf-8")
  if (opened !== "sealed in workerd") throw new Error(`decrypted ${JSON.stringify(opened)}`)
  console.log("Mail sealed in workerd opens in Node.")
} finally {
  dev.kill()
}
