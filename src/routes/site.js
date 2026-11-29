// Páginas do cliente: jogos, livro de ofertas, criar/pegar oferta, minhas apostas, carteira, conta.
import { query } from '../db.js';
import { parseBRL, brl } from '../lib/money.js';
import * as ex from '../services/exchange.js';

function requireUser(req, reply) {
  if (!req.user) {
    reply.redirect('/entrar?next=' + encodeURIComponent(req.url));
    return false;
  }
  return true;
}

// Jogos + resumo de ofertas/casado para os cards.
async function listMatches(filter) {
  const where = {
    hoje: `m.status IN ('scheduled','live') AND (m.starts_at AT TIME ZONE 'America/Bahia')::date = (now() AT TIME ZONE 'America/Bahia')::date`,
    aovivo: `m.status = 'live'`,
    proximos: `m.status IN ('scheduled','live')`,
    encerrados: `m.status IN ('closed','result_posted','settled','void')`,
  }[filter] || `m.status IN ('scheduled','live')`;
  const order = filter === 'encerrados' ? 'm.starts_at DESC' : `(m.status = 'live') DESC, m.starts_at ASC`;
  const { rows } = await query(`
    SELECT m.*,
      (SELECT COALESCE(SUM(maker_risk_cents + taker_risk_cents),0) FROM bets b WHERE b.match_id = m.id AND b.status <> 'void') AS matched_cents,
      (SELECT COUNT(*) FROM offers o WHERE o.match_id = m.id AND o.status = 'open') AS open_offers,
      (SELECT json_build_object('stake', o.stake_cents, 'win', o.win_cents, 'remaining', o.remaining_cents)
         FROM offers o WHERE o.match_id = m.id AND o.status = 'open' AND o.side = 'A'
         ORDER BY (o.stake_cents + o.win_cents)::numeric / o.stake_cents ASC, o.remaining_cents DESC LIMIT 1) AS best_a,
      (SELECT json_build_object('stake', o.stake_cents, 'win', o.win_cents, 'remaining', o.remaining_cents)
         FROM offers o WHERE o.match_id = m.id AND o.status = 'open' AND o.side = 'B'
         ORDER BY (o.stake_cents + o.win_cents)::numeric / o.stake_cents ASC, o.remaining_cents DESC LIMIT 1) AS best_b
    FROM matches m WHERE ${where} ORDER BY ${order} LIMIT 60`);
  return rows;
}

async function getMatch(id) {
  const { rows } = await query(`
    SELECT m.*,
      (SELECT COALESCE(SUM(maker_risk_cents + taker_risk_cents),0) FROM bets b WHERE b.match_id = m.id AND b.status <> 'void') AS matched_cents,
      (SELECT COUNT(*) FROM offers o WHERE o.match_id = m.id AND o.status = 'open') AS open_offers
    FROM matches m WHERE m.id = $1`, [id]);
  return rows[0] || null;
}

