import { loadConfig } from '@unyzo/api';
import { describe, expect, it } from 'vitest';

const database = { DATABASE_URL: 'postgres://app:secret-value@127.0.0.1/unyzo' };
const dev = { AUTH_PROVIDER: 'dev', DEV_AUTH_SECRET: 'x'.repeat(40) };
const oidc = {
  AUTH_PROVIDER: 'oidc',
  OIDC_ISSUER: 'https://login.example.test/v2.0',
  OIDC_AUDIENCE: 'api://unyzo',
  OIDC_JWKS_URI: 'https://login.example.test/keys',
};

describe('API configuration', () => {
  it('refuses dev auth in production', () => {
    expect(() => loadConfig({ ...database, ...dev, NODE_ENV: 'production' })).toThrow(
      /not allowed in production/,
    );
  });

  it('accepts OIDC in production', () => {
    const config = loadConfig({ ...database, ...oidc, NODE_ENV: 'production' });
    expect(config.AUTH_PROVIDER).toBe('oidc');
  });

  it('refuses OIDC with missing values or a non-https JWKS location', () => {
    expect(() => loadConfig({ ...database, AUTH_PROVIDER: 'oidc' })).toThrow(/OIDC_ISSUER/);
    expect(() =>
      loadConfig({ ...database, ...oidc, OIDC_JWKS_URI: 'http://login.example.test/keys' }),
    ).toThrow(/OIDC_JWKS_URI/);
  });

  it('requires an auth provider to be chosen explicitly', () => {
    expect(() => loadConfig(database)).toThrow(/AUTH_PROVIDER/);
  });

  it('keeps self-service organization creation off by default', () => {
    expect(loadConfig({ ...database, ...dev }).ORG_SELF_SERVICE_ENABLED).toBe(false);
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
