// One app's ideas, kept in its Durable Object's SQLite storage.
//
// Nobody but its sender sees an idea until it's answered and on the board. A person is only ever the SHA-256 of the
// random id their app made, and never leaves this file. Every step can run twice.
import { createHash, randomUUID } from "node:crypto"
import type { OwnIdea } from "./boards"
import type { Read, ToRead } from "./reader"

/** The part of Cloudflare's `SqlStorage` the board uses. */
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): Iterable<Record<string, unknown>>
}

export class BoardError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

/** Where an idea has got to. `sent` hasn't been answered; `asked` waits for its sender's "Yes, that!". */
export type State = "sent" | "asked" | "deciding" | "kept" | "no" | "idea" | "building" | "in"

const CAN_CHANGE: readonly State[] = ["sent", "asked", "deciding"]
const ANSWERED: readonly State[] = ["idea", "building", "in"]
/** The order an idea goes through, so a late "seen" never takes somebody back to an earlier one. */
const ORDER: readonly State[] = ["sent", "deciding", "asked", "idea", "building", "in", "no", "kept"]
const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
/** How often GitHub is asked who has taken what. */
const LOOK_MS = 5 * MINUTE_MS
/** How many forms that break a rule it takes before the idea goes on without one. */
const BAD_FORMS = 3
/** How many tries of any kind, which takes about an hour. */
const TRIES = 10
/** How long one agent has with an idea before another is given it. */
const GIVEN_MS = 20 * MINUTE_MS
/** How many times that doubles, for one nothing comes of: about a day in the end. */
const MAX_DOUBLED = 6
/** How long an issue that was asked for has to show up before it's looked for. */
const APPEARS_MS = MINUTE_MS
/** How often the number on an issue nobody has taken is brought up to date. */
const RECOUNT_MS = 60 * MINUTE_MS
/** How long before something counts as stuck. */
const HOUR_MS = 60 * MINUTE_MS
const WEEK_MS = 7 * DAY_MS
/** How often the issue about something stuck is looked at while it still is. */
export const FLAG_MS = HOUR_MS
/** With ideas waiting and no answer sent for this long, the box shuts until the next one. */
const SHUT_MS = 3 * DAY_MS
/** How many of the board's ideas an agent is shown beside the one it answers. */
const BESIDE = 300
/** The most characters of earlier ideas the model gets, newest first, so a big board still fits. */
const MAX_OTHERS = 60_000

/** Most ideas each part of the board sends at once; `find` reaches the rest. */
export const PAGE = 50

interface Row {
  id: string
  person: string | null
  words: string | null
  board_words: string | null
  line: string | null
  /** The name its two pictures are kept under, which nobody can guess. */
  drawing: string | null
  says: string | null
  reason: string | null
  state: State
  round: number
  joined_to: string | null
  bug: number
  sent_at: number
  moved_at: number
  in_version: string | null
  in_spot: string | null
  in_name: string | null
}

/** One of the ideas this phone sent. The fields are the screens' own, from docs/idea-board.md. */
export interface Yours {
  id: string
  words: string
  state: "sent" | "asked" | "yes" | "no" | "kept" | "deciding" | "in"
  answer: string | null
  line: string | null
  drawing: Drawing | null
  spot: string | null
  unseen: boolean
  canChange: boolean
  /** It's in, and this phone's copy of the app is older. */
  update: boolean
}

/** One of everybody else's. */
export interface Other {
  id: string
  words: string | null
  place: "idea" | "building" | "in" | "no"
  answer: string | null
  line: string | null
  drawing: Drawing | null
  wanted: boolean
  /** How many other people want it. Null until this phone does, and when nobody else does. */
  count: number | null
  canReport: boolean
  spot: string | null
  unseen: boolean
  update: boolean
}

export interface Drawing {
  /** The app's page with the pencil on it. */
  screen: string
  /** Only the pencil lines, on a clear background. */
  alone: string
  /** What VoiceOver reads. */
  says: string
}

export interface Page {
  yours: Yours[]
  others: Other[]
  /** There's more on the board than this; `find` reaches it. */
  more: boolean
  /** The one new thing somebody else asked for, until this phone has seen it. */
  new: { id: string; spot: string; name: string } | null
}

export interface Viewer {
  person: string | null
  version: string | null
}

export type Answer =
  | { say: "yes"; words: string | null; line: string | null; ask: boolean; bug: boolean; job: Job; drawing?: boolean }
  | { say: "no"; reason: string }
  | { say: "kept"; reason: string; stop?: boolean }
  | { say: "deciding"; job: Job }

/** What to build, in an agent's words. Its title is also the one line the owner is asked. */
export interface Job {
  title: string
  body: string
}

/** A yes with no issue yet. */
export interface ToBuild {
  id: string
  job: Job
  /** Its picture's name. */
  drawing: string | null
  bug: boolean
  people: number
  /** One of the app's own, which nobody asked for. */
  own: boolean
  /** Set once an issue was asked for and its number never came back. */
  key: string | null
  begun: number | null
}

/** A kind of thing that has stopped, or will have at `at`. */
/** One notification: this person has an answer, or something they wanted is in. */
export interface News {
  person: string
  to: string
  kind: "answer" | "in"
  /** It's in, but only in a newer version than this phone has. */
  update: boolean
  nextAt: number
  ideas: { id: string; round: number; said: Said }[]
}

type Said = "yes" | "no" | "in"

export interface Stuck {
  kind: "answers" | "news" | "builds" | "back" | "owner"
  at: number
  /** What our agents are told about each. Public, so never anything somebody typed. */
  lines: string[]
}

/** The issue that says so. */
export interface Flag {
  key: string
  begun: number
  number: number | null
  looked_at: number
}

export type ReportAnswer = { say: "stays" } | { say: "kept"; reason: string; stop?: boolean }

/** Something our agents, or the owner, have to say something about. */
export interface Waiting {
  id: string
  round: number
  for: "answer" | "report" | "owner"
  since: number
  /** How many people want it, whoever sent it included. */
  people: number
  photo: boolean
  /** What the model made of it. It came from a stranger's words, so it's no more to be trusted than they are. */
  form: Read[] | null
  words: string | null
  line: string | null
  /** What its drawing shows, in words. */
  says: string | null
  job: Job | null
}

/** Reported since anybody last looked. */
const UNSETTLED = "state <> 'kept' AND EXISTS (SELECT 1 FROM reports WHERE reports.idea = ideas.id AND at > COALESCE((SELECT at FROM looked WHERE looked.idea = ideas.id), -1))"

export function personFor(phoneId: string): string {
  return createHash("sha256").update(phoneId).digest("hex")
}

/** Whether `version` is `wanted` or later, comparing dotted numbers. */
export function hasVersion(version: string, wanted: string): boolean {
  const left = version.split(".").map(Number)
  const right = wanted.split(".").map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0)
    if (difference !== 0) return difference > 0
  }
  return true
}

export function squash(text: string): string {
  return text.trim().replace(/\s+/gu, " ")
}

/** Whether `cut` is `words` with whole words taken out and nothing added, moved or changed. */
export function isCutOf(cut: string, words: string): boolean {
  const kept = squash(cut).split(" ")
  if (kept[0] === "") return false
  let next = 0
  for (const word of squash(words).split(" ")) if (word === kept[next]) next++
  return next === kept.length
}

/** In `called`, stands for every idea. */
const EVERY = "*"
const whatFor = (one: Waiting) => `${one.id} ${one.for} ${one.round}`

