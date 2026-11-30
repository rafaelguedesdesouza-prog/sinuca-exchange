// Servidor HTTP (Fastify). Páginas em EJS, sessão por cookie, tudo em um processo só.
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import fstatic from '@fastify/static';
import view from '@fastify/view';
import ejs from 'ejs';

import { migrate, getSettings, pool } from './db.js';
import { COOKIE, getSessionUser, adminExists } from './lib/auth.js';
import * as money from './lib/money.js';
import { maskCPF, fmtCPF } from './lib/auth.js';
import authRoutes from './routes/auth.js';
import siteRoutes from './routes/site.js';
import adminRoutes from './routes/admin.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROD = process.env.NODE_ENV === 'production';

export async function build() {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL || 'info' },
    trustProxy: true,
    bodyLimit: 64 * 1024,
  });

  await app.register(cookie);
  await app.register(formbody);
  await app.register(fstatic, { root: path.join(__dirname, '..', 'public'), prefix: '/static/', maxAge: PROD ? '1d' : 0 });
  await app.register(view, {
    engine: { ejs },
    root: path.join(__dirname, 'views'),
    viewExt: 'ejs',
    production: PROD,
    defaultContext: { money, maskCPF, fmtCPF },
  });

  // Cabeçalhos básicos de segurança
  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-src https://www.youtube.com https://player.twitch.tv; form-action 'self'; base-uri 'self'");
  });

  // Sessão + dados comuns a todas as páginas
  app.addHook('onRequest', async (req, reply) => {
    req.user = await getSessionUser(req.cookies[COOKIE]);
    req.settings = await getSettings();
    let flash = null;
    if (req.cookies.flash) {
      try { flash = JSON.parse(Buffer.from(req.cookies.flash, 'base64url').toString()); } catch {}
      reply.clearCookie('flash', { path: '/' });
    }
    reply.locals = { user: req.user, settings: req.settings, flash, path: req.url.split('?')[0], title: req.settings.siteName };
    // Primeiro acesso: enquanto não existe dono cadastrado, tudo vai para /setup
    const p = reply.locals.path;
    if (!p.startsWith('/setup') && !p.startsWith('/static/') && p !== '/saude' && !(await adminExists())) {
      return reply.redirect('/setup');
    }
  });

  // Proteção CSRF mínima: POST só do próprio site (cookie SameSite=Lax + checagem de origem)
  app.addHook('preHandler', async (req, reply) => {
    if (req.method !== 'POST') return;
    const origin = req.headers.origin || (req.headers.referer ? new URL(req.headers.referer).origin : null);
    if (origin && origin !== `${req.protocol}://${req.host}`) {
      reply.code(403).send('Origem inválida');
    }
  });

  app.decorateReply('flash', function (type, text) {
    this.setCookie('flash', Buffer.from(JSON.stringify({ type, text })).toString('base64url'), { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 60 });
    return this;
  });
  app.decorateReply('page', function (name, data = {}) {
    return this.view(name, data, { layout: 'layouts/app' });
  });
  app.decorateReply('adminPage', function (name, data = {}) {
    return this.view(name, data, { layout: 'layouts/admin' });
  });

  app.setErrorHandler((err, req, reply) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) req.log.error(err);
    const msg = status >= 500 ? 'Deu um erro aqui do nosso lado. Tenta de novo.' : err.message;
    // Erros de regra em formulários voltam para a página anterior com aviso
    if (req.method === 'POST' && status < 500 && req.headers.referer) {
      return reply.flash('err', msg).redirect(req.headers.referer);
    }
    return reply.code(status).view('error', { status, msg }, { layout: 'layouts/app' });
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).view('error', { status: 404, msg: 'Página não encontrada' }, { layout: 'layouts/app' }));

  await app.register(authRoutes);
  await app.register(siteRoutes);
  await app.register(adminRoutes, { prefix: '/admin' });

  // Saúde + versão do código em produção (VERSAO é gravada no .env pelo atualizador a cada deploy)
  app.get('/saude', async () => ({ ok: true, versao: process.env.VERSAO || 'dev' }));
  return app;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const app = await build();
  try {
    await migrate();
    await app.listen({ port: Number(process.env.PORT || 3000), host: process.env.HOST || '0.0.0.0' });
  } catch (e) {
    app.log.error(e);
    await pool.end();
    process.exit(1);
  }
}
