# Operations

This is the runbook for keeping Ouro Work calm in production. It should read like something you can trust when you are tired: direct commands, clear checks, and enough context to see why the steps matter.

## Services

Ouro Work Substrate runs 100% on Cloudflare (Azure Container Apps, Postgres, ACR, ACS, and Blob Storage are retired):

- `ouro-mail`: the Cloudflare Worker in `apps/mail-worker`, served at `https://mail.ouro.bot`. It receives all inbound mail for `ouro.bot` from Cloudflare Email Routing, stores encrypted mail and the public registry (`registry/mailroom.json`) in Cloudflare R2 bucket `ouro-mailroom`, sends outbound mail through Cloudflare Email Sending (`SEND_EMAIL` binding), and serves authenticated mail control (`POST /v1/mailboxes/ensure`, `POST /v1/mailboxes/rotate-keys`, `POST /v1/outbound/send`, `GET/PUT /v1/blobs`, and `GET /v1/mail/<agent>/messages`, the read door `sense-mail` polls for an agent's newest native mail, still sealed, and its sender decisions; `PUT /v1/mail/<agent>/senders/<address>` with `{"action": "allow" | "discard", "reason"}` lets a sender in or turns one away, and `GET /v1/mail/<agent>/senders/<address>/messages` answers with that sender's waiting mail, oldest first, a page at a time, back to 2026-12-23 23:10 UTC: before then the stored sender was the bounce address, which proves nothing). It reads the public registry fresh from R2 for every message, so a rotated public key takes effect on the next message.
- `ouro-vault-control`: Cloudflare Worker in `apps/vault-control` for authenticated Vaultwarden account creation.
- `ouro-trip-control`: Cloudflare Worker in `apps/trip-control`, backed by Cloudflare R2 bucket `ouro-trips`.
- `ouro-event-relay`: Cloudflare Worker in `apps/event-relay` on `events.ouro.bot`, with one SQLite Durable Object per agent ([contract](event-relay.md)).
- `ouro-idea-board`: Cloudflare Worker in `apps/idea-board` on `ideas.ouro.bot`, with one SQLite Durable Object per app ([contract](idea-board.md)). `GET /health` says it's up, and answers 503 when a board is stuck and couldn't say so in an issue here. It starts `decide-ideas.yml` to answer each idea; a failed run of that says how many it couldn't answer, never what they were.

Current production:

- Cloudflare account: Mendelow Studio (`4b157323bc7b08c0f6b0dc9c23b1e2b1`).
- Inbound MX: Cloudflare Email Routing's MX records for `ouro.bot`. Check them with `dig MX ouro.bot +short` or in the Cloudflare dashboard under the `ouro.bot` zone, Email, Email Routing.
- Outbound mail: Cloudflare Email Sending on `ouro.bot` (DNS-verified via `cf-bounce.ouro.bot`).
- Worker versions: `npx wrangler@4.170.0 deployments list --config apps/mail-worker/wrangler.jsonc` (and the same for `apps/vault-control/wrangler.jsonc` and `apps/trip-control/wrangler.jsonc`).

Email Routing is the only way mail reaches `ouro.bot`. Never turn it off or point its catch-all rule anywhere but the `ouro-mail` Worker: on 2026-12-06 the old Azure MX was switched off by hand and inbound mail was down for about 9 hours.

`mx-probe` runs every 30 minutes with two jobs: `mx` checks that every MX record for `ouro.bot` is Cloudflare's (`*.mx.cloudflare.net`), and `round-trip` sends a real message via `POST https://mail.ouro.bot/v1/outbound/send` (Cloudflare Email Sending, authenticated with `MAIL_CONTROL_ADMIN_TOKEN`) to the throwaway probe mailbox `mailcheck-20261207@ouro.bot` and polls `GET https://mail.ouro.bot/v1/blobs?prefix=message-index/mailcheck-20261207/` for up to 5 minutes until its `message-index/` entry lands in R2 `ouro-mailroom`. Nobody holds that mailbox's private key; its messages are only counted, never read. If `round-trip` fails while `mx` passes, check Email Routing's activity log in the Cloudflare dashboard and `npx wrangler@4.170.0 tail --config apps/mail-worker/wrangler.jsonc`.

