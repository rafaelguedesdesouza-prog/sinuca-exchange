// Conexão com o Postgres e migrações (arquivos .sql em src/migrations, em ordem).
import 'dotenv/config';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { Pool } = pg;
// BIGINT vem como string por padrão; para centavos cabe em Number com folga.
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v))); // NUMERIC (SUM) idem

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/sinuca',
  max: Number(process.env.PG_POOL || 10),
});

export async function query(text, params) {
  return pool.query(text, params);
}

// Executa fn(client) dentro de uma transação. Qualquer erro dá rollback.
export async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    throw e;
  } finally {
    client.release();
  }
}

export async function migrate() {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
  await query('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const done = new Set((await query('SELECT name FROM _migrations')).rows.map((r) => r.name));
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    await withTx(async (c) => {
      await c.query(sql);
      await c.query('INSERT INTO _migrations (name) VALUES ($1)', [f]);
    });
    console.log('migração aplicada:', f);
  }
}

export async function getSettings() {
  const { rows } = await query('SELECT key, value FROM settings');
  const s = {};
  for (const r of rows) s[r.key] = r.value;
  return {
    commissionBps: Number(s.commission_bps || 500),
    disputeMinutes: Number(s.dispute_minutes || 60),
    minOfferCents: Number(s.min_offer_cents || 1000),
    maxOfferCents: Number(s.max_offer_cents || 500000),
    minWithdrawCents: Number(s.min_withdraw_cents || 5000),
    siteName: s.site_name || 'Sinuca Exchange',
    pixKey: s.house_pix_key || '',
  };
}

if (process.argv[2] === 'migrate') {
  migrate().then(() => { console.log('ok'); return pool.end(); }).catch((e) => { console.error(e); process.exit(1); });
}
