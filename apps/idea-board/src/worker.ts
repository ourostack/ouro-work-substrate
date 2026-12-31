// Cloudflare Worker entrypoint for the idea board. The Worker checks the route, the app, the phone's id and the body's
// size, then hands the request to the app's Durable Object, which owns its ideas. Contract: docs/idea-board.md.
import { createHash, timingSafeEqual } from "node:crypto"
import { answer, MAX_LINE, shown } from "./agents"
import { Board, BoardError, personFor, type SqlLike, type State } from "./board"
import { BOARDS, READ_BY, type BoardConfig } from "./boards"
import { checkWorkflow, issuesIn, startDeciding, type Fetch, type Issues } from "./github"
import { keepIssues } from "./issues"
import { logEvent } from "./log"
import { askModel } from "./model"
import { tellPeople } from "./news"
import { BadForm, read, type AiLike } from "./reader"
import { keepStuck, STUCK_REPO } from "./stuck"

export const MAX_WORDS = 2000
/** A picture, in base64. One stored value holds 2 MB. */
export const MAX_PHOTO = 1_900_000
export const MAX_BODY_BYTES = 2_000_000
/** A drawing is two pictures. */
export const MAX_DRAWING_BYTES = 4_000_000

const IDEA_ID = /^[0-9A-Za-z][0-9A-Za-z.-]{15,63}$/
const PHONE_ID = /^[A-Za-z0-9_-]{32,128}$/
const VERSION = /^\d{1,6}(\.\d{1,6}){0,3}$/
const MAX_FIND = 200
/** Nobody can guess it, so whoever has it may send there. */
const SEND_TO = /^[A-Za-z0-9_-]{32,200}$/
/** How many ideas one alarm reads before it sets the next. */
const READS = 20
/** How long a run of the workflow has to pick up the idea it was started for before another is started, and how soon GitHub is asked again when it refuses. */
const PICK_UP_MS = 10 * 60 * 1000
const REFUSED_MS = 60 * 1000
/** A run that has just started takes what comes in meanwhile, so no more start for this long. */
const SPREAD_MS = 2 * 60 * 1000
/** How many waiting ideas are worth another run, and the most that start at once. */
const IDEAS_A_RUN = 5
const MAX_RUNS = 3
/** How the Worker tells a board which agent it let in. It's set on every request, so nobody outside can claim it. */
const AGENT_HEADER = "x-idea-agent"
/** What the phone shows, by the name it was sent under. */
const SHOWN: Record<string, State> = { sent: "sent", asked: "asked", deciding: "deciding", kept: "kept", no: "no", yes: "idea", idea: "idea", building: "building", in: "in" }
/** How every JPEG starts, in base64. */
const JPEG = "/9j/"
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown
  get(id: never): { fetch(request: Request): Promise<Response> }
}

export interface IdeaBoardEnv {
  IDEA_BOARDS: DurableObjectNamespaceLike
  AI: AiLike
  /** What our agents send. Unset, their door is shut. */
  IDEAS_AGENT_TOKEN?: string
}

export interface DurableObjectStateLike {
  storage: { sql: SqlLike; setAlarm(at: number): Promise<void>; transactionSync<T>(change: () => T): T }
}

function failure(status: number, code: string, error: string): Response {
  return Response.json({ ok: false, code, error }, { status })
}

/** Turns a failure into its answer, and logs it without anything a person wrote. */
function rejected(error: unknown, app: string): Response {
  if (error instanceof BoardError) return failure(error.status, error.code, error.message)
  logEvent({ level: "error", component: "idea-board", event: "request_failed", message: "idea board request failed", meta: { app, reason: String(error) } })
  return failure(500, "failed", "something broke here; try again")
}

/** The phone's id, or null when it has none yet. */
function phone(request: Request): string | null {
  const header = request.headers.get("authorization")
  if (header === null) return null
  const id = header.match(/^Bearer\s+(\S+)$/i)?.[1] ?? ""
  if (!PHONE_ID.test(id)) throw new BoardError(401, "bad_phone_id", "send the phone's random id as Authorization: Bearer <32 to 128 letters, digits, - or _>")
  return id
}

const digest = (secret: string) => createHash("sha256").update(secret).digest()