export class Board {
  constructor(private readonly sql: SqlLike, private readonly now: () => number = Date.now) {
    sql.exec(`CREATE TABLE IF NOT EXISTS ideas (
      id TEXT PRIMARY KEY, person TEXT, words TEXT, board_words TEXT, line TEXT, drawing TEXT, says TEXT, reason TEXT,
      state TEXT NOT NULL, round INTEGER NOT NULL, joined_to TEXT, bug INTEGER NOT NULL, sent_at INTEGER NOT NULL,
      moved_at INTEGER NOT NULL, in_version TEXT, in_spot TEXT, in_name TEXT)`)
    sql.exec("CREATE INDEX IF NOT EXISTS ideas_person ON ideas (person)")
    sql.exec("CREATE INDEX IF NOT EXISTS ideas_joined ON ideas (joined_to)")
    sql.exec("CREATE INDEX IF NOT EXISTS ideas_state ON ideas (state, moved_at)")
    sql.exec("CREATE TABLE IF NOT EXISTS photos (idea TEXT PRIMARY KEY, base64 TEXT NOT NULL)")
    sql.exec("CREATE TABLE IF NOT EXISTS pictures (name TEXT, which TEXT, base64 TEXT NOT NULL, PRIMARY KEY (name, which))")
    sql.exec("CREATE TABLE IF NOT EXISTS wants (idea TEXT, person TEXT, PRIMARY KEY (idea, person)) WITHOUT ROWID")
    sql.exec("CREATE INDEX IF NOT EXISTS wants_person ON wants (person)")
    // The state each person has looked at. The phone says which one that was, so an answer it never got is still news.
    sql.exec("CREATE TABLE IF NOT EXISTS shown (idea TEXT, person TEXT, state TEXT NOT NULL, PRIMARY KEY (idea, person)) WITHOUT ROWID")
    sql.exec("CREATE TABLE IF NOT EXISTS reports (idea TEXT, person TEXT, at INTEGER NOT NULL, PRIMARY KEY (idea, person)) WITHOUT ROWID")
    // What's waiting to be read, and what came of it.
    sql.exec("CREATE TABLE IF NOT EXISTS to_read (idea TEXT PRIMARY KEY, tries INTEGER NOT NULL, bad INTEGER NOT NULL, next_at INTEGER NOT NULL) WITHOUT ROWID")
    sql.exec("CREATE TABLE IF NOT EXISTS forms (idea TEXT PRIMARY KEY, form TEXT NOT NULL) WITHOUT ROWID")
    // The ideas one Send was split into. The first id is all a phone knows until it loads the page again.
    sql.exec("CREATE TABLE IF NOT EXISTS parts (n INTEGER PRIMARY KEY, part TEXT NOT NULL UNIQUE, whole TEXT NOT NULL)")
    sql.exec("CREATE INDEX IF NOT EXISTS parts_whole ON parts (whole)")
    // What our agents were given, wrote and looked at.
    sql.exec("DROP TABLE IF EXISTS given")
    sql.exec("CREATE TABLE IF NOT EXISTS handed (idea TEXT PRIMARY KEY, what TEXT NOT NULL, until INTEGER NOT NULL, times INTEGER NOT NULL) WITHOUT ROWID")
    // What a run was last started for, and when another may be.
    sql.exec("CREATE TABLE IF NOT EXISTS called (idea TEXT PRIMARY KEY, what TEXT NOT NULL, until INTEGER NOT NULL) WITHOUT ROWID")
    sql.exec("CREATE TABLE IF NOT EXISTS jobs (idea TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL) WITHOUT ROWID")
    // Yeses that are being drawn, and how long their notification and issue wait for that.
    sql.exec("CREATE TABLE IF NOT EXISTS drawing (idea TEXT PRIMARY KEY, until INTEGER NOT NULL) WITHOUT ROWID")
    sql.exec("CREATE TABLE IF NOT EXISTS looked (idea TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID")
    // The issue each yes became. With no idea, nobody wants it any more and it's to be closed.
    sql.exec("CREATE TABLE IF NOT EXISTS issues (key TEXT PRIMARY KEY, idea TEXT UNIQUE, begun INTEGER NOT NULL, number INTEGER, people INTEGER, counted_at INTEGER) WITHOUT ROWID")
    // How many times an issue had been reopened when its idea last went back among the ideas.
    sql.exec("CREATE TABLE IF NOT EXISTS tries (key TEXT PRIMARY KEY, reopened INTEGER NOT NULL) WITHOUT ROWID")
    // Yeses that came back without being built, by their issue's key, until somebody starts them again.
    sql.exec("CREATE TABLE IF NOT EXISTS back (key TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID")
    // The issue that tells our agents each kind of thing that's stuck.
    sql.exec("CREATE TABLE IF NOT EXISTS flags (kind TEXT PRIMARY KEY, key TEXT NOT NULL, begun INTEGER NOT NULL, number INTEGER, looked_at INTEGER NOT NULL) WITHOUT ROWID")
    // Where to send a person's news, for those who asked, the version their phone last had, and since when it hasn't got through.
    sql.exec("CREATE TABLE IF NOT EXISTS news (person TEXT PRIMARY KEY, send_to TEXT NOT NULL, version TEXT, next_at INTEGER NOT NULL DEFAULT 0, failing_at INTEGER) WITHOUT ROWID")
    // What each has been told on their phone about an idea: yes, no or in.
    sql.exec("CREATE TABLE IF NOT EXISTS told (idea TEXT, person TEXT, said TEXT, PRIMARY KEY (idea, person, said)) WITHOUT ROWID")
    // The app this board is, and when it last asked GitHub anything.
    sql.exec("CREATE TABLE IF NOT EXISTS facts (name TEXT PRIMARY KEY, value) WITHOUT ROWID")
    // Who can't send any more. It outlives everything else of theirs, or deleting would undo it.
    sql.exec("CREATE TABLE IF NOT EXISTS stopped (person TEXT PRIMARY KEY) WITHOUT ROWID")
    // The app's own ideas, from boards.ts. One stays here when it's turned down, so it isn't put up again.
    sql.exec("CREATE TABLE IF NOT EXISTS own (idea TEXT PRIMARY KEY) WITHOUT ROWID")
    // Ids only, so a Send that arrives after its idea was taken back can't put it back.
    sql.exec("CREATE TABLE IF NOT EXISTS gone (id TEXT PRIMARY KEY) WITHOUT ROWID")
    // An idea sent before this board could read is read now.
    sql.exec(`INSERT OR IGNORE INTO to_read (idea, tries, bad, next_at) SELECT id, 0, 0, sent_at FROM ideas
      WHERE state = 'sent' AND joined_to IS NULL AND id NOT IN (SELECT idea FROM forms)`)
  }

  // The app's own ideas

  /**
   * Puts up what's new in the app's own list, corrects the words and where one opens, and takes down what has left it,
   * unless somebody wants that. Says whether any came or went. Run it in a transaction.
   */
  keepOwn(ideas: readonly OwnIdea[]): boolean {
    const held = new Set(([...this.sql.exec("SELECT idea FROM own")] as { idea: string }[]).map(({ idea }) => idea))
    let changed = false
    ideas.forEach((idea, index) => {
      const { id, words, line = null } = idea
      const [version, spot, name] = "job" in idea ? [null, null, null] : [idea.since, idea.at?.spot ?? null, idea.at?.name ?? null]
      held.delete(id)
      const [there] = this.rows("id = ?", id)
      if (there) {
        // A phone sent something under this id first, so it's theirs.
        if (there.person !== null) return
        this.sql.exec("UPDATE ideas SET board_words = ?, line = ? WHERE id = ?", words, line, id)
        if (version !== null) this.sql.exec("UPDATE ideas SET in_spot = ?, in_name = ? WHERE id = ?", spot, name, id)
      } else {
        // Newest first is how the page goes, so the list keeps its order there.
        const at = this.now() - index
        this.sql.exec(
          "INSERT INTO ideas (id, board_words, line, state, round, bug, sent_at, moved_at, in_version, in_spot, in_name) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?)",
          id, words, line, version === null ? "idea" : "in", at, at, version, spot, name,
        )
        if ("job" in idea) this.sql.exec("INSERT INTO jobs (idea, title, body) VALUES (?, ?, ?)", id, idea.job.title, idea.job.body)
        changed = true
      }
      this.sql.exec("INSERT OR IGNORE INTO own (idea) VALUES (?)", id)
    })
    for (const id of held) {
      const [row] = this.rows("id = ? AND state = 'in'", id)
      // They may not have heard yet that it's in.
      if (row && this.people(id) > 0) continue
      this.sql.exec("DELETE FROM own WHERE idea = ?", id)
      if (row) this.remove(row)
      changed = true
    }
    this.letGo()
    return changed
  }

  private isOwn(id: string): boolean {
    return [...this.sql.exec("SELECT 1 FROM own WHERE idea = ?", id)].length > 0
  }

  // What an app does

  /** The whole page: what this phone sent, then what's in, being built and wanted. */
  page(viewer: Viewer, find: string, address: (picture: string) => string): Page {
    const yours = this.mine(viewer.person).map((row) => this.yours(row, viewer, address))
    const parts: Record<Other["place"], Other[]> = { no: [], in: [], building: [], idea: [] }
    let more = false
    const wanted = squash(find).toLowerCase()
    for (const row of this.rows(`state IN ('idea', 'building', 'in', 'no') AND bug = 0 AND joined_to IS NULL ORDER BY moved_at DESC, id`)) {
      if (this.ownsInto(row.id, viewer.person) || !this.canSee(row, viewer.person)) continue
      if (wanted !== "" && !`${row.board_words ?? ""} ${row.line ?? ""}`.toLowerCase().includes(wanted)) continue
      const other = this.other(row, viewer, address)
      // A no is said once, to those who wanted it.
      if (other.place === "no" && !other.unseen) continue
      if (parts[other.place].length < PAGE || other.unseen) parts[other.place].push(other)
      else more = true
    }
    const others = [...parts.no, ...parts.in, ...parts.building, ...parts.idea]
    return { yours, others, more, new: this.newest(viewer) }
  }

