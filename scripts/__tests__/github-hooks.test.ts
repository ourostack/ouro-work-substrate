import { execFileSync } from "node:child_process"
import { describe, expect, it } from "vitest"
import { AGENT_REPOS, EVENTS, wireAgentHooks, wireGithubHooks } from "../github-hooks"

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
        if (id) {
          expect(body).toEqual({ active: true, events: EVENTS }) // A PATCH with a config but no secret removes the secret.
          Object.assign(mine.find((h) => h.id === Number(id))!, body)
        }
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

  it("adds an agent's own webhook beside Slugger's, on its repositories only, and corrects only its own", async () => {
    const mine = "https://events.ouro.bot/v1/hooks/ouroboros/github"
    const sluggers = hook(1, ["push"], false)
    const hooks: Record<string, any[]> = Object.fromEntries(AGENT_REPOS.ouroboros!.map((name) => [name, [structuredClone(sluggers)]]))
    const writes: string[] = []
    const fetcher = (async (input: string, init: { method: string; body?: string }) => {
      const [, name, id] = new URL(input).pathname.match(/^\/repos\/(.+?)\/hooks(?:\/(\d+))?$/)!
      if (init.method !== "GET") {
        const body = JSON.parse(init.body!)
        writes.push(`${init.method} ${name} ${id ?? ""}`.trim())
        if (id) {
          expect(body).toEqual({ active: true, events: EVENTS })
          Object.assign(hooks[name!]!.find((h) => h.id === Number(id)), body)
        }
        else hooks[name!]!.push({ id: 60, ...body })
      }
      return Response.json(hooks[name!])
    }) as unknown as typeof fetch

    expect(await wireAgentHooks("ouroboros", "token", "own", fetcher)).toEqual(AGENT_REPOS.ouroboros)
    expect(await wireAgentHooks("ouroboros", "token", "own", fetcher)).toEqual([])
    for (const name of AGENT_REPOS.ouroboros!) {
      expect(hooks[name]).toEqual([sluggers, { id: 60, name: "web", active: true, events: EVENTS, config: { url: mine, content_type: "json", secret: "own" } }])
    }
    const first = AGENT_REPOS.ouroboros![0]!
    hooks[first]![1].active = false
    expect(await wireAgentHooks("ouroboros", "token", "own", fetcher)).toEqual([first])
    expect(writes.at(-1)).toBe(`PATCH ${first} 60`)
    expect(hooks[first]![0]).toEqual(sluggers)
  })

  it("refuses an unknown agent or an empty secret before calling GitHub", async () => {
    const never = (async () => { throw new Error("called") }) as unknown as typeof fetch
    await expect(wireAgentHooks("nobody", "token", "own", never)).rejects.toThrow("nobody is not in AGENT_REPOS")
    await expect(wireAgentHooks("ouroboros", "token", "", never)).rejects.toThrow("secret for ouroboros is empty")
  })

  it("loads in plain Node, which is how Slugger's daily run starts it, with the relay's list", () => {
    const script = 'console.log(JSON.stringify((await import("./scripts/github-hooks.ts")).AGENT_REPOS))'
    const printed = execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { encoding: "utf8" })
    expect(JSON.parse(printed)).toEqual(AGENT_REPOS)
  })

  it("stops on a refused call and names it", async () => {
    const refused = (async () => new Response("", { status: 403 })) as unknown as typeof fetch
    await expect(wireGithubHooks("token", "shh", refused)).rejects.toThrow("GET orgs/ourostack/repos?per_page=100&page=1: 403")
  })
})
