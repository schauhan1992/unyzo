import { z } from 'zod';

const base = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1),
  ORG_SELF_SERVICE_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

const auth = z.discriminatedUnion('AUTH_PROVIDER', [
  z.object({ AUTH_PROVIDER: z.literal('dev'), DEV_AUTH_SECRET: z.string().min(32) }),
  z.object({
    AUTH_PROVIDER: z.literal('entra'),
    ENTRA_CLIENT_ID: z.uuid(),
    ENTRA_CLIENT_SECRET: z.string().min(1),
    WEB_BASE_URL: z.url({ protocol: /^https?$/ }).transform((url) => url.replace(/\/+$/, '')),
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
  if (config.NODE_ENV === 'production') {
    if (config.AUTH_PROVIDER === 'dev') {
      throw new Error('Invalid API configuration: AUTH_PROVIDER=dev is not allowed in production');
    }
    if (!config.WEB_BASE_URL.startsWith('https://')) {
      throw new Error('Invalid API configuration: WEB_BASE_URL must use https in production');
    }
  }
  return config;
}
