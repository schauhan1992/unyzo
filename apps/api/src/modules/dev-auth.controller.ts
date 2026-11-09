import { Body, Controller, Inject } from '@nestjs/common';
import { DevAuthProvider, type AuthProvider } from '@unyzo/auth';
import { DEV_USERS, routes } from '@unyzo/contracts';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { AUTH_PROVIDER } from '../tokens.js';

/** Registered only when AUTH_PROVIDER=dev, which configuration refuses in production. */
@Controller()
export class DevAuthController {
  constructor(@Inject(AUTH_PROVIDER) private readonly authProvider: AuthProvider) {}

  @Contract(routes.devUsers)
  listUsers(): { data: typeof DEV_USERS } {
    return { data: DEV_USERS };
  }

  @Contract(routes.devToken)
  async issueToken(
    @Body(new ZodPipe(routes.devToken.body)) body: z.output<typeof routes.devToken.body>,
  ): Promise<{ token: string }> {
    if (!(this.authProvider instanceof DevAuthProvider)) {
      throw new Error('Dev auth routes require the dev auth provider');
    }
    return { token: await this.authProvider.issue(body.subject) };
  }
}
