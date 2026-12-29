// What our agents may ask a board and tell it. The Worker has already checked their token. Contract: docs/idea-board.md.
import { BoardError, squash, type Answer, type Board, type Job, type ReportAnswer } from "./board"

export const MAX_LINE = 160
export const MAX_REASON = 300
const MAX_TITLE = 120
const MAX_JOB = 4000
/** This many of somebody's words in a row, in a job anybody can read, is quoting them. So is the whole of a shorter idea, down to four words. */
const QUOTE = 6
const SHORT_QUOTE = 4
export const CONTACT = /https?:|www\.|@|\d[\d\s().-]{5,}\d/iu

function refuse(code: string, error: string): never {
  throw new BoardError(400, code, error)
}

/** Text an agent wrote. */
function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) refuse(`bad_${name}`, `${name} must be 1 to ${max} characters`)
  return value.trim()
}

/** Text strangers will read, so nothing in it can send them anywhere. */
export function shown(value: unknown, name: string, max: number): string {
  const said = squash(text(value, name, max))
  if (CONTACT.test(said)) refuse(`bad_${name}`, `${name} can't hold a link, an address or a phone number`)
  return said
}

function flag(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") refuse(`bad_${name}`, `${name} must be true or false`)
  return value
}

/** The scripts written without spaces between words, where each character counts as one. */
const UNSPACED = String.raw`[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]`
const LETTER = String.raw`[\p{L}\p{N}\p{M}]`
const WORDS = new RegExp(`(?=${LETTER})${UNSPACED}|(?:(?!${UNSPACED})${LETTER})+`, "gu")
const wordsOf = (said: string) => said.toLowerCase().match(WORDS) ?? []

function quotes(text: string, theirs: string): boolean {
  const said = ` ${wordsOf(text).join(" ")} `
  const typed = wordsOf(theirs)
  const run = Math.min(QUOTE, Math.max(SHORT_QUOTE, typed.length))
  return typed.some((_, i) => i + run <= typed.length && said.includes(` ${typed.slice(i, i + run).join(" ")} `))
}

/** Somebody's words may ask for what others sent, so nothing the board doesn't show may come back in an answer. */
function checkUnshown(board: Board, id: string, given: Answer): void {
  const written = "job" in given ? `${given.job.title} ${given.job.body}` : ""
  const text = `${"reason" in given ? given.reason : ""} ${"line" in given ? given.line ?? "" : ""} ${written}`
  if (board.unshown(id).some((theirs) => quotes(text, theirs))) refuse("quotes_another", "that repeats an idea the board doesn't show, so say it in your own words")
}

function parseJob(value: unknown, theirs: string): Job {
  const { title, body } = Object(value) as Record<string, unknown>
  const job = { title: squash(text(title, "title", MAX_TITLE)), body: text(body, "body", MAX_JOB) }
  if (CONTACT.test(`${job.title} ${job.body}`)) refuse("bad_job", "the job is public, so it can't hold a link, an address or a phone number")
  if (quotes(`${job.title} ${job.body}`, theirs)) refuse("quotes_them", "the job is public, so say it in your own words and not theirs")
  return job
}

function parseAnswer(body: Record<string, unknown>, theirs: string): Answer {
  switch (body.say) {
    case "yes":
      return {
        say: "yes", words: body.words === null ? null : text(body.words, "words", 2000), line: body.line === null ? null : shown(body.line, "line", MAX_LINE),
        ask: flag(body.ask, "ask"), bug: flag(body.bug, "bug"), job: parseJob(body.job, theirs), drawing: flag(body.drawing ?? false, "drawing"),
      }
    case "no":
      return { say: "no", reason: shown(body.reason, "reason", MAX_REASON) }
    case "kept":
      return { say: "kept", reason: shown(body.reason, "reason", MAX_REASON), stop: flag(body.stop ?? false, "stop") }
    case "deciding":
      return { say: "deciding", job: parseJob(body.job, theirs) }
    default:
      return refuse("bad_say", "say must be yes, no, kept, deciding or same, and for a report stays or kept")
  }
}

export function answer(board: Board, id: string, body: Record<string, unknown>): boolean {
  const { round, say } = body
  if (typeof round !== "number") refuse("bad_round", "round must be the one you were given")
  if (body.for === "report") {
    const given: ReportAnswer = say === "stays" ? { say } : say === "kept" ? { say, reason: shown(body.reason, "reason", MAX_REASON), stop: flag(body.stop ?? false, "stop") }
      : refuse("bad_say", "a report is answered with stays or kept")
    return board.settle(id, round, given)
  }
  if (body.for === "back") {
    if (say !== "no") refuse("bad_say", "one that came back is answered with no; to try it again, reopen its issue")
    const reason = shown(body.reason, "reason", MAX_REASON)
    checkUnshown(board, id, { say, reason })
    return board.turnDown(id, round, reason)
  }
  if (body.for !== undefined && body.for !== "answer" && body.for !== "owner") refuse("bad_for", "for must be answer, owner, report or back")
  const from = body.for === "owner" ? "deciding" : "sent"
  if (say === "deciding" && from === "deciding") refuse("bad_say", "it's already with the owner")
  if (say === "same") return typeof body.as === "string" ? board.join(id, round, body.as, from) : refuse("bad_as", "as must be the id of the idea it's the same as")
  const given = parseAnswer(body, board.typed(id))
  checkUnshown(board, id, given)
  return board.answer(id, round, given, from)
}
