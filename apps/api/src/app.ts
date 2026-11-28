import 'reflect-metadata';
import {
  type DynamicModule,
  Inject,
  type LoggerService,
  Module,
  type OnModuleDestroy,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DevAuthProvider, type AuthProvider, type FetchLike } from '@unyzo/auth';
import { assertRlsEnforceable } from '@unyzo/tenancy';
import pg from 'pg';
import type { ApiConfig } from './config.js';
import { AccessGuard } from './http/access.js';
import { ResponseContractInterceptor } from './http/contract.js';
import { ApiExceptionFilter } from './http/errors.js';
import { correlationMiddleware } from './http/request.js';
import { AuditController } from './modules/audit.controller.js';
import { AuthController } from './modules/auth.controller.js';
import { DevAuthController } from './modules/dev-auth.controller.js';
import { EntraAuthController } from './modules/entra-auth.controller.js';
import { HealthController } from './modules/health.controller.js';
import { MeController } from './modules/me.controller.js';
import { OrganizationsController } from './modules/organizations.controller.js';
import { OrganizationsService } from './modules/organizations.service.js';
import { FeatureFlagsService } from './modules/feature-flags.service.js';
import { PlatformFeatureFlagsController } from './modules/platform-feature-flags.controller.js';
import { PartnersController } from './modules/partners.controller.js';
import { PartnersService } from './modules/partners.service.js';
import { PortfolioController } from './modules/portfolio.controller.js';
import { PortfolioService } from './modules/portfolio.service.js';
import { PlatformOptimizationController } from './modules/platform-optimization.controller.js';
import { PlatformOptimizationService } from './modules/platform-optimization.service.js';
import { SessionsService } from './modules/sessions.service.js';
import {
  API_CONFIG,
  AUTH_PROVIDER,
  ENTRA_FETCH,
  MICROSOFT_ACTIONS_GRAPH,
  MICROSOFT_GRAPH,
  PG_POOL,
} from './tokens.js';
import { LicenseChangesController } from './modules/license-changes.controller.js';
import { LicenseChangesService } from './modules/license-changes.service.js';
import { OffboardingController } from './modules/offboarding.controller.js';
import { OffboardingService } from './modules/offboarding.service.js';
import { ReconciliationController } from './modules/reconciliation.controller.js';
import { ReconciliationService } from './modules/reconciliation.service.js';
import { ConnectionsController } from './modules/connections.controller.js';
import { ConnectionsService } from './modules/connections.service.js';
import { InventoryController } from './modules/inventory.controller.js';
import { InventoryService } from './modules/inventory.service.js';
import { CommercialController } from './modules/commercial.controller.js';
import { CommercialService } from './modules/commercial.service.js';
import { OptimizationController } from './modules/optimization.controller.js';
import { OptimizationService } from './modules/optimization.service.js';
import { GraphClient, type GraphClientOptions } from '@unyzo/microsoft-graph';

export interface AppOverrides {
  /** Replaces the HTTP client used to call Microsoft, so tests can run against a fake Entra. */
  entraFetch?: FetchLike;
  /** Graph client settings, so tests can avoid real waits. */
  graphOptions?: GraphClientOptions;
}

class PoolLifecycle implements OnModuleDestroy {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}

const SHARED_CONTROLLERS = [
  InventoryController,
  CommercialController,
  OptimizationController,
  ConnectionsController,
  HealthController,
  AuthController,
  MeController,
  OrganizationsController,
  AuditController,
  PlatformFeatureFlagsController,
  PlatformOptimizationController,
  PartnersController,
  PortfolioController,
  LicenseChangesController,
  ReconciliationController,
  OffboardingController,
];

/** Every controller the API can register, for the contract coverage test. */
export const ALL_CONTROLLERS = [...SHARED_CONTROLLERS, DevAuthController, EntraAuthController];

@Module({})
class AppModule {
  static forRoot(config: ApiConfig, overrides: AppOverrides): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        ...SHARED_CONTROLLERS,
        config.AUTH_PROVIDER === 'dev' ? DevAuthController : EntraAuthController,
      ],
      providers: [
        // Production skips response checking. Tests and development run it on every response.
        ...(config.NODE_ENV === 'production'
          ? []
          : [{ provide: APP_INTERCEPTOR, useClass: ResponseContractInterceptor }]),
        { provide: API_CONFIG, useValue: config },
        {
          provide: AUTH_PROVIDER,
          inject: [SessionsService],
          useFactory: (sessions: SessionsService): AuthProvider =>
            config.AUTH_PROVIDER === 'dev'
              ? new DevAuthProvider(config.DEV_AUTH_SECRET, config.NODE_ENV)
              : sessions,
        },
        {
          provide: ENTRA_FETCH,
          useValue: overrides.entraFetch ?? ((url: string, init?: RequestInit) => fetch(url, init)),
        },
        SessionsService,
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
        FeatureFlagsService,
        ConnectionsService,
        InventoryService,
        CommercialService,
        OptimizationService,
        PlatformOptimizationService,
        PartnersService,
        PortfolioService,
        LicenseChangesService,
        ReconciliationService,
        OffboardingService,
        {
          provide: MICROSOFT_GRAPH,
          inject: [ENTRA_FETCH],
          useFactory: (fetchFn: FetchLike) =>
            config.MICROSOFT_INVENTORY_CLIENT_ID && config.MICROSOFT_INVENTORY_CLIENT_SECRET
              ? new GraphClient(
                  fetchFn,
                  {
                    clientId: config.MICROSOFT_INVENTORY_CLIENT_ID,
                    clientSecret: config.MICROSOFT_INVENTORY_CLIENT_SECRET,
                  },
                  overrides.graphOptions,
                )
              : null,
        },
        {
          provide: MICROSOFT_ACTIONS_GRAPH,
          inject: [ENTRA_FETCH],
          useFactory: (fetchFn: FetchLike) =>
            config.MICROSOFT_ACTIONS_CLIENT_ID && config.MICROSOFT_ACTIONS_CLIENT_SECRET
              ? new GraphClient(
                  fetchFn,
                  {
                    clientId: config.MICROSOFT_ACTIONS_CLIENT_ID,
                    clientSecret: config.MICROSOFT_ACTIONS_CLIENT_SECRET,
                  },
                  overrides.graphOptions,
                )
              : null,
        },
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
      ],
    };
  }
}

export async function createApp(
  config: ApiConfig,
  logger: LoggerService | false = false,
  overrides: AppOverrides = {},
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.forRoot(config, overrides),
    {
      logger,
      // Startup failures, such as a privileged database role, must surface instead of exiting.
      abortOnError: false,
    },
  );
  app.disable('x-powered-by');
  app.use(correlationMiddleware);
  return app;
}
