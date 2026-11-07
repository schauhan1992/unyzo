import { Body, Controller, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { DevAuthProvider, type AuthProvider } from '@unyzo/auth';
import { z } from 'zod';
import { Public } from '../http/access.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { AUTH_PROVIDER } from '../tokens.js';

/** Synthetic users from database/seeds/dev.sql. These are not real accounts. */
const DEV_USERS = [
  { subject: 'acme-owner', label: 'Asha, owner of Acme Widgets' },
  { subject: 'acme-auditor', label: 'Ravi, read-only auditor at Acme Widgets' },
  { subject: 'northwind-owner', label: 'Nia, owner of Northwind Traders' },
  { subject: 'bluebridge-tech', label: 'Tej, technician at Bluebridge MSP' },
  { subject: 'platform-admin', label: 'Priya, Unyzo platform admin' },
] as const;

const tokenRequest = z.strictObject({
  subject: z.enum(DEV_USERS.map((user) => user.subject)),
});

/** Registered only when AUTH_PROVIDER=dev, which configuration refuses in production. */
@Controller('v1/dev-auth')
export class DevAuthController {
  constructor(@Inject(AUTH_PROVIDER) private readonly authProvider: AuthProvider) {}

  @Public()
  @Get('users')
  listUsers(): { data: typeof DEV_USERS } {
    return { data: DEV_USERS };
  }

  @Public()
  @Post('token')
  @HttpCode(200)
  async issueToken(
    @Body(new ZodPipe(tokenRequest)) body: z.output<typeof tokenRequest>,
  ): Promise<{ token: string }> {
    if (!(this.authProvider instanceof DevAuthProvider)) {
      throw new Error('Dev auth routes require the dev auth provider');
    }
    return { token: await this.authProvider.issue(body.subject) };
  }
}
