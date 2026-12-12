-- Stripe 課金と招待による無料利用（comped）。
--
-- billing_status の CHECK に 'comped' を足すため、users を作り直す
-- （SQLite は CHECK 制約を ALTER できない）。sessions が users を参照しているので、
-- 外部キーの検査はトランザクションの終わりまで遅らせる。
PRAGMA defer_foreign_keys = true;

CREATE TABLE users_new (
  id TEXT PRIMARY KEY,
  sub_hash TEXT UNIQUE,
  billing_status TEXT NOT NULL CHECK (
    billing_status IN ('trialing', 'active', 'past_due', 'canceled', 'expired', 'comped', 'deleted')
  ),
  trial_starts_at INTEGER,
  trial_ends_at INTEGER,
  stripe_customer_id TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  -- Stripe 上のサブスクリプションの status そのもの（active / past_due / canceled など）。
  -- 解約済みのサブスクリプションへの古い通知で状態を戻さないために持つ
  stripe_subscription_status TEXT,
  current_period_end INTEGER,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  -- 招待による無料利用（comped）の期限。NULL は期限なし
  comp_until INTEGER,
  grace_ends_at INTEGER,
  data_purged_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

INSERT INTO users_new (
  id, sub_hash, billing_status, trial_starts_at, trial_ends_at, stripe_customer_id,
  stripe_subscription_id, current_period_end, cancel_at_period_end, grace_ends_at,
  data_purged_at, created_at, updated_at, deleted_at
)
SELECT
  id, sub_hash, billing_status, trial_starts_at, trial_ends_at, stripe_customer_id,
  stripe_subscription_id, current_period_end, cancel_at_period_end, grace_ends_at,
  data_purged_at, created_at, updated_at, deleted_at
FROM users;

DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
CREATE INDEX idx_users_purge_due ON users (billing_status, grace_ends_at);

-- 処理済みの Stripe Webhook イベント。同じイベントの再送を二度処理しない
CREATE TABLE stripe_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  processed_at INTEGER NOT NULL
);
