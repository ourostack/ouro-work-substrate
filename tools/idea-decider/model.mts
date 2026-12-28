// A door on this machine to the model the board asks for us. The agent has read a stranger's words, so it's never given the
// job's token: it asks here, this adds the token, and nothing but the model can be reached this way.
import { createServer } from "node:http"
import { Readable } from "node:stream"
import type { AddressInfo } from "node:net"

export interface Door {
  /** What the agent is told the model's address is. */
  url: string
  close(): void
}

export async function openDoor({ to, token, log }: { to: string; token: () => Promise<string>; log: (line: string) => void }): Promise<Door> {
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/chat/completions") return void response.writeHead(404).end()
    const gone = new AbortController()
    response.on("close", () => gone.abort())
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const reply = await fetch(to, { method: "POST", headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" }, body: Buffer.concat(chunks), signal: gone.signal })
      if (!reply.ok) log(`the model answered ${reply.status}`)
      response.writeHead(reply.status, { "content-type": reply.headers.get("content-type") ?? "application/json" })
      Readable.fromWeb(reply.body as never).on("error", () => response.destroy()).pipe(response)
    } catch {
      // The agent was stopped, or the board couldn't be reached. A stopped agent isn't waiting for this.
      if (!gone.signal.aborted) log("the model couldn't be reached")
      if (response.headersSent) response.destroy()
      else response.writeHead(502).end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  server.unref()
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close() } }
}
