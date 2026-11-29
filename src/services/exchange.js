// Regras da exchange. Tudo roda dentro de withTx (transação) e usa o wallet para mexer em saldo.
//
// Oferta: quem cria (maker) arrisca stake_cents para ganhar win_cents no lado `side`.
// Quem pega (taker) escolhe quanto quer arriscar; a parte casada da oferta é proporcional:
//   maker_risk = round(taker_risk * stake / win)   (nunca passa do que resta na oferta)
// Liquidação: quem perde perde o bloqueado; quem ganha recebe o bloqueado de volta
//   + lucro (o risco do outro) − comissão (bps sobre o lucro). A comissão vai para a conta da casa (admin).
// Vantagem (handicap): partidas somadas ao placar do lado contrário ao do maker. Empate ajustado = aposta anulada.

import { withTx, getSettings } from '../db.js';
import * as wallet from './wallet.js';
import { WalletError } from './wallet.js';

export class ExchangeError extends Error {
  constructor(msg, status = 400) { super(msg); this.name = 'ExchangeError'; this.status = status; }
}

const BET_OPEN_STATUSES = ['scheduled', 'live'];

async function audit(client, userId, action, details, ip = null) {
  await client.query('INSERT INTO audit_log (user_id, action, details, ip) VALUES ($1,$2,$3,$4)', [userId, action, JSON.stringify(details || {}), ip]);
}

async function lockMatch(client, matchId) {
  const { rows } = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
  if (!rows[0]) throw new ExchangeError('Jogo não encontrado', 404);
  return rows[0];
}

function assertCanBet(user, match) {
  if (user.status !== 'active') throw new ExchangeError('Conta bloqueada');
  if (user.self_excluded_until && new Date(user.self_excluded_until) > new Date()) throw new ExchangeError('Conta em autoexclusão');
  if (!BET_OPEN_STATUSES.includes(match.status)) throw new ExchangeError('Apostas encerradas para este jogo');
  if (match.player_a_user === user.id || match.player_b_user === user.id) throw new ExchangeError('Jogador não aposta no próprio jogo');
}

async function getUser(client, userId) {
  const { rows } = await client.query('SELECT id, status, self_excluded_until, is_player FROM users WHERE id = $1', [userId]);
  if (!rows[0]) throw new ExchangeError('Usuário não encontrado', 404);
  return rows[0];
}

// ---------- ofertas ----------

export async function createOffer({ userId, matchId, side, handicap = 0, stakeCents, winCents, ip = null }) {
  if (!['A', 'B'].includes(side)) throw new ExchangeError('Lado inválido');
  handicap = Number(handicap) || 0;
  if (handicap < 0 || handicap > 10) throw new ExchangeError('Vantagem inválida');
  const s = await getSettings();
  if (!Number.isInteger(stakeCents) || stakeCents < s.minOfferCents) throw new ExchangeError(`Valor mínimo da oferta: R$ ${(s.minOfferCents / 100).toFixed(2)}`);
  if (stakeCents > s.maxOfferCents) throw new ExchangeError(`Valor máximo da oferta: R$ ${(s.maxOfferCents / 100).toFixed(2)}`);
  if (!Number.isInteger(winCents) || winCents < 100) throw new ExchangeError('Valor a receber inválido (mínimo R$ 1,00)');
  if (winCents > stakeCents * 20 || stakeCents > winCents * 20) throw new ExchangeError('Proporção fora do limite (máximo 20 pra 1)');

  return withTx(async (client) => {
    const user = await getUser(client, userId);
    const match = await lockMatch(client, matchId);
    assertCanBet(user, match);
    const { rows } = await client.query(
      `INSERT INTO offers (match_id, user_id, side, handicap, stake_cents, win_cents, remaining_cents, created_ip)
       VALUES ($1,$2,$3,$4,$5,$6,$5,$7) RETURNING *`,
      [matchId, userId, side, handicap, stakeCents, winCents, ip],
    );
    const offer = rows[0];
    await wallet.lock(client, userId, stakeCents, { type: 'offer', id: offer.id, note: `Oferta ${side === 'A' ? match.player_a : match.player_b}` });
    await audit(client, userId, 'offer.create', { offerId: offer.id, matchId, side, handicap, stakeCents, winCents }, ip);
    return offer;
  });
}

