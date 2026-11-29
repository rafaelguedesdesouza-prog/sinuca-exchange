// Painel do dono: jogos, resultados, caixa (Pix manual), contestações, clientes, configurações.
import { query } from '../db.js';
import { parseBRL, brl } from '../lib/money.js';
import { onlyDigits } from '../lib/auth.js';
import * as ex from '../services/exchange.js';

export default async function adminRoutes(app) {
  app.addHook('onRequest', async (req, reply) => {
    if (!req.user) return reply.redirect('/entrar?next=' + encodeURIComponent(req.url));
    if (req.user.role !== 'admin') return reply.code(403).view('error', { status: 403, msg: 'Área restrita' }, { layout: 'layouts/app' });
  });

  app.get('/', async (req, reply) => {
    const [cash, disputes, matches, totals] = await Promise.all([
      query(`SELECT c.*, u.name, u.cpf FROM cash_requests c JOIN users u ON u.id = c.user_id WHERE c.status = 'pending' ORDER BY c.id`),
      query(`SELECT d.*, u.name, m.player_a, m.player_b FROM disputes d JOIN users u ON u.id = d.user_id JOIN matches m ON m.id = d.match_id WHERE d.status = 'open' ORDER BY d.id`),
      query(`SELECT m.*, (SELECT COUNT(*) FROM bets b WHERE b.match_id = m.id AND b.status = 'open') AS open_bets,
                    (SELECT COALESCE(SUM(maker_risk_cents + taker_risk_cents),0) FROM bets b WHERE b.match_id = m.id AND b.status = 'open') AS in_play
             FROM matches m WHERE m.status NOT IN ('settled','void') ORDER BY m.starts_at LIMIT 50`),
      query(`SELECT
               (SELECT COALESCE(SUM(balance_cents),0) FROM users WHERE role = 'client') AS clients_available,
               (SELECT COALESCE(SUM(locked_cents),0) FROM users WHERE role = 'client') AS clients_locked,
               (SELECT COALESCE(SUM(balance_cents),0) FROM users WHERE role = 'admin') AS house_balance,
               (SELECT COALESCE(SUM(commission_cents),0) FROM bets WHERE settled_at >= date_trunc('week', now())) AS commission_week,
               (SELECT COALESCE(SUM(commission_cents),0) FROM bets) AS commission_total,
               (SELECT COUNT(*) FROM users WHERE role = 'client') AS clients,
               (SELECT COALESCE(SUM(amount_cents),0) FROM cash_requests WHERE kind = 'withdraw' AND status = 'pending') AS withdraw_pending`),
    ]);
    return reply.adminPage('admin/dashboard', { title: 'Painel', cash: cash.rows, disputes: disputes.rows, matches: matches.rows, t: totals.rows[0] });
  });

  // ----- jogos -----
  app.get('/jogos', async (req, reply) => {
    const rows = (await query(`SELECT m.*, (SELECT COUNT(*) FROM bets b WHERE b.match_id = m.id) AS bets,
      (SELECT COALESCE(SUM(commission_cents),0) FROM bets b WHERE b.match_id = m.id) AS commission
      FROM matches m ORDER BY m.starts_at DESC LIMIT 200`)).rows;
    return reply.adminPage('admin/matches', { title: 'Jogos', matches: rows });
  });

  app.get('/jogos/novo', async (req, reply) => reply.adminPage('admin/match_form', { title: 'Novo jogo', m: null }));

  app.post('/jogos', async (req, reply) => {
    const b = req.body || {};
    const m = await ex.createMatch({
      adminId: req.user.id, playerA: b.player_a, playerB: b.player_b, bestOf: b.best_of,
      startsAt: localToDate(b.starts_at), streamUrl: b.stream_url,
      playerAUser: b.player_a_user ? Number(b.player_a_user) : null, playerBUser: b.player_b_user ? Number(b.player_b_user) : null,
    });
    return reply.flash('ok', 'Jogo criado').redirect(`/admin/jogos/${m.id}`);
  });

  app.get('/jogos/:id', async (req, reply) => {
    const m = (await query('SELECT * FROM matches WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!m) return reply.code(404).view('error', { status: 404, msg: 'Jogo não encontrado' }, { layout: 'layouts/admin' });
    const [offers, bets, disputes] = await Promise.all([
      query(`SELECT o.*, u.name FROM offers o JOIN users u ON u.id = o.user_id WHERE o.match_id = $1 ORDER BY o.id DESC`, [m.id]),
      query(`SELECT b.*, mk.name AS maker_name, tk.name AS taker_name FROM bets b JOIN users mk ON mk.id = b.maker_id JOIN users tk ON tk.id = b.taker_id WHERE b.match_id = $1 ORDER BY b.id DESC`, [m.id]),
      query(`SELECT d.*, u.name FROM disputes d JOIN users u ON u.id = d.user_id WHERE d.match_id = $1 ORDER BY d.id DESC`, [m.id]),
    ]);
    const openBets = bets.rows.filter((x) => x.status === 'open');
    const preview = m.status === 'result_posted' ? openBets.map((b) => ({ ...b, outcome: ex.decideBet(b, m) })) : [];
    return reply.adminPage('admin/match', { title: `${m.player_a} × ${m.player_b}`, m, offers: offers.rows, bets: bets.rows, disputes: disputes.rows, preview });
  });

  app.post('/jogos/:id', async (req, reply) => {
    const b = req.body || {};
    await ex.updateMatch({
      adminId: req.user.id, matchId: Number(req.params.id), playerA: b.player_a, playerB: b.player_b, bestOf: b.best_of,
      startsAt: b.starts_at ? localToDate(b.starts_at) : undefined, streamUrl: b.stream_url, scoreA: b.score_a, scoreB: b.score_b, status: b.status,
    });
    return reply.flash('ok', 'Jogo atualizado').redirect(`/admin/jogos/${req.params.id}`);
  });

  app.post('/jogos/:id/resultado', async (req, reply) => {
    const b = req.body || {};
    const r = await ex.postResult({ adminId: req.user.id, matchId: Number(req.params.id), result: b.result, scoreA: b.score_a, scoreB: b.score_b });
    return reply.flash('ok', `Resultado lançado. ${r.cancelled} oferta(s) aberta(s) devolvida(s). Liquidação liberada após a janela de contestação.`).redirect(`/admin/jogos/${req.params.id}`);
  });

  app.post('/jogos/:id/liquidar', async (req, reply) => {
    const r = await ex.settleMatch({ adminId: req.user.id, matchId: Number(req.params.id), force: req.body?.force === '1' });
    return reply.flash('ok', `Liquidado: ${r.settled} aposta(s) pagas, ${r.voided} anulada(s), comissão ${brl(r.totalCommission)}.`).redirect(`/admin/jogos/${req.params.id}`);
  });

  app.post('/jogos/:id/anular', async (req, reply) => {
    const r = await ex.voidMatch({ adminId: req.user.id, matchId: Number(req.params.id), reason: req.body?.motivo });
    return reply.flash('ok', `Jogo anulado: ${r.bets} aposta(s) devolvidas, ${r.cancelled} oferta(s) canceladas.`).redirect(`/admin/jogos/${req.params.id}`);
  });

  app.post('/ofertas/:id/cancelar', async (req, reply) => {
    const o = await ex.cancelOffer({ userId: req.user.id, offerId: Number(req.params.id), byAdmin: true, ip: req.ip });
    return reply.flash('ok', 'Oferta cancelada e valor devolvido ao cliente').redirect(`/admin/jogos/${o.match_id}`);
  });

  // ----- caixa -----
  app.get('/caixa', async (req, reply) => {
    const status = ['pending', 'paid', 'refused'].includes(req.query.s) ? req.query.s : 'pending';
    const rows = (await query(`SELECT c.*, u.name, u.cpf, u.phone FROM cash_requests c JOIN users u ON u.id = c.user_id WHERE c.status = $1 ORDER BY c.id DESC LIMIT 200`, [status])).rows;
    return reply.adminPage('admin/cash', { title: 'Caixa', rows, status });
  });

  app.post('/caixa/:id', async (req, reply) => {
    const paid = req.body?.acao === 'pago';
    await ex.resolveCashRequest({ adminId: req.user.id, requestId: Number(req.params.id), paid, note: req.body?.nota });
    return reply.flash('ok', paid ? 'Marcado como pago' : 'Pedido recusado').redirect('/admin/caixa');
  });

  // ----- contestações -----
  app.get('/contestacoes', async (req, reply) => {
    const rows = (await query(`SELECT d.*, u.name, m.player_a, m.player_b, m.score_a, m.score_b, m.result, m.status AS match_status
      FROM disputes d JOIN users u ON u.id = d.user_id JOIN matches m ON m.id = d.match_id ORDER BY (d.status = 'open') DESC, d.id DESC LIMIT 100`)).rows;
    return reply.adminPage('admin/disputes', { title: 'Contestações', rows });
  });

  app.post('/contestacoes/:id', async (req, reply) => {
    const accept = req.body?.acao === 'aceitar';
    await ex.resolveDispute({ adminId: req.user.id, disputeId: Number(req.params.id), accept, note: req.body?.nota });
    return reply.flash('ok', accept ? 'Contestação aceita: o jogo voltou para "fechado", lance o resultado de novo.' : 'Contestação recusada').redirect('/admin/contestacoes');
  });

  // ----- clientes -----
  app.get('/clientes', async (req, reply) => {
    const q = String(req.query.q || '').trim();
    const digits = onlyDigits(q);
    const rows = (await query(`SELECT id, name, cpf, phone, role, status, balance_cents, locked_cents, is_player, self_excluded_until, created_at
      FROM users WHERE ($1 = '' OR name ILIKE '%' || $1 || '%' OR ($2 <> '' AND cpf LIKE '%' || $2 || '%')) ORDER BY id DESC LIMIT 200`, [q, digits])).rows;
    return reply.adminPage('admin/users', { title: 'Clientes', rows, q });
  });

  app.get('/clientes/:id', async (req, reply) => {
    const u = (await query('SELECT * FROM users WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!u) return reply.code(404).view('error', { status: 404, msg: 'Cliente não encontrado' }, { layout: 'layouts/admin' });
    const [ledger, bets, cash] = await Promise.all([
      query('SELECT * FROM ledger WHERE user_id = $1 ORDER BY id DESC LIMIT 100', [u.id]),
      query(`SELECT b.*, m.player_a, m.player_b FROM bets b JOIN matches m ON m.id = b.match_id WHERE b.maker_id = $1 OR b.taker_id = $1 ORDER BY b.id DESC LIMIT 50`, [u.id]),
      query('SELECT * FROM cash_requests WHERE user_id = $1 ORDER BY id DESC LIMIT 50', [u.id]),
    ]);
    return reply.adminPage('admin/user', { title: u.name, u, ledger: ledger.rows, bets: bets.rows, cash: cash.rows });
  });

  app.post('/clientes/:id/status', async (req, reply) => {
    const id = Number(req.params.id);
    if (id === req.user.id) throw new ex.ExchangeError('Não dá para bloquear a si mesmo');
    const status = req.body?.status === 'blocked' ? 'blocked' : 'active';
    await query('UPDATE users SET status = $2 WHERE id = $1', [id, status]);
    if (status === 'blocked') await query('DELETE FROM sessions WHERE user_id = $1', [id]);
    await query('INSERT INTO audit_log (user_id, action, details, ip) VALUES ($1,$2,$3,$4)', [req.user.id, 'user.status', JSON.stringify({ userId: id, status }), req.ip]);
    return reply.flash('ok', status === 'blocked' ? 'Cliente bloqueado' : 'Cliente liberado').redirect(`/admin/clientes/${id}`);
  });

  app.post('/clientes/:id/jogador', async (req, reply) => {
    const id = Number(req.params.id);
    const isPlayer = req.body?.jogador === '1';
    await query('UPDATE users SET is_player = $2 WHERE id = $1', [id, isPlayer]);
    return reply.flash('ok', isPlayer ? 'Marcado como jogador' : 'Desmarcado como jogador').redirect(`/admin/clientes/${id}`);
  });

  app.post('/clientes/:id/ajuste', async (req, reply) => {
    const id = Number(req.params.id);
    const raw = String(req.body?.valor || '').trim();
    const neg = raw.startsWith('-');
    const cents = parseBRL(raw.replace(/^[-+]/, ''));
    if (cents == null) throw new ex.ExchangeError('Valor inválido');
    await ex.adminAdjust({ adminId: req.user.id, userId: id, amountCents: neg ? -cents : cents, note: req.body?.motivo });
    return reply.flash('ok', 'Ajuste lançado').redirect(`/admin/clientes/${id}`);
  });

  // ----- configurações -----
  app.get('/config', async (req, reply) => reply.adminPage('admin/settings', { title: 'Configurações' }));

  app.post('/config', async (req, reply) => {
    const b = req.body || {};
    const updates = {
      commission_bps: Math.round(Number(String(b.comissao || '').replace(',', '.')) * 100),
      dispute_minutes: Number(b.contestacao),
      min_offer_cents: parseBRL(b.oferta_min),
      max_offer_cents: parseBRL(b.oferta_max),
      min_withdraw_cents: parseBRL(b.saque_min),
      site_name: String(b.nome || '').trim().slice(0, 60),
      house_pix_key: String(b.pix || '').trim().slice(0, 120),
    };
    if (!(updates.commission_bps >= 0 && updates.commission_bps <= 3000)) throw new ex.ExchangeError('Comissão entre 0% e 30%');
    if (!(updates.dispute_minutes >= 0 && updates.dispute_minutes <= 1440)) throw new ex.ExchangeError('Janela de contestação entre 0 e 1440 minutos');
    for (const k of ['min_offer_cents', 'max_offer_cents', 'min_withdraw_cents']) if (updates[k] == null || updates[k] < 100) throw new ex.ExchangeError('Valores mínimos inválidos');
    if (!updates.site_name) throw new ex.ExchangeError('Nome do site vazio');
    for (const [k, v] of Object.entries(updates)) {
      await query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, String(v)]);
    }
    await query('INSERT INTO audit_log (user_id, action, details, ip) VALUES ($1,$2,$3,$4)', [req.user.id, 'settings.update', JSON.stringify(updates), req.ip]);
    return reply.flash('ok', 'Configurações salvas').redirect('/admin/config');
  });
}

// "2026-11-30T19:00" digitado no horário da Bahia (UTC−3) → Date
function localToDate(s) {
  if (!s) return null;
  let str = String(s).trim();
  if (/[zZ]|[+-]\d{2}:\d{2}$/.test(str)) return new Date(str);
  if (str.length === 16) str += ':00';
  return new Date(str + '-03:00');
}
