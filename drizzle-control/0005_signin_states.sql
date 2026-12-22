-- Google サインイン時の単発 state（Turnstile 通過済みクッキーのリプレイ防止）。
-- 生の state は持たず SHA-256 だけを持ち、callback 時に原子的に消費する。
CREATE TABLE signin_states (
  state_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_signin_states_expires_at ON signin_states (expires_at);
