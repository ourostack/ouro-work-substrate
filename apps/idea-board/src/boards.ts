// The apps that have a board. A board needs a person who decides for it: no owner, no board.
export interface BoardConfig {
  /** The person who decides the ideas our agents can't. */
  owner: string
}

export const BOARDS: Record<string, BoardConfig> = {
  // Made-up ideas only: where the screens are built against and the whole line is proved.
  rehearsal: { owner: "Ari" },
}

/** The companies whose AI reads an idea. The first Send names them, so change this in the same pull request that changes who reads. */
export const READ_BY = ["Cloudflare"]
