// Cadastro, login e sessão (cookie + tabela sessions). Senha com bcrypt.
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { query } from '../db.js';

export const SESSION_DAYS = 30;
export const COOKIE = 'sid';

export function onlyDigits(s) { return String(s || '').replace(/\D/g, ''); }

// Validação oficial dos dígitos verificadores do CPF.
export function validCPF(input) {
  const cpf = onlyDigits(input);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const calc = (len) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(cpf[i]) * (len + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return calc(9) === Number(cpf[9]) && calc(10) === Number(cpf[10]);
}

export function maskCPF(cpf) {
  const d = onlyDigits(cpf);
  return d.length === 11 ? `${d.slice(0, 3)}.***.***-${d.slice(9)}` : '***';
}

export function fmtCPF(cpf) {
  const d = onlyDigits(cpf);
  return d.length === 11 ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}` : d;
}

export function ageYears(birthDate) {
  const b = new Date(birthDate);
  if (isNaN(b)) return 0;
  const t = new Date();
  let a = t.getFullYear() - b.getFullYear();
  const m = t.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && t.getDate() < b.getDate())) a--;
  return a;
}

export async function hashPassword(pw) { return bcrypt.hash(pw, 10); }
export async function checkPassword(pw, hash) { return bcrypt.compare(pw, hash); }

export async function createSession(userId) {
  const sid = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000);
  await query('INSERT INTO sessions (sid, user_id, expires_at) VALUES ($1,$2,$3)', [sid, userId, expires]);
  return { sid, expires };
}

export async function getSessionUser(sid) {
  if (!sid) return null;
  const { rows } = await query(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.sid = $1 AND s.expires_at > now()`,
    [sid],
  );
  return rows[0] || null;
}

export async function destroySession(sid) {
  if (sid) await query('DELETE FROM sessions WHERE sid = $1', [sid]);
}

export async function destroyUserSessions(userId) {
  await query('DELETE FROM sessions WHERE user_id = $1', [userId]);
}

// Existe dono (admin)? Depois que existe, fica em cache (não volta a não existir).
let _adminKnown = false;
export async function adminExists() {
  if (_adminKnown) return true;
  const { rows } = await query(`SELECT 1 FROM users WHERE role = 'admin' LIMIT 1`);
  if (rows[0]) _adminKnown = true;
  return _adminKnown;
}

// Limitador simples em memória (por chave, ex.: ip): no máximo `max` tentativas por `windowMs`.
const buckets = new Map();
export function rateLimited(key, max = 20, windowMs = 10 * 60000) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.n++;
  if (buckets.size > 10000) for (const [k, v] of buckets) if (v.reset < now) buckets.delete(k);
  return b.n > max;
}
