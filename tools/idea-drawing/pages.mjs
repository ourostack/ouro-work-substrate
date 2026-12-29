import fs from "node:fs";
import path from "node:path";

// The pages come from .github/workflows/pages.yml: a manifest, a picture of each page, and what's on it as text.
export function readPages(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const pages = {};
  for (const { exportedFileName, suggestedHumanReadableName } of manifest.flatMap((test) => test.attachments)) {
    const [, name, kind] = suggestedHumanReadableName.match(/^(?:feel-page )?(.*?)_\d+_[0-9A-F-]+\.(png|txt)$/i) ?? [];
    if (!name) continue;
    pages[name] ??= { name };
    pages[name][kind === "png" ? "picture" : "layout"] = path.join(dir, exportedFileName);
  }
  for (const page of Object.values(pages)) {
    if (!page.picture || !page.layout) delete pages[page.name];
    else Object.assign(page, readLayout(fs.readFileSync(page.layout, "utf8")));
  }
  return pages;
}

export function readLayout(text) {
  const things = [];
  const seen = new Set();
  let size;
  for (const line of text.split("\n")) {
    const found = line.match(/^[\s→]*(\w+)(?: \(\w+\))?, 0x[0-9a-f]+, .*?\{\{(-?[\d.]+), (-?[\d.]+)\}, \{([\d.]+), ([\d.]+)\}\}(.*)$/);
    if (!found) continue;
    const [, kind, ...rest] = found;
    const [x, y, w, h] = rest.slice(0, 4).map((n) => Math.round(Number(n)));
    if (kind === "Window") size ??= [w, h];
    const id = rest[4].match(/identifier: '(.*?)'(?:, |$)/)?.[1];
    const label = rest[4].match(/label: '(.*?)'(?:, \w+: |$)/)?.[1];
    if (kind === "Key" || w === 0 || h === 0 || /scroll bar/.test(label)) continue;
    const key = `${label ?? id} ${x} ${y} ${w} ${h}`;
    if ((!id && !label) || seen.has(key) || !size || y >= size[1] || y + h <= 0) continue;
    seen.add(key);
    things.push({ kind, id, label, box: [x, y, w, h] });
  }
  return { size, things };
}

export function describe(pages) {
  return Object.values(pages).map(({ name, size, things }) => [
    `PAGE ${JSON.stringify(name)}, ${size[0]} wide and ${size[1]} tall`,
    ...things.map(({ kind, id, label, box }) => `  [${box.join(",")}] ${kind} ${[id, label && JSON.stringify(label)].filter(Boolean).join(" ")}`),
  ].join("\n")).join("\n\n");
}
