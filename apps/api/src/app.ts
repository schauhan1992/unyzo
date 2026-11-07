import 'reflect-metadata';
import {
  type DynamicModule,
  Inject,
  type LoggerService,
  Module,
  type OnModuleDestroy,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  DevAuthProvider,
  OidcJwtAuthProvider,
  oidcRemoteKeys,
  type AuthProvider,
} from '@unyzo/auth';
import { assertRlsEnforceable } from '@unyzo/tenancy';
import pg from 'pg';
import type { ApiConfig } from './config.js';
import { AccessGuard } from './http/access.js';
import { ApiExceptionFilter } from './http/errors.js';
import { correlationMiddleware } from './http/request.js';
import { AuditController } from './modules/audit.controller.js';
import { DevAuthController } from './modules/dev-auth.controller.js';
import { HealthController } from './modules/health.controller.js';
import { MeController } from './modules/me.controller.js';
import { OrganizationsController } from './modules/organizations.controller.js';
import { OrganizationsService } from './modules/organizations.service.js';
import { API_CONFIG, AUTH_PROVIDER, PG_POOL } from './tokens.js';

function createAuthProvider(config: ApiConfig): AuthProvider {
  if (config.AUTH_PROVIDER === 'dev') {
    return new DevAuthProvider(config.DEV_AUTH_SECRET, config.NODE_ENV);
  }
  return new OidcJwtAuthProvider({
    issuer: config.OIDC_ISSUER,
    audience: config.OIDC_AUDIENCE,
    keys: oidcRemoteKeys(config.OIDC_JWKS_URI),
  });
}

class PoolLifecycle implements OnModuleDestroy {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}

@Module({})
class AppModule {
  static forRoot(config: ApiConfig): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        HealthController,
        MeController,
        OrganizationsController,
        AuditController,
        ...(config.AUTH_PROVIDER === 'dev' ? [DevAuthController] : []),
      ],
      providers: [
        { provide: API_CONFIG, useValue: config },
        { provide: AUTH_PROVIDER, useFactory: () => createAuthProvider(config) },
        {
          provide: PG_POOL,
          useFactory: async () => {
            const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
            try {
              await assertRlsEnforceable(pool);
            } catch (error) {
              await pool.end();
              throw error;
            }
            return pool;
          },
        },
        PoolLifecycle,
        OrganizationsService,
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
      ],
    };
  }
}

export async function createApp(
  config: ApiConfig,
  logger: LoggerService | false = false,
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), {
    logger,
    // Startup failures, such as a privileged database role, must surface instead of exiting.
    abortOnError: false,
  });
  app.disable('x-powered-by');
  app.use(correlationMiddleware);
  return app;
}
