import fs from "node:fs";
import { createRequire } from "node:module";
import { Resvg } from "@resvg/resvg-js";
import opentype from "opentype.js";

const require = createRequire(import.meta.url);
const file = fs.readFileSync(require.resolve("@fontsource/patrick-hand/files/patrick-hand-latin-400-normal.woff"));
const hand = opentype.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength));

export const canWrite = (words) => [...words].every((letter) => hand.charToGlyphIndex(letter) > 0);

const graphite = "#37322e";
const paper = "#fffaf0";

// Gives the same wobble for the same form, so drawing it twice gives the same picture.
function wobble(seed) {
  let n = seed + 1;
  return (most) => {
    n = (n * 16807) % 2147483647;
    return (n / 2147483647 - 0.5) * 2 * most;
  };
}

const f = (n) => Math.round(n * 100) / 100;

const bends = (points, { smooth }) => smooth && points.length > 2;

function curves(points, closed) {
  const at = (i) => closed ? points[(i + points.length) % points.length] : points[Math.max(0, Math.min(points.length - 1, i))];
  return Array.from({ length: points.length - (closed ? 0 : 1) }, (_, i) => {
    const [a, b, c, e] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    return [b, [b[0] + (c[0] - a[0]) / 6, b[1] + (c[1] - a[1]) / 6], [c[0] - (e[0] - b[0]) / 6, c[1] - (e[1] - b[1]) / 6], c];
  });
}

function trace(points, { smooth, closed }) {
  if (!bends(points, { smooth })) return `M${points.map((p) => p.map(f).join(" ")).join("L")}${closed ? "Z" : ""}`;
  return `M${points[0].map(f).join(" ")}${curves(points, closed).map(([, ...rest]) => `C${rest.flat().map(f).join(" ")}`).join("")}${closed ? "Z" : ""}`;
}

function oval([x, y, w, h]) {
  return Array.from({ length: 16 }, (_, i) => {
    const turn = (i / 16) * Math.PI * 2;
    return [x + w / 2 + (Math.cos(turn) * w) / 2, y + h / 2 + (Math.sin(turn) * h) / 2];
  });
}

function rounded([x, y, w, h], round = 0) {
  const r = Math.min(round, w / 2, h / 2);
  if (r < 1) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  const corner = (cx, cy, from) => [0, 1, 2, 3, 4].map((i) => {
    const turn = from + (i / 4) * (Math.PI / 2);
    return [cx + Math.cos(turn) * r, cy + Math.sin(turn) * r];
  });
  return [
    ...corner(x + w - r, y + r, -Math.PI / 2),
    ...corner(x + w - r, y + h - r, 0),
    ...corner(x + r, y + h - r, Math.PI / 2),
    ...corner(x + r, y + r, Math.PI),
  ];
}

