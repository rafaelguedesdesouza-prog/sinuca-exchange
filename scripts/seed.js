// Cria o admin (se não existir) e, com --demo, alguns jogos e clientes de exemplo.
// Uso: ADMIN_CPF=... ADMIN_PASSWORD=... node scripts/seed.js [--demo]
import 'dotenv/config';
import { pool, query, migrate } from '../src/db.js';
import { hashPassword, onlyDigits, validCPF } from '../src/lib/auth.js';

const demo = process.argv.includes('--demo');

async function main() {
  await migrate();
  const cpf = onlyDigits(process.env.ADMIN_CPF || '');
  const pw = process.env.ADMIN_PASSWORD || '';
  const name = process.env.ADMIN_NAME || 'Administrador';
  const exists = (await query(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`)).rows[0];
  if (!exists) {
    if (!validCPF(cpf) || pw.length < 8) {
      console.error('Defina ADMIN_CPF (válido) e ADMIN_PASSWORD (mínimo 8) no .env para criar o admin.');
      process.exit(1);
    }
    const { rows } = await query(
      `INSERT INTO users (name, cpf, phone, birth_date, password_hash, role) VALUES ($1,$2,$3,$4,$5,'admin') RETURNING id`,
      [name, cpf, onlyDigits(process.env.ADMIN_PHONE || '00000000000'), process.env.ADMIN_BIRTH || '1990-01-01', await hashPassword(pw)],
    );
    console.log('admin criado, id', rows[0].id);
  } else {
    console.log('admin já existe, id', exists.id);
  }

  if (demo) {
    const n = (await query('SELECT count(*)::int AS n FROM matches')).rows[0].n;
    if (n === 0) {
      const t = (h) => new Date(Date.now() + h * 3600000);
      await query(`INSERT INTO matches (player_a, player_b, best_of, starts_at, status, score_a, score_b) VALUES
        ('Baianinho', 'Rafael', 7, $1, 'live', 2, 1),
        ('Índio', 'Nenê', 5, $2, 'scheduled', 0, 0),
        ('Chuchu', 'Tiago', 7, $3, 'scheduled', 0, 0)`, [t(-1), t(3), t(26)]);
      const demoUsers = [
        ['Carlos Mendes', '52998224725', '71999990001'],
        ['Ana Paula Souza', '11144477735', '71999990002'],
      ];
      const hash = await hashPassword('senha123');
      for (const [nm, c, ph] of demoUsers) {
        const r = await query(`INSERT INTO users (name, cpf, phone, birth_date, password_hash, balance_cents) VALUES ($1,$2,$3,'1995-05-05',$4, 100000) ON CONFLICT (cpf) DO NOTHING RETURNING id`, [nm, c, ph, hash]);
        if (r.rows[0]) await query(`INSERT INTO ledger (user_id, kind, amount_cents, balance_after, locked_after, note) VALUES ($1,'deposit',100000,100000,0,'Saldo de demonstração')`, [r.rows[0].id]);
      }
      console.log('demo: 3 jogos e 2 clientes (senha: senha123) criados');
    } else {
      console.log('demo: já existem jogos, nada criado');
    }
  }
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