  /** Sends an idea. The phone makes its id, so the same Send twice is one idea. */
  send(id: string, person: string, words: string, photo: string | null): void {
    if (this.rows("id = ?", id).length > 0 || this.partsOf(id).length > 0) {
      this.own(id, person)
      return
    }
    if ([...this.sql.exec("SELECT id FROM gone WHERE id = ?", id)].length > 0) throw new BoardError(410, "taken_back", "that idea was taken back")
    this.maySend(person)
    this.sql.exec(
      "INSERT INTO ideas (id, person, words, state, round, bug, sent_at, moved_at) VALUES (?, ?, ?, 'sent', 1, 0, ?, ?)", id, person, words, this.now(), this.now(),
    )
    if (photo !== null) this.sql.exec("INSERT INTO photos (idea, base64) VALUES (?, ?)", id, photo)
    this.readSoon(id)
  }

  /** New words replace the old ones and go round again. A picture that came with them stays. */
  changeWords(sent: string, person: string, words: string): "changed" | "not_here" {
    this.maySend(person)
    const parts = this.partsOf(sent)
    if (parts.length === 0 && this.rows("id = ?", sent).length === 0) {
      // Its first Send may still be on the way. The phone sends the new words as a new idea, so the old ones mustn't land beside it.
      this.markGone(sent)
      return "not_here"
    }
    if (parts.length > 0 && parts.map((part) => part.words).join(" ") === squash(words)) return "changed"
    // Changing what was split replaces every part that has no answer yet.
    const open = parts.filter((part) => part.person === person && CAN_CHANGE.includes(part.state))
    const row = open[0] ?? this.own(sent, person)
    for (const part of open.slice(1)) this.remove(part)
    const { id } = row
    if (row.words === words) return "changed"
    if (row.joined_to === null && !CAN_CHANGE.includes(row.state)) {
      throw new BoardError(409, "answered", "that idea has its answer, so send the new words as a new idea")
    }
    if (row.joined_to === null) this.release(id)
    this.restart(id, words)
    return "changed"
  }

  /** "Yes, that!" */
  confirm(id: string, person: string): void {
    const row = this.own(id, person)
    if (row.state !== "asked") {
      if (ANSWERED.includes(row.state)) return
      throw new BoardError(409, "not_asked", "nothing was asked about that idea")
    }
    this.move(id, "idea")
    this.markShown(id, person, "idea")
  }

  want(id: string, person: string, version: string | null): void {
    if (this.wants(id, person)) return
    const row = this.onBoard(id, person)
    if (this.ownsInto(id, person)) return
    this.sql.exec("INSERT INTO wants (idea, person) VALUES (?, ?)", id, person)
    // They tapped it as their phone shows it now, so only what happens next is news.
    this.markShown(id, person, this.stateFor(false, row, { person, version }))
  }

  unwant(id: string, person: string): void {
    this.sql.exec("DELETE FROM wants WHERE idea = ? AND person = ?", id, person)
  }

  /** This phone's person has looked at this idea, in this state. */
  seen(id: string, person: string, state: State): void {
    const before = this.shown(id, person)
    if (this.rows("id = ?", id).length === 0 || (before !== null && ORDER.indexOf(before) >= ORDER.indexOf(state))) return
    this.markShown(id, person, state)
  }

  /** Hides an idea from whoever reported it, at once. */
  report(id: string, person: string): void {
    if (this.reported(id, person)) return
    const row = this.rows("id = ?", id)[0]
    if (!row || (row.person !== person && !this.canSee(row, person))) throw new BoardError(404, "not_found", "no such idea")
    if (row.person === person) throw new BoardError(409, "yours", "that one's yours; take it back instead")
    this.unwant(id, person)
    this.sql.exec("INSERT INTO reports (idea, person, at) VALUES (?, ?, ?)", id, person, this.now())
    // One that's still to be read keeps its place, or enough reports would put that off for ever.
    if (row.words !== null) this.sql.exec("INSERT OR IGNORE INTO to_read (idea, tries, bad, next_at) VALUES (?, 0, 0, ?)", id, this.now())
  }

  takeBack(id: string, person: string): void {
    const rows = [...this.partsOf(id), ...this.rows("id = ?", id)]
    if (rows.length > 0) this.own(id, person)
    for (const row of rows) if (row.person === person) this.remove(row)
    this.markGone(id)
  }

  /** Everything this phone ever sent, wanted, saw or reported. */
  forget(person: string): void {
    for (const { id } of this.mine(person)) this.takeBack(id, person)
    for (const table of ["wants", "shown", "reports", "told", "news"]) this.sql.exec(`DELETE FROM ${table} WHERE person = ?`, person)
  }

  /** One picture, as base64 PNG. Its name can't be guessed, so whoever has it was shown it. */
  picture(name: string, which: string): string {
    const [picture] = [...this.sql.exec("SELECT base64 FROM pictures WHERE name = ? AND which = ?", name, which)] as { base64: string }[]
    if (!picture) throw new BoardError(404, "not_found", "no picture there")
    return picture.base64
  }

  /** One idea as this phone sees it. */
  one(id: string, viewer: Viewer, address: (picture: string) => string): Yours | Other {
    const row = this.partsOf(id)[0] ?? this.rows("id = ?", id)[0]
    if (row && row.person !== null && row.person === viewer.person) return this.yours(row, viewer, address)
    if (!row || !this.canSee(row, viewer.person)) throw new BoardError(404, "not_found", "no such idea")
    return this.other(row, viewer, address)
  }

  // Reading

  /** When the next idea is due to be read, or null when none is waiting. */
  readAt(): number | null {
    const [{ at }] = [...this.sql.exec("SELECT MIN(next_at) AS at FROM to_read")] as [{ at: number | null }]
    return at
  }

  /** The next idea due, beside those that came before it: the first one in is the one others join. */
  toRead(): ToRead | null {
    const [row] = this.rows("id = (SELECT idea FROM to_read WHERE next_at <= ? ORDER BY next_at, idea LIMIT 1)", this.now())
    if (!row) return null
    const others = this.rows(
      "joined_to IS NULL AND state <> 'kept' AND (sent_at < ? OR (sent_at = ? AND id < ?)) ORDER BY moved_at DESC, id", row.sent_at, row.sent_at, row.id,
    )
    let room = MAX_OTHERS
    return {
      id: row.id,
      round: row.round,
      words: row.words!,
      others: others.map((other) => ({ id: other.id, words: (other.board_words ?? other.words ?? other.line ?? other.says)! })).filter(({ words }) => (room -= words.length) >= 0),
    }
  }

  /** Keeps the filled-in form. Two ideas in one Send become two, each with its own part of the words. Run it in a transaction. */
  haveRead(id: string, round: number, ideas: Read[]): boolean {
    const row = this.beingRead(id, round)
    if (!row) return false
    this.sql.exec("DELETE FROM to_read WHERE idea = ?", id)
    if (ideas.length === 1 || row.state !== "sent" || row.joined_to !== null) {
      this.sql.exec("INSERT OR REPLACE INTO forms (idea, form) VALUES (?, ?)", id, JSON.stringify(ideas))
      return true
    }
    // Every part gets an id of its own, so the first one still means everything the phone sent with it.
    for (const idea of ideas) {
      const part = randomUUID()
      this.sql.exec(
        "INSERT INTO ideas (id, person, words, state, round, bug, sent_at, moved_at) VALUES (?, ?, ?, 'sent', 1, 0, ?, ?)", part, row.person, idea.said, row.sent_at, row.moved_at,
      )
      this.sql.exec("INSERT INTO photos (idea, base64) SELECT ?, base64 FROM photos WHERE idea = ?", part, id)
      this.sql.exec("INSERT INTO forms (idea, form) VALUES (?, ?)", part, JSON.stringify([idea]))
      this.sql.exec("INSERT INTO parts (part, whole) VALUES (?, ?)", part, id)
    }
    this.sql.exec("DELETE FROM photos WHERE idea = ?", id)
    this.sql.exec("DELETE FROM ideas WHERE id = ?", id)
    return true
  }

