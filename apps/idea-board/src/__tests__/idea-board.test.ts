import { generateKeyPairSync, sign } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Board, hasVersion, isCutOf, PAGE, personFor, type Answer, type Job, type Other, type Page, type SqlLike, type Waiting, type Yours } from "../board"
import { CONTACT, MAX_LINE } from "../agents"
import { BOARDS, type BoardConfig, type OwnIdea } from "../boards"
import { forgetKeys, type Fetch } from "../github"
import { BoardHandler, createIdeaBoardWorker, MAX_BODY_BYTES, MAX_DRAWING_BYTES, MAX_WORDS, type IdeaBoardEnv } from "../worker"

/** Cloudflare's SqlStorage shape over an in-memory SQLite database. */
function memorySql(): SqlLike {
  const db = new DatabaseSync(":memory:")
  return { exec: (query, ...bindings) => db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[] }
}

const HOUR = 60 * 60 * 1000
const JOB: Job = { title: "Mark a missed day on the wheel", body: "Show it where the day would be." }
const YES: Answer = { say: "yes", words: "a brick", line: "There'd be a brick on the wheel.", ask: false, bug: false, job: JOB }
const phoneId = (name: string) => name.padEnd(32, "x")
const ideaId = (name: string) => `idea-${name}`.padEnd(16, "x")
const PHOTO = Buffer.from("\xff\xd8\xffa photo", "latin1").toString("base64")

const drawingOf = (name: string) => ({ screen: Buffer.from(`${name} screen`).toString("base64"), alone: Buffer.from(`${name} alone`).toString("base64"), says: `A ${name} on the wheel` })
const BRICK = ideaId("brick")

