import { Controller, Inject, Req } from '@nestjs/common';
import { buildLogoutUrl } from '@unyzo/auth';
import { routes } from '@unyzo/contracts';
import type { ApiConfig } from '../config.js';
import { bearerToken } from '../http/access.js';
import { Contract } from '../http/contract.js';
import type { UnyzoRequest } from '../http/request.js';
import { API_CONFIG } from '../tokens.js';
import { SessionsService } from './sessions.service.js';

@Controller()
export class AuthController {
  constructor(
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  /** Tells the sign-in page which method to offer. */
  @Contract(routes.authOptions)
  options(): { provider: ApiConfig['AUTH_PROVIDER'] } {
    return { provider: this.config.AUTH_PROVIDER };
  }

  @Contract(routes.signOut)
  async signOut(@Req() request: UnyzoRequest): Promise<{ logoutUrl: string | null }> {
    if (this.config.AUTH_PROVIDER !== 'entra') return { logoutUrl: null };
    const token = bearerToken(request);
    if (token) await this.sessions.revoke(token);
    return { logoutUrl: buildLogoutUrl(`${this.config.WEB_BASE_URL}/sign-in`) };
  }
}