  /** The model couldn't be reached, or its form broke a rule. It's asked again, and an idea never waits for ever. */
  notRead(id: string, round: number, badForm: boolean): void {
    const row = this.beingRead(id, round)
    if (!row) return
    const [{ tries, bad }] = [...this.sql.exec("UPDATE to_read SET tries = tries + 1, bad = bad + ? WHERE idea = ? RETURNING tries, bad", badForm ? 1 : 0, id)] as [{ tries: number; bad: number }]
    if (bad >= BAD_FORMS || tries >= TRIES) {
      this.haveRead(id, round, [{ kind: "unsure", said: squash(row.words!), board: null, same: null }])
      return
    }
    this.sql.exec("UPDATE to_read SET next_at = ? WHERE idea = ?", this.now() + (badForm ? 0 : Math.min(10, 2 ** (tries - 1)) * MINUTE_MS), id)
  }

  /** What the form says about an idea, or null while it's waiting to be read. */
  form(id: string): Read[] | null {
    const [found] = [...this.sql.exec("SELECT form FROM forms WHERE idea = ?", id)] as { form: string }[]
    return found ? JSON.parse(found.form) as Read[] : null
  }

  // What happens to an idea. `round` is the one that was read, so an answer to words since changed does nothing.
  // `from` is who it was with: once it's with the owner, only the owner's answer counts.

  answer(id: string, round: number, answer: Answer, from: "sent" | "deciding" = "sent"): boolean {
    const row = this.waiting(id, round, from)
    if (!row) return false
    this.setFact("answered_at", this.now())
    if (answer.say === "yes") {
      if (answer.words !== null && !isCutOf(answer.words, row.words!)) {
        throw new BoardError(400, "not_their_words", "the board's words must be the person's own, cut down and never reworded")
      }
      if (answer.ask && answer.line === null) throw new BoardError(400, "nothing_to_ask", "asking needs a line saying what would happen")
      this.sql.exec("UPDATE ideas SET board_words = ?, line = ?, reason = NULL, bug = ? WHERE id = ?", answer.words, answer.line, answer.bug ? 1 : 0, id)
      this.move(id, answer.ask ? "asked" : "idea")
      if (answer.drawing) this.sql.exec("INSERT OR REPLACE INTO drawing (idea, until) VALUES (?, ?)", id, this.now() + HOUR_MS)
    } else {
      this.sql.exec("UPDATE ideas SET reason = ? WHERE id = ?", answer.say === "deciding" ? null : answer.reason, id)
      this.move(id, answer.say)
      // Kept off is about one person's words, so whoever sent the same thing is read on their own.
      if (answer.say === "kept") {
        if (answer.stop) this.stop(row)
        this.release(id)
      }
    }
    if ("job" in answer) this.sql.exec("INSERT OR REPLACE INTO jobs (idea, title, body) VALUES (?, ?, ?)", id, answer.job.title, answer.job.body)
    return true
  }

  /** A yes that turned out to be a no, once it came back from being built. Everybody who wanted it is told why. */
  turnDown(id: string, round: number, reason: string): boolean {
    const row = this.cameBack().find((one) => one.id === id && one.round === round)
    if (!row) return false
    this.stopBuilding(row)
    this.sql.exec("UPDATE ideas SET reason = ? WHERE id = ?", reason, id)
    this.move(id, "no")
    return true
  }

  /** What comes of a report: the idea stays, or it's taken off the board for everybody. */
  settle(id: string, round: number, answer: ReportAnswer): boolean {
    const row = this.rows(`id = ? AND round = ? AND ${UNSETTLED}`, id, round)[0]
    if (!row) return false
    if (answer.say === "kept") {
      this.rubOut(row)
      this.sql.exec("UPDATE ideas SET reason = ?, board_words = NULL, line = NULL, drawing = NULL, says = NULL WHERE id = ?", answer.reason, id)
      this.stopBuilding(row)
      this.move(id, "kept")
      if (answer.stop) this.stop(row)
      this.release(id)
    }
    this.sql.exec("INSERT OR REPLACE INTO looked (idea, at) VALUES (?, ?)", id, this.now())
    // Something came of it, so the next report on it isn't held.
    for (const table of ["handed", "called"]) this.sql.exec(`DELETE FROM ${table} WHERE idea = ?`, id)
    return true
  }

  /** Everything somebody has to say something about, oldest first. */
  waitingList(): Waiting[] {
    const read = "id NOT IN (SELECT idea FROM to_read)"
    return [
      ...this.rows(`state = 'sent' AND joined_to IS NULL AND ${read}`).map((row) => this.asWaiting(row, "answer", row.sent_at)),
      ...this.rows(`${UNSETTLED} AND ${read}`).map((row) => this.asWaiting(row, "report", this.reportedAt(row.id))),
      ...this.rows("state = 'deciding' AND joined_to IS NULL").map((row) => this.asWaiting(row, "owner", row.moved_at)),
    ].sort((a, b) => a.since - b.since)
  }

  /** The next one for an agent. Nobody else is given it for a while, twice as long each time nothing comes of it. A later answer still counts. */
  next(): Waiting | null {
    const held = this.held("handed")
    const next = this.waitingList().find((one) => one.for !== "owner" && (held.get(whatFor(one)) ?? 0) <= this.now())
    if (!next) return null
    const what = `${next.for} ${next.round}`
    const [before] = [...this.sql.exec("SELECT times FROM handed WHERE idea = ? AND what = ?", next.id, what)] as { times: number }[]
    const times = before?.times ?? 0
    this.sql.exec("INSERT OR REPLACE INTO handed (idea, what, until, times) VALUES (?, ?, ?, ?)", next.id, what, this.now() + GIVEN_MS * 2 ** Math.min(times, MAX_DOUBLED), times + 1)
    return next
  }

  /** What needs an agent, and when each may next have a run started for it: not while an agent has it, or a run is on its way. */
  toCall(): (Waiting & { at: number })[] {
    const [handed, called] = [this.held("handed"), this.held("called")]
    const all = called.get(`${EVERY} ${EVERY}`) ?? 0
    return this.waitingList().filter((one) => one.for !== "owner").map((one) => ({ ...one, at: Math.max(one.since, all, handed.get(whatFor(one)) ?? 0, called.get(whatFor(one)) ?? 0) }))
  }

  private held(table: "handed" | "called"): Map<string, number> {
    return new Map(([...this.sql.exec(`SELECT idea, what, until FROM ${table}`)] as { idea: string; what: string; until: number }[]).map(({ idea, what, until }) => [`${idea} ${what}`, until]))
  }

  /** Nothing is started for anything before `until`. */
  hold(until: number): void {
    this.sql.exec("INSERT OR REPLACE INTO called (idea, what, until) VALUES (?, ?, ?)", EVERY, EVERY, until)
  }

  /** A run was started for this one. Nothing more is started for it before `until`. */
  called(one: Waiting, until: number): void {
    this.sql.exec("INSERT OR REPLACE INTO called (idea, what, until) VALUES (?, ?, ?)", one.id, `${one.for} ${one.round}`, until)
  }

  /** The ideas one might be the same as, newest first. */
  beside(id: string): { id: string; words: string; state: State }[] {
    return this.rows("id <> ? AND joined_to IS NULL AND state NOT IN ('sent', 'kept') ORDER BY moved_at DESC, id", id)
      .map((row) => ({ id: row.id, words: [row.board_words, row.line ?? this.job(row.id)?.title].filter(Boolean).join(": ") || (this.form(row.id)?.[0]!.board ?? ""), state: row.state }))
      .filter(({ words }) => words !== "")
      .slice(0, BESIDE)
  }

  /** What other people sent that the board doesn't show, among the ideas an agent is told about, to check that no answer quotes it. */
  unshown(id: string): string[] {
    return this.rows(
      "id <> ? AND words IS NOT NULL AND joined_to IS NULL AND state NOT IN ('sent', 'kept') AND (state NOT IN ('idea', 'building', 'in') OR bug = 1 OR board_words IS NULL) ORDER BY moved_at DESC, id LIMIT ?", id, BESIDE,
    ).map((row) => row.words!)
  }

  /** Everything typed, to check that nothing public quotes it. */
  typed(id: string): string {
    return this.rows("id = ?", id)[0]?.words ?? ""
  }

  /** The picture that came with an idea, as base64 JPEG. */
  photo(id: string): string {
    const [photo] = [...this.sql.exec("SELECT base64 FROM photos WHERE idea = ?", id)] as { base64: string }[]
    if (!photo) throw new BoardError(404, "not_found", "no picture came with that idea")
    return photo.base64
  }

