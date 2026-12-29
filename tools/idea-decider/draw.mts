// Asks the model that draws. It gets our agent's own words about an idea, never the person's or their photo, and it has no tools.
import type { Drawer } from "../idea-drawing/idea-drawing.mts"

export interface ModelDeps {
  url: string
  token(): Promise<string>
  /** Ends it. */
  signal: AbortSignal
  fetcher?: typeof fetch
}

/** It fills in the form right the first time, in under a minute. Others we tried took three. */
const MODEL = "@cf/thinkingmachines/inkling-2-small"
/** A dropped connection is asked again. */
const TRIES = 3

export function drawingModel({ url, token, signal, fetcher = fetch }: ModelDeps): Drawer["ask"] {
  return async (text, picture) => {
    const content = picture === null ? text : [{ type: "text", text }, { type: "image_url", image_url: { url: `data:image/png;base64,${picture.toString("base64")}` } }]
    for (let tried = 1; ; tried++) {
      try {
        const response = await fetcher(url, {
          // Streamed, or a long answer is cut off before it starts.
          method: "POST", signal, headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" }, body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: "user", content }] }),
        })
        if (!response.ok) throw new Error(`the drawing model answered ${response.status}`)
        return said(await response.text())
      } catch (error) {
        if (tried === TRIES || signal.aborted) throw error
      }
    }
  }
}

function said(stream: string): string {
  return stream.split("\n").filter((line) => line.startsWith("data: {")).map((line) => {
    try {
      return JSON.parse(line.slice(6)).choices?.[0]?.delta?.content ?? ""
    } catch {
      // The parser's own error quotes what it couldn't read.
      throw new Error("the drawing model's answer was cut off")
    }
  }).join("")
}
