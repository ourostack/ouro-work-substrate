import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { drawingModel } from "./draw.mts"
import { pagesOf } from "./pages.mts"

const dir = mkdtempSync(join(tmpdir(), "idea-pages-"))
test.after(() => rmSync(dir, { recursive: true }))

const kept = (name: string, more: object = {}) => ({ id: 7, name, expired: false, ...more })
const github = (answers: Record<string, () => Response>) => (async (url: URL | string) => {
  const found = Object.entries(answers).find(([part]) => String(url).includes(part))
  return found ? found[1]() : new Response("", { status: 404 })
}) as typeof fetch

test("an app's pages come from its newest run that saved some", async () => {
  const id = "7C877600-D217-4935-A9A9-8614E5B3D44F"
  const png = Buffer.alloc(24)
  png.writeUInt32BE(300, 16)
  png.writeUInt32BE(600, 20)
  writeFileSync(join(dir, "a.png"), png)
  writeFileSync(join(dir, "b.txt"), " →Application, 0x1, pid: 1, label: 'Poopalz'\n    Window (Main), 0x2, {{0.0, 0.0}, {100.0, 200.0}}\n      Button, 0x4, {{10.0, 20.4}, {30.0, 40.0}}, identifier: 'wheel.drop', label: 'Send'\n")
  writeFileSync(join(dir, "manifest.json"), JSON.stringify([{ attachments: [
    { exportedFileName: "b.txt", suggestedHumanReadableName: `feel-page Drop 0_0_${id}.txt` },
    { exportedFileName: "a.png", suggestedHumanReadableName: `feel-page Drop 0_1_${id}.png` },
  ] }]))
  execFileSync("zip", ["-q", "-j", join(dir, "made.zip"), ...["a.png", "b.txt", "manifest.json"].map((name) => join(dir, name))])
  const pages = await pagesOf("some/app", join(dir, "out"), "token", github({
    "pages.yml/runs": () => Response.json({ workflow_runs: [{ id: 3 }, { id: 2 }, { id: 1 }] }),
    "runs/3/": () => Response.json({ artifacts: [kept("test-logs")] }),
    "runs/2/": () => Response.json({ artifacts: [kept("feel-pages-2", { expired: true })] }),
    "runs/1/": () => Response.json({ artifacts: [kept("feel-pages-1")] }),
    "artifacts/7/zip": () => new Response(readFileSync(join(dir, "made.zip"))),
  }))
  assert.deepEqual(Object.keys(pages!), ["Drop 0"])
})

test("an app that saves no pages has none, and GitHub failing isn't that", async () => {
  const to = join(dir, "none")
  assert.equal(await pagesOf("some/app", to, "token", github({})), null)
  assert.equal(await pagesOf("some/app", to, "token", github({ "pages.yml/runs": () => Response.json({ workflow_runs: [] }) })), null)
  await assert.rejects(pagesOf("some/app", to, "token", github({ "pages.yml/runs": () => new Response("", { status: 503 }) })), /503/)
})

test("the drawing model is shown the picture, and asked again after a dropped connection", async () => {
  const sent: any[] = []
  const answers = [() => { throw new TypeError("fetch failed") }, () => new Response('data: {"choices":[{"delta":{"content":"a "}}]}\n\ndata: {"choices":[]}\n\ndata: {"choices":[{"delta":{"content":"dot"}}]}\n\ndata: [DONE]\n\n')]
  const ask = drawingModel({ url: "https://board.example/model", token: async () => "token", signal: new AbortController().signal, fetcher: (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string))
    return answers.shift()!()
  }) as unknown as typeof fetch })
  assert.equal(await ask("Look.", Buffer.from("png")), "a dot")
  assert.equal(sent.length, 2)
  assert.equal(sent[1].messages[0].content[1].image_url.url, `data:image/png;base64,${Buffer.from("png").toString("base64")}`)
})

test("a cut-off answer is an error that doesn't quote it", async () => {
  const ask = drawingModel({ url: "https://board.example/model", token: async () => "token", signal: new AbortController().signal, fetcher: async () => new Response('data: {"choices":[{"delta":{"content":"a private wo') })
  await assert.rejects(ask("Draw.", null), (error: Error) => !error.message.includes("private"))
})