  /** The same as one that's there: whoever sent it hears everything about that one. */
  join(id: string, round: number, other: string, from: "sent" | "deciding" = "sent"): boolean {
    const row = this.waiting(id, round, from)
    if (!row) return false
    const target = this.rows("id = ?", other)[0]
    if (!target || target.id === id || target.joined_to !== null || target.state === "kept") {
      throw new BoardError(409, "not_there", "the idea it's the same as isn't there any more, so answer this one again")
    }
    this.setFact("answered_at", this.now())
    this.sql.exec("DELETE FROM jobs WHERE idea = ?", id)
    this.sql.exec("UPDATE ideas SET joined_to = ? WHERE joined_to = ?", other, id)
    this.sql.exec("UPDATE ideas SET joined_to = ? WHERE id = ?", other, id)
    // Theirs now follows that one, so a tap of theirs on it would tell them everything twice.
    this.unwant(other, row.person!)
    return true
  }

  /** Puts a yes's drawing up, or with none, stops waiting for one. */
  draw(id: string, round: number, drawing: Drawing | null): boolean {
    const row = this.rows("id = ? AND round = ? AND joined_to IS NULL", id, round)[0]
    if (!row || !["asked", "idea", "building"].includes(row.state)) return false
    this.sql.exec("DELETE FROM drawing WHERE idea = ?", id)
    if (drawing === null) return true
    this.rubOut(row)
    const name = randomUUID()
    for (const which of ["screen", "alone"] as const) this.sql.exec("INSERT INTO pictures (name, which, base64) VALUES (?, ?, ?)", name, which, drawing[which])
    this.sql.exec("UPDATE ideas SET drawing = ?, says = ? WHERE id = ?", name, drawing.says, id)
    return true
  }

  /** Until when each yes that's being drawn waits. */
  private beingDrawn(): Map<string, number> {
    return new Map(([...this.sql.exec("SELECT idea, until FROM drawing WHERE until > ?", this.now())] as { idea: string; until: number }[]).map(({ idea, until }) => [idea, until]))
  }

  building(id: string): boolean {
    if (!this.advance(id, "idea", "building")) return false
    this.setFact("building_at", this.now())
    return true
  }

  // Building. An idea is only ever in one issue, and the issue's key is kept before GitHub is asked for it.

  /** An idea whose sender hasn't said for a day whether that's it goes ahead. */
  goAhead(): void {
    for (const { id } of this.rows("state = 'asked' AND moved_at <= ?", this.now() - DAY_MS)) this.move(id, "idea")
  }

  goAheadAt(): number | null {
    const [{ at }] = [...this.sql.exec("SELECT MIN(moved_at) AS at FROM ideas WHERE state = 'asked'")] as [{ at: number | null }]
    return at === null ? null : at + DAY_MS
  }

  /** What its sender took back and nobody else wants any more. The app's own never had a sender. */
  private left(): Row[] {
    return this.rows("person IS NULL AND state IN ('idea', 'building', 'no') AND id NOT IN (SELECT idea FROM own)").filter(({ id }) => this.people(id) === 0)
  }

  /** Those are deleted, and their issues are closed. */
  letGo(): void {
    for (const row of this.left()) this.remove(row)
  }

  letGoAt(): number | null {
    return this.left().length === 0 ? null : 0
  }

  /** The app this board is, once anything has been asked of it. */
  get app(): string | null {
    return this.fact("app") as string | null
  }

  set app(name: string) {
    if (name !== this.app) this.setFact("app", name)
  }

  /** Yeses with no issue that aren't being drawn, those most people want first, then the oldest. */
  toOpen(): ToBuild[] {
    const drawn = this.beingDrawn()
    return this.unopened().filter(({ id, begun }) => !drawn.has(id) && (begun === null || begun + APPEARS_MS <= this.now()))
      .sort((a, b) => b.people - a.people)
  }

  private unopened(): ToBuild[] {
    return this.rows("state = 'idea' AND joined_to IS NULL AND id IN (SELECT idea FROM jobs) AND id NOT IN (SELECT idea FROM issues WHERE number IS NOT NULL AND idea IS NOT NULL) ORDER BY moved_at, id").map((row) => {
      const [begun] = [...this.sql.exec("SELECT key, begun FROM issues WHERE idea = ?", row.id)] as { key: string; begun: number }[]
      return { id: row.id, job: this.job(row.id)!, drawing: row.drawing, bug: row.bug === 1, people: this.people(row.id), own: this.isOwn(row.id), key: begun?.key ?? null, begun: begun?.begun ?? null }
    })
  }

  /** Says no when the idea was taken back or taken off while others were being opened. */
  opening(id: string, key: string): boolean {
    if (this.rows("id = ? AND state = 'idea' AND joined_to IS NULL", id).length === 0 || (this.people(id) === 0 && !this.isOwn(id))) return false
    this.sql.exec("INSERT INTO issues (key, idea, begun) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET begun = excluded.begun", key, id, this.now())
    return true
  }

  /** `people` is how many the issue says are waiting, or null when that isn't known. */
  opened(key: string, number: number, people: number | null): void {
    this.sql.exec("UPDATE issues SET number = ?, people = ?, counted_at = ? WHERE key = ?", number, people, this.now(), key)
  }

  /** Issues nobody wants any more. */
  unwanted(): { key: string; number: number | null; begun: number }[] {
    return ([...this.sql.exec("SELECT key, number, begun FROM issues WHERE idea IS NULL")] as { key: string; number: number | null; begun: number }[])
      .filter(({ number, begun }) => number !== null || begun + APPEARS_MS <= this.now())
  }

  dropIssue(key: string): void {
    this.sql.exec("DELETE FROM issues WHERE key = ?", key)
    for (const table of ["tries", "back"]) this.sql.exec(`DELETE FROM ${table} WHERE key = ?`, key)
  }

  /** The idea an issue is for, and how many times it had been reopened when that last sent it back. */
  builtIn(number: number): { key: string; id: string; reopened: number } | null {
    const [found] = [...this.sql.exec(
      "SELECT issues.key AS key, idea AS id, COALESCE(reopened, 0) AS reopened FROM issues LEFT JOIN tries ON tries.key = issues.key WHERE number = ? AND idea IS NOT NULL", number,
    )] as { key: string; id: string; reopened: number }[]
    return found ?? null
  }

  /** It didn't work in the app, twice, or won't be built, so it's among the ideas again. Nobody was told it's in. */
  goBack(id: string, key: string, reopened: number): boolean {
    this.sql.exec("INSERT OR REPLACE INTO tries (key, reopened) VALUES (?, ?)", key, reopened)
    this.sql.exec("INSERT OR IGNORE INTO back (key, at) VALUES (?, ?)", key, this.now())
    return this.advance(id, "building", "idea")
  }

  /** Its issue is open again, or was built after all. */
  startAgain(key: string): void {
    if ([...this.sql.exec("DELETE FROM back WHERE key = ? RETURNING key", key)].length > 0) this.setFact("building_at", this.now())
  }

  /** Remembers that something is being built, because a day without that is stuck. */
  noteBuilding(): void {
    if (this.rows("state = 'building'").length > 0) this.setFact("building_at", this.now())
  }

  /** Nobody has it any more, so it's waiting to be built again. */
  putDown(id: string): void {
    this.advance(id, "building", "idea")
  }

  /** Issues nobody has taken whose number of people is out of date. */
  miscounted(): { key: string; number: number; people: number }[] {
    const issues = [...this.sql.exec("SELECT key, number, people, idea FROM issues JOIN ideas ON ideas.id = issues.idea WHERE state = 'idea' AND number IS NOT NULL AND counted_at <= ?", this.now() - RECOUNT_MS)] as { key: string; number: number; people: number | null; idea: string }[]
    return issues.map(({ key, number, people, idea }) => ({ key, number, before: people, people: this.people(idea) })).filter(({ before, people }) => before !== people)
  }

  counted(key: string, people: number | null): void {
    this.sql.exec("UPDATE issues SET people = ?, counted_at = ? WHERE key = ?", people, this.now(), key)
  }

  /** When GitHub was last asked what has become of them. */
  lookedAt(): number {
    return (this.fact("looked_at") as number | null) ?? this.now() - DAY_MS
  }

  looked(at: number): void {
    this.setFact("looked_at", at)
  }

  /** When it's to be asked again. */
  lookAt(): number {
    return this.lookedAt() + LOOK_MS
  }

  holdIssues(until: number): void {
    this.setFact("issues_held", until)
  }

  /** When there's next something to do about issues, or null when there's nothing. */
  issuesAt(): number | null {
    const drawn = this.beingDrawn()
    const due = [
      ...this.unopened().map(({ id, begun }) => Math.max(drawn.get(id) ?? 0, begun === null ? 0 : begun + APPEARS_MS)),
      ...([...this.sql.exec("SELECT number, begun FROM issues WHERE idea IS NULL")] as { number: number | null; begun: number }[]).map(({ number, begun }) => number === null ? begun + APPEARS_MS : 0),
      ...([...this.sql.exec("SELECT 1 FROM issues JOIN ideas ON ideas.id = issues.idea WHERE state IN ('idea', 'building') AND number IS NOT NULL LIMIT 1")].map(() => this.lookAt())),
    ]
    return due.length === 0 ? null : Math.max(Math.min(...due), (this.fact("issues_held") as number | null) ?? 0)
  }

