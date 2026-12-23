import { z } from 'zod';

const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const MAX_OFFSET_HOURS = 14;

const yearInRange = (value: string) => {
  const year = Number(value.slice(0, 4));
  return year >= MIN_YEAR && year <= MAX_YEAR;
};
const offsetInRange = (value: string) => {
  const offset = /[+-](\d{2}):?(\d{2})$/.exec(value);
  return !offset || Number(offset[1]) + Number(offset[2]) / 60 <= MAX_OFFSET_HOURS;
};
const yearMessage = `Year must be between ${MIN_YEAR} and ${MAX_YEAR}`;

export const bearerSecurity = [{ bearerAuth: [] }];
export const RoleEnum = z.enum(['admin', 'staff', 'client']);
export type Role = z.infer<typeof RoleEnum>;
export const OrgParams = z.object({ orgId: z.uuid() });
export const Email = z
  .email()
  .max(254)
  .meta({ examples: ['client@aurora.test'] })
  .transform((value) => value.toLowerCase());

/** Trimmed text that PostgreSQL can store: NUL characters are rejected. */
export const text = (min: number, max: number) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((value) => !value.includes('\0'), 'Must not contain NUL characters');

export const Instant = z.iso
  .datetime({ offset: true })
  .refine(yearInRange, yearMessage)
  .refine(offsetInRange, `Offset must not exceed ${MAX_OFFSET_HOURS} hours`)
  .describe('ISO-8601 instant with offset, e.g. 2027-03-02T13:00:00-03:00');
export const LocalDate = z.iso
  .date()
  .refine(yearInRange, yearMessage)
  .describe('Local date in the organization timezone (YYYY-MM-DD)');

const ErrorOut = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
    requestId: z.string(),
  }),
});
export const errorResponses = { '4xx': ErrorOut, '5xx': ErrorOut };
