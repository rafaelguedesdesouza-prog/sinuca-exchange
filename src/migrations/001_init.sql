-- Sinuca Exchange — esquema inicial. Todo valor em centavos (inteiro).

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO settings (key, value) VALUES
  ('commission_bps', '500'),        -- 5% sobre o lucro de quem ganha
  ('dispute_minutes', '60'),        -- janela de contestação depois do resultado
  ('min_offer_cents', '1000'),      -- oferta mínima R$ 10
  ('max_offer_cents', '500000'),    -- oferta máxima R$ 5.000
  ('min_withdraw_cents', '5000'),   -- saque mínimo R$ 50
  ('site_name', 'Bateu Certo Sinuca'),
  ('house_pix_key', '')             -- chave Pix que o cliente usa para depositar (v0.1: conferido à mão)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  cpf           TEXT NOT NULL UNIQUE,
  phone         TEXT NOT NULL,
  email         TEXT,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'client' CHECK (role IN ('client','admin')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
  balance_cents BIGINT NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  locked_cents  BIGINT NOT NULL DEFAULT 0 CHECK (locked_cents >= 0),
  pix_key       TEXT,
  birth_date    DATE NOT NULL,                     -- só maiores de 18 se cadastram
  is_player     BOOLEAN NOT NULL DEFAULT FALSE,   -- jogador cadastrado não aposta no próprio jogo
  self_excluded_until TIMESTAMPTZ,                -- autoexclusão pedida pelo próprio cliente
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_ip       TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  sid        TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

-- Livro-razão: toda movimentação de saldo passa por aqui.
CREATE TABLE IF NOT EXISTS ledger (
  id            BIGSERIAL PRIMARY KEY,
  user_id       BIGINT NOT NULL REFERENCES users(id),
  kind          TEXT NOT NULL,     -- deposit, withdraw, lock, unlock, bet_win, bet_loss, commission, void_refund, adjust
  amount_cents  BIGINT NOT NULL,   -- positivo entra no disponível, negativo sai
  balance_after BIGINT NOT NULL,
  locked_after  BIGINT NOT NULL,
  ref_type      TEXT,              -- offer, bet, match, deposit, withdraw
  ref_id        BIGINT,
  note          TEXT,
  created_by    BIGINT REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_user_idx ON ledger(user_id, id DESC);

CREATE TABLE IF NOT EXISTS matches (
  id          BIGSERIAL PRIMARY KEY,
  player_a    TEXT NOT NULL,
  player_b    TEXT NOT NULL,
  player_a_user BIGINT REFERENCES users(id),
  player_b_user BIGINT REFERENCES users(id),
  best_of     INT NOT NULL DEFAULT 7,
  starts_at   TIMESTAMPTZ NOT NULL,
  stream_url  TEXT,
  status      TEXT NOT NULL DEFAULT 'scheduled'
              CHECK (status IN ('scheduled','live','closed','result_posted','settled','void')),
  score_a     INT NOT NULL DEFAULT 0,
  score_b     INT NOT NULL DEFAULT 0,
  result      TEXT CHECK (result IN ('A','B')),
  result_posted_at TIMESTAMPTZ,
  dispute_until    TIMESTAMPTZ,
  settled_at  TIMESTAMPTZ,
  created_by  BIGINT REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS matches_status_idx ON matches(status, starts_at);

-- Oferta: quem cria arrisca stake_cents para ganhar win_cents.
-- Quem pega (taker) arrisca a parte proporcional de win_cents para ganhar a parte de stake_cents.
CREATE TABLE IF NOT EXISTS offers (
  id            BIGSERIAL PRIMARY KEY,
  match_id      BIGINT NOT NULL REFERENCES matches(id),
  user_id       BIGINT NOT NULL REFERENCES users(id),
  side          TEXT NOT NULL CHECK (side IN ('A','B')),
  handicap      INT NOT NULL DEFAULT 0,  -- partidas de vantagem dadas ao OUTRO lado (0 = sem vantagem)
  stake_cents   BIGINT NOT NULL CHECK (stake_cents > 0),
  win_cents     BIGINT NOT NULL CHECK (win_cents > 0),
  remaining_cents BIGINT NOT NULL CHECK (remaining_cents >= 0),  -- parte do stake ainda não casada
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','matched','cancelled')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_ip    TEXT
);
CREATE INDEX IF NOT EXISTS offers_match_idx ON offers(match_id, status);
CREATE INDEX IF NOT EXISTS offers_user_idx ON offers(user_id, id DESC);

-- Aposta casada (um pedaço de uma oferta pego por alguém).
CREATE TABLE IF NOT EXISTS bets (
  id             BIGSERIAL PRIMARY KEY,
  match_id       BIGINT NOT NULL REFERENCES matches(id),
  offer_id       BIGINT NOT NULL REFERENCES offers(id),
  maker_id       BIGINT NOT NULL REFERENCES users(id),
  taker_id       BIGINT NOT NULL REFERENCES users(id),
  maker_side     TEXT NOT NULL CHECK (maker_side IN ('A','B')),
  handicap       INT NOT NULL DEFAULT 0,
  maker_risk_cents BIGINT NOT NULL CHECK (maker_risk_cents > 0),
  taker_risk_cents BIGINT NOT NULL CHECK (taker_risk_cents > 0),
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','maker_won','taker_won','void')),
  commission_cents BIGINT NOT NULL DEFAULT 0,
  settled_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  taker_ip       TEXT
);
CREATE INDEX IF NOT EXISTS bets_match_idx ON bets(match_id, status);
CREATE INDEX IF NOT EXISTS bets_maker_idx ON bets(maker_id, id DESC);
CREATE INDEX IF NOT EXISTS bets_taker_idx ON bets(taker_id, id DESC);

CREATE TABLE IF NOT EXISTS disputes (
  id         BIGSERIAL PRIMARY KEY,
  match_id   BIGINT NOT NULL REFERENCES matches(id),
  user_id    BIGINT NOT NULL REFERENCES users(id),
  text       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','rejected')),
  admin_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

-- Pedidos de depósito/saque (v0.1: lançados pelo admin; Pix automático entra depois)
CREATE TABLE IF NOT EXISTS cash_requests (
  id          BIGSERIAL PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES users(id),
  kind        TEXT NOT NULL CHECK (kind IN ('deposit','withdraw')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  pix_key     TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','refused')),
  admin_note  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  resolved_by BIGINT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS cash_requests_status_idx ON cash_requests(status, id DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT REFERENCES users(id),
  action     TEXT NOT NULL,
  details    JSONB,
  ip         TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