  /** It's in `version` (null when everybody has it at once, such as a website) and somebody has tried it. */
  isIn(id: string, version: string | null, at: { spot: string; name: string } | null): boolean {
    if (!this.advance(id, "building", "in")) return false
    this.sql.exec("UPDATE ideas SET in_version = ?, in_spot = ?, in_name = ? WHERE id = ?", version, at?.spot ?? null, at?.name ?? null, id)
    return true
  }

  // Telling people on their phones

  /** This person wants their news sent to `to`, which their app's server made up. */
  sendNews(person: string, to: string, version: string | null): void {
    // The app was put on again, so whoever this phone was before isn't there to hear.
    this.sql.exec("DELETE FROM news WHERE send_to = ? AND person <> ?", to, person)
    // A new address owes nothing to how the old one went.
    this.sql.exec("DELETE FROM news WHERE person = ? AND send_to <> ?", person, to)
    this.sql.exec("INSERT INTO news (person, send_to, version) VALUES (?, ?, ?) ON CONFLICT (person) DO UPDATE SET version = excluded.version", person, to, version)
  }

  /** They don't want it any more, or `to` leads nowhere now. */
  noNews(person: string, to?: string): void {
    this.sql.exec("DELETE FROM news WHERE person = ? AND send_to = COALESCE(?, send_to)", person, to ?? null)
  }

  /** Remembers which version a phone that's told things has, because something is in only once its version has it. */
  phoneHas(person: string, version: string): void {
    this.sql.exec("UPDATE news SET version = ? WHERE person = ? AND version IS NOT ?", version, person, version)
  }

  /** What people who asked haven't been told or seen, and when there's more: something counts as in for older versions, or has waited long enough for its drawing. */
  news(): { due: News[]; later: number[] } {
    const said = (state: string) => `CASE ${state} WHEN 'in' THEN 'in' WHEN 'no' THEN 'no' WHEN 'kept' THEN 'no' WHEN 'idea' THEN 'yes' WHEN 'building' THEN 'yes' WHEN 'asked' THEN 'yes' END`
    const waiting = [...this.sql.exec(`SELECT own.person AS person, own.idea AS id, own.round AS round, own.mine AS mine, root.id AS root, news.send_to AS send_to, news.version AS version, news.next_at AS next_at
      FROM (SELECT person, id AS idea, round, COALESCE(joined_to, id) AS root, 1 AS mine FROM ideas UNION ALL SELECT wants.person, idea, round, idea, 0 FROM wants JOIN ideas ON ideas.id = idea) AS own
      JOIN news ON news.person = own.person JOIN ideas AS root ON root.id = own.root
      WHERE root.state NOT IN ('sent', 'deciding') AND (own.mine = 1 OR root.state IN ('in', 'no'))
        AND NOT EXISTS (SELECT 1 FROM told WHERE told.idea = own.idea AND told.person = own.person AND said = ${said("root.state")})
        AND NOT EXISTS (SELECT 1 FROM shown WHERE shown.idea = own.idea AND shown.person = own.person AND shown.state <> 'asked' AND ${said("shown.state")} = ${said("root.state")})
      ORDER BY news.next_at, root.moved_at, own.idea`)] as { person: string; id: string; round: number; mine: number; root: string; send_to: string; version: string | null; next_at: number }[]
    const roots = new Map(waiting.map(({ root }) => [root, null as Row | null]))
    for (const id of roots.keys()) roots.set(id, this.rows("id = ?", id)[0]!)
    const drawn = this.beingDrawn()
    const due = new Map<string, News>()
    const later: number[] = []
    for (const { person, id, round, mine, root: rootId, send_to: to, version, next_at: nextAt } of waiting) {
      const root = roots.get(rootId)!
      const viewer = { person, version }
      const state = this.stateFor(id !== rootId, root, viewer)
      if (root.state === "in" && state !== "in") later.push(root.moved_at + DAY_MS)
      // Whoever only wanted it has nothing to hear until it's in. A crowd can be waiting for that, so nothing more is looked up.
      if (state === "sent" || (mine === 0 && (state === "building" || this.ownsInto(id, person) || !this.canSee(root, person)))) continue
      const said: Said = state === "in" ? "in" : state === "no" || state === "kept" ? "no" : "yes"
      if (!this.isNews(id, person, state, mine === 1) || [...this.sql.exec("SELECT 1 FROM told WHERE idea = ? AND person = ? AND said = ?", id, person, said)].length > 0) continue
      const until = said === "yes" ? drawn.get(rootId) : undefined
      if (until !== undefined) {
        later.push(until)
        continue
      }
      const kind = said === "in" ? "in" : "answer"
      const news = due.get(`${kind} ${person}`) ?? { person, to, kind, update: kind === "in", nextAt, ideas: [] }
      news.update &&= !this.has(root, viewer)
      news.ideas.push({ id, round, said })
      due.set(`${kind} ${person}`, news)
    }
    return { due: [...due.values()], later }
  }

  /** It got there. */
  told({ person, ideas }: News): void {
    this.sql.exec("UPDATE news SET next_at = 0, failing_at = NULL WHERE person = ?", person)
    // What changed while it was on its way is news again, and nothing is kept about somebody who took theirs back.
    for (const { id, round, said } of ideas) {
      this.sql.exec(`INSERT OR IGNORE INTO told (idea, person, said) SELECT ideas.id, news.person, ? FROM ideas, news WHERE ideas.id = ? AND round = ? AND news.person = ?
        AND (ideas.person = news.person OR EXISTS (SELECT 1 FROM wants WHERE wants.idea = ideas.id AND wants.person = news.person))`, said, id, round, person)
    }
  }

  /** It didn't. The wait doubles, from a minute to ten. */
  untaken({ person, to }: News): void {
    const now = this.now()
    this.sql.exec("UPDATE news SET failing_at = COALESCE(failing_at, ?), next_at = ? + MIN(MAX(? - COALESCE(failing_at, ?), 60000), 600000) WHERE person = ? AND send_to = ?", now, now, now, now, person, to)
  }

  /** Nothing is failing for anybody but these: what didn't get through may have been looked at in the app since. */
  onlyFailing(people: Set<string>): void {
    const failing = [...this.sql.exec("SELECT person FROM news WHERE failing_at IS NOT NULL")] as { person: string }[]
    for (const { person } of failing) if (!people.has(person)) this.sql.exec("UPDATE news SET next_at = 0, failing_at = NULL WHERE person = ?", person)
  }

  /** When there's next something to tell anybody, or null when there's nothing. */
  newsAt(): number | null {
    const { due, later } = this.news()
    const at = [...due.map(({ nextAt }) => nextAt), ...later]
    return at.length === 0 ? null : at.reduce((first, one) => Math.min(first, one))
  }

  // What has stopped

  /** Yeses whose issue was closed without building them, or that didn't work in the app twice, until it's opened again. */
  cameBack(): (Row & { number: number; back_at: number })[] {
    return [...this.sql.exec(`SELECT ideas.*, issues.number AS number, back.at AS back_at FROM ideas JOIN issues ON issues.idea = ideas.id JOIN back ON back.key = issues.key
      WHERE state = 'idea' ORDER BY back.at, ideas.id`)] as unknown as (Row & { number: number; back_at: number })[]
  }

