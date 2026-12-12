# デプロイ

## 流れ

1. PR を出すと CI（typecheck・テスト）が走る
2. `main` にマージすると、CI のあと `deploy` ジョブが
   - `wrangler d1 migrations apply DB --remote`（未適用のマイグレーションだけ）
   - `wrangler deploy`
   を実行する

シークレットが未設定なら、`deploy` ジョブは何もせずに終わる。

## 一度だけの準備

### GitHub のシークレット（Settings → Secrets and variables → Actions）

| 名前 | 中身 |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare のアカウント ID（ダッシュボードの URL に出る32桁） |
| `CLOUDFLARE_API_TOKEN` | 下の権限を持つ API トークン |

API トークンの権限:

- アカウント: Workers Scripts・D1・Workers KV Storage・Workers R2 Storage・Access: Apps and Policies（Edit）、Account Settings（Read）
- ゾーン（独自ドメインを使う場合）: Workers Routes・DNS（Edit）

### Cloudflare のリソース（作成済み、ID は `wrangler.jsonc`）

- D1 `gomameshi`
- KV `gomameshi-oauth`（OAuth のクライアント・トークン）
- R2 `gomameshi-backups`（毎日 03:00 JST に全テーブルの JSON。90日で消える）

### Cloudflare Access（同意画面の本人確認）

デプロイのたびに `scripts/ensure-access.mjs` が次を確かめ、無ければ作る。

- ログイン方法（無ければ One-time PIN）
- アカウントの Super Administrator だけを通す Access ポリシー
- `<MCP のホスト>/authorize` だけを守る Access アプリケーション

できた Access のチーム名と AUD は、`wrangler deploy --var` で Worker に渡す。Zero Trust の初期設定（チーム名の作成）だけはダッシュボードで1回必要で、それが無いあいだは同意画面が全員を拒否する（どの AI も接続できない）。

`/mcp`・`/token`・`/register`・`/.well-known/*` は Access に入れない（入れると OAuth が通らない）。

## AI からつなぐ

MCP サーバーの URL は `wrangler.jsonc` の `MCP_RESOURCE_URL`。各 AI のコネクタ設定にこの URL を入れると、同意画面（Access でサインイン）を経て接続される。

認可コードを返せるのは `REDIRECT_URI_ALLOWLIST` に載っている戻り先（Claude・ChatGPT）とループバック（ローカルの MCP クライアント）だけ。ほかの AI を使うときは、その AI のコールバック URL を足す。

## 初期データ

新しい D1 に入れる場合は、AI から `import_food_table` を1回呼ぶ（日本食品標準成分表（八訂）増補2023 の全食品、約2,500件。食品番号で冪等）。データは `server/src/foodTableData.ts` に同梱。

Muse から移行する場合は、シードせずに Muse の DB を ID ごと移す（foods の ID は食事ログ・レシピ・摂取グループから参照されている）。

## 目標値の初期設定

- 本人が普段使っている目標値があればそれを使う。
- 病名・健診や検査の結果・医師などの指導や診療の内容は聞かないし、どこにも保存しない（要配慮個人情報にあたるため）。本人が話した場合も、使うのは目標の数値だけにする。
- 無ければ「日本人の食事摂取基準（2025年版）」の推定エネルギー必要量を土台にし、PFC はエネルギー比率の目標量（たんぱく質 13–20%、脂質 20–30%、炭水化物 50–65%。たんぱく質の下限は年齢区分で変わる）の範囲で配分する。
- 組み立てた値は提案として見せ、了承を得てから `set_target` で登録する。
- 全員一律の固定値を根拠なく入れない。

## 数値の扱い

食品の栄養値は出典を保持する。根拠のない推定値で欠けた項目を埋めない（不明な項目は不明のまま）。
