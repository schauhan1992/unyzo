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
    AUTH_PROVIDER: z.literal('oidc'),
    OIDC_ISSUER: z.url(),
    OIDC_AUDIENCE: z.string().min(1),
    OIDC_JWKS_URI: z.url({ protocol: /^https$/ }),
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
  if (result.data.AUTH_PROVIDER === 'dev' && result.data.NODE_ENV === 'production') {
    throw new Error('Invalid API configuration: AUTH_PROVIDER=dev is not allowed in production');
  }
  return result.data;
}
