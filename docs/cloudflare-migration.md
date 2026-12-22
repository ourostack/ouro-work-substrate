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
| `ouro-prod-friends-relay` Container App + Azure Postgres | Cloudflare Worker `ouro-friends-relay` + D1 | [`ourostack/friends-relay`](https://github.com/ourostack/friends-relay) `wrangler.jsonc` |
| `ouro-vault` Container App + Azure Postgres | Vaultwarden + Postgres on ouroboros-host behind Cloudflare Tunnel `ouro-vault` | `infra/vault-host/` |

## Sync `mailroom` from Azure Blob Storage to R2 (Completed)

All 261,101 blobs (`registry/`, `raw/`, `messages/`, `message-index/`, `candidates/`, `outbound/`) were migrated from Azure Storage account `ouroprodpe5nvwd7rt3r4` container `mailroom` into R2 bucket `ouro-mailroom`. Production `apps/mail-worker/wrangler.jsonc` now binds `MAIL_R2` (`ouro-mailroom`), with zero `AZURE_*` or `ACS_*` vars.

## Cut outbound mail from ACS to Cloudflare Email Sending (Completed)

1. Email Sending is enabled and DNS-verified (`cf-bounce.ouro.bot`) on `ouro.bot`.
2. Both `apps/mail-worker/wrangler.jsonc` and staging `apps/mail-worker/wrangler.cloudflare.jsonc` bind `send_email: [{ "name": "SEND_EMAIL" }]`.
3. Outbound mail sends through `POST https://mail.ouro.bot/v1/outbound/send` (authenticated with `MAIL_CONTROL_ADMIN_TOKEN`), and `.github/workflows/mx-probe.yml` exercises full send-and-receive round-trips every 30 minutes.

## Cut `vault.ouro.bot` off Azure (Completed)

Vaultwarden moved to ouroboros-host behind Cloudflare Tunnel `ouro-vault` on 2026-12-10. The host, its runbook and its history are in `infra/vault-host/README.md`.

## Azure retirement (Completed)

1. `.github/workflows/deploy-azure.yml` and its Azure-only auto-deploy scripts/tests have been deleted.
2. Azure Container Apps (`ouro-prod-vault-control`, `ouro-vault`, `ouro-prod-friends-relay`), Postgres servers, ACR registries, Load Balancer, and VNet have been deleted.
3. `.github/workflows/deploy-cloudflare.yml` deploys `ouro-mail`, `ouro-vault-control`, and `ouro-trip-control` from `main`.
4. What Azure still holds is identity, not hosting: `rg-ouro-identity` (Entra External ID, its key vault and account tables), `rg-ouro-teams` (the Teams bot registration) and `rg-tandem-signing`. Leave those there. Azure spend went from $4.64 on 2026-12-10 to under one cent on most days since 2026-12-12 (Cost Management, read 2026-12-22).
