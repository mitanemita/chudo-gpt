import fs from 'node:fs';
import pg from 'pg';

export async function openDb(url, max = 10) {
  const pool = new pg.Pool({ connectionString: url, max });
  pool.on('error', (e) => console.error('db pool error', e.code));
  const db = {
    pool,
    query: (sql, params) => pool.query(sql, params),
    one: async (sql, params) => (await pool.query(sql, params)).rows[0] || null,
    all: async (sql, params) => (await pool.query(sql, params)).rows,
    async tx(fn) {
      const client = await pool.connect();
      const t = {
        query: (sql, params) => client.query(sql, params),
        one: async (sql, params) => (await client.query(sql, params)).rows[0] || null,
        all: async (sql, params) => (await client.query(sql, params)).rows,
        lockUser: (id) => client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [String(id)]),
      };
      try {
        await client.query('BEGIN');
        const r = await fn(t);
        await client.query('COMMIT');
        return r;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
  await db.tx(async (t) => {
    await t.query('SELECT pg_advisory_xact_lock(424242)');
    await t.query(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  });
  return db;
}
