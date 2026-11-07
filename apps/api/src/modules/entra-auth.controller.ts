import { Body, Controller, HttpCode, Inject, Logger, Post } from '@nestjs/common';
import {
  buildAuthorizeUrl,
  deriveFlowValues,
  EntraExchangeError,
  EntraKeyStore,
  exchangeCodeForIdToken,
  flowStateMatches,
  IdTokenRejectedError,
  newFlowSecret,
  validateIdToken,
  type FetchLike,
} from '@unyzo/auth';
import { externalIdentities, users } from '@unyzo/database';
import { withIdentityLookupTransaction, withUserTransaction } from '@unyzo/tenancy';
import { and, eq } from 'drizzle-orm';
import type pg from 'pg';
import { z } from 'zod';
import type { ApiConfig } from '../config.js';
import { Public } from '../http/access.js';
import { ApiError } from '../http/errors.js';
import { CorrelationId } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { API_CONFIG, ENTRA_FETCH, PG_POOL } from '../tokens.js';
import { SessionsService } from './sessions.service.js';

const callbackBody = z.strictObject({
  code: z.string().min(1).max(8192),
  state: z.string().min(1).max(200),
  flowSecret: z.string().min(1).max(200),
});

export const ENTRA_CALLBACK_PATH = '/auth/callback';

/** Registered only when AUTH_PROVIDER=entra. */
@Controller('v1/auth/entra')
export class EntraAuthController {
  private readonly logger = new Logger('EntraAuth');
  private readonly keys: EntraKeyStore;
  private readonly entra: { clientId: string; clientSecret: string; redirectUri: string };

  constructor(
    @Inject(API_CONFIG) config: ApiConfig,
    @Inject(ENTRA_FETCH) private readonly fetchFn: FetchLike,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {
    if (config.AUTH_PROVIDER !== 'entra') {
      throw new Error('Entra routes require AUTH_PROVIDER=entra');
    }
    this.entra = {
      clientId: config.ENTRA_CLIENT_ID,
      clientSecret: config.ENTRA_CLIENT_SECRET,
      redirectUri: `${config.WEB_BASE_URL}${ENTRA_CALLBACK_PATH}`,
    };
    this.keys = new EntraKeyStore(fetchFn);
  }

  /** The caller keeps flowSecret in a browser-bound cookie and returns it at the callback. */
  @Public()
  @Post('start')
  @HttpCode(200)
  start(): { authorizeUrl: string; flowSecret: string } {
    const flowSecret = newFlowSecret();
    return { authorizeUrl: buildAuthorizeUrl(this.entra, flowSecret), flowSecret };
  }

  @Public()
  @Post('callback')
  @HttpCode(200)
  async callback(
    @Body(new ZodPipe(callbackBody)) body: z.output<typeof callbackBody>,
    @CorrelationId() correlationId: string,
  ): Promise<{ sessionToken: string; expiresAt: string }> {
    const invalidFlow = new ApiError(
      400,
      'AUTH_FLOW_INVALID',
      'That sign-in could not be completed',
    );
    if (!flowStateMatches(body.flowSecret, body.state)) throw invalidFlow;
    const flow = deriveFlowValues(body.flowSecret);

    let identity;
    try {
      const idToken = await exchangeCodeForIdToken(this.fetchFn, {
        ...this.entra,
        code: body.code,
        codeVerifier: flow.codeVerifier,
      });
      identity = await validateIdToken(idToken, {
        clientId: this.entra.clientId,
        nonce: flow.nonce,
        keys: this.keys,
      });
    } catch (error) {
      if (error instanceof EntraExchangeError && error.kind === 'unavailable') {
        this.logger.warn(`Entra unavailable correlationId=${correlationId}`);
        throw new ApiError(502, 'AUTH_UPSTREAM_FAILED', 'Microsoft sign-in is unavailable');
      }
      if (error instanceof EntraExchangeError || error instanceof IdTokenRejectedError) {
        const reason = error instanceof IdTokenRejectedError ? error.reason : error.kind;
        this.logger.warn(`Sign-in rejected reason=${reason} correlationId=${correlationId}`);
        throw invalidFlow;
      }
      throw error;
    }

    if (!identity.mfaCompleted) {
      this.logger.warn(`Sign-in without MFA correlationId=${correlationId}`);
      throw new ApiError(403, 'MFA_REQUIRED', 'Multi-factor authentication is required');
    }

    const verified = { issuer: identity.issuer, subject: identity.objectId };
    const userId = await this.findActiveUser(verified);
    if (!userId) {
      this.logger.warn(`Sign-in by unprovisioned identity correlationId=${correlationId}`);
      throw new ApiError(403, 'IDENTITY_NOT_PROVISIONED', 'This account has no access to Unyzo', {
        tenantId: identity.tenantId,
        objectId: identity.objectId,
      });
    }

    const session = await this.sessions.create(userId, verified);
    this.logger.log(`Sign-in succeeded userId=${userId} correlationId=${correlationId}`);
    return { sessionToken: session.token, expiresAt: session.expiresAt.toISOString() };
  }

  private async findActiveUser(identity: { issuer: string; subject: string }) {
    const userId = await withIdentityLookupTransaction(this.pool, identity, async (db) => {
      const [row] = await db
        .select({ userId: externalIdentities.userId })
        .from(externalIdentities)
        .where(
          and(
            eq(externalIdentities.issuer, identity.issuer),
            eq(externalIdentities.subject, identity.subject),
          ),
        );
      return row?.userId;
    });
    if (!userId) return undefined;
    const status = await withUserTransaction(this.pool, userId, async (db) => {
      const [row] = await db
        .select({ status: users.status })
        .from(users)
        .where(eq(users.id, userId));
      return row?.status;
    });
    return status === 'ACTIVE' ? userId : undefined;
  }
}
