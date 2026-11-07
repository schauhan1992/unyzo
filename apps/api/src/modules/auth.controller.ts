import { Controller, Get, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { buildLogoutUrl } from '@unyzo/auth';
import type { ApiConfig } from '../config.js';
import { AuthenticatedOnly, bearerToken, Public } from '../http/access.js';
import type { UnyzoRequest } from '../http/request.js';
import { API_CONFIG } from '../tokens.js';
import { SessionsService } from './sessions.service.js';

@Controller('v1/auth')
export class AuthController {
  constructor(
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  /** Tells the sign-in page which method to offer. */
  @Public()
  @Get('options')
  options(): { provider: ApiConfig['AUTH_PROVIDER'] } {
    return { provider: this.config.AUTH_PROVIDER };
  }

  @AuthenticatedOnly()
  @Post('sign-out')
  @HttpCode(200)
  async signOut(@Req() request: UnyzoRequest): Promise<{ logoutUrl: string | null }> {
    if (this.config.AUTH_PROVIDER !== 'entra') return { logoutUrl: null };
    const token = bearerToken(request);
    if (token) await this.sessions.revoke(token);
    return { logoutUrl: buildLogoutUrl(`${this.config.WEB_BASE_URL}/sign-in`) };
  }
}
