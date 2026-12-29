// Tells an app's own server that somebody has news, so it can send the notification in the app's words. Only people who
// asked are told about. It never says which ideas: anybody can read the board, so that would say who sent what.
import type { Board, News } from "./board"
import type { Fetch } from "./github"
import { logEvent } from "./log"

/** Cloudflare lets one alarm make only so many requests, and six at a time. The next alarm has the rest. */
const GROUPS = 7
const AT_ONCE = 6
const PATIENCE_MS = 10 * 1000

/** Null once the app's server has it, or why it doesn't. */
async function tell(board: Board, url: string, news: News, fetcher: Fetch): Promise<string | null> {
  const { person, to, kind, update } = news
  try {
    const response = await fetcher(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to, kind, update }), redirect: "manual", signal: AbortSignal.timeout(PATIENCE_MS),
    })
    await response.body?.cancel()
    if (response.status === 410) board.noNews(person, to)
    else if (response.ok) board.told(news)
    else throw new Error(String(response.status))
    return null
  } catch (error) {
    board.untaken(news)
    return String(error)
  }
}

/** Sends what's due. A reply can be lost, so the same news can come twice. `url` is null for an app that doesn't take any. */
export async function tellPeople(board: Board, url: string | null, fetcher: Fetch, now: () => number): Promise<void> {
  const listed = () => url === null ? [] : board.news().due
  board.onlyFailing(new Set(listed().map(({ person }) => person)))
  const failed: string[] = []
  let tried = 0
  for (let group = 0; group < GROUPS; group++) {
    // Listed again each time, because a group can take a while and somebody may have looked, or turned this off, meanwhile.
    const ready = listed().filter(({ nextAt }) => nextAt <= now()).slice(0, AT_ONCE)
    if (ready.length === 0) break
    tried += ready.length
    const answers = await Promise.all(ready.map((news) => tell(board, url!, news, fetcher)))
    failed.push(...answers.filter((why) => why !== null))
  }
  if (tried > failed.length) logEvent({ component: "idea-board", event: "news", message: "told an app's server who has news", meta: { app: board.app, sent: tried - failed.length } })
  if (failed.length > 0) logEvent({ level: "error", component: "idea-board", event: "news_failed", message: "an app's server didn't take somebody's news", meta: { app: board.app, failed: failed.length, reason: failed[0] } })
}
