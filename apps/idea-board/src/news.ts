// Tells an app's own server that somebody has news, so it can send the notification in the app's words. Only people who
// asked are told about, and it never says who they are or what anybody typed.
import type { Board } from "./board"
import type { Fetch } from "./github"
import { logEvent } from "./log"

/** Cloudflare lets one alarm make only so many requests. The next alarm has the rest. */
const AT_ONCE = 40
const PATIENCE_MS = 10 * 1000
const FAILED_MS = 60 * 1000

/** Sends what's due. What doesn't get through is tried again in a minute, so the same news can come twice. */
export async function tellPeople(board: Board, url: string, fetcher: Fetch, now: () => number): Promise<void> {
  const { due } = board.news()
  // What didn't get through may have been looked at in the app since.
  if (due.length === 0) return board.newsWent(null)
  if (board.newsAt()! > now()) return
  const answers = await Promise.all(due.slice(0, AT_ONCE).map(async (news): Promise<string | null> => {
    try {
      const { to, kind, ideas } = news
      const response = await fetcher(url, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to, kind, ideas: ideas.map(({ id }) => id) }),
        redirect: "manual", signal: AbortSignal.timeout(PATIENCE_MS),
      })
      await response.body?.cancel()
      if (response.status === 410) board.noNews(news.person, to)
      else if (response.ok) board.told(news)
      else return String(response.status)
      return null
    } catch (error) {
      return String(error)
    }
  }))
  const failed = answers.filter((why) => why !== null)
  board.newsWent(failed.length === 0 ? null : now() + FAILED_MS)
  if (answers.length > failed.length) logEvent({ component: "idea-board", event: "news", message: "told an app's server who has news", meta: { app: board.app, people: answers.length - failed.length } })
  if (failed.length > 0) logEvent({ level: "error", component: "idea-board", event: "news_failed", message: "an app's server didn't take somebody's news", meta: { app: board.app, people: failed.length, reason: failed[0] } })
}
