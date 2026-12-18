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
| `ouro-vault` Container App + Azure Postgres | Vaultwarden + Postgres on ouroboros-host behind Cloudflare Tunnel `ouro-vault` | `infra/vault-host/` |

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

## Step 4: Cut `vault.ouro.bot` off Azure (Completed)

Vaultwarden moved to ouroboros-host behind Cloudflare Tunnel `ouro-vault` on 2026-12-10. The host, its runbook and its history are in `infra/vault-host/README.md`.

## Step 5: Azure retirement (Completed)

1. `.github/workflows/deploy-azure.yml` and its Azure-only auto-deploy scripts/tests have been deleted.
2. Azure Container Apps (`ouro-prod-vault-control`, `ouro-vault`, `ouro-prod-friends-relay`), Postgres servers, ACR registries, Load Balancer, and VNet have been deleted.
3. `.github/workflows/deploy-cloudflare.yml` deploys `ouro-mail`, `ouro-vault-control`, and `ouro-trip-control` from `main`.
