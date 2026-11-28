import { z } from 'zod';

const base = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Where secrets come from (ADR-023). Production must use Key Vault.
  SECRETS_PROVIDER: z.enum(['env', 'keyvault']).default('env'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1),
  // Where Microsoft returns the browser after sign-in and consent. Production must use https.
  WEB_BASE_URL: z
    .url({ protocol: /^https?$/ })
    .default('http://localhost:3100')
    .transform((url) => url.replace(/\/+$/, '')),
  // The inventory app registration (ADR-009, plan D5). Optional: without it, connecting is
  // unavailable and says so.
  MICROSOFT_INVENTORY_CLIENT_ID: z.uuid().optional(),
  MICROSOFT_INVENTORY_CLIENT_SECRET: z.string().min(1).optional(),
  // The separate actions app, for license changes (D22, ADR-026). Optional: without it, write access
  // can't be allowed, and the screens say so.
  MICROSOFT_ACTIONS_CLIENT_ID: z.uuid().optional(),
  MICROSOFT_ACTIONS_CLIENT_SECRET: z.string().min(1).optional(),
});

const auth = z.discriminatedUnion('AUTH_PROVIDER', [
  z.object({ AUTH_PROVIDER: z.literal('dev'), DEV_AUTH_SECRET: z.string().min(32) }),
  z.object({
    AUTH_PROVIDER: z.literal('entra'),
    ENTRA_CLIENT_ID: z.uuid(),
    ENTRA_CLIENT_SECRET: z.string().min(1),
  }),
]);

export type ApiConfig = z.output<typeof base> & z.output<typeof auth>;

/** Validates the environment once at startup. Fails closed on unsafe combinations. */
export function loadConfig(env: Record<string, string | undefined>): ApiConfig {
  const result = z.intersection(base, auth).safeParse(env);
  if (!result.success) {
    // Names and reasons only: the invalid values may be secrets.
    const problems = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid API configuration:\n${problems.join('\n')}`);
  }
  const config = result.data;
  if (
    (config.MICROSOFT_INVENTORY_CLIENT_ID === undefined) !==
    (config.MICROSOFT_INVENTORY_CLIENT_SECRET === undefined)
  ) {
    throw new Error(
      'Invalid API configuration: set both MICROSOFT_INVENTORY_CLIENT_ID and MICROSOFT_INVENTORY_CLIENT_SECRET, or neither',
    );
  }
  if (
    (config.MICROSOFT_ACTIONS_CLIENT_ID === undefined) !==
    (config.MICROSOFT_ACTIONS_CLIENT_SECRET === undefined)
  ) {
    throw new Error(
      'Invalid API configuration: set both MICROSOFT_ACTIONS_CLIENT_ID and MICROSOFT_ACTIONS_CLIENT_SECRET, or neither',
    );
  }
  if (
    config.MICROSOFT_ACTIONS_CLIENT_ID !== undefined &&
    config.MICROSOFT_ACTIONS_CLIENT_ID === config.MICROSOFT_INVENTORY_CLIENT_ID
  ) {
    throw new Error(
      'Invalid API configuration: the actions app must be a separate app registration from the inventory app',
    );
  }
  if (config.NODE_ENV === 'production') {
    if (config.AUTH_PROVIDER === 'dev') {
      throw new Error('Invalid API configuration: AUTH_PROVIDER=dev is not allowed in production');
    }
    if (config.SECRETS_PROVIDER !== 'keyvault') {
      throw new Error('Invalid API configuration: production must read secrets from Key Vault');
    }
    if (!config.WEB_BASE_URL.startsWith('https://')) {
      throw new Error('Invalid API configuration: WEB_BASE_URL must use https in production');
    }
  }
  return config;
}
