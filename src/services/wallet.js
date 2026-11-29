// Carteira: toda alteração de saldo passa por aqui, sempre dentro de uma transação (client = pg client em BEGIN).
// Regras: disponível (balance_cents) e bloqueado (locked_cents) nunca ficam negativos (o banco também garante).

export class WalletError extends Error {
  constructor(msg) { super(msg); this.name = 'WalletError'; this.status = 400; }
}

// Trava a linha do usuário e devolve saldo atual.
export async function lockUser(client, userId) {
  const { rows } = await client.query('SELECT id, balance_cents, locked_cents, status, is_player FROM users WHERE id = $1 FOR UPDATE', [userId]);
  if (!rows[0]) throw new WalletError('Usuário não encontrado');
  return rows[0];
}

async function record(client, userId, kind, amount, balanceAfter, lockedAfter, ref = {}, createdBy = null) {
  await client.query(
    `INSERT INTO ledger (user_id, kind, amount_cents, balance_after, locked_after, ref_type, ref_id, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [userId, kind, amount, balanceAfter, lockedAfter, ref.type || null, ref.id || null, ref.note || null, createdBy],
  );
}

// Crédito no disponível (depósito, prêmio, estorno, ajuste manual).
export async function credit(client, userId, amount, kind, ref = {}, createdBy = null) {
  if (!(amount > 0)) throw new WalletError('Valor inválido');
  const u = await lockUser(client, userId);
  const balance = u.balance_cents + amount;
  await client.query('UPDATE users SET balance_cents = $2 WHERE id = $1', [userId, balance]);
  await record(client, userId, kind, amount, balance, u.locked_cents, ref, createdBy);
  return balance;
}

// Débito do disponível (saque, ajuste manual).
export async function debit(client, userId, amount, kind, ref = {}, createdBy = null) {
  if (!(amount > 0)) throw new WalletError('Valor inválido');
  const u = await lockUser(client, userId);
  if (u.balance_cents < amount) throw new WalletError('Saldo insuficiente');
  const balance = u.balance_cents - amount;
  await client.query('UPDATE users SET balance_cents = $2 WHERE id = $1', [userId, balance]);
  await record(client, userId, kind, -amount, balance, u.locked_cents, ref, createdBy);
  return balance;
}

// Move do disponível para o bloqueado (oferta criada / aposta pega).
export async function lock(client, userId, amount, ref = {}) {
  if (!(amount > 0)) throw new WalletError('Valor inválido');
  const u = await lockUser(client, userId);
  if (u.status !== 'active') throw new WalletError('Conta bloqueada');
  if (u.balance_cents < amount) throw new WalletError('Saldo insuficiente');
  const balance = u.balance_cents - amount;
  const locked = u.locked_cents + amount;
  await client.query('UPDATE users SET balance_cents = $2, locked_cents = $3 WHERE id = $1', [userId, balance, locked]);
  await record(client, userId, 'lock', -amount, balance, locked, ref);
}

// Devolve do bloqueado para o disponível (cancelamento, jogo anulado).
export async function unlock(client, userId, amount, ref = {}, kind = 'unlock') {
  if (!(amount > 0)) return;
  const u = await lockUser(client, userId);
  if (u.locked_cents < amount) throw new WalletError('Bloqueio inconsistente');
  const balance = u.balance_cents + amount;
  const locked = u.locked_cents - amount;
  await client.query('UPDATE users SET balance_cents = $2, locked_cents = $3 WHERE id = $1', [userId, balance, locked]);
  await record(client, userId, kind, amount, balance, locked, ref);
}

// Liquidação de uma aposta: o perdedor perde o bloqueado; o ganhador recebe o bloqueado de volta + lucro líquido.
export async function settleLoss(client, userId, amount, ref = {}) {
  const u = await lockUser(client, userId);
  if (u.locked_cents < amount) throw new WalletError('Bloqueio inconsistente');
  const locked = u.locked_cents - amount;
  await client.query('UPDATE users SET locked_cents = $2 WHERE id = $1', [userId, locked]);
  await record(client, userId, 'bet_loss', -amount, u.balance_cents, locked, ref);
}

export async function settleWin(client, userId, riskAmount, netProfit, ref = {}) {
  const u = await lockUser(client, userId);
  if (u.locked_cents < riskAmount) throw new WalletError('Bloqueio inconsistente');
  const locked = u.locked_cents - riskAmount;
  const balance = u.balance_cents + riskAmount + netProfit;
  await client.query('UPDATE users SET balance_cents = $2, locked_cents = $3 WHERE id = $1', [userId, balance, locked]);
  await record(client, userId, 'bet_win', riskAmount + netProfit, balance, locked, ref);
}

export async function houseUser(client) {
  const { rows } = await client.query(`SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`);
  return rows[0] ? rows[0].id : null;
}
