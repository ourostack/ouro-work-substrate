# Work Protocol v1

The wire contract between the Ouro harness and this hosted substrate lives in one place, in two machine-readable forms,
and is implemented twice (TypeScript and Rust) against the same files.

| File | What it is |
| --- | --- |
| `packages/work-protocol/schemas/work-protocol.v1.schema.json` | JSON Schema (2020-12). Every wire type is a `$defs` entry. |
| `packages/work-protocol/schemas/work-api.v1.openapi.json` | The HTTP surface of mail-control, trip-control and the retired mail-ingress health body. It references the schema. |
| `packages/work-protocol/fixtures/golden.v1.json` | Synthetic payloads: `valid` ones must validate (and round-trip through the Rust serde types unchanged); `invalid` ones must be rejected. |
| `packages/work-protocol/fixtures/behavior.v1.json` | Cross-language behavior vectors: RSA-OAEP sealed payloads, auth-failure quarantine ordering, address normalization, threading headers. |
| `crates/ouro-work-protocol` | Rust serde types and behavioral helpers. |

`@ouro.bot/work-protocol` is not yet available on npm. To use it in another Node project, clone this repository and run
these commands at its root:

```sh
npm ci
npm run build --workspace @ouro.bot/work-protocol
npm pack --workspace @ouro.bot/work-protocol
```

In the other project, run `npm install /path/to/the/tarball.tgz`, using the tarball name printed by `npm pack`.
All four data files are included in that package (`schemas/`, `fixtures/`) and are importable by path, for example
`@ouro.bot/work-protocol/schemas/work-protocol.v1.schema.json`.

Additive changes keep v1. A breaking change ships as `work-protocol.v2.schema.json` beside it.

## Reconciled with the harness

The harness and this repo had drifted. These are the agreed shapes:

- **`PrivateMailEnvelope`** gains `inReplyTo` (string) and `references` (string array). The mail Worker fills them
  from the message headers with `mailThreadingHeaders`, which trims, splits `References` on whitespace, and drops blanks.
- **`StoredMailMessage`** has two body forms, told apart by `bodyForm`:
  - `encrypted` (hosted): `privateEnvelope` is an `EncryptedPayload`. `bodyForm` may be absent on messages stored before
    the field existed, and absent means `encrypted`. Hosted storage always writes it now.
  - `plaintext` (the harness's local cache): `private` holds the opened `PrivateMailEnvelope`.
- **`MailAutonomyDecisionCode`** gains `send-authority-not-agent-native`. A draft that is delegated human mail, or carries
  an owner or source, still gets `delegated-send-as-human-not-authorized`; a native draft whose `sendAuthority` is anything
  but `agent-native` gets the new code.
- **`MailPlacement`** includes `quarantine`; **`MailSenderPolicyAction`** includes `quarantine`.
- **`MailOutboundRecord.ownerEmail` / `source`** may be `null`. `MailIngestProvenance.sourceFreshThrough` may be `null`.
- **`MailSenderPolicyScope`** is `all`, `native`, `delegated` or `source:<name>`. A policy `match.kind` is `email`,
  `domain`, `source` or `thread`; `thread` is recorded but never matches a sender.
- **Enums** keep their wire spellings exactly: `MailOutboundStatus`, `MailDecisionAction`, `MailAutonomyDecisionMode`
  (`autonomous`, `confirmation-required`, `blocked`, `confirmed`), `MailAutonomyDecisionFallback` (`CONFIRM_SEND`, `none`),
  `LegKind`, `LegStatus`, `EvidenceDiscoveryMethod` (`operator_supplied` keeps its underscore).

## Behavioral guarantees

These hold in both languages and are asserted from `behavior.v1.json`:

- **Sealing.** A random AES-256-GCM key seals the bytes; RSA-OAEP with SHA-256 wraps that key
  (`RSA_PKCS1_OAEP_PADDING`, `oaepHash: "sha256"`). Each language opens payloads the other sealed.
- **No padding fallback.** A key wrapped with PKCS#1 v1.5 (what Cloudflare's workerd writes if the padding is not named)
  is refused, never guessed at. A flipped tag or swapped ciphertext fails authentication.
- **Quarantine before policy.** Native mail whose authentication failed (DMARC `fail`, or SPF and DKIM both `fail`) is
  placed in `quarantine` before any sender policy is read, so a spoofed address cannot ride an allow policy into the
  imbox. SPF or DKIM failing alone is not a failure. Delegated mail arrives forwarded, which breaks SPF by design, so it
  keeps its grant's placement.
- **Who sent it.** `envelope.mailFrom` holds the address in the From line when DMARC, or DKIM or SPF for its domain,
  backs it, so a policy and a reply mean the person and not the one-time bounce address their service uses. Otherwise
  the mail Worker marks the address `(unverified)`, which matches no email or domain policy, so it waits in the Screener.
- **Policy order afterwards.** The first matching policy decides (`allow` is imbox, `discard` is discarded, `quarantine`
  is quarantine); else delegated mail keeps its grant's placement; else native mail goes to the Screener.
- **Discarded is not deleted.** `discarded` and `quarantine` mail stay stored for audit and recovery.
- **Addresses.** `normalizeMailAddress` lowercases, unwraps `Name <addr>`, and throws on anything that is not
  `local@domain.tld`.
- **Private keys are returned once.** `generatedPrivateKeys` and `generatedPrivateKeyPem` appear only on the call that
  created or rotated the key.

The key inside `behavior.v1.json` is synthetic, exists only for these vectors, and protects nothing.

## Checking it

```sh
npx vitest run packages/work-protocol/src/__tests__/schema.test.ts   # schema, goldens, vectors (TypeScript)
cargo fmt --all --check && cargo clippy --all-targets -- -D warnings && cargo test   # the same files, in Rust
```

CI runs both in `.github/workflows/protocol-parity.yml`. When you change the schema, update `golden.v1.json` in the same
change and run both suites; if you change behavior, change the vector and both implementations together.
