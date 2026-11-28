import { loadConfig } from '@unyzo/api';
import { describe, expect, it } from 'vitest';

const database = { DATABASE_URL: 'postgres://app:secret-value@127.0.0.1/unyzo' };
const dev = { AUTH_PROVIDER: 'dev', DEV_AUTH_SECRET: 'x'.repeat(40) };
// Production reads secrets from Key Vault (ADR-023).
const vault = { SECRETS_PROVIDER: 'keyvault' };
const entra = {
  AUTH_PROVIDER: 'entra',
  ENTRA_CLIENT_ID: '11111111-1111-4111-8111-111111111111',
  ENTRA_CLIENT_SECRET: 'placeholder-not-a-real-secret',
  WEB_BASE_URL: 'https://app.example.test/',
};

describe('API configuration', () => {
  it('takes the actions app as a pair, and never the inventory app itself (D22)', () => {
    const id = '22222222-2222-4222-8222-222222222222';
    expect(() => loadConfig({ ...database, ...dev, MICROSOFT_ACTIONS_CLIENT_ID: id })).toThrow(
      /MICROSOFT_ACTIONS_CLIENT_ID and MICROSOFT_ACTIONS_CLIENT_SECRET/,
    );
    expect(() =>
      loadConfig({
        ...database,
        ...dev,
        MICROSOFT_INVENTORY_CLIENT_ID: id,
        MICROSOFT_INVENTORY_CLIENT_SECRET: 'inventory',
        MICROSOFT_ACTIONS_CLIENT_ID: id,
        MICROSOFT_ACTIONS_CLIENT_SECRET: 'actions',
      }),
    ).toThrow(/separate app registration/);
    const config = loadConfig({
      ...database,
      ...dev,
      MICROSOFT_ACTIONS_CLIENT_ID: '33333333-3333-4333-8333-333333333333',
      MICROSOFT_ACTIONS_CLIENT_SECRET: 'actions',
    });
    expect(config.MICROSOFT_ACTIONS_CLIENT_ID).toBe('33333333-3333-4333-8333-333333333333');
  });

  it('refuses dev auth in production', () => {
    expect(() => loadConfig({ ...database, ...dev, NODE_ENV: 'production' })).toThrow(
      /not allowed in production/,
    );
  });

  it('accepts Entra in production and normalizes the web address', () => {
    const config = loadConfig({ ...database, ...entra, ...vault, NODE_ENV: 'production' });
    expect(config.AUTH_PROVIDER === 'entra' && config.WEB_BASE_URL).toBe(
      'https://app.example.test',
    );
  });

  it('refuses a web address without https in production', () => {
    expect(() =>
      loadConfig({
        ...database,
        ...entra,
        ...vault,
        NODE_ENV: 'production',
        WEB_BASE_URL: 'http://app.example.test',
      }),
    ).toThrow(/must use https/);
  });

  it('refuses secrets from the environment in production', () => {
    expect(() => loadConfig({ ...database, ...entra, NODE_ENV: 'production' })).toThrow(
      /Key Vault/,
    );
    expect(() =>
      loadConfig({ ...database, ...entra, NODE_ENV: 'production', SECRETS_PROVIDER: 'env' }),
    ).toThrow(/Key Vault/);
  });

  it('allows a local web address outside production', () => {
    const config = loadConfig({ ...database, ...entra, WEB_BASE_URL: 'http://localhost:3100' });
    expect(config.AUTH_PROVIDER).toBe('entra');
  });

  it('refuses Entra with missing or invalid values', () => {
    expect(() => loadConfig({ ...database, AUTH_PROVIDER: 'entra' })).toThrow(/ENTRA_CLIENT_ID/);
    expect(() => loadConfig({ ...database, ...entra, ENTRA_CLIENT_ID: 'not-a-guid' })).toThrow(
      /ENTRA_CLIENT_ID/,
    );
  });

  it('no longer accepts the removed generic OIDC mode', () => {
    expect(() => loadConfig({ ...database, AUTH_PROVIDER: 'oidc' })).toThrow(/AUTH_PROVIDER/);
  });

  it('requires an auth provider to be chosen explicitly', () => {
    expect(() => loadConfig(database)).toThrow(/AUTH_PROVIDER/);
  });

  it('never echoes secret values in validation errors', () => {
    let message = '';
    try {
      loadConfig({ DATABASE_URL: '', AUTH_PROVIDER: 'dev', DEV_AUTH_SECRET: 'too-short-secret' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('DEV_AUTH_SECRET');
    expect(message).not.toContain('too-short-secret');
  });
});
