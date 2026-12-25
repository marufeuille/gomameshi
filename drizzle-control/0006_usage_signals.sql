-- 利用中に困っている兆候の集計（saas モードの管理用 D1）。
-- 持つのは日別の件数カウンタのみとし、
-- アカウント ID・クライアント ID・食品名・入力内容・エラーメッセージは保持しない。

CREATE TABLE usage_signals_daily (
  day TEXT NOT NULL,
  signal TEXT NOT NULL,
  key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, signal, key)
);
CREATE INDEX idx_usage_signals_daily_day ON usage_signals_daily (day);
