# Operations

This is the runbook for keeping Ouro Work calm in production. It should read like something you can trust when you are tired: direct commands, clear checks, and enough context to see why the steps matter.

## Services

- `ouro-mail`: the Cloudflare Worker in `apps/mail-worker`. It receives all inbound mail for `ouro.bot` from Cloudflare Email Routing and serves mail control (mailbox ensure, key rotation, ACS delivery reports). It reads the public registry fresh from Blob Storage for every message, so a rotated public key takes effect on the next message.
- `vault-control`: authenticated Vaultwarden account creation control plane, on Azure Container Apps.

Current production:

- Resource group: `rg-ouro-work-substrate`.
- Environment: `prod`.
- Region: `eastus2`.
- Inbound MX: Cloudflare Email Routing's MX records for `ouro.bot`. Check them with `dig MX ouro.bot +short` or in the Cloudflare dashboard under the `ouro.bot` zone, Email, Email Routing.
- Mail Worker versions: `npx wrangler@4.156.2 deployments list --config apps/mail-worker/wrangler.jsonc`.
- Vault Control revision: `az containerapp revision list --resource-group rg-ouro-work-substrate --name ouro-prod-vault-control`.

Email Routing is the only way mail reaches `ouro.bot`. Never turn it off or point its catch-all rule anywhere but the `ouro-mail` Worker: on 2026-12-06 the old Azure MX was switched off by hand and inbound mail was down for about 9 hours.

`mx-probe` runs every 30 minutes with two jobs: `mx` checks that every MX record for `ouro.bot` is Cloudflare's (`*.mx.cloudflare.net`), and `round-trip` sends a real message through Azure Communication Services to the throwaway probe mailbox `mailcheck-20261207@ouro.bot` and waits up to 5 minutes for its `message-index/` entry in the `mailroom` container. Nobody holds that mailbox's private key; its messages are only counted, never read. If `round-trip` fails while `mx` passes, check Email Routing's activity log in the Cloudflare dashboard and `npx wrangler@4.156.2 tail ouro-mail`.

`mx-probe` failures reach Slugger: `tools/mx-probe-alert/alert.mts`, a launchd job on ouroboros-host, checks the newest probe run every 10 minutes and calls Slugger's `report_blocker` once per failing streak (dedupe key `mx1-probe-failing`), then tells him when a probe passes again. Install it with `OURO_FRIEND_ID=<id> node tools/mx-probe-alert/alert.mts install`; its log is in `~/Library/Application Support/ouro-mx-probe-alert/alert.log`.

## Cloudflare Mail Worker

`apps/mail-worker` is the Cloudflare Worker `ouro-mail`. It replaced the two Azure Container Apps that used to do this job (an SMTP server and an HTTP control plane) with one Worker that has two doors:

- `email`: Cloudflare Email Routing hands it each message sent to `*@ouro.bot`. It looks the recipient up in the registry, seals the raw MIME and the parsed private envelope with the mailbox's public key, and writes `raw/`, `messages/`, `message-index/` and `candidates/` blobs to the same `mailroom` container the harness already reads. An unknown recipient gets a permanent `550`. Any storage failure throws, which gives the sender a temporary failure, so they retry and nothing is lost.
- `fetch`: `GET /health`, `POST /v1/mailboxes/ensure` and `POST /v1/mailboxes/rotate-keys` (bearer token, same request and response as the old mail-control), and `POST /v1/outbound/events/azure-communication-services`, where Event Grid posts ACS delivery reports that update the harness's `outbound/<id>.json` records.

Storage stays in Azure Blob, so the harness and its vault keys need no change. The Worker signs in to Azure as the `ouro-mail-worker` app registration (client id in `apps/mail-worker/wrangler.jsonc`). Its access is declared in `infra/azure/mail-worker-access.bicep`: Storage Blob Data Contributor on `mailroom`, and Contributor on the ACS `ouro.bot` email domain so it can add sender usernames.

The Worker has two secrets, and neither is a mail private key:

- `AZURE_CLIENT_SECRET`: the `ouro-mail-worker` client secret.
- `MAIL_CONTROL_ADMIN_TOKEN`: the bearer token the harness sends as `workSubstrate.mailControl` in its vault runtime config.

Deploy from a machine where `npx wrangler@4.156.2 whoami` shows the Ouro account. Keep the secrets in a file outside the repo, never in the shell history or a commit:

```bash
npm ci && npm run build
npx wrangler@4.156.2 deploy --config apps/mail-worker/wrangler.jsonc --secrets-file /path/outside/repo/mail-worker-secrets.json
curl -fsS https://mail.ouro.bot/health
```

Check a change before deploying:

```bash
npx wrangler@4.156.2 deploy --dry-run --outdir "$TMPDIR/mail-worker" --config apps/mail-worker/wrangler.jsonc
node apps/mail-worker/workerd-check/check.mts   # mail sealed in workerd must open in Node
```

Rotate the Azure client secret with `az ad app credential reset --id <client id> --append --display-name <name> --years 2`, redeploy with the new value, then delete the old credential with `az ad app credential delete`.

Roll back a bad Worker version with `npx wrangler@4.156.2 rollback --config apps/mail-worker/wrangler.jsonc`. Mail that failed during a bad deploy got a temporary failure, so its senders retry on their own.

### Cloudflare access

The `ouro.bot` zone and the Worker live in the Cloudflare account Mendelow Studio (`4b157323bc7b08c0f6b0dc9c23b1e2b1`). Three credentials exist, and they can do different things (checked 2026-12-06 by calling the API and reading status codes):

| Credential | Where | Can | Cannot |
| --- | --- | --- | --- |
| Wrangler OAuth login | `npx wrangler@4.156.2 login` on the operator's Mac | Deploy Workers, custom domains, Email Routing (`email_routing:write`), zone reads | Nothing this repo needs |
| `CLOUDFLARE_API_TOKEN` | GitHub secret on `ourostack/ouro-apps-site` and `ourostack/ouroboros-website` | Upload Worker scripts | Anything on the `ouro.bot` zone: DNS, Email Routing, Worker custom domains, minting tokens |
| `cloudflare-dns-ouro-bot` | macOS keychain on the ops Mac | Edit `ouro.bot` DNS records | Email Routing, Worker routes or domains |

Use the OAuth login for anything that touches the zone: Email Routing rules, MX, and the `mail.ouro.bot` custom domain. Pin `wrangler@4.156.2` or later. Older wranglers, including the global one Homebrew installs, don't request `email_routing:write`, so their login can't change Email Routing. Run `npx wrangler@4.156.2 whoami` now and then so the login stays warm. The previous one expired unused in May 2026, and reviving it needed the operator's click on Cloudflare's consent page.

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
   curl -fsS "$(gh variable get MAIL_WORKER_URL --repo ourostack/ouro-work-substrate)/health"
   curl -fsS https://<vault-control-fqdn>/health
   ```

Healthy means both return `ok: true`, and the Worker's `mailboxes` and `sourceGrants` counts match the agents and grants you expect. Email Routing's activity log in the Cloudflare dashboard shows recent deliveries and rejections without message bodies.

## Secrets And Variables

GitHub repository secrets:

- `VAULT_CONTROL_ADMIN_TOKEN`

The mail Worker's secrets (`AZURE_CLIENT_SECRET`, `MAIL_CONTROL_ADMIN_TOKEN`) live in Cloudflare, not GitHub; see Cloudflare Mail Worker above.

GitHub repository variables:

- `AZURE_CLIENT_ID`
- `AZURE_TENANT_ID`
- `AZURE_SUBSCRIPTION_ID`
- `AZURE_RESOURCE_GROUP`
- `AZURE_LOCATION`
- `AZURE_ENVIRONMENT_NAME`
- `MAIL_WORKER_URL`: the Worker's base URL, `https://mail.ouro.bot`, with no trailing slash. The deploy fails without it, because Bicep points the Event Grid delivery subscription at `$MAIL_WORKER_URL/v1/outbound/events/azure-communication-services`.

Outbound native-agent mail uses Azure Communication Services Email. The Bicep deploy owns the Email Communication Service and Communication Services resource. The CustomerManaged `ouro.bot` email domain is created on first deploy, then the deploy lane treats an existing ACS custom domain as an existing resource on later deploys so Azure keeps its verification state instead of resetting it. The Event Grid delivery subscription is created by the deploy workflow's Bicep deployment (`infra/azure/main.bicep`) and posts to the mail Worker. The domain starts unlinked until the DNS verification records are applied and verified. The deploy workflow reads the current domain verification state and links the domain only after Domain, SPF, DKIM, and DKIM2 are all `Verified`; it preserves the linked domain once verification is complete instead of resetting it to empty on later deploys.

Domain verification is not enough to send as `slugger@ouro.bot` or another native agent address. ACS also requires a `senderUsernames/<local-part>` child resource on the custom domain. The mail Worker provisions that sender username idempotently before it returns mailbox-ensure success, using the `ouro-mail-worker` app registration's Contributor role on the ACS email domain (`infra/azure/mail-worker-access.bicep`). If a live send ever fails with `Invalid email sender username`, rerun `POST /v1/mailboxes/ensure` or `ouro connect mail` so the Worker can repair the missing sender username, and check that role assignment if it still fails.