`mx-probe` failures reach Slugger through `ouro-v2 doctor --all`: its `mail-mx` infra line reads the newest probe run on `main`, and a launchd job on ouroboros-host (`bot.ouro.doctor`, every 15 minutes, `ouro-v2 doctor --all --probe --fix --tell slugger`) sends Slugger each line that turns red once, with what to check first, then tells him when it clears. The same run checks `vault.ouro.bot` (`vault` and `vault-backup`; see `infra/vault-host/README.md`). The entries, with their fix text, live under `infra` in `~/.ouro-cli/fleet.json`; what was told is in `~/.ouro-cli/doctor-told.json`, and the job's log is `~/.ouro-cli/doctor-scheduled.log`.

## Cloudflare Mail Worker

`apps/mail-worker` is the Cloudflare Worker `ouro-mail` (`apps/mail-worker/wrangler.jsonc`). It runs with pure Cloudflare R2 (`MAIL_R2` -> `ouro-mailroom`) and Cloudflare Email Sending (`SEND_EMAIL`), with zero Azure bindings or vars, and has two doors:

- `email`: Cloudflare Email Routing hands it each message sent to `*@ouro.bot`. It looks the recipient up in the registry, seals the raw MIME and the parsed private envelope with the mailbox's public key, and writes `raw/`, `messages/`, `message-index/` and `candidates/` blobs to R2 `ouro-mailroom`. An unknown recipient gets a permanent `550`. Any storage failure throws, which gives the sender a temporary failure, so they retry and nothing is lost.
- `fetch`: `GET /health`, `POST /v1/mailboxes/ensure`, `POST /v1/mailboxes/rotate-keys`, `POST /v1/outbound/send`, `GET/PUT /v1/blobs`, `GET /v1/mail/<agent>/messages`, `PUT /v1/mail/<agent>/senders/<address>`, and `GET /v1/mail/<agent>/senders/<address>/messages` (bearer token `MAIL_CONTROL_ADMIN_TOKEN`). For an agent with no mailbox, reading its messages answers 200 with an empty list and `problem: "there is no mailbox for <agent>"`, because `ouro connect mail` reads before it makes the mailbox.

The Worker has one secret, and it is not a mail private key:

- `MAIL_CONTROL_ADMIN_TOKEN`: the bearer token used by the harness (`workSubstrate.mailControl` in its vault runtime config) and `mx-probe.yml`.

Deploy from GitHub Actions (`deploy-cloudflare.yml`) or from a machine where `npx wrangler@4.170.0 whoami` shows the Ouro account. Keep secrets in a file outside the repo, never in shell history or a commit:

```bash
npm ci && npm run build
npx wrangler@4.170.0 deploy --config apps/mail-worker/wrangler.jsonc
curl -fsS https://mail.ouro.bot/health
```

Check a change before deploying:

```bash
npx wrangler@4.170.0 deploy --dry-run --outdir "$TMPDIR/mail-worker" --config apps/mail-worker/wrangler.jsonc
node apps/mail-worker/workerd-check/check.mts   # mail sealed in workerd must open in Node
```

Roll back a bad Worker version with `npx wrangler@4.170.0 rollback --config apps/mail-worker/wrangler.jsonc`. Mail that failed during a bad deploy got a temporary failure, so its senders retry on their own.

### Cloudflare access

The `ouro.bot` zone and the Workers live in the Cloudflare account Mendelow Studio (`4b157323bc7b08c0f6b0dc9c23b1e2b1`). Three credentials exist, and they can do different things (checked 2026-12-06 by calling the API and reading status codes):

| Credential | Where | Can | Cannot |
| --- | --- | --- | --- |
| Wrangler OAuth login | `npx wrangler@4.170.0 login` on the operator's Mac | Deploy Workers, custom domains, Email Routing (`email_routing:write`), zone reads | Nothing this repo needs |
| `CLOUDFLARE_API_TOKEN` | GitHub secret for CI Worker deploys | Upload Worker scripts | Zone-wide DNS / Email Routing mutations unless scoped |
| `cloudflare-dns-ouro-bot` | macOS keychain on the ops Mac | Edit `ouro.bot` DNS records | Email Routing, Worker routes or domains |

