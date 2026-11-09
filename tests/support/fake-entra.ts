import { randomUUID } from 'node:crypto';
import { deriveFlowValues, ENTRA_ENDPOINTS, type FetchLike } from '@unyzo/auth';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

export const FAKE_CLIENT_ID = '11111111-1111-4111-8111-111111111111';
export const FAKE_CLIENT_SECRET = 'fake-client-secret-for-tests';
export const ISSUER_TEMPLATE = 'https://login.microsoftonline.com/{tenantid}/v2.0';

export interface TokenOptions {
  tenantId: string;
  objectId: string;
  nonce: string;
  amr?: string[] | null;
  overrides?: Record<string, unknown>;
  kid?: string;
  signWith?: CryptoKey;
  alg?: string;
  expiresIn?: string;
}

/**
 * Stands in for Microsoft at the HTTP boundary, using real RS256 keys and the documented token and
 * key document shapes. It proves Unyzo's own logic, not Microsoft's behaviour: see the runbook for
 * the live checks.
 */
export class FakeEntra {
  readonly keyId = 'fake-key-1';
  privateKey!: CryptoKey;
  publicJwk!: Record<string, unknown>;
  keysFetched = 0;
  keysDocument: unknown;
  tokenResponse: () => Promise<Response> | Response = () => Response.json({});
  lastTokenRequest: URLSearchParams | null = null;

  static async create(): Promise<FakeEntra> {
    const entra = new FakeEntra();
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    entra.privateKey = privateKey;
    // As Entra publishes them: no `alg`, and the issuer template on each key.
    entra.publicJwk = {
      ...(await exportJWK(publicKey)),
      kid: entra.keyId,
      use: 'sig',
      issuer: ISSUER_TEMPLATE,
    };
    entra.keysDocument = { keys: [entra.publicJwk] };
    return entra;
  }

  readonly fetch: FetchLike = async (url, init) => {
    if (url === ENTRA_ENDPOINTS.keys) {
      this.keysFetched += 1;
      return Response.json(this.keysDocument);
    }
    if (url === ENTRA_ENDPOINTS.token) {
      this.lastTokenRequest = new URLSearchParams(String(init?.body));
      return this.tokenResponse();
    }
    throw new Error(`Unexpected request to ${url}`);
  };

  signIdToken(options: TokenOptions): Promise<string> {
    const claims: Record<string, unknown> = {
      ver: '2.0',
      tid: options.tenantId,
      oid: options.objectId,
      nonce: options.nonce,
      name: 'Fake User',
      preferred_username: 'fake.user@example.test',
      ...(options.amr === null ? {} : { amr: options.amr ?? ['pwd', 'mfa'] }),
      ...options.overrides,
    };
    return new SignJWT(claims)
      .setProtectedHeader({ alg: options.alg ?? 'RS256', kid: options.kid ?? this.keyId })
      .setIssuer(`https://login.microsoftonline.com/${options.tenantId}/v2.0`)
      .setAudience(FAKE_CLIENT_ID)
      .setSubject(`pairwise-${randomUUID()}`)
      .setIssuedAt()
      .setExpirationTime(options.expiresIn ?? '1h')
      .sign(options.signWith ?? this.privateKey);
  }

  /** Makes the token endpoint answer the next exchange with this sign-in's ID token. */
  respondWithToken(flowSecret: string, options: Omit<TokenOptions, 'nonce'>): void {
    this.tokenResponse = async () =>
      Response.json({
        token_type: 'Bearer',
        access_token: 'opaque-microsoft-graph-token',
        id_token: await this.signIdToken({
          ...options,
          nonce: deriveFlowValues(flowSecret).nonce,
        }),
      });
  }
}
