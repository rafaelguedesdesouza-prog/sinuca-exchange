// Cadastro, login e saída.
import { query } from '../db.js';
import {
  COOKIE, SESSION_DAYS, onlyDigits, validCPF, ageYears, hashPassword, checkPassword,
  createSession, destroySession, rateLimited, adminExists,
} from '../lib/auth.js';

// "secure" só quando o acesso é por HTTPS: em http:// o navegador descarta cookie "secure" e o login não "pega".
// (req.protocol respeita X-Forwarded-Proto, porque o servidor roda com trustProxy.)
const cookieOpts = (req) => ({ path: '/', httpOnly: true, sameSite: 'lax', secure: req.protocol === 'https', maxAge: SESSION_DAYS * 86400 });

export default async function authRoutes(app) {
  app.get('/entrar', async (req, reply) => {
    if (req.user) return reply.redirect('/');
    return reply.page('login', { title: 'Entrar', next: req.query.next || '/' });
  });

  app.post('/entrar', async (req, reply) => {
    if (rateLimited('login:' + req.ip, 15)) return reply.code(429).flash('err', 'Muitas tentativas. Espere alguns minutos.').redirect('/entrar');
    const cpf = onlyDigits(req.body.cpf);
    const pw = String(req.body.senha || '');
    const { rows } = await query('SELECT * FROM users WHERE cpf = $1', [cpf]);
    const u = rows[0];
    if (!u || !(await checkPassword(pw, u.password_hash))) {
      return reply.flash('err', 'CPF ou senha incorretos').redirect('/entrar');
    }
    if (u.status !== 'active') return reply.flash('err', 'Conta bloqueada. Fale com o suporte.').redirect('/entrar');
    const { sid } = await createSession(u.id);
    await query('UPDATE users SET last_ip = $2 WHERE id = $1', [u.id, req.ip]);
    const next = String(req.body.next || '/');
    return reply.setCookie(COOKIE, sid, cookieOpts(req)).redirect(next.startsWith('/') && !next.startsWith('//') ? next : '/');
  });

  app.get('/cadastro', async (req, reply) => {
    if (req.user) return reply.redirect('/');
    return reply.page('register', { title: 'Criar conta', form: {} });
  });

  app.post('/cadastro', async (req, reply) => {
    if (rateLimited('register:' + req.ip, 10)) return reply.code(429).flash('err', 'Muitas tentativas. Espere alguns minutos.').redirect('/cadastro');
    const b = req.body || {};
    const name = String(b.nome || '').trim();
    const cpf = onlyDigits(b.cpf);
    const phone = onlyDigits(b.telefone);
    const birth = String(b.nascimento || '');
    const pw = String(b.senha || '');
    const errs = [];
    if (name.length < 5 || !name.includes(' ')) errs.push('Escreva seu nome completo');
    if (!validCPF(cpf)) errs.push('CPF inválido');
    if (phone.length < 10 || phone.length > 11) errs.push('Telefone inválido (DDD + número)');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(birth) || isNaN(new Date(birth))) errs.push('Data de nascimento inválida');
    else if (ageYears(birth) < 18) errs.push('Só maiores de 18 anos podem se cadastrar');
    if (pw.length < 6) errs.push('Senha com pelo menos 6 caracteres');
    if (!b.aceite) errs.push('Você precisa aceitar as regras');
    if (errs.length) return reply.flash('err', errs.join(' · ')).redirect('/cadastro');

    const dup = await query('SELECT 1 FROM users WHERE cpf = $1', [cpf]);
    if (dup.rows[0]) return reply.flash('err', 'Já existe uma conta com esse CPF. Entre com sua senha.').redirect('/entrar');

    const hash = await hashPassword(pw);
    const { rows } = await query(
      `INSERT INTO users (name, cpf, phone, birth_date, password_hash, pix_key, last_ip) VALUES ($1,$2,$3,$4,$5,$2,$6) RETURNING id`,
      [name, cpf, phone, birth, hash, req.ip],
    );
    await query('INSERT INTO audit_log (user_id, action, details, ip) VALUES ($1,$2,$3,$4)', [rows[0].id, 'user.register', '{}', req.ip]);
    const { sid } = await createSession(rows[0].id);
    return reply.setCookie(COOKIE, sid, cookieOpts(req)).flash('ok', 'Conta criada. Bem-vindo!').redirect('/');
  });

  // ----- primeiro acesso: cria o dono (só funciona enquanto não existe admin) -----
  app.get('/setup', async (req, reply) => {
    if (await adminExists()) return reply.redirect('/');
    return reply.page('setup', { title: 'Primeiro acesso', hideNav: true, needToken: !!process.env.SETUP_TOKEN });
  });

  app.post('/setup', async (req, reply) => {
    if (await adminExists()) return reply.redirect('/');
    if (rateLimited('setup:' + req.ip, 10)) return reply.code(429).flash('err', 'Muitas tentativas. Espere alguns minutos.').redirect('/setup');
    const b = req.body || {};
    if (process.env.SETUP_TOKEN && String(b.codigo || '').trim() !== process.env.SETUP_TOKEN) {
      return reply.flash('err', 'Código de instalação errado').redirect('/setup');
    }
    const name = String(b.nome || '').trim();
    const cpf = onlyDigits(b.cpf);
    const phone = onlyDigits(b.telefone);
    const birth = String(b.nascimento || '');
    const pw = String(b.senha || '');
    const errs = [];
    if (name.length < 3) errs.push('Escreva seu nome');
    if (!validCPF(cpf)) errs.push('CPF inválido');
    if (phone.length < 10 || phone.length > 11) errs.push('Telefone inválido (DDD + número)');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(birth) || isNaN(new Date(birth))) errs.push('Data de nascimento inválida');
    else if (ageYears(birth) < 18) errs.push('Só maiores de 18 anos');
    if (pw.length < 8) errs.push('Senha com pelo menos 8 caracteres');
    if (pw !== String(b.senha2 || '')) errs.push('As duas senhas não batem');
    if (errs.length) return reply.flash('err', errs.join(' · ')).redirect('/setup');
    const hash = await hashPassword(pw);
    const { rows } = await query(
      `INSERT INTO users (name, cpf, phone, birth_date, password_hash, role, pix_key, last_ip) VALUES ($1,$2,$3,$4,$5,'admin',$2,$6) RETURNING id`,
      [name, cpf, phone, birth, hash, req.ip],
    );
    await query('INSERT INTO audit_log (user_id, action, details, ip) VALUES ($1,$2,$3,$4)', [rows[0].id, 'setup.admin', '{}', req.ip]);
    const { sid } = await createSession(rows[0].id);
    return reply.setCookie(COOKIE, sid, cookieOpts(req)).flash('ok', 'Pronto! Você é o dono. Comece criando o primeiro jogo.').redirect('/admin/jogos/novo');
  });

  app.post('/sair', async (req, reply) => {
    await destroySession(req.cookies[COOKIE]);
    return reply.clearCookie(COOKIE, { path: '/' }).redirect('/');
  });
}