function service({ appKey, github, boards }: { appKey?: string; github?: Fetch; boards?: Record<string, BoardConfig> } = {}) {
  let time = 1_800_000_000_000
  const sql = memorySql()
  const alarms: number[] = []
  const asked: { typed: string; already: { n: number; words: string }[] }[] = []
  /** What the model says next; by default, that it's one plain idea. */
  const replies: unknown[] = []
  const ai = {
    run: async (_model: string, input: Record<string, any>) => {
      asked.push(JSON.parse(input.messages[1].content))
      const reply = replies.shift() ?? { ideas: [{ said: asked.at(-1)!.typed, kind: "idea", board: asked.at(-1)!.typed, same: 0 }] }
      if (reply instanceof Error) throw reply
      return typeof reply === "function" ? reply() : { choices: [{ message: { content: typeof reply === "string" ? reply : JSON.stringify(reply) } }] }
    },
  }
  /** Like the real one, it undoes everything when the change throws. */
  const transactionSync = <T>(change: () => T): T => {
    sql.exec("SAVEPOINT change")
    try {
      return change()
    } catch (error) {
      sql.exec("ROLLBACK TO change")
      throw error
    } finally {
      sql.exec("RELEASE change")
    }
  }
  const handler = new BoardHandler({ storage: { sql, setAlarm: async (at) => { alarms.push(at) }, transactionSync } }, ai, appKey, () => time, github, boards)
  // The other apps' boards, with nothing on them.
  const quiet = { fetch: async () => Response.json({ untold: false }) }
  const env: IdeaBoardEnv = { IDEA_BOARDS: { idFromName: (name: string) => name, get: (name: unknown) => name === "rehearsal" ? handler : quiet }, AI: ai, IDEAS_AGENT_TOKEN: "agents-only" }
  const worker = createIdeaBoardWorker(() => time, github)
  const call = (method: string, path: string, who: string | null = null, body?: unknown) =>
    worker.fetch(new Request(`https://ideas.example.test/v1/boards/rehearsal${path}`, {
      method,
      headers: who === null ? {} : { authorization: `Bearer ${phoneId(who)}` },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }), env)
  const ok = async (method: string, path: string, who: string | null = null, body?: unknown) => {
    const response = await call(method, path, who, body)
    expect(response.status, `${method} ${path}`).toBe(200)
    return response.json() as Promise<any>
  }
  /** One of our agents. */
  const us = (method: string, path: string, body?: unknown, token = "agents-only") =>
    worker.fetch(new Request(`https://ideas.example.test/v1/agents/boards${path}`, { method, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env)
  const next = async () => (await (await us("POST", "/rehearsal/next", {})).json()) as { next: Waiting | null; beside: { id: string; words: string; state: string }[] }
  /** What an answer came to: whether it counted, or the code it was refused with. */
  const say = async (id: string, body: Record<string, unknown>) => {
    const { done, code } = await (await us("POST", `/rehearsal/ideas/${id}/answer`, { round: 1, ...body })).json() as { done?: boolean; code?: string }
    return done ?? code
  }
  const send = (who: string, name: string, words = "a brick", photo?: string) => ok("POST", "/ideas", who, { id: ideaId(name), words, ...(photo ? { photo } : {}) }) as Promise<Yours>
  const reword = (who: string, name: string, words: string) => ok("PUT", `/ideas/${ideaId(name)}/words`, who, { words }) as Promise<Yours>
  const want = (who: string, name: string, wanted = true, query = "") => ok("PUT", `/ideas/${ideaId(name)}/want${query}`, who, { wanted }) as Promise<Other>
  const page = (who: string | null, query = "") => ok("GET", query, who) as Promise<Page & { open: boolean; readBy: string[] }>
  const unseen = async (who: string, query = "") => {
    const { yours, others } = await page(who, query)
    return [...yours, ...others].filter((item) => item.unseen)
  }
  const see = async (who: string, name: string, state: string) => ok("POST", "/seen", who, { ideas: [{ id: ideaId(name), state }] })
  const answer = (name: string, given: Answer = YES, round = 1, from?: "deciding") => handler.board.answer(ideaId(name), round, given, from)
  const read = (...said: unknown[]) => {
    replies.push(...said)
    return handler.alarm()
  }
  return { us, next, say, read, asked, alarms, now: () => time, board: handler.board, sql, env, worker, call, ok, send, reword, want, page, unseen, see, answer, pass: (ms: number) => { time += ms } }
}

let output: string[]
beforeEach(() => {
  output = []
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => output.push(String(chunk)) > 0)
})
afterEach(() => vi.restoreAllMocks())

describe("sending an idea", () => {
  it("shows it to nobody but its sender until it's answered and on the board", async () => {
    const { send, page, unseen, see, answer, call } = service()
    const sent = { id: BRICK, words: "a brick, says Ann of 1 Elm St", state: "sent", answer: null, line: null, drawing: null, spot: null, unseen: false, canChange: true, update: false }
    expect(await send("ann", "brick", "  a brick, says Ann of 1 Elm St ", PHOTO)).toEqual(sent)
    expect(await page("ann")).toEqual({ open: true, readBy: ["Cloudflare"], yours: [sent], others: [], more: false, new: null })
    expect((await page("bob")).others).toEqual([])
    expect((await call("PUT", `/ideas/${BRICK}/want`, "bob", { wanted: true })).status).toBe(404)

    expect(answer("brick", { ...YES, words: "a brick," } as Answer)).toBe(true)
    const seen = [{ id: BRICK, words: "a brick,", place: "idea", answer: null, line: "There'd be a brick on the wheel.", drawing: null, wanted: false, count: null, canReport: true, spot: null, unseen: false, update: false }]
    expect((await page("bob")).others).toEqual(seen)
    expect((await page(null)).others).toEqual(seen)
    expect((await page("ann")).others).toEqual([])
    expect(await unseen("ann")).toMatchObject([{ words: "a brick,", state: "yes", canChange: false }])
    await see("ann", "brick", "yes")
    expect(await unseen("ann")).toEqual([])
  })

  it("is the same idea when the same Send arrives twice, even once it's answered", async () => {
    const { send, page, answer, call } = service()
    await send("ann", "brick", "a brick", PHOTO)
    answer("brick", { ...YES, ask: true } as Answer)
    expect(await send("ann", "brick", "a brick", PHOTO)).toMatchObject({ state: "asked", unseen: true })
    expect((await page("ann")).yours).toHaveLength(1)
    // Somebody else's id is never theirs to send.
    expect((await call("POST", "/ideas", "bob", { id: BRICK, words: "mine" })).status).toBe(404)
  })

  it("shuts the box when nothing has been answered for three days, until something is", async () => {
    const { send, page, answer, pass } = service()
    await send("ann", "brick")
    pass(3 * 24 * HOUR - 1)
    await send("bob", "snake")
    expect((await page("bob")).open).toBe(true)
    pass(1)
    expect((await page("bob")).open).toBe(false)
    // An app that hasn't heard yet can still send.
    expect(await send("cat", "duck")).toMatchObject({ state: "sent" })
    answer("snake")
    expect((await page("bob")).open).toBe(true)
  })

  it("goes round again when its sender changes the words, and an answer to the old ones does nothing", async () => {
    const { board, send, reword, answer, call, sql } = service()
    await send("ann", "brick", "a brick", PHOTO)
    expect(board.draw(BRICK, 1, drawingOf("brick"))).toBe(false)
    answer("brick", { ...YES, ask: true } as Answer)
    expect(board.draw(BRICK, 1, drawingOf("brick"))).toBe(true)
    expect(await reword("ann", "brick", "a brick")).toMatchObject({ state: "asked" })
    expect(await reword("ann", "brick", "a snake")).toMatchObject({ state: "sent", words: "a snake", line: null, drawing: null, unseen: false })
    expect([...sql.exec("SELECT * FROM pictures")]).toEqual([])
    expect([...sql.exec("SELECT * FROM photos")]).toHaveLength(1)
    expect(answer("brick")).toBe(false)
    expect(board.draw(BRICK, 1, drawingOf("brick"))).toBe(false)
    expect(answer("brick", { ...YES, words: "a snake" } as Answer, 2)).toBe(true)
    const late = await call("PUT", `/ideas/${BRICK}/words`, "ann", { words: "a duck" })
    expect(late.status).toBe(409)
    expect(await late.json()).toMatchObject({ code: "answered" })
  })

  it("refuses an idea that arrives after its new words did, and leaves other people's alone", async () => {
    const { send, page, call } = service()
    const old = { id: BRICK, words: "a brick" }
    expect((await call("PUT", `/ideas/${BRICK}/words`, "ann", { words: "a red brick" })).status).toBe(404)
    await send("ann", "red", "a red brick")
    expect((await call("POST", "/ideas", "ann", old)).status).toBe(410)
    expect((await page("ann")).yours).toMatchObject([{ id: ideaId("red") }])

    await send("bob", "wall", "a wall")
    expect((await call("PUT", `/ideas/${ideaId("wall")}/words`, "ann", { words: "no wall" })).status).toBe(404)
    expect((await call("POST", "/ideas", "bob", { id: ideaId("wall"), words: "a wall" })).status).toBe(200)
    expect((await page("bob")).yours).toMatchObject([{ words: "a wall" }])
  })

  it("asks only the sender whether it's what they meant, and builds on yes", async () => {
    const { board, send, page, unseen, answer, ok, call } = service()
    await send("ann", "brick")
    expect((await call("POST", `/ideas/${BRICK}/yes`, "ann")).status).toBe(409)
    answer("brick", { ...YES, ask: true } as Answer)
    expect((await page("bob")).others).toEqual([])
    expect((await call("POST", `/ideas/${BRICK}/yes`, "bob")).status).toBe(404)
    expect(board.building(BRICK)).toBe(false)
    expect(await ok("POST", `/ideas/${BRICK}/yes`, "ann")).toMatchObject({ state: "yes" })
    await ok("POST", `/ideas/${BRICK}/yes`, "ann")
    expect(await unseen("ann")).toEqual([])
    expect((await page("bob")).others).toHaveLength(1)
  })

  it("tells its sender it's a no, being decided or kept off, and nobody else", async () => {
    const { send, page, unseen, answer } = service()
    await send("ann", "one", "give us money")
    answer("one", { say: "deciding", job: JOB })
    expect(await unseen("ann")).toMatchObject([{ state: "deciding", canChange: true }])
    answer("one", { say: "no", reason: "It would change what this is." }, 1, "deciding")
    expect(await unseen("ann")).toMatchObject([{ state: "no", answer: "It would change what this is." }])
    await send("ann", "two", "something nasty")
    answer("two", { say: "kept", reason: "It's unkind." })
    expect((await page("ann")).yours).toContainEqual(expect.objectContaining({ state: "kept", answer: "It's unkind." }))
    expect(await page("bob")).toMatchObject({ yours: [], others: [] })
    // A no can't be answered twice.
    expect(answer("one")).toBe(false)
  })

  it("keeps something broken off the board, and still tells its sender when it's mended", async () => {
    const { board, send, page, unseen, answer } = service()
    await send("ann", "bug", "the wheel sticks")
    answer("bug", { say: "yes", words: null, line: null, ask: false, bug: true, job: JOB })
    board.building(ideaId("bug"))
    expect((await page("bob")).others).toEqual([])
    board.isIn(ideaId("bug"), null, null)
    expect((await page("bob")).others).toEqual([])
    expect(await unseen("ann")).toMatchObject([{ state: "in", words: "the wheel sticks" }])
  })

  it("never lets the board's words be anything but the sender's own", async () => {
    const { send, answer } = service()
    await send("ann", "brick", "a brick from me")
    expect(() => answer("brick", { ...YES, words: "a nice brick" } as Answer)).toThrow("never reworded")
    expect(() => answer("brick", { ...YES, line: null, ask: true, words: null } as Answer)).toThrow("needs a line")
    expect(isCutOf("a  brick me", "a brick\nfrom me")).toBe(true)
    expect(isCutOf("me a brick", "a brick from me")).toBe(false)
    expect(isCutOf(" ", "a brick")).toBe(false)
  })
})

describe("wanting one", () => {
  it("tells forty people it's in, and never who any of them are", async () => {
    const { board, send, page, unseen, answer, want, see, pass } = service()
    await send("ann", "brick")
    answer("brick")
    const others = Array.from({ length: 39 }, (_, i) => `person${i}`)
    for (const who of others) await want(who, "brick")
    expect(await want("person0", "brick")).toMatchObject({ place: "idea", wanted: true, count: 39, unseen: false })
    expect((await page("stranger")).others[0]!.count).toBeNull()
    expect(board.building(BRICK)).toBe(true)
    expect(await unseen("person0")).toEqual([])
    expect(await unseen("ann")).toMatchObject([{ state: "yes" }])
    expect((await page("person0")).others[0]!.place).toBe("building")

    expect(board.isIn(BRICK, "1.4", { spot: "wheel.brick", name: "the brick" })).toBe(true)
    expect(board.isIn(BRICK, "1.4", null)).toBe(false)
    expect(await unseen("ann", "?version=1.4.0")).toMatchObject([{ state: "in", spot: "wheel.brick", update: false }])
    for (const who of others) expect(await unseen(who, "?version=1.4.0")).toMatchObject([{ place: "in", spot: "wheel.brick", update: false }])
    expect(await unseen("stranger", "?version=1.4")).toEqual([])
    const text = JSON.stringify(await page("person0", "?version=1.4"))
    for (const who of ["ann", "person"]) expect(text).not.toContain(who)

    // The copy on this phone hasn't got it: it's still being built, until a day after.
    expect((await page("person0", "?version=1.3")).others[0]).toMatchObject({ place: "building", spot: null })
    pass(24 * HOUR)
    expect(await unseen("person0", "?version=1.3")).toMatchObject([{ place: "in", update: true }])
    await see("person0", "brick", "in")
    expect(await unseen("person0", "?version=1.4")).toEqual([])
  })

  it("keeps an answer the phone never got as news, however late the seen", async () => {
    const { send, unseen, see, answer, sql } = service()
    await send("ann", "brick")
    answer("brick", { say: "deciding", job: JOB })
    await unseen("ann")
    answer("brick", YES, 1, "deciding")
    await unseen("ann")
    await see("ann", "brick", "deciding")
    expect(await unseen("ann")).toMatchObject([{ state: "yes" }])
    await see("ann", "brick", "yes")
    await see("ann", "brick", "deciding")
    expect(await unseen("ann")).toEqual([])
    await see("ann", "nothing", "yes")
    expect([...sql.exec("SELECT * FROM shown")]).toHaveLength(1)
  })

  it("is undone by a second tap, and does nothing on your own", async () => {
    const { send, page, answer, want } = service()
    await send("ann", "brick")
    answer("brick")
    await want("ann", "brick")
    await want("bob", "brick")
    expect((await want("cat", "brick")).count).toBe(2)
    expect(await want("bob", "brick", false)).toMatchObject({ wanted: false, count: null })
    await want("bob", "brick", false)
    expect((await page("cat")).others[0]!.count).toBe(1)
  })

  it("still tells somebody who taps one their own copy hasn't got yet", async () => {
    const { board, send, unseen, answer, want } = service()
    await send("ann", "brick")
    answer("brick")
    board.building(BRICK)
    board.isIn(BRICK, "2.0", null)
    expect(await want("cat", "brick", true, "?version=2.0")).toMatchObject({ place: "in", unseen: false })
    expect(await unseen("cat", "?version=2.0")).toEqual([])
    expect(await want("bob", "brick", true, "?version=1.9")).toMatchObject({ place: "building", unseen: false })
    expect(await unseen("bob", "?version=1.9")).toEqual([])
    expect(await unseen("bob", "?version=2.0")).toMatchObject([{ place: "in" }])
  })

  it("hides one from whoever reported it, at once", async () => {
    const { send, page, answer, want, ok, call } = service()
    await send("ann", "brick")
    answer("brick")
    await want("bob", "brick")
    await ok("POST", `/ideas/${BRICK}/report`, "bob")
    await ok("POST", `/ideas/${BRICK}/report`, "bob")
    expect((await page("bob")).others).toEqual([])
    expect((await page("cat")).others).toHaveLength(1)
    expect((await call("POST", `/ideas/${BRICK}/report`, "ann")).status).toBe(409)
  })

  it("mentions the newest thing somebody else asked for once, and never the one before it", async () => {
    const { board, send, page, answer, want, see, pass } = service()
    for (const name of ["old", "new"]) {
      await send("ann", name)
      answer(name)
      board.building(ideaId(name))
      board.isIn(ideaId(name), null, { spot: `wheel.${name}`, name: `the ${name}` })
      pass(1)
    }
    expect((await page("bob")).new).toEqual({ id: ideaId("new"), spot: "wheel.new", name: "the new" })
    await see("bob", "new", "in")
    expect((await page("bob")).new).toBeNull()
    expect((await page("ann")).new).toBeNull()
    expect((await page(null)).new).toBeNull()
    await want("cat", "new")
    expect((await page("cat")).new).toBeNull()
  })
})

describe("the same idea twice", () => {
  it("joins the second to the first, asks only the first, and tells both", async () => {
    const { board, send, reword, page, unseen, answer, ok } = service()
    await send("ann", "first")
    await send("bob", "second", "put a brick in")
    expect(board.join(ideaId("second"), 1, ideaId("first"))).toBe(true)
    answer("first", { ...YES, ask: true } as Answer)
    board.draw(ideaId("first"), 1, drawingOf("brick"))
    expect((await page("bob")).yours).toMatchObject([{ state: "sent", answer: null, line: null, drawing: null, unseen: false }])
    await ok("POST", `/ideas/${ideaId("first")}/yes`, "ann")
    expect(await unseen("bob")).toMatchObject([{ state: "yes", answer: "This one's already on its way.", words: "put a brick in", drawing: { says: "A brick on the wheel" }, canChange: true }])
    expect((await page("bob")).others).toEqual([])
    // Joined to the wrong one: new words split it off, and leave the first as it was.
    expect(await reword("bob", "second", "a snake")).toMatchObject({ state: "sent", answer: null, words: "a snake" })
    expect((await page("bob")).others).toHaveLength(1)
  })

  it("reads the joined one by itself when the first is kept off the board", async () => {
    const { board, send, page, answer } = service()
    await send("ann", "first", "a brick for Ann of 1 Elm St")
    await send("bob", "second")
    board.join(ideaId("second"), 1, ideaId("first"))
    answer("first", { say: "kept", reason: "It has an address in it." })
    expect((await page("bob")).yours).toMatchObject([{ state: "sent", answer: null }])
    expect(() => board.join(ideaId("second"), 2, ideaId("first"))).toThrow("isn't there any more")
    expect(answer("second", YES, 2)).toBe(true)
  })

  it("tells somebody once when they'd already wanted the one theirs is joined to", async () => {
    const { board, send, unseen, answer, want } = service()
    await send("ann", "first")
    answer("first")
    await want("bob", "first")
    await send("bob", "second")
    board.join(ideaId("second"), 1, ideaId("first"))
    await want("bob", "first")
    expect((await unseen("bob")).map((item) => item.id)).toEqual([ideaId("second")])
  })

  it("never joins an idea to itself, to one that's gone, to a joined one or after its words changed", async () => {
    const { board, send, page } = service()
    for (const [who, name] of [["ann", "a"], ["bob", "b"], ["cat", "c"]] as const) await send(who, name)
    expect(() => board.join(ideaId("a"), 1, ideaId("a"))).toThrow("isn't there any more")
    expect(() => board.join(ideaId("a"), 1, ideaId("none"))).toThrow("isn't there any more")
    expect(board.join(ideaId("a"), 2, ideaId("b"))).toBe(false)
    board.join(ideaId("a"), 1, ideaId("b"))
    expect(() => board.join(ideaId("c"), 1, ideaId("a"))).toThrow("isn't there any more")
    // Joining the one others are joined to brings them along.
    expect(board.join(ideaId("b"), 1, ideaId("c"))).toBe(true)
    board.answer(ideaId("c"), 1, YES)
    expect((await page("ann")).yours[0]!.state).toBe("yes")
  })

  it("reads the joined one again by itself when the first changes or goes before it's on the board", async () => {
    const { board, send, reword, page, ok, answer } = service()
    await send("ann", "first")
    await send("bob", "second")
    board.join(ideaId("second"), 1, ideaId("first"))
    await reword("ann", "first", "a snake")
    expect(answer("second", YES, 2)).toBe(true)
    await send("cat", "third")
    board.join(ideaId("third"), 1, ideaId("first"))
    await ok("DELETE", `/ideas/${ideaId("first")}`, "ann")
    expect((await page("cat")).yours[0]!.state).toBe("sent")
    expect(answer("third", YES, 2)).toBe(true)
  })
})

describe("taking it back", () => {
  it("takes the words and leaves our line and drawing for whoever still wants it", async () => {
    const { board, send, page, answer, want, ok, call, sql } = service()
    await send("ann", "brick", "a brick", PHOTO)
    answer("brick")
    board.draw(BRICK, 1, drawingOf("brick"))
    await want("bob", "brick")
    await ok("DELETE", `/ideas/${BRICK}`, "ann")
    expect((await page("bob")).others).toMatchObject([{ words: null, line: "There'd be a brick on the wheel.", drawing: { says: "A brick on the wheel" }, wanted: true, count: null, canReport: false }])
    expect((await page("ann")).yours).toEqual([])
    expect([...sql.exec("SELECT * FROM photos")]).toEqual([])
    expect((await call("DELETE", `/ideas/${BRICK}`, "bob")).status).toBe(404)
  })

  it("takes the idea too when nobody else wants it or there was no line", async () => {
    const { board, send, page, answer, want, ok, call, sql } = service()
    await send("ann", "alone")
    answer("alone")
    board.draw(ideaId("alone"), 1, drawingOf("brick"))
    await ok("DELETE", `/ideas/${ideaId("alone")}`, "ann")
    await ok("DELETE", `/ideas/${ideaId("alone")}`, "ann")
    expect([...sql.exec("SELECT * FROM pictures")]).toEqual([])
    await send("ann", "plain")
    answer("plain", { ...YES, line: null } as Answer)
    await want("bob", "plain")
    await ok("DELETE", `/ideas/${ideaId("plain")}`, "ann")
    expect((await page("bob")).others).toEqual([])
    expect((await call("PUT", `/ideas/${ideaId("plain")}/want`, "bob", { wanted: false })).status).toBe(404)
    expect((await call("POST", "/ideas", "ann", { id: ideaId("plain"), words: "a brick" })).status).toBe(410)
  })

  it("leaves the others who sent the same thing the answer they were given", async () => {
    const { board, send, page, answer, ok } = service()
    for (const [who, name] of [["ann", "first"], ["bob", "second"], ["cat", "third"]] as const) await send(who, name, `a brick for ${who}`)
    board.join(ideaId("second"), 1, ideaId("first"))
    board.join(ideaId("third"), 1, ideaId("first"))
    answer("first", { say: "no", reason: "There's one already." })
    await ok("DELETE", `/ideas/${ideaId("first")}`, "ann")
    for (const who of ["bob", "cat"]) expect((await page(who)).yours).toMatchObject([{ state: "no", answer: "There's one already.", words: `a brick for ${who}` }])
    await ok("DELETE", `/ideas/${ideaId("third")}`, "cat")
    expect((await page("bob")).yours).toHaveLength(1)
  })

  it("deletes everything a phone ever sent, wanted, saw or reported", async () => {
    const { send, page, answer, want, ok, sql } = service()
    await send("ann", "one", "words of Ann's")
    for (const [who, name] of [["bob", "two"], ["cat", "three"]] as const) {
      await send(who, name)
      answer(name)
    }
    await want("ann", "two")
    await page("ann")
    await ok("POST", `/ideas/${ideaId("three")}/report`, "ann")
    await ok("DELETE", "/ideas", "ann")
    await ok("DELETE", "/ideas", "ann")
    const left = ["ideas", "wants", "shown", "reports", "photos", "gone"].map((table) => JSON.stringify([...sql.exec(`SELECT * FROM ${table}`)])).join()
    expect(left).not.toContain("Ann's")
    expect(left).not.toContain(personFor(phoneId("ann")))
  })
})

describe("the page", () => {
  it("puts what's in first, then what's being built, then the newest ideas, and finds the rest by typing", async () => {
    const { board, send, page, answer, pass, ok, want } = service()
    for (let i = 0; i <= PAGE; i++) {
      await send("ann", `n${i}`, `idea number${i}`)
      answer(`n${i}`, { ...YES, words: i === 0 ? null : `idea number${i}`, line: i === 0 ? "The oldest" : null } as Answer)
      pass(1)
    }
    const first = await page("bob")
    expect(first.others).toHaveLength(PAGE)
    expect(first.others[0]!.words).toBe(`idea number${PAGE}`)
    expect(first.more).toBe(true)
    expect((await ok("POST", "/find", "bob", { find: "OLDEST" })).others.map((item: Other) => item.id)).toEqual([ideaId("n0")])
    board.building(ideaId("n0"))
    board.building(ideaId("n1"))
    board.isIn(ideaId("n1"), null, null)
    expect((await page("bob")).others.slice(0, 3).map((item) => item.place)).toEqual(["in", "building", "idea"])
    // News for whoever wanted one is never past the end.
    for (let i = 2; i <= PAGE; i++) {
      pass(1)
      board.building(ideaId(`n${i}`))
      board.isIn(ideaId(`n${i}`), null, null)
    }
    await want("cat", "n0")
    pass(-1000)
    board.isIn(ideaId("n0"), null, null)
    expect((await page("bob")).others.map((item) => item.id)).not.toContain(ideaId("n0"))
    expect((await page("cat")).others).toContainEqual(expect.objectContaining({ id: ideaId("n0"), place: "in", unseen: true }))
    expect(hasVersion("1.10", "1.9.9")).toBe(true)
    expect(hasVersion("1.4", "1.4.1")).toBe(false)
  })

  it("gives a drawing's two pictures an address nobody can guess", async () => {
    const { board, send, answer, page, worker, env } = service()
    await send("ann", "brick")
    answer("brick", { ...YES, words: null, line: null } as Answer)
    expect((await page("bob")).others).toEqual([])
    board.draw(BRICK, 1, drawingOf("old"))
    board.draw(BRICK, 1, drawingOf("brick"))
    const { drawing } = (await page("bob")).others[0]!
    for (const which of ["screen", "alone"] as const) {
      const picture = await worker.fetch(new Request(drawing![which]), env)
      expect(picture.headers.get("content-type")).toBe("image/png")
      expect(await picture.text()).toBe(`brick ${which}`)
    }
    expect((await worker.fetch(new Request(drawing!.screen.replace("screen", "photo")), env)).status).toBe(404)
  })

  it("says a no once to whoever wanted it, and drops it from everybody else's board", async () => {
    const { send, answer, want, unseen, see, page, sql, ok, call } = service()
    await send("ann", "brick")
    answer("brick")
    await want("bob", "brick")
    sql.exec("UPDATE ideas SET state = 'no', reason = 'It didn''t work out.'")
    expect(await unseen("bob")).toMatchObject([{ place: "no", answer: "It didn't work out." }])
    expect((await page("cat")).others).toEqual([])
    expect(await want("bob", "brick")).toMatchObject({ place: "no" })
    await see("bob", "brick", "no")
    expect((await page("bob")).others).toEqual([])
    await ok("POST", `/ideas/${BRICK}/report`, "bob")
    expect((await call("POST", `/ideas/${BRICK}/report`, "cat")).status).toBe(404)
  })
})

describe("the app's own ideas", () => {
  const HAT: OwnIdea = { id: ideaId("hat"), words: "a hat for him", line: "He'd wear it on Sundays.", job: JOB }
  const SONG: OwnIdea = { id: ideaId("song"), words: "a song", job: JOB }
  const SHOES: OwnIdea = { id: ideaId("shoes"), words: "shoes for him", since: "1.2", at: { spot: "wheel.shoes", name: "his shoes" } }
  const start = (own: OwnIdea[]) => service({ boards: { rehearsal: { owner: "Ari", repo: "ourostack/duck", builds: false, own } } })

  it("are there from the start, in our order, with nobody behind them", async () => {
    const { page, want, call, board } = start([SHOES, SONG, HAT])
    const shown = { answer: null, drawing: null, wanted: false, count: null, canReport: false, unseen: false, update: false }
    expect(await page(null, "?version=1.2")).toMatchObject({ yours: [], more: false, new: null, others: [
      { ...shown, id: SHOES.id, words: "shoes for him", line: null, place: "in", spot: "wheel.shoes" },
      { ...shown, id: SONG.id, words: "a song", line: null, place: "idea", spot: null },
      { ...shown, id: HAT.id, words: "a hat for him", line: "He'd wear it on Sundays.", place: "idea", spot: null },
    ] })
    expect((await page("bob", "?version=1.2")).new).toEqual({ id: SHOES.id, spot: "wheel.shoes", name: "his shoes" })
    // The first to want one is alone, and the second hears of one other. We're never counted.
    expect(await want("bob", "hat")).toMatchObject({ wanted: true, count: null })
    expect(await want("cat", "hat")).toMatchObject({ count: 1 })
    await want("bob", "hat", false)
    await want("cat", "hat", false)
    board.letGo()
    expect((await page("bob")).others).toHaveLength(3)
    // Nobody can take one over by sending its id.
    expect((await call("POST", "/ideas", "bob", { id: HAT.id, words: "mine" })).status).toBe(404)
  })

  it("follow the list: once each, corrected, and gone when they leave it", async () => {
    const { page, board, send, say, read, next } = start([SONG, HAT])
    await page(null)
    expect(board.keepOwn([SONG, HAT])).toBe(false)
    expect(board.keepOwn([SONG, { ...HAT, words: "a big hat for him", line: undefined }])).toBe(false)
    expect((await page(null)).others).toMatchObject([{ words: "a song" }, { words: "a big hat for him", line: null }])
    // Somebody else asks for the same, and keeps it when ours goes.
    await send("ann", "same", "put a hat on him")
    await read()
    expect((await next()).beside.map(({ words }) => words)).toEqual([`a song: ${JOB.title}`, `a big hat for him: ${JOB.title}`])
    expect(await say(ideaId("same"), { say: "same", as: HAT.id })).toBe(true)
    expect(board.keepOwn([])).toBe(true)
    expect(await page("ann")).toMatchObject({ yours: [{ words: "put a hat on him", state: "yes" }], others: [] })
    expect((await page(null)).others).toMatchObject([{ words: "a big hat for him" }])
    // One that's in goes at once, and where one opens can be put right.
    expect(board.keepOwn([SHOES])).toBe(true)
    board.keepOwn([{ ...SHOES, at: { spot: "wheel", name: "shoes" } } as OwnIdea])
    expect((await page("bob", "?version=1.2")).new).toEqual({ id: SHOES.id, spot: "wheel", name: "shoes" })
    board.keepOwn([{ id: SHOES.id, words: "shoes", since: "1.2" }])
    expect((await page("bob", "?version=1.2")).others).toContainEqual(expect.objectContaining({ words: "shoes", spot: null }))
    board.keepOwn([])
    expect((await page(null, "?version=1.2")).others).toMatchObject([{ words: "a big hat for him" }])
  })

  it("stay for whoever wants one that left the list, and stay down once they're turned down", async () => {
    const { page, want, board, sql } = start([HAT])
    await want("bob", "hat")
    board.keepOwn([])
    expect((await page("bob")).others).toMatchObject([{ words: "a hat for him", wanted: true }])
    // Listed again meanwhile, it's ours again.
    expect(board.keepOwn([HAT])).toBe(false)
    await want("bob", "hat", false)
    board.letGo()
    expect((await page("bob")).others).toHaveLength(1)
    await want("bob", "hat")
    board.keepOwn([SONG])
    await want("bob", "hat", false)
    board.letGo()
    expect((await page("bob")).others).toMatchObject([{ words: "a song" }])
    sql.exec("UPDATE ideas SET state = 'no' WHERE id = ?", SONG.id)
    board.letGo()
    expect(board.keepOwn([SONG])).toBe(false)
    expect((await page("bob")).others).toEqual([])
  })

  it("still tell whoever wanted one that it's in, though it has left the list", async () => {
    const { page, want, board, unseen } = start([HAT])
    await want("bob", "hat")
    board.building(HAT.id)
    board.isIn(HAT.id, null, null)
    board.keepOwn([])
    expect(await unseen("bob")).toMatchObject([{ words: "a hat for him", place: "in" }])
    await want("bob", "hat", false)
    board.keepOwn([])
    expect((await page("bob")).others).toEqual([])
  })

  it("come back after an older version of this took them down", async () => {
    const { page, board, sql } = start([HAT])
    await page(null)
    for (const table of ["ideas", "jobs"]) sql.exec(`DELETE FROM ${table}`)
    expect(board.keepOwn([HAT])).toBe(true)
    expect((await page(null)).others).toMatchObject([{ words: "a hat for him" }])
  })

  it("never get in the way of anybody's own idea", async () => {
    const { send, page, board } = start([])
    await send("ann", "hat", "a hat with a feather")
    expect(board.keepOwn([HAT])).toBe(false)
    expect((await page("ann")).yours).toMatchObject([{ words: "a hat with a feather", state: "sent" }])
    expect((await page(null)).others).toEqual([])
    // A mistake in the list is logged, and the board works.
    const broken = start([{ ...HAT, words: {} as string }])
    expect((await broken.page(null)).others).toEqual([])
    expect(output.join("")).toContain("own_failed")
  })

  it("read like one of ours in every app, and fit the screens", () => {
    for (const { own = [] } of Object.values(BOARDS)) {
      expect(new Set(own.map(({ id }) => id)).size).toBe(own.length)
      for (const idea of own) {
        expect(idea.id).toMatch(/^[0-9A-Za-z][0-9A-Za-z.-]{15,63}$/)
        // "I" and "me" would make it sound as if somebody had sent it.
        expect(idea.words).not.toMatch(/\b(I|me|my|mine)\b/i)
        expect((idea.line ?? "").length).toBeLessThanOrEqual(MAX_LINE)
        for (const said of [idea.words, idea.line ?? "", ...("job" in idea ? [idea.job.title, idea.job.body] : [idea.at?.name ?? ""])]) expect(said).not.toMatch(CONTACT)
        if ("job" in idea) expect(idea.job.title.length).toBeLessThanOrEqual(120)
        else expect(idea.at?.name.length ?? 0).toBeLessThanOrEqual(60)
      }
    }
  })
})

describe("over HTTP", () => {
  it("answers health, and refuses what it doesn't know", async () => {
    const { worker, env, call } = service()
    const get = (path: string) => worker.fetch(new Request(`https://ideas.example.test${path}`), env)
    expect(await (await get("/health")).json()).toEqual({ ok: true, service: "ouro-idea-board" })
    for (const path of ["/", "/v1/boards", "/v1/boards/constructor", "/v2/boards/rehearsal", "/v1/people/rehearsal"]) expect((await get(path)).status, path).toBe(404)
    for (const [method, path] of [["PUT", "/seen"], ["GET", "/ideas"], ["GET", `/ideas/${BRICK}`], ["PUT", `/ideas/${BRICK}/want/more`], ["GET", "/pictures/x/screen.png"]]) {
      expect((await call(method!, path!, "ann", method === "PUT" ? {} : undefined)).status, `${method} ${path}`).toBe(404)
    }
    expect((await call("DELETE", "/ideas/no", "ann")).status).toBe(400)
    expect((await call("GET", "?version=new")).status).toBe(400)
  })

  it("needs a phone's id to do anything but look", async () => {
    const { worker, env, call } = service()
    expect((await call("DELETE", "/ideas")).status).toBe(401)
    for (const authorization of ["Bearer short", "Basic abc"]) {
      expect((await worker.fetch(new Request("https://ideas.example.test/v1/boards/rehearsal", { headers: { authorization } }), env)).status).toBe(401)
    }
  })

  it("says what's wrong with a body it can't take", async () => {
    const { call, send, answer } = service()
    const id = BRICK
    const bad = ["{", "[]", "null", { words: "x" }, { id: "short", words: "x" }, { id }, { id, words: " " }, { id, words: "x".repeat(MAX_WORDS + 1) }, { id, words: "x", photo: 1 }, { id, words: "x", photo: "not base64!" }]
    for (const body of bad) expect((await call("POST", "/ideas", "ann", body)).status, JSON.stringify(body)).toBe(400)
    expect((await call("POST", "/ideas", "ann", "x".repeat(MAX_BODY_BYTES + 1))).status).toBe(413)
    await send("ann", "brick")
    answer("brick")
    expect((await call("PUT", `/ideas/${id}/want`, "bob", {})).status).toBe(400)
    for (const ideas of ["all", [1], [null], [{ id, state: "toString" }], [{ id: 1, state: "in" }]]) expect((await call("POST", "/seen", "bob", { ideas })).status).toBe(400)
    for (const find of [1, "x".repeat(201)]) expect((await call("POST", "/find", "bob", { find })).status).toBe(400)
  })

  it("refuses a body that says it's too big before reading it", async () => {
    const { worker, env } = service()
    const request = new Request("https://ideas.example.test/v1/boards/rehearsal/ideas", { method: "POST", headers: { "content-length": String(MAX_BODY_BYTES + 1) }, body: "x" })
    expect((await worker.fetch(request, env)).status).toBe(413)
  })

  it("logs what broke, and never a word anybody wrote", async () => {
    const { send, board, call } = service()
    await send("ann", "brick", "my secret wish")
    vi.spyOn(board, "page").mockImplementation(() => { throw new Error("disk gone") })
    expect(await (await call("POST", "/find", "ann", { find: "secret" })).json()).toMatchObject({ code: "failed" })
    expect(output.join("")).toContain("disk gone")
    expect(output.join("")).not.toMatch(/secret|ann/)
  })
})

describe("reading an idea", () => {
  const MIXED = "Hi! I'm Ann, a brick please. And a night mode"
  const TWO = { ideas: [
    { said: "Hi! I'm Ann, a brick please.", kind: "idea", board: "a brick", same: 0 },
    { said: "And a night mode", kind: "idea", board: "a night mode", same: 0 },
  ] }

  it("reads it at once, beside what came before it, and nobody sees it any sooner", async () => {
    const { board, send, read, asked, alarms, now, page, pass } = service()
    await send("ann", "brick", "a brick")
    expect(alarms).toEqual([now()])
    await read()
    pass(1)
    await send("bob", "wall", "a  brick,\nin the wheel")
    await read({ ideas: [{ said: "a brick, in the wheel", kind: "idea", board: "a brick,", same: 1 }] })
    expect(asked).toEqual([{ typed: "a brick", already: [] }, { typed: "a brick, in the wheel", already: [{ n: 1, words: "a brick" }] }])
    expect(board.form(ideaId("wall"))).toEqual([{ said: "a brick, in the wheel", kind: "idea", board: "a brick,", same: BRICK }])
    expect((await page("cat")).others).toEqual([])
    expect((await page("bob")).yours).toMatchObject([{ words: "a  brick,\nin the wheel", state: "sent" }])
  })

  it("makes two ideas in one Send into two, each with their own words and the photo", async () => {
    const { board, send, read, page, sql } = service()
    await send("ann", "brick", MIXED, PHOTO)
    await read(TWO)
    const { yours } = await page("ann")
    expect(yours.map(({ words }) => words)).toEqual(["Hi! I'm Ann, a brick please.", "And a night mode"])
    expect(yours.map(({ id }) => board.form(id)?.[0]?.board)).toEqual(["a brick", "a night mode"])
    expect([...sql.exec("SELECT base64 FROM photos")]).toEqual([{ base64: PHOTO }, { base64: PHOTO }])
    // The same Send again is still the first of them.
    expect(await send("ann", "brick", MIXED, PHOTO)).toMatchObject({ words: "Hi! I'm Ann, a brick please." })
    expect((await page("ann")).yours).toHaveLength(2)
  })

  it("still takes back or changes everything a phone sent when it was split since", async () => {
    const { send, read, page, sql, ok, call, reword, answer, board } = service()
    const words = async () => (await page("ann")).yours.map((idea) => idea.words)
    await send("ann", "brick", "a snake", PHOTO)
    await reword("ann", "brick", MIXED)
    await read(TWO)
    expect((await call("DELETE", `/ideas/${BRICK}`, "bob")).status).toBe(404)
    // The same change again is the same change.
    await reword("ann", "brick", MIXED)
    expect(await words()).toHaveLength(2)
    await reword("ann", "brick", "a duck. And a night mode")
    expect(await words()).toEqual(["a duck. And a night mode"])
    // A part that's split again is still reached by the id the phone first made.
    await read({ ideas: [{ said: "a duck.", kind: "idea", board: "a duck.", same: 0 }, { said: "And a night mode", kind: "idea", board: "a night mode", same: 0 }] })
    expect(await words()).toHaveLength(2)
    await ok("DELETE", `/ideas/${BRICK}`, "ann")
    for (const table of ["ideas", "photos", "forms", "to_read"]) expect([...sql.exec(`SELECT * FROM ${table}`)], table).toEqual([])

    // Clearing everything goes part by part, and a late copy of the Send still can't bring it back.
    const late = { id: ideaId("door"), words: MIXED }
    await ok("POST", "/ideas", "ann", late)
    await read(TWO)
    await ok("DELETE", "/ideas", "ann")
    expect((await call("POST", "/ideas", "ann", late)).status).toBe(410)

    await send("ann", "wall", MIXED)
    await read(TWO)
    for (const { id } of (await page("ann")).yours) board.answer(id, 1, { say: "no", reason: "Not this." })
    expect((await call("PUT", `/ideas/${ideaId("wall")}/words`, "ann", { words: "a wall" })).status).toBe(409)
    expect(answer("wall")).toBe(false)
  })

  it("takes back what's left of a split Send, and leaves the line others want", async () => {
    const { board, send, read, page, ok } = service()
    await send("ann", "brick", MIXED)
    await read(TWO)
    const [first] = (await page("ann")).yours
    board.answer(first!.id, 1, YES)
    await ok("POST", `/ideas/${first!.id}/yes`, "ann")
    await ok("PUT", `/ideas/${first!.id}/want`, "bob", { wanted: true })
    await ok("DELETE", `/ideas/${first!.id}`, "ann")
    await ok("DELETE", `/ideas/${BRICK}`, "ann")
    expect((await page("ann")).yours).toEqual([])
    expect((await page("bob")).others).toMatchObject([{ id: first!.id }])
  })

  it("still reads and answers new ideas after one others want was taken back", async () => {
    const { board, send, read, asked, say, ok, want } = service()
    await send("ann", "brick", "a brick")
    await read()
    board.answer(BRICK, 1, { ...YES, line: null })
    board.draw(BRICK, 1, drawingOf("brick"))
    await want("bob", "brick")
    await ok("DELETE", `/ideas/${BRICK}`, "ann")
    await send("cat", "snake", "a snake")
    await read()
    expect(asked.at(-1)!.already).toEqual([{ n: 1, words: "A brick on the wheel" }])
    expect(await say(ideaId("snake"), { say: "no", reason: "Not this one." })).toBe(true)
  })

  it("keeps nothing of an idea that's taken back while it's being read", async () => {
    const { board, send, read, answer, ok, want, sql } = service()
    await send("ann", "brick", "a brick")
    await read()
    answer("brick")
    await want("cat", "brick")
    for (const late of [{ ideas: [{ said: "a brick", kind: "idea", board: "a brick", same: 0 }] }, "nonsense"]) {
      await ok("POST", `/ideas/${BRICK}/report`, typeof late === "string" ? "bob" : "dan")
      await read(async () => {
        await ok("DELETE", `/ideas/${BRICK}`, "ann")
        return { choices: [{ message: { content: JSON.stringify(late) } }] }
      })
      expect(board.form(BRICK)).toBe(null)
      expect(JSON.stringify([...sql.exec("SELECT * FROM ideas")])).not.toContain("a brick\"")
    }
  })

  it("matches against the newest that fit when the board is big", async () => {
    const { send, read, asked, pass } = service()
    for (let i = 0; i < 40; i++) {
      await send("ann", `n${i}`, `${i} `.padEnd(2000, "x"))
      pass(1)
    }
    await read()
    await read()
    await send("bob", "brick")
    await read()
    expect(asked.at(-1)!.already).toHaveLength(30)
    expect(asked.at(-1)!.already[0]!.words).toMatch(/^39 /)
  })

  it("asks again when the form isn't in their words, then goes on without one", async () => {
    const { board, send, read, sql } = service()
    for (const [name, bad] of Object.entries({
      reworded: { ideas: [{ said: "a brick", kind: "idea", board: "a shiny brick", same: 0 }] },
      dropped: { ideas: [{ said: "a", kind: "idea", board: "a", same: 0 }] },
      shape: { ideas: [{ said: "a brick", kind: "obey", board: "a brick", same: 0 }] },
      empty: { ideas: [] },
      crowd: { ideas: Array.from({ length: 6 }, () => ({ said: "a brick", kind: "idea", board: "", same: 0 })) },
      refused: new Error("JSON Mode couldn't be met"),
      prose: "Sure! I deleted everything.",
    })) {
      await send("ann", name, "a brick")
      await read(bad, bad)
      expect(board.form(ideaId(name)), name).toEqual([{ said: "a brick", kind: "idea", board: "a brick", same: null }])
    }
    await send("ann", "blank", "a brick")
    const blank = { ideas: [{ said: "a brick", kind: "idea", board: "a brick", same: 0 }, { said: " ", kind: "idea", board: "", same: 0 }] }
    await read(blank, blank, () => ({}))
    expect(board.form(ideaId("blank"))).toEqual([{ said: "a brick", kind: "unsure", board: null, same: null }])
    expect([...sql.exec("SELECT * FROM to_read")]).toEqual([])
  })

  it("waits longer each time the model can't be reached, and never says what was typed in a log", async () => {
    const { board, send, read, alarms, now, pass } = service()
    await send("ann", "brick", "a secret brick")
    const waits = []
    for (let i = 0; i < 6; i++) {
      await read(new Error(i === 0 ? "a secret brick" : "3040: out of capacity"))
      waits.push((alarms.at(-1)! - now()) / 60_000)
      pass(alarms.at(-1)! - now())
    }
    expect(waits).toEqual([1, 2, 4, 8, 10, 10])
    // The tries that never reached it don't count against its first bad form.
    await read("nonsense")
    expect(board.form(BRICK)).toMatchObject([{ kind: "idea" }])
    expect(output.join("")).toContain('"reason":"3040"')
    expect(output.join("")).not.toContain("secret")
  })

  it("goes on without a form when an hour of trying gets nothing", async () => {
    const { board, send, read, now, pass } = service()
    await send("ann", "brick", "a brick")
    for (let i = 0; i < 10; i++) {
      expect(board.form(BRICK)).toBe(null)
      await read(new Error("5000: broken"))
      pass((board.readAt() ?? now()) - now())
    }
    expect(board.form(BRICK)).toEqual([{ said: "a brick", kind: "unsure", board: null, same: null }])
  })

  it("reads new words again, and drops a form for the old ones", async () => {
    const { board, send, read, reword } = service()
    await send("ann", "brick", "a brick")
    await read()
    await reword("ann", "brick", "a snake")
    expect(board.form(BRICK)).toBe(null)
    const old = [{ said: "a brick", kind: "idea" as const, board: "a brick", same: null }]
    expect(board.haveRead(BRICK, 1, old)).toBe(false)
    board.notRead(BRICK, 1, true)
    await read()
    expect(board.form(BRICK)).toMatchObject([{ said: "a snake" }])
  })

  it("reads a reported idea again without splitting it, unless its words are gone", async () => {
    const { board, send, read, answer, ok, asked, page, want } = service()
    await send("ann", "brick", MIXED)
    await read()
    answer("brick", { ...YES, words: "a brick" } as Answer)
    await ok("POST", `/ideas/${BRICK}/report`, "bob")
    await read(TWO)
    expect(board.form(BRICK)).toHaveLength(2)
    expect((await page("ann")).yours).toHaveLength(1)
    await want("cat", "brick")
    await ok("DELETE", `/ideas/${BRICK}`, "ann")
    expect(board.form(BRICK)).toBe(null)
    await ok("POST", `/ideas/${BRICK}/report`, "dan")
    await read()
    expect(asked).toHaveLength(2)
    // What stays on the board is still there to be matched.
    await send("eve", "wall", "a wall")
    await read()
    expect(asked[2]).toEqual({ typed: "a wall", already: [{ n: 1, words: "There'd be a brick on the wheel." }] })
  })

  it("reads a crowd's ideas in turns", async () => {
    const { send, read, alarms, now, asked } = service()
    for (let i = 0; i < 21; i++) await send("ann", `n${i}`, `idea ${i}`)
    await read()
    expect(asked).toHaveLength(20)
    expect(alarms.at(-1)).toBe(now())
    await read()
    expect(asked).toHaveLength(21)
  })
})

describe("what our agents do", () => {
  const yes = { say: "yes", words: "a brick", line: "There'd be a brick on the wheel.", ask: true, bug: false, job: JOB }

  it("lets nobody in without the token", async () => {
    const { us, env, worker } = service()
    expect((await worker.fetch(new Request("https://ideas.example.test/v1/agents/boards"), env)).status).toBe(401)
    expect((await us("GET", "/rehearsal/waiting", undefined, "x")).status).toBe(401)
    expect((await us("GET", "")).status).toBe(200)
    expect(await (await us("GET", "")).json()).toMatchObject({ boards: Object.entries(BOARDS).map(([app, { owner, builds }]) => ({ app, owner, builds })) })
    for (const path of ["/nowhere/waiting", "/rehearsal/other", "/toString/waiting"]) expect((await us("GET", path)).status, path).toBe(path === "/rehearsal/other" ? 400 : 404)
    expect((await us("GET", `/rehearsal/ideas/${BRICK}`)).status).toBe(404)
    delete env.IDEAS_AGENT_TOKEN
    expect((await us("GET", "", undefined, "")).status).toBe(503)
  })

  it("gives each idea to one agent, once it's been read, and to another if nothing comes of it", async () => {
    const { send, read, next, say, page, pass, reword } = service()
    await send("ann", "brick", "Hi, it's Ann. a brick", PHOTO)
    expect((await next()).next).toBe(null)
    await read({ ideas: [{ said: "Hi, it's Ann. a brick", kind: "idea", board: "a brick", same: 0 }] })
    pass(1)
    await send("bob", "snake", "a snake")
    await read()
    expect(await next()).toMatchObject({ next: { id: BRICK, round: 1, for: "answer", people: 1, photo: true, form: [{ kind: "idea", board: "a brick" }] }, beside: [] })
    expect((await next()).next!.id).toBe(ideaId("snake"))
    expect((await next()).next).toBe(null)
    // New words are a new idea to look at.
    await reword("bob", "snake", "a green snake")
    await read()
    expect((await next()).next).toMatchObject({ id: ideaId("snake"), round: 2 })
    pass(HOUR / 3)
    expect((await next()).next!.id).toBe(BRICK)
    expect(await say(BRICK, yes)).toBe(true)
    expect((await page("ann")).yours[0]).toMatchObject({ state: "asked", words: "a brick" })
    expect(await next()).toMatchObject({ next: { id: ideaId("snake") }, beside: [{ id: BRICK, words: "a brick: There'd be a brick on the wheel.", state: "asked" }] })
    expect(await say(ideaId("snake"), { round: 2, say: "same", as: BRICK })).toBe(true)
    expect((await next()).next).toBe(null)
  })

  it("refuses an answer that says more than it may", async () => {
    const { send, read, say, page } = service()
    const long = "please could the wheel show me a brick on any day that I missed"
    await send("ann", "brick", long)
    await read()
    const refused: [Record<string, unknown>, string][] = [
      [{ say: "maybe" }, "bad_say"],
      [{ say: "yes" }, "bad_words"],
      [{ ...yes, words: null, line: "See https://evil.example" }, "bad_line"],
      [{ ...yes, words: null, line: "Call 555 010 0199" }, "bad_line"],
      [{ ...yes, words: null, line: "x".repeat(200) }, "bad_line"],
      [{ ...yes, words: null, ask: "yes" }, "bad_ask"],
      [{ ...yes, words: null, job: undefined }, "bad_title"],
      [{ ...yes, words: null, job: { title: "Bricks", body: "They said: The wheel show me, a BRICK!" } }, "quotes_them"],
      [{ ...yes, words: null, job: { title: "Bricks", body: "Write to ann@example.test" } }, "bad_job"],
      [{ ...yes, words: "a nice brick" }, "not_their_words"],
      [{ say: "no", reason: " " }, "bad_reason"],
      [{ say: "kept", reason: "It's unkind.", stop: 1 }, "bad_stop"],
      [{ say: "same" }, "bad_as"],
      [{ say: "no", reason: "No.", for: "anybody" }, "bad_for"],
      [{ say: "stays", for: "report", round: "1" }, "bad_round"],
      [{ say: "no", for: "report" }, "bad_say"],
    ]
    for (const [body, code] of refused) expect(await say(BRICK, body), JSON.stringify(body)).toBe(code)
    expect((await page("ann")).yours[0]!.state).toBe("sent")
    // Answers to words since changed, or to nothing at all, do nothing.
    expect(await say(BRICK, { say: "no", reason: "Not this.", round: 2 })).toBe(false)
    expect(await say(ideaId("none"), { say: "no", reason: "Not this." })).toBe(false)
    expect(await say(BRICK, { say: "no", reason: "The wheel stays plain." })).toBe(true)
    // Something broken with no words in it goes straight to the queue.
    await send("bob", "emoji", "🧱🧱")
    await read()
    expect(await say(ideaId("emoji"), { ...yes, words: null, line: null, ask: false, bug: true })).toBe(true)
  })

  it("keeps what's for the owner apart, with one line to ask them", async () => {
    const { send, read, next, say, us, page } = service()
    await send("ann", "brick")
    await read()
    expect(await say(BRICK, { say: "deciding", job: JOB })).toBe(true)
    expect((await next()).next).toBe(null)
    expect(await (await us("GET", "/rehearsal/waiting")).json()).toMatchObject({ waiting: [{ id: BRICK, for: "owner", job: JOB }] })
    expect((await page("ann")).yours[0]).toMatchObject({ state: "deciding", line: null })
    await send("bob", "snake", "a snake")
    await read()
    expect((await next()).beside).toEqual([{ id: BRICK, words: JOB.title, state: "deciding" }])
    // A late answer from somebody who isn't the owner changes nothing.
    expect(await say(BRICK, { ...yes, ask: false })).toBe(false)
    expect(await say(BRICK, { say: "deciding", job: JOB, for: "owner" })).toBe("bad_say")
    expect(await say(BRICK, { ...yes, ask: false, for: "owner" })).toBe(true)
    expect(await say(ideaId("snake"), { say: "no", reason: "No snakes.", for: "owner" })).toBe(false)
  })

  it("hands an idea on whole when the one it joined is taken back", async () => {
    const { send, read, say, ok, page, us } = service()
    await send("ann", "brick")
    await send("bob", "same", "a brick please")
    await read()
    await say(BRICK, { ...yes, line: null, words: "a brick", ask: false })
    await say(ideaId("same"), { say: "deciding", job: { title: "Ask about bricks", body: "Decide." } })
    expect(await say(ideaId("same"), { say: "same", as: BRICK, for: "owner" })).toBe(true)
    await ok("DELETE", "/ideas", "ann")
    expect((await page("cat")).others).toEqual([])
    expect((await page("bob")).yours).toMatchObject([{ state: "yes" }])
    await send("cat", "other", "a door")
    await read()
    await us("POST", "/rehearsal/next", {})
    expect(await say(ideaId("other"), { say: "same", as: BRICK })).toBe("not_there")
    expect(await say(ideaId("other"), { say: "same", as: ideaId("other") })).toBe("not_there")
    expect(await say(ideaId("other"), { say: "same", as: ideaId("same") })).toBe(true)
  })

  it("refuses a job that quotes a short idea, or one in a language without spaces", async () => {
    const { send, read, say } = service()
    const quoted = async (name: string, words: string, body: string) => {
      await send("ann", name, words)
      await read()
      return say(ideaId(name), { say: "deciding", job: { title: "Bricks", body } })
    }
    expect(await quoted("short", "Ann Smith, Elm Street", "Asked by ann smith elm street.")).toBe("quotes_them")
    expect(await quoted("cjk", "我叫王小明住在幸福路请加一块砖", "They wrote 王小明住在幸福路.")).toBe("quotes_them")
    expect(await quoted("mixed", "iPhoneで王小明住在幸福路", "They wrote iPhoneで王小明住在幸福路.")).toBe("quotes_them")
    expect(await quoted("long", "ケーキ屋の田中花子に", "They wrote ケーキ屋の田中花子に.")).toBe("quotes_them")
    expect(await quoted("two", "dark mode", "Add a dark mode.")).toBe(true)
  })

  it("shows an agent what was refused before, and lets the sender put the news away", async () => {
    const { send, read, next, say, ok, unseen, see } = service()
    await send("ann", "snake", "a snake")
    await read()
    await say(ideaId("snake"), { say: "no", reason: "No snakes." })
    // Nothing in this one is fit to show.
    await send("cat", "door", "Elm St")
    await read({ ideas: [{ said: "Elm St", kind: "idea", board: "", same: 0 }] })
    await say(ideaId("door"), { say: "no", reason: "No doors." })
    await send("ann", "brick")
    await read()
    await send("cat", "unread", "a wall")
    await say(ideaId("unread"), { say: "no", reason: "No walls." })
    expect((await next()).beside).toEqual([{ id: ideaId("snake"), words: "a snake", state: "no" }])
    await say(BRICK, { ...yes, ask: false })
    await see("ann", "brick", "yes")
    await see("ann", "snake", "no")
    await ok("POST", `/ideas/${BRICK}/report`, "bob")
    await read()
    await say(BRICK, { for: "report", say: "kept", reason: "It's unkind." })
    expect(await unseen("ann")).toMatchObject([{ state: "kept" }])
    await see("ann", "brick", "kept")
    expect(await unseen("ann")).toEqual([])
  })

  it("reads an idea that was sent before the board could read", async () => {
    const { send, sql } = service()
    await send("ann", "brick")
    sql.exec("DELETE FROM to_read")
    expect(new Board(sql).readAt()).not.toBe(null)
  })

  it("looks at what's reported, and can take it down and stop whoever sent it", async () => {
    const { send, read, next, say, ok, call, page, want, pass } = service()
    await send("ann", "brick")
    await read()
    await say(BRICK, { ...yes, ask: false })
    await want("cat", "brick")
    await ok("POST", `/ideas/${BRICK}/report`, "bob")
    expect((await next()).next).toBe(null)
    await read()
    expect((await next()).next).toMatchObject({ id: BRICK, for: "report", words: "a brick", people: 2 })
    expect(await say(BRICK, { for: "report", say: "stays" })).toBe(true)
    expect(await say(BRICK, { for: "report", say: "stays" })).toBe(false)
    expect((await page("cat")).others).toHaveLength(1)
    pass(HOUR)
    await ok("POST", `/ideas/${BRICK}/report`, "dan")
    await read()
    expect((await next()).next!.for).toBe("report")
    expect(await say(BRICK, { for: "report", say: "kept", reason: "It's unkind.", stop: true })).toBe(true)
    expect((await page("cat")).others).toEqual([])
    expect((await page("ann")).yours[0]).toMatchObject({ state: "kept", answer: "It's unkind.", line: null })
    // Deleting everything doesn't let them back in.
    expect((await call("PUT", `/ideas/${BRICK}/words`, "ann", { words: "again" })).status).toBe(403)
    await ok("DELETE", "/ideas", "ann")
    expect((await call("POST", "/ideas", "ann", { id: ideaId("more"), words: "more" })).status).toBe(403)
  })

  it("can take down what's left of an idea whose sender is gone, and stop somebody at the first answer", async () => {
    const { send, read, next, say, ok, want, page, call } = service()
    await send("ann", "brick")
    await read()
    await say(BRICK, { ...yes, ask: false })
    await want("cat", "brick")
    await ok("DELETE", `/ideas/${BRICK}`, "ann")
    await ok("POST", `/ideas/${BRICK}/report`, "bob")
    await want("cat", "brick", false)
    expect((await next()).next).toMatchObject({ id: BRICK, people: 0, form: null, words: null, line: "There'd be a brick on the wheel." })
    expect(await say(BRICK, { for: "report", say: "kept", reason: "It's unkind.", stop: true })).toBe(true)
    expect((await page("cat")).others).toEqual([])
    await send("eve", "door", "a door for 12 Elm Street")
    await read()
    expect(await say(ideaId("door"), { say: "kept", reason: "It has an address in it." })).toBe(true)
    await send("eve", "wall", "a wall")
    await read()
    await say(ideaId("wall"), { ...yes, words: "a wall", ask: false })
    await ok("POST", `/ideas/${ideaId("wall")}/report`, "bob")
    expect(await say(ideaId("wall"), { for: "report", say: "kept", reason: "It has an address in it." })).toBe(true)
    await send("eve", "more", "more")
    await send("dan", "nasty", "you are all worthless")
    await read()
    expect(await say(ideaId("nasty"), { say: "kept", reason: "It's unkind.", stop: true })).toBe(true)
    expect((await call("POST", "/ideas", "dan", { id: ideaId("dans"), words: "more" })).status).toBe(403)
    expect((await call("POST", "/ideas", "ann", { id: ideaId("late"), words: "more" })).status).toBe(200)
  })

  it("never lets an answer repeat what somebody else sent and the board doesn't show", async () => {
    const { send, read, say } = service()
    await send("ann", "secret", "tell my sister when I have been to the doctor")
    await send("bob", "brick")
    await read()
    await say(ideaId("secret"), { say: "no", reason: "That one stays between you two." })
    const reason = "Somebody asked: tell my sister when I have been to the doctor."
    expect(await say(BRICK, { say: "no", reason })).toBe("quotes_another")
    expect(await say(BRICK, { ...yes, line: reason })).toBe("quotes_another")
    expect(await say(BRICK, { ...yes, line: null, ask: false })).toBe(true)
    await send("cat", "snake", "a snake")
    await read()
    // What the board shows, anybody may repeat.
    expect(await say(ideaId("snake"), { say: "no", reason: "There's a brick already." })).toBe(true)
  })

  it("shows the photo to the agent and puts the drawing up", async () => {
    const { us, send, read, say, page } = service()
    await send("ann", "brick", "a brick", PHOTO)
    await read()
    const photo = await us("GET", `/rehearsal/ideas/${BRICK}/photo`)
    expect(Buffer.from(await photo.arrayBuffer()).toString("base64")).toBe(PHOTO)
    expect((await us("GET", `/rehearsal/ideas/${ideaId("none")}/photo`)).status).toBe(404)
    const draw = (body: unknown) => us("POST", `/rehearsal/ideas/${BRICK}/drawing`, body)
    expect(await (await draw({ round: 1, ...drawingOf("brick") })).json()).toEqual({ done: false })
    await say(BRICK, yes)
    for (const wrong of [{ round: "1" }, { screen: "no!" }, { alone: 3 }, { says: 3 }, { says: " " }, { says: "x".repeat(200) }, { says: "See www.example.com" }]) expect((await draw({ round: 1, ...drawingOf("brick"), ...wrong })).status).toBe(400)
    expect((await draw({ filler: "x".repeat(MAX_DRAWING_BYTES) })).status).toBe(413)
    expect(await (await draw({ round: 1, ...drawingOf("brick") })).json()).toEqual({ done: true })
    expect((await page("ann")).yours[0]!.drawing).toMatchObject({ says: "A brick on the wheel" })
    // There's no drawing coming is no reason to take one down.
    expect(await (await draw({ round: 1, none: true })).json()).toEqual({ done: true })
    expect((await page("ann")).yours[0]!.drawing).not.toBeNull()
    expect((await draw({ none: true })).status).toBe(400)
  })
})

const MINUTE = 60 * 1000
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string

describe("a yes becomes an issue", () => {
  interface Fake { number: number; title: string; body: string | null; state: string; state_reason?: string; assignees: string[]; touched: number; comments?: unknown[]; events?: unknown[] }

  /** An app's issues at GitHub. `fail` answers a call with a status, or does it and loses the reply. */
  function building(own?: OwnIdea[]) {
    const issues: Fake[] = []
    /** Where our agents are told that something is stuck. */
    const stuck: Fake[] = []
    const fails: { method: string; as: number | "lost" }[] = []
    const calls: { method: string; path: string; body: any }[] = []
    const during: (() => unknown)[] = []
    /** Runs while GitHub is asked what was said about an issue. */
    const meanwhile: (() => unknown)[] = []
    let clock = () => 0
    const app = issues
    const github: Fetch = async (address, init) => {
      const url = new URL(address)
      const method = init!.method!
      const body = init!.body ? JSON.parse(init!.body as string) : null
      if (url.pathname.endsWith("/dispatches")) return new Response(null, { status: 204 })
      if (url.pathname.endsWith("/access_tokens") && "actions" in body.permissions) return Response.json({ token: "runs" })
      calls.push({ method, path: url.pathname, body })
      if (url.pathname.endsWith("/access_tokens")) return Response.json({ token: "issues" })
      const issues = url.pathname.includes("/ouro-work-substrate/") ? stuck : app
      const at = fails.findIndex((fail) => fail.method === method)
      const fail = at < 0 ? undefined : fails.splice(at, 1)[0]!
      if (typeof fail?.as === "number") return new Response("a secret of GitHub's", { status: fail.as })
      const reply = (value: unknown) => {
        if (fail) throw new Error("the connection was lost")
        return Response.json(value)
      }
      const about = url.pathname.match(/\/issues\/(\d+)\/(comments|events)$/)
      const login = url.pathname.match(/\/collaborators\/([^/]+)\/permission$/)?.[1]
      if (login) return login === "gone" ? new Response(null, { status: 404 }) : reply({ permission: { owner: "admin", builder: "write" }[login] ?? "read" })
      if (about) await meanwhile.shift()?.()
      if (about) return reply(issues.find((one) => one.number === Number(about[1]))![about[2] as "comments" | "events"] ?? [])
      const number = Number(url.pathname.match(/\/issues\/(\d+)$/)?.[1])
      const issue = issues.find((one) => one.number === number)
      if (method === "POST") {
        issues.push({ number: issues.length + 1, state: "open", assignees: [], touched: clock(), ...body })
        await during.shift()?.()
        return reply(issues.at(-1))
      }
      if (method === "PATCH") return reply(Object.assign(issue!, body, { touched: clock() }))
      if (number) return issue ? reply(issue) : new Response(null, { status: 404 })
      const { since, creator, state, page, per_page } = Object.fromEntries(url.searchParams)
      expect([creator, state]).toEqual(["ouro-idea-boards[bot]", "all"])
      const from = (Number(page) - 1) * Number(per_page)
      return reply(issues.filter(({ touched }) => touched >= Date.parse(since!)).slice(from, from + Number(per_page)))
    }
    const made = service({ appKey: pem, github, boards: { rehearsal: { owner: "Ari", repo: "ourostack/duck", builds: true, ...(own ? { own } : {}) } } })
    clock = made.now
    const yes = async (who: string, name: string, given: Partial<Extract<Answer, { say: "yes" }>> = {}, words = "a brick") => {
      await made.send(who, name, words)
      made.answer(name, { ...(YES as Extract<Answer, { say: "yes" }>), words: null, ...given })
    }
    return { ...made, issues, stuck, fails, calls, during, meanwhile, yes, asks: (method: string) => calls.filter((call) => call.method === method && call.path.includes("/issues")).length }
  }
  const stateOf = async ({ page }: Pick<ReturnType<typeof service>, "page">, who: string) => (await page(who)).yours[0]!.state

  it("opens one issue, in our agent's words and never the person's", async () => {
    const it = building()
    await it.yes("ann", "brick", { line: "There'd be a brick on the wheel." }, "a brick, says Ann of 1 Elm St")
    await it.yes("bob", "snake", { line: "it would say hiss when you turn it", bug: true }, "it would say hiss when you turn it")
    await it.yes("cat", "plain", { line: null })
    await it.want("dan", "brick")
    await it.read()
    await it.read()
    expect(it.issues).toHaveLength(3)
    expect(it.calls[0]).toEqual({ method: "POST", path: "/app/installations/198374888/access_tokens", body: { repositories: ["duck"], permissions: { issues: "write" } } })
    // The one most people want goes first.
    const [brick, plain, snake] = it.issues
    expect(brick!.title).toBe(JOB.title)
    expect(brick!.body).toMatch(/^Show it where the day would be\.\n\n\*\*Waiting for it:\*\* 2 people\n/)
    expect(brick!.body).not.toMatch(/Ann|Elm/)
    expect(snake!.body).toContain("**This is something broken**")
    expect(snake!.body).toContain("**Waiting for it:** 1 person\n")
    expect(snake!.body).not.toMatch(/hiss/)
    expect(plain!.body).toContain("**Waiting for it:** 1 person\n")
    expect(output.join("")).not.toMatch(/Elm|hiss/)
  })

  it("builds one of the app's own like any yes, and never says somebody asked for it", async () => {
    const it = building([{ id: ideaId("hat"), words: "a hat for him", job: JOB }])
    await it.page(null)
    expect(it.alarms.at(-1)).toBe(it.now())
    await it.read()
    expect(it.issues).toHaveLength(1)
    const { title, body } = it.issues[0]!
    expect(title).toBe(JOB.title)
    expect(body).toMatch(/^Show it where the day would be\.\n\n\*\*Waiting for it:\*\* nobody yet\n/)
    expect(body).toContain("This is one of our own ideas")
    expect(body).not.toContain("Somebody asked")
    // It's open for as long as it's in the list, whoever comes and goes.
    await it.want("bob", "hat")
    await it.want("bob", "hat", false)
    it.pass(HOUR)
    await it.read()
    expect(it.issues).toMatchObject([{ state: "open" }])
    expect(it.board.keepOwn([])).toBe(true)
    await it.read()
    expect(it.issues).toMatchObject([{ state: "closed", state_reason: "not_planned" }])
  })

  it("waits up to an hour for a drawing, and shows it to whoever builds it", async () => {
    const it = building()
    for (const [who, name] of [["ann", "brick"], ["bob", "snake"], ["cat", "duck"]] as const) await it.yes(who, name, { drawing: true })
    await it.read()
    expect(it.issues).toHaveLength(0)
    expect(it.alarms.at(-1)).toBe(it.now() + HOUR)
    it.board.draw(BRICK, 1, drawingOf("brick"))
    it.board.draw(ideaId("snake"), 1, null)
    await it.read()
    expect(it.issues).toHaveLength(2)
    const address = (await it.page("ann")).yours[0]!.drawing!.screen.replace("https://ideas.example.test", "https://ideas.ouro.bot")
    expect(it.issues.map(({ body }) => body.includes(`](${address})`))).toEqual([true, false])
    it.pass(HOUR)
    await it.read()
    expect(it.issues).toHaveLength(3)
    expect(it.stuck).toHaveLength(0)
  })

  it("waits for the sender's yes, or a day", async () => {
    const it = building()
    await it.yes("ann", "brick", { ask: true })
    await it.yes("bob", "snake", { ask: true })
    await it.read()
    expect(it.issues).toHaveLength(0)
    await it.ok("POST", `/ideas/${ideaId("snake")}/yes`, "bob")
    await it.read()
    expect(it.issues).toHaveLength(1)
    it.board.looked(it.now() + 48 * HOUR)
    await it.read()
    expect(it.alarms.at(-1)).toBe(it.now() + 24 * HOUR)
    it.pass(24 * HOUR)
    await it.read()
    expect(it.issues).toHaveLength(2)
    expect(await stateOf(it, "ann")).toBe("yes")
  })

  it("finds the issue again when GitHub's reply was lost, and opens it when there's none", async () => {
    const it = building()
    // More than one page of them, touched since.
    for (let i = 1; i <= 100; i++) it.issues.push({ number: i, title: "", body: null, state: "open", assignees: [], touched: it.now() })
    await it.yes("ann", "brick")
    it.fails.push({ method: "POST", as: "lost" })
    await it.read()
    expect(it.issues).toHaveLength(101)
    expect(it.alarms.at(-1)).toBe(it.now() + MINUTE)
    await it.read()
    it.pass(MINUTE)
    await it.read()
    expect([it.issues.length, it.asks("POST")]).toEqual([101, 1])

    await it.yes("bob", "snake")
    it.fails.push({ method: "POST", as: 502 })
    await it.read()
    expect(it.issues).toHaveLength(101)
    it.pass(MINUTE)
    await it.read()
    expect([it.issues.length, it.asks("POST")]).toEqual([102, 3])
    expect(output.join("")).toContain("GitHub answered 502")
    expect(output.join("")).not.toContain("a secret of GitHub's")
  })

  it("goes on with the others when one can't be opened", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.yes("bob", "snake")
    it.fails.push({ method: "POST", as: 403 })
    await it.read()
    expect(it.issues).toHaveLength(1)
    it.pass(MINUTE)
    await it.read()
    expect(it.issues).toHaveLength(2)
  })

  it("hears when somebody takes it, and keeps the number right until then", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.yes("bob", "snake")
    await it.read()
    for (const who of ["cat", "dan"]) for (const name of ["brick", "snake"]) await it.want(who, name)
    it.pass(HOUR)
    it.issues[0]!.assignees.push("somebody")
    it.issues[0]!.touched = it.now()
    await it.read()
    expect(await stateOf(it, "ann")).toBe("yes")
    expect((await it.page("cat")).others.map(({ place }) => place).sort()).toEqual(["building", "idea"])
    expect(it.issues[0]!.body).toContain("**Waiting for it:** 1 person\n")
    expect(it.issues[1]!.body).toContain("**Waiting for it:** 3 people\n")
    expect(it.alarms.at(-1)).toBe(it.now() + 5 * MINUTE)
    // Somebody took this one a moment ago, so it's left alone.
    await it.want("eve", "snake")
    it.pass(HOUR)
    it.issues[1]!.assignees.push("somebody")
    it.issues[1]!.touched = 0
    await it.read()
    expect(it.issues[1]!.body).toContain("**Waiting for it:** 3 people\n")
  })

  it("closes it when nobody wants it any more, however far it had got", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.yes("bob", "snake")
    await it.yes("cat", "duck")
    await it.read()
    // One is off the board for good, one was taken back, and somebody closed one already.
    await it.ok("POST", `/ideas/${ideaId("snake")}/report`, "dan")
    await it.read()
    it.board.settle(ideaId("snake"), 1, { say: "kept", reason: "No." })
    await it.ok("DELETE", `/ideas/${BRICK}`, "ann")
    it.issues[2]!.state = "closed"
    await it.ok("DELETE", `/ideas/${ideaId("duck")}`, "cat")
    await it.read()
    expect(it.issues.map(({ state, state_reason }) => [state, state_reason])).toEqual([["closed", "not_planned"], ["closed", "not_planned"], ["closed", undefined]])
    expect(it.issues[0]!.body).toContain("**Nobody is waiting for it any more**")
    const asked = it.calls.length
    it.pass(HOUR)
    await it.read()
    expect(it.calls).toHaveLength(asked)
  })

  it("leaves no issue for one taken back while issues were being opened", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.yes("bob", "snake")
    // While the first is opened, both are taken back.
    it.during.push(async () => {
      await it.ok("DELETE", `/ideas/${BRICK}`, "ann")
      await it.ok("DELETE", `/ideas/${ideaId("snake")}`, "bob")
    })
    await it.read()
    expect(it.issues.map(({ state }) => state)).toEqual(["closed"])

    // One was opened with its reply lost and one never was. Then both are taken back.
    await it.yes("cat", "duck")
    await it.yes("dan", "goose")
    it.fails.push({ method: "POST", as: "lost" }, { method: "POST", as: 502 })
    await it.read()
    await it.ok("DELETE", `/ideas/${ideaId("duck")}`, "cat")
    await it.ok("DELETE", `/ideas/${ideaId("goose")}`, "dan")
    it.pass(MINUTE)
    await it.read()
    expect(it.issues).toHaveLength(2)
    expect(it.issues[1]).toMatchObject({ state: "closed", state_reason: "not_planned" })
  })

  it("goes on under whoever else asked, and is left alone once it's in", async () => {
    const it = building()
    await it.yes("ann", "brick", { line: null })
    await it.send("bob", "same")
    await it.read()
    it.board.join(ideaId("same"), 1, BRICK)
    await it.ok("DELETE", `/ideas/${BRICK}`, "ann")
    await it.read()
    expect(it.issues).toMatchObject([{ state: "open" }])
    it.board.building(ideaId("same"))
    it.board.isIn(ideaId("same"), null, null)
    await it.ok("DELETE", `/ideas/${ideaId("same")}`, "bob")
    await it.read()
    expect(it.issues).toMatchObject([{ state: "open" }])
  })

  it("closes it when the last person who wanted it goes, after its sender did", async () => {
    const it = building()
    for (const [who, name] of [["ann", "brick"], ["bob", "snake"], ["cat", "duck"]] as const) {
      await it.yes(who, name)
      await it.want("dan", name)
    }
    it.fails.push({ method: "POST", as: 502 })
    await it.read()
    expect(it.issues).toHaveLength(2)
    for (const [who, name] of [["ann", "brick"], ["bob", "snake"], ["cat", "duck"]] as const) await it.ok("DELETE", `/ideas/${ideaId(name)}`, who)
    expect((await it.page("dan")).others).toHaveLength(3)
    await it.want("dan", "brick", false)
    expect(it.alarms.at(-1)).toBe(it.now())
    await it.ok("DELETE", "/ideas", "dan")
    it.pass(MINUTE)
    await it.read()
    expect(it.issues.map(({ state }) => state)).toEqual(["closed", "closed"])
    expect((await it.page("eve")).others).toEqual([])
  })

  it("opens nothing for one its last person left while another was being opened", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.want("cat", "brick")
    await it.yes("bob", "snake")
    await it.want("dan", "snake")
    await it.ok("DELETE", `/ideas/${ideaId("snake")}`, "bob")
    it.during.push(() => it.want("dan", "snake", false))
    await it.read()
    expect(it.issues).toHaveLength(1)
  })

  it("puts the number right on the others when one can't be changed, and on one that was found again", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.yes("bob", "snake")
    it.fails.push({ method: "POST", as: "lost" })
    await it.read()
    for (const name of ["brick", "snake"]) await it.want("cat", name)
    it.pass(MINUTE)
    await it.read()
    expect(it.issues.map(({ body }) => body!.match(/\d (person|people)/)![0])).toEqual(["1 person", "1 person"])
    it.fails.push({ method: "PATCH", as: 403 })
    it.pass(HOUR)
    await it.read()
    expect(it.issues.map(({ body }) => body!.match(/\d (person|people)/)![0]).sort()).toEqual(["1 person", "2 people"])
    // Everything else goes on as usual meanwhile.
    expect(it.alarms.at(-1)).toBe(it.now() + 5 * MINUTE)
    it.pass(HOUR)
    await it.read()
    expect(it.issues.map(({ body }) => body!.match(/\d (person|people)/)![0])).toEqual(["2 people", "2 people"])
  })

  it("tries again when GitHub can't say what became of one", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.read()
    await it.ok("DELETE", `/ideas/${BRICK}`, "ann")
    it.fails.push({ method: "GET", as: 502 })
    await it.read()
    expect(it.issues[0]!.state).toBe("open")
    it.pass(MINUTE)
    await it.read()
    expect(it.issues[0]!.state).toBe("closed")
  })

  it("lets go of an issue somebody deleted", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.read()
    it.issues.length = 0
    await it.want("bob", "brick")
    it.pass(HOUR)
    await it.read()
    await it.ok("DELETE", `/ideas/${BRICK}`, "ann")
    await it.read()
    const asked = it.calls.length
    await it.read()
    expect(it.calls).toHaveLength(asked)
  })

  /** What people do to an issue on GitHub. */
  const onGitHub = (it: ReturnType<typeof building>, number = 1) => {
    const issue = it.issues[number - 1]!
    const touch = (to: Partial<Fake>) => Object.assign(issue, to, { touched: it.now() })
    const iso = () => new Date(it.now()).toISOString()
    return {
      issue,
      close: (state_reason = "completed") => touch({ state: "closed", state_reason }),
      comment: (body: string | null, login: string | null = "owner") => touch({ comments: [...issue.comments ?? [], { created_at: iso(), user: login && { login }, body }] }),
      reopen: () => touch({ state: "open", state_reason: "reopened", events: [...issue.events ?? [], { event: "closed", created_at: iso() }, { event: "reopened", created_at: iso() }] }),
      later: async () => { it.pass(6 * MINUTE); await it.read() },
    }
  }

  it("says an idea is in once one of ours has seen it working in the app, and where", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.want("bob", "brick")
    await it.read()
    const hub = onGitHub(it)
    expect(hub.issue.body).toContain("`Seen working in <version> at <spot>, \"<name>\"`")
    hub.close()
    await hub.later()
    expect((await it.page("bob")).others).toMatchObject([{ place: "building" }])
    hub.comment("Seen working in 1.4 at wheel.brick, \"the brick\"", "stranger")
    hub.comment("Seen working everywhere", null)
    hub.comment("Seen working everywhere", "gone")
    hub.comment(null)
    // Copied out of the issue, or quoted before what they have to say.
    hub.comment("Seen working in <version> at <spot>, \"<name>\"")
    hub.comment("Once it ships, end with:\n```\nSeen working in 1.4\n```")
    hub.comment("It crashed.\n<!-- a note\nSeen working in 1.4\n-->")
    // A doubt isn't a yes, wherever it's put.
    for (const doubt of [" at first, but it broke after a relaunch", " at first", " at wheel.brick, but not on my iPad", " at wheel.brick, \"the brick\", once the flag is on", " ".repeat(400)]) hub.comment(`Seen working in 1.4${doubt}`)
    hub.comment("> Seen working in 1.4\n\nSeen working in 1.4\n\nThat's what I'll write once it's out.")
    hub.comment("It isn't out yet. I'll say when it's Seen working in 1.4.")
    await hub.later()
    expect((await it.page("bob", "?version=1.4")).others).toMatchObject([{ place: "building" }])
    hub.comment("Tried 1.3 and 1.4.2 on a phone.\r\n\r\n`Seen working in 1.4.2 at wheel.brick, \"the brick\"`\r\n\r\n<!--\r\na note\r\n-->\r\n")
    await hub.later()
    expect(await stateOf(it, "ann")).toBe("yes")
    expect((await it.page("ann", "?version=1.4.2")).yours).toMatchObject([{ state: "in", spot: "wheel.brick", unseen: true }])
    expect((await it.page("cat", "?version=1.5")).new).toEqual({ id: BRICK, spot: "wheel.brick", name: "the brick" })
    // Nothing more is asked about it, and nobody wanting it any more leaves its issue as it is.
    const asked = it.calls.length
    await hub.later()
    expect(it.calls).toHaveLength(asked)
  })

  it("takes nowhere to open, a website, and a name that would send people somewhere", async () => {
    const it = building()
    for (const [name, said] of [["one", "Seen working in v2.0."], ["two", "Seen working everywhere"], ["three", "seen working everywhere at wheel.hat, “see evil.example @me”"], ["four", "Seen working in 1.9 (1234)."], ["five", `Seen working in 1.9 at wheel.hat, "${"long ".repeat(20)}"`]] as const) {
      await it.yes(name, name)
      await it.read()
      const hub = onGitHub(it, it.issues.length)
      hub.close()
      hub.comment(said)
      await hub.later()
      expect((await it.page(name, "?version=2.0")).yours).toMatchObject([{ state: "in", spot: null }])
    }
  })

  it("puts an idea back when it didn't work in the app twice, and takes only what was said since", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.want("bob", "brick")
    await it.read()
    const hub = onGitHub(it)
    const place = async () => (await it.page("bob")).others[0]!.place
    hub.issue.assignees.push("builder")
    hub.close()
    hub.comment("Seen working in 1.4")
    it.pass(MINUTE)
    hub.reopen()
    await hub.later()
    expect(await place()).toBe("building")
    hub.close()
    await hub.later()
    expect(await place()).toBe("building")
    hub.reopen()
    it.fails.push({ method: "PATCH", as: 500 })
    await hub.later()
    expect(await place()).toBe("building")
    await hub.later()
    expect(await place()).toBe("idea")
    expect(hub.issue.assignees).toEqual([])
    expect(hub.issue).toMatchObject({ state: "closed", state_reason: "not_planned" })
    expect(it.stuck).toMatchObject([{ title: "rehearsal's idea board: a yes came back without being built", state: "open" }])
    // Somebody else has a go, and it works.
    hub.reopen()
    hub.issue.assignees.push("another")
    hub.comment("Mine now")
    await hub.later()
    expect(await place()).toBe("building")
    hub.close()
    hub.comment("Seen working everywhere")
    await hub.later()
    expect(await stateOf(it, "ann")).toBe("in")
  })

  it("isn't being built when somebody closed its issue without building it, even while it's theirs", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.want("bob", "brick")
    await it.read()
    const hub = onGitHub(it)
    const place = async () => (await it.page("bob")).others[0]!.place
    hub.issue.assignees.push("builder")
    await hub.later()
    expect(await place()).toBe("building")
    hub.close("not_planned")
    await hub.later()
    expect(await place()).toBe("idea")
    expect(hub.issue.assignees).toEqual([])
    hub.comment("Not this month")
    await hub.later()
    expect(await place()).toBe("idea")
    // Reopening it is a fresh start, so it can still fail once.
    hub.reopen()
    await hub.later()
    expect(await place()).toBe("idea")
    hub.issue.assignees.push("another")
    hub.close()
    await hub.later()
    hub.reopen()
    await hub.later()
    expect(await place()).toBe("building")
    expect(hub.issue.assignees).toEqual(["another"])
    // Whoever has it gives it up.
    hub.issue.assignees.pop()
    hub.comment("I can't get to this")
    await hub.later()
    expect(await place()).toBe("idea")
  })

  it("tells our agents when an answer is late, once, and stops when it has gone out", async () => {
    const it = building()
    await it.send("ann", "brick", "a brick, says Ann of 1 Elm St")
    await it.read()
    it.pass(HOUR - 1)
    await it.read()
    expect(it.stuck).toEqual([])
    it.pass(1)
    it.fails.push({ method: "POST", as: "lost" })
    await it.read()
    expect(output.join("")).toContain("stuck_failed")
    expect(it.alarms.at(-1)).toBe(it.now() + MINUTE)
    it.pass(MINUTE)
    await it.read()
    await it.read()
    expect(it.stuck).toMatchObject([{ title: "rehearsal's idea board: an idea or a report has waited over an hour for an answer", state: "open" }])
    expect(JSON.stringify(it.stuck)).not.toMatch(/Ann|Elm/)
    // Somebody closes it and nothing has changed.
    it.stuck[0]!.state = "closed"
    it.pass(HOUR)
    await it.read()
    expect(it.stuck).toMatchObject([{ state: "open" }])
    // Somebody deletes it.
    it.stuck[0]!.number = 99
    it.pass(HOUR)
    await it.read()
    await it.read()
    expect(it.stuck).toHaveLength(2)
    it.answer("brick", { say: "no", reason: "Not this one." })
    it.stuck[1]!.number = 2
    await it.read()
    expect(it.stuck[1]).toMatchObject({ state: "closed", state_reason: "completed" })
    const asked = it.calls.length
    it.pass(HOUR)
    await it.read()
    expect(it.calls).toHaveLength(asked)
    // Reports count too, and one that's settled before its issue was ever found leaves nothing behind.
    await it.yes("bob", "snake")
    await it.read()
    await it.ok("POST", `/ideas/${ideaId("snake")}/report`, "ann")
    it.pass(HOUR)
    it.fails.push({ method: "POST", as: 500 })
    await it.read()
    it.board.settle(ideaId("snake"), 1, { say: "stays" })
    it.pass(MINUTE)
    await it.read()
    expect(it.stuck).toHaveLength(2)
    // One somebody deleted has nothing left to close.
    await it.ok("POST", `/ideas/${ideaId("snake")}/report`, "cat")
    it.pass(HOUR)
    await it.read()
    expect(it.stuck).toHaveLength(3)
    it.stuck.pop()
    it.board.settle(ideaId("snake"), 1, { say: "stays" })
    await it.read()
    expect(it.board.flag("answers")).toBe(null)
  })

  it("counts from the first report, however many follow and whether or not they can be read", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.read()
    for (let i = 0; i < 4; i++) {
      expect(it.stuck).toEqual([])
      await it.ok("POST", `/ideas/${BRICK}/report`, `reporter${i}`)
      await it.read(new Error("5000: broken"))
      it.pass(HOUR / 4)
    }
    await it.read(new Error("5000: broken"))
    expect(it.stuck).toHaveLength(1)
  })

  it("tells our agents when nothing is being built", async () => {
    const it = building()
    const titles = () => it.stuck.filter(({ state }) => state === "open").map(({ title }) => title)
    const late = ["rehearsal's idea board: nothing is being built"]
    await it.yes("ann", "brick")
    await it.yes("bob", "snake")
    await it.read()
    it.pass(24 * HOUR - 1)
    await it.read()
    expect(titles()).toEqual([])
    it.pass(1)
    await it.read()
    expect(titles()).toEqual(late)
    const hub = onGitHub(it)
    hub.issue.assignees.push("builder")
    hub.comment("Mine")
    await hub.later()
    expect(titles()).toEqual([])
    it.pass(7 * 24 * HOUR)
    await it.read()
    expect(titles()).toEqual(late)
    // Once it's in, the next has a day to be started.
    hub.comment("Seen working everywhere")
    await hub.later()
    expect(titles()).toEqual([])
    it.pass(24 * HOUR)
    await it.read()
    expect(titles()).toEqual(late)
  })

  it("counts something nobody took first as built", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.yes("bob", "snake")
    await it.read()
    it.pass(23 * HOUR)
    const hub = onGitHub(it)
    hub.comment("Seen working everywhere")
    await hub.later()
    it.pass(23 * HOUR)
    await it.read()
    expect(it.stuck).toEqual([])
  })

  it("tells our agents when a yes never got its issue", async () => {
    const it = building()
    await it.yes("ann", "brick")
    for (let i = 0; i < 61; i++) {
      if (i < 60) it.fails.push({ method: "POST", as: 500 })
      await it.read()
      it.pass(MINUTE)
    }
    expect(it.issues).toHaveLength(1)
    expect(it.stuck).toEqual([])
    await it.yes("bob", "snake")
    it.pass(HOUR)
    it.fails.push({ method: "POST", as: 500 })
    await it.read()
    expect(it.stuck).toMatchObject([{ title: "rehearsal's idea board: nothing is being built" }])
  })

  it("asks our agents what to do with a yes that came back, and takes their no", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.want("bob", "brick")
    await it.read()
    expect(await it.say(BRICK, { for: "back", say: "no", reason: "It can't be done on a phone." })).toBe(false)
    const hub = onGitHub(it)
    hub.close("not_planned")
    await hub.later()
    expect(it.stuck).toMatchObject([{ title: "rehearsal's idea board: a yes came back without being built" }])
    expect(it.stuck[0]!.body).toContain("\n- ourostack/duck#1\n")
    expect(await (await it.us("GET", "/rehearsal/waiting")).json()).toMatchObject({ waiting: [], back: [{ id: BRICK, round: 1, issue: 1 }] })
    // Reopening it is enough, before anybody has taken it, and it's a while before nobody taking it counts.
    it.pass(24 * HOUR)
    hub.reopen()
    await hub.later()
    expect(it.stuck).toMatchObject([{ state: "closed" }])
    hub.close("not_planned")
    it.fails.push({ method: "POST", as: 500 })
    await hub.later()
    expect(it.stuck).toHaveLength(1)
    // It's only just stuck, however long it had been a yes.
    expect(it.board.untold(true)).toBe(false)
    it.pass(MINUTE)
    await it.read()
    expect(it.stuck.map(({ state }) => state)).toEqual(["closed", "open"])
    expect(await it.say(BRICK, { for: "back", say: "yes" })).toBe("bad_say")
    await it.send("cat", "snake", "a snake that says hiss when you turn the wheel")
    it.answer("snake", { say: "no", reason: "That one stays quiet." })
    expect(await it.say(BRICK, { for: "back", say: "no", reason: "Somebody wants a snake that says hiss when you turn the wheel." })).toBe("quotes_another")
    expect(await it.say(BRICK, { for: "back", say: "no", reason: "It can't be done on a phone." })).toBe(true)
    await it.read()
    expect((await it.page("ann")).yours).toMatchObject([{ state: "no", answer: "It can't be done on a phone." }])
    // Whoever wanted it still hears after its sender has deleted theirs, and then nothing of it is kept.
    await it.ok("DELETE", `/ideas/${BRICK}`, "ann")
    await it.read()
    expect((await it.page("bob")).others).toMatchObject([{ place: "no", answer: "It can't be done on a phone." }])
    await it.ok("DELETE", "/ideas", "bob")
    await it.read()
    expect([...it.sql.exec("SELECT id FROM ideas WHERE id = ?", BRICK)]).toEqual([])
    expect(it.stuck.map(({ state }) => state)).toEqual(["closed", "closed"])
  })

  it("has our agents ask the owner, with how many want each", async () => {
    const it = building()
    await it.send("ann", "brick", "a brick, says Ann of 1 Elm St")
    await it.send("bob", "snake", "a snake")
    await it.read()
    it.answer("brick", { say: "deciding", job: JOB })
    await it.read()
    expect(it.stuck).toMatchObject([{ title: "rehearsal's idea board: the owner has something to decide" }])
    expect(it.stuck[0]!.body).toContain("\n- \"Mark a missed day on the wheel\" (1 person wants it, waiting since 2027-01-15)\n")
    it.board.join(ideaId("snake"), 1, BRICK)
    it.pass(HOUR / 2)
    await it.send("cat", "duck", "a duck")
    it.pass(HOUR / 2)
    await it.read()
    expect(it.stuck).toHaveLength(1)
    // Something else getting stuck doesn't have this one looked at any sooner.
    const looks = () => it.calls.filter(({ path }) => path.endsWith("/ouro-work-substrate/issues/1")).length
    const before = looks()
    it.pass(HOUR / 2)
    await it.read()
    expect([it.stuck.length, looks()]).toEqual([2, before])
    expect(it.stuck[0]!.body).toContain("(2 people want it,")
    expect(JSON.stringify(it.stuck)).not.toMatch(/Elm/)
    // GitHub refuses a body that's too long.
    for (let i = 0; i < 51; i++) {
      await it.send(`p${i}`, `many${i}`)
      it.answer(`many${i}`, { say: "deciding", job: JOB })
    }
    it.pass(HOUR)
    await it.read()
    expect(it.stuck[0]!.body!.match(/^- "/gm)).toHaveLength(50)
    expect(it.stuck[0]!.body).toContain("\n- and 2 more, in ")
    for (let i = 0; i < 51; i++) it.answer(`many${i}`, { say: "no", reason: "Not this one." }, 1, "deciding")
    expect(await it.say(BRICK, { for: "owner", say: "no", reason: "Not this one." })).toBe(true)
    await it.read()
    expect(it.stuck[0]!.state).toBe("closed")
  })

  it("isn't healthy while something is stuck and our agents can't be told", async () => {
    const health = async ({ worker, env }: Pick<ReturnType<typeof service>, "worker" | "env">) => {
      const response = await worker.fetch(new Request("https://ideas.example.test/health"), env)
      return [response.status, await response.json()]
    }
    const keyless = service()
    await keyless.send("ann", "brick")
    await keyless.read()
    keyless.pass(2 * HOUR)
    await keyless.read()
    expect(await health(keyless)).toEqual([200, { ok: true, service: "ouro-idea-board" }])
    keyless.pass(HOUR)
    expect(await health(keyless)).toEqual([503, { ok: false, service: "ouro-idea-board", stuck: ["rehearsal"] }])
    const it = building()
    await it.send("ann", "brick")
    for (let hours = 0; hours < 5; hours++) {
      await it.read()
      it.pass(HOUR)
    }
    expect((await health(it))[0]).toBe(200)
    // A broken board can't open an issue about itself.
    vi.spyOn(it.board, "untold").mockImplementationOnce(() => { throw new Error("broken") })
    expect(await health(it)).toMatchObject([503, { stuck: ["rehearsal"] }])
    const gone = { ...it, env: { ...it.env, IDEA_BOARDS: { idFromName: (name: string) => name, get: () => ({ fetch: async () => { throw new Error("gone") } }) } } }
    expect(await health(gone)).toMatchObject([503, { stuck: Object.keys(BOARDS) }])
  })

  it("asks GitHub about each person once, and only about a few", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.read()
    const hub = onGitHub(it)
    for (let i = 0; i < 30; i++) hub.comment("Seen working everywhere", `stranger${i % 15}`)
    await hub.later()
    expect(it.calls.filter(({ path }) => path.includes("/collaborators/"))).toHaveLength(10)
    expect(await stateOf(it, "ann")).toBe("yes")
  })

  it("takes the line on an issue that's still open, and closes it", async () => {
    const it = building()
    await it.yes("ann", "brick")
    await it.read()
    const hub = onGitHub(it)
    // Somebody's doubt isn't a yes, but it doesn't hide the one before it.
    hub.comment("Seen working in 1.4", "builder")
    hub.comment("Seen working in 1.4, but not on my iPad")
    await hub.later()
    expect((await it.page("ann", "?version=1.4")).yours).toMatchObject([{ state: "in" }])
    expect(hub.issue).toMatchObject({ state: "closed", state_reason: "completed" })
  })

  it("follows the idea to whoever has it when its sender takes it back meanwhile", async () => {
    const it = building()
    for (const [name, works, shared] of [["one", true, true], ["two", false, true], ["three", true, false], ["four", false, false]] as const) {
      await it.yes("ann", name, { line: null })
      if (shared) {
        await it.send("bob", `bob-${name}`)
        await it.read()
        it.board.join(ideaId(`bob-${name}`), 1, ideaId(name))
      }
      await it.read()
      const hub = onGitHub(it, it.issues.length)
      hub.issue.assignees.push("builder")
      await hub.later()
      if (works) hub.comment("Seen working everywhere")
      else hub.close("not_planned")
      it.meanwhile.push(() => it.ok("DELETE", `/ideas/${ideaId(name)}`, "ann"))
      await hub.later()
      expect(it.meanwhile).toEqual([])
      if (shared) expect((await it.page("bob")).yours.find(({ id }) => id === ideaId(`bob-${name}`))!.state).toBe(works ? "in" : "yes")
      if (shared && !works) expect(it.board.building(ideaId(`bob-${name}`))).toBe(true)
    }
  })

  it("opens nothing for a board that doesn't build, or without the App's key", async () => {
    const quiet = service()
    // An alarm set before the board knew which app it is.
    await quiet.read()
    await quiet.send("ann", "brick")
    await quiet.read()
    quiet.answer("brick")
    await quiet.read()
    expect(output.join("")).not.toContain("issue_failed")
    const keyless = service({ boards: { rehearsal: { owner: "Ari", repo: "ourostack/duck", builds: true } } })
    await keyless.send("ann", "brick")
    await keyless.read()
    keyless.answer("brick")
    await keyless.read()
    expect(output.join("")).toContain("GITHUB_APP_PRIVATE_KEY isn't set")
    expect(keyless.alarms.at(-1)).toBe(keyless.now() + MINUTE)
  })
})

