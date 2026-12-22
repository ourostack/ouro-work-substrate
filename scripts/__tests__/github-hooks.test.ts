import { describe, expect, it } from "vitest"
import { EVENTS, wireGithubHooks } from "../github-hooks"

const URL_ = "https://events.ouro.bot/v1/hooks/slugger/github"
const hook = (id: number, events: string[], active = true) => ({ id, active, events, config: { url: URL_ } })

describe("GitHub hooks", () => {
  it("hooks our organizations' repositories, corrects stale webhooks, and changes nothing on the next run", async () => {
    const repo = (full_name: string, more = {}) => ({ full_name, archived: false, fork: false, ...more })
    const filler = Array.from({ length: 98 }, (_, i) => repo(`ourostack/old-${i}`, { archived: true }))
    const lists: Record<string, object[]> = {
      "/orgs/ourostack/repos": [repo("ourostack/new"), repo("ourostack/stale"), ...filler, repo("ourostack/page-two"), repo("ourostack/fork", { fork: true })],
      "/orgs/spoonjoy/repos": [repo("spoonjoy/off")],
      "/user/repos": [repo("ari/hooked"), repo("ari/unhooked")],
    }
    const hooks: Record<string, ReturnType<typeof hook>[]> = {
      // What ouro-ui#6927 met: every event but `issues`.
      "ourostack/stale": [hook(1, ["check_suite", "issue_comment", "pull_request", "pull_request_review"])],
      "spoonjoy/off": [hook(2, EVENTS, false)],
      "ari/hooked": [{ ...hook(9, ["push"]), config: { url: "https://elsewhere.test" } }, hook(3, EVENTS.toReversed())],
    }
    const writes: string[] = []
    const fetcher = (async (input: string, init: { method: string; body?: string }) => {
      const url = new URL(input)
      const page = Number(url.searchParams.get("page"))
      if (lists[url.pathname]) return Response.json(lists[url.pathname]!.slice((page - 1) * 100, page * 100))
      const [, name, id] = url.pathname.match(/^\/repos\/(.+?)\/hooks(?:\/(\d+))?$/)!
      const mine = (hooks[name!] ??= [])
      if (init.method !== "GET") {
        const body = JSON.parse(init.body!)
        writes.push(`${init.method} ${name}`)
        if (id) Object.assign(mine.find((h) => h.id === Number(id))!, body)
        else {
          expect(body).toMatchObject({ name: "web", config: { url: URL_, content_type: "json", secret: "shh" } })
          mine.push({ id: 50, ...body })
        }
      }
      return Response.json(mine)
    }) as unknown as typeof fetch

    const changed = ["ourostack/new", "ourostack/stale", "ourostack/page-two", "spoonjoy/off"]
    expect(await wireGithubHooks("token", "shh", fetcher)).toEqual(changed)
    expect(writes).toEqual(["POST ourostack/new", "PATCH ourostack/stale", "POST ourostack/page-two", "PATCH spoonjoy/off"])
    for (const name of changed) expect(hooks[name]![0]).toMatchObject({ active: true, events: EVENTS })
    expect(await wireGithubHooks("token", "shh", fetcher)).toEqual([])
  })

  it("stops on a refused call and names it", async () => {
    const refused = (async () => new Response("", { status: 403 })) as unknown as typeof fetch
    await expect(wireGithubHooks("token", "shh", refused)).rejects.toThrow("GET orgs/ourostack/repos?per_page=100&page=1: 403")
  })
})
