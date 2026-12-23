// Fictitious data. The .test domain never resolves.
import { hash, Algorithm } from '@node-rs/argon2';
import { createPool, withTransaction } from '../src/lib/db.js';

if (process.env.NODE_ENV === 'production') {
  throw new Error('Demo accounts are disabled in production');
}

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const DEMO_PASSWORD = process.env.SEED_DEMO_PASSWORD ?? 'demo-password-2027';

const users = [
  { email: 'admin@aurora.test', name: 'Valeria Ríos (admin, Estudio Aurora)' },
  { email: 'staff@aurora.test', name: 'Tomás Ibarra (staff, Estudio Aurora)' },
  { email: 'client@aurora.test', name: 'Julieta Paz (client)' },
  { email: 'admin@norte.test', name: 'Diego Funes (admin, Barbería Norte)' },
];

const pool = createPool(url, { max: 2 });
try {
  const exists = await pool.query("SELECT 1 FROM organizations WHERE slug = 'estudio-aurora'");
  if (exists.rowCount) {
    console.log('Demo data already present; nothing to do.');
  } else {
    const passwordHash = await hash(DEMO_PASSWORD, {
      algorithm: Algorithm.Argon2id,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    await withTransaction(pool, async (c) => {
      const ids: Record<string, string> = {};
      for (const u of users) {
        const r = await c.query<{ id: string }>(
          `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)
           ON CONFLICT (lower(email)) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
          [u.email, u.name, passwordHash],
        );
        ids[u.email] = r.rows[0]!.id;
      }
      const org = async (name: string, slug: string, tz: string) =>
        (
          await c.query<{ id: string }>(
            'INSERT INTO organizations (name, slug, timezone) VALUES ($1, $2, $3) RETURNING id',
            [name, slug, tz],
          )
        ).rows[0]!.id;
      const aurora = await org(
        'Estudio Aurora',
        'estudio-aurora',
        'America/Argentina/Buenos_Aires',
      );
      const norte = await org('Barbería Norte', 'barberia-norte', 'America/Argentina/Cordoba');

      const member = (o: string, email: string, role: string) =>
        c.query('INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)', [
          o,
          ids[email],
          role,
        ]);
      await member(aurora, 'admin@aurora.test', 'admin');
      await member(aurora, 'staff@aurora.test', 'staff');
      await member(aurora, 'client@aurora.test', 'client');
      await member(norte, 'admin@norte.test', 'admin');
      await member(norte, 'client@aurora.test', 'client');

      const pro = async (o: string, name: string) =>
        (
          await c.query<{ id: string }>(
            'INSERT INTO professionals (organization_id, name) VALUES ($1, $2) RETURNING id',
            [o, name],
          )
        ).rows[0]!.id;
      const hours = async (o: string, p: string, days: number[], start: string, end: string) => {
        for (const d of days) {
          await c.query(
            'INSERT INTO working_hours (organization_id, professional_id, weekday, start_time, end_time) VALUES ($1, $2, $3, $4, $5)',
            [o, p, d, start, end],
          );
        }
      };
      const svc = (o: string, name: string, mins: number, cents: number) =>
        c.query(
          'INSERT INTO services (organization_id, name, duration_minutes, price_cents) VALUES ($1, $2, $3, $4)',
          [o, name, mins, cents],
        );

      const camila = await pro(aurora, 'Camila Sosa');
      const bruno = await pro(aurora, 'Bruno Medina');
      await hours(aurora, camila, [1, 2, 3, 4, 5], '09:00', '13:00');
      await hours(aurora, camila, [1, 2, 3, 4, 5], '14:00', '18:00');
      await hours(aurora, bruno, [2, 4, 6], '10:00', '19:00');
      await svc(aurora, 'Corte y peinado', 60, 2_500_000);
      await svc(aurora, 'Manicura', 45, 1_200_000);
      await svc(aurora, 'Coloración', 120, 6_000_000);

      const nico = await pro(norte, 'Nicolás Vera');
      await hours(norte, nico, [1, 2, 3, 4, 5, 6], '10:00', '20:00');
      await svc(norte, 'Corte clásico', 30, 900_000);
      await svc(norte, 'Barba', 20, 600_000);
    });
    console.log(
      'Seeded demo data. Accounts (password from SEED_DEMO_PASSWORD or the default in this script):',
    );
    for (const u of users) console.log(`  ${u.email}  —  ${u.name}`);
  }
} finally {
  await pool.end();
}
