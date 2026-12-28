// The apps that have a board. A board needs a person who decides for it: no owner, no board.
export interface BoardConfig {
  /** The person who decides the ideas our agents can't. */
  owner: string
  /** Where the app's code is: what an answer is decided from, and where a yes gets built. */
  repo: string
}

export const BOARDS: Record<string, BoardConfig> = {
  // Made-up ideas only: where the screens are built against and the whole line is proved.
  rehearsal: { owner: "Ari", repo: "ourostack/poopalz" },
}

/** The companies whose AI reads an idea. The first Send names them, so change this in the same pull request that changes who reads. */
export const READ_BY = ["Cloudflare", "GitHub"]
