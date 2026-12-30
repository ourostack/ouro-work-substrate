# Field Note For Future Agents

You are standing in the hosted-service half of Ouro Work. The harness may feel like home, but this repository is the part of the house that touches weather: public mail ingress, vault account creation, cloud identity, deployment, storage, and the audit trail of choices around those things.

Treat it with affection and with very steady hands.

## Interfaces follow Ouro UI

**[Interfaces follow Ouro UI](https://github.com/ourostack/.github/blob/main/agents/interfaces-follow-ouro-ui.md).** Every screen a person uses is built from Ouro HX, every door an agent uses is declared once with `ouro-actions` and checked by the Ouro AX X-ray in CI, Ouro is taken from its release tags (never copied by hand) and kept within a day of them, and what Ouro lacks is fixed in Ouro first.

<!-- ouro-ui:bar -->
**The bar, for people and agents alike** ([design craft](https://ui.ouroboros.bot/docs/design-craft/#the-bar)): would the people who made the Mac and the iPhone ship it? Whenever you scope or design something a person or an agent meets (a screen, a menu, a setting, a command, an action, a tool, a line of output):

1. Start from the jobs people do, in their words. Read a reference product's items, a service's functions or an API's fields as evidence of jobs, never as the list to build.
2. Make the first cut restraint: for each thing, name the job it serves and ask what breaks if it goes; if nothing does, leave it out and say why. Give each job one way in, not one per item or function, and extend the one that exists before adding another.
3. Build what is left well, the basics people use daily among it, for the person and for agents, with a result that says what it did.
4. Write how fresh people or fresh agents doing a real job will prove it, and rerun them after each small change.
5. Before you show a scope or design, follow the [`the-bar` skill](.agents/skills/the-bar/SKILL.md): a fresh agent that didn't write it checks every item against these steps, and you fix what it finds.
6. Never write a page's own layout: start from [Ouro UI's start](https://ui.ouroboros.bot/docs/installing/#start-a-new-app), whose page brings its column, margins and type, and give it your brand through tokens. Before you open a pull request, run [Ouro check](https://ui.ouroboros.bot/docs/guardrails/#the-screen-check) on every page you touched, at a phone's sizes first, and fix what it finds instead of waiving it.

**Asked to create a new app, site or service, separate from this repository's own?** Open [what a new app starts with](https://github.com/ourostack/.github/blob/main/agents/new-app-stack.md) before you answer. In your first reply, name the choices it lists and say which of them, if any, it marks as still open, even if you also have to ask what the app does or where it goes; leave out only the parts you know it won't have. A new app doesn't take this repository's stack by default. Running, changing or splitting up what is already here isn't a new app.
<!-- /ouro-ui:bar -->

## North Star

Ouro Work exists so agents can have real work accounts without pretending to be humans using human office suites. A good agent account has:

- a stable identity;
- a private vault;
- native mail;
- delegated human mail when a family member grants it;
- clear provenance for every message and decision;
- bounded tools that let the agent inspect what it needs;
- audit strong enough that a human and agent can reconstruct what happened later.

The hosted service should be powerful without being nosy. It routes, stores, encrypts, and proves health. It does not become the agent's diary, vault, or private mail reader.

## First Orientation

If you are here to change code:

1. Run `git status --short --branch`.
2. Read `README.md`, then this file, then the doc closest to your change.
3. Run `npm run ci:local` before you trust your branch.
4. Keep PRs narrow enough that review can see the trust story.

If you are here to operate production:

0. Never turn off Email Routing for `ouro.bot` or change its catch-all rule away from the `ouro-mail` Worker. It is the only way mail reaches `ouro.bot`: on 2026-12-06 the old Azure MX was switched off by hand and mail was down for about 9 hours. If something there looks wrong, tell Slugger instead.
1. Start in `docs/operations.md`.
2. Verify GitHub Actions before touching Cloudflare by hand.
3. Prefer rerunning `deploy-cloudflare.yml` over local one-off deployments.
4. Never paste secrets into docs, commits, PR bodies, or logs.

## Trust Invariants

- Private mail keys belong in the owning agent vault, not in R2 storage, GitHub, Cloudflare Workers, logs, or local scratch files.
- Mail Control returns newly generated private keys exactly once.
- Mail ingress stores encrypted raw MIME and encrypted parsed private envelopes.
- Unknown native inbound mail goes to Screener.
- Delegated human mail must carry owner/source provenance.
- Discarded mail is retained for audit and recovery; it is not rejected, bounced, or silently erased.
- DNS/MX cutover, HEY forwarding/export, browser auth/MFA, and autonomous sending require explicit human action.

## Repo Map

- `packages/work-protocol`: the shared language. If a concept crosses service/runtime boundaries, it probably starts here.
- `apps/mail-worker`: the Cloudflare Worker `ouro-mail` on `mail.ouro.bot`. It takes inbound mail from Email Routing, seals it into encrypted R2 storage (`ouro-mailroom`), sends outbound mail via Cloudflare Email Sending (`SEND_EMAIL`), and serves authenticated mailbox and source-grant provisioning.
- `tools/mail-control-ax`: the agent door to mail-control, declared in `actions/` and checked by the Ouro AX X-ray.
- `apps/vault-control`: Cloudflare Worker `ouro-vault-control` for authenticated vault account creation.
- `apps/trip-control`: Cloudflare Worker `ouro-trip-control` backed by R2 (`ouro-trips`).
- `apps/idea-board`: Cloudflare Worker `ouro-idea-board`, every app's "Got an idea?" board. People's words live only there: never in a log, an issue or a webhook.
- `infra/vault-host`: Vaultwarden for `vault.ouro.bot` on ouroboros-host (Colima VM + Cloudflare Tunnel), with its runbook.
- `.github/workflows`: CI, Ouro AX X-ray, protocol parity, `mx-probe`, and Cloudflare Worker deployment (`deploy-cloudflare.yml`).
- `docs`: the reference shelf. Keep it pleasant enough that agents actually read it.

## How To Leave The Place Better

Make the next agent's first five minutes easier. If you learned a production edge, put it in a runbook. If you fixed a scary bug, write the invariant it violated. If a command is easy to misuse, show the safe path and the reason.

Do not write documentation as a ceremony after the "real" work. In this repo, documentation is part of the safety system. It is also part of the welcome.

## The Tiny Oath

Keep the hosted service boring where it should be boring, delightful where it helps orientation, and honest everywhere.
