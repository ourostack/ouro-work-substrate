# Deployment Story

This repository is the hosted service home for Ouro Work. It does not replace the local Ouroboros harness runtime; it gives that runtime a clean, deployable service boundary for mail, vault, and future work surfaces.

This doc is the record of how the deploy story changed. Keep it honest. A future agent should be able to tell what is proven, what is gated, and what is merely imagined.

## Current State

- Hosted service code lives here: shared protocol, the Cloudflare mail Worker, Vault Control, the vault-control Dockerfile, and Azure infra.
- The Ouroboros harness still owns local setup commands, the Mail sense, bounded mail tools, local development stores, and Ouro Mailbox.
- Inbound mail for `ouro.bot` arrives through Cloudflare Email Routing (Cloudflare's MX records, SMTP, and TLS) and the `ouro-mail` Worker, which also serves mail control. The Worker is deployed by hand with `wrangler`.
- Storage, the public registry, ACS outbound mail, and Vault Control stay on Azure. Azure runtime, infrastructure, and workflow changes on `main` deploy automatically after green CI through GitHub OIDC. The skip decision compares the commit-tagged vault-control image running in Azure with the CI-tested commit, so docs-only changes skip Azure rollout only when the whole range since the deployed image is documentation-only.
- Autonomous sending is not enabled.

## What CI Must Prove

The `CI` workflow runs on PRs and pushes to `main`:

- `npm ci`
- `npm test`
- `az bicep build --file infra/azure/main.bicep`
- `az bicep build --file infra/azure/registry.bicep`
- Docker build for `apps/vault-control`
- `wrangler deploy --dry-run` for `apps/mail-worker`, and `apps/mail-worker/workerd-check/check.mts`, which proves mail sealed in workerd opens in Node

Those checks are intentionally boring: the hosted service should always be buildable before anyone thinks about Slugger live mail.

## How We Got Here

1. **Local and CI proof.** Protocol behavior tested, Azure infra compiled, images built in CI. Continuously enforced.
2. **Azure proof deployment.** Live proof of native `slugger@ouro.bot` mail to Screener, delegated `test.example.owner.slugger@ouro.bot` mail to Imbox, encrypted Blob storage, and decryption with the one-time private key from mail control.
3. **Azure SMTP edge.** Inbound mail ran on an Azure Container App behind a self-managed MX with its own STARTTLS certificate.
4. **Deploy automation.** Deploy after green CI from the exact tested commit, with Azure OIDC, commit-tagged images, serialized environments, and range-aware docs-only skips.
5. **Cloudflare mail Worker.** Inbound mail and mail control moved to one Cloudflare Worker writing the same Blob layout, so the harness and its vault keys needed no change. The Azure SMTP and control apps and their certificate secrets were deleted. `mx-probe` now checks that the MX records are Cloudflare's and that a real message lands in storage, in place of the old port-25 greeting.

## Still Gated

The remaining mail-delivery proof: native provider delivery to `slugger@ouro.bot`, delegated HEY forwarding/export, outbound provider sending, delivery events, and operational monitoring. These are gated on live provider-level smoke, not a separate approval ceremony.

Outbound mail has a protocol and hosted callback lane: provider submission records `submitted` with provider ids, and Event Grid delivery reports, posted to the mail Worker, reconcile later delivered/bounced/suppressed/quarantined/spam-filtered/failed outcomes without treating API acceptance as final delivery. Live ACS domain authentication, DNS records, and end-to-end outbound smoke are still proof work.

## Branch Protection

`main` should require the CI `test` status check before merge. Admins may still need emergency bypass while this repo is young, but normal work should flow through PRs.

Dependabot watches npm and GitHub Actions weekly. CODEOWNERS routes all changes to the repository owner until a broader Ouro operations team exists.

## Slugger Testing Impact

Slugger local testing can resume before auto-deployment. These are not blocked by hosted deployment automation:

- HEY MBOX import.
- Local Mail sense readiness.
- Bounded mail reads.
- Screener decisions.
- Ouro Mailbox audit.

Live inbound forwarding to `@ouro.bot` goes through Cloudflare Email Routing, but HEY browser auth/MFA/export/forwarding confirmation and any live mail sent from a human-controlled account remain explicit human actions.