  /** What's stuck, and what will be if nothing happens. A board that doesn't build has made-up ideas on it, so nobody is asked about those. */
  stuck(builds: boolean): Stuck[] {
    const first = (at: number[], after: number) => at.length === 0 ? [] : [Math.min(...at) + after]
    const all: { kind: Stuck["kind"]; at: number[]; lines?: string[] }[] = [
      { kind: "answers", at: first([...this.unanswered(), ...this.rows(UNSETTLED).map(({ id }) => this.reportedAt(id))], HOUR_MS) },
    ]
    const [{ failing }] = [...this.sql.exec("SELECT MIN(failing_at) AS failing FROM news")] as [{ failing: number | null }]
    if (failing !== null) all.push({ kind: "news", at: [failing + HOUR_MS] })
    if (builds) {
      const back = this.cameBack()
      const yeses = this.rows("state = 'idea' AND joined_to IS NULL").filter(({ id }) => !back.some((one) => one.id === id))
      const building = this.rows("state = 'building' AND joined_to IS NULL").map((row) => row.moved_at)
      const builtLast = (this.fact("building_at") as number | null) ?? 0
      const opening = new Set(this.unopened().map(({ id }) => id))
      const deciding = this.waitingList().filter((one) => one.for === "owner")
      all.push(
        { kind: "builds", at: [
          ...first(yeses.filter(({ id }) => opening.has(id)).map((row) => row.moved_at), HOUR_MS),
          ...(building.length === 0 ? first(yeses.map((row) => Math.max(row.moved_at, builtLast)), DAY_MS) : first(building, WEEK_MS)),
        ] },
        { kind: "back", at: first(back.map((row) => row.back_at), 0), lines: back.map(({ number }) => `#${number}`) },
        { kind: "owner", at: first(deciding.map(({ since }) => since), 0),
          lines: deciding.map(({ job, people, since }) => `"${job!.title}" (${people === 1 ? "1 person wants" : `${people} people want`} it, waiting since ${new Date(since).toISOString().slice(0, 10)})`) },
      )
    }
    return all.flatMap(({ kind, at, lines = [] }) => at.length === 0 ? [] : [{ kind, at: Math.min(...at), lines }])
  }

  private unanswered(): number[] {
    return this.rows("state = 'sent' AND joined_to IS NULL").map((row) => row.sent_at)
  }

  /** Whether Send works. */
  get open(): boolean {
    const answered = (this.fact("answered_at") as number | null) ?? 0
    return !this.unanswered().some((sent) => Math.max(sent, answered) + SHUT_MS <= this.now())
  }

  flag(kind: Stuck["kind"]): Flag | null {
    const [found] = [...this.sql.exec("SELECT key, begun, number, looked_at FROM flags WHERE kind = ?", kind)] as unknown as Flag[]
    return found ?? null
  }

  /** An issue is about to be asked for. */
  flagging(kind: Stuck["kind"], key: string): void {
    this.sql.exec("INSERT OR REPLACE INTO flags (kind, key, begun, looked_at) VALUES (?, ?, ?, 0)", kind, key, this.now())
  }

  flagged(kind: Stuck["kind"], number: number): void {
    this.sql.exec("UPDATE flags SET number = ?, looked_at = ? WHERE kind = ?", number, this.now(), kind)
  }

  unflag(kind: Stuck["kind"]): void {
    this.sql.exec("DELETE FROM flags WHERE kind = ?", kind)
  }

  holdStuck(until: number): void {
    this.setFact("stuck_held", until)
  }

  /** Whether something has been stuck for a while and our agents still couldn't be told. */
  untold(builds: boolean): boolean {
    const late = this.now() - 2 * FLAG_MS
    return this.stuck(builds).some(({ kind, at }) => Math.max(at, this.flag(kind)?.looked_at ?? 0) <= late)
  }

  /** When there's next something to tell our agents, or to stop telling them. Null when there's nothing. */
  stuckAt(builds: boolean): number | null {
    const stuck = this.stuck(builds)
    const flags = [...this.sql.exec("SELECT kind, looked_at FROM flags")] as { kind: Stuck["kind"]; looked_at: number }[]
    const due = [
      ...stuck.map(({ kind, at }) => flags.some((flag) => flag.kind === kind) ? Infinity : at),
      ...flags.map(({ kind, looked_at }) => stuck.some((one) => one.kind === kind && one.at <= this.now()) ? looked_at + FLAG_MS : 0),
    ]
    return due.length === 0 ? null : Math.max(Math.min(...due), (this.fact("stuck_held") as number | null) ?? 0)
  }

  // Inside

  private fact(name: string): unknown {
    return ([...this.sql.exec("SELECT value FROM facts WHERE name = ?", name)] as { value: unknown }[])[0]?.value ?? null
  }

  private setFact(name: string, value: unknown): void {
    this.sql.exec("INSERT OR REPLACE INTO facts (name, value) VALUES (?, ?)", name, value)
  }

  /** Its issue is closed, unless what it asked for is already in. */
  private stopBuilding(row: Row): void {
    if (row.state === "in") this.sql.exec("DELETE FROM issues WHERE idea = ?", row.id)
    else this.sql.exec("UPDATE issues SET idea = NULL WHERE idea = ?", row.id)
  }

  private rows(where: string, ...bindings: unknown[]): Row[] {
    return [...this.sql.exec(`SELECT * FROM ideas WHERE ${where}`, ...bindings)] as unknown as Row[]
  }

  private mine(person: string | null): Row[] {
    return person === null ? [] : this.rows("person = ? ORDER BY sent_at DESC, rowid", person)
  }

  /** A late copy of the Send must not bring it back, even when it went one part at a time. */
  private markGone(id: string): void {
    this.sql.exec("INSERT OR IGNORE INTO gone (id) VALUES (?)", id)
    const [from] = [...this.sql.exec("SELECT whole FROM parts WHERE part = ?", id)] as { whole: string }[]
    if (from && this.partsOf(from.whole).length === 0) this.markGone(from.whole)
  }

  /** What's left of an idea that was split, in the order it was typed. Empty when it wasn't. */
  private partsOf(whole: string): Row[] {
    const parts = [...this.sql.exec("SELECT part FROM parts WHERE whole = ? ORDER BY n", whole)] as { part: string }[]
    return parts.flatMap(({ part }) => [...this.rows("id = ?", part), ...this.partsOf(part)])
  }

  /** An idea whose words are with the model now, unless they've changed or been taken back since. */
  private beingRead(id: string, round: number): Row | undefined {
    return this.rows("id = ? AND round = ? AND id IN (SELECT idea FROM to_read)", id, round)[0]
  }

  private own(id: string, person: string): Row {
    const row = [...this.partsOf(id), ...this.rows("id = ?", id)].find((found) => found.person === person)
    if (!row) throw new BoardError(404, "not_found", "no such idea of yours")
    return row
  }

  /** An idea still to be answered, in the round that was read. */
  private waiting(id: string, round: number, from: "sent" | "deciding"): Row | undefined {
    return this.rows("id = ? AND round = ? AND joined_to IS NULL AND state = ?", id, round, from)[0]
  }

  private asWaiting(row: Row, what: Waiting["for"], since: number): Waiting {
    return {
      id: row.id, round: row.round, for: what, since, people: this.people(row.id),
      photo: [...this.sql.exec("SELECT idea FROM photos WHERE idea = ?", row.id)].length > 0,
      form: this.form(row.id), words: row.board_words, line: row.line, says: row.says, job: this.job(row.id),
    }
  }

  private job(id: string): Job | null {
    const [job] = [...this.sql.exec("SELECT title, body FROM jobs WHERE idea = ?", id)] as unknown as Job[]
    return job ? { title: job.title, body: job.body } : null
  }

  /** The first report nobody has looked at. */
  private reportedAt(id: string): number {
    const [{ at }] = [...this.sql.exec("SELECT MIN(at) AS at FROM reports WHERE idea = ? AND at > COALESCE((SELECT at FROM looked WHERE idea = ?), -1)", id, id)] as [{ at: number }]
    return at
  }

  private maySend(person: string): void {
    if ([...this.sql.exec("SELECT person FROM stopped WHERE person = ?", person)].length > 0) throw new BoardError(403, "stopped", "you can't send ideas here any more")
  }

  private stop(row: Row): void {
    if (row.person !== null) this.sql.exec("INSERT OR IGNORE INTO stopped (person) VALUES (?)", row.person)
  }

  private root(row: Row): Row {
    return row.joined_to === null ? row : this.rows("id = ?", row.joined_to)[0]!
  }

  private wants(id: string, person: string): boolean {
    return [...this.sql.exec("SELECT idea FROM wants WHERE idea = ? AND person = ?", id, person)].length > 0
  }

  private reported(id: string, person: string): boolean {
    return [...this.sql.exec("SELECT idea FROM reports WHERE idea = ? AND person = ?", id, person)].length > 0
  }

  private ownsInto(id: string, person: string | null): boolean {
    return this.rows("person = ? AND (id = ? OR joined_to = ?)", person, id, id).length > 0
  }

  /** On the board for somebody who didn't send it. */
  private visible(row: Row, person: string | null): boolean {
    return ANSWERED.includes(row.state) && row.bug === 0 && row.joined_to === null &&
      (row.board_words !== null || row.line !== null || row.drawing !== null) &&
      (person === null || !this.reported(row.id, person))
  }

  /** Whether it's on the page at all: on the board, or a no to something this phone wanted. */
  private canSee(row: Row, person: string | null): boolean {
    return this.visible(row, person) || (row.state === "no" && person !== null && this.wants(row.id, person))
  }

