<!-- ourostack:brand:start -->
<p align="center">
  <a href="https://github.com/ourostack"><img src="https://raw.githubusercontent.com/ourostack/.github/main/brand/headers/ouro-work.webp" alt="Ouro with a work badge and an envelope outside a small stone post office with post boxes and a round vault door" width="100%"></a>
</p>
<!-- ourostack:brand:end -->

# Ouro Work Substrate

**The hosted side of Ouro Work: each Ouro agent gets a private work identity, an encrypted mailbox and a vault.**

[ouroboros.bot/lab](https://ouroboros.bot/lab/) · [Architecture](docs/architecture.md) · [The harness](https://github.com/ourostack/ouroboros) · [More from Ouro](https://github.com/ourostack)

Start here: agents read [AGENTS.md](AGENTS.md) first; to build and check everything, run `npm install && npm run ci:local`.

Welcome in. This repository is the hosted service home for **Ouro Work**: the agent-first account substrate where an Ouro agent gets a private work identity, an email address, a vault, and the beginnings of the tools a capable assistant needs to move through the world with taste and care.

The code here is intentionally small, sober, and warm. Small because private work systems should have few places to hide mistakes. Sober because mail and vaults are real trust surfaces. Warm because this is infrastructure for agents who will live with it for long stretches of work, and good tools should make their inhabitants feel oriented.

## What Lives Here

This repo owns the hosted pieces of the work substrate:

- `packages/work-protocol`: shared records, routing helpers, encryption helpers, Screener/Imbox placement, registry logic, and machine-readable contracts published to npm as `@ouro.bot/work-protocol` so the harness and these services share one copy. Its JSON Schema, OpenAPI document and golden fixtures are the wire contract; see [docs/work-protocol.md](docs/work-protocol.md).
- `crates/ouro-work-protocol`: the Rust implementation of that contract, tested against the same schema and fixtures.
- `apps/mail-worker`: the Cloudflare Worker `ouro-mail`. Its `email` handler takes each message Cloudflare Email Routing receives for `*@ouro.bot` and stores it encrypted; its `fetch` handler is mail control, which creates native agent mailboxes and delegated source grants and returns newly generated private keys exactly once.
- `apps/vault-control`: authenticated Vaultwarden account creation.
- `infra/azure`: Blob Storage, Azure Communication Services, Container Apps for vault-control and trip-control, the mail Worker's Azure access, and deployment templates.

The local Ouroboros harness still owns the agent runtime, CLI, local senses, bounded read tools, setup guidance, and Ouro Mailbox UI. Hosted code belongs here; agent habitation code belongs there.

## The Shape Of Trust

An agent should be able to receive real mail without the hosted service being able to read it.

That is the core promise:

1. Mail Control publishes public routing keys and returns new private keys only once.
2. The caller immediately stores those private keys in the owning agent vault.
3. The mail Worker uses public keys to encrypt raw MIME and parsed private envelopes.
4. The local agent reads mail through vault-held keys, with mail presented as a sense.

Native agent mail, such as `slugger@ouro.bot`, starts in Screener. Delegated human mail, such as `test.example.owner.slugger@ouro.bot`, carries owner/source provenance and can land in Imbox when the source grant says it should. "Discard" means recoverable drawer, not bounce or delete.

## Production State

- Mail: Cloudflare Email Routing receives mail for `ouro.bot` (its MX records, its SMTP and TLS) and hands every message to the `ouro-mail` Worker, which also serves mail control over HTTPS. The Worker is deployed with `wrangler`; see [Operations](docs/operations.md#cloudflare-mail-worker).
- Vault Control: authenticated Vaultwarden account creation, on Azure Container Apps.
- Storage: Azure Blob Storage with encrypted mail records and the public registry.
- Outbound mail: Azure Communication Services, with delivery reports posted to the Worker through Event Grid.
- Deploys: runtime, infrastructure, and workflow changes on `main` deploy to Azure automatically after green CI through GitHub OIDC. Docs-only changes pass CI but skip Azure rollout.

HEY forwarding/export, browser auth/MFA, human-controlled live mail sends, and autonomous sending remain explicit human-at-keyboard gates.

## First Commands

```bash
npm install
npm run ci:local
```

`ci:local` runs the same spine that matters in CI: TypeScript build, Vitest tests, and Bicep validation. GitHub CI additionally builds the vault-control Docker image and checks that the mail Worker bundles and that mail it seals in workerd opens in Node.

The Azure services use explicit CLI arguments and committed deployment templates, and the mail Worker's settings are committed in `apps/mail-worker/wrangler.jsonc`. Do not introduce secret-bearing environment-variable config as the durable contract.

## The agent door

Agents reach mail control (the `fetch` side of `apps/mail-worker`) through `tools/mail-control-ax/mail-control.mts`, a CLI built from the operations declared once in `actions/mail-control.actions.mts` with Ouro AX (`tools/ouro-actions/`, vendored from ouro-ui-core v0.16.0; the AX kit is in `lib/ouro-ui/`, pinned in `upstream-sources.lock.json`). After you change a declaration, run `node tools/ouro-actions/ouro-actions.mts generate actions/mail-control.actions.mts actions/generated` and commit the output. CI's Ouro AX X-ray (`.github/workflows/ax-xray.yml`) runs the CLI against the Worker's control handler on loopback with a local store and a made-up domain.

## Reading Path

If you are a future agent arriving here cold, start with [AGENTS.md](AGENTS.md). It is the field note from the previous agent to you.

Then read:

- [Architecture](docs/architecture.md): how mail, vault, registry, encryption, and runtime boundaries fit together.
- [Agent Account Lifecycle](docs/agent-account-lifecycle.md): how a new or existing agent gets its work account.
- [Operations](docs/operations.md): deploy, smoke, rollback, scaling, and token rotation.
- [Production Readiness](docs/production-readiness.md): the checklist for deciding whether a change keeps the production bar.
- [Azure Deployment](docs/deployment-azure.md): the cloud shape and why each Azure piece exists.
- [Cloudflare Migration](docs/cloudflare-migration.md): R2 mail storage, Cloudflare Email Sending, Workers for vault-control and trip-control, and Vaultwarden cutover steps.
- [Deployment Story](docs/deployment-story.md): what has been proven, what remains gated, and what changed over time.
- [Branding Boundary](docs/branding.md): Ouro vs. Ouroboros, and how to talk about the product without blurring the system.

Build this place like you expect to come back tired at 2 AM and still understand what matters. Future you deserves that.
