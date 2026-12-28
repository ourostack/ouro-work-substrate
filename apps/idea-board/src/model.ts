// The model behind the deciding agent: one that Cloudflare runs, asked in the shape OpenAI's chat API made common, which is
// what Copilot's command line speaks. The agent's job asks here, so no key for a model is ever in that job.
import { BoardError } from "./board"
import { logEvent } from "./log"
import type { AiLike } from "./reader"

/** The ones the job may ask for. Cloudflare runs each on its own machines and keeps nothing it's sent. */
export const AGENT_MODELS = [
  "@cf/openai/gpt-oss-120b",
  "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  "@cf/thinkingmachines/inkling-2-small",
  "@cf/qwen/qwen3.8-27b",
]

/** Room for thinking and an answer. Cloudflare gives some models 256 tokens when nothing is said. */
const MAX_TOKENS = 16_000

/** Asks the model for the next part of the agent's work, and passes on what it says as it says it. */
export async function askModel(ai: AiLike, body: Record<string, unknown>): Promise<Response> {
  const { model, ...input } = body
  if (typeof model !== "string" || !AGENT_MODELS.includes(model)) throw new BoardError(400, "bad_model", `model must be one of ${AGENT_MODELS.join(", ")}`)
  let reply: unknown
  try {
    reply = await ai.run(model, { max_tokens: MAX_TOKENS, ...input })
  } catch (error) {
    // Only Cloudflare's code: its message could quote what somebody typed.
    const code = String(error).match(/\b\d{4}\b/)?.[0] ?? "unknown"
    logEvent({ level: "warn", component: "idea-board", event: "model_failed", message: "the agent's model couldn't be asked", meta: { model, code } })
    throw new BoardError(502, "model_failed", `Cloudflare couldn't run ${model} (its code: ${code})`)
  }
  logEvent({ component: "idea-board", event: "model", message: "asked the agent's model", meta: { model } })
  return reply instanceof ReadableStream ? new Response(reply, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } }) : Response.json(reply)
}