  private onBoard(id: string, person: string): Row {
    const row = this.rows("id = ?", id)[0]
    if (!row || (row.person !== person && !this.visible(row, person))) throw new BoardError(404, "not_found", "no such idea")
    return row
  }

  /** How many people want it, whoever sent it included. */
  private people(id: string): number {
    return this.count(id, "") ?? 0
  }

  private count(id: string, person: string): number | null {
    const [{ count }] = [...this.sql.exec(
      `SELECT COUNT(DISTINCT person) AS count FROM (
        SELECT person FROM wants WHERE idea = ? UNION SELECT person FROM ideas WHERE (id = ? OR joined_to = ?) AND person IS NOT NULL
      ) WHERE person <> ?`, id, id, id, person,
    )] as [{ count: number }]
    return count === 0 ? null : count
  }

  /** The state this phone is told: in isn't in until its own copy has it, or a day has gone by. */
  private stateFor(joined: boolean, root: Row, viewer: Viewer): State {
    // Somebody else is being asked, or theirs is with the owner: for this phone it still has no answer.
    if (joined && (root.state === "asked" || root.state === "deciding")) return "sent"
    if (root.state !== "in" || this.has(root, viewer) || this.now() - root.moved_at >= DAY_MS) return root.state
    return "building"
  }

  private has(root: Row, viewer: Viewer): boolean {
    return root.in_version === null || (viewer.version !== null && hasVersion(viewer.version, root.in_version))
  }

  private yours(row: Row, viewer: Viewer, address: (picture: string) => string): Yours {
    const root = this.root(row)
    const person = viewer.person!
    const state = this.stateFor(row !== root, root, viewer)
    const said = state === "idea" || state === "building" ? "yes" : state
    return {
      id: row.id,
      words: row !== root || row.board_words === null ? row.words! : row.board_words,
      state: said,
      answer: root.reason ?? (row !== root && said === "yes" ? "This one's already on its way." : null),
      ...this.picturesOf(state === "sent" ? null : root, address),
      spot: state === "in" ? root.in_spot : null,
      unseen: this.isNews(row.id, person, state, true),
      canChange: row !== root || CAN_CHANGE.includes(row.state),
      update: state === "in" && !this.has(root, viewer),
    }
  }

  private other(row: Row, viewer: Viewer, address: (picture: string) => string): Other {
    const { person } = viewer
    const place = this.stateFor(false, row, viewer) as Other["place"]
    const wanted = person !== null && this.wants(row.id, person)
    return {
      id: row.id,
      words: row.board_words,
      place,
      answer: row.reason,
      ...this.picturesOf(row, address),
      wanted,
      count: wanted ? this.count(row.id, person) : null,
      canReport: row.person !== null,
      spot: place === "in" ? row.in_spot : null,
      unseen: wanted && this.isNews(row.id, person, place, false),
      update: place === "in" && !this.has(row, viewer),
    }
  }

  private picturesOf(row: Row | null, address: (picture: string) => string): { line: string | null; drawing: Drawing | null } {
    if (row === null) return { line: null, drawing: null }
    const drawing = row.drawing === null ? null
      : { screen: address(`${row.drawing}/screen`), alone: address(`${row.drawing}/alone`), says: row.says! }
    return { line: row.line, drawing }
  }

  /** Only ever the newest, so it can't turn into one after another. Whoever wanted it hears that way instead. */
  private newest(viewer: Viewer): Page["new"] {
    const { person } = viewer
    if (person === null) return null
    const row = this.rows("state = 'in' AND bug = 0 AND joined_to IS NULL AND in_spot IS NOT NULL ORDER BY moved_at DESC, id")
      .find((found) => this.visible(found, person) && this.has(found, viewer))
    if (!row || this.ownsInto(row.id, person) || this.wants(row.id, person) || this.shown(row.id, person) === "in") return null
    return { id: row.id, spot: row.in_spot!, name: row.in_name! }
  }

  /** Whether this phone's person has yet to look at this state. */
  private isNews(id: string, person: string, state: State, mine: boolean): boolean {
    if (state === "sent") return false
    const shown = this.shown(id, person)
    // "Being built" says nothing a yes hasn't: it's news only to a sender who hasn't had the yes.
    if (state === "building" || state === "idea") return mine && !ANSWERED.includes(shown ?? "sent")
    return shown !== state
  }

  private shown(id: string, person: string): State | null {
    const [row] = [...this.sql.exec("SELECT state FROM shown WHERE idea = ? AND person = ?", id, person)] as { state: State }[]
    return row?.state ?? null
  }

  private markShown(id: string, person: string, state: State): void {
    this.sql.exec("INSERT INTO shown (idea, person, state) VALUES (?, ?, ?) ON CONFLICT (idea, person) DO UPDATE SET state = excluded.state", id, person, state)
  }

  private move(id: string, state: State): void {
    this.sql.exec("UPDATE ideas SET state = ?, moved_at = ? WHERE id = ?", state, this.now(), id)
  }

  private advance(id: string, from: State, to: State): boolean {
    if (this.rows("id = ? AND state = ? AND joined_to IS NULL", id, from).length === 0) return false
    this.move(id, to)
    return true
  }

  private readSoon(id: string): void {
    this.sql.exec("INSERT OR REPLACE INTO to_read (idea, tries, bad, next_at) VALUES (?, 0, 0, ?)", id, this.now())
  }

  private rubOut(row: Row): void {
    if (row.drawing !== null) this.sql.exec("DELETE FROM pictures WHERE name = ?", row.drawing)
  }

  /** Back to the start, to be read again. */
  private restart(id: string, words: string): void {
    this.rubOut(this.rows("id = ?", id)[0]!)
    this.sql.exec(
      `UPDATE ideas SET words = ?, board_words = NULL, line = NULL, drawing = NULL, says = NULL, reason = NULL, joined_to = NULL, bug = 0,
        state = 'sent', round = round + 1, sent_at = ?, moved_at = ? WHERE id = ?`, words, this.now(), this.now(), id,
    )
    for (const table of ["shown", "told", "forms", "jobs", "handed", "called", "drawing"]) this.sql.exec(`DELETE FROM ${table} WHERE idea = ?`, id)
    this.readSoon(id)
  }

  /** What was joined to an idea that isn't what it was goes back to be read by itself. */
  private release(id: string): void {
    for (const row of this.rows("joined_to = ?", id)) this.restart(row.id, row.words!)
  }

  private remove(row: Row): void {
    const { id } = row
    for (const table of ["photos", "to_read", "forms", "handed", "called"]) this.sql.exec(`DELETE FROM ${table} WHERE idea = ?`, id)
    for (const table of ["shown", "told"]) this.sql.exec(`DELETE FROM ${table} WHERE idea = ? AND person = ?`, id, row.person)
    if (row.joined_to === null) {
      // A yes that was turned down stays for those who wanted it, who may not have heard yet.
      const wanted = [...this.sql.exec("SELECT 1 FROM wants WHERE idea = ? LIMIT 1", id)].length > 0
      if ((this.visible(row, null) || (row.state === "no" && wanted)) && (row.line !== null || row.drawing !== null) && this.count(id, row.person!) !== null) {
        this.sql.exec("UPDATE ideas SET person = NULL, words = NULL, board_words = NULL WHERE id = ?", id)
        return
      }
      if (CAN_CHANGE.includes(row.state)) {
        this.release(id)
        this.rubOut(row)
      } else this.handOver(row)
    }
    for (const table of ["wants", "shown", "told", "reports", "looked", "jobs", "drawing"]) this.sql.exec(`DELETE FROM ${table} WHERE idea = ?`, id)
    this.sql.exec("DELETE FROM ideas WHERE id = ?", id)
  }

  /** Whoever else sent the same thing keeps the answer they were given, under their own words. */
  private handOver(row: Row): void {
    const [heir] = this.rows("joined_to = ? ORDER BY sent_at, id", row.id)
    if (!heir) {
      this.stopBuilding(row)
      this.rubOut(row)
      return
    }
    this.sql.exec(
      `UPDATE ideas SET (state, line, drawing, says, reason, bug, moved_at, in_version, in_spot, in_name) =
        (SELECT state, line, drawing, says, reason, bug, moved_at, in_version, in_spot, in_name FROM ideas WHERE id = ?), joined_to = NULL WHERE id = ?`, row.id, heir.id,
    )
    this.sql.exec("UPDATE ideas SET joined_to = ? WHERE joined_to = ?", heir.id, row.id)
    for (const table of ["jobs", "issues", "drawing"]) this.sql.exec(`UPDATE ${table} SET idea = ? WHERE idea = ?`, heir.id, row.id)
  }
}
