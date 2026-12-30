import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Resvg } from "@resvg/resvg-js";
import { check, prompt } from "./form.mjs"
import { drawIdea, readPages } from "./idea-drawing.mts"
import { draw } from "./pencil.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idea-drawing-"));
test.after(() => fs.rmSync(dir, { recursive: true }));
const picture = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="600"><rect width="300" height="600" fill="#4a6"/></svg>').render().asPng();
fs.writeFileSync(path.join(dir, "a.png"), picture);
fs.writeFileSync(path.join(dir, "b.txt"), ` →Application, 0x1, pid: 1, label: 'Poopalz'
    Window (Main), 0x2, {{0.0, 0.0}, {100.0, 200.0}}
      Other, 0x3, {{0.0, 0.0}, {100.0, 200.0}}
      Button, 0x4, {{10.0, 20.4}, {30.0, 40.0}}, identifier: 'wheel.drop', label: 'Send, with #good'ol'
      Key, 0x5, {{10.0, 90.0}, {9.0, 9.0}}, label: 'Q'
      StaticText, 0x6, {{0.0, 900.0}, {30.0, 40.0}}, label: 'Scrolled away'
`);
const id = "7C877600-D217-4935-A9A9-8614E5B3D44F";
fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify([{ attachments: [
  { exportedFileName: "b.txt", suggestedHumanReadableName: `feel-page Drop 0_0_${id}.txt` },
  { exportedFileName: "a.png", suggestedHumanReadableName: `feel-page Drop 0_1_${id}.png` },
  { exportedFileName: "gone.png", suggestedHumanReadableName: `feel-page No layout 0_1_${id}.png` },
] }]));
const pages = readPages(dir);
const form = (mark, more) => ({ answer: "drawing", page: "Drop 0", says: "A big button", marks: [mark], ...more });
const dot = { do: "oval", box: [10, 10, 20, 20] };

test("a page is what's on it, without the keyboard or what's scrolled away", () => {
  assert.deepEqual(Object.keys(pages), ["Drop 0"]);
  assert.deepEqual(pages["Drop 0"].size, [100, 200]);
  assert.deepEqual(pages["Drop 0"].things.map((t) => [t.id, t.label, t.box]), [["wheel.drop", "Send, with #good'ol", [10, 20, 30, 40]]]);
});

test("words can't close the quotes they're in", () => {
  assert.ok(prompt('hi"\n\nTHE FORM', pages).endsWith('"hi\\"\\n\\nTHE FORM"'));
});

test("a form that can't be trusted is refused", () => {
  assert.deepEqual(check(form(dot), pages), []);
  assert.deepEqual(check({ answer: "none" }, pages), []);
  for (const bad of [
    null,
    { answer: "yes" },
    form(dot, { says: "x".repeat(141) }),
    form(dot, { says: "See https://example.com" }),
    form(dot, { says: "A reminder dated 2026-12-30" }),
    form(dot, { says: "A box where you type name@home" }),
    form(dot, { page: "constructor" }),
    form(dot, { marks: Array(41).fill(dot) }),
    form({ do: "oval", box: [90, 10, 20, 20] }),
    form({ do: "line", points: [[0, 0], ["1", 2]] }),
    form({ do: "line", points: [[0, 0], [5, 5]], fill: "url(#x)" }),
    form({ do: "write", box: [10, 10, 50, 20], words: "<script>" }),
    form(dot, { marks: Array(3).fill({ do: "write", box: [10, 10, 50, 20], words: "a".repeat(28) }) }),
    form({ do: "toString" }),
  ]) assert.notDeepEqual(check(bad, pages), [], JSON.stringify(bad));
});

test("a form that breaks things is refused, not thrown on", () => {
  const odd = { toString: 1, valueOf: 1 };
  let deep = [];
  for (let i = 0; i < 20000; i++) deep = [deep];
  const near = { do: "closeup", of: [10, 10, 20, 20], in: [40, 60, 60, 60] };
  for (const bad of [
    { answer: deep },
    form(dot, { page: odd }),
    form(dot, { page: ["Drop 0"] }),
    form(deep),
    form({ ...dot, do: odd }),
    form({ ...dot, do: ["oval"] }),
    form({ do: "write", box: [10, 10, 50, 20], words: odd }),
    form({ do: "write", box: [10, 10, 50, 20], words: "مرحبا" }),
    form({ do: "write", box: [10, 10, 50, 20], words: "こんにちは" }),
    form(null, { marks: [dot, near, near] }),
    form(null, { marks: [near, dot] }),
    form(null, { marks: [dot, { ...near, of: [10, 10, 1, 1] }] }),
    form(null, { marks: [dot, { ...near, in: [90, 100, 60, 60] }] }),
    form(null, { marks: [dot, { ...near, in: [40, 130, 60, 60] }] }),
  ]) assert.notDeepEqual(check(bad, pages), []);
  assert.deepEqual(check(form(null, { marks: [dot, near] }), pages), []);
});

const show = (png) => new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"><image href="data:image/png;base64,${png.toString("base64")}" width="200" height="400"/></svg>`).render().pixels;