Use the OAuth login for anything that touches the zone: Email Routing rules, MX, and the `mail.ouro.bot` custom domain. Pin `wrangler@4.170.0` or later. Older wranglers, including the global one Homebrew installs, don't request `email_routing:write`, so their login can't change Email Routing. Run `npx wrangler@4.170.0 whoami` now and then so the login stays warm.

Email Routing for `ouro.bot` sends its catch-all rule to the `ouro-mail` Worker. Changing MX or routing rules is a human-gated DNS action (see Human-Only Gates).

## Daily Confidence Check

Use this when you just need to know whether the house is standing.

1. Check latest GitHub runs:

   ```bash
   gh run list --repo ourostack/ouro-work-substrate --limit 8
   ```

2. Confirm no open PRs are waiting unexpectedly:

   ```bash
   gh pr list --repo ourostack/ouro-work-substrate
   ```

3. Check hosted health:

   ```bash
   curl -fsS https://mail.ouro.bot/health
   curl -fsS https://<vault-control-worker-url>/health
   ```

Healthy means both return `ok: true`, `ouro-mail` reports `"storage": "cloudflare-r2"`, and the Worker's `mailboxes` and `sourceGrants` counts match the agents and grants you expect. Email Routing's activity log in the Cloudflare dashboard shows recent deliveries and rejections without message bodies.

## Secrets And Variables

GitHub repository secrets:

- `MAIL_CONTROL_ADMIN_TOKEN`: used by `.github/workflows/mx-probe.yml` for `POST /v1/outbound/send` and `GET /v1/blobs`.
- `CLOUDFLARE_API_TOKEN`: used by `.github/workflows/deploy-cloudflare.yml` to deploy Workers on `main`. Without it, the workflow fails and nothing is deployed.

Cloudflare Worker secrets (set with `wrangler secret put` on each Worker):

- `ouro-mail`: `MAIL_CONTROL_ADMIN_TOKEN`.
- `ouro-vault-control`: `VAULT_CONTROL_ADMIN_TOKEN`.
- `ouro-trip-control`: `TRIP_CONTROL_ADMIN_TOKEN`. Its value is in Slugger's vault, in the item `ops/ouro/trip-control-admin-token`: the password is JSON, with the token in `secretFields.secret` and the Worker's address in `publicFields.url`.
- `ouro-event-relay`: `EVENTS_ADMIN_TOKEN`. The deploy workflow sets it from the GitHub secret of the same name on every live deploy.

Outbound native-agent mail uses Cloudflare Email Sending via the `SEND_EMAIL` binding on `ouro-mail` (`POST https://mail.ouro.bot/v1/outbound/send`). Because Cloudflare Email Sending authenticates `ouro.bot` at the domain level (SPF/DKIM via `cf-bounce.ouro.bot`), individual `<agent>@ouro.bot` addresses require no per-agent sender-username provisioning.

## Deploy

Changes to `packages/work-protocol/**`, `apps/mail-worker/**`, `apps/vault-control/**`, `apps/trip-control/**`, `apps/event-relay/**`, `apps/idea-board/**`, or `.github/workflows/deploy-cloudflare.yml` on `main` trigger `.github/workflows/deploy-cloudflare.yml`, which deploys:

- `apps/mail-worker/wrangler.jsonc` (`ouro-mail` on `mail.ouro.bot`)
- `apps/vault-control/wrangler.jsonc` (`ouro-vault-control`)
- `apps/trip-control/wrangler.jsonc` (`ouro-trip-control`)
- `apps/event-relay/wrangler.jsonc` (`ouro-event-relay` on `events.ouro.bot`)
- `apps/idea-board/wrangler.jsonc` (`ouro-idea-board` on `ideas.ouro.bot`)

Use manual deployment for intentional redeploys:

```bash
gh workflow run deploy-cloudflare.yml --repo ourostack/ouro-work-substrate
```

Or deploy a single Worker directly from an authenticated operator machine with `npx wrangler@4.170.0 deploy --config <path>`.

Fix `ouro-event-relay` forward; don't roll it back past December 24, 2026. The versions before that delete an event as soon as one Mac has pulled it, and keep only the newest 10,000, so a Mac that is behind would lose the rest.

## DNS Workflow Binding

DNS changes for production mail are run from explicit non-secret workflow binding files. A binding names the `domain`, the provider `driver`, the `credentialItem` path in the owning agent vault, a resource allowlist, desired records, certificate handling, and where to write audit artifacts. It is run config, not a new secret category.

