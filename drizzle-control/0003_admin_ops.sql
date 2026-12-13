-- 管理者操作の記録と、招待コードの失効管理。
ALTER TABLE invite_codes ADD COLUMN revoked_at INTEGER;

CREATE TABLE admin_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  target_id TEXT,
  detail_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_admin_audit_logs_created_at ON admin_audit_logs (created_at);