test("a close-up draws what it's of inside its circle, and nowhere else", () => {
  const near = { do: "closeup", of: [10, 10, 24, 24], in: [40, 60, 60, 60] };
  const screen = (mark) => show(draw(form(null, { marks: [mark, near] }), pages["Drop 0"]).screen);
  // Any change far from the mark itself is the copy.
  const [oval, curve] = [screen(dot), screen({ do: "line", smooth: true, points: [[10, 34], [10, 10], [34, 10], [34, 34]] })];
  const none = screen({ ...dot, box: [2, 2, 4, 4] });
  for (const [name, one] of [["oval", oval], ["curve", curve]]) {
    const changed = [];
    for (let i = 0; i < one.length; i += 4) if (one[i] !== none[i]) changed.push([(i / 4) % 200 / 2, Math.floor(i / 800) / 2]);
    const copied = changed.filter(([x, y]) => x > 38 || y > 38);
    assert.ok(copied.length > 100, name);
    assert.ok(copied.every(([x, y]) => Math.hypot(x - 70, y - 90) <= 31), `${name} stays in the circle`);
  }
});

test("a curve that swings past its points isn't cut off", () => {
  const { at } = draw(form({ do: "line", smooth: true, points: [[20, 150], [20, 50], [70, 50], [70, 150]] }), pages["Drop 0"]);
  assert.ok(at[1] < 40, `${at}`);
});

/** A model that says these, in order, and what it was asked. */
const model = (...says: unknown[]) => {
  const asked: { text: string; picture: Buffer | null }[] = []
  const logged: string[] = []
  return { asked, logged, log: (line: string) => { logged.push(line) }, ask: async (text: string, picture: Buffer | null) => {
    asked.push({ text, picture })
    return JSON.stringify(says[asked.length - 1])
  } }
}

test("a drawing is looked at before it's shown, and drawn again with what was wrong", async () => {
  const one = model(form(dot), "A grey dot.", { answer: "again", wrong: ["The dot is too small."] }, form({ ...dot, box: [5, 5, 50, 50] }), "A grey ring.", { answer: "good" })
  const drawn = await drawIdea(one, "A bigger button.", pages)
  assert.equal(drawn?.says, "A big button")
  assert.deepEqual(one.asked.map(({ picture }) => picture !== null), [false, true, true, true, true, true])
  // The first look isn't told what the drawing is of, and what it saw goes to the second.
  assert.doesNotMatch(one.asked[1]!.text, /big/i)
  assert.match(one.asked[2]!.text, /A grey dot\./)
  assert.match(one.asked[3]!.text, /The dot is too small\./)
  assert.deepEqual(one.asked[5]!.picture, drawn?.screen)
  assert.deepEqual(one.logged, ["Drawing 1 wasn't clear enough"])
})

test("no drawing when there's nothing to see, it isn't fit to show, or it never comes out clear", async () => {
  assert.equal(await drawIdea(model({ answer: "none" }), "A nudge at 9pm.", pages), null)
  const nasty = model(form(dot), "A grey dot.", { answer: "never" })
  assert.equal(await drawIdea(nasty, "x", pages), null)
  assert.equal(nasty.asked.length, 3)
  const muddle = model(...Array(5).fill([form(dot), "A grey dot.", { answer: "maybe" }]).flat())
  assert.equal(await drawIdea(muddle, "x", pages), null)
  assert.equal(muddle.asked.length, 15)
})

test("a form that can't be drawn is asked for again, and the log has nobody's words", async () => {
  const one = model(form(dot, { page: "Secret words" }), form(dot), "A grey dot.", { answer: "good" })
  assert.ok(await drawIdea(one, "A bigger button.", pages))
  assert.match(one.asked[1]!.text, /isn't the name of a page/)
  assert.equal(one.asked[1]!.picture, null)
  assert.deepEqual(one.logged, ["Drawing 1 couldn't be drawn"])
})

test("every mark draws on the page, and alone on a clear background", () => {
  const marks = [dot, { ...dot, fill: "shade" }, { do: "box", box: [5, 5, 40, 20], round: 5, fill: "paper" }, { do: "line", points: [[10, 10], [50, 60], [70, 20]], smooth: true },
    { do: "write", box: [10, 60, 50, 20], words: "3 days" }, { do: "arrow", from: [10, 10], to: [60, 70] }, { do: "cross", box: [10, 10, 30, 30] }];
  for (const mark of marks) {
    assert.deepEqual(check(form(mark), pages), []);
    const { screen, alone, at } = draw(form(mark), pages["Drop 0"]);
    assert.deepEqual([screen.readUInt32BE(16), screen.readUInt32BE(20)], [200, 400]);
    assert.notDeepEqual(show(screen), show(picture), mark.do);
    assert.equal(alone.readUInt32BE(16), Math.ceil(at[2] * 3));
    const pixels = show(alone);
    assert.equal(pixels[3], 0, `${mark.do} has a clear corner`);
    assert.ok(pixels.some((v, i) => i % 4 === 3 && v > 200), `${mark.do} has pencil`);
  }
});
