# デプロイ

## 流れ

1. PR を出すと CI（typecheck・テスト・ビルド）が走る
2. `main` にマージすると、CI のあと `deploy` ジョブが
   - `wrangler d1 migrations apply DB --remote`（未適用のマイグレーションだけ）
   - `wrangler deploy`
   を実行する

シークレットが未設定、または `wrangler.jsonc` の `database_id` がプレースホルダのままなら、`deploy` ジョブは何もせずに終わる。

## 一度だけの準備

### GitHub のシークレット（Settings → Secrets and variables → Actions）

| 名前 | 中身 |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare のアカウント ID |
| `CLOUDFLARE_API_TOKEN` | 下の権限を持つ API トークン |

API トークンの権限（アカウント単位）:

- Workers Scripts: Edit
- D1: Edit
- Account Settings: Read

### Cloudflare 側

- D1 データベース `gomameshi` を作り、ID を `wrangler.jsonc` の `database_id` に入れる
- Cloudflare Access のアプリケーションを作り、チーム名と AUD を `wrangler.jsonc` の `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` に入れる

## 初期データ

新しい D1 に入れる場合は、画面の「食品」タブ、またはアクションで投入する。

- `seedFoods`: マスタが空のときだけ、主食などの基本食品を入れる
- `importFoodTable`: 日本食品標準成分表（八訂）増補2023 の全食品（約2,500件）を入れる。食品番号で冪等。データは `server/src/foodTableData.ts` に同梱（出典 URL は同ファイルの定数）

Muse から移行する場合は、シードせずに Muse の DB を ID ごと移す（foods の ID は食事ログ・レシピ・摂取グループから参照されている）。

## 目標値の初期設定

- 既存の目標（医師・トレーナーの指示、普段使っている値）があればそれを使う。
- 無ければ「日本人の食事摂取基準（2025年版）」の推定エネルギー必要量を土台にし、PFC はエネルギー比率の目標量（たんぱく質 13–20%、脂質 20–30%、炭水化物 50–65%。たんぱく質の下限は年齢区分で変わる）の範囲で配分する。
- 組み立てた値は提案として見せ、了承を得てから登録する。根拠は target_history のメモに残す。
- 全員一律の固定値を根拠なく入れない。

## 数値の扱い

食品の栄養値は出典を保持する。根拠のない推定値で欠けた項目を埋めない（不明な項目は不明のまま）。
