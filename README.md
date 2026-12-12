# ごまめし

PFC（たんぱく質・脂質・炭水化物）を軸に毎日の食事を記録する、個人用の食事ログアプリ。
Cloudflare Workers + D1 で動き、画面からの手入力に加えて、AI からリモート MCP 経由で記録できるようにしていく（MCP は次の段階で追加）。

## 名前について

「ごま」は、このアプリを最初に作った AI エージェント（Muse）の名前。
そのごまが日々付けてくれる食事の記録、という意味で「ごまめし」。

## できること

- 食事ログ：朝食・昼食・夕食・間食ごとの記録、外食フラグ、メモ
- 食品マスタ：日本食品標準成分表ベースのデータ＋市販品などを出典つきで登録
- 配合食品：食品マスタの部品から計算して登録
- レシピ：材料から栄養価を計算して登録
- 日次サマリ：カロリーと PFC をその日の目標と対照して表示（目標は履歴つきで変更可）
- 消費ペース：選んだ食品の消費量を買い出し用に集計

写真の読み取りや栄養価の調べものはアプリではやらない。各 AI（Claude・ChatGPT・Gemini）が調べて、出典つきで登録する。

## 構成

| パス | 中身 |
|---|---|
| `client/` | React の画面（Vite でビルドし、Workers の Static Assets で配信） |
| `server/src/worker.ts` | Worker の入口（Hono）。`POST /api/actions` |
| `server/src/actions.ts` | アクション定義（`{action, args}` で呼ぶ） |
| `server/src/schema.ts` | DB スキーマ（Drizzle） |
| `server/src/access.ts` | Cloudflare Access の JWT 検証 |
| `drizzle/` | D1 マイグレーション |
| `test/` | Vitest（Workers ランタイム上で D1 込みで動く） |

`/api/*` は Cloudflare Access のトークンがないと 401 を返す。`ACCESS_TEAM_DOMAIN` と `ACCESS_AUD` が空のあいだは全部拒否する。

## 開発

```sh
bun install
bun run check          # typecheck + test + build
bun run db:migrate:local
echo 'ACCESS_DEV_BYPASS=1' > .dev.vars   # ローカルだけ Access を飛ばす
bun run dev            # http://localhost:8787
```

## デプロイ

`main` に入ると GitHub Actions が D1 マイグレーションを当ててから `wrangler deploy` する。手順と必要なシークレットは [DEPLOY.md](DEPLOY.md)。

## データについて

- 個人の食事ログ・目標値などの実データは含まない（D1 にだけある）。
- 食品マスタの初期データは公的な成分表に基づく。