/** Lets in an agent holding our token, or the workflow that answers ideas. Says which. */
async function checkAgent(request: Request, token: string | undefined, now: number, fetcher: Fetch): Promise<"ours" | "workflow"> {
  const sent = request.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? ""
  if (sent.split(".").length === 3) {
    await checkWorkflow(sent, now, fetcher)
    return "workflow"
  }
  if (!token) throw new BoardError(503, "no_agent_token", "IDEAS_AGENT_TOKEN isn't set on this Worker, so our agents can't be let in yet")
  if (!timingSafeEqual(digest(sent), digest(token))) throw new BoardError(401, "not_an_agent", "this needs Authorization: Bearer <IDEAS_AGENT_TOKEN>")
  return "ours"
}

async function readBody(request: Request, max = MAX_BODY_BYTES): Promise<ArrayBuffer> {
  const tooBig = new BoardError(413, "too_big", `that's over ${max} bytes; send a smaller picture`)
  if (Number(request.headers.get("content-length") ?? "0") > max) throw tooBig
  const body = await request.arrayBuffer()
  if (body.byteLength > max) throw tooBig
  return body
}

/** Not ok when a board is broken, or stuck without being able to tell our agents, which only somebody outside can notice. */
async function health(env: IdeaBoardEnv): Promise<Response> {
  const stuck: string[] = []
  for (const app of Object.keys(BOARDS)) {
    try {
      const response = await env.IDEA_BOARDS.get(env.IDEA_BOARDS.idFromName(app) as never).fetch(new Request(`https://idea-board/v1/agents/boards/${app}/untold`))
      if ((await response.json() as { untold?: boolean }).untold === false) continue
    } catch (error) {
      logEvent({ level: "error", component: "idea-board", event: "no_board", message: "a board couldn't be reached", meta: { app, reason: String(error) } })
    }
    stuck.push(app)
  }
  const ok = stuck.length === 0
  return Response.json({ ok, service: "ouro-idea-board", ...(ok ? {} : { stuck }) }, { status: ok ? 200 : 503 })
}

export function createIdeaBoardWorker(now: () => number = Date.now, fetcher: Fetch = fetch) {
  return {
    async fetch(request: Request, env: IdeaBoardEnv): Promise<Response> {
      const parts = new URL(request.url).pathname.split("/").filter(Boolean)
      if (parts.length === 1 && parts[0] === "health") return health(env)
      const agent = parts[1] === "agents"
      const app = (agent ? parts[3] : parts[2]) ?? ""
      const headers = new Headers(request.headers)
      headers.delete(AGENT_HEADER)
      try {
        if (parts[0] === "v1" && agent) {
          headers.set(AGENT_HEADER, await checkAgent(request, env.IDEAS_AGENT_TOKEN, now(), fetcher))
          if (parts.length === 3 && parts[2] === "boards" && request.method === "GET") return Response.json({ boards: Object.entries(BOARDS).map(([name, board]) => ({ app: name, ...board })) })
          // Where the deciding agent's model answers. Its address ends the way OpenAI's does, because that's what the agent adds to the one it's given.
          if (parts.slice(2).join("/") === "model/chat/completions" && request.method === "POST") {
            return await askModel(env.AI, await readJson(new Request(request.url, { method: "POST", body: await readBody(request, MAX_DRAWING_BYTES) })))
          }
        }
        if (parts[0] !== "v1" || parts[agent ? 2 : 1] !== "boards" || !Object.hasOwn(BOARDS, app)) throw new BoardError(404, "not_found", "no such board")
        if (!agent) phone(request)
        const body = request.method === "PUT" || request.method === "POST" ? await readBody(request, agent ? MAX_DRAWING_BYTES : MAX_BODY_BYTES) : undefined
        const forwarded = new Request(request.url, { method: request.method, headers, ...(body ? { body } : {}) })
        return await env.IDEA_BOARDS.get(env.IDEA_BOARDS.idFromName(app) as never).fetch(forwarded)
      } catch (error) {
        return rejected(error, app)
      }
    },
  }
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await request.text())
  } catch {
    parsed = null
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new BoardError(400, "bad_body", "the body must be a JSON object")
  return parsed as Record<string, unknown>
}

function parseWords({ words }: Record<string, unknown>): string {
  if (typeof words !== "string" || words.trim() === "" || words.length > MAX_WORDS) {
    throw new BoardError(400, "bad_words", `words must be 1 to ${MAX_WORDS} characters`)
  }
  return words.trim()
}

