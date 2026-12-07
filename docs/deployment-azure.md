# Azure Deployment

Azure holds Ouro Work's mail storage, outbound mail, and Container Apps services; inbound mail runs on Cloudflare. The goal is not to be clever; the goal is to have a clean, reproducible cloud shape that future agents can reason about without spelunking through portal state.

The templates in `infra/azure` deploy these primitives:

- Azure Blob Storage for encrypted mail objects and the public mail registry.
- Azure Communication Services Email for outbound mail, plus the Event Grid subscription that posts delivery reports to the mail Worker.
- Azure Container Registry for deployable service images.
- A user-assigned managed identity for Container Apps.
- A VNet plus delegated Container Apps subnet.
- Azure Container Apps for Vault Control and, when an image is given, Trip Control.
- Log Analytics for Container Apps logs.
- Role assignments for ACR pulls and Blob access, and, in `mail-worker-access.bicep`, the Cloudflare mail Worker's access: Storage Blob Data Contributor on `mailroom` and Contributor on the ACS `ouro.bot` email domain.

Inbound mail does not run on Azure. Cloudflare Email Routing receives it and the `ouro-mail` Worker (`apps/mail-worker`) writes it to the same Blob container; see [Operations](operations.md#cloudflare-mail-worker). The Worker signs in to Azure as the `ouro-mail-worker` app registration, not a managed identity.

## Deploy

Bootstrap Azure OIDC, GitHub repo variables, and resource-group permissions once:

```bash
scripts/bootstrap-azure-github-oidc.sh ourostack/ouro-work-substrate rg-ouro-work-substrate eastus2 prod
```

Set the Vault Control token as a GitHub secret and the mail Worker's URL as a repository variable:

```bash
gh secret set VAULT_CONTROL_ADMIN_TOKEN --repo ourostack/ouro-work-substrate
gh variable set MAIL_WORKER_URL --repo ourostack/ouro-work-substrate --body "https://mail.ouro.bot"
```

After that, runtime, infrastructure, and workflow changes merged to `main` deploy automatically after green CI. Docs-only changes pass CI and skip Azure rollout.

Manual deploy is still available for repairs and token rotation:

```bash
gh workflow run deploy-azure.yml --repo ourostack/ouro-work-substrate
```

The workflow bootstraps or repairs ACR, builds and pushes the vault-control image, then deploys `main.bicep`. The Vault Control token is a GitHub secret passed as a secure Bicep parameter; do not commit token values.

## OIDC Shape

The deploy identity is a user-assigned managed identity named for the environment, for example `id-ourowork-github-prod`.

It needs federated credentials for both subjects:

- `repo:ourostack/ouro-work-substrate:ref:refs/heads/main`
- `repo:ourostack/ouro-work-substrate:environment:prod`

The environment subject is required because the deploy workflow uses a GitHub Environment. If Azure login fails with "No matching federated identity record", rerun the bootstrap script and verify both credentials exist.

## DNS

The `ouro.bot` zone's nameservers are Cloudflare, and its MX records are Cloudflare Email Routing's, managed by Cloudflare. Check them with `dig MX ouro.bot +short`. Changing them, or the Email Routing rules, is a human-gated action.

For provider-level smoke tests, send from a real external mailbox; HEY forwarding/catch-all setup remains human-at-keyboard.
