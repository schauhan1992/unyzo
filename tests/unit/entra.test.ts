import { createHash } from 'node:crypto';
import {
  buildAuthorizeUrl,
  buildLogoutUrl,
  deriveFlowValues,
  EntraExchangeError,
  EntraKeyStore,
  exchangeCodeForIdToken,
  flowStateMatches,
  newFlowSecret,
  validateIdToken,
} from '@unyzo/auth';
import { generateKeyPair, SignJWT } from 'jose';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  FakeEntra,
  type TokenOptions,
} from '../support/fake-entra.js';

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_TENANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OBJECT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const NONCE = 'expected-nonce';
const REDIRECT = 'https://app.example.test/auth/callback';

describe('sign-in flow values', () => {
  it('derives a standards-correct S256 PKCE challenge', () => {
    const { codeVerifier, codeChallenge } = deriveFlowValues(newFlowSecret());
    expect(codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(codeChallenge).toBe(createHash('sha256').update(codeVerifier).digest('base64url'));
  });

  it('gives each secret different values, and never exposes the secret itself', () => {
    const secret = newFlowSecret();
    const values = deriveFlowValues(secret);
    expect(values.state).not.toBe(deriveFlowValues(newFlowSecret()).state);
    expect(new Set([values.state, values.nonce, values.codeVerifier]).size).toBe(3);
    expect(
      buildAuthorizeUrl({ clientId: FAKE_CLIENT_ID, redirectUri: REDIRECT }, secret),
    ).not.toContain(secret);
  });

  it('accepts state only from the browser holding the matching secret', () => {
    const secret = newFlowSecret();
    const { state } = deriveFlowValues(secret);
    expect(flowStateMatches(secret, state)).toBe(true);
    expect(flowStateMatches(newFlowSecret(), state)).toBe(false);
    expect(flowStateMatches(secret, `${state}x`)).toBe(false);
    expect(flowStateMatches('too-short', state)).toBe(false);
  });

  it('builds the documented authorize request, without offline access', () => {
    const secret = newFlowSecret();
    const flow = deriveFlowValues(secret);
    const url = new URL(
      buildAuthorizeUrl({ clientId: FAKE_CLIENT_ID, redirectUri: REDIRECT }, secret),
    );
    expect(url.origin + url.pathname).toBe(
      'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize',
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: FAKE_CLIENT_ID,
      response_type: 'code',
      redirect_uri: REDIRECT,
      response_mode: 'query',
      scope: 'openid profile email',
      state: flow.state,
      nonce: flow.nonce,
      code_challenge: flow.codeChallenge,
      code_challenge_method: 'S256',
    });
  });

  it('builds the logout address', () => {
    const url = new URL(buildLogoutUrl('https://app.example.test/sign-in'));
    expect(url.pathname).toBe('/organizations/oauth2/v2.0/logout');
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe(
      'https://app.example.test/sign-in',
    );
  });
});

