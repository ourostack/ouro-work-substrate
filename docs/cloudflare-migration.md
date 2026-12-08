# Cloudflare migration and cutover runbook

This runbook moves Ouro Work Substrate off Azure onto Cloudflare Workers, R2, Email Sending, and Containers/Tunnel without disrupting live `ouro.bot` mail or `vault.ouro.bot`.

## What replaces each Azure service

| Azure resource | Cloudflare replacement | Config path |
| --- | --- | --- |
| Azure Blob Storage (`mailroom`) | Cloudflare R2 bucket `ouro-mailroom` (`r2BlobContainer` + `dualReadBlobContainer`) | `apps/mail-worker/wrangler.cloudflare.jsonc` |
| Azure Communication Services outbound mail | Cloudflare Email Sending (`SEND_EMAIL` binding or REST API, `POST /v1/outbound/send`) | `apps/mail-worker/src/cloudflare-email.ts` |
| `ouro-prod-vault-control` Container App | Cloudflare Worker `ouro-vault-control` | `apps/vault-control/wrangler.jsonc` |
| `ouro-prod-trip-control` Container App + Blob | Cloudflare Worker `ouro-trip-control` + R2 bucket `ouro-trips` | `apps/trip-control/wrangler.jsonc` |
| `ouro-vault` Container App + Azure Postgres | Cloudflare Container `ouro-vault` + external Postgres, or Mac mini + Cloudflare Tunnel | `infra/cloudflare/vault-container/` or `infra/cloudflare/vault-mini-tunnel/` |

## Step 1: Verify Cloudflare Workers before flipping traffic

Deploy the Cloudflare-native Workers on `workers.dev` and confirm each answers `/health`:

```bash
wrangler deploy --config apps/mail-worker/wrangler.cloudflare.jsonc
wrangler deploy --config apps/vault-control/wrangler.jsonc
wrangler deploy --config apps/trip-control/wrangler.jsonc
```

## Step 2: Sync `mailroom` from Azure Blob Storage to R2

Never turn off Azure Blob Storage before every encrypted mail blob and `registry/mailroom.json` exists in `ouro-mailroom`.

1. Copy all blobs (`registry/`, `raw/`, `messages/`, `message-index/`, `candidates/`, `outbound/`) from Azure Storage account `ouroprodpe5nvwd7rt3r4` container `mailroom` into R2 bucket `ouro-mailroom` (either with `rclone copy` or by reading from Azure and calling `PUT /v1/blobs/<key>` on `ouro-mail-cf`).
2. Switch `ouro-mail` to `MAIL_STORAGE_BACKEND=r2-dual` with `MAIL_R2` bound to `ouro-mailroom`. New mail and registry writes land in R2 while any straggling read falls back to Azure Blob Storage.
3. Verify `curl -fsS https://mail.ouro.bot/health` shows `"storage":"cloudflare-r2"` and expected `mailboxes`/`sourceGrants` counts, and confirm the harness reads new inbound mail.
4. Switch `ouro-mail` to `MAIL_STORAGE_BACKEND=r2` and drop the `AZURE_*` vars and `AZURE_CLIENT_SECRET`.

## Step 3: Cut outbound mail from ACS to Cloudflare Email Sending

1. Enable Email Sending on `ouro.bot` and apply the returned DKIM/SPF records alongside existing records:

```bash
wrangler email sending enable ouro.bot
wrangler email sending dns ouro.bot
```

2. Add a `send_email` binding named `SEND_EMAIL` to `apps/mail-worker/wrangler.jsonc` and redeploy `ouro-mail`.
3. Send a test message through `POST https://mail.ouro.bot/v1/outbound/send` (with `MAIL_CONTROL_ADMIN_TOKEN`) and confirm delivery before removing ACS from the harness runtime config.

## Step 4: Cut `vault.ouro.bot` off Azure

A verified Vaultwarden backup already exists on `aris-mac-mini` at `~/ouro-vault-backups/` (`vault-pg-20261116-2014.dump` and `share-20261116/rsa_key.pem`, mode 700). Take a fresh `pg_dump -Fc` from the Azure Postgres server right before cutover so no recent cipher edits are lost.

- **Option A (Cloudflare Container + external Postgres):** restore the fresh `pg_dump` into Neon or Supabase free-tier Postgres, set `DATABASE_URL`, `ADMIN_TOKEN`, and `RSA_KEY_PEM` via `wrangler secret put --config infra/cloudflare/vault-container/wrangler.jsonc`, deploy `ouro-vault`, confirm `/alive` returns 200 and an existing Bitwarden client unlocks and decrypts ciphers, then point `vault.ouro.bot` to the Worker custom domain.
- **Option B (Mac mini + Cloudflare Tunnel):** copy `rsa_key.pem` to `infra/cloudflare/vault-mini-tunnel/data/rsa_key.pem` (mode 600), bring up `docker compose up -d` on `aris-mac-mini`, restore the fresh `pg_dump` into `vault-db`, verify `http://127.0.0.1:8222/alive` and cipher unlock, then point `vault.ouro.bot` to the Cloudflare Tunnel hostname.

## Step 5: Delete Azure resources after a 7-day bake

Keep Azure resources read-only/stopped for 7 days after every cutover is verified. Once `mx-probe`, live mail receive/send, vault unlock, and `vault-control` have run cleanly on Cloudflare for a week:

1. Retire `.github/workflows/deploy-azure.yml` and delete Azure Container Apps (`ouro-prod-vault-control`, `ouro-vault`, `ouro-prod-friends-relay`), both Burstable B1ms Postgres servers, ACR registries, ACS, Event Grid, and the Azure Storage account inside `rg-ouro-work-substrate`.
2. Keep or retire Entra External ID directories separately (they are not inside `rg-ouro-work-substrate` and cost pennies per month when unused).
