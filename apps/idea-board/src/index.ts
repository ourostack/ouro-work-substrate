// The deployed module. A Worker module may export only handlers and classes, so the logic lives in worker.ts;
// this file binds it to Cloudflare's DurableObject base class, which exists only inside workerd.
import { DurableObject } from "cloudflare:workers"
import type { AiLike } from "./reader"
import { BoardHandler, createIdeaBoardWorker, type DurableObjectStateLike } from "./worker"

export class IdeaBoard extends DurableObject {
  private readonly handler: BoardHandler

  constructor(ctx: DurableObjectStateLike, env: { AI: AiLike; GITHUB_APP_PRIVATE_KEY?: string }) {
    super(ctx, env)
    this.handler = new BoardHandler(ctx, env.AI, env.GITHUB_APP_PRIVATE_KEY)
  }

  fetch(request: Request): Promise<Response> {
    return this.handler.fetch(request)
  }

  alarm(): Promise<void> {
    return this.handler.alarm()
  }
}

export default createIdeaBoardWorker()
