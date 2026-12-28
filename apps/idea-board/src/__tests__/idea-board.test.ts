import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { hasVersion, isCutOf, PAGE, personFor, type Answer, type Other, type Page, type SqlLike, type Yours } from "../board"
import { BoardHandler, createIdeaBoardWorker, MAX_BODY_BYTES, MAX_WORDS } from "../worker"

/** Cloudflare's SqlStorage shape over an in-memory SQLite database. */
function memorySql(): SqlLike {
  const db = new DatabaseSync(":memory:")
  return { exec: (query, ...bindings) => db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[] }
}

const HOUR = 60 * 60 * 1000
const YES: Answer = { say: "yes", words: "a brick", line: "There'd be a brick on the wheel.", ask: false, bug: false }
const phoneId = (name: string) => name.padEnd(32, "x")
const ideaId = (name: string) => `idea-${name}`.padEnd(16, "x")
const PHOTO = Buffer.from("a photo").toString("base64")

const drawingOf = (name: string) => ({ screen: Buffer.from(`${name} screen`).toString("base64"), alone: Buffer.from(`${name} alone`).toString("base64"), says: `A ${name} on the wheel` })
const BRICK = ideaId("brick")

function service() {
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
  const handler = new BoardHandler({ storage: { sql, setAlarm: async (at) => { alarms.push(at) }, transactionSync: (change) => change() } }, ai, () => time)
  const env = { IDEA_BOARDS: { idFromName: (name: string) => name, get: () => handler } }
  const worker = createIdeaBoardWorker()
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
  const send = (who: string, name: string, words = "a brick", photo?: string) => ok("POST", "/ideas", who, { id: ideaId(name), words, ...(photo ? { photo } : {}) }) as Promise<Yours>
  const reword = (who: string, name: string, words: string) => ok("PUT", `/ideas/${ideaId(name)}/words`, who, { words }) as Promise<Yours>
  const want = (who: string, name: string, wanted = true, query = "") => ok("PUT", `/ideas/${ideaId(name)}/want${query}`, who, { wanted }) as Promise<Other>
  const page = (who: string | null, query = "") => ok("GET", query, who) as Promise<Page & { open: boolean; readBy: string[] }>
  const unseen = async (who: string, query = "") => {
    const { yours, others } = await page(who, query)
    return [...yours, ...others].filter((item) => item.unseen)
  }
  const see = async (who: string, name: string, state: string) => ok("POST", "/seen", who, { ideas: [{ id: ideaId(name), state }] })
  const answer = (name: string, given: Answer = YES, round = 1) => handler.board.answer(ideaId(name), round, given)
  const read = (...said: unknown[]) => {
    replies.push(...said)
    return handler.alarm()
  }
  return { read, asked, alarms, now: () => time, board: handler.board, sql, env, worker, call, ok, send, reword, want, page, unseen, see, answer, pass: (ms: number) => { time += ms } }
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
    answer("one", { say: "deciding" })
    expect(await unseen("ann")).toMatchObject([{ state: "deciding", canChange: true }])
    answer("one", { say: "no", reason: "It would change what this is." })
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
    answer("bug", { say: "yes", words: null, line: null, ask: false, bug: true })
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
    answer("brick", { say: "deciding" })
    await unseen("ann")
    answer("brick")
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
    expect(board.join(ideaId("second"), 2, ideaId("first"))).toBe(false)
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
    expect(board.join(ideaId("a"), 1, ideaId("a"))).toBe(false)
    expect(board.join(ideaId("a"), 1, ideaId("none"))).toBe(false)
    expect(board.join(ideaId("a"), 2, ideaId("b"))).toBe(false)
    board.join(ideaId("a"), 1, ideaId("b"))
    expect(board.join(ideaId("c"), 1, ideaId("a"))).toBe(false)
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
    // Nothing is waiting, so nothing wakes it.
    expect(alarms).toHaveLength(2)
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
    const { board, send, read, alarms, now, pass } = service()
    await send("ann", "brick", "a brick")
    for (let i = 0; i < 10; i++) {
      expect(board.form(BRICK)).toBe(null)
      await read(new Error("5000: broken"))
      pass(alarms.at(-1)! - now())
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
