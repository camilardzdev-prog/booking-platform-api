import { Algorithm, hash } from '@node-rs/argon2';
import type { PoolClient } from 'pg';
import { withTransaction, type Pool } from './lib/db.js';

export const DEMO_PASSWORD = 'demo-password-2027';
const LOCK_ID = 727_002;
const USERS = [
  { email: 'admin@aurora.test', name: 'Valeria Ríos' },
  { email: 'staff@aurora.test', name: 'Tomás Ibarra' },
  { email: 'client@aurora.test', name: 'Julieta Paz' },
  { email: 'admin@norte.test', name: 'Diego Funes' },
];
export const DEMO_EMAILS = USERS.map((user) => user.email);
const ORGANIZATIONS = [
  {
    name: 'Estudio Aurora',
    slug: 'estudio-aurora',
    timezone: 'America/Argentina/Buenos_Aires',
    members: {
      'admin@aurora.test': 'admin',
      'staff@aurora.test': 'staff',
      'client@aurora.test': 'client',
    },
    professionals: [
      {
        name: 'Camila Sosa',
        hours: [
          { days: [1, 2, 3, 4, 5], start: '09:00', end: '13:00' },
          { days: [1, 2, 3, 4, 5], start: '14:00', end: '18:00' },
        ],
      },
      { name: 'Bruno Medina', hours: [{ days: [2, 4, 6], start: '10:00', end: '19:00' }] },
    ],
    services: [
      { name: 'Corte y peinado', minutes: 60, cents: 2_500_000 },
      { name: 'Manicura', minutes: 45, cents: 1_200_000 },
      { name: 'Coloración', minutes: 120, cents: 6_000_000 },
    ],
    booking: { professional: 'Camila Sosa', service: 'Corte y peinado' },
  },
  {
    name: 'Barbería Norte',
    slug: 'barberia-norte',
    timezone: 'America/Argentina/Cordoba',
    members: { 'admin@norte.test': 'admin', 'client@aurora.test': 'client' },
    professionals: [
      {
        name: 'Nicolás Vera',
        hours: [{ days: [1, 2, 3, 4, 5, 6], start: '10:00', end: '20:00' }],
      },
    ],
    services: [
      { name: 'Corte clásico', minutes: 30, cents: 900_000 },
      { name: 'Barba', minutes: 20, cents: 600_000 },
    ],
    booking: { professional: 'Nicolás Vera', service: 'Corte clásico' },
  },
];

/** Restores the demo accounts and every organization they belong to. Other data is left alone. */
export async function resetDemo(pool: Pool, password = DEMO_PASSWORD): Promise<void> {
  const passwordHash = await hash(password, {
    algorithm: Algorithm.Argon2id,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });
  await withTransaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]);
    await removeDemo(db);
    await insertDemo(db, passwordHash);
  });
}

async function removeDemo(db: PoolClient): Promise<void> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT DISTINCT m.organization_id AS id FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE lower(u.email) = ANY($1)`,
    [DEMO_EMAILS],
  );
  const organizationIds = rows.map((row) => row.id);
  await db.query(
    `DELETE FROM bookings WHERE organization_id = ANY($1)
       OR client_id IN (SELECT id FROM users WHERE lower(email) = ANY($2))`,
    [organizationIds, DEMO_EMAILS],
  );
  await db.query('DELETE FROM organizations WHERE id = ANY($1)', [organizationIds]);
  await db.query('DELETE FROM users WHERE lower(email) = ANY($1)', [DEMO_EMAILS]);
}

async function insertDemo(db: PoolClient, passwordHash: string): Promise<void> {
  for (const { email, name } of USERS) {
    await db.query('INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)', [
      email,
      name,
      passwordHash,
    ]);
  }
  for (const organization of ORGANIZATIONS) {
    const { rows } = await db.query<{ id: string }>(
      'INSERT INTO organizations (name, slug, timezone) VALUES ($1, $2, $3) RETURNING id',
      [organization.name, organization.slug, organization.timezone],
    );
    const orgId = rows[0]!.id;
    for (const [email, role] of Object.entries(organization.members)) {
      await db.query(
        `INSERT INTO memberships (organization_id, user_id, role)
         SELECT $1, id, $3 FROM users WHERE email = $2`,
        [orgId, email, role],
      );
    }
    for (const professional of organization.professionals) {
      const created = await db.query<{ id: string }>(
        'INSERT INTO professionals (organization_id, name) VALUES ($1, $2) RETURNING id',
        [orgId, professional.name],
      );
      for (const { days, start, end } of professional.hours) {
        await db.query(
          `INSERT INTO working_hours (organization_id, professional_id, weekday, start_time, end_time)
           SELECT $1, $2, weekday, $4, $5 FROM unnest($3::smallint[]) AS weekday`,
          [orgId, created.rows[0]!.id, days, start, end],
        );
      }
    }
    for (const { name, minutes, cents } of organization.services) {
      await db.query(
        `INSERT INTO services (organization_id, name, duration_minutes, price_cents)
         VALUES ($1, $2, $3, $4)`,
        [orgId, name, minutes, cents],
      );
    }
    // Next Monday at 10:00 in the organization timezone.
    await db.query(
      `INSERT INTO bookings (organization_id, professional_id, service_id, client_id, starts_at, ends_at)
       SELECT o.id, p.id, s.id, u.id, slot.starts_at,
              slot.starts_at + make_interval(mins => s.duration_minutes)
       FROM organizations o
       JOIN professionals p ON p.organization_id = o.id AND p.name = $2
       JOIN services s ON s.organization_id = o.id AND s.name = $3
       JOIN users u ON u.email = 'client@aurora.test'
       CROSS JOIN LATERAL (
         SELECT (date_trunc('week', now() AT TIME ZONE o.timezone) + interval '7 days 10 hours')
                AT TIME ZONE o.timezone AS starts_at
       ) slot
       WHERE o.id = $1`,
      [orgId, organization.booking.professional, organization.booking.service],
    );
  }
}
