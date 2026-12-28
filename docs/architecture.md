# Architecture

Ouro Work gives each agent a private work account. The first account surfaces are mail and vault, and they are intentionally coupled: identity, setup, private keys, access policy, audit, and recovery all belong to the same story.

The architecture should feel like a well-lit workroom. Public services handle public work. Private secrets stay with the owning agent. The path from "a message arrived" to "the agent can reason about it" is explicit enough to debug without turning the hosted service into a private-data reader.

## One Sentence Model

The mail Worker can route and encrypt mail and create routing records, Vault Control can create work accounts, and only the local agent with vault-held keys can read private mail content.

## System Map

```mermaid
flowchart LR
  Human["Human at keyboard"] --> CLI["Ouro CLI and setup guide"]
  Agent["Ouroboros agent runtime"] --> Sense["Mail sense and bounded tools"]
  Agent --> Vault["Agent vault"]
  Agent --> Mailbox["Ouro Mailbox"]
  Senders["Sending mail servers"] --> Routing["Cloudflare Email Routing"]
  Routing -->|email| Worker["apps/mail-worker"]
  CLI -->|fetch: mail control| Worker
  CLI --> VaultControl["apps/vault-control"]
  Worker --> Registry["Public mail registry in Blob"]
  Worker --> Store["Encrypted mail objects in Blob"]
  VaultControl --> Vaultwarden["Vaultwarden API"]
  Sense --> Store
  Sense --> Vault
  Protocol["packages/work-protocol"] --> Worker
  Protocol --> Sense
```

The local Ouroboros harness may keep development stores, mail readers, setup orchestration, senses, and UI. Hosted service source belongs here.

## Trust Shape

- Agents can receive mail at their native `agent@ouro.bot` address.
- Delegated human mail enters through explicit source grants such as `test.example.owner.slugger@ouro.bot`.
- The mail Worker stores encrypted raw MIME and encrypted parsed private envelopes. Unknown recipients get a permanent `550`; a storage failure gives the sender a temporary failure so they retry.
- Private keys live in the owning agent vault, not in the hosted service.
- Mail control writes the public registry and returns newly generated private keys exactly once.
- Unknown native inbound mail lands in Screener.
- Discard means "move to a recoverable drawer", not reject or bounce.
- Vault account creation is authenticated, rate-limited, domain-limited, and designed to avoid logging secrets.

## Vault Items And Workflow Bindings

The generic secret primitive is a vault item / credential: a private record in the owning agent vault with hidden secret material, optional public fields, notes, organization, timestamps, provenance, and no assumed use.

Hosted and harness workflows use workflow binding files when they need machine-readable run config. A binding can reference an ordinary vault item by path and state how one workflow will use it. That reference does not change what the item is. Notes remain orientation for humans and agents; structured workflow facts belong in the binding.

## Mail Control

Mail control is the `fetch` side of `apps/mail-worker` (`POST /v1/mailboxes/ensure`, `POST /v1/mailboxes/rotate-keys`, bearer token). It is the mailbox onboarding path, and it owns no durable private keys.

On each ensure request it:

1. Loads the current public registry.
2. Adds a native mailbox if the agent does not have one.
3. Adds a delegated source grant if requested.
4. Writes the updated registry.
5. Returns the mailbox address, delegated alias, public mailbox/source records, hosted registry/blob coordinates, registry revision, and newly generated private keys.

The caller must write those private keys into the owning agent vault before reporting setup complete. A second identical ensure call should be boring: same mailbox, same alias, no new private keys.
The public records include key ids so the harness can detect vault drift when mail control has no one-time private key left to return.

The `mail-control mailbox ensure` and `mail-control mailbox rotate-keys` CLI commands require `--json` before they contact the service. Their JSON output contains one-time private keys: keep it private, never put it in logs or artifacts, and store each key in the owning vault immediately. `generatedPrivateKeys` is a JSON-encoded object; `"{}"` means no new keys were returned, not that the vault holds the previous keys. Earlier keys cannot be returned again; if one is lost, check `mail-control mailbox rotate-keys --help` or use the harness recovery in [Mail Recovery](mail-recovery-runbook.md). Rotation replaces keys for future mail, but cannot recover mail encrypted to a lost key.

## Mail Data Model

Mail storage has two layers:

- **Public routing metadata:** agent id, mailbox id, placement, source grant, sender policy decision, timestamps, raw size, raw hash.
- **Private encrypted payloads:** raw MIME and parsed private envelope, encrypted with the registered public key for the mailbox or delegated source grant.

This keeps the mail Worker capable of routing and storing mail without being able to read mail content.

## Placement Model

Mail placement is part of the agent experience, not just storage bookkeeping.

- `imbox`: mail the agent can treat as screened-in and relevant.
- `screener`: mail from a sender/source that needs a decision.
- `discarded`: mail set aside in a recoverable drawer.
- `quarantine`: mail held because something about it is suspicious or malformed.
- `draft` and `sent`: outbound records once sending is explicitly enabled.

Native mailbox mail defaults to Screener. Delegated source-grant mail can default to Imbox because the human explicitly created the source grant.

## Vault Control Model

`apps/vault-control` receives authenticated requests from an Ouro control plane or trusted operator automation. It creates Vaultwarden accounts via the Bitwarden registration protocol and returns only operational status.

Registration uses Vaultwarden's current two-step flow: `POST /identity/accounts/register/send-verification-email` returns a verification token, then `POST /identity/accounts/register/finish` creates the account with `emailVerificationToken`. Vaultwarden 2026.x removed the old `POST /identity/accounts/register`; Vault Control uses it only when a server answers 404 to the verification step. When the server has signups closed, it refuses addresses that were not invited, and Vault Control's error tells the operator to invite the email in the Vaultwarden admin panel (Invite User) and retry. When the server emails verification links instead of returning a token, registration can't finish unattended and the error says so.

The caller owns generated passwords and stores them in the agent vault. The control service does not persist them, and logs must never carry them.

## Scaling Shape

The hosted pieces scale independently:

- The mail Worker scales with Cloudflare: each inbound message and each control request is its own invocation, and Cloudflare's MX takes the SMTP load.
- Vault Control scales modestly because account creation is rare and sensitive.
- R2 is the durable mailbox store and public registry backing store.

This gives the system room to grow from one beloved agent to many agents without inventing a separate onboarding or storage model later.