For `ouro.bot`, the binding lives at:

```bash
infra/dns/ouro.bot.binding.json
```

Porkbun is the current `ouro.bot` DNS driver. The referenced vault item is an ordinary vault item / credential with no assumed use. Notes are for humans and agents; code must not parse notes. If the workflow needs machine-readable facts, those facts belong in the binding fields.

Safe DNS work follows this order:

1. `backup`: retrieve current records and write a current-record backup before mutation.
2. `plan`: produce a dry-run diff from current records to desired records, preserving anything outside the resource allowlist.
3. `apply`: make the reviewed allowlisted changes only.
4. `verify`: re-read provider records and public DNS until the expected records appear or propagation is still pending.
5. `certificate`: retrieve the allowlisted TLS certificate bundle and store it in the configured agent vault item without printing private key material.
6. `rollback`: restore allowlisted records from a recorded backup when a change is wrong.

Do not edit records outside the binding allowlist during this workflow. Preserve Microsoft, Google, Cloudflare Email Routing/Sending (`cf-bounce.ouro.bot`), and other third-party verification records unless a later binding intentionally manages them. Artifacts may include record names, types, TTLs, provider ids, and public certificate chains; they must never include provider keys, secret headers, certificate private keys, raw email bodies, or vault unlock material.

The certificate step stores an ordinary workflow-managed vault item named by `certificate.storeItem`; the binding and deploy configuration are still the machine-readable contracts. Do not parse certificate item notes.

## Smoke Test

Run this after a meaningful deployment. Do not skip the encryption/decryption proof when mail code or Worker config changed.

1. Call `GET /health` on `https://mail.ouro.bot/health` and on `ouro-vault-control` / `ouro-trip-control`. Confirm `ouro-mail` reports `"storage": "cloudflare-r2"`.
2. Verify unauthenticated mail control and Vault Control mutations return `401`.
3. Call `POST /v1/mailboxes/ensure` on `https://mail.ouro.bot` with the bearer token.
4. Verify first creation returns private keys, public mailbox/source records, R2 registry/bucket coordinates (`ouro-mailroom`), and that repeated ensure calls return zero new keys while preserving the same public key ids.
5. If ensure reports public key ids that are absent from the owning agent vault, repair through harness setup with `ouro account ensure --rotate-missing-mail-keys ...`. That calls `POST /v1/mailboxes/rotate-keys` only for missing key ids and stores the new one-time private keys. Rotation cannot recover mail already encrypted to a lost private key.
6. Watch the Worker's logs while you send probes:

   ```bash
   npx wrangler@4.170.0 tail --config apps/mail-worker/wrangler.jsonc
   ```

7. Send a real message via `POST https://mail.ouro.bot/v1/outbound/send` (or run `gh workflow run mx-probe.yml --repo ourostack/ouro-work-substrate`) and an external mailbox to a native address. Verify it appears in R2 `ouro-mailroom` as encrypted mail (`raw/`, `messages/`, `message-index/`), decrypts with the private keys in the owning agent vault, and lands in Screener. After a key rotation, verify its envelope key id is one of the key ids now in the vault.
8. Send to the delegated HEY alias and confirm it lands in Imbox with owner/source provenance.
9. Send to an address at `ouro.bot` that is not in the registry and confirm the sender gets a `550 5.1.1 unknown recipient` bounce.
10. Read the logs from step 6. They may include addresses and safe error categories; they must not include raw mail bodies, private MIME payloads, private keys, tokens, provider credentials, or vault unlock material.

If a large legacy delegated import made hosted `mail_recent`, Outlook, or MCP mail reads feel sticky, run:

```bash
ouro mail backfill-indexes --agent <agent>
```

That rebuilds hosted message-index blobs in place without reimporting mail and is safe to rerun. New inbound mail writes its hosted index eagerly; this command is the repair path for older mailboxes.

For Slugger, the expected public addresses are:

- Native: `slugger@ouro.bot`.
- HEY delegated alias: `test.example.owner.slugger@ouro.bot`.

## Mail Recovery

