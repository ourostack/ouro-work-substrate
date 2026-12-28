import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { openDoor } from "./model.mts"

/** The board, as far as the door uses it. */
async function board(answer: { status: number; type: string; body: string[] }) {
  const asked: { url: string | undefined; auth: string | undefined; body: string }[] = []
  const server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    asked.push({ url: request.url, auth: request.headers.authorization, body })
    response.writeHead(answer.status, { "content-type": answer.type })
    for (const part of answer.body) response.write(part)
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { asked, to: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/agents/model/chat/completions`, close: () => { server.closeAllConnections(); server.close() } }
}

test("asks the board's model with a fresh token each time, and passes on what it says", async () => {
  const there = await board({ status: 200, type: "text/event-stream", body: ["data: one\n\n", "data: [DONE]\n\n"] })
  let tokens = 0
  const door = await openDoor({ to: there.to, token: async () => `t${++tokens}`, log: assert.fail })
  try {
    for (const count of [1, 2]) {
      const reply = await fetch(`${door.url}/chat/completions`, { method: "POST", headers: { authorization: "Bearer the-agents-own" }, body: `{"n":${count}}` })
      assert.equal(reply.headers.get("content-type"), "text/event-stream")
      assert.equal(await reply.text(), "data: one\n\ndata: [DONE]\n\n")
    }
    assert.deepEqual(there.asked, [1, 2].map((n) => ({ url: "/v1/agents/model/chat/completions", auth: `Bearer t${n}`, body: `{"n":${n}}` })))
  } finally {
    door.close()
    there.close()
  }
})

test("leads nowhere but the model", async () => {
  const there = await board({ status: 200, type: "application/json", body: ["{}"] })
  const door = await openDoor({ to: there.to, token: async () => "t", log: assert.fail })
  try {
    for (const [method, path] of [["GET", "/chat/completions"], ["POST", "/../boards/rehearsal/next"], ["POST", "/chat/completions/../../boards"], ["GET", "/models"]] as const) {
      assert.equal((await fetch(`${door.url}${path}`, { method })).status, 404, `${method} ${path}`)
    }
    assert.deepEqual(there.asked, [])
  } finally {
    door.close()
    there.close()
  }
})

test("says a model failed without saying what it was asked", async () => {
  const there = await board({ status: 502, type: "application/json", body: ['{"error":"a secret"}'] })
  const lines: string[] = []
  const door = await openDoor({ to: there.to, token: async () => "t", log: (line) => lines.push(line) })
  try {
    assert.equal((await fetch(`${door.url}/chat/completions`, { method: "POST", body: "a brick" })).status, 502)
    there.close()
    assert.equal((await fetch(`${door.url}/chat/completions`, { method: "POST", body: "a brick" })).status, 502)
    assert.deepEqual(lines, ["the model answered 502", "the model couldn't be reached"])
  } finally {
    door.close()
    there.close()
  }
})
