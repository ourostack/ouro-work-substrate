// Which repositories send GitHub events to each agent. scripts/github-hooks.ts makes the webhooks from this list, and the
// relay answers `GET /v1/agents/:agent/sources` from it. It lives in the relay's folder so that changing it deploys the
// relay. Node runs the script without a build, so this file imports nothing.

/** The one agent that hears every repository of ours. GitHub is asked for that list each day, so nothing here holds it. */
export const HEARS_EVERY_REPO = "slugger"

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

/** The repositories listed for an agent, or null for the agent whose whole list the relay doesn't know. */
export function reposFor(agent: string): string[] | null {
  if (agent === HEARS_EVERY_REPO) return null
  // An agent may be named `constructor`, which every object has.
  return Object.hasOwn(AGENT_REPOS, agent) ? AGENT_REPOS[agent]! : []
}
