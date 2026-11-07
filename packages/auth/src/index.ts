import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTVerifyGetKey } from 'jose';

export interface VerifiedIdentity {
  issuer: string;
  subject: string;
}

/** Turns a bearer token into a verified identity, or null. Implementations must never throw on a bad token. */
export interface AuthProvider {
  authenticate(token: string): Promise<VerifiedIdentity | null>;
}

const ASYMMETRIC_ALGORITHMS = ['RS256', 'PS256', 'ES256'];

export interface OidcOptions {
  issuer: string;
  audience: string;
  /** Resolves signing keys. Use oidcRemoteKeys in production. */
  keys: JWTVerifyGetKey;
}

export function oidcRemoteKeys(jwksUri: string): JWTVerifyGetKey {
  const url = new URL(jwksUri);
  if (url.protocol !== 'https:') throw new Error('OIDC JWKS URI must use https');
  return createRemoteJWKSet(url);
}

export class OidcJwtAuthProvider implements AuthProvider {
  constructor(private readonly options: OidcOptions) {}

  async authenticate(token: string): Promise<VerifiedIdentity | null> {
    try {
      const { payload } = await jwtVerify(token, this.options.keys, {
        issuer: this.options.issuer,
        audience: this.options.audience,
        algorithms: ASYMMETRIC_ALGORITHMS,
        requiredClaims: ['exp', 'sub'],
      });
      if (!payload.sub) return null;
      return { issuer: this.options.issuer, subject: payload.sub };
    } catch {
      return null;
    }
  }
}

export const DEV_ISSUER = 'urn:unyzo:dev';
const DEV_AUDIENCE = 'unyzo-dev';
const MIN_DEV_SECRET_LENGTH = 32;

/** Local sign-in for synthetic seeded users. Cannot be constructed in production. */
export class DevAuthProvider implements AuthProvider {
  private readonly key: Uint8Array;

  constructor(
    secret: string,
    nodeEnv: string | undefined,
    private readonly lifetime = '8h',
  ) {
    if (nodeEnv === 'production') {
      throw new Error('DevAuthProvider must not be used in production');
    }
    if (secret.length < MIN_DEV_SECRET_LENGTH) {
      throw new Error(`DEV_AUTH_SECRET must be at least ${MIN_DEV_SECRET_LENGTH} characters`);
    }
    this.key = new TextEncoder().encode(secret);
  }

  issue(subject: string): Promise<string> {
    return new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(DEV_ISSUER)
      .setAudience(DEV_AUDIENCE)
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime(this.lifetime)
      .sign(this.key);
  }

  async authenticate(token: string): Promise<VerifiedIdentity | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        issuer: DEV_ISSUER,
        audience: DEV_AUDIENCE,
        algorithms: ['HS256'],
        requiredClaims: ['exp', 'sub'],
      });
      if (!payload.sub) return null;
      return { issuer: DEV_ISSUER, subject: payload.sub };
    } catch {
      return null;
    }
  }
}
