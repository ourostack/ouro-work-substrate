// Points our GitHub repositories at the event relay, each with the same events. An event missing from a webhook is never
// sent, so a monitor waiting for it hears nothing and nothing fails (docs/event-relay.md). Run it after changing EVENTS;
// a run that finds nothing to change writes nothing.

export const EVENTS = ["check_suite", "issue_comment", "issues", "pull_request", "pull_request_review"]
const HOOK_URL = "https://events.ouro.bot/v1/hooks/slugger/github"
/** Where the repositories are listed, and whether one with no webhook gets one: every one of ours in an organization. */
const LISTS = [
  { path: "orgs/ourostack/repos", create: true },
  { path: "orgs/spoonjoy/repos", create: true },
  { path: "user/repos?affiliation=owner", create: false },
]

type Repo = { full_name: string; archived: boolean; fork: boolean }
type Hook = { id: number; active: boolean; events: string[]; config: { url: string } }

/** Makes or corrects each webhook, and returns the repositories it changed. */
export async function wireGithubHooks(token: string, secret: string, fetcher: typeof fetch = fetch): Promise<string[]> {
  const github = async (method: string, path: string, body?: object) => {
    const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" }
    const response = await fetcher(`https://api.github.com/${path}`, { method, headers, body: body && JSON.stringify(body) })
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`)
    return response.json()
  }
  const changed: string[] = []
  for (const { path, create } of LISTS) {
    for (let page = 1, more = true; more; page += 1) {
      const repos: Repo[] = await github("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`)
      more = repos.length === 100
      for (const repo of repos.filter((r) => !r.archived)) {
        const hooks: Hook[] = await github("GET", `repos/${repo.full_name}/hooks?per_page=100`)
        const hook = hooks.find((h) => h.config.url === HOOK_URL)
        if (hook ? hook.active && hook.events.toSorted().join() === EVENTS.join() : !create || repo.fork) continue
        if (hook) await github("PATCH", `repos/${repo.full_name}/hooks/${hook.id}`, { active: true, events: EVENTS })
        else {
          const config = { url: HOOK_URL, content_type: "json", secret }
          await github("POST", `repos/${repo.full_name}/hooks`, { name: "web", active: true, events: EVENTS, config })
        }
        changed.push(repo.full_name)
      }
    }
  }
  return changed
}
