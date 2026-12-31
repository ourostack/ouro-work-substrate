import type { Job } from "./board"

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
  /** The app's own first few ideas, so nobody meets an empty board. The first one here is the first one there. */
  own?: readonly OwnIdea[]
}

/**
 * One of the app's own, in our own words. Nobody sent it, so the board never counts a person for it. Its `id` is what it's
 * known by for good: 16 to 64 letters, digits, "." or "-". Change the words here and they change on the board. Take the whole
 * thing out and it goes from there, once nobody wants it.
 */
export type OwnIdea = { id: string; words: string; line?: string } & (
  /** To be built. It goes to our agents like any yes, so it has to be something we want. */
  | { job: Job }
  /** In the app since this version, once somebody has seen it working there, and the `IdeasSpot` it opens at. */
  | { since: string; at?: { spot: string; name: string } }
)

const POOPALZ: readonly OwnIdea[] = [
  {
    id: "own-wheel-outfits",
    words: "outfits for the poo on the wheel",
    since: "1.1",
    at: { spot: "wheel", name: "more outfits" },
  },
  {
    id: "own-react-from-ping",
    words: "react to a pal's poo without opening the app",
    line: "Hold down the notification and pick a reaction.",
    since: "1.1",
  },
  {
    id: "own-costumes-on-big-days",
    words: "special outfits for the poo on big days, like Halloween and World Toilet Day",
    job: {
      title: "Dress the poo on the wheel up for Halloween, World Toilet Day and New Year's Day",
      body: `On three days a year, the poo in the middle of the wheel has a costume made for that day: Halloween (31 October), World Toilet Day (19 November) and New Year's Day. Every other day he dresses the way he does now.

**What you see:** open Poopalz on one of those days and he's already wearing it, all day. Nothing opens by itself, there's nothing to tap, and no banner says what day it is. He has a line of his own about it, the way he has for each outfit. The day is the phone's own, wherever it is.

**Where:** the outfits are \`Show.Outfit\` in \`Packages/PoopalzCore/Sources/PoopalzCore/Show\`: \`Show.swift\` picks one, \`ShowArt.swift\` and \`ShowRig.swift\` draw it, and \`ShowLines.swift\` has his lines. The three costumes stay out of the everyday rotation, so they stay special. Keep it calm: his mouth doesn't move when he talks.

**Done when:**

- Tests set the clock to each of the three days, to the day before and the day after, and past midnight with the app open.
- Somebody who isn't told what they are names all three from the drawings, at the size they have on a shut iPhone Duo.
- The wheel screen still fits a shut iPhone Duo without scrolling.`,
    },
  },
  {
    id: "own-most-in-sync-with",
    words: "which pal goes at the same time as you the most, in your month in poo",
    job: {
      title: "Say which pal you're most in sync with, in your month and your year in poo",
      body: `"Your month in poo" and "Your year in poo", on Me, get one more card: the pal who went at the same time as you most often, and how many times.

**What you see:** a card like the others, with their name and the number. "The same time" is within ten minutes. If two are level, it's whoever it happened with last. If it never happened, there's no card, and nothing says so. It never says who was least, and there's no list. Because it names somebody, it can't be shared, like the map.

**Where:** \`Review.swift\` works the cards out and \`ReviewSheet.swift\` shows them. Work it out on the phone, from what it already gets: every poo in The Toilet comes with who it's from and when. If The Toilet doesn't go back far enough, the phone can count as it goes and keep that in your private log (\`GutLog.swift\`), which we can't read. Our server isn't told anything new, and neither are your pals. Don't use who was in the loo with you: there a phone gets only a name, and names change. A pal who's gone from your list doesn't show.

**Done when:**

- Tests cover one pal, two level, nobody, a pal who has since gone, and a log from before this.
- If the log gets a new field, \`api/LOG-FORMAT.md\` and Android's reader know it, and an older Poopalz still opens the log.
- What we say about the log on the privacy page is still true. If it isn't, that changes first.`,
    },
  },
]

export const BOARDS: Record<string, BoardConfig> = {
  poopalz: { owner: "Ari", repo: "ourostack/poopalz", builds: true, news: "https://api.poopalz.com/v1/ideas/news", own: POOPALZ },
  // Off until Ouro Idea Boards is let into the app's repository, or a yes would be stuck.
  drift: { owner: "Ari", repo: "ourostack/drift-remote", builds: false },
  // Made-up ideas only: what screens are built against. Nothing here is built, because the issues would be real.
  rehearsal: { owner: "Ari", repo: "ourostack/poopalz", builds: false },
}

/** The companies whose AI reads an idea. The first Send names them, so change this in the same pull request that changes who reads. */
export const READ_BY = ["Cloudflare"]
