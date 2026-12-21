// The slice of workerd's built-in `cloudflare:workers` module that index.ts uses.
declare module "cloudflare:workers" {
  export class DurableObject {
    constructor(ctx: unknown, env: unknown)
  }
}
