// Draws an idea in pencil on the app's real page, so whoever sent it can see whether it was understood. A model with no
// tools fills in a form saying which marks go where, and a program checks the form and draws it, so the page under the
// pencil is always the app's own. The model then looks at what came out, and draws it again if somebody couldn't read it.
import { check, glance, looks, prompt, read } from "./form.mjs"
import { draw } from "./pencil.mjs"

export { readPages } from "./pages.mjs"

export interface Pictured {
  screen: Buffer
  alone: Buffer
  says: string
}

export interface Drawer {
  /** Asks a model that has no tools. `picture` is a PNG for it to look at. */
  ask(text: string, picture: Buffer | null): Promise<string>
  /** Gets no words of the idea's or the model's. */
  log(line: string): void
}

/** How many forms are asked for in all, bad ones included. */
const FORMS = 5

/** Null when there's nothing to draw, or no drawing of it is good enough to show. */
export async function drawIdea({ ask, log }: Drawer, idea: string, pages: Record<string, any>): Promise<Pictured | null> {
  const first = prompt(idea, pages)
  let [text, picture] = [first, null as Buffer | null]
  for (let form = 1; form <= FORMS; form++) {
    const reply = await ask(text, picture)
    const given = read(reply)
    let wrong: string[] = check(given, pages)
    picture = null
    if (wrong.length === 0) {
      if (given.answer !== "drawing") return null
      const { screen, alone } = draw(given, pages[given.page])
      const seen = await ask(glance, screen)
      const look = read(await ask(looks(idea, given.says, seen.slice(0, 1000)), screen))
      if (look?.answer === "good") return { screen, alone, says: given.says }
      if (look?.answer === "never") {
        log("A drawing wasn't fit to show")
        return null
      }
      wrong = Array.isArray(look?.wrong) ? look.wrong.filter((one: unknown) => typeof one === "string").slice(0, 6) : []
      picture = screen
    }
    log(`Drawing ${form} ${picture === null ? "couldn't be drawn" : "wasn't clear enough"}`)
    text = `${first}\n\nYOUR LAST TRY${picture === null ? "" : " (the picture is what it looks like)"}\n${reply.slice(0, 20_000)}\n\nWhat's wrong with it:\n- ${wrong.join("\n- ")}\nReply with the whole form, put right.`
  }
  return null
}
