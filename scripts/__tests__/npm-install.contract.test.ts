import * as fs from "node:fs"
import * as path from "node:path"
import { describe, expect, it } from "vitest"

// CI installs only what package-lock.json pins, and only from registry.npmjs.org. A Docker build's `npm install` timing
// out against the registry failed CI (#613). npm 12 refuses tarballs from any other host (`EALLOWREMOTE`), which failed
// every push to main after #648 locked six packages from a private mirror.

const registry = "https://registry.npmjs.org/"
const npmInstall = /\bnpm\s+(install|i|add)\b/
// The directories .gitignore lists, plus .git.
const skippedDirectories = new Set([".git", ".wrangler", "coverage", "dist", "node_modules", "target", "tmp"])

function findFiles(directory: string, matches: (name: string) => boolean): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) return skippedDirectories.has(entry.name) ? [] : findFiles(entryPath, matches)
    return matches(entry.name) ? [path.relative(process.cwd(), entryPath)] : []
  })
}

describe("npm installs in CI", () => {
  it("use npm ci, never npm install, in workflows and Dockerfiles", () => {
    const files = [
      ...findFiles(".github/workflows", (name) => /\.ya?ml$/.test(name)),
      ...findFiles(".", (name) => /^Dockerfile(\..+)?$|\.Dockerfile$/.test(name)),
    ]
    const npmInstalls = files.flatMap((file) =>
      fs
        .readFileSync(file, "utf-8")
        .split("\n")
        .flatMap((line, index) => (npmInstall.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : [])),
    )
    expect(npmInstalls).toEqual([])
  })

  it("fetch every locked package from registry.npmjs.org", () => {
    const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf-8")) as {
      packages: Record<string, { resolved?: string; link?: boolean }>
    }
    const offRegistry = Object.entries(lock.packages)
      .filter(([, entry]) => entry.resolved !== undefined && !entry.link && !entry.resolved.startsWith(registry))
      .map(([key, entry]) => `${key}: ${entry.resolved}`)
    expect(offRegistry).toEqual([])
  })
})