// taker informa quanto quer arriscar (takerRiskCents). Se passar do que a oferta ainda tem, casa só o que dá.
export async function takeOffer({ userId, offerId, takerRiskCents, ip = null }) {
  if (!Number.isInteger(takerRiskCents) || takerRiskCents < 100) throw new ExchangeError('Valor inválido (mínimo R$ 1,00)');
  return withTx(async (client) => {
    const user = await getUser(client, userId);
    const { rows } = await client.query('SELECT * FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
    const offer = rows[0];
    if (!offer) throw new ExchangeError('Oferta não encontrada', 404);
    if (offer.status !== 'open' || offer.remaining_cents <= 0) throw new ExchangeError('Essa oferta já foi pega ou cancelada');
    if (offer.user_id === userId) throw new ExchangeError('Você não pode pegar a própria oferta');
    const match = await lockMatch(client, offer.match_id);
    assertCanBet(user, match);

    // Quanto da oferta esse risco casa: maker_risk = taker_risk * stake / win
    let makerRisk = Math.round((takerRiskCents * offer.stake_cents) / offer.win_cents);
    let takerRisk = takerRiskCents;
    if (makerRisk > offer.remaining_cents) {
      makerRisk = offer.remaining_cents;
      takerRisk = Math.ceil((makerRisk * offer.win_cents) / offer.stake_cents);
    }
    if (makerRisk < 1) throw new ExchangeError('Valor muito pequeno para casar com essa oferta');

    const bet = (await client.query(
      `INSERT INTO bets (match_id, offer_id, maker_id, taker_id, maker_side, handicap, maker_risk_cents, taker_risk_cents, taker_ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [offer.match_id, offer.id, offer.user_id, userId, offer.side, offer.handicap, makerRisk, takerRisk, ip],
    )).rows[0];

    const takerSideName = offer.side === 'A' ? match.player_b : match.player_a;
    await wallet.lock(client, userId, takerRisk, { type: 'bet', id: bet.id, note: `Peguei oferta · boto no ${takerSideName}` });

    const remaining = offer.remaining_cents - makerRisk;
    await client.query('UPDATE offers SET remaining_cents = $2, status = $3 WHERE id = $1', [offer.id, remaining, remaining === 0 ? 'matched' : 'open']);
    await audit(client, userId, 'offer.take', { offerId: offer.id, betId: bet.id, makerRisk, takerRisk }, ip);
    return { bet, makerRisk, takerRisk, remaining };
  });
}

export async function cancelOffer({ userId, offerId, byAdmin = false, ip = null }) {
  return withTx(async (client) => {
    const { rows } = await client.query('SELECT * FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
    const offer = rows[0];
    if (!offer) throw new ExchangeError('Oferta não encontrada', 404);
    if (!byAdmin && offer.user_id !== userId) throw new ExchangeError('Essa oferta não é sua', 403);
    if (offer.status !== 'open') throw new ExchangeError('Oferta já encerrada');
    await client.query(`UPDATE offers SET status = 'cancelled', remaining_cents = 0 WHERE id = $1`, [offer.id]);
    await wallet.unlock(client, offer.user_id, offer.remaining_cents, { type: 'offer', id: offer.id, note: 'Oferta cancelada · devolvido' });
    await audit(client, userId, 'offer.cancel', { offerId: offer.id, refunded: offer.remaining_cents, byAdmin }, ip);
    return offer;
  });
}

// Cancela todas as ofertas abertas de um jogo (apostas encerradas / resultado lançado). Usa o client da transação atual.
async function cancelOpenOffers(client, matchId, actorId) {
  const { rows } = await client.query(`SELECT * FROM offers WHERE match_id = $1 AND status = 'open' FOR UPDATE`, [matchId]);
  for (const o of rows) {
    await client.query(`UPDATE offers SET status = 'cancelled', remaining_cents = 0 WHERE id = $1`, [o.id]);
    await wallet.unlock(client, o.user_id, o.remaining_cents, { type: 'offer', id: o.id, note: 'Apostas encerradas · parte não casada devolvida' });
  }
  if (rows.length) await audit(client, actorId, 'offers.autocancel', { matchId, count: rows.length });
  return rows.length;
}

// ---------- jogos (admin) ----------

export async function createMatch({ adminId, playerA, playerB, bestOf = 7, startsAt, streamUrl = null, playerAUser = null, playerBUser = null }) {
  if (!playerA || !playerB) throw new ExchangeError('Informe os dois jogadores');
  if (!startsAt || isNaN(new Date(startsAt))) throw new ExchangeError('Data/hora inválida');
  bestOf = Number(bestOf) || 7;
  return withTx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO matches (player_a, player_b, best_of, starts_at, stream_url, player_a_user, player_b_user, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [playerA.trim(), playerB.trim(), bestOf, new Date(startsAt), streamUrl || null, playerAUser || null, playerBUser || null, adminId],
    );
    await audit(client, adminId, 'match.create', { matchId: rows[0].id });
    return rows[0];
  });
}

export async function updateMatch({ adminId, matchId, playerA, playerB, bestOf, startsAt, streamUrl, scoreA, scoreB, status }) {
  return withTx(async (client) => {
    const m = await lockMatch(client, matchId);
    if (['settled', 'void'].includes(m.status)) throw new ExchangeError('Jogo já encerrado');
    const next = {
      player_a: playerA?.trim() || m.player_a,
      player_b: playerB?.trim() || m.player_b,
      best_of: Number(bestOf) || m.best_of,
      starts_at: startsAt && !isNaN(new Date(startsAt)) ? new Date(startsAt) : m.starts_at,
      stream_url: streamUrl !== undefined ? (streamUrl || null) : m.stream_url,
      score_a: scoreA !== undefined && scoreA !== '' ? Number(scoreA) : m.score_a,
      score_b: scoreB !== undefined && scoreB !== '' ? Number(scoreB) : m.score_b,
    };
    let newStatus = m.status;
    if (status && ['scheduled', 'live', 'closed'].includes(status) && ['scheduled', 'live', 'closed'].includes(m.status)) newStatus = status;
    await client.query(
      `UPDATE matches SET player_a=$2, player_b=$3, best_of=$4, starts_at=$5, stream_url=$6, score_a=$7, score_b=$8, status=$9 WHERE id=$1`,
      [matchId, next.player_a, next.player_b, next.best_of, next.starts_at, next.stream_url, next.score_a, next.score_b, newStatus],
    );
    let cancelled = 0;
    if (newStatus === 'closed' && m.status !== 'closed') cancelled = await cancelOpenOffers(client, matchId, adminId);
    await audit(client, adminId, 'match.update', { matchId, status: newStatus, cancelledOffers: cancelled });
    return { ...m, ...next, status: newStatus };
  });
}

// Lança o resultado: fecha ofertas abertas, abre a janela de contestação. Liquidação só depois (settleMatch).
export async function postResult({ adminId, matchId, result, scoreA, scoreB }) {
  if (!['A', 'B'].includes(result)) throw new ExchangeError('Resultado inválido');
  const s = await getSettings();
  return withTx(async (client) => {
    const m = await lockMatch(client, matchId);
    if (!['scheduled', 'live', 'closed'].includes(m.status)) throw new ExchangeError('Esse jogo não aceita resultado agora');
    const sa = scoreA !== undefined && scoreA !== '' ? Number(scoreA) : m.score_a;
    const sb = scoreB !== undefined && scoreB !== '' ? Number(scoreB) : m.score_b;
    if ((result === 'A' && sa <= sb) || (result === 'B' && sb <= sa)) throw new ExchangeError('Placar não bate com o vencedor');
    const disputeUntil = new Date(Date.now() + s.disputeMinutes * 60000);
    await client.query(
      `UPDATE matches SET status='result_posted', result=$2, score_a=$3, score_b=$4, result_posted_at=now(), dispute_until=$5 WHERE id=$1`,
      [matchId, result, sa, sb, disputeUntil],
    );
    const cancelled = await cancelOpenOffers(client, matchId, adminId);
    await audit(client, adminId, 'match.result', { matchId, result, sa, sb, cancelledOffers: cancelled });
    return { disputeUntil, cancelled };
  });
}

// Decide a aposta pelo placar + vantagem. Devolve 'maker' | 'taker' | 'void'.
export function decideBet(bet, match) {
  let a = match.score_a, b = match.score_b;
  if (bet.maker_side === 'A') b += bet.handicap; else a += bet.handicap;
  if (a === b) return 'void';
  const winnerSide = a > b ? 'A' : 'B';
  return winnerSide === bet.maker_side ? 'maker' : 'taker';
}

export async function settleMatch({ adminId, matchId, force = false }) {
  const s = await getSettings();
  return withTx(async (client) => {
    const m = await lockMatch(client, matchId);
    if (m.status !== 'result_posted') throw new ExchangeError('Lance o resultado antes de liquidar');
    if (!force && m.dispute_until && new Date(m.dispute_until) > new Date()) throw new ExchangeError('Ainda dentro da janela de contestação');
    const openDisputes = (await client.query(`SELECT count(*)::int AS n FROM disputes WHERE match_id=$1 AND status='open'`, [matchId])).rows[0].n;
    if (openDisputes > 0 && !force) throw new ExchangeError('Há contestação aberta neste jogo');

    const house = await wallet.houseUser(client);
    const bets = (await client.query(`SELECT * FROM bets WHERE match_id=$1 AND status='open' ORDER BY id FOR UPDATE`, [matchId])).rows;
    let totalCommission = 0, settled = 0, voided = 0;
    const label = `${m.player_a} × ${m.player_b}`;
    for (const bet of bets) {
      const outcome = decideBet(bet, m);
      if (outcome === 'void') {
        await wallet.unlock(client, bet.maker_id, bet.maker_risk_cents, { type: 'bet', id: bet.id, note: `Anulada (empate com vantagem) · ${label}` }, 'void_refund');
        await wallet.unlock(client, bet.taker_id, bet.taker_risk_cents, { type: 'bet', id: bet.id, note: `Anulada (empate com vantagem) · ${label}` }, 'void_refund');
        await client.query(`UPDATE bets SET status='void', settled_at=now() WHERE id=$1`, [bet.id]);
        voided++;
        continue;
      }
      const winnerId = outcome === 'maker' ? bet.maker_id : bet.taker_id;
      const loserId = outcome === 'maker' ? bet.taker_id : bet.maker_id;
      const winnerRisk = outcome === 'maker' ? bet.maker_risk_cents : bet.taker_risk_cents;
      const loserRisk = outcome === 'maker' ? bet.taker_risk_cents : bet.maker_risk_cents;
      const commission = Math.floor((loserRisk * s.commissionBps) / 10000);
      const net = loserRisk - commission;
      await wallet.settleLoss(client, loserId, loserRisk, { type: 'bet', id: bet.id, note: `Perdeu · ${label} · ${m.score_a} × ${m.score_b}` });
      await wallet.settleWin(client, winnerId, winnerRisk, net, { type: 'bet', id: bet.id, note: `Ganhou · ${label} · lucro ${(loserRisk / 100).toFixed(2)} − comissão ${(commission / 100).toFixed(2)}` });
      if (commission > 0 && house) await wallet.credit(client, house, commission, 'commission', { type: 'bet', id: bet.id, note: `Comissão · ${label}` });
      await client.query(`UPDATE bets SET status=$2, commission_cents=$3, settled_at=now() WHERE id=$1`, [bet.id, outcome === 'maker' ? 'maker_won' : 'taker_won', commission]);
      totalCommission += commission;
      settled++;
    }
    await client.query(`UPDATE matches SET status='settled', settled_at=now() WHERE id=$1`, [matchId]);
    await audit(client, adminId, 'match.settle', { matchId, settled, voided, totalCommission, force });
    return { settled, voided, totalCommission };
  });
}

// Anula o jogo: devolve tudo de todas as apostas casadas e cancela ofertas abertas.
export async function voidMatch({ adminId, matchId, reason = '' }) {
  return withTx(async (client) => {
    const m = await lockMatch(client, matchId);
    if (['settled', 'void'].includes(m.status)) throw new ExchangeError('Jogo já encerrado');
    const label = `${m.player_a} × ${m.player_b}`;
    const bets = (await client.query(`SELECT * FROM bets WHERE match_id=$1 AND status='open' ORDER BY id FOR UPDATE`, [matchId])).rows;
    for (const bet of bets) {
      await wallet.unlock(client, bet.maker_id, bet.maker_risk_cents, { type: 'bet', id: bet.id, note: `Jogo anulado · ${label}` }, 'void_refund');
      await wallet.unlock(client, bet.taker_id, bet.taker_risk_cents, { type: 'bet', id: bet.id, note: `Jogo anulado · ${label}` }, 'void_refund');
      await client.query(`UPDATE bets SET status='void', settled_at=now() WHERE id=$1`, [bet.id]);
    }
    const cancelled = await cancelOpenOffers(client, matchId, adminId);
    await client.query(`UPDATE matches SET status='void', settled_at=now() WHERE id=$1`, [matchId]);
    await audit(client, adminId, 'match.void', { matchId, reason, bets: bets.length, cancelledOffers: cancelled });
    return { bets: bets.length, cancelled };
  });
}

// Admin aceita contestação: volta o jogo para "closed" para lançar o resultado de novo.
export async function resolveDispute({ adminId, disputeId, accept, note = '' }) {
  return withTx(async (client) => {
    const d = (await client.query('SELECT * FROM disputes WHERE id=$1 FOR UPDATE', [disputeId])).rows[0];
    if (!d) throw new ExchangeError('Contestação não encontrada', 404);
    if (d.status !== 'open') throw new ExchangeError('Contestação já resolvida');
    await client.query(`UPDATE disputes SET status=$2, admin_note=$3, resolved_at=now() WHERE id=$1`, [disputeId, accept ? 'accepted' : 'rejected', note || null]);
    if (accept) {
      const m = await lockMatch(client, d.match_id);
      if (m.status === 'result_posted') {
        await client.query(`UPDATE matches SET status='closed', result=NULL, result_posted_at=NULL, dispute_until=NULL WHERE id=$1`, [m.id]);
      }
    }
    await audit(client, adminId, 'dispute.resolve', { disputeId, accept, matchId: d.match_id });
    return d;
  });
}

export async function openDispute({ userId, matchId, text, ip = null }) {
  text = String(text || '').trim();
  if (text.length < 5) throw new ExchangeError('Explique o motivo da contestação');
  return withTx(async (client) => {
    const m = await lockMatch(client, matchId);
    if (m.status !== 'result_posted') throw new ExchangeError('Só dá para contestar depois do resultado e antes da liquidação');
    if (m.dispute_until && new Date(m.dispute_until) < new Date()) throw new ExchangeError('Janela de contestação encerrada');
    const has = (await client.query(`SELECT 1 FROM bets WHERE match_id=$1 AND status='open' AND (maker_id=$2 OR taker_id=$2) LIMIT 1`, [matchId, userId])).rows[0];
    if (!has) throw new ExchangeError('Você não tem aposta valendo neste jogo');
    const dup = (await client.query(`SELECT 1 FROM disputes WHERE match_id=$1 AND user_id=$2 AND status='open'`, [matchId, userId])).rows[0];
    if (dup) throw new ExchangeError('Você já abriu uma contestação para este jogo');
    const { rows } = await client.query('INSERT INTO disputes (match_id, user_id, text) VALUES ($1,$2,$3) RETURNING *', [matchId, userId, text.slice(0, 1000)]);
    await audit(client, userId, 'dispute.open', { matchId, disputeId: rows[0].id }, ip);
    return rows[0];
  });
}

// ---------- caixa (v0.1: Pix manual conferido pelo admin) ----------

export async function requestDeposit({ userId, amountCents, ip = null }) {
  if (!Number.isInteger(amountCents) || amountCents < 1000) throw new ExchangeError('Depósito mínimo R$ 10,00');
  if (amountCents > 5000000) throw new ExchangeError('Depósito máximo R$ 50.000,00');
  return withTx(async (client) => {
    const u = await getUser(client, userId);
    if (u.status !== 'active') throw new ExchangeError('Conta bloqueada');
    if (u.self_excluded_until && new Date(u.self_excluded_until) > new Date()) throw new ExchangeError('Conta em autoexclusão');
    const { rows } = await client.query(`INSERT INTO cash_requests (user_id, kind, amount_cents) VALUES ($1,'deposit',$2) RETURNING *`, [userId, amountCents]);
    await audit(client, userId, 'deposit.request', { id: rows[0].id, amountCents }, ip);
    return rows[0];
  });
}

export async function requestWithdraw({ userId, amountCents, ip = null }) {
  const s = await getSettings();
  if (!Number.isInteger(amountCents) || amountCents < s.minWithdrawCents) throw new ExchangeError(`Saque mínimo R$ ${(s.minWithdrawCents / 100).toFixed(2)}`);
  return withTx(async (client) => {
    const u = (await client.query('SELECT id, cpf, status, balance_cents FROM users WHERE id=$1 FOR UPDATE', [userId])).rows[0];
    if (!u) throw new ExchangeError('Usuário não encontrado', 404);
    if (u.status !== 'active') throw new ExchangeError('Conta bloqueada');
    const pending = (await client.query(`SELECT 1 FROM cash_requests WHERE user_id=$1 AND kind='withdraw' AND status='pending' LIMIT 1`, [userId])).rows[0];
    if (pending) throw new ExchangeError('Você já tem um saque aguardando pagamento');
    // O dinheiro sai do disponível na hora do pedido (volta se o admin recusar). Chave Pix = CPF do titular, sempre.
    const { rows } = await client.query(`INSERT INTO cash_requests (user_id, kind, amount_cents, pix_key) VALUES ($1,'withdraw',$2,$3) RETURNING *`, [userId, amountCents, u.cpf]);
    await wallet.debit(client, userId, amountCents, 'withdraw', { type: 'withdraw', id: rows[0].id, note: 'Saque Pix · aguardando pagamento' });
    await audit(client, userId, 'withdraw.request', { id: rows[0].id, amountCents }, ip);
    return rows[0];
  });
}

export async function resolveCashRequest({ adminId, requestId, paid, note = '' }) {
  return withTx(async (client) => {
    const r = (await client.query('SELECT * FROM cash_requests WHERE id=$1 FOR UPDATE', [requestId])).rows[0];
    if (!r) throw new ExchangeError('Pedido não encontrado', 404);
    if (r.status !== 'pending') throw new ExchangeError('Pedido já resolvido');
    await client.query(`UPDATE cash_requests SET status=$2, admin_note=$3, resolved_at=now(), resolved_by=$4 WHERE id=$1`, [requestId, paid ? 'paid' : 'refused', note || null, adminId]);
    if (r.kind === 'deposit' && paid) {
      await wallet.credit(client, r.user_id, r.amount_cents, 'deposit', { type: 'deposit', id: r.id, note: 'Depósito Pix confirmado' }, adminId);
    }
    if (r.kind === 'withdraw' && !paid) {
      await wallet.credit(client, r.user_id, r.amount_cents, 'withdraw_refund', { type: 'withdraw', id: r.id, note: `Saque recusado · devolvido${note ? ' · ' + note : ''}` }, adminId);
    }
    await audit(client, adminId, 'cash.resolve', { requestId, kind: r.kind, paid, amountCents: r.amount_cents });
    return r;
  });
}

export async function adminAdjust({ adminId, userId, amountCents, note }) {
  if (!Number.isInteger(amountCents) || amountCents === 0) throw new ExchangeError('Valor inválido');
  if (!note || note.trim().length < 3) throw new ExchangeError('Escreva o motivo do ajuste');
  return withTx(async (client) => {
    if (amountCents > 0) await wallet.credit(client, userId, amountCents, 'adjust', { note: `Ajuste · ${note.trim()}` }, adminId);
    else await wallet.debit(client, userId, -amountCents, 'adjust', { note: `Ajuste · ${note.trim()}` }, adminId);
    await audit(client, adminId, 'user.adjust', { userId, amountCents, note });
  });
}

export { WalletError };
