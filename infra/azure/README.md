# Azure Infra

This directory is the cloud shape for Ouro Work. Keep it reproducible, boring in the best way, and easy for a future agent to inspect without opening the Azure portal.

## Files

- `registry.bicep`: creates or repairs Azure Container Registry so the deploy workflow has a place to push images.
- `main.bicep`: deploys Storage, ACS Email, the Event Grid delivery subscription to the mail Worker (`mailWorkerUrl`), managed identity, the Container Apps environment, Vault Control, optional Trip Control, and role assignments.
- `mail-worker-access.bicep`: what the Cloudflare mail Worker's `ouro-mail-worker` app registration may touch in Azure. A module of `main.bicep`.

## Design Notes

- Inbound mail and mail control run on Cloudflare (`apps/mail-worker`), not here. This directory gives the Worker its storage, its outbound mail, and its Azure role assignments.
- Vault Control runs behind a bearer-token control plane.
- Hosted services avoid reading from agent vaults. They receive public registry data and store encrypted payloads.

## Validate

```bash
az bicep build --file infra/azure/main.bicep
az bicep build --file infra/azure/registry.bicep
```

`npm run ci:local` runs those checks after the TypeScript/test suite.

## Deploy

Prefer the GitHub **Deploy Azure** workflow. It handles ACR, image tags, secure parameters, the `MAIL_WORKER_URL` variable, and Bicep deployment in the same path CI expects.

Use direct `az deployment group create` only for focused debugging, and copy any lasting lesson back into `docs/operations.md`.