export default async function siteRoutes(app) {
  app.get('/', async (req, reply) => {
    const filter = ['hoje', 'aovivo', 'proximos', 'encerrados'].includes(req.query.f) ? req.query.f : 'proximos';
    const matches = await listMatches(filter);
    return reply.page('index', { matches, filter });
  });

  app.get('/jogo/:id', async (req, reply) => {
    const m = await getMatch(Number(req.params.id));
    if (!m) return reply.code(404).view('error', { status: 404, msg: 'Jogo não encontrado' }, { layout: 'layouts/app' });
    const offers = (await query(`
      SELECT o.*, u.name AS user_name FROM offers o JOIN users u ON u.id = o.user_id
      WHERE o.match_id = $1 AND o.status = 'open' AND o.remaining_cents > 0
      ORDER BY (o.stake_cents + o.win_cents)::numeric / o.stake_cents ASC, o.remaining_cents DESC`, [m.id])).rows;
    let myBets = [];
    let myDispute = null;
    if (req.user) {
      myBets = (await query(`SELECT * FROM bets WHERE match_id = $1 AND (maker_id = $2 OR taker_id = $2) ORDER BY id DESC`, [m.id, req.user.id])).rows;
      myDispute = (await query(`SELECT * FROM disputes WHERE match_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT 1`, [m.id, req.user.id])).rows[0] || null;
    }
    return reply.page('match', {
      title: `${m.player_a} × ${m.player_b}`,
      m,
      offersA: offers.filter((o) => o.side === 'A'),
      offersB: offers.filter((o) => o.side === 'B'),
      myBets, myDispute,
      canBet: ['scheduled', 'live'].includes(m.status),
      hideNav: true,
    });
  });

  app.get('/jogo/:id/oferta', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const m = await getMatch(Number(req.params.id));
    if (!m) return reply.code(404).view('error', { status: 404, msg: 'Jogo não encontrado' }, { layout: 'layouts/app' });
    const side = req.query.lado === 'B' ? 'B' : 'A';
    return reply.page('offer_new', { title: 'Criar oferta', m, side, canBet: ['scheduled', 'live'].includes(m.status), hideNav: true });
  });

  app.post('/jogo/:id/oferta', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const b = req.body || {};
    const stake = parseBRL(b.boto);
    const win = parseBRL(b.pago);
    if (stake == null || win == null) throw new ex.ExchangeError('Preencha os dois valores');
    const offer = await ex.createOffer({
      userId: req.user.id, matchId: Number(req.params.id), side: b.lado, handicap: Number(b.vantagem || 0),
      stakeCents: stake, winCents: win, ip: req.ip,
    });
    return reply.flash('ok', `Oferta de ${brl(offer.stake_cents)} publicada. Fica bloqueado até alguém pegar ou você cancelar.`).redirect(`/jogo/${req.params.id}`);
  });

  app.post('/oferta/:id/pegar', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const amount = parseBRL(req.body?.valor);
    if (amount == null) throw new ex.ExchangeError('Informe quanto você quer botar');
    const r = await ex.takeOffer({ userId: req.user.id, offerId: Number(req.params.id), takerRiskCents: amount, ip: req.ip });
    return reply.flash('ok', `Aposta casada: você botou ${brl(r.takerRisk)} para ganhar ${brl(r.makerRisk)}.`).redirect('/minhas-apostas?f=casadas');
  });

  app.post('/oferta/:id/cancelar', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const o = await ex.cancelOffer({ userId: req.user.id, offerId: Number(req.params.id), ip: req.ip });
    return reply.flash('ok', `Oferta cancelada. ${brl(o.remaining_cents)} voltou para o disponível.`).redirect('/minhas-apostas');
  });

  app.post('/jogo/:id/contestar', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    await ex.openDispute({ userId: req.user.id, matchId: Number(req.params.id), text: req.body?.motivo, ip: req.ip });
    return reply.flash('ok', 'Contestação registrada. A liquidação fica parada até a gente analisar.').redirect(`/jogo/${req.params.id}`);
  });

  app.get('/minhas-apostas', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const uid = req.user.id;
    const openOffers = (await query(`
      SELECT o.*, m.player_a, m.player_b, m.status AS match_status, m.score_a, m.score_b, m.starts_at
      FROM offers o JOIN matches m ON m.id = o.match_id
      WHERE o.user_id = $1 AND o.status = 'open' ORDER BY o.id DESC`, [uid])).rows;
    const bets = (await query(`
      SELECT b.*, m.player_a, m.player_b, m.status AS match_status, m.score_a, m.score_b, m.starts_at, m.result,
             mk.name AS maker_name, tk.name AS taker_name
      FROM bets b JOIN matches m ON m.id = b.match_id JOIN users mk ON mk.id = b.maker_id JOIN users tk ON tk.id = b.taker_id
      WHERE (b.maker_id = $1 OR b.taker_id = $1) ORDER BY (b.status = 'open') DESC, b.id DESC LIMIT 200`, [uid])).rows;
    const live = bets.filter((b) => b.status === 'open');
    const closed = bets.filter((b) => b.status !== 'open');
    const inPlay = openOffers.reduce((s, o) => s + o.remaining_cents, 0) + live.reduce((s, b) => s + (b.maker_id === uid ? b.maker_risk_cents : b.taker_risk_cents), 0);
    const f = ['abertas', 'casadas', 'encerradas'].includes(req.query.f) ? req.query.f : (openOffers.length ? 'abertas' : live.length ? 'casadas' : 'abertas');
    return reply.page('my_bets', { title: 'Minhas apostas', openOffers, live, closed, inPlay, f });
  });

  app.get('/carteira', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const ledger = (await query(`SELECT * FROM ledger WHERE user_id = $1 ORDER BY id DESC LIMIT 60`, [req.user.id])).rows;
    const pending = (await query(`SELECT * FROM cash_requests WHERE user_id = $1 AND status = 'pending' ORDER BY id DESC`, [req.user.id])).rows;
    return reply.page('wallet', { title: 'Carteira', ledger, pending });
  });

  app.post('/carteira/depositar', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const amount = parseBRL(req.body?.valor);
    if (amount == null) throw new ex.ExchangeError('Informe o valor');
    const r = await ex.requestDeposit({ userId: req.user.id, amountCents: amount, ip: req.ip });
    return reply.flash('ok', `Pedido de depósito #${r.id} registrado. Faça o Pix e o valor entra assim que a gente confirmar.`).redirect('/carteira');
  });

  app.post('/carteira/sacar', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const amount = parseBRL(req.body?.valor);
    if (amount == null) throw new ex.ExchangeError('Informe o valor');
    const r = await ex.requestWithdraw({ userId: req.user.id, amountCents: amount, ip: req.ip });
    return reply.flash('ok', `Saque #${r.id} pedido. Cai na chave Pix do seu CPF assim que for pago.`).redirect('/carteira');
  });

  app.get('/conta', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return reply.page('account', { title: 'Conta' });
  });

  app.post('/conta/autoexclusao', async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const days = [30, 90, 180, 365].includes(Number(req.body?.dias)) ? Number(req.body.dias) : 30;
    const open = (await query(`SELECT 1 FROM offers WHERE user_id = $1 AND status = 'open' LIMIT 1`, [req.user.id])).rows[0];
    if (open) throw new ex.ExchangeError('Cancele suas ofertas abertas antes de pedir a autoexclusão');
    await query(`UPDATE users SET self_excluded_until = now() + ($2 || ' days')::interval WHERE id = $1`, [req.user.id, String(days)]);
    await query('INSERT INTO audit_log (user_id, action, details, ip) VALUES ($1,$2,$3,$4)', [req.user.id, 'user.self_exclude', JSON.stringify({ days }), req.ip]);
    return reply.flash('ok', `Autoexclusão ativada por ${days} dias. Você ainda pode sacar o que tem na carteira.`).redirect('/conta');
  });
}
