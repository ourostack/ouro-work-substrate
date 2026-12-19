import assert from "node:assert/strict"
import { test } from "node:test"
import { CHECKS, alertMessage, decide } from "./alert.mts"

const failed = { ok: false, detail: "run 1 failed" }
const passed = { ok: true, detail: "run 2 passed" }

test("reports the first failure of a streak, once", () => {
  const first = decide(failed, null)
  assert.deepEqual(first, { action: "report", reported: failed.detail })
  assert.equal(decide({ ok: false, detail: "run 3 failed" }, first.reported).action, "none")
})

test("a pass after a report clears it; a pass with nothing reported stays quiet", () => {
  assert.deepEqual(decide(passed, failed.detail), { action: "clear", reported: null })
  assert.equal(decide(passed, null).action, "none")
})

test("no result changes nothing", () => {
  assert.deepEqual(decide(undefined, failed.detail), { action: "none", reported: failed.detail })
})

test("each alert starts with Blocked:, says how urgent it is, carries its dedupe key, the ask and the first check", () => {
  const firstCheck: Record<string, string> = { "mx1-probe-failing": "Email Routing", "vault-down": "colima list", "vault-backup-stale": "bot.ouro.vault-backup" }
  assert.deepEqual(CHECKS.map((c) => c.key).sort(), Object.keys(firstCheck).sort())
  for (const check of CHECKS) {
    const text = alertMessage(check, "the detail")
    assert.match(text, /^Blocked: the detail/)
    assert.ok(text.includes(`\nUrgency: ${check.key === "vault-backup-stale" ? "today" : "now"}. dedupe key: ${check.key}.`), check.key)
    assert.ok(text.includes("\nAsk: ") && text.includes(firstCheck[check.key]) && text.includes("once per failing streak"), check.key)
  }
})
