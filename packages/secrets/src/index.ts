/**
 * Where Unyzo's own credentials come from (ADR-023, Phase 3 decision D21). Locally and in tests:
 * the environment, as before. When deployed: Azure Key Vault, read with the service's managed
 * identity, so no secret sits in a file, an image or the deployment's settings.
 *
 * Secrets are read once at startup, into the same names the services already validate. A value is
 * never included in an error or a log line: only its name.
 */

export type Env = Record<string, string | undefined>;

/** Secrets the API and the worker may hold. Each is read only by the service that lists it. */
export const API_SECRETS = [
  'DATABASE_URL',
  'ENTRA_CLIENT_SECRET',
  'MICROSOFT_INVENTORY_CLIENT_SECRET',
  'MICROSOFT_ACTIONS_CLIENT_SECRET',
] as const;
export const WORKER_SECRETS = [
  'DATABASE_URL',
  'DATABASE_WORKER_URL',
  'MICROSOFT_INVENTORY_CLIENT_SECRET',
  'MICROSOFT_ACTIONS_CLIENT_SECRET',
] as const;

/** Reads one secret by its Key Vault name. Undefined when the vault has no such secret. */
export interface SecretReader {
  get(name: string): Promise<string | undefined>;
}

/** Key Vault secret names allow letters, digits and dashes: `ENTRA_CLIENT_SECRET` becomes `entra-client-secret`. */
export function vaultName(envName: string): string {
  if (!/^[A-Z][A-Z0-9_]*$/.test(envName)) throw new Error(`Not a secret name: ${envName}`);
  return envName.toLowerCase().replaceAll('_', '-');
}

/** Only an Azure Key Vault address, over https. */
const VAULT_URL = /^https:\/\/[a-z0-9-]{3,24}\.vault\.azure\.net\/?$/;

export class SecretsError extends Error {
  override name = 'SecretsError';
}

/**
 * The environment with each listed secret filled in from where the configuration says.
 *
 * - `SECRETS_PROVIDER` unset or `env`: the environment as it is. Refused in production.
 * - `SECRETS_PROVIDER=keyvault`: each listed secret comes from the vault at `KEY_VAULT_URL`. A secret
 *   also set in the environment is refused, so there's never doubt which one is used. One the vault
 *   doesn't have stays unset, and the service's own validation decides whether it's required.
 */
export async function resolveSecrets(
  env: Env,
  names: readonly string[],
  createReader: (vaultUrl: string, env: Env) => Promise<SecretReader> = azureReader,
): Promise<Env> {
  const provider = env['SECRETS_PROVIDER'] ?? 'env';
  if (env['NODE_ENV'] === 'production' && provider !== 'keyvault') {
    throw new SecretsError(
      'Production must read secrets from Key Vault (SECRETS_PROVIDER=keyvault)',
    );
  }
  if (provider === 'env') return env;
  if (provider !== 'keyvault') {
    throw new SecretsError('SECRETS_PROVIDER must be env or keyvault');
  }
  const vaultUrl = env['KEY_VAULT_URL'];
  if (!vaultUrl || !VAULT_URL.test(vaultUrl)) {
    throw new SecretsError('KEY_VAULT_URL must be an https://<name>.vault.azure.net address');
  }
  const inEnvironment = names.filter((name) => env[name] !== undefined && env[name] !== '');
  if (inEnvironment.length > 0) {
    throw new SecretsError(
      `With SECRETS_PROVIDER=keyvault, keep these in Key Vault only, not the environment: ${inEnvironment.join(', ')}`,
    );
  }
  const reader = await createReader(vaultUrl, env);
  const resolved: Env = { ...env };
  for (const name of names) {
    let value: string | undefined;
    try {
      value = await reader.get(vaultName(name));
    } catch {
      // The cause can carry request details: the name is enough to act on.
      throw new SecretsError(`Couldn't read ${name} from Key Vault`);
    }
    if (value !== undefined && value !== '') resolved[name] = value;
  }
  return resolved;
}

/**
 * Reads from Azure Key Vault with the managed identity: system-assigned, or the user-assigned one
 * named by `AZURE_CLIENT_ID`. The Azure SDK is loaded only here, so local runs and tests never need it.
 */
async function azureReader(vaultUrl: string, env: Env): Promise<SecretReader> {
  const [{ ManagedIdentityCredential }, { SecretClient }] = await Promise.all([
    import('@azure/identity'),
    import('@azure/keyvault-secrets'),
  ]);
  const clientId = env['AZURE_CLIENT_ID'];
  const credential = clientId
    ? new ManagedIdentityCredential({ clientId })
    : new ManagedIdentityCredential();
  const client = new SecretClient(vaultUrl, credential);
  return {
    async get(name) {
      try {
        return (await client.getSecret(name)).value;
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 404) return undefined;
        throw error;
      }
    },
  };
}