function isPicture(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_PHOTO && BASE64.test(value)
}

function parsePhoto({ photo = null }: Record<string, unknown>): string | null {
  if (photo !== null && !(isPicture(photo) && photo.startsWith(JPEG))) {
    throw new BoardError(400, "bad_photo", `photo must be a base64 JPEG, up to ${MAX_PHOTO} characters`)
  }
  return photo
}

function parseId(id: unknown): string {
  if (typeof id !== "string" || !IDEA_ID.test(id)) throw new BoardError(400, "bad_id", "an idea's id is a UUID the phone makes")
  return id
}

function parseSeen({ ideas }: Record<string, unknown>): [string, State][] {
  if (!Array.isArray(ideas)) throw new BoardError(400, "bad_ideas", "ideas must be a list of {id, state}")
  return ideas.map((idea) => {
    const { id, state } = Object(idea) as Record<string, unknown>
    if (typeof state !== "string" || !Object.hasOwn(SHOWN, state)) throw new BoardError(400, "bad_state", "state must be the state or place that was shown")
    return [parseId(id), SHOWN[state]!]
  })
}

/** One app's board over HTTP. */
export class BoardHandler {
  readonly board: Board
  /** Whether the app's own ideas have been looked at since this started, which a deploy makes it do again. */
  private hasOwn = false

  /** `appKey` is the GitHub App's private key. */
  constructor(
    private readonly state: DurableObjectStateLike, private readonly ai: AiLike, private readonly appKey?: string,
    private readonly now: () => number = Date.now, private readonly fetcher: Fetch = fetch, private readonly boards: Record<string, BoardConfig> = BOARDS,
  ) {
    this.board = new Board(state.storage.sql, now)
  }

  /** Reads what's waiting. An idea that can't be read now is tried again later, and the rest go on. */
  async alarm(): Promise<void> {
    for (let count = 0; count < READS; count++) {
      const next = this.board.toRead()
      if (next === null) break
      const { id, round } = next
      try {
        const ideas = await read(this.ai, next)
        this.state.storage.transactionSync(() => this.board.haveRead(id, round, ideas))
        logEvent({ component: "idea-board", event: "read", message: "read an idea", meta: { kinds: ideas.map(({ kind }) => kind), cut: ideas.some(({ said, board }) => said !== board), same: ideas.some(({ same }) => same !== null) } })
      } catch (error) {
        const badForm = error instanceof BadForm
        this.board.notRead(id, round, badForm)
        // Only a code: the model's own message could quote what somebody typed.
        logEvent({ level: "warn", component: "idea-board", event: "not_read", message: "an idea couldn't be read yet", meta: { reason: badForm ? error.message : String(error).match(/\b\d{4}\b/)?.[0] ?? "unknown" } })
      }
    }
    this.board.noteBuilding()
    this.board.goAhead()
    this.board.letGo()
    await this.callAgents()
    const repo = this.buildsIn()
    if (repo !== null) await keepIssues(this.board, () => this.issues(repo), this.now)
    await tellPeople(this.board, this.newsGoesTo(), this.fetcher, this.now)
    // Last, so what the above has just sorted out isn't stuck.
    await keepStuck(this.board, this.board.app ?? "", repo, () => this.issues(STUCK_REPO), this.now)
    await this.wake()
  }

  private async issues(repo: string): Promise<Issues> {
    if (!this.appKey) throw new Error("GITHUB_APP_PRIVATE_KEY isn't set")
    return issuesIn(repo, this.appKey, this.now(), this.fetcher)
  }

  /** The repository a yes becomes an issue in, or null when this board doesn't build. */
  private buildsIn(): string | null {
    const { app } = this.board
    const config = app === null ? undefined : this.boards[app]
    return config?.builds ? config.repo : null
  }

  /** Where the app takes its people's news, or null when it doesn't. */
  private newsGoesTo(): string | null {
    const { app } = this.board
    return (app === null ? undefined : this.boards[app]?.news) ?? null
  }

