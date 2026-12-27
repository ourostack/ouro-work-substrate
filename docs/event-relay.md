# Event Relay

`ouro-event-relay` (`apps/event-relay`) takes webhooks for Ouro agents and keeps them for the agent's daemon to pull. An agent can run on several Macs with one pull token, and each Mac's daemon keeps a cursor of its own, so a Mac that slept or was off still gets every event the others already took. An event is kept for 14 days. GitHub's also go once 300,000 newer events have come in for that agent, so GitHub's traffic never pushes out an App Store event. A pull never deletes one.

In December 2026 Slugger got 25,000 to 32,000 events a day of about 14 KB each, nearly all GitHub's, so the count is 9 days or more and about 4.5 GB. A Durable Object holds [10 GB](https://developers.cloudflare.com/durable-objects/platform/limits/), and a full one refuses webhooks, so work out the size again before raising the count.

Each agent has one SQLite-backed Durable Object (`AgentEvents`). It holds the agent's webhook secrets, the SHA-256 of its pull token, and its events. Agent names match `^[a-z0-9][a-z0-9-]{0,62}$`.

Base URL: `https://events.ouro.bot` (also `https://ouro-event-relay.<account>.workers.dev`).

## Contract (v1)

### Register or update an agent

`PUT /v1/agents/:agent` with `Authorization: Bearer <EVENTS_ADMIN_TOKEN>` and

```json
{ "pull_token_sha256": "<hex>", "secrets": { "github": "<str>", "appstore": "<str>", "desk": "<str>" } }
```

A new agent needs `pull_token_sha256`. Leaving out a secret, or the hash, leaves it unchanged. The answer:

```json
{ "agent": "slugger", "created": true, "configured": ["github"],
  "hooks": { "github": "https://events.ouro.bot/v1/hooks/slugger/github", "appstore": "https://events.ouro.bot/v1/hooks/slugger/appstore", "desk": "https://events.ouro.bot/v1/hooks/slugger/desk" } }
```

A missing or wrong admin token is 401. If the Worker has no `EVENTS_ADMIN_TOKEN`, it is 503.

### Webhooks

- `POST /v1/hooks/:agent/github`: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>` ([GitHub](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)). The type is `X-GitHub-Event`; the id, used to drop redeliveries, is `X-GitHub-Delivery`. Set the webhook's content type to `application/json`.
- `POST /v1/hooks/:agent/appstore`: `x-apple-signature: hmacsha256=<hex HMAC-SHA256 of the raw body>`, keyed with the `secret` given when the webhook was created ([Apple](https://developer.apple.com/documentation/appstoreconnectapi/configuring-webhook-notifications)). The type is the payload's `data.type`; the id is `data.id` when present.
- `POST /v1/hooks/:agent/desk`: news from my.ouro.bot, signed like GitHub's. The type is `X-Desk-Event`, a sentence such as `3 people have signed up`, so the agent's events log reads `desk 3 people have signed up`; the id is `X-Desk-Delivery` ([Desk](https://github.com/ourostack/desk/blob/main/hosted/open/src/news.js)).

A hook URL may carry query parameters, such as `.../v1/hooks/slugger/appstore?app=Anyhoo`, because an App Store Connect payload doesn't name its app. The first 8 are stored on the event as `query`, keys and values cut to 64 characters; the signature still covers only the body.

An unknown agent, or one with no secret for that source, is 404. A bad signature is 401, a body over 1 MiB is 413, a body that isn't JSON is 400. Otherwise the event is stored and the answer is 202 with `{"accepted": true, "seq", "id", "type", "duplicate"}`. A delivery id whose event is still kept is a duplicate: 202, not stored again.

GitHub webhooks are never made by hand either. `scripts/github-hooks.ts` holds the events we ask for (`EVENTS`) and gives them to every unarchived repository of ours in ourostack and spoonjoy, and to each of Ari's own that already has a webhook. GitHub sends nothing for an event a webhook doesn't list, and nothing records the gap: on 2026-12-22 a monitor missed `issues opened` on ouro-ui#6927 because `issues` was added to that webhook 62 seconds later. If an event never arrives, read the webhook's `events` and `updated_at`, then its delivery log (`gh api repos/<owner>/<repo>/hooks/<id>/deliveries`). A 500 there with "context deadline exceeded" means the relay took over 10 seconds to answer, not that the event was lost: look for it in the agent's events log first. Slugger runs the script every day for itself and every agent in `AGENT_REPOS`, so a changed `EVENTS` or `AGENT_REPOS` takes effect within a day of its merge, and a new repository of ours, unless it's a fork, reaches Slugger within a day. To run it sooner, on Slugger's Mac:

```sh
bash ~/AgentBundles/slugger.ouro/habits/github-hooks.sh --once
```

Each agent's webhook secret is `ops/ouro/event-relay-github-<agent>` in Slugger's vault. The run reads the copy in the shared vault, `slugger/ops/ouro/event-relay-github-<agent>`, which this makes, adding the `slugger/` itself:

```sh
ouro vault share --agent slugger --item ops/ouro/event-relay-github-<agent> --why "<who asked, and why>"
```

Only Slugger hears every repository. Any other agent hears GitHub only from the repositories listed for it in `AGENT_REPOS` in `apps/event-relay/src/agent-repos.ts`, through a second webhook with a secret of its own. An `on_event` watch on any other repository never fires, so list a repository before relying on one; an agent can [ask the relay for its list](#which-repositories-send-an-agent-github-events). Keep the list to what the agent works in: from 24 to 27 December 2026 the relay sent Slugger about 28,600 GitHub events a day, and 13,400 of those came from the six repositories Ouroboros asked for. At 14 KB each, those come to about 2.6 GB over 14 days. Never list a work repository: the relay keeps whole payloads.

To add a repository, add it to `AGENT_REPOS` and merge. That also deploys the Workers, because the relay [answers from the same list](#which-repositories-send-an-agent-github-events). The GitHub account that `gh` uses on Slugger's Mac must administer it: a refusal stops the run for that agent, and the repositories after it are skipped.

To add an agent, do this in order, because the daily run makes its webhooks as soon as `AGENT_REPOS` lists it:

1. Register it at the relay with a pull token (above).
2. Put a new secret in Slugger's vault and copy it to the shared vault (above). Without the shared copy, the daily run fails for that agent.
3. Put the same secret in an Actions secret, as `OUROBOROS_GITHUB_HOOK_SECRET` is, and add a step for it to `.github/workflows/github-hook-secrets.yml`, which tells the relay. Merge that and see the run pass: until it does, the relay refuses every delivery.
4. In a second pull request, add the agent and its repositories to `AGENT_REPOS`.

To undo it for one repository, take it out of `AGENT_REPOS` and merge that first, or the next daily run makes the webhook again. Then delete only the webhook whose URL ends `/v1/hooks/ouroboros/github`:

```sh
gh api repos/<owner>/<repo>/hooks --jq '.[] | "\(.id) \(.config.url)"'
gh api -X DELETE repos/<owner>/<repo>/hooks/<id>
```

The relay has no call that removes a secret. With no webhook left, nothing uses it; its stored events go after 14 days. If the secret leaks, set a new one in both vault copies and in Actions, run the workflow, then set it on each webhook. Slugger's isn't in that workflow: give the relay a new one with `PUT /v1/agents/slugger` (above) instead. The webhook command, shown for `ouroboros`, with the new value in `HOOK_SECRET`:

```sh
jq -n --arg url https://events.ouro.bot/v1/hooks/ouroboros/github '{url: $url, content_type: "json", secret: env.HOOK_SECRET}' |
  gh api -X PATCH repos/<owner>/<repo>/hooks/<id>/config --input - --silent
