// What notices when a board has stopped. Each kind of thing that's stuck is one issue here, where our agents take their work
// from, and it closes itself once nothing is stuck any more. The issue is public, so it never says what somebody typed.
import { randomUUID } from "node:crypto"
import { FLAG_MS, type Board, type Stuck } from "./board"
import type { Issues } from "./github"
import { logEvent } from "./log"

/** Where our agents look. */
export const STUCK_REPO = "ourostack/ouro-work-substrate"
const FAILED_MS = 60 * 1000
const OVERLAP_MS = 60 * 1000
const DOOR = "`docs/idea-board.md` says how to use the agents' door."

const SAYS: Record<Stuck["kind"], { title: string; body: string }> = {
  answers: {
    title: "an idea or a report has waited over an hour for an answer",
    body: `Somebody sent an idea, or reported one, and has heard nothing. Look at the newest runs of \`decide-ideas.yml\` and at the \`ouro-idea-board\` Worker's log, fix what stopped it, and check that the answer goes out. Until it's fixed you can answer by hand. ${DOOR}`,
  },
  builds: {
    title: "nothing is being built",
    body: "A yes has had no issue for an hour, or yeses have waited a day with nobody building any of them, or one has been with somebody for a week. The app's repository has their issues, opened by `ouro-idea-boards[bot]`. Find out why the hand-out isn't giving them to anybody, or why whoever has one stopped, and get them moving.",
  },
  back: {
    title: "a yes came back without being built",
    body: `Somebody wanted it and was told yes. Then its issue was closed without building it, or it didn't work in the app twice. Read these, then either reopen the issue with what the next try needs, or tell everybody who wanted it no, with the reason. \`GET /v1/agents/boards/<app>/waiting\` lists each under \`back\`. ${DOOR}`,
  },
  owner: {
    title: "the owner has something to decide",
    body: `First look up what the owner has already said about each one, and answer for them where that settles it. Ask them about the rest where they'll see it, as one line for each with how many people want it, and send their answer with \`"for": "owner"\`. When one has waited a week, decide it yourself from what they've said before. Never say no only because nobody looked. ${DOOR}`,
  },
}

const markerOf = (key: string) => `<!-- ouro-idea-board: ${key} -->`
const bodyOf = ({ kind, lines }: Stuck, repo: string | null, key: string) =>
  [SAYS[kind].body, ...(lines.length > 0 ? [lines.map((line) => `- ${kind === "back" ? repo : ""}${line}`).join("\n")] : []), "This closes by itself once it's sorted out.", markerOf(key)].join("\n\n")

/** Opens, refreshes and closes them. `repo` is where the app is built, or null when its board doesn't build. One that fails is tried again in a minute, and the rest go on. */
export async function keepStuck(board: Board, app: string, repo: string | null, issues: () => Promise<Issues>, now: () => number): Promise<void> {
  const builds = repo !== null
  if ((board.stuckAt(builds) ?? Infinity) > now()) return
  // Kept before asking, so whatever ends this half way leaves GitHub time to show an issue before it's looked for.
  board.holdStuck(now() + FAILED_MS)
  const stuck = new Map(board.stuck(builds).filter(({ at }) => at <= now()).map((one) => [one.kind, one]))
  let failed = false
  for (const kind of Object.keys(SAYS) as Stuck["kind"][]) {
    const one = stuck.get(kind)
    const flag = board.flag(kind)
    if (flag === null ? !one : flag.number !== null && one && flag.looked_at > now() - FLAG_MS) continue
    try {
      const hub = await issues()
      const key = flag?.key ?? randomUUID()
      const number = flag === null ? null : flag.number ?? await hub.find(markerOf(key), flag.begun - OVERLAP_MS)
      if (!one) {
        if (number !== null && (await hub.read(number))?.open) await hub.change(number, { state: "closed", state_reason: "completed" })
        board.unflag(kind)
        continue
      }
      const body = bodyOf(one, repo, key)
      if (number === null) {
        board.flagging(kind, key)
        const opened = await hub.open(`${app}'s idea board: ${SAYS[kind].title}`, body)
        board.flagged(kind, opened)
        logEvent({ level: "warn", component: "idea-board", event: "stuck", message: "something on a board is stuck, and our agents have been told", meta: { app, kind, issue: opened } })
        continue
      }
      const issue = await hub.read(number)
      if (issue === null) {
        // Deleted, so the next look opens another.
        board.unflag(kind)
        continue
      }
      // Closed by hand while it's still stuck, so it wasn't sorted out.
      if (!issue.open || issue.body !== body) await hub.change(number, { state: "open", body })
      board.flagged(kind, number)
    } catch (error) {
      failed = true
      logEvent({ level: "error", component: "idea-board", event: "stuck_failed", message: "our agents couldn't be told that something is stuck", meta: { app, kind, reason: String(error) } })
    }
  }
  if (!failed) board.holdStuck(0)
}