  /** Starts the workflow when something nobody has is waiting. Each run takes whatever's waiting, so a few are enough. */
  private async callAgents(): Promise<void> {
    const due = this.board.toCall().filter(({ at }) => at <= this.now())
    if (due.length === 0) return
    const runs = Math.min(MAX_RUNS, Math.ceil(due.length / IDEAS_A_RUN))
    let started = 0
    try {
      if (!this.appKey) throw new Error("GITHUB_APP_PRIVATE_KEY isn't set")
      for (; started < runs; started++) await startDeciding(this.appKey, this.now(), this.fetcher)
    } catch (error) {
      logEvent({ level: "error", component: "idea-board", event: "not_called", message: "the workflow that answers ideas couldn't be started", meta: { reason: String(error) } })
    }
    this.board.hold(this.now() + (started > 0 ? SPREAD_MS : REFUSED_MS))
    if (started === 0) return
    for (const one of due) this.board.called(one, this.now() + PICK_UP_MS)
    logEvent({ component: "idea-board", event: "called", message: "started the workflow that answers ideas", meta: { waiting: due.length, runs: started } })
  }

  private async wake(): Promise<void> {
    const due = [this.board.readAt(), this.board.goAheadAt(), this.board.letGoAt(), this.buildsIn() === null ? null : this.board.issuesAt(), this.newsGoesTo() === null ? null : this.board.newsAt(), this.board.stuckAt(this.buildsIn() !== null), ...this.board.toCall().map(({ at }) => at)].filter((at) => at !== null)
    if (due.length > 0) await this.state.storage.setAlarm(Math.max(Math.min(...due), this.now()))
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const [, who, ...path] = url.pathname.split("/").filter(Boolean)
    const agent = who === "agents"
    const [app, ...rest] = (agent ? path.slice(1) : path) as [string, ...string[]]
    try {
      this.board.app = app
      if (!this.hasOwn) {
        this.hasOwn = true
        await this.keepOwn(app)
      }
      const response = agent ? await this.agent(request, rest) : await this.handle(request, url, app, rest)
      if (request.method !== "GET") await this.wake()
      logEvent({ component: "idea-board", event: "request", message: "idea board request", meta: { app, ...(agent ? { agent } : {}), method: request.method, what: rest[2] !== undefined && rest[0] === "ideas" ? rest[2] : rest[0] ?? "page" } })
      return response
    } catch (error) {
      return rejected(error, app)
    }
  }

  /** Whatever is wrong with our own list, people's ideas go on. */
  private async keepOwn(app: string): Promise<void> {
    try {
      if (this.state.storage.transactionSync(() => this.board.keepOwn(this.boards[app]?.own ?? []))) await this.wake()
    } catch (error) {
      logEvent({ level: "error", component: "idea-board", event: "own_failed", message: "the app's own ideas couldn't be put up", meta: { app, reason: String(error) } })
    }
  }