// A curve swings wider than the points it goes through, so it's measured along its way.
function edges(points, how = {}) {
  if (bends(points, how)) {
    points = curves(points, how.closed).flatMap((curve) => Array.from({ length: 17 }, (_, i) => {
      const [t, u] = [i / 16, 1 - i / 16];
      return [0, 1].map((n) => u ** 3 * curve[0][n] + 3 * u * u * t * curve[1][n] + 3 * u * t * t * curve[2][n] + t ** 3 * curve[3][n]);
    }));
  }
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const around = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

function drawMark(mark, i) {
  const by = wobble(i * 7919 + 13);
  const shaky = (points, most) => points.map(([x, y]) => [x + by(most), y + by(most)]);
  const stroke = (points, how = {}) => {
    const once = trace(shaky(points, 0.5), how);
    const again = trace(shaky(points, 0.9), how);
    return `<path d="${once}" fill="none" stroke="${paper}" stroke-opacity=".8" stroke-width="5.5"/>`
      + `<path d="${once}" fill="none" stroke="${graphite}" stroke-width="2.3"/>`
      + `<path d="${again}" fill="none" stroke="${graphite}" stroke-opacity=".45" stroke-width="1.3"/>`;
  };
  const shape = (points, how) => {
    const inside = trace(points, { ...how, closed: true });
    let under = "";
    if (mark.fill && mark.fill !== "none") under = `<path d="${inside}" fill="${paper}"/>`;
    if (mark.fill === "shade") {
      const [left, top, right, bottom] = edges(points, { ...how, closed: true });
      const tall = bottom - top;
      let lines = "";
      for (let x = left - tall; x < right; x += 6) lines += `M${f(x + by(1))} ${f(bottom)}L${f(x + tall + by(1))} ${f(top)}`;
      under += `<clipPath id="m${i}"><path d="${inside}"/></clipPath><g clip-path="url(#m${i})"><path d="${inside}" fill="${graphite}" fill-opacity=".28"/><path d="${lines}" stroke="${graphite}" stroke-opacity=".6" stroke-width="1.8" fill="none"/></g>`;
    }
    return { svg: under + stroke(points, how), edges: edges(points, how), given: edges(points) };
  };

  if (mark.do === "line") {
    const closed = mark.closed || (mark.fill && mark.fill !== "none");
    return shape(mark.points, { smooth: mark.smooth, closed });
  }
  if (mark.do === "oval") return shape(oval(mark.box), { smooth: true, closed: true });
  if (mark.do === "box") return shape(rounded(mark.box, mark.round), { closed: true });
  if (mark.do === "arrow") {
    const [[x, y], [X, Y]] = [mark.from, mark.to];
    const long = Math.hypot(X - x, Y - y);
    const middle = [(x + X) / 2 - (Y - y) * 0.12, (y + Y) / 2 + (X - x) * 0.12];
    const turn = Math.atan2(Y - middle[1], X - middle[0]);
    const head = Math.min(14, long / 2);
    const barb = (a) => [X - Math.cos(turn + a) * head, Y - Math.sin(turn + a) * head];
    return { svg: stroke([[x, y], middle, [X, Y]], { smooth: true }) + stroke([barb(0.5), [X, Y], barb(-0.5)]), edges: around(edges([[x, y], middle, [X, Y]], { smooth: true }), edges([barb(0.5), barb(-0.5)])) };
  }
  if (mark.do === "cross") {
    const [x, y, w, h] = mark.box;
    return { svg: stroke([[x, y], [x + w, y + h]]) + stroke([[x + w, y], [x, y + h]]), edges: [x, y, x + w, y + h] };
  }
  const [x, y, w, h] = mark.box;
  const one = hand.getPath(mark.words, 0, 0, 100).getBoundingBox();
  const size = 100 * Math.min(w / (one.x2 - one.x1), h / (one.y2 - one.y1));
  const scale = size / 100;
  const left = x + (w - (one.x2 - one.x1) * scale) / 2 - one.x1 * scale;
  const base = y + (h - (one.y2 - one.y1) * scale) / 2 - one.y1 * scale;
  const d = hand.getPath(mark.words, left, base, size).toPathData(2);
  return { svg: `<path d="${d}" fill="${graphite}" stroke="${paper}" stroke-opacity=".8" stroke-width="4" paint-order="stroke"/><path d="${d}" fill="${graphite}"/>`, edges: [x, y, x + w, y + h] };
}

function closeup({ of, in: [x, y, w, h] }, i, marks) {
  // "of" is fitted to the points in the form, and a curve swings a little wider.
  const inside = marks.filter(({ edges, given: [left, top, right, bottom] = edges }) => left >= of[0] - 2 && top >= of[1] - 2 && right <= of[0] + of[2] + 2 && bottom <= of[1] + of[3] + 2);
  const across = Math.min(w, h);
  const [X, Y] = [x + w / 2, y + h / 2];
  const [fromX, fromY] = [of[0] + of[2] / 2, of[1] + of[3] / 2];
  const zoom = (across * 0.92) / Math.hypot(of[2], of[3]);
  const long = Math.hypot(X - fromX, Y - fromY);
  const toward = (far) => [X + ((fromX - X) / long) * far, Y + ((fromY - Y) / long) * far];
  const near = across / 2;
  const far = long - Math.max(of[2], of[3]) / 2;
  const join = far > near ? drawMark({ do: "line", points: [toward(near), toward(far)] }, i).svg : "";
  const circle = drawMark({ do: "oval", box: [X - near, Y - near, across, across], fill: "paper" }, i);
  // The marks are copied from what's drawn, so ids inside them are given their own names.
  const copy = inside.map((m) => m.svg).join("").replace(/(id="|url\(#)m/g, "$1c");
  return { svg: `${join}${circle.svg}<clipPath id="lens"><circle cx="${f(X)}" cy="${f(Y)}" r="${f(near)}"/></clipPath><g clip-path="url(#lens)"><g transform="translate(${f(X)} ${f(Y)}) scale(${f(zoom)}) translate(${f(-fromX)} ${f(-fromY)})">${copy}</g></g>`, edges: around(circle.edges, [of[0], of[1], of[0] + of[2], of[1] + of[3]]) };
}

export function draw(form, page) {
  const [width, height] = page.size;
  const marks = [];
  for (const [i, mark] of form.marks.entries()) marks.push(mark.do === "closeup" ? closeup(mark, i, marks) : drawMark(mark, i));
  const pencil = `<g stroke-linecap="round" stroke-linejoin="round">${marks.map((m) => m.svg).join("")}</g>`;
  const picture = fs.readFileSync(page.picture).toString("base64");
  const png = (box, inside, zoom) => new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.join(" ")}" width="${box[2]}" height="${box[3]}">${inside}</svg>`,
    { fitTo: { mode: "zoom", value: zoom }, font: { loadSystemFonts: false } },
  ).render().asPng();

  const room = 6;
  const left = Math.max(0, Math.min(...marks.map((m) => m.edges[0])) - room);
  const top = Math.max(0, Math.min(...marks.map((m) => m.edges[1])) - room);
  const right = Math.min(width, Math.max(...marks.map((m) => m.edges[2])) + room);
  const bottom = Math.min(height, Math.max(...marks.map((m) => m.edges[3])) + room);
  const at = [left, top, right - left, bottom - top].map(f);
  return {
    screen: png([0, 0, width, height], `<image href="data:image/png;base64,${picture}" width="${width}" height="${height}"/>${pencil}`, 2),
    alone: png(at, pencil, 3),
    at,
  };
}
