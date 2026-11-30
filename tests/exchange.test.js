// Testes das regras de dinheiro. Precisa de um Postgres de teste:
//   TEST_DATABASE_URL=postgres://postgres@localhost:5432/sinuca_test npm test
// ATENÇÃO: o banco de teste é apagado e recriado a cada execução.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:5433/sinuca_test';
const { pool, query, migrate, withTx } = await import('../src/db.js');
const wallet = await import('../src/services/wallet.js');
const ex = await import('../src/services/exchange.js');
const { hashPassword } = await import('../src/lib/auth.js');

let admin, A, B, C;

async function mkUser(name, cpf, balance = 0, role = 'client') {
  const { rows } = await query(
    `INSERT INTO users (name, cpf, phone, birth_date, password_hash, role) VALUES ($1,$2,'71999999999','1990-01-01',$3,$4) RETURNING id`,
    [name, cpf, await hashPassword('x'), role],
  );
  const id = rows[0].id;
  if (balance) await withTx((c) => wallet.credit(c, id, balance, 'deposit', { note: 'inicial' }));
  return id;
}
async function bal(id) {
  const { rows } = await query('SELECT balance_cents AS b, locked_cents AS l FROM users WHERE id=$1', [id]);
  return rows[0];
}
async function totalMoney() {
  const { rows } = await query('SELECT COALESCE(SUM(balance_cents + locked_cents),0) AS t FROM users');
  return rows[0].t;
}
// O razão precisa contar a história certinha: cada linha muda o disponível em amount_cents
// (bet_loss é a exceção: tira do bloqueado), e a última linha bate com o saldo atual do usuário.
async function ledgerConsistent(id) {
  const { rows } = await query('SELECT * FROM ledger WHERE user_id=$1 ORDER BY id', [id]);
  let b = 0, l = 0;
  for (const r of rows) {
    if (r.kind === 'bet_loss') { l += r.amount_cents; }
    else if (r.kind === 'lock') { b += r.amount_cents; l -= r.amount_cents; }
    else if (['unlock', 'void_refund'].includes(r.kind)) { b += r.amount_cents; l -= r.amount_cents; }
    else if (r.kind === 'bet_win') { b += r.amount_cents; assert.ok(r.locked_after < l, `linha ${r.id}: ganho deve liberar o bloqueado`); l = r.locked_after; }
    else { b += r.amount_cents; }
    assert.equal(r.balance_after, b, `linha ${r.id} (${r.kind}): disponível após deveria ser ${b}`);
    assert.equal(r.locked_after, l, `linha ${r.id} (${r.kind}): bloqueado após deveria ser ${l}`);
  }
  const cur = await bal(id);
  assert.deepEqual(cur, { b, l }, `saldo do usuário ${id} não bate com o razão`);
}

before(async () => {
  await query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  admin = await mkUser('Casa', '00000000000', 0, 'admin');
  A = await mkUser('Maker', '11111111111', 100000);
  B = await mkUser('Taker B', '22222222222', 100000);
  C = await mkUser('Taker C', '33333333333', 100000);
});
after(async () => { await pool.end(); });

test('oferta: bloqueia o valor; casa parcial; completa; liquida com comissão', async () => {
  const m = await ex.createMatch({ adminId: admin, playerA: 'Baianinho', playerB: 'Rafael', bestOf: 7, startsAt: new Date() });
  const offer = await ex.createOffer({ userId: A, matchId: m.id, side: 'A', stakeCents: 100000, winCents: 80000 });
  assert.deepEqual(await bal(A), { b: 0, l: 100000 });

  // A não pega a própria oferta
  await assert.rejects(ex.takeOffer({ userId: A, offerId: offer.id, takerRiskCents: 10000 }), /própria oferta/);

  // B arrisca 400 → casa 500 do stake (400*1000/800)
  const t1 = await ex.takeOffer({ userId: B, offerId: offer.id, takerRiskCents: 40000 });
  assert.equal(t1.makerRisk, 50000);
  assert.equal(t1.takerRisk, 40000);
  assert.equal(t1.remaining, 50000);
  assert.deepEqual(await bal(B), { b: 60000, l: 40000 });

  // C tenta arriscar 1000 → só cabe o resto (500 do maker ⇒ C arrisca 400)
  const t2 = await ex.takeOffer({ userId: C, offerId: offer.id, takerRiskCents: 100000 });
  assert.equal(t2.makerRisk, 50000);
  assert.equal(t2.takerRisk, 40000);
  assert.equal(t2.remaining, 0);
  const o2 = (await query('SELECT * FROM offers WHERE id=$1', [offer.id])).rows[0];
  assert.equal(o2.status, 'matched');
  await assert.rejects(ex.takeOffer({ userId: B, offerId: offer.id, takerRiskCents: 1000 }), /já foi pega/);

  // Resultado: A ganha 4×2. Dentro da janela não liquida sem force.
  await ex.postResult({ adminId: admin, matchId: m.id, result: 'A', scoreA: 4, scoreB: 2 });
  await assert.rejects(ex.settleMatch({ adminId: admin, matchId: m.id }), /janela/);
  const r = await ex.settleMatch({ adminId: admin, matchId: m.id, force: true });
  assert.equal(r.settled, 2);
  assert.equal(r.totalCommission, 4000); // 5% de 800 de lucro
  assert.deepEqual(await bal(A), { b: 100000 + 80000 - 4000, l: 0 });
  assert.deepEqual(await bal(B), { b: 60000, l: 0 });
  assert.deepEqual(await bal(C), { b: 60000, l: 0 });
  assert.deepEqual(await bal(admin), { b: 4000, l: 0 });
  assert.equal(await totalMoney(), 300000);
  for (const id of [A, B, C, admin]) await ledgerConsistent(id);
});

