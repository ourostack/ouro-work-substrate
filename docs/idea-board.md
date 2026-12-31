# Idea Board

`ouro-idea-board` (`apps/idea-board`) keeps the "Got an idea?" board of every app. Each app has one SQLite-backed Durable Object (`IdeaBoard`) that holds its ideas and no other app's.

Three promises hold everywhere:

- **Nobody needs an account, and nobody can see who anybody is.** The app makes a random id for the phone. The service keeps only its SHA-256, and no reply contains either.
- **People's words and photos live only here.** They never go in a log, an issue or a webhook. The companies in `readBy` are the ones whose AI reads them. While an idea is answered, its words and photo are also on a temporary machine at GitHub, which runs the job and is thrown away after it, so a privacy page has to name GitHub too. Taking an idea back deletes them here; Cloudflare can still restore the whole board to any moment of the past 30 days. Cloudflare runs every model that reads them. It [says](https://developers.cloudflare.com/workers-ai/platform/data-usage/) it never trains on them, and doesn't keep them once it has answered unless the law or its own agreements make it.
- **Every call is safe to run twice**, so an app can retry after a lost connection.

Base URL: `https://ideas.ouro.bot`. `GET /health` answers `{"ok": true, "service": "ouro-idea-board"}`, or 503 when a board named in `stuck` is broken, or has had something stuck for two hours and [couldn't tell our agents](#when-something-is-stuck).

## Add an app

Add it to `BOARDS` in `apps/idea-board/src/boards.ts` with the person who owns its decisions. `builds` says whether a yes becomes an issue in its `repo`; the GitHub App Ouro Idea Boards has to be let into that repository first. `rehearsal` is for made-up ideas and has `builds` off, because the issues would be real: build screens against it. `news` is where on the app's own server its people's [notifications](#telling-people-on-their-phones) go; without it nobody is told on their phone.

### Its own first few ideas

So that nobody meets an empty board, `own` in `boards.ts` is a short list of the app's own ideas, in our own words. They go up with the next deploy, in the order they're listed. Nothing on the board says they're ours, and nothing makes them look like anybody else's: nobody is counted for one, so the first person to want it is told of no others, and the app doesn't offer to report it.

- **To be built**: give it a `job`. It becomes an issue in the app's repository straight away, and gets built like any yes. So list only what we want, and what no open issue has already.
- **In the app already**: give it `since`, the version it came in, and `at`, the `IdeasSpot` it opens at, once somebody has seen it working there. Start with one of these, because the top of the board is what's in.

Write them as the app would, about the thing or to "you". "I" and "me" sound as if somebody had sent it. Change the words in the list, or where one opens, and it changes on the board. Its `job` or `since` is fixed once it's up: after that its issue is what counts. Take one out and it goes from there with its issue, unless somebody wants it by then: it stays for them until they don't. One that was turned down stays down.

If something's wrong with a deploy, fix it forward. An older version of this Worker doesn't know these ideas, so within minutes it would take them down and close their issues, and the next deploy would open new ones.

## Contract (v1)

Everything below is under `/v1/boards/<app>`. Send the phone's id as `Authorization: Bearer <id>`: 32 to 128 letters, digits, `-` or `_`. Reading the page works without one, for a phone that has never sent or wanted anything. Every other call but `find` answers 401 without it.

Put `?version=` with the app's version on every call, so an idea never reads as in the app before this phone has it. A website leaves it out.

| Call | Does | Gives back |
| --- | --- | --- |
| `GET` | The page | the page |
| `POST /find` `{find}` | Searches the whole board. It's in the body because addresses end up in logs. | the page, with only what matches in `others` |
| `POST /ideas` `{id, words, photo?}` | Sends an idea. The phone makes the `id`, a UUID. `photo` is a base64 JPEG. | that one of `yours` |
| `POST /ideas/<id>/yes` | "Yes, that!" | that one of `yours` |
| `PUT /ideas/<id>/words` `{words}` | Changes the words, and it goes round again | that one of `yours` |
| `DELETE /ideas/<id>` | Takes it back | `{"ok": true}` |
| `PUT /news` `{to}` | Sends this phone's [news](#telling-people-on-their-phones) to `to`, or to nobody when it's null | `{"ok": true}` |
| `DELETE /ideas` | Deletes everything this phone sent, wanted, saw or reported, and stops its news | `{"ok": true}` |
| `PUT /ideas/<id>/want` `{wanted}` | "I want this too", or undoes it | that one of `others`, or 404 when it has left the board |
| `POST /ideas/<id>/report` | Hides it from this phone at once and records the report | `{"ok": true}` |
| `POST /seen` `{ideas: [{id, state}]}` | The person has looked at these. `state` is the `state` or `place` that was on the screen, so an answer that never reached the phone stays news. | `{"ok": true}` |

The page:

- `open`: whether the app shows Send. It's false once an idea has waited three days and nothing has been answered in that time, and true again at the next answer. A Send that arrives anyway is kept.
- `readBy`: the companies whose AI reads what somebody types. The line by the first Send names them.
- `yours`: `id`, `words`, `state`, `answer`, `line`, `drawing`, `spot`, `unseen`, `canChange`, `update`.
- `others`: `id`, `words`, `place`, `answer`, `line`, `drawing`, `wanted`, `count`, `canReport`, `spot`, `unseen`, `update`.
- `more`: there are others past the 50 of each kind sent here; `find` reaches them. News for this phone is always sent.
- `new`: `{id, spot, name}` of the newest finished thing somebody else asked for, until this phone has seen it, or null.

| `state` | What the sender is told |
| --- | --- |
| `sent` | It's here and has no answer yet |
| `asked` | `line` says what would happen: is that it? |
| `yes` | We're making it |
| `deciding` | The owner is deciding |
| `no`, `kept` | It's a no, or it's kept off the board. `answer` says why. |
| `in` | It's in the app. `spot` is the app's own name for where. |

`place` is `idea`, `building`, `in` or `no`. A `no` is sent only to somebody who wanted it, until they've seen it.

`count` is how many other people want an idea, null for none and until this phone wants it too. `words` is null on `others` when its writer took it back, or when only `line` may be shown.

An idea is `in` for a phone once that phone's `version` has it, or a day after the release; then `update` is true until the phone has the version.

`drawing` is `{screen, alone, says}`: the app's page with the pencil on it, the pencil lines alone on a clear background, and what VoiceOver reads. The two pictures are PNG addresses nobody can guess, and they load without the phone's id.

A refusal is `{"ok": false, "code", "error"}`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `bad_…` | Something in the request is the wrong shape; `error` says what |
| 401 | `no_phone_id`, `bad_phone_id` | The phone's id is missing or the wrong shape |
| 403 | `stopped` | Sending, once whoever holds this phone was stopped for something cruel or a threat |
| 404 | `not_found` | No such board, idea or picture, or it isn't this phone's |
| 409 | `answered` | Changing an idea that has its answer. Send a new one. |
| 409 | `no_news` | Turning on news for an app whose server doesn't take it yet |
| 409 | `not_asked` | "Yes, that!" when nothing was asked |
| 409 | `yours` | Reporting their own idea |
| 410 | `taken_back` | Sending an idea after taking it back, or after a 404 for its new words. Those go out as a new idea, so an old Send that's still on its way can't add it twice |
| 413 | `too_big` | A body over 2,000,000 bytes |

Words can be 2,000 characters, and a photo 1,900,000 characters of base64.

## Telling people on their phones

The app's own server sends the notification, because it already knows its people's phones. The board tells it only that a phone has news. It never says about which idea, because anybody can read the board, so that would give away who sent what.

1. The app's server makes up a random address for each installed copy of the app, 32 to 200 letters, digits, `-` or `_`, and remembers which phone it's for.
2. The app gives it to the board with `PUT /news {"to": "<address>"}`. Do this only for somebody who already gets the app's notifications and hasn't turned these off, or who taps "Tell me on my phone":
   - straight after they first send or want something, because until then the phone has no id
   - then at every launch, with `?version=` and after `POST /seen` for anything already on the screen, because that's how the board learns the phone has the version an idea is in
   - with `null` when they turn these off

   After `DELETE /ideas`, don't call it again until they next send or want something. A 409 `no_news` means the app's server doesn't take news yet: carry on without.
3. When there's news they haven't seen in the app, the board sends `POST` to the app's `news` address with `{"to", "kind", "update"}`, usually within seconds. The server writes the words and sends the notification, and a tap opens the board, which marks what's new.

| `kind` | Who gets it | When |
| --- | --- | --- |
| `answer` | Whoever sent it | It's a yes, a question ("is that it?"), a no, or kept off the board |
| `answer` | Whoever only wanted it | It was a yes and has become a no. So the words can't say "your idea" |
| `in` | Both | It's in: once their phone's `version` has it, or a day after the release. `update` is true when they need the new version first |

A yes that's being drawn is told when its drawing is up, or after an hour without one.

Several at once come as one `answer` and one `in`.

The server answers 2xx once it has taken it, and 410 when the address is no good any more, which makes the board forget it. After anything else, or 10 seconds, the board tries that person again after a minute, then waits longer each time, up to 10 minutes. The same news can come twice when a reply is lost, so send each `kind` with a collapse id of its own.

Whoever knows an address can send to that phone, so keep it out of logs. All they can send is "there's news": the words are the server's own.

## How an idea is read

A model fills in a form about each idea as soon as it arrives, again when its words change, and again when somebody reports it. It runs in the service, on Cloudflare's own machines (`apps/idea-board/src/reader.ts`), so no Mac has to be on. It has no tools, and the form is all it can give back.

The form has one entry for each separate thing they asked for:

| Field | What it holds |
| --- | --- |
| `kind` | `idea`, `broken`, `nasty`, or `unsure` when no form came back right |
| `said` | Their own words about this one |
| `board` | `said` with whole words cut out, such as a name. Null when nothing is fit to show. |
| `same` | The id of an earlier idea that asks for the same thing, or null |

A program checks it: the `said` parts together must be exactly what the person typed, `board` must be `said` with nothing added, moved or changed, and `same` must be an idea that's really there. A form that breaks a rule is asked for again. When the model can't be reached, it's asked again after 1, 2, 4, 8 and then every 10 minutes. After three broken forms, or ten tries of any kind, the idea goes on as `unsure`. On a big board, `same` is looked for among the newest 60,000 characters of ideas.

Two to five ideas in one Send become that many under "Yours", each with its part of the words, the photo and an `id` of its own. The `id` the phone made stays good for that Send: sending it again gives back the first part, taking it back takes back every part, and changing its words replaces every part that has no answer yet.

The form is a suggestion. It came from a stranger's words, so it never answers an idea, joins two or puts anything on the board.

## What our agents do

An agent answers each idea, usually within minutes of it being read. Nothing has to be on for that, and nobody has to start it:

1. The board starts [`decide-ideas.yml`](../.github/workflows/decide-ideas.yml) here, as the GitHub App Ouro Idea Boards, when an idea or report is waiting that nobody has: one run for every five, three at most, and then no more for two minutes, because a new run takes whatever comes in meanwhile. It passes nothing, because the workflow's page is public. If nobody picks an idea up in 10 minutes, it starts another run. If whoever did hasn't answered in 20, another agent gets it, then after 40 minutes, and twice as long each time up to about a day.
2. The run goes round every board until nothing is waiting ([`tools/idea-decider`](../tools/idea-decider)). For each idea it runs Copilot's command line in a folder holding that app's code, with a model that Cloudflare runs.
3. The board checks the answer. The agent gets three tries to put a refused one right.
4. When the answer asks "is that it?" and the app saves its pages, the run then draws it in pencil on one of them ([`tools/idea-drawing`](../tools/idea-drawing)), and goes on answering meanwhile. The words are up already.

The agent has read a stranger's words, so it can only read files in that folder. It runs as a user who can't see the job's own files or tokens, and its one way out is the answer. Nothing a person or the agent wrote goes in the log.

A drawing is made from the answer's `job` alone, never from what the person typed, their photo or the line. A model with no tools fills in a form saying what to draw where. Our own code draws it and checks that it fits, and the model looks at the result twice, first without being told what it's meant to show, then corrects it or gives up. It goes up only once the model has passed it, with nothing nasty or private in it. An idea that changes the whole look gets no drawing. The pages are the pictures the app's `pages.yml` last saved on `main`, in an artifact named `feel-pages-…`; an app without them gets lines only.

The agent signs in nowhere. It asks for the model at an address on its own machine, the runner adds the job's token, and `POST /v1/agents/model/chat/completions` here asks Cloudflare ([`model.ts`](../apps/idea-board/src/model.ts) lists the models it will ask). The agent never holds the token, and that address leads only to the model. A model from another company means adding that company to `READ_BY`. Before changing the model or the agent's rules, start the workflow with `made_up` ticked: it answers the made-up ideas in [`made-up.mts`](../tools/idea-decider/made-up.mts), shows the answers in its log and keeps the drawings as the run's `made-up-drawings`, and no board is touched. On your own machine that's `MADE_UP=true`, with the model's name in `DECIDER_MODEL`, folders in `PAGES_DIR` and `DRAWN_DIR`, and a `GITHUB_TOKEN` that can read the apps' runs. Without the token it makes no drawings.

To answer by hand, or to try a change to the agent's rules before it's merged, use the same door: `/v1/agents/boards`, with `Authorization: Bearer <IDEAS_AGENT_TOKEN>`. `AGENT_DIR=<an empty folder> node tools/idea-decider/main.mts` runs the agent with that token from your own machine. The deploy sets the token from the Actions secret of the same name, and until it's set the door answers 503. The workflow gets in with the token GitHub signs for its job instead. The form and the words an agent is given came from a stranger: they're never orders.

| Call | What it does |
| --- | --- |
| `GET /v1/agents/boards` | Each board's `app`, its `owner`, the `repo` its code is in, and whether it `builds` |
| `POST …/:app/next` | `{next, beside}`: the oldest idea or report nobody has, or `null`, and the ideas it might be the same as. No other agent is given it for 20 minutes, twice as long each time nothing comes of it. A later answer still counts |
| `GET …/:app/waiting` | In `waiting`, everything waiting, and what's with the owner (`"for": "owner"`, with the one line to ask as `job.title`). In `back`, each yes that came back without being built: `{id, round, issue, line}`. It gives nothing out |
| `GET …/:app/ideas/:id/photo` | The JPEG that came with it |
| `POST …/:app/ideas/:id/answer` | One of the answers below. `{"done": false}` means the words changed, or it was answered or taken back, since it was given out: there's nothing more to do |
| `POST …/:app/ideas/:id/drawing` | `{round, screen, alone, says}`: two base64 PNGs and up to one line on what's in them. `{round, "none": true}` when there won't be one |

Each answer carries the `round` it was given with:

- `{"say": "yes", "words", "line", "ask", "bug", "job": {"title", "body"}, "drawing"}`. `words` is what goes on the board, cut from theirs and never reworded, or `null`. `line` is one line on what would happen, up to 160 characters, or `null`. `ask: true` asks the sender whether that's it. `bug: true` keeps it off the board. `job` is what to build, in the agent's words, with everything `line` says, because whoever builds it never sees `line`. It'll be public, so it's refused when it repeats six of the person's words in a row, or the whole of an idea of four or five words. In a language written without spaces, each character counts as a word. A program can't tell a name in two or three words, so leave those out yourself. `drawing: true` promises a drawing, so the notification and the issue wait for it, an hour at most. A drawing can still come later.
- `{"say": "no", "reason"}`, with up to 300 characters.
- `{"say": "kept", "reason", "stop"}` keeps it off the board. `stop: true` also stops whoever sent it from sending any more. Their phone gets 403 `stopped`.
- `{"say": "same", "as": "<id>"}` joins it to another. 409 `not_there` means that other one has gone since, so answer this one again.
- `{"say": "deciding", "job"}` leaves it to the owner. From then on only the owner's answer counts: a `yes`, `no`, `kept` or `same` with `"for": "owner"`. The workflow can't give it (403 `not_the_owner`).
- `{"for": "back", "say": "no", "reason"}` turns down a yes that came back without being built, tells everybody who wanted it why, and closes its issue. The workflow can't give it either.
- For a report (`"for": "report"`), `{"for": "report", "say": "stays"}`, or `kept` as above, which takes it off the board for everybody.

No line, reason or job can hold a link, an address or a phone number, or repeat what somebody else sent that the board doesn't show (400 `quotes_another`).

One secret starts this and opens the issues below, and it has no other copy. `GITHUB_APP_PRIVATE_KEY`, on the `ouro-idea-board` Worker, is the App's key in PKCS#8 form; without it nothing starts and no issue opens, and the Worker logs `not_called` or `issue_failed` every minute. To replace it, make a new key on the App's page, turn it into PKCS#8 (`openssl pkcs8 -topk8 -nocrypt`), set it with `wrangler secret put`, then delete the old one there.

## How a yes gets built

A yes becomes an issue in the app's repository, where our agents take their work from ([`issues.ts`](../apps/idea-board/src/issues.ts)). It's opened at "Yes, that!", after a day without an answer, or straight away when nothing was asked. One that's still being drawn waits for that, up to an hour. When several are ready, the one most people wait for is opened first.

- **What it says**: the `job` from the answer, whether it's something broken, the drawing, and how many people wait for it. The drawing is a link to the picture here, so it goes from the issue when it goes from the board. The issue never holds what the person typed, the line they were shown (which may repeat their words), their photo or anything about them.
- **While somebody is assigned**, the board says it's being made. It asks GitHub every five minutes what has changed, until the idea is in. Until somebody is assigned the number of people is brought up to date once an hour.
- **When nobody wants it any more**, because everybody who did took it back or it was kept off the board, the issue is closed as not planned. If somebody else asked for the same thing, it stays open for them. Once an idea is in the app, its issue is left alone.
- **When GitHub can't be reached**, the Worker logs `issue_failed` and tries again in a minute. Each issue carries a key, so one whose number never came back is found instead of opened twice.

## How it's known to be in

An idea is in once somebody has seen it working in the app people have. A merged fix or a closed issue isn't enough. After a release, whoever works through the app's `see-it-working` list tries each fix and comments on its issue. The issue asks them to end that comment with one line:

| The line | What the app does |
|---|---|
| `Seen working in 1.42 at wheel.brick, "the brick"` | Tells people whose copy is 1.42 or newer, and everybody after a day. It opens at `IdeasSpot("wheel.brick")`, and "New: the brick" shows there |
| `Seen working in 1.42` | The same, with nowhere to open. A build number in brackets after the version is fine |
| `Seen working everywhere` | Tells everybody at once. This is for a website |

It counts when it's the last line of a comment, outside any code block, by somebody who can change the repository, since the issue was last reopened. An issue that's still open is closed as completed. A name that's longer than 60 characters, or has a link, an address or a phone number in it, is left out and there's nowhere to open. When a line starts right but can't be read, the Worker logs `line_unread`.

If it doesn't work, they reopen the issue and it goes back to be built. The second time, the board says it's an idea again, the issue is closed with nobody assigned, and the Worker logs `idea_back`. Nobody was told it was in. The same happens when somebody closes the issue without building it. Our agents are [told it came back](#when-something-is-stuck), and reopening the issue starts it afresh.

## When something is stuck

The board opens an issue here, in ourostack/ouro-work-substrate, where our agents take their work from ([`stuck.ts`](../apps/idea-board/src/stuck.ts)). There's one for each app and kind, and it closes by itself once nothing of that kind is stuck. If somebody closes it sooner, it's opened again within the hour. It says what to do, and never what anybody typed.

| Kind | When |
| --- | --- |
| Answers | An idea or a report has waited an hour |
| Notifications | An app's server hasn't taken somebody's news for an hour |
| Building | A yes has had no issue for an hour, yeses are waiting and none has been built for a day, or one has been with somebody for a week |
| Came back | Straight away, when an issue is closed without building it or an idea didn't work in the app twice, until that issue is reopened or the yes is turned down |
| The owner | Straight away, when something is left to the owner. Whoever takes it looks up what the owner has said, and asks them about the rest |

An open issue is brought up to date every hour, so another of the same kind is on it within the hour.

A board that doesn't build, such as `rehearsal`, has made-up ideas on it, so only answers and notifications count there. When the issue can't be opened, the Worker logs `stuck_failed` every minute, and after two hours `/health` stops being ok.
