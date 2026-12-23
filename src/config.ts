import { z } from 'zod';

const emptyAsUndefined = (value: unknown) => (value === '' ? undefined : value);

const ConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().default('127.0.0.1'),
    DATABASE_URL: z.string().url(),
    JWT_SECRET: z
      .string()
      .min(32, 'JWT_SECRET must be at least 32 characters')
      .refine(
        (value) => !value.startsWith('change-me-') && value.trim().length >= 32,
        'Generate a new JWT secret before starting the API',
      ),
    TRUSTED_PROXIES: z
      .string()
      .optional()
      .transform(
        (value) =>
          value
            ?.split(',')
            .map((ip) => ip.trim())
            .filter(Boolean) ?? [],
      )
      .pipe(z.array(z.union([z.ipv4(), z.ipv6()]))),
    JWT_EXPIRES_IN: z
      .string()
      .regex(/^[1-9]\d*[smhd]$/, 'Use a number and a unit, e.g. 15m or 1h')
      .default('1h'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
    METRICS_TOKEN: z.preprocess(emptyAsUndefined, z.string().trim().min(16).optional()),
    DEMO_MODE: z.stringbool().default(false),
    SMTP_URL: z.preprocess(emptyAsUndefined, z.url({ protocol: /^smtps?$/ }).optional()),
    MAIL_FROM: z.string().min(3).default('Booking Platform <no-reply@booking.test>'),
  })
  .refine((config) => config.NODE_ENV !== 'production' || config.DEMO_MODE || config.SMTP_URL, {
    path: ['SMTP_URL'],
    message: 'Required in production',
  });

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}