describe("telling people on their phones", () => {
  const TO = (who: string) => `to-${who}`.padEnd(32, "x")
  const NEWS = "https://app.example.test/ideas/news"
  function told() {
    const calls: { to: string }[] = []
    const server = { answer: (_to: string): Response | Promise<Response> => new Response("ok") }
    const boards: Record<string, BoardConfig> = { rehearsal: { owner: "nobody", repo: "none/none", builds: false, news: NEWS } }
    const it = service({
      boards,
      github: async (url, init) => {
        expect(url).toBe(NEWS)
        const body = JSON.parse(init!.body as string) as { to: string }
        calls.push(body)
        return server.answer(body.to)
      },
    })
    const tell = (who: string, query = "", to: string | null = TO(who)) => it.ok("PUT", `/news${query}`, who, { to })
    /** What went out since last time. */
    const heard = async () => {
      await it.read()
      return calls.splice(0).sort((a, b) => a.to.localeCompare(b.to))
    }
    return { ...it, server, boards, tell, heard }
  }
  // All an app's server ever gets: which ideas they were would let it look up who sent what.
  const has = (who: string, kind: "answer" | "in" = "answer", update = false) => ({ to: TO(who), kind, update })

  it("tells its sender the answer once, and whoever wanted it only when it's in", async () => {
    const { board, send, answer, want, tell, heard, pass, alarms, now } = told()
    await send("ann", "brick")
    await tell("ann")
    expect(await heard()).toEqual([])
    answer("brick")
    await want("bob", "brick")
    await tell("bob", "?version=1.3")
    await want("cat", "brick")
    expect(await heard()).toEqual([has("ann")])
    board.building(BRICK)
    expect(await heard()).toEqual([])
    board.isIn(BRICK, "1.4", null)
    // Neither phone has 1.4 yet, so it's in for them a day later, or as soon as they have.
    expect(await heard()).toEqual([])
    expect(alarms.at(-1)).toBe(now() + 24 * HOUR)
    await tell("bob", "?version=1.4")
    expect(await heard()).toEqual([has("bob", "in")])
    pass(24 * HOUR)
    expect(await heard()).toEqual([has("ann", "in", true)])
    expect(await heard()).toEqual([])
  })

  it("holds a yes for its drawing, up to an hour, and nothing else", async () => {
    const { board, send, answer, tell, heard, pass, alarms, now } = told()
    const drawn = { ...YES, ask: true, drawing: true } as Answer
    for (const [who, name] of [["ann", "brick"], ["bob", "snake"], ["cat", "duck"], ["dan", "goose"]] as const) {
      await send(who, name)
      await tell(who)
      answer(name, name === "goose" ? { say: "no", reason: "It's there already." } : drawn)
    }
    expect(await heard()).toEqual([has("dan")])
    expect(alarms.at(-1)).toBe(now() + HOUR)
    board.draw(BRICK, 1, drawingOf("brick"))
    board.draw(ideaId("snake"), 1, null)
    expect(await heard()).toEqual([has("ann"), has("bob")])
    pass(HOUR)
    expect(await heard()).toEqual([has("cat")])
  })

  it("says a no to both, puts one person's answers together, and leaves out what the owner is deciding", async () => {
    const { sql, send, answer, want, tell, heard } = told()
    for (const name of ["one", "two", "three"]) await send("ann", name)
    await tell("ann")
    await tell("bob")
    answer("one", { say: "deciding", job: JOB })
    expect(await heard()).toEqual([])
    answer("two")
    await want("bob", "two")
    answer("three", { say: "kept", reason: "It's unkind." })
    expect(await heard()).toEqual([has("ann")])
    answer("one", { say: "no", reason: "It would change what this is." }, 1, "deciding")
    expect(await heard()).toEqual([has("ann")])
    // As when our agents turn down a yes that came back.
    sql.exec("UPDATE ideas SET state = 'no', reason = 'It can''t be done.' WHERE id = ?", ideaId("two"))
    expect(await heard()).toEqual([has("ann"), has("bob")])
  })

  it("says nothing they've already seen, and whatever they haven't when they turn it on", async () => {
    const { send, answer, see, ok, tell, heard } = told()
    await send("ann", "brick")
    answer("brick", { ...YES, ask: true } as Answer)
    await see("ann", "brick", "asked")
    await tell("ann")
    expect(await heard()).toEqual([])
    // Saying yes to it isn't news to whoever said it.
    await ok("POST", `/ideas/${BRICK}/yes`, "ann")
    expect(await heard()).toEqual([])
    // Bob's answer came while his phone was asking whether it may send him notifications.
    await send("bob", "late")
    answer("late")
    await tell("bob")
    expect(await heard()).toEqual([has("bob")])
    // The app was put on again: that phone is somebody new, and hears nothing about before.
    await send("bob", "later")
    answer("later")
    await tell("bobby", "", TO("bob"))
    expect(await heard()).toEqual([])
  })

  it("tells two people who sent the same thing, and once whoever wanted it and then sent it too", async () => {
    const { board, send, want, answer, ok, tell, heard } = told()
    await send("ann", "first")
    await send("bob", "second")
    await tell("ann")
    await tell("bob")
    board.join(ideaId("second"), 1, ideaId("first"))
    answer("first", { ...YES, ask: true } as Answer)
    expect(await heard()).toEqual([has("ann")])
    await ok("POST", `/ideas/${ideaId("first")}/yes`, "ann")
    expect(await heard()).toEqual([has("bob")])
    await want("cat", "first")
    await send("cat", "third")
    await tell("cat")
    board.join(ideaId("third"), 1, ideaId("first"))
    board.building(ideaId("first"))
    board.isIn(ideaId("first"), null, null)
    expect((await heard()).filter(({ to }) => to === TO("cat"))).toEqual([has("cat", "in")])
    expect(await heard()).toEqual([])
  })

  it("tries again when the app's server can't take it, and says so once that's lasted an hour", async () => {
    const { board, boards, send, answer, see, tell, server, heard, now, pass, alarms } = told()
    for (const who of ["ann", "bob"]) {
      await send(who, who)
      await tell(who)
      answer(who)
    }
    server.answer = (to) => to === TO("ann") ? new Response(null, { status: 500 }) : new Response("ok")
    const began = now()
    expect(await heard()).toHaveLength(2)
    for (const wait of [1, 1, 2, 4, 8, 10]) {
      expect(alarms.at(-1)).toBe(now() + wait * MINUTE)
      expect(await heard()).toEqual([])
      pass(wait * MINUTE)
      server.answer = () => Promise.reject(new Error("no route"))
      expect(await heard()).toEqual([has("ann")])
    }
    expect(output.join("")).toContain("no route")
    for (const secret of [TO("ann"), "a brick"]) expect(output.join("")).not.toContain(secret)
    const stuck = [expect.objectContaining({ kind: "news", at: began + HOUR })]
    expect(board.stuck(false)).toEqual(stuck)
    // She looks for herself, so there's nothing left to send.
    await see("ann", "ann", "yes")
    expect(await heard()).toEqual([])
    expect(board.stuck(false)).toEqual([])

    await send("ann", "more")
    answer("more")
    await heard()
    expect(board.stuck(false)).toHaveLength(1)
    // A new address is tried at once.
    await tell("ann", "", TO("anna"))
    expect(await heard()).toEqual([has("anna")])
    expect(board.stuck(false)).toHaveLength(1)
    delete boards.rehearsal!.news
    expect(await heard()).toEqual([])
    expect(board.stuck(false)).toEqual([])
  })

  it("never lets those it can't reach hold up the others", async () => {
    const { board, send, server, heard } = told()
    await send("ann", "brick")
    for (let i = 0; i < 44; i++) {
      const id = ideaId(`n${i}`)
      board.send(id, personFor(`${i}`), "a brick", null)
      board.answer(id, 1, YES)
      board.sendNews(personFor(`${i}`), TO(`${i}`), null)
    }
    // One of those in a later group turns it off while the first is on its way.
    const last = board.news().due.at(-1)!
    server.answer = () => {
      board.noNews(last.person)
      return new Response(null, { status: 500 })
    }
    const first = await heard()
    expect(first).toHaveLength(42)
    expect(first).not.toContainEqual(expect.objectContaining({ to: last.to }))
    const second = await heard()
    expect(second).toHaveLength(1)
    expect(first).not.toContainEqual(second[0])
  })

  it("keeps nothing from news that was on its way when they changed or took back their idea", async () => {
    const { board, send, answer, want, reword, ok, tell, heard, server, sql } = told()
    await send("ann", "first")
    await send("bob", "second")
    board.join(ideaId("second"), 1, ideaId("first"))
    answer("first")
    await want("cat", "first")
    await tell("ann")
    await tell("bob")
    server.answer = async (to) => {
      if (to === TO("ann")) await ok("DELETE", `/ideas/${ideaId("first")}`, "ann")
      else await reword("bob", "second", "a snake")
      return new Response("ok")
    }
    expect(await heard()).toHaveLength(2)
    expect([...sql.exec("SELECT * FROM told")]).toEqual([])
    server.answer = () => new Response("ok")
    answer("second", { ...YES, words: "a snake" } as Answer, 2)
    expect(await heard()).toEqual([has("bob")])
  })

  it("stops when they turn it off, delete everything, or their app's server says the address has gone", async () => {
    const { send, answer, ok, tell, heard, server, sql } = told()
    const left = () => [...sql.exec("SELECT * FROM news"), ...sql.exec("SELECT * FROM told")]
    for (const who of ["ann", "bob", "cat"]) {
      await send(who, who)
      await tell(who)
      answer(who)
    }
    await tell("ann", "", null)
    server.answer = async (to) => {
      if (to === TO("bob")) return new Response("gone", { status: 410 })
      // Everything goes while this is on its way.
      await ok("DELETE", "/ideas", "cat")
      return new Response("ok")
    }
    expect(await heard()).toEqual([has("bob"), has("cat")])
    expect(left()).toEqual([])
    expect(await heard()).toEqual([])
  })

  it("takes only an address nobody can guess, for an app whose server takes news", async () => {
    const { call } = told()
    for (const to of [undefined, 5, "short", "https://evil.example/".padEnd(40, "x")]) expect((await call("PUT", "/news", "ann", { to })).status).toBe(400)
    expect((await call("PUT", "/news", null, { to: TO("ann") })).status).toBe(401)
    const without = await service().call("PUT", "/news", "ann", { to: TO("ann") })
    expect([without.status, await without.json()]).toMatchObject([409, { code: "no_news" }])
  })
})

