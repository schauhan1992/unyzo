# ADR-023: Secrets in Key Vault, and Microsoft permissions per capability

- **Status:** Accepted for Phase 3 slice 1 (UNY-007; Migration Studio M-002 and M-003). Decisions D21
  and D22 confirmed by the owner on 2026-11-28. Not yet deployed to Azure.
- **Date:** 2026-11-28
- **PRD references:** Sections 4 (Azure Key Vault and managed identities), 6.1, 6.2 ("maintain
  permission manifest per capability"), DO 10, DO 11, DON'T 04, DON'T 05, DON'T 22
- **Plan:** `docs/plans/phase-3-msp-and-actions.md`, section 3.5
- **Builds on:** ADR-009 (Microsoft 365 connections)

## Decisions

### Secrets come from one place, chosen by configuration (D21)

- **`@unyzo/secrets`** fills in a service's secrets at startup, before its configuration is validated,
  so the rest of the code is unchanged.
  - `SECRETS_PROVIDER` unset or `env`: the environment, as before. Local development and tests.
  - `SECRETS_PROVIDER=keyvault`: each listed secret is read from the Azure Key Vault at
    `KEY_VAULT_URL`, with the service's **managed identity** (system-assigned, or user-assigned when
    `AZURE_CLIENT_ID` names it). No credential is needed to reach the vault.
- **Which secrets:** the API reads `DATABASE_URL`, `ENTRA_CLIENT_SECRET` and
  `MICROSOFT_INVENTORY_CLIENT_SECRET`; the worker reads `DATABASE_URL`, `DATABASE_WORKER_URL` and
  `MICROSOFT_INVENTORY_CLIENT_SECRET`. Each service reads only its own list.
- **Names:** a Key Vault secret is the environment name in lower case with dashes, such as
  `entra-client-secret`.
- **Fail closed:**
  - production refuses to start unless `SECRETS_PROVIDER=keyvault`, checked in `@unyzo/secrets` for both
    services, and again in the API's configuration
  - a secret set both in the environment and the vault is refused, so it's never unclear which is used
  - only an `https://<name>.vault.azure.net` address is accepted
  - a secret the vault doesn't have is left unset, and the service's own validation decides whether it
    was required
- **Nothing leaks:** errors name the secret and never include its value or the underlying error, which
  can carry request details.
- **Read once at startup.** Rotating a secret takes a restart, which a deployment does anyway.

### The Azure packages (DON'T 22)

`@azure/keyvault-secrets` 4.12.0 and `@azure/identity` 4.14.1, pinned exactly: Microsoft's official
SDK, MIT licensed, maintained in `Azure/azure-sdk-for-js`, both versions more than two weeks old when
added. `@azure/identity` brings browser sign-in code Unyzo doesn't use, so both are loaded only when
`SECRETS_PROVIDER=keyvault`: local runs and tests never load them.

### Microsoft permissions per capability (D22)

`CAPABILITIES` in `@unyzo/microsoft-graph` lists every Graph application permission Unyzo uses, by
capability, with its purpose, whether it's required, and the app registration that requests it:

| Capability    | App       | Permissions                                   | Required |
| ------------- | --------- | --------------------------------------------- | -------- |
| inventory     | inventory | `LicenseAssignment.Read.All`, `User.Read.All` | Yes      |
| activity      | inventory | `Reports.Read.All`                            | No       |
| subscriptions | inventory | `Organization.Read.All`                       | No       |
| licenseWrite  | actions   | `LicenseAssignment.ReadWrite.All`             | No       |

The inventory app stays read-only; a test fails if a write permission joins it. Writing belongs to a
separate actions app (D22), consented on its own, and unused until slice 4.

## Consequences

- **Deploying needs Azure resources:** a Key Vault, a managed identity for the API and the worker, and
  read access to the vault's secrets for that identity. The runbook will list them when Unyzo is first
  deployed.
- **Locally nothing changes,** and the Azure packages are never loaded.
- **The web app holds no secrets,** so it isn't involved.
- **Consent screens and checks** will read `CAPABILITIES` from slice 4, when the actions app arrives.