describe('ID token validation', () => {
  let entra: FakeEntra;
  let keys: EntraKeyStore;

  beforeAll(async () => {
    entra = await FakeEntra.create();
  });

  beforeEach(() => {
    entra.keysDocument = { keys: [entra.publicJwk] };
    keys = new EntraKeyStore(entra.fetch);
  });

  const tokenOptions = (changes: Partial<TokenOptions> = {}): TokenOptions => ({
    tenantId: TENANT,
    objectId: OBJECT_ID,
    nonce: NONCE,
    ...changes,
  });
  const validate = (token: string) =>
    validateIdToken(token, { clientId: FAKE_CLIENT_ID, nonce: NONCE, keys });
  const rejection = async (token: string) => {
    try {
      await validate(token);
      return 'accepted';
    } catch (error) {
      return (error as { reason?: string }).reason ?? 'unexpected';
    }
  };

  it('accepts a valid token and identifies the user by tenant and object ID', async () => {
    const identity = await validate(await entra.signIdToken(tokenOptions()));
    expect(identity).toMatchObject({
      issuer: `https://login.microsoftonline.com/${TENANT}/v2.0`,
      objectId: OBJECT_ID,
      tenantId: TENANT,
      mfaCompleted: true,
    });
  });

  it.each([
    ['no amr claim', null],
    ['password only', ['pwd']],
    ['Windows integrated only', ['wia']],
    ['single-factor certificate', ['x509']],
    ['an empty list', []],
  ])('reports MFA as not completed with %s', async (_name, amr) => {
    const identity = await validate(await entra.signIdToken(tokenOptions({ amr })));
    expect(identity.mfaCompleted).toBe(false);
    // Logged on refusal, to tell a missing optional claim from a password-only sign-in.
    expect(identity.authMethods).toEqual(amr);
  });

  it('ignores a non-array amr value', async () => {
    const token = await entra.signIdToken(tokenOptions({ overrides: { amr: 'mfa' } }));
    const identity = await validate(token);
    expect(identity.mfaCompleted).toBe(false);
    expect(identity.authMethods).toBeNull();
  });

  it('drops amr values that are not short method names, so they are safe to log', async () => {
    const amr = ['pwd', 'x\nforged=1', 42, 'mfa'];
    const token = await entra.signIdToken(tokenOptions({ overrides: { amr } }));
    expect((await validate(token)).authMethods).toEqual(['pwd', 'mfa']);
  });

  it.each([
    ['personal Microsoft accounts', { tenantId: PERSONAL_TENANT }, 'personal_account'],
    ['a non-GUID tenant', { overrides: { tid: 'contoso' } }, 'invalid_tid'],
    ['an issuer from another tenant', { overrides: { tid: OTHER_TENANT } }, 'issuer_mismatch'],
    ['a missing object ID', { overrides: { oid: undefined } }, 'invalid_oid'],
    ['a non-GUID object ID', { overrides: { oid: 'someone@example.test' } }, 'invalid_oid'],
    ['a v1.0 token', { overrides: { ver: '1.0' } }, 'wrong_version'],
    ['a different nonce', { nonce: 'attacker-nonce' }, 'nonce_mismatch'],
    ['an expired token', { expiresIn: '-5m' }, 'verification_failed'],
  ] as const)('rejects %s', async (_name, changes, reason) => {
    expect(await rejection(await entra.signIdToken(tokenOptions(changes)))).toBe(reason);
  });

  it('rejects a token for another application', async () => {
    const token = await new SignJWT({ ver: '2.0', tid: TENANT, oid: OBJECT_ID, nonce: NONCE })
      .setProtectedHeader({ alg: 'RS256', kid: entra.keyId })
      .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
      .setAudience('22222222-2222-4222-8222-222222222222')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(entra.privateKey);
    expect(await rejection(token)).toBe('verification_failed');
  });

  it('rejects a token signed by a key Entra did not publish, even with a known key ID', async () => {
    const { privateKey } = await generateKeyPair('RS256');
    const forged = await entra.signIdToken(tokenOptions({ signWith: privateKey }));
    expect(await rejection(forged)).toBe('verification_failed');
  });

  it('rejects an unknown key ID', async () => {
    expect(await rejection(await entra.signIdToken(tokenOptions({ kid: 'unknown' })))).toBe(
      'unknown_key',
    );
  });

  it('rejects an unsigned token and a symmetric token, preventing algorithm confusion', async () => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'none', kid: entra.keyId })}.${encode({
      ver: '2.0',
      tid: TENANT,
      oid: OBJECT_ID,
      nonce: NONCE,
      aud: FAKE_CLIENT_ID,
      iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    })}.`;
    expect(await rejection(unsigned)).toBe('verification_failed');

    const symmetric = await new SignJWT({ ver: '2.0', tid: TENANT, oid: OBJECT_ID, nonce: NONCE })
      .setProtectedHeader({ alg: 'HS256', kid: entra.keyId })
      .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
      .setAudience(FAKE_CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('a'.repeat(32)));
    expect(await rejection(symmetric)).toBe('verification_failed');
  });

  it('returns a rejection for garbage rather than throwing unexpectedly', async () => {
    expect(await rejection('not-a-token')).toBe('malformed');
  });

  describe('signing key issuer (Microsoft multi-tenant rule)', () => {
    it.each([
      ['scoped to another tenant', `https://login.microsoftonline.com/${OTHER_TENANT}/v2.0`],
      ['scoped to personal accounts', `https://login.microsoftonline.com/${PERSONAL_TENANT}/v2.0`],
      ['with no issuer at all', undefined],
    ])('rejects a key %s', async (_name, issuer) => {
      entra.keysDocument = { keys: [{ ...entra.publicJwk, issuer }] };
      expect(await rejection(await entra.signIdToken(tokenOptions()))).toBe('key_issuer_mismatch');
    });

    it('accepts a key scoped to exactly this tenant', async () => {
      const issuer = `https://login.microsoftonline.com/${TENANT}/v2.0`;
      entra.keysDocument = { keys: [{ ...entra.publicJwk, issuer }] };
      expect(await rejection(await entra.signIdToken(tokenOptions()))).toBe('accepted');
    });
  });
});

