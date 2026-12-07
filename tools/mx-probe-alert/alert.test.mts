import assert from "node:assert/strict"
import { test } from "node:test"
import { blockerText, decide, DEDUPE_KEY } from "./alert.mts"

const failed = { conclusion: "failure", createdAt: "2026-12-07T03:05:09Z", url: "https://example.test/runs/1" }
const passed = { conclusion: "success", createdAt: "2026-12-07T04:47:49Z", url: "https://example.test/runs/2" }

test("reports the first failure of a streak, once", () => {
  const first = decide(failed, { reportedRunUrl: null })
  assert.deepEqual(first, { action: "report", state: { reportedRunUrl: failed.url } })
  const later = decide({ ...failed, url: "https://example.test/runs/3" }, first.state)
  assert.equal(later.action, "none")
})

test("a pass after a report clears it; a pass with nothing reported stays quiet", () => {
  assert.deepEqual(decide(passed, { reportedRunUrl: failed.url }), { action: "clear", state: { reportedRunUrl: null } })
  assert.equal(decide(passed, { reportedRunUrl: null }).action, "none")
})

test("no finished run changes nothing", () => {
  assert.deepEqual(decide(undefined, { reportedRunUrl: failed.url }), { action: "none", state: { reportedRunUrl: failed.url } })
})

test("the blocker says how urgent it is, carries the dedupe key and names the first check", () => {
  const text = blockerText(failed)
  assert.match(text, /^Urgency: now/)
  assert.ok(text.includes(DEDUPE_KEY) && text.includes(failed.url) && text.includes("Email Routing"))
})