The deploy workflow first checks `Microsoft.Communication` and `Microsoft.EventGrid`, then requests registration only when one is still unregistered. That keeps normal resource-group-scoped deploys from failing after the providers are already enabled. The deploy identity only needs subscription-level register permission when a provider is still unregistered. If a provider genuinely is not registered and the workflow cannot register it, use an account with subscription-level rights once, then rerun the workflow.

The ACS access key is not a harness-managed `ouro connect` credential. Store it as an ordinary Slugger vault item, then reference that item from `mailroom.outbound` in runtime config:

```json
{
  "transport": "azure-communication-services",
  "endpoint": "https://ouro-prod-communication.communication.azure.com",
  "senderAddress": "slugger@ouro.bot",
  "credentialItem": "ops/mail/azure-communication-services/ouro.bot",
  "credentialFields": {
    "accessKey": "primaryAccessKey"
  }
}
```

The credential item may have freeform notes for agent/human orientation, but code must read only the explicit `credentialItem` and `credentialFields` binding.

Bootstrap or repair Azure OIDC, repo variables, and resource-group role assignments with:

```bash
scripts/bootstrap-azure-github-oidc.sh ourostack/ouro-work-substrate rg-ouro-work-substrate eastus2 prod
```

That script creates both accepted GitHub OIDC subjects:

- `repo:ourostack/ouro-work-substrate:ref:refs/heads/main`
- `repo:ourostack/ouro-work-substrate:environment:prod`

The second one matters because the deploy workflow uses the `prod` GitHub Environment.

## Deploy

The mail Worker is deployed by hand with `wrangler`, as shown in Cloudflare Mail Worker above. GitHub Actions does not deploy it; CI only checks that it bundles.

Azure runtime, infrastructure, and workflow changes merged to `main` deploy automatically after the `CI` workflow completes successfully. The deploy workflow checks the commit-tagged `vault-control` image currently running in Azure and compares that deployed SHA with the exact CI-tested commit. It deploys if runtime, infrastructure, or workflow files changed anywhere in that range, or if the current deployed image cannot be inspected. It skips Azure only when the current deployed image is an ancestor of the tested commit and all changes since that image are documentation-only.

When deployment is needed, the workflow checks out the exact CI-tested commit, builds the vault-control image, pushes it to ACR with that commit SHA as the tag, and applies `infra/azure/main.bicep`: Storage, ACS, the Event Grid subscription, the Container Apps, and the mail Worker's role assignments.

Use manual deployment for intentional redeploys or token rotation:

```bash
gh workflow run deploy-azure.yml --repo ourostack/ouro-work-substrate
```

The deployment is serialized per environment so only one production rollout runs at a time. Prefer this workflow over local one-off deploys; the workflow is the paved path.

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

For `ouro.bot`, the binding intentionally manages sibling apex `TXT` records for ACS domain ownership plus SPF, while preserving unrelated TXT siblings such as Google verification and older Microsoft verification records. The same binding also carries the ACS `selector1-azurecomm-prod-net._domainkey` and `selector2-azurecomm-prod-net._domainkey` `CNAME` records needed for DKIM/DKIM2 sender authentication.

Do not edit records outside the binding allowlist during this workflow. Preserve Microsoft, Google, and other third-party verification records unless a later binding intentionally manages them. Artifacts may include record names, types, TTLs, provider ids, and public certificate chains; they must never include provider keys, secret headers, certificate private keys, raw email bodies, or vault unlock material.

The certificate step stores an ordinary workflow-managed vault item named by `certificate.storeItem`; the binding and deploy configuration are still the machine-readable contracts. Do not parse certificate item notes.

## Smoke Test

Run this after a meaningful deployment. Do not skip the encryption/decryption proof when mail code or infra changed.

1. Call `GET /health` on the Worker (`$MAIL_WORKER_URL/health`) and on Vault Control.
2. Verify unauthenticated mail control and Vault Control mutations return `401`.
3. Call `POST /v1/mailboxes/ensure` on the Worker with the bearer token.
4. Verify first creation returns private keys, public mailbox/source records, hosted registry/Blob coordinates, and that repeated ensure calls return zero new keys while preserving the same public key ids.
5. Verify ensure also provisions the native ACS sender username for the mailbox local-part before it reports success. A later `Invalid email sender username` send failure means this step or its ARM role assignment drifted.
6. If ensure reports public key ids that are absent from the owning agent vault, repair through harness setup with `ouro account ensure --rotate-missing-mail-keys ...`. That calls `POST /v1/mailboxes/rotate-keys` only for missing key ids and stores the new one-time private keys. Rotation cannot recover mail already encrypted to a lost private key.
7. Watch the Worker's logs while you send probes:

   ```bash
   npx wrangler@4.156.2 tail --config apps/mail-worker/wrangler.jsonc
   ```

