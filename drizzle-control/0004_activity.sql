-- アクティブ率と登録週ごとの継続率の集計（saas モードの管理用 D1）。
-- 利用者ごとに持つのは日本時間の最終利用日（日付のみ）1 列だけとし、
-- 日別・週別の推移は個人に結び付かない人数カウンタで保持する。

ALTER TABLE users ADD COLUMN last_active_on TEXT;
CREATE INDEX idx_users_last_active_on ON users (last_active_on);

CREATE TABLE activity_daily (
  day TEXT PRIMARY KEY,
  active INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE activity_cohort (
  cohort_week TEXT NOT NULL,
  active_week TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cohort_week, active_week)
);
