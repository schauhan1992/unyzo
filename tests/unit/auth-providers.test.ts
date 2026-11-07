import { DevAuthProvider, OidcJwtAuthProvider, oidcRemoteKeys } from '@unyzo/auth';
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type JWTVerifyGetKey,
} from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';

const ISSUER = 'https://login.example.test/tenant/v2.0';
const AUDIENCE = 'api://unyzo-test';

describe('OidcJwtAuthProvider', () => {
  let privateKey: CryptoKey;
  let keys: JWTVerifyGetKey;
  let provider: OidcJwtAuthProvider;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    privateKey = pair.privateKey;
    const jwk = await exportJWK(pair.publicKey);
    keys = createLocalJWKSet({ keys: [{ ...jwk, alg: 'RS256', use: 'sig', kid: 'test-key' }] });
    provider = new OidcJwtAuthProvider({ issuer: ISSUER, audience: AUDIENCE, keys });
  });

  const token = (
    changes: { iss?: string; aud?: string; sub?: string | null; exp?: string } = {},
  ) => {
    const jwt = new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer(changes.iss ?? ISSUER)
      .setAudience(changes.aud ?? AUDIENCE)
      .setExpirationTime(changes.exp ?? '5m');
    if (changes.sub !== null) jwt.setSubject(changes.sub ?? 'user-1');
    return jwt.sign(privateKey);
  };

  it('accepts a valid token and returns its issuer and subject', async () => {
    expect(await provider.authenticate(await token())).toEqual({
      issuer: ISSUER,
      subject: 'user-1',
    });
  });

  it.each([
    ['another issuer', { iss: 'https://evil.example.test' }],
    ['another audience', { aud: 'api://other' }],
    ['an expired token', { exp: '-1m' }],
    ['no subject', { sub: null }],
  ])('rejects %s', async (_name, changes) => {
    expect(await provider.authenticate(await token(changes))).toBeNull();
  });

  it('rejects a token signed by a different key', async () => {
    const other = await generateKeyPair('RS256');
    const forged = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject('user-1')
      .setExpirationTime('5m')
      .sign(other.privateKey);
    expect(await provider.authenticate(forged)).toBeNull();
  });

  it('rejects an unsigned alg=none token', async () => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'none' })}.${encode({
      iss: ISSUER,
      aud: AUDIENCE,
      sub: 'user-1',
      exp: Math.floor(Date.now() / 1000) + 300,
    })}.`;
    expect(await provider.authenticate(unsigned)).toBeNull();
  });

  it('rejects a symmetric token, preventing algorithm confusion', async () => {
    const forged = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject('user-1')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('a'.repeat(32)));
    expect(await provider.authenticate(forged)).toBeNull();
  });

  it('returns null for garbage rather than throwing', async () => {
    expect(await provider.authenticate('not-a-token')).toBeNull();
  });

  it('refuses a JWKS location without https', () => {
    expect(() => oidcRemoteKeys('http://login.example.test/keys')).toThrow(/https/);
  });
});

describe('DevAuthProvider', () => {
  const secret = 'x'.repeat(40);

  it('cannot be constructed in production', () => {
    expect(() => new DevAuthProvider(secret, 'production')).toThrow(/production/);
  });

  it('requires a secret of a meaningful length', () => {
    expect(() => new DevAuthProvider('short', 'test')).toThrow(/at least/);
  });

  it('round-trips a token it issued', async () => {
    const provider = new DevAuthProvider(secret, 'test');
    const identity = await provider.authenticate(await provider.issue('someone'));
    expect(identity?.subject).toBe('someone');
  });

  it('rejects a token from a different secret', async () => {
    const issuer = new DevAuthProvider('y'.repeat(40), 'test');
    const verifier = new DevAuthProvider(secret, 'test');
    expect(await verifier.authenticate(await issuer.issue('someone'))).toBeNull();
  });

  it('rejects an expired token', async () => {
    const provider = new DevAuthProvider(secret, 'test', '-1m');
    expect(await provider.authenticate(await provider.issue('someone'))).toBeNull();
  });
});