8. Send a real message from an external mailbox to a native address. Verify it appears in Blob Storage as encrypted mail (`raw/`, `messages/`, `message-index/`), decrypts with the private keys in the owning agent vault, and lands in Screener. After a key rotation, verify its envelope key id is one of the key ids now in the vault.
9. Send to the delegated HEY alias and confirm it lands in Imbox with owner/source provenance.
10. Send to an address at `ouro.bot` that is not in the registry and confirm the sender gets a `550 5.1.1 unknown recipient` bounce.
11. Read the logs from step 7. They may include addresses and safe error categories; they must not include raw mail bodies, private MIME payloads, private keys, tokens, provider credentials, or vault unlock material.

If a large legacy delegated import made hosted `mail_recent`, Outlook, or MCP mail reads feel sticky, run:

```bash
ouro mail backfill-indexes --agent <agent>
```

That rebuilds hosted message-index blobs in place without reimporting mail and is safe to rerun. New inbound mail writes its hosted index eagerly; this command is the repair path for older mailboxes.

For Slugger, the expected public addresses are:

- Native: `slugger@ouro.bot`.
- HEY delegated alias: `test.example.owner.slugger@ouro.bot`.

## Mail Recovery

When live mail, delegated HEY forwarding, Blob access, delivery events, or autonomous-send policy behaves strangely, use [Mail Recovery Runbook](mail-recovery-runbook.md). The repo path is `docs/mail-recovery-runbook.md`. It keeps the failure modes in one place: DNS/MX drift, Email Routing or Worker delivery failure, hosted registry/vault key drift, Blob reader/decryption failure, wrong mailbox provenance, HEY backfill/forwarding issues, delivery event gaps, autonomy kill switch, and retained discarded/quarantined recovery.

For outbound event recovery, check the Event Grid subscription named by the deploy output `outboundDeliveryEventSubscriptionName`. Delivery reports post to the mail Worker at `/v1/outbound/events/azure-communication-services`; the Worker answers Event Grid subscription handshakes and reconciles body-safe ACS delivery events into Blob-backed outbound records under `outbound/*.json`. If an event arrives before the matching outbound record is visible, the Worker stores it under `outbound-events/unmatched/` for audit instead of logging message bodies. If the subscription points at the wrong URL, fix the `MAIL_WORKER_URL` repository variable and rerun `Deploy Azure`.

## Rollback

Roll back the mail Worker with `npx wrangler@4.156.2 rollback --config apps/mail-worker/wrangler.jsonc`. Senders whose mail failed during a bad version got a temporary failure and retry on their own.

Container Apps keep revisions. If an Azure deploy is bad, move traffic back to a known-good revision:

```bash
az containerapp revision list --resource-group <rg> --name <app>
az containerapp ingress traffic set --resource-group <rg> --name <app> --revision-weight <known-good>=100
```

Keep previous image tags available in ACR until the newer deployment is proven. After rollback, run health checks and a focused smoke test for the affected surface.

## Token Rotation

For `MAIL_CONTROL_ADMIN_TOKEN`:

1. Generate a new high-entropy token.
2. Set it on the Worker; `wrangler` prompts for the value, so it stays out of shell history:

   ```bash
   npx wrangler@4.156.2 secret put MAIL_CONTROL_ADMIN_TOKEN --config apps/mail-worker/wrangler.jsonc
   ```

3. Update `workSubstrate.mailControl` in the harness's vault runtime config.
4. Confirm the new token works and the old token gets `401`.

For `VAULT_CONTROL_ADMIN_TOKEN`: generate a new token, update the GitHub secret, rerun `Deploy Azure`, then confirm the new token works and the old one is rejected. Vault Control reads its token file at request time, so a rotated mounted secret does not depend on stale process memory.

For `AZURE_CLIENT_SECRET`, see Cloudflare Mail Worker above.

## Scaling

The mail Worker has no replicas to tune: Cloudflare's MX takes the SMTP load, and each message and each control request runs as its own Worker invocation. If volume grows, watch Blob Storage request volume, Worker CPU time and errors in Workers Logs, and whether sender-policy and Screener flows are keeping up operationally.

Vault Control runs with `minReplicas=1`, `maxReplicas=2`. It is an authenticated, low-volume API; scale it only after measuring setup traffic.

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

1. Check GitHub run logs.
2. Check the Worker's `/health`, `wrangler tail`, and Email Routing's activity log; check Vault Control's Container App health.
3. Check latest deployment outputs.
4. If Azure skipped unexpectedly, compare the current `vault-control` image tag with the CI-tested commit and inspect the `Auto deploy decision` summary. A docs-only head commit is not enough reason to skip; only the full range since the deployed image may be docs-only.
5. Check Blob records without printing private mail content.
6. Check vault-held private keys on the local agent side.

Leave a note in the docs when you discover a new production edge. The next agent should not have to meet the same sharp corner by surprise.
