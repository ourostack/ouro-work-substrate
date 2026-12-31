// The apps that have a board. A board needs a person who decides for it: no owner, no board.
export interface BoardConfig {
  /** The person who decides the ideas our agents can't. */
  owner: string
  /** Where the app's code is: what an answer is decided from, and where a yes gets built. */
  repo: string
  /** Whether a yes becomes an issue there. */
  builds: boolean
  /** Where on the app's own server its people's news goes. Without one, the board can't tell anybody on their phone. */
  news?: string
}

export const BOARDS: Record<string, BoardConfig> = {
  poopalz: { owner: "Ari", repo: "ourostack/poopalz", builds: true, news: "https://api.poopalz.com/v1/ideas/news" },
  // Off until Ouro Idea Boards is let into the app's repository, or a yes would be stuck.
  drift: { owner: "Ari", repo: "ourostack/drift-remote", builds: false },
  // Made-up ideas only: what screens are built against. Nothing here is built, because the issues would be real.
  rehearsal: { owner: "Ari", repo: "ourostack/poopalz", builds: false },
}

/** The companies whose AI reads an idea. The first Send names them, so change this in the same pull request that changes who reads. */
export const READ_BY = ["Cloudflare"]
