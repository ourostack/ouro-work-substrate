# Cloudflare migration and cutover runbook

**Status: Completed (2026-12-10).** Ouro Work Substrate now runs 100% on Cloudflare. All 261,101 live `mailroom` blobs were migrated into Cloudflare R2 bucket `ouro-mailroom`, Cloudflare Email Sending is enabled and DNS-verified (`cf-bounce.ouro.bot`) on `ouro.bot`, production `ouro-mail` (`apps/mail-worker/wrangler.jsonc`) uses pure R2 + `SEND_EMAIL` with zero Azure bindings, `.github/workflows/deploy-azure.yml` is retired, `.github/workflows/mx-probe.yml` probes exclusively through `https://mail.ouro.bot`, and all Azure Container Apps, Postgres servers, ACR, Load Balancer, and VNet are deleted.

This runbook remains as the migration record and service map.

## What replaced each Azure service

| Retired Azure resource | Cloudflare replacement | Config path |
| --- | --- | --- |
| Azure Blob Storage (`mailroom`) | Cloudflare R2 bucket `ouro-mailroom` (`r2BlobContainer`) | `apps/mail-worker/wrangler.jsonc` |
| Azure Communication Services outbound mail | Cloudflare Email Sending (`SEND_EMAIL` binding, `POST /v1/outbound/send`) | `apps/mail-worker/src/cloudflare-email.ts` |
| `ouro-prod-vault-control` Container App | Cloudflare Worker `ouro-vault-control` | `apps/vault-control/wrangler.jsonc` |
| `ouro-prod-trip-control` Container App + Blob | Cloudflare Worker `ouro-trip-control` + R2 bucket `ouro-trips` | `apps/trip-control/wrangler.jsonc` |
| `ouro-vault` Container App + Azure Postgres | Cloudflare Container `ouro-vault` + external Postgres, or Mac mini + Cloudflare Tunnel | `infra/cloudflare/vault-container/` or `infra/cloudflare/vault-mini-tunnel/` |

## Step 1: Verify Cloudflare Workers before flipping traffic

Deploy the Cloudflare-native Workers and confirm each answers `/health`:

```bash
wrangler deploy --config apps/mail-worker/wrangler.jsonc
wrangler deploy --config apps/vault-control/wrangler.jsonc
wrangler deploy --config apps/trip-control/wrangler.jsonc
```

## Step 2: Sync `mailroom` from Azure Blob Storage to R2 (Completed)

All 261,101 blobs (`registry/`, `raw/`, `messages/`, `message-index/`, `candidates/`, `outbound/`) were migrated from Azure Storage account `ouroprodpe5nvwd7rt3r4` container `mailroom` into R2 bucket `ouro-mailroom`. Production `apps/mail-worker/wrangler.jsonc` now binds `MAIL_R2` (`ouro-mailroom`) with `MAIL_STORAGE_BACKEND="r2"` and zero `AZURE_*` or `ACS_*` vars.

## Step 3: Cut outbound mail from ACS to Cloudflare Email Sending (Completed)

1. Email Sending is enabled and DNS-verified (`cf-bounce.ouro.bot`) on `ouro.bot`.
2. Both `apps/mail-worker/wrangler.jsonc` and staging `apps/mail-worker/wrangler.cloudflare.jsonc` bind `send_email: [{ "name": "SEND_EMAIL" }]`.
3. Outbound mail sends through `POST https://mail.ouro.bot/v1/outbound/send` (authenticated with `MAIL_CONTROL_ADMIN_TOKEN`), and `.github/workflows/mx-probe.yml` exercises full send-and-receive round-trips every 30 minutes.

## Step 4: Cut `vault.ouro.bot` off Azure

A verified Vaultwarden backup exists on `aris-mac-mini` at `~/ouro-vault-backups/` (`vault-pg-20261116-2014.dump` and `share-20261116/rsa_key.pem`, mode 700).

- **Option A (Cloudflare Container + external Postgres):** restore the `pg_dump` into Neon or Supabase Postgres, set `DATABASE_URL`, `ADMIN_TOKEN`, and `RSA_KEY_PEM` via `wrangler secret put --config infra/cloudflare/vault-container/wrangler.jsonc`, deploy `ouro-vault`, confirm `/alive` returns 200 and an existing Bitwarden client unlocks and decrypts ciphers, then point `vault.ouro.bot` to the Worker custom domain.
- **Option B (Mac mini + Cloudflare Tunnel):** copy `rsa_key.pem` to `infra/cloudflare/vault-mini-tunnel/data/rsa_key.pem` (mode 600), bring up `docker compose up -d` on `aris-mac-mini`, restore the `pg_dump` into `vault-db`, verify `http://127.0.0.1:8222/alive` and cipher unlock, then point `vault.ouro.bot` to the Cloudflare Tunnel hostname.

## Step 5: Azure retirement (Completed)

1. `.github/workflows/deploy-azure.yml` and its Azure-only auto-deploy scripts/tests have been deleted.
2. Azure Container Apps (`ouro-prod-vault-control`, `ouro-vault`, `ouro-prod-friends-relay`), Postgres servers, ACR registries, Load Balancer, and VNet have been deleted.
3. `.github/workflows/deploy-cloudflare.yml` deploys `ouro-mail`, `ouro-vault-control`, and `ouro-trip-control` from `main`.