  /** What our agents do. The Worker has checked their token. */
  private async agent(request: Request, rest: string[]): Promise<Response> {
    const { board } = this
    const what = `${request.method} ${[rest[0], ...rest.slice(2)].join("/")}`
    if (what === "GET waiting") return Response.json({ waiting: board.waitingList(), back: board.cameBack().map(({ id, round, number, line }) => ({ id, round, issue: number, line })) })
    if (what === "GET untold") return Response.json({ untold: board.untold(this.buildsIn() !== null) })
    if (what === "POST next") {
      const next = board.next()
      return Response.json({ next, beside: next === null ? [] : board.beside(next.id) })
    }
    const id = parseId(rest[1])
    if (what === "GET ideas/photo") return new Response(Buffer.from(board.photo(id), "base64"), { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } })
    if (what === "POST ideas/answer") {
      const body = await readJson(request)
      // The workflow's agent has read a stranger's words, so it never speaks for the owner.
      if ((body.for === "owner" || body.for === "back") && request.headers.get(AGENT_HEADER) !== "ours") throw new BoardError(403, "not_the_owner", "the owner's answer comes from an agent the owner told")
      return Response.json({ done: this.state.storage.transactionSync(() => answer(board, id, body)) })
    }
    if (what === "POST ideas/drawing") {
      const { round, screen, alone, says, none } = await readJson(request)
      if (typeof round !== "number" || (none !== true && (!isPicture(screen) || !isPicture(alone)))) {
        throw new BoardError(400, "bad_drawing", `a drawing is {round, screen, alone, says}: two base64 PNGs of up to ${MAX_PHOTO} characters, and up to ${MAX_LINE} characters saying what's in it. When there won't be one it's {round, none: true}`)
      }
      const drawing = none === true ? null : { screen: screen as string, alone: alone as string, says: shown(says, "says", MAX_LINE) }
      return Response.json({ done: this.state.storage.transactionSync(() => board.draw(id, round, drawing)) })
    }
    throw new BoardError(404, "not_found", "nothing there")
  }

  private async handle(request: Request, url: URL, app: string, rest: string[]): Promise<Response> {
    const { method } = request
    const phoneId = phone(request)
    const maybePerson = phoneId === null ? null : personFor(phoneId)
    const person = (): string => {
      if (maybePerson === null) throw new BoardError(401, "no_phone_id", "this needs the phone's random id as Authorization: Bearer <id>")
      return maybePerson
    }
    const version = url.searchParams.get("version")
    if (version !== null && !VERSION.test(version)) throw new BoardError(400, "bad_version", "version must look like 1.4 or 1.4.2")
    const viewer = { person: maybePerson, version }
    const { board } = this
    if (maybePerson !== null && version !== null) board.phoneHas(maybePerson, version)
    const address = (picture: string) => `${url.origin}/v1/boards/${app}/pictures/${picture}.png`
    const done = () => Response.json({ ok: true })
    // One that fails half way leaves nothing changed.
    const write = <T>(change: () => T) => this.state.storage.transactionSync(change)
    const page = (find: string) => Response.json({ open: board.open, readBy: READ_BY, ...board.page(viewer, find, address) })
    const back = (idea: string) => Response.json(board.one(idea, viewer, address))

    if (rest.length === 0 && method === "GET") {
      return page("")
    }
    if (rest[0] === "pictures" && rest.length === 3 && method === "GET") {
      const png = Buffer.from(board.picture(rest[1]!, rest[2]!.replace(/\.png$/, "")), "base64")
      return new Response(png, { headers: { "content-type": "image/png", "cache-control": "private, max-age=86400" } })
    }
    const what = `${method} ${[rest[0], ...rest.slice(2)].join("/")}`
    if (rest.length === 1) {
      if (what === "POST ideas") {
        const body = await readJson(request)
        const id = parseId(body.id)
        write(() => board.send(id, person(), parseWords(body), parsePhoto(body)))
        return back(id)
      }
      if (what === "DELETE ideas") {
        write(() => board.forget(person()))
        return done()
      }
      if (what === "PUT news") {
        const { to } = await readJson(request)
        if (to === null) board.noNews(person())
        else if (typeof to !== "string" || !SEND_TO.test(to)) throw new BoardError(400, "bad_to", "to must be 32 to 200 letters, digits, - or _ that nobody can guess, or null to stop")
        else if (this.newsGoesTo() === null) throw new BoardError(409, "no_news", "this app's server doesn't take news yet")
        else write(() => board.sendNews(person(), to, version))
        return done()
      }
      if (what === "POST find") {
        // In the body, because a URL ends up in logs.
        const { find } = await readJson(request)
        if (typeof find !== "string" || find.length > MAX_FIND) throw new BoardError(400, "bad_find", `find must be up to ${MAX_FIND} characters`)
        return page(find)
      }
      if (what === "POST seen") {
        for (const [idea, state] of parseSeen(await readJson(request))) board.seen(idea, person(), state)
        return done()
      }
      throw new BoardError(404, "not_found", "nothing there")
    }
    const id = parseId(rest[1])
    switch (what) {
      case "POST ideas/yes":
        write(() => board.confirm(id, person()))
        return back(id)
      case "PUT ideas/words": {
        const words = parseWords(await readJson(request))
        // Refused out here, because refusing inside would undo what it wrote.
        if (write(() => board.changeWords(id, person(), words)) === "not_here") throw new BoardError(404, "not_found", "no such idea of yours")
        return back(id)
      }
      case "DELETE ideas":
        write(() => board.takeBack(id, person()))
        return done()
      case "PUT ideas/want": {
        const { wanted } = await readJson(request)
        if (typeof wanted !== "boolean") throw new BoardError(400, "bad_wanted", "wanted must be true or false")
        if (wanted) board.want(id, person(), version)
        else board.unwant(id, person())
        return back(id)
      }
      case "POST ideas/report":
        write(() => board.report(id, person()))
        return done()
      default:
        throw new BoardError(404, "not_found", "nothing there")
    }
  }
}