```

Deliveries between the two steps get a 401, and GitHub doesn't send them again by itself: redeliver each with `gh api -X POST repos/<owner>/<repo>/hooks/<id>/deliveries/<delivery id>/attempts`.

App Store Connect webhooks are never made by hand. `.github/workflows/appstore-hooks.yml` runs `scripts/appstore-hooks.ts` daily, which gives every app on the team a webhook for each agent in its `AGENTS` list. A new webhook is followed by one `appStoreVersionState` event per platform with the state now, because Apple sends only later changes. `EVENT_TYPES` there is what each webhook asks for: version and build states, and testers' TestFlight feedback. A feedback event holds only an id, so the agent asks Apple for the words and pictures; none of it passes through the relay. Apple has no webhook for App Store reviews. To add an agent, register it (above), add it to `AGENTS`, and set `senses.events` in its `agent.json`.

### Pull

`GET /v1/events/:agent?after=<seq>&wait=<0..50>` with `Authorization: Bearer <pull token>`. It answers with the events whose `seq` is over `after`:

```json
{ "events": [{ "seq": 1, "id": "…", "source": "github", "type": "ping", "received_at_ms": 0, "query": {}, "payload": {} }], "cursor": 1 }
```

`cursor` is the highest `seq` returned, or `after` when there are none. With none and `wait > 0`, the request stays open until an event arrives or `wait` seconds pass. One answer carries at most 1,000 events and about 8 MiB of payload; pull again with the new cursor for the rest. `seq` only grows, by one for each event stored, so a hole in it is always an event dropped by the limits above. A reader has missed exactly `cursor - after - events.length` events in each answer. A reader that sends no `after` gets every event still kept, some of them days old, so tell new from old by `received_at_ms`. A wrong token is 401.

### Which repositories send an agent GitHub events

`GET /v1/agents/:agent/sources` with `Authorization: Bearer <pull token>`. It covers only the agent asking:

```json
{ "agent": "ouroboros", "github": { "configured": true, "repositories": ["ourostack/ouroboros", "ourostack/desk"] } }
```

- `configured`: the relay holds a GitHub secret for this agent. Without one it refuses every GitHub webhook for it.
- `repositories`: every repository listed for the agent in `AGENT_REPOS`, as `owner/repo`; `[]` when none is. Compare names without case.
- `repositories: null`: the relay doesn't know the whole list, so it can't say that a repository sends nothing. That is Slugger, whose list is read from GitHub each day.

A missing or wrong token, another agent's included, is 401, and an unknown agent is 404. A relay from before this route answers 404 too.

This is the list, not a look at GitHub, so the two can differ for a while. A repository just added to `AGENT_REPOS` gets its webhook at the next daily run, within a day, or later if GitHub refuses it. One just taken out keeps sending until its webhook is deleted.

### Health

`GET /health` is 200.

The relay logs agent names, sources, types, ids, sequence numbers and counts. It never logs payloads, secrets or tokens.
