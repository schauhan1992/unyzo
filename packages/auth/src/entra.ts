import { createHmac, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';

/**
 * Microsoft Entra sign-in for multi-tenant work accounts. See ADR-004. Endpoints were confirmed
 * against the live metadata document for the `organizations` authority.
 */
const AUTHORITY_HOST = 'https://login.microsoftonline.com';
const AUTHORITY = `${AUTHORITY_HOST}/organizations`;

export const ENTRA_ENDPOINTS = {
  authorize: `${AUTHORITY}/oauth2/v2.0/authorize`,
  token: `${AUTHORITY}/oauth2/v2.0/token`,
  logout: `${AUTHORITY}/oauth2/v2.0/logout`,
  keys: `${AUTHORITY}/discovery/v2.0/keys`,
} as const;

const PERSONAL_ACCOUNT_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FLOW_SECRET = /^[A-Za-z0-9_-]{43}$/;
const UPSTREAM_TIMEOUT_MS = 10_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface EntraClientConfig {
  clientId: string;
  redirectUri: string;
}

export function newFlowSecret(): string {
  return randomBytes(32).toString('base64url');
}

function derive(flowSecret: string, label: string): string {
  return createHmac('sha256', flowSecret).update(label).digest('base64url');
}

export interface FlowValues {
  state: string;
  nonce: string;
  codeVerifier: string;
  codeChallenge: string;
}

/** All per-sign-in values come from the secret held by the browser that started the flow. */
export function deriveFlowValues(flowSecret: string): FlowValues {
  if (!FLOW_SECRET.test(flowSecret)) throw new Error('Invalid flow secret');
  const codeVerifier = derive(flowSecret, 'pkce-verifier');
  return {
    state: derive(flowSecret, 'state'),
    nonce: derive(flowSecret, 'nonce'),
    codeVerifier,
    codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url'),
  };
}

export function flowStateMatches(flowSecret: string, state: string): boolean {
  if (!FLOW_SECRET.test(flowSecret)) return false;
  const expected = Buffer.from(deriveFlowValues(flowSecret).state);
  const received = Buffer.from(state);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export function buildAuthorizeUrl(config: EntraClientConfig, flowSecret: string): string {
  const flow = deriveFlowValues(flowSecret);
  const url = new URL(ENTRA_ENDPOINTS.authorize);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    response_type: 'code',
    redirect_uri: config.redirectUri,
    response_mode: 'query',
    // `profile` is required to receive `oid`. There is deliberately no `offline_access`.
    scope: 'openid profile email',
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: flow.codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

export function buildLogoutUrl(postLogoutRedirectUri: string): string {
  const url = new URL(ENTRA_ENDPOINTS.logout);
  url.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
  return url.toString();
}

/** `rejected`: the code or flow is not valid. `unavailable`: Entra could not be reached or failed. */
export class EntraExchangeError extends Error {
  constructor(readonly kind: 'rejected' | 'unavailable') {
    super(`Entra token exchange failed: ${kind}`);
  }
}

/** Redeems an authorization code. Error bodies are not surfaced because they may hold identifiers. */
export async function exchangeCodeForIdToken(
  fetchFn: FetchLike,
  input: EntraClientConfig & { clientSecret: string; code: string; codeVerifier: string },
): Promise<string> {
  let response: Response;
  try {
    response = await fetchFn(ENTRA_ENDPOINTS.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
        scope: 'openid profile email',
      }).toString(),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    throw new EntraExchangeError('unavailable');
  }
  if (response.status >= 500) throw new EntraExchangeError('unavailable');
  if (!response.ok) throw new EntraExchangeError('rejected');

  const body = (await response.json().catch(() => null)) as { id_token?: unknown } | null;
  if (typeof body?.id_token !== 'string') throw new EntraExchangeError('unavailable');
  return body.id_token;
}

type EntraKey = JWK & { kid: string; issuer?: string };

const KEY_CACHE_MS = 24 * 60 * 60 * 1000;
const MIN_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** Caches Entra's signing keys. An unknown key triggers a rate-limited refresh, for key rotation. */
export class EntraKeyStore {
  private keys = new Map<string, EntraKey>();
  private fetchedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly fetchFn: FetchLike,
    private readonly now: () => number = Date.now,
  ) {}

  async find(kid: string): Promise<EntraKey | undefined> {
    const age = this.now() - this.fetchedAt;
    const known = this.keys.get(kid);
    if (known && age < KEY_CACHE_MS) return known;
    if (age >= MIN_REFRESH_INTERVAL_MS) await this.refresh();
    return this.keys.get(kid);
  }

  private async refresh(): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchFn(ENTRA_ENDPOINTS.keys, {
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      throw new EntraExchangeError('unavailable');
    }
    if (!response.ok) throw new EntraExchangeError('unavailable');
    const document = (await response.json()) as { keys?: EntraKey[] };
    if (!Array.isArray(document.keys)) throw new EntraExchangeError('unavailable');
    this.keys = new Map(document.keys.map((key) => [key.kid, key]));
    this.fetchedAt = this.now();
  }
}

export class IdTokenRejectedError extends Error {
  constructor(readonly reason: string) {
    super(`ID token rejected: ${reason}`);
  }
}

export interface EntraIdentity {
  /** Stable key: the validated issuer (which contains the tenant) plus the object ID. */
  issuer: string;
  objectId: string;
  tenantId: string;
  mfaCompleted: boolean;
  /**
   * The token's `amr` values (such as `pwd`, `mfa`), or null when the claim is absent, which means
   * the app registration lacks the `amr` optional claim. For diagnosing MFA refusals.
   */
  authMethods: string[] | null;
  /** For display and prefill only. Never use these to identify or authorize a user. */
  displayName: string | null;
  username: string | null;
}

export async function validateIdToken(
  token: string,
  options: { clientId: string; nonce: string; keys: EntraKeyStore },
): Promise<EntraIdentity> {
  let kid: string | undefined;
  try {
    ({ kid } = decodeProtectedHeader(token));
  } catch {
    throw new IdTokenRejectedError('malformed');
  }
  if (!kid) throw new IdTokenRejectedError('missing_kid');
  const jwk = await options.keys.find(kid);
  if (!jwk) throw new IdTokenRejectedError('unknown_key');

  let payload;
  try {
    // Entra's published keys carry no `alg`, so it is fixed here and in the allowlist below.
    const key = await importJWK(jwk, 'RS256');
    ({ payload } = await jwtVerify(token, key, {
      audience: options.clientId,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'iss', 'nonce'],
      clockTolerance: 30,
    }));
  } catch {
    throw new IdTokenRejectedError('verification_failed');
  }

  const { tid, oid, iss, nonce, ver, amr, name, preferred_username: username } = payload;
  if (ver !== '2.0') throw new IdTokenRejectedError('wrong_version');
  if (typeof tid !== 'string' || !GUID.test(tid)) throw new IdTokenRejectedError('invalid_tid');
  if (tid === PERSONAL_ACCOUNT_TENANT) throw new IdTokenRejectedError('personal_account');
  if (typeof oid !== 'string' || !GUID.test(oid)) throw new IdTokenRejectedError('invalid_oid');

  const expectedIssuer = `${AUTHORITY_HOST}/${tid}/v2.0`;
  if (iss !== expectedIssuer) throw new IdTokenRejectedError('issuer_mismatch');
  // Microsoft's multi-tenant rule: the key must itself be scoped to this issuer.
  if (jwk.issuer?.replace('{tenantid}', tid) !== expectedIssuer) {
    throw new IdTokenRejectedError('key_issuer_mismatch');
  }
  if (nonce !== options.nonce) throw new IdTokenRejectedError('nonce_mismatch');

  // Only short method names such as `pwd` or `x509` are kept, so the values are safe to log.
  const authMethods = Array.isArray(amr)
    ? amr.filter((m): m is string => typeof m === 'string' && /^[a-z0-9]{1,16}$/.test(m))
    : null;
  return {
    issuer: expectedIssuer,
    objectId: oid,
    tenantId: tid,
    mfaCompleted: authMethods?.includes('mfa') ?? false,
    authMethods,
    displayName: typeof name === 'string' ? name : null,
    username: typeof username === 'string' ? username : null,
  };
}
