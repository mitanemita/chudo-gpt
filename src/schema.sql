CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vk_id text UNIQUE NOT NULL,
  subject_key text NOT NULL,
  name text NOT NULL DEFAULT '',
  email text,
  signup_ip_hash text,
  captcha_passed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS users_ip ON users (signup_ip_hash, created_at);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state text PRIMARY KEY,
  verifier text NOT NULL,
  terms_version text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS consents (
  id bigserial PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  subject_key text NOT NULL,
  kind text NOT NULL,
  version text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  plan text NOT NULL,
  amount_kop integer NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  kind text NOT NULL DEFAULT 'initial',
  renewal_of uuid,
  provider_id text UNIQUE,
  confirmation_url text,
  save_method boolean NOT NULL DEFAULT false,
  email text,
  request_id text,
  refunded_kop integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS payments_req ON payments (user_id, request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payments_renewal ON payments (renewal_of) WHERE renewal_of IS NOT NULL;
CREATE INDEX IF NOT EXISTS payments_pending ON payments (created_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan text NOT NULL,
  payment_id uuid UNIQUE REFERENCES payments(id),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'active',
  auto_renew boolean NOT NULL DEFAULT false,
  payment_method_id text,
  renew_amount_kop integer,
  reminded_at timestamptz
);
CREATE INDEX IF NOT EXISTS subs_user ON subscriptions (user_id, ends_at);

CREATE TABLE IF NOT EXISTS conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  scenario text NOT NULL DEFAULT 'general',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conv_user ON conversations (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id bigserial PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role text NOT NULL,
  content text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}',
  image bytea,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS msg_conv ON messages (conversation_id, id);

-- Извлечённое содержимое вложения. Исходный файл не сохраняется.
CREATE TABLE IF NOT EXISTS attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
  kind text NOT NULL,
  name text NOT NULL,
  data jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);

-- Расход лимитов. Привязан к обезличенной отметке, чтобы удаление аккаунта не обнуляло лимит.
CREATE TABLE IF NOT EXISTS usage_events (
  id bigserial PRIMARY KEY,
  subject_key text NOT NULL,
  counter text NOT NULL,
  period_key text NOT NULL,
  window_start timestamptz NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_lookup ON usage_events (subject_key, counter, period_key, created_at);

CREATE TABLE IF NOT EXISTS requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  event_ids bigint[] NOT NULL DEFAULT '{}',
  conversation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS requests_one_pending ON requests (user_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS spend (
  id bigserial PRIMARY KEY,
  plan text NOT NULL,
  kind text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  tokens_in integer NOT NULL DEFAULT 0,
  tokens_out integer NOT NULL DEFAULT 0,
  tokens_reasoning integer NOT NULL DEFAULT 0,
  cost_rub numeric(12, 5) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS spend_time ON spend (created_at);

CREATE TABLE IF NOT EXISTS notifications (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text text NOT NULL,
  read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS alerts (
  key text PRIMARY KEY,
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS demo_payments (
  id text PRIMARY KEY,
  body jsonb NOT NULL
);
