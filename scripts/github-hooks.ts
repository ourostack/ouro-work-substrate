// Points our GitHub repositories at the event relay, each with the same events. An event missing from a webhook is never
// sent, so a monitor waiting for it hears nothing and nothing fails (docs/event-relay.md). Run it after changing EVENTS;
// a run that finds nothing to change writes nothing.

export const EVENTS = ["check_suite", "issue_comment", "issues", "pull_request", "pull_request_review"]
const hookUrl = (agent: string) => `https://events.ouro.bot/v1/hooks/${agent}/github`
/**
 * The agents besides Slugger that hear GitHub, and only the repositories each works in: every one of ours would store
 * about 28,600 events a day (docs/event-relay.md) for each of them. Each agent has a webhook secret of its own.
 */
export const AGENT_REPOS: Record<string, string[]> = {
  ouroboros: [
    "ourostack/ouroboros",
    "ourostack/desk",
    "ourostack/housesitter",
    "ourostack/shepherd",
    "ourostack/.github",
    "arimendelow/desk",
  ],
}
/** Where the repositories are listed, and whether one with no webhook gets one: every one of ours in an organization. */
const LISTS = [
  { path: "orgs/ourostack/repos", create: true },
  { path: "orgs/spoonjoy/repos", create: true },
  { path: "user/repos?affiliation=owner", create: false },
]

type Repo = { full_name: string; archived: boolean; fork: boolean }
type Hook = { id: number; active: boolean; events: string[]; config: { url: string } }

type Github = (method: string, path: string, body?: object) => Promise<any>

function githubApi(token: string, fetcher: typeof fetch): Github {
  return async (method, path, body) => {
    const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" }
    const response = await fetcher(`https://api.github.com/${path}`, { method, headers, body: body && JSON.stringify(body) })
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`)
    return response.json()
  }
}

/** Makes or corrects one agent's webhook on one repository, leaving every other webhook alone. True if it wrote. */
async function wireRepo(github: Github, repo: string, agent: string, secret: string, create: boolean): Promise<boolean> {
  const hooks: Hook[] = await github("GET", `repos/${repo}/hooks?per_page=100`)
  const hook = hooks.find((h) => h.config.url === hookUrl(agent))
  if (hook ? hook.active && hook.events.toSorted().join() === EVENTS.join() : !create) return false
  if (hook) await github("PATCH", `repos/${repo}/hooks/${hook.id}`, { active: true, events: EVENTS })
  else {
    const config = { url: hookUrl(agent), content_type: "json", secret }
    await github("POST", `repos/${repo}/hooks`, { name: "web", active: true, events: EVENTS, config })
  }
  return true
}

/**
 * Makes or corrects each of Slugger's webhooks, and returns the repositories it changed. Slugger runs this daily with
 * only its own secret, so it must never make another agent's webhook: the relay would refuse every delivery.
 */
export async function wireGithubHooks(token: string, secret: string, fetcher: typeof fetch = fetch): Promise<string[]> {
  const github = githubApi(token, fetcher)
  const changed: string[] = []
  for (const { path, create } of LISTS) {
    for (let page = 1, more = true; more; page += 1) {
      const repos: Repo[] = await github("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`)
      more = repos.length === 100
      for (const repo of repos.filter((r) => !r.archived)) {
        if (await wireRepo(github, repo.full_name, "slugger", secret, create && !repo.fork)) changed.push(repo.full_name)
      }
    }
  }
  return changed
}

/** Makes or corrects the webhooks of an agent in `AGENT_REPOS`, with that agent's own secret. */
export async function wireAgentHooks(agent: string, token: string, secret: string, fetcher: typeof fetch = fetch): Promise<string[]> {
  const repos = AGENT_REPOS[agent]
  if (!repos) throw new Error(`${agent} is not in AGENT_REPOS`)
  if (!secret) throw new Error(`the webhook secret for ${agent} is empty`)
  const github = githubApi(token, fetcher)
  const changed: string[] = []
  for (const repo of repos) if (await wireRepo(github, repo, agent, secret, true)) changed.push(repo)
  return changed
}