describe('signing key cache', () => {
  let entra: FakeEntra;
  let now: number;
  let keys: EntraKeyStore;
  const MINUTE = 60 * 1000;

  beforeEach(async () => {
    entra = await FakeEntra.create();
    now = 1_000_000_000;
    keys = new EntraKeyStore(entra.fetch, () => now);
  });

  it('reuses keys rather than fetching them each time', async () => {
    await keys.find(entra.keyId);
    await keys.find(entra.keyId);
    expect(entra.keysFetched).toBe(1);
  });

  it('picks up a rotated key', async () => {
    await keys.find(entra.keyId);
    entra.keysDocument = { keys: [{ ...entra.publicJwk, kid: 'rotated' }] };
    now += 6 * MINUTE;
    expect((await keys.find('rotated'))?.kid).toBe('rotated');
  });

  it('limits refreshes when tokens carry unknown key IDs', async () => {
    await keys.find(entra.keyId);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect(await keys.find(`unknown-${attempt}`)).toBeUndefined();
    }
    expect(entra.keysFetched).toBe(1);
  });

  it('refreshes known keys after 24 hours', async () => {
    await keys.find(entra.keyId);
    now += 24 * 60 * MINUTE;
    await keys.find(entra.keyId);
    expect(entra.keysFetched).toBe(2);
  });

  it('reports Entra as unavailable when keys cannot be fetched', async () => {
    const failing = new EntraKeyStore(() => Promise.reject(new Error('network down')));
    await expect(failing.find('any')).rejects.toBeInstanceOf(EntraExchangeError);
  });
});

describe('code exchange', () => {
  let entra: FakeEntra;
  const input = {
    clientId: FAKE_CLIENT_ID,
    clientSecret: FAKE_CLIENT_SECRET,
    redirectUri: REDIRECT,
    code: 'the-code',
    codeVerifier: 'the-verifier',
  };

  beforeEach(async () => {
    entra = await FakeEntra.create();
  });

  it('sends the documented parameters and returns the ID token', async () => {
    entra.tokenResponse = () => Response.json({ id_token: 'the-id-token' });
    expect(await exchangeCodeForIdToken(entra.fetch, input)).toBe('the-id-token');
    expect(Object.fromEntries(entra.lastTokenRequest ?? [])).toEqual({
      client_id: FAKE_CLIENT_ID,
      client_secret: FAKE_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: REDIRECT,
      code_verifier: 'the-verifier',
      scope: 'openid profile email',
    });
  });

  it.each([
    [
      'a rejected code',
      () => Response.json({ error: 'invalid_grant' }, { status: 400 }),
      'rejected',
    ],
    ['an Entra outage', () => new Response('', { status: 503 }), 'unavailable'],
    ['a response with no ID token', () => Response.json({}), 'unavailable'],
    ['an unparseable response', () => new Response('<html>'), 'unavailable'],
  ])('classifies %s', async (_name, response, kind) => {
    entra.tokenResponse = response;
    await expect(exchangeCodeForIdToken(entra.fetch, input)).rejects.toMatchObject({ kind });
  });

  it('classifies a network failure as unavailable', async () => {
    await expect(
      exchangeCodeForIdToken(() => Promise.reject(new Error('down')), input),
    ).rejects.toMatchObject({ kind: 'unavailable' });
  });
});
