import { API_SECRETS, resolveSecrets, vaultName, WORKER_SECRETS } from '@unyzo/secrets';
import { describe, expect, it } from 'vitest';

const VAULT = 'https://unyzo-test.vault.azure.net/';

/** A Key Vault double: the secrets it holds, and what was asked for. */
function fakeVault(secrets: Record<string, string>) {
  const asked: string[] = [];
  const opened: { url: string; clientId: string | undefined }[] = [];
  const reader = async (url: string, env: Record<string, string | undefined>) => {
    opened.push({ url, clientId: env['AZURE_CLIENT_ID'] });
    return {
      async get(name: string) {
        asked.push(name);
        return secrets[name];
      },
    };
  };
  return { reader, asked, opened };
}

describe('secrets (ADR-023)', () => {
  it('leaves the environment as it is by default, without touching Key Vault', async () => {
    const vault = fakeVault({});
    const env = { DATABASE_URL: 'postgres://local', ENTRA_CLIENT_SECRET: 'local-only' };
    expect(await resolveSecrets(env, API_SECRETS, vault.reader)).toBe(env);
    expect(
      await resolveSecrets({ ...env, SECRETS_PROVIDER: 'env' }, API_SECRETS, vault.reader),
    ).toMatchObject(env);
    expect(vault.opened).toEqual([]);
  });

  it('refuses secrets from the environment in production, for every service', async () => {
    const vault = fakeVault({});
    for (const names of [API_SECRETS, WORKER_SECRETS]) {
      for (const provider of [undefined, 'env']) {
        await expect(
          resolveSecrets(
            { NODE_ENV: 'production', SECRETS_PROVIDER: provider, DATABASE_URL: 'postgres://p' },
            names,
            vault.reader,
          ),
        ).rejects.toThrow(/Production must read secrets from Key Vault/);
      }
    }
    expect(vault.opened).toEqual([]);
  });

  it('reads each listed secret from Key Vault under its vault name', async () => {
    const vault = fakeVault({
      'database-url': 'postgres://from-vault',
      'entra-client-secret': 'vault-entra-value',
      // Empty in the vault: treated as not there.
      'microsoft-inventory-client-secret': '',
      // Not listed for the API: never read.
      'database-worker-url': 'postgres://worker',
    });
    const resolved = await resolveSecrets(
      { SECRETS_PROVIDER: 'keyvault', KEY_VAULT_URL: VAULT, AZURE_CLIENT_ID: 'identity-id' },
      API_SECRETS,
      vault.reader,
    );
    expect(resolved).toMatchObject({
      DATABASE_URL: 'postgres://from-vault',
      ENTRA_CLIENT_SECRET: 'vault-entra-value',
    });
    // Empty in the vault: left unset, for the service's validation to judge.
    expect(resolved['MICROSOFT_INVENTORY_CLIENT_SECRET']).toBeUndefined();
    expect(resolved['DATABASE_WORKER_URL']).toBeUndefined();
    expect(vault.asked).toEqual([
      'database-url',
      'entra-client-secret',
      'microsoft-inventory-client-secret',
      'microsoft-actions-client-secret',
    ]);
    // The user-assigned identity, when named.
    expect(vault.opened).toEqual([{ url: VAULT, clientId: 'identity-id' }]);
  });

  it('refuses a secret set in both places, naming it but never showing a value', async () => {
    const vault = fakeVault({});
    const attempt = resolveSecrets(
      { SECRETS_PROVIDER: 'keyvault', KEY_VAULT_URL: VAULT, DATABASE_URL: 'postgres://u:pw-123@h' },
      WORKER_SECRETS,
      vault.reader,
    );
    await expect(attempt).rejects.toThrow(/keep these in Key Vault only.*DATABASE_URL/);
    await expect(attempt).rejects.not.toThrow(/pw-123/);
    expect(vault.opened).toEqual([]);
  });

  it('accepts only an https Key Vault address and a known provider', async () => {
    const vault = fakeVault({});
    for (const url of [
      undefined,
      'http://unyzo-test.vault.azure.net',
      'https://evil.example.com',
    ]) {
      await expect(
        resolveSecrets(
          { SECRETS_PROVIDER: 'keyvault', KEY_VAULT_URL: url },
          API_SECRETS,
          vault.reader,
        ),
      ).rejects.toThrow(/KEY_VAULT_URL/);
    }
    await expect(
      resolveSecrets({ SECRETS_PROVIDER: 'file' }, API_SECRETS, vault.reader),
    ).rejects.toThrow(/env or keyvault/);
    expect(vault.opened).toEqual([]);
  });

  it('reports a failed read by name only, without the cause', async () => {
    const failing = async () => ({
      async get(): Promise<string | undefined> {
        throw new Error('403 from https://unyzo-test.vault.azure.net with token abc.def');
      },
    });
    const attempt = resolveSecrets(
      { SECRETS_PROVIDER: 'keyvault', KEY_VAULT_URL: VAULT },
      API_SECRETS,
      failing,
    );
    await expect(attempt).rejects.toThrow("Couldn't read DATABASE_URL from Key Vault");
    await expect(attempt).rejects.not.toThrow(/abc\.def/);
  });

  it('maps environment names to Key Vault names', () => {
    expect(vaultName('MICROSOFT_INVENTORY_CLIENT_SECRET')).toBe(
      'microsoft-inventory-client-secret',
    );
    expect(() => vaultName('not-a-name')).toThrow();
  });
});
