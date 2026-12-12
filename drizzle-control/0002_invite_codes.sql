-- 招待コード（1回限り）。コードそのものは持たず、SHA-256 だけを持つ。
CREATE TABLE invite_codes (
  code_hash TEXT PRIMARY KEY,
  -- 使った時点から何日間無料にするか。NULL は期限なし
  comp_days INTEGER CHECK (comp_days IS NULL OR comp_days > 0),
  created_at INTEGER NOT NULL,
  used_at INTEGER,
  -- 使ったアカウントの users.id
  used_by TEXT
);
