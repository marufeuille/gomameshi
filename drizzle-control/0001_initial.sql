-- 管理用 D1（APP_MODE=saas のときだけ使う）。利用者の記録データは置かない
-- （記録は利用者ごとの UserDb にある）。メールアドレスも Google の sub も平文で
-- 持たない。本人の判別は HMAC-SHA256(sub, TRIAL_HASH_PEPPER) だけで行う。

CREATE TABLE users (
  -- 内部 ID（UUID）。UserDb の名前、OAuth の userId、監査ログの user_id に使う
  id TEXT PRIMARY KEY,
  -- HMAC-SHA256(Google sub, ペッパー) の hex。削除が確定したら NULL にする
  sub_hash TEXT UNIQUE,
  billing_status TEXT NOT NULL CHECK (
    billing_status IN ('trialing', 'active', 'past_due', 'canceled', 'expired', 'deleted')
  ),
  trial_starts_at INTEGER,
  trial_ends_at INTEGER,
  stripe_customer_id TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  current_period_end INTEGER,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  -- この時刻を過ぎた未契約の利用者はデータを自動削除する
  grace_ends_at INTEGER,
  data_purged_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX idx_users_purge_due ON users (billing_status, grace_ends_at);

-- 無料トライアルを使った Google アカウント。退会後も残し、再トライアルを防ぐ
CREATE TABLE trial_fingerprints (
  sub_hash TEXT PRIMARY KEY,
  first_trial_at INTEGER NOT NULL
);

-- 締め出した Google アカウント。新規登録もログインも断る
CREATE TABLE blocked_subjects (
  sub_hash TEXT PRIMARY KEY,
  blocked_at INTEGER NOT NULL
);

-- ブラウザのセッション。Cookie の生トークンは持たず、SHA-256 だけを持つ
CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user_id ON sessions (user_id);
CREATE INDEX idx_sessions_expires_at ON sessions (expires_at);
