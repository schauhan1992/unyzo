import { jwtVerify, SignJWT } from 'jose';

export * from './entra.js';

export interface VerifiedIdentity {
  issuer: string;
  subject: string;
}

/** Turns a bearer token into a verified identity, or null. Never throws on a bad token. */
export interface AuthProvider {
  authenticate(token: string): Promise<VerifiedIdentity | null>;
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
