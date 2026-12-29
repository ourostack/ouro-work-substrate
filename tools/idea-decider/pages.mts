// An app's own pages, to draw ideas on: the pictures its pages.yml workflow last took on main. They're public, like its code.
import { execFile } from "node:child_process"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { readPages } from "../idea-drawing/idea-drawing.mts"

/** Null when the app doesn't save its pages, so its ideas get words alone. */
export async function pagesOf(repo: string, to: string, token: string, fetcher: typeof fetch = fetch): Promise<Record<string, any> | null> {
  const get = async (path: string) => {
    const response = await fetcher(`https://api.github.com/repos/${repo}/actions/${path}`, { headers: { authorization: `Bearer ${token}`, "user-agent": "ouro-idea-board" }, signal: AbortSignal.timeout(2 * 60 * 1000) })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`GitHub answered ${response.status} when asked for an app's pages`)
    return response
  }
  const runs = await get("workflows/pages.yml/runs?branch=main&status=success&per_page=5")
  if (runs === null) return null
  // A run can pass without taking any pictures.
  for (const { id } of ((await runs.json()) as { workflow_runs: { id: number }[] }).workflow_runs) {
    const { artifacts } = await (await get(`runs/${id}/artifacts?per_page=100`))!.json() as { artifacts: { id: number; name: string; expired: boolean }[] }
    const saved = artifacts.find(({ name, expired }) => name.startsWith("feel-pages-") && !expired)
    if (!saved) continue
    const zip = await get(`artifacts/${saved.id}/zip`)
    if (zip === null) continue
    await rm(to, { recursive: true, force: true })
    await mkdir(to, { recursive: true })
    await writeFile(join(to, "pages.zip"), Buffer.from(await zip.arrayBuffer()))
    await promisify(execFile)("unzip", ["-q", join(to, "pages.zip"), "-d", to])
    const pages = readPages(to)
    return Object.keys(pages).length > 0 ? pages : null
  }
  return null
}