test('cancelar oferta parcialmente casada devolve só o que faltava', async () => {
  const m = await ex.createMatch({ adminId: admin, playerA: 'Índio', playerB: 'Nenê', startsAt: new Date() });
  const before = await bal(A);
  const offer = await ex.createOffer({ userId: A, matchId: m.id, side: 'B', stakeCents: 30000, winCents: 30000 });
  await ex.takeOffer({ userId: B, offerId: offer.id, takerRiskCents: 10000 });
  await assert.rejects(ex.cancelOffer({ userId: B, offerId: offer.id }), /não é sua/);
  await ex.cancelOffer({ userId: A, offerId: offer.id });
  const after = await bal(A);
  assert.equal(after.b, before.b - 10000); // 100 continua travado na aposta casada
  assert.equal(after.l, 10000);
  // anula o jogo → todo mundo recebe de volta
  await ex.voidMatch({ adminId: admin, matchId: m.id, reason: 'teste' });
  assert.deepEqual(await bal(A), before);
  assert.equal((await bal(B)).l, 0);
  assert.equal(await totalMoney(), 300000);
});

test('vantagem: empate ajustado anula; derrota ajustada paga o outro lado', async () => {
  const m = await ex.createMatch({ adminId: admin, playerA: 'Chuchu', playerB: 'Tiago', startsAt: new Date() });
  const a0 = await bal(A), b0 = await bal(B), c0 = await bal(C);
  // A bota no Chuchu dando +2 para Tiago; B pega. Placar 4×2 → ajustado 4×4 → anula.
  const o1 = await ex.createOffer({ userId: A, matchId: m.id, side: 'A', handicap: 2, stakeCents: 10000, winCents: 10000 });
  await ex.takeOffer({ userId: B, offerId: o1.id, takerRiskCents: 10000 });
  // A bota no Chuchu dando +3 para Tiago; C pega. Placar 4×2 → ajustado 4×5 → C (lado Tiago) ganha.
  const o2 = await ex.createOffer({ userId: A, matchId: m.id, side: 'A', handicap: 3, stakeCents: 10000, winCents: 10000 });
  await ex.takeOffer({ userId: C, offerId: o2.id, takerRiskCents: 10000 });
  await ex.postResult({ adminId: admin, matchId: m.id, result: 'A', scoreA: 4, scoreB: 2 });
  const r = await ex.settleMatch({ adminId: admin, matchId: m.id, force: true });
  assert.equal(r.voided, 1);
  assert.equal(r.settled, 1);
  assert.deepEqual(await bal(A), { b: a0.b - 10000, l: 0 });
  assert.deepEqual(await bal(B), b0);
  assert.deepEqual(await bal(C), { b: c0.b + 10000 - 500, l: 0 });
});

test('fechar o jogo devolve ofertas abertas; jogador não aposta no próprio jogo', async () => {
  const m = await ex.createMatch({ adminId: admin, playerA: 'Taker B', playerB: 'X', startsAt: new Date(), playerAUser: B });
  await assert.rejects(ex.createOffer({ userId: B, matchId: m.id, side: 'A', stakeCents: 5000, winCents: 5000 }), /próprio jogo/);
  const a0 = await bal(A);
  await ex.createOffer({ userId: A, matchId: m.id, side: 'A', stakeCents: 5000, winCents: 5000 });
  assert.equal((await bal(A)).l, 5000);
  await ex.updateMatch({ adminId: admin, matchId: m.id, status: 'closed' });
  assert.deepEqual(await bal(A), a0);
  await assert.rejects(ex.createOffer({ userId: A, matchId: m.id, side: 'A', stakeCents: 5000, winCents: 5000 }), /encerradas/);
});

test('saque sai na hora do pedido e volta se recusado; depósito só entra quando confirmado', async () => {
  const c0 = await bal(C);
  const w = await ex.requestWithdraw({ userId: C, amountCents: 20000 });
  assert.equal((await bal(C)).b, c0.b - 20000);
  await assert.rejects(ex.requestWithdraw({ userId: C, amountCents: 5000 }), /já tem um saque/);
  await ex.resolveCashRequest({ adminId: admin, requestId: w.id, paid: false, note: 'chave errada' });
  assert.deepEqual(await bal(C), c0);
  const d = await ex.requestDeposit({ userId: C, amountCents: 15000 });
  assert.deepEqual(await bal(C), c0);
  await ex.resolveCashRequest({ adminId: admin, requestId: d.id, paid: true });
  assert.equal((await bal(C)).b, c0.b + 15000);
  await assert.rejects(ex.resolveCashRequest({ adminId: admin, requestId: d.id, paid: true }), /já resolvido/);
  await ledgerConsistent(C);
});

test('limites: oferta mínima/máxima, proporção e saldo', async () => {
  const m = await ex.createMatch({ adminId: admin, playerA: 'P', playerB: 'Q', startsAt: new Date() });
  await assert.rejects(ex.createOffer({ userId: A, matchId: m.id, side: 'A', stakeCents: 500, winCents: 500 }), /mínimo/);
  await assert.rejects(ex.createOffer({ userId: A, matchId: m.id, side: 'A', stakeCents: 600000, winCents: 500 }), /máximo/);
  await assert.rejects(ex.createOffer({ userId: A, matchId: m.id, side: 'A', stakeCents: 10000, winCents: 300000 }), /Proporção/);
  await assert.rejects(ex.createOffer({ userId: A, matchId: m.id, side: 'A', stakeCents: 490000, winCents: 490000 }), /Saldo insuficiente/);
});