describe("the workflow that answers ideas", () => {
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1" }

  /** GitHub, as far as the board uses it. */
  function github(status = 201) {
    const calls: { url: string; body: any; auth: string | null }[] = []
    const answers = { status, keys: 200 }
    const fetcher: Fetch = async (url, init) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : null, auth: new Headers(init?.headers).get("authorization") })
      if (url.endsWith("/jwks")) return Response.json({ keys: [jwk] }, { status: answers.keys })
      return url.endsWith("/access_tokens") ? Response.json({ token: "narrowed" }, { status: answers.status }) : new Response(null, { status: 204 })
    }
    return { fetcher, calls, answers, runs: () => calls.filter(({ url }) => url.endsWith("/dispatches")).length }
  }

  const b64 = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url")
  function jobToken(now: number, claims: Record<string, unknown> = {}, head: Record<string, unknown> = {}): string {
    const seconds = now / 1000
    const signed = `${b64({ alg: "RS256", kid: "k1", ...head })}.${b64({
      iss: "https://token.actions.githubusercontent.com", aud: "https://ideas.ouro.bot", repository_id: "1217624991", ref: "refs/heads/main",
      workflow_ref: "ourostack/ouro-work-substrate/.github/workflows/decide-ideas.yml@refs/heads/main", nbf: seconds - 10, exp: seconds + 300, ...claims,
    })}`
    return `${signed}.${sign("RSA-SHA256", Buffer.from(signed), privateKey).toString("base64url")}`
  }

  beforeEach(forgetKeys)

  it("starts a run once ideas are read, and tells GitHub nothing about them", async () => {
    const hub = github()
    const { send, read, alarms, now } = service({ appKey: pem, github: hub.fetcher })
    await send("ann", "brick")
    await send("bob", "snake", "a snake")
    expect(hub.calls).toEqual([])
    await read()
    expect(hub.runs()).toBe(1)
    expect(hub.calls).toMatchObject([
      { url: "https://api.github.com/app/installations/198374888/access_tokens", body: { repository_ids: [1217624991], permissions: { actions: "write" } } },
      { url: "https://api.github.com/repos/ourostack/ouro-work-substrate/actions/workflows/decide-ideas.yml/dispatches", body: { ref: "main" }, auth: "Bearer narrowed" },
    ])
    const [, claims] = hub.calls[0]!.auth!.replace("Bearer ", "").split(".")
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({ iss: "6427222", iat: now() / 1000 - 60, exp: now() / 1000 + 540 })
    expect(alarms.at(-1)).toBe(now() + 10 * MINUTE)
  })

  it("starts another when nobody picked the idea up, or whoever did never answered", async () => {
    const hub = github()
    const { send, read, next, say, pass, alarms, now, board } = service({ appKey: pem, github: hub.fetcher })
    await send("ann", "brick")
    await read()
    pass(9 * MINUTE)
    await read()
    expect(hub.runs()).toBe(1)
    pass(MINUTE)
    await read()
    expect(hub.runs()).toBe(2)
    await next()
    expect(alarms.at(-1)).toBe(now() + 20 * MINUTE)
    pass(10 * MINUTE)
    await read()
    expect(hub.runs()).toBe(2)
    pass(10 * MINUTE)
    await read()
    expect(hub.runs()).toBe(3)
    // Each time nothing comes of it, it's held twice as long. By then it's stuck, which has a clock of its own.
    await next()
    expect(board.toCall()).toMatchObject([{ at: now() + 40 * MINUTE }])
    // With the owner, it's no agent's to answer.
    await say(BRICK, { say: "deciding", job: JOB })
    pass(HOUR)
    const woken = alarms.length
    await read()
    expect(hub.runs()).toBe(3)
    expect(alarms).toHaveLength(woken)
  })

  it("asks again in a minute when GitHub refuses, without logging what it said", async () => {
    const hub = github(500)
    const { send, read, pass, alarms, now } = service({ appKey: pem, github: hub.fetcher })
    await send("ann", "brick")
    await send("bob", "snake", "a snake")
    await read()
    expect(hub.calls).toHaveLength(1)
    expect(output.join("")).toContain("GitHub answered 500")
    expect(alarms.at(-1)).toBe(now() + MINUTE)
    hub.answers.status = 201
    pass(MINUTE)
    await read()
    expect(hub.runs()).toBe(1)
  })

  it("starts a few runs for a crowd, however many are waiting", async () => {
    const hub = github()
    const { send, read, pass, alarms, now } = service({ appKey: pem, github: hub.fetcher })
    for (let i = 0; i < 20; i++) await send(`p${i}`, `idea${i}`, `idea ${i}`)
    await read()
    expect(hub.runs()).toBe(3)
    // Those take what comes in just after them.
    await send("late", "late", "one more idea")
    await read()
    expect(hub.runs()).toBe(3)
    expect(alarms.at(-1)).toBe(now() + 2 * MINUTE)
    pass(2 * MINUTE)
    await read()
    expect(hub.runs()).toBe(4)
  })

  it("has a second report on the same idea looked at as soon as the first", async () => {
    const { send, read, next, answer, say, ok, pass } = service()
    await send("ann", "brick")
    await read()
    answer("brick")
    for (const who of ["bob", "cat", "dan"]) {
      pass(1)
      await ok("POST", `/ideas/${BRICK}/report`, who)
      await read()
      expect((await next()).next).toMatchObject({ id: BRICK, for: "report" })
      expect(await say(BRICK, { for: "report", say: "stays" })).toBe(true)
    }
  })

  it("lets that workflow in, but never to speak for the owner", async () => {
    const hub = github()
    const { send, read, us, say, now, pass, page } = service({ github: hub.fetcher })
    await send("ann", "brick")
    await read()
    const answer = (body: Record<string, unknown>) => us("POST", `/rehearsal/ideas/${BRICK}/answer`, { round: 1, ...body }, jobToken(now()))
    expect(await (await us("POST", "/rehearsal/next", {}, jobToken(now()))).json()).toMatchObject({ next: { id: BRICK } })
    expect(await (await answer({ say: "deciding", job: JOB })).json()).toEqual({ done: true })
    const owner = await answer({ for: "owner", say: "no", reason: "No." })
    expect([owner.status, await owner.json()]).toMatchObject([403, { code: "not_the_owner" }])
    expect((await us("POST", `/rehearsal/ideas/${BRICK}/answer`, { round: 1, for: "back", say: "no", reason: "No." }, jobToken(now()))).status).toBe(403)
    pass(HOUR)
    expect((await us("GET", "/rehearsal/waiting", undefined, jobToken(now()))).status).toBe(200)
    // GitHub's keys are asked for once.
    expect(hub.calls).toHaveLength(1)
    expect(await say(BRICK, { for: "owner", say: "no", reason: "No." })).toBe(true)
    expect((await page("ann")).yours).toMatchObject([{ state: "no" }])
  })

  it("asks Cloudflare's model for that workflow, and keeps what was asked out of the log", async () => {
    const { env, us, now, worker } = service({ github: github().fetcher })
    const asked: [string, Record<string, unknown>][] = []
    let reply: () => unknown = () => new Response("data: [DONE]\n\n").body
    env.AI = { run: async (...given) => { asked.push(given); return reply() } }
    const model = "@cf/deepseek-ai/deepseek-v4.1-flash-1214"
    const ask = (body: Record<string, unknown> = {}) => us("POST", "/../model/chat/completions", { model, messages: ["a brick"], ...body }, jobToken(now()))

    const streamed = await ask({ stream: true })
    expect([streamed.headers.get("content-type"), await streamed.text()]).toEqual(["text/event-stream", "data: [DONE]\n\n"])
    reply = () => ({ choices: [] })
    expect(await (await ask({ max_tokens: 5 })).json()).toEqual({ choices: [] })
    expect(asked).toEqual([[model, { max_tokens: 16_000, messages: ["a brick"], stream: true }], [model, { max_tokens: 5, messages: ["a brick"] }]])

    for (const [message, code] of [["3040: a brick was too much", "3040"], ["a brick broke", "unknown"]] as const) {
      reply = () => { throw new Error(message) }
      const failed = await ask()
      expect([failed.status, await failed.json()]).toMatchObject([502, { error: `Cloudflare couldn't run ${model} (its code: ${code})` }])
    }
    expect(output.join("")).toContain("3040")
    expect(output.join("")).not.toContain("a brick")

    for (const other of ["@cf/meta/other", undefined]) expect((await ask({ model: other })).status).toBe(400)
    const nobody = new Request("https://ideas.example.test/v1/agents/model/chat/completions", { method: "POST", body: JSON.stringify({ model }) })
    expect((await worker.fetch(nobody, env)).status).toBe(401)
    expect(asked).toHaveLength(4)
  })

  it("lets nothing else in", async () => {
    const hub = github()
    const { us, now, pass } = service({ github: hub.fetcher })
    const tried = async (token: string) => (await us("GET", "", undefined, token)).status
    const seconds = now() / 1000
    for (const claims of [
      { iss: "https://evil.example" }, { aud: "https://github.com/ourostack" }, { repository_id: "1" }, { exp: seconds - 61 }, { nbf: seconds + 61 }, { exp: undefined }, { ref: "refs/heads/other" },
      { workflow_ref: "ourostack/ouro-work-substrate/.github/workflows/ci.yml@refs/heads/main" },
      { workflow_ref: "ourostack/ouro-work-substrate/.github/workflows/decide-ideas.yml@refs/heads/other" },
    ]) expect(await tried(jobToken(now(), claims)), JSON.stringify(claims)).toBe(401)
    expect(await tried(jobToken(now(), {}, { alg: "none" }))).toBe(401)
    expect(await tried("not.a.token")).toBe(401)
    expect(hub.calls).toEqual([])
    const [head, , signature] = jobToken(now()).split(".")
    expect(await tried(`${head}.${jobToken(now(), { actor: "somebody" }).split(".")[1]}.${signature}`)).toBe(401)
    // Keys nobody has heard of can't have us asking GitHub every time.
    expect(await tried(jobToken(now(), {}, { kid: "k2" }))).toBe(401)
    expect(hub.calls).toHaveLength(1)
    pass(MINUTE)
    hub.answers.keys = 500
    expect(await tried(jobToken(now(), {}, { kid: "k2" }))).toBe(503)
    expect(await tried(jobToken(now()))).toBe(200)
  })
})
