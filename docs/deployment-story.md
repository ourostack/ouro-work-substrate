# Deployment Story

This repository is the hosted service home for Ouro Work. It does not replace the local Ouroboros harness runtime; it gives that runtime a clean, deployable service boundary for mail, vault, and future work surfaces.

This doc is the record of how the deploy story changed. Keep it honest. A future agent should be able to tell what is proven, what is gated, and what is merely imagined.

## Current State

- Hosted service code lives here: shared protocol, the Cloudflare mail Worker, Vault Control, Trip Control, and Cloudflare deployment configs. The Azure deployment is retired.
- The Ouroboros harness still owns local setup commands, the Mail sense, bounded mail tools, local development stores, and Ouro Mailbox.
- Inbound mail for `ouro.bot` arrives through Cloudflare Email Routing (Cloudflare's MX records, SMTP, and TLS) and the `ouro-mail` Worker, which also serves mail control. `deploy-cloudflare.yml` deploys the Worker from `main`.
- Storage and the public registry (R2), outbound mail (Cloudflare Email Sending), and Vault Control and Trip Control (Workers) run on Cloudflare too, and the Azure services are retired. The README's [Production State](../README.md#production-state) lists each piece.
- Autonomous sending is not enabled.

## What CI Must Prove

The `CI` workflow runs on PRs and pushes to `main`:

- `npm ci`
- `npm test`, and `npm run test:coverage` at 100% coverage
- `wrangler deploy --dry-run` for every Worker (`apps/mail-worker`, `apps/vault-control`, `apps/trip-control`), and `apps/mail-worker/workerd-check/check.mts`, which proves mail sealed in workerd opens in Node

Those checks are intentionally boring: the hosted service should always be buildable before anyone thinks about Slugger live mail.

## How We Got Here

1. **Local and CI proof.** Protocol behavior tested, Azure infra compiled, images built in CI. Continuously enforced.
2. **Azure proof deployment.** Live proof of native `slugger@ouro.bot` mail to Screener, delegated `test.example.owner.slugger@ouro.bot` mail to Imbox, encrypted Blob storage, and decryption with the one-time private key from mail control.
3. **Azure SMTP edge.** Inbound mail ran on an Azure Container App behind a self-managed MX with its own STARTTLS certificate.
4. **Deploy automation.** Deploy after green CI from the exact tested commit, with Azure OIDC, commit-tagged images, serialized environments, and range-aware docs-only skips.
5. **Cloudflare mail Worker.** Inbound mail and mail control moved to one Cloudflare Worker writing the same Blob layout, so the harness and its vault keys needed no change. The Azure SMTP and control apps and their certificate secrets were deleted. `mx-probe` now checks that the MX records are Cloudflare's and that a real message lands in storage, in place of the old port-25 greeting.

## Still Gated

The remaining mail-delivery proof: inbound mail from a human-controlled external mailbox, and delegated HEY forwarding/export.

Outbound mail goes through Cloudflare Email Sending, and `mx-probe` proves a round trip from Cloudflare to Cloudflare every 30 minutes. Nothing reports bounces back yet: the Azure Event Grid callback was removed with the Azure sender.

## Branch Protection

`main` should require the CI `test` status check before merge. Admins may still need emergency bypass while this repo is young, but normal work should flow through PRs.

Dependabot watches npm and GitHub Actions weekly. `main` requires no review, so there is no CODEOWNERS file asking for one. A pull request still open after 30 minutes, Dependabot's included, is listed by the [PR clock](https://github.com/ourostack/.github/blob/main/agents/prs-merge-within-30-minutes.md).

## Slugger Testing Impact

Slugger local testing can resume before auto-deployment. These are not blocked by hosted deployment automation:

- HEY MBOX import.
- Local Mail sense readiness.
- Bounded mail reads.
- Screener decisions.
- Ouro Mailbox audit.

Live inbound forwarding to `@ouro.bot` goes through Cloudflare Email Routing, but HEY browser auth/MFA/export/forwarding confirmation and any live mail sent from a human-controlled account remain explicit human actions.
