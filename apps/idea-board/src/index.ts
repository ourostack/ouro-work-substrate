// The deployed module. A Worker module may export only handlers and classes, so the logic lives in worker.ts;
// this file binds it to Cloudflare's DurableObject base class, which exists only inside workerd.
import { DurableObject } from "cloudflare:workers"
import { BoardHandler, createIdeaBoardWorker, type DurableObjectStateLike } from "./worker"

export class IdeaBoard extends DurableObject {
  private readonly handler: BoardHandler

  constructor(ctx: DurableObjectStateLike, env: unknown) {
    super(ctx, env)
    this.handler = new BoardHandler(ctx)
  }

  fetch(request: Request): Promise<Response> {
    return this.handler.fetch(request)
  }
}

export default createIdeaBoardWorker()
