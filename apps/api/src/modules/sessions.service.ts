import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { AuthProvider, VerifiedIdentity } from '@unyzo/auth';
import { sessions } from '@unyzo/database';
import { withSessionTransaction, withUserTransaction } from '@unyzo/tenancy';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import type pg from 'pg';
import { PG_POOL } from '../tokens.js';

const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;
const SESSION_TOKEN = /^[A-Za-z0-9_-]{43}$/;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Opaque, revocable Unyzo sessions. Only the token's hash is ever stored (ADR-004). */
@Injectable()
export class SessionsService implements AuthProvider {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async create(
    userId: string,
    identity: VerifiedIdentity,
  ): Promise<{ token: string; expiresAt: Date }> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS);
    await withUserTransaction(this.pool, userId, (db) =>
      db.insert(sessions).values({
        id: randomUUID(),
        tokenHash: hashToken(token),
        userId,
        issuer: identity.issuer,
        subject: identity.subject,
        expiresAt,
      }),
    );
    return { token, expiresAt };
  }

  async authenticate(token: string): Promise<VerifiedIdentity | null> {
    if (!SESSION_TOKEN.test(token)) return null;
    const tokenHash = hashToken(token);
    return withSessionTransaction(this.pool, tokenHash, async (db) => {
      const [row] = await db
        .select({ issuer: sessions.issuer, subject: sessions.subject })
        .from(sessions)
        .where(
          and(
            eq(sessions.tokenHash, tokenHash),
            isNull(sessions.revokedAt),
            gt(sessions.expiresAt, sql`now()`),
          ),
        );
      return row ?? null;
    });
  }

  /** Safe to repeat. A token that matches no session changes nothing. */
  async revoke(token: string): Promise<void> {
    if (!SESSION_TOKEN.test(token)) return;
    const tokenHash = hashToken(token);
    await withSessionTransaction(this.pool, tokenHash, (db) =>
      db
        .update(sessions)
        .set({ revokedAt: new Date() })
        .where(and(eq(sessions.tokenHash, tokenHash), isNull(sessions.revokedAt))),
    );
  }
}