When live mail, delegated HEY forwarding, R2 access, outbound sending, or autonomous-send policy behaves strangely, use [Mail Recovery Runbook](mail-recovery-runbook.md). The repo path is `docs/mail-recovery-runbook.md`. It keeps the failure modes in one place: DNS/MX drift, Email Routing or Worker delivery failure, hosted registry/vault key drift, R2 reader/decryption failure, wrong mailbox provenance, HEY backfill/forwarding issues, outbound send failures, autonomy kill switch, and retained discarded/quarantined recovery.

## Rollback

Roll back any Worker (`ouro-mail`, `ouro-vault-control`, or `ouro-trip-control`) with `wrangler rollback`:

```bash
npx wrangler@4.170.0 rollback --config apps/mail-worker/wrangler.jsonc
```

Senders whose mail failed during a bad `ouro-mail` version got a temporary failure and retry on their own. After rollback, run health checks and a focused smoke test for the affected surface.

## Token Rotation

For `MAIL_CONTROL_ADMIN_TOKEN`:

1. Generate a new high-entropy token.
2. Set it on the Worker; `wrangler` prompts for the value, so it stays out of shell history:

   ```bash
   npx wrangler@4.170.0 secret put MAIL_CONTROL_ADMIN_TOKEN --config apps/mail-worker/wrangler.jsonc
   ```

3. Update the `MAIL_CONTROL_ADMIN_TOKEN` GitHub Actions secret (used by `mx-probe.yml`) and `workSubstrate.mailControl` in the harness's vault runtime config.
4. Confirm the new token works and the old token gets `401`.

For `VAULT_CONTROL_ADMIN_TOKEN`: generate a new token, set it via `npx wrangler@4.170.0 secret put VAULT_CONTROL_ADMIN_TOKEN --config apps/vault-control/wrangler.jsonc`, update callers, then confirm the new token works and the old one is rejected.

For `TRIP_CONTROL_ADMIN_TOKEN`:

1. Look for callers, because the old token stops working at once. The token in `ops/cloudflare/ouro-mail-deploy-token` can read the Worker's request counts from Cloudflare's GraphQL API (`workersInvocationsAdaptive`) and the `ouro-trips` bucket's reads and writes (`r2OperationsAdaptiveGroups`). It can't read the Worker's logs. If you see requests you can't explain, find who sends them before you go on.
2. Generate a new high-entropy token. In the vault item `ops/ouro/trip-control-admin-token`, move the old token to `secretFields.previousSecret` and save the new one in `secretFields.secret`. Read both back before you change the Worker, because Cloudflare never shows a secret's value again.
3. Set it with `npx wrangler@4.170.0 secret put TRIP_CONTROL_ADMIN_TOKEN --config apps/trip-control/wrangler.jsonc`, and update any callers.
4. Send `{"agentId":"made-up-ada"}` to `POST /v1/trips/list`, which writes nothing. The new token gets `200`, and the old one gets `401`. Then remove `previousSecret` from the vault item. If the new token fails, put the old one back on the Worker and in `secretFields.secret`.

## Scaling

All three services (`ouro-mail`, `ouro-vault-control`, `ouro-trip-control`) run on Cloudflare Workers with no replicas to tune: Cloudflare's MX takes SMTP load, and each message or HTTP request runs as its own Worker invocation. If volume grows, watch R2 request volume, Worker CPU time and errors in Workers Logs, and whether sender-policy and Screener flows are keeping up operationally.

## Human-Only Gates

These are not chores for an agent to quietly complete. They require explicit human action:

- Domain/API access enablement and any provider portal confirmation that cannot be completed through the approved workflow.
- HEY export and forwarding setup.
- Browser auth and MFA.
- Changing `ouro.bot` MX records or Email Routing rules, including the catch-all that sends mail to `ouro-mail`.
- Live mail sent from a human-controlled mailbox when a smoke test needs real provider delivery.
- Autonomous sending.

## If Something Feels Weird

Prefer evidence over vibes:

1. Check GitHub run logs (`ci.yml`, `deploy-cloudflare.yml`, `mx-probe.yml`).
2. Check each Worker's `/health`, `wrangler tail`, and Email Routing's activity log.
3. Check R2 records without printing private mail content.
4. Check vault-held private keys on the local agent side.

Leave a note in the docs when you discover a new production edge. The next agent should not have to meet the same sharp corner by surprise.
