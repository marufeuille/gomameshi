# ごまめし 有料一般公開 概要設計（GOMA-203）

最終更新: 2026-12-12  
関連チケット: [GOMA-203](https://linear.app/marufeuille/issue/GOMA-203)  
後続チケット: `GOMA-204`（マルチテナント化）, `GOMA-205`（Google OAuth）, `GOMA-207`（Stripe 連携）, `GOMA-209`（アカウント画面）, `GOMA-206`（公開準備）, `GOMA-210`（運用・手続き）, `GOMA-208`（GitHub #19〜#22）

---

## 1. 概要と確定した前提

ごまめし（PFC・食事ログ MCP サーバー）を月額課金 SaaS として一般公開しつつ、現行のセルフホスト構成も維持するための基盤設計を確定する。

### 確定済みの前提条件

| 項目 | 決定内容 |
|---|---|
| 料金・トライアル | 月額 **290 円（税込）**、**14 日無料トライアル（カード登録なし）** |
| 認証 | SaaS: **Google OAuth（OIDC）＋ ブラウザセッション管理** / セルフホスト: **Cloudflare Access（現行維持）** |
| ユーザーデータ分離 | **ユーザー別 Durable Objects（SQLite バックエンド）**＋ 管理用 D1（SaaS 専用） |
| セルフホストのデータ保存先 | **DO SQLite（1 ユーザー固定インスタンス）に統一**（管理用 D1 は不要。Workers Free プランでも動作） |
| 食品成分表（約 2,500 件） | **共有マスタ（`FoodCatalog`）として分離保持**（改訂や別表追加に即時対応。ユーザー DO にはコピーしない） |
| データ自動削除ポリシー | トライアル未契約: 終了後 **30 日**で自動削除 / 有料解約後: 契約期間終了後 **90 日**で自動削除 |
| 削除前の事前通知 | **メール送信なし**（アカウント画面の削除予定日表示＋利用規約・同意画面での明記のみ） |
| 要配慮個人情報 | 病名・健診結果・医師指導等は取得・保存しない方針（PR #23）を全画面・規約で維持 |

---

## 2. Durable Objects (SQLite) の仕組みと全体構成

Durable Objects（以下 DO）を初めて扱う前提で、仕組み・ライフサイクル・課金・運用上の注意点を整理したうえで、ごまめしの全体アーキテクチャを定義する。

### 2.1 Durable Objects (SQLite) とは何か

通常の Cloudflare Worker はステートレスで世界中どのエッジでも実行されるが、**Durable Object は「名前（ID）ごとに世界に 1 つだけ存在する、専用の SQLite DB を内蔵した小さなサーバー（アクター）」** である。

- **1 ユーザー = 1 DO = 1 SQLite ファイル** の物理分離になる
  - `env.USER_DB.idFromName(userId)` でユーザー専用の DO スタブを取得する
  - SQL に `WHERE user_id = ?` を書き忘れて他人のデータを読み書きするバグが**構造上起きない**
- **SQLite は DO と同一マシン上の同期 I/O**
  - D1 のようなネットワーク往復が発生せず、DO 内のクエリは 1ms 未満で完了する
  - 1 回の `/mcp` リクエストをそのまま DO 内で処理すれば、ツール内で何本クエリを発行しても **DO 呼び出しは 1 リクエスト分だけ** になる
- **使われていない間は自動休止（Eviction / Hibernation）**
  - HTTP / RPC リクエストの処理が終わって待機状態になると、Compute Duration（メモリ滞在時間）の課金は止まる
  - 次にリクエストが来たときに自動起動し、コンストラクタが再実行される
- **完全削除（`deleteAll()`）がアトミック**
  - `ctx.storage.deleteAll()` 1 回で、そのユーザーの SQLite 全テーブル・内部メタデータ・アラーム（`compatibility_date >= 2026-02-24`）が丸ごと消滅し、ストレージ課金も即座に停止する
- **30 日間の自動 PITR（Point-in-Time Recovery）が無料標準装備**
  - SQLite バックエンドの DO は追加設定なしで過去 30 日以内の任意時点へ巻き戻せる（`getBookmarkForTime` → `onNextSessionRestoreBookmark` → `ctx.abort()`）
  - ユーザー単位で独立しているため、1 人を復旧しても他ユーザーに一切影響しない

### 2.2 全体アーキテクチャ

```mermaid
flowchart TB
  Client["AI クライアント<br/>(Claude / ChatGPT / ローカル MCP)"]
  Browser["ユーザーブラウザ"]
  Google["Google OAuth (OIDC)"]
  Stripe["Stripe Checkout / Portal / Webhook"]

  subgraph CF["Cloudflare Workers (gomameshi)"]
    Entry["Worker Entry (worker.ts)<br/>OAuthProvider + Hono"]
    Auth["認証層<br/>SaaS: Google OAuth + Session<br/>Selfhost: Cloudflare Access JWT"]
    Gate["/mcp 課金ゲート + RateLimit<br/>(SaaS のみ契約状態チェック)"]
    Catalog["共有食品マスタ (FoodCatalog)<br/>mext2023 + 将来の別表<br/>Worker メモリ常駐 (0ms)"]
    Cron["Cron Trigger (毎日 03:00 JST)<br/>SaaS: 期限切れパージ + 管理用 D1 バックアップ<br/>Selfhost: 単一 DO の R2 日次バックアップ"]
  end

  subgraph Storage["永続化レイヤー"]
    KV["KV: OAUTH_KV<br/>OAuth クライアント / グラント / トークン"]
    D1["管理用 D1: DB (SaaS 専用)<br/>users / trial_fingerprints / sessions / stripe_events"]
    DO["Durable Object: UserDb (SQLite)<br/>SaaS: ユーザーごとに 1 インスタンス (userId)<br/>Selfhost: 固定 1 インスタンス ('selfhost')"]
    R2["R2: BACKUPS (90日自動失効)<br/>SaaS: 管理用 D1 のみ日次 JSON<br/>Selfhost: 単一 DO の日次 JSON"]
  end

  Browser --> Entry
  Client --> Entry
  Entry --> Auth
  Auth <--> Google
  Entry <--> Stripe
  Entry --> KV
  Auth --> D1
  Gate --> D1
  Gate --> DO
  Entry --> DO
  DO --- Catalog
  Cron --> D1
  Cron --> DO
  Cron --> R2
```

### 2.3 リソースの役割分担

| リソース | バインディング名 | SaaS モード | セルフホストモード |
|---|---|---|---|
| Durable Object (SQLite) | `USER_DB` (`UserDb`) | ユーザー別（`idFromName(user.id)`）の全個人データ | 固定 1 個（`idFromName("selfhost")`）の全個人データ |
| D1 | `DB` | 管理用テーブル群のみ（認証・契約・Webhook・削除予定） | **未使用**（作成・マイグレーション不要） |
| KV | `OAUTH_KV` | `workers-oauth-provider`（クライアント・トークン・グラント） | 同左 |
| R2 | `BACKUPS` | 管理用 D1 の日次 JSON バックアップ（90 日自動失効） | 単一 DO の日次 JSON バックアップ（90 日自動失効） |
| Rate Limiter | `MCP_LIMITER` / `MCP_WRITE_LIMITER` | `userId:clientId` ごとのレート制限 | 同左 |

### 2.4 DO SQLite のコスト・制限・運用上の落とし穴

#### コスト試算（Workers Paid $5/月 基準）

| メーター | Workers Paid 無料枠 | 超過単価 | ごまめしでの見込み |
|---|---|---|---|
| DO Requests | 100 万 req/月 | $0.15 / 100 万 req | 1 日 20 回 MCP 呼び出し × 1,000 人 ≒ 60 万 req/月（無料枠内） |
| DO Duration | 40 万 GB-s/月 | $12.50 / 100 万 GB-s | 1 req あたり 20ms × 60 万 req × 0.125GB ≒ 1,500 GB-s（無料枠の 0.4%） |
| SQLite Rows Read | 250 億行/月 | $0.001 / 100 万行 | 共有マスタがメモリ常駐のため DO 読み込みは極小（無料枠内） |
| SQLite Rows Written | 5,000 万行/月 | $1.00 / 100 万行 | 食事記録・監査ログのみ（無料枠内） |
| SQLite Stored Data | 5 GB-month | $0.20 / GB-month | 1 人あたり約 50〜300 KB。10,000 人でも 1〜3 GB（無料枠内） |

> セルフホスト向け補足: SQLite バックエンドの DO は **Workers Free プラン**（10 万 req/日, 13,000 GB-s/日, 500 万 rows read/日, 10 万 rows written/日, 5 GB ストレージ）でも動作する。セルフホスト利用者は有料プラン契約も D1 作成も不要。

#### DO 運用上の重要ルール（落とし穴の事前回避）

1. **`new_sqlite_classes` は初回デプロイから必ず指定する**
   - `wrangler.jsonc` の `migrations` で `"new_sqlite_classes": ["UserDb"]` を宣言する。後から KV バックエンドから SQLite バックエンドへ変更することはできない。
2. **`wrangler d1 migrations apply` は DO には使えない**
   - DO はユーザー数だけ SQLite DB が存在するため、デプロイ時に一括マイグレーションするのではなく、**SQL マイグレーションを Worker にバンドルし、DO の `constructor` 内の `ctx.blockConcurrencyWhile()` で未適用分だけ自動実行する**（遅延・自動マイグレーション）。
3. **カーソルは `await` をまたがない**
   - `ctx.storage.sql.exec()` のカーソルは `await` をまたぐとスナップショット分離を失う。`drizzle-orm/durable-sqlite` 経由で同期的に消費（`.all()` / `.get()` 等）する。
4. **`deleteAll()` 後の再起動と課金停止**
   - `compatibility_date` が `2026-12-12`（`>= 2026-02-24`）のため、`ctx.storage.deleteAll()` は SQLite・KV・アラームをアトミックに全削除する。ただし削除後に同じ DO へアクセスするとコンストラクタが再実行されて空テーブルが作られてしまうため、**削除後は管理用 D1 の `billing_status = 'deleted'` で入口を必ず遮断し、削除済みユーザーの DO を二度と叩かない**。
5. **コード更新時の挙動**
   - Worker デプロイ時、DO は既定の deferred update（最大 5 分）または休止解除時に新コードの新しい isolate で再起動する。メモリ上の状態は消える前提で、永続状態は必ず SQLite に書く。
6. **ローカル開発と自動テスト**
   - `wrangler dev` および `@cloudflare/vitest-plugin`（Miniflare）が DO SQLite をネイティブにエミュレートする。テストケースごとにストレージが分離されるため、`userA` と `userB` の DO を同時に叩く分離テストをローカルで高速に実行できる。

### 2.5 `wrangler.jsonc` 構成方針

```jsonc
{
  "name": "gomameshi",
  "main": "server/src/worker.ts",
  "compatibility_date": "2026-12-12",
  "compatibility_flags": ["global_fetch_strictly_public"],
  "durable_objects": {
    "bindings": [
      { "name": "USER_DB", "class_name": "UserDb" }
    ]
  },
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["UserDb"] }
  ],
  "rules": [
    { "type": "Text", "globs": ["**/*.sql"], "fallthrough": true }
  ],
  // SaaS モードのみ使用（セルフホスト用 wrangler.selfhost.jsonc 等では省略可）
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "gomameshi-control",
      "database_id": "<SaaS 管理用 D1 ID>",
      "migrations_dir": "drizzle-control"
    }
  ]
}
```

> `server/src/worker.ts` から `export { UserDb } from "./userDb";` のように DO クラスを名前付きエクスポートする。マイグレーション用 SQL をバンドルするため `rules`（または生成済み `.ts` マニフェスト）を使う。

---

## 3. データ分離・スキーマ・共有食品マスタ設計

### 3.1 管理用 D1 スキーマ（SaaS 専用・`drizzle-control/`）

ユーザー横断で検索・集計・課金同期・Cron パージを行うための最小限のテーブルだけを置く。食事ログ・食品・メモなどの個人記録データは一切置かない。

#### `users`

| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `id` | `TEXT` | PK | 内部ユーザー ID（`crypto.randomUUID()`、コロン `:` を含めない ※`workers-oauth-provider` 制約）。DO 名（`idFromName(id)`）と OAuth `userId` に統一使用 |
| `google_sub` | `TEXT` | UNIQUE, NULL 可 | Google OIDC の不変識別子 `sub`。メールアドレス変更に耐える。退会・削除完了時に `NULL` 化 |
| `email` | `TEXT` | NULL 可 | 表示用メールアドレス（ログイン時に最新へ更新）。退会・削除完了時に `NULL` 化 |
| `billing_status` | `TEXT` | NOT NULL | `'trialing' \| 'active' \| 'past_due' \| 'canceled' \| 'expired' \| 'deleted'` |
| `trial_starts_at` | `INTEGER` | NULL 可 | トライアル開始時刻（ms）。再登録でトライアル対象外のときは `NULL` |
| `trial_ends_at` | `INTEGER` | NULL 可 | トライアル終了時刻（ms、開始 + 14 日） |
| `stripe_customer_id` | `TEXT` | UNIQUE, NULL 可 | Stripe Customer ID（`cus_...`）。初回課金申込時に作成 |
| `stripe_subscription_id` | `TEXT` | UNIQUE, NULL 可 | 現在の Stripe Subscription ID（`sub_...`） |
| `current_period_end` | `INTEGER` | NULL 可 | 有料契約の現請求期間終了時刻（ms） |
| `cancel_at_period_end` | `INTEGER` | NOT NULL DEFAULT 0 | 期末解約予約フラグ（`0` / `1`） |
| `grace_ends_at` | `INTEGER` | NULL 可 | 自動データ削除の猶予期限（ms）。この時刻を過ぎた未契約ユーザーを Cron でパージ |
| `data_purged_at` | `INTEGER` | NULL 可 | DO の `deleteAll()` 完了時刻（ms） |
| `created_at` | `INTEGER` | NOT NULL | 作成時刻（ms） |
| `updated_at` | `INTEGER` | NOT NULL | 更新時刻（ms） |
| `deleted_at` | `INTEGER` | NULL 可 | 退会・削除確定時刻（ms） |

インデックス:
- `idx_users_purge_due (billing_status, grace_ends_at)` — 自動削除 Cron でパージ対象を高速抽出するため

#### `trial_fingerprints`（再トライアル悪用防止・最小保持）

| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `sub_hash` | `TEXT` | PK | `HMAC-SHA256(google_sub, TRIAL_HASH_PEPPER)` の hex 文字列 |
| `first_trial_at` | `INTEGER` | NOT NULL | 初回トライアル開始時刻（ms） |

- 氏名・メール・生 `google_sub` などの個人情報は一切持たない。
- 退会してもこの 1 行だけは残し、同一 Google アカウントでの 14 日無料トライアル再取得を防ぐ。

#### `sessions`（ブラウザセッション）

| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `id_hash` | `TEXT` | PK | Cookie のランダムトークン（32 バイト）の `SHA-256` hex。DB 漏洩時も生トークン非露出 |
| `user_id` | `TEXT` | NOT NULL | `users.id` を参照 |
| `expires_at` | `INTEGER` | NOT NULL | 有効期限（発行・ローテーションから 30 日） |
| `created_at` | `INTEGER` | NOT NULL | 作成時刻（ms） |
| `last_seen_at` | `INTEGER` | NOT NULL | 最終アクセス時刻（ms） |

インデックス:
- `idx_sessions_user_id (user_id)` — 退会・全ログアウト時の即時削除用
- `idx_sessions_expires_at (expires_at)` — Cron での期限切れ掃除用

> KV ではなく管理用 D1 に置く理由: 退会時の「全セッション即時無効化」に KV の最終整合性（最大 60 秒キャッシュ）の穴を作らないため。

#### `stripe_events`（Webhook 冪等性管理）

| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `event_id` | `TEXT` | PK | Stripe Event ID（`evt_...`） |
| `type` | `TEXT` | NOT NULL | イベント種別 |
| `processed_at` | `INTEGER` | NOT NULL | 処理完了時刻（ms） |

### 3.2 ユーザー別 DO SQLite スキーマ（SaaS・セルフホスト共通・`drizzle-user/`）

#### `UserDb` クラスの設計

```ts
export class UserDb extends DurableObject<Env> {
  private readonly db: DrizzleSqliteDODatabase<typeof userSchema>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { schema: userSchema });
    ctx.blockConcurrencyWhile(async () => {
      migrate(this.db, userMigrations);
    });
  }

  // Worker から RPC で呼ぶ公開メソッド
  async handleMcp(request: Request, grant: Grant): Promise<Response> { ... }
  async exportAll(): Promise<UserExportPayload> { ... }
  async purgeAll(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
  async importOwnerSnapshot(snapshot: OwnerMigrationPayload): Promise<ImportSummary> { ... }
}
```

- **なぜ `handleMcp` を DO 内で実行するか**:
  - 1 回の MCP ツール呼び出しは内部で複数の SQL クエリ（例: `get_daily_summaries` は集計＋目標履歴＋設定の 3 クエリ、書き込み系は検証＋書き込み＋`audit_logs`）を発行する。
  - `handleMcp` を DO 内で動かすことで、Worker からは 1 回の RPC/fetch で完結し、DO 課金・レイテンシともに最小になる。
  - `MCP_WRITE_LIMITER` は `this.env.MCP_WRITE_LIMITER` 経由で DO 内からそのまま呼べる。
- **Drizzle ドライバ統一のメリット**:
  - セルフホストも DO SQLite を使うため、ユーザーデータの DB ドライバは `drizzle-orm/durable-sqlite` 1 本に統一される。
  - 既存 `server/src/actions.ts` で D1 固有 API（`db.batch()`）を使っていたのは `importFoodTable` の 1 箇所のみ。共有マスタ化で `importFoodTable` を廃止するため、残りの全アクションは `drizzle-orm/durable-sqlite` で統一実装できる。複数テーブルの原子更新には `ctx.storage.transactionSync()` を使う。

#### DO 内のテーブル一覧

| テーブル | 状態 | 用途 |
|---|---|---|
| `foods` | 既存（スコープ整理） | **ユーザー独自登録品のみ**（`source: 'label' \| 'ai' \| 'manual' \| 'blend'`）。ID は `1`〜`999_999` |
| `catalog_food_usage` | **新規** | 共有マスタ食品ごとのユーザー固有統計（`food_id` PK, `use_count`, `last_used_at`） |
| `meal_logs` | 既存 | 食事記録イベント（記録時点の栄養素スナップショット保持、論理削除） |
| `settings` | 既存 | キーバリュー設定（現在の目標キャッシュ等） |
| `target_history` | 既存 | 日付ごとの目標 PFC 履歴 |
| `recipes` | 既存 | 保存レシピ（論理削除） |
| `consumption_groups` | 既存 | 消費ペース用食品グループ（論理削除） |
| `user_notes` | **新規（GitHub #18）** | 利用者ごとのメモ（常用品・ポーション既定・記録の癖、論理削除） |
| `audit_logs` | 既存 | MCP 書き込みの監査ログ |

> 旧 Web UI 遺物テーブル（`recipe_imports`, `food_research_jobs`, `assist_proposals`, `food_research`, `ai_metrics`）は現行 MCP サーバーでは未使用のため、`GOMA-204` で DO スキーマを作成する際に不要アクションと併せて棚卸し・削減する（新規 DO に死んだテーブルを作らない）。

#### `catalog_food_usage` テーブル定義

| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `food_id` | `INTEGER` | PK | 共有マスタの決定論的 ID（`>= 1_000_000`） |
| `use_count` | `INTEGER` | NOT NULL DEFAULT 0 | このユーザーによる記録回数 |
| `last_used_at` | `INTEGER` | NULL 可 | 最終記録時刻（ms） |

#### `user_notes` テーブル定義（GitHub #18）

| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `id` | `INTEGER` | PK AUTOINCREMENT | メモ ID |
| `key` | `TEXT` | NOT NULL | 識別キー（例: `"portion.rice"`, `"staple.protein"`。論理削除されていない行で一意） |
| `category` | `TEXT` | NOT NULL | `'staple' \| 'portion' \| 'habit' \| 'other'` |
| `content` | `TEXT` | NOT NULL | メモ本文（例: `"ご飯はいつも茶碗1杯 150g"`）。要配慮個人情報は記録しないルールをツール説明と instructions に明記 |
| `created_at` | `INTEGER` | NOT NULL | 作成時刻（ms） |
| `updated_at` | `INTEGER` | NOT NULL | 更新時刻（ms） |
| `deleted_at` | `INTEGER` | NULL 可 | 論理削除時刻（ms） |

### 3.3 共有食品マスタ（`FoodCatalog`）の設計

「日本食品標準成分表は更新があり得るためマスタとして持ち、将来別の表が手に入ったときも追加できるようにする」という要件を満たす設計。

#### 1. 決定論的 ID 予約レンジ

既存 MCP ツール・Zod スキーマはすべて `foodId: z.number().int().positive()` を前提としている。この互換性を保ったまま共有マスタとユーザー独自食品を 1 本の ID 空間で扱うため、以下の予約レンジを定める。

| ID レンジ | ソース | 採番ルール |
|---|---|---|
| `1` 〜 `999_999` | ユーザー DO `foods`（市販品・AI 調査・手入力・配合） | SQLite `AUTOINCREMENT`（上限 999,999 をガード） |
| `1_000_000` 〜 `1_999_999` | 日本食品標準成分表（八訂）増補 2023 (`mext2023`) | `1_000_000 + parseInt(tableNo, 10)`（例: `06153` → `1006153`） |
| `2_000_000` 〜 `2_999_999` | 将来追加する別表データセット #1 | `2_000_000 + <dataset 内固定番号>` |
| `3_000_000` 〜 `3_999_999` | 将来追加する別表データセット #2 ... | 以降 100 万単位でデータセットごとに予約 |

**この方式の利点**:
- 成分表に新食品が追加されたり並び順が変わったりしても、既存食品の ID が**絶対にズレない**。
- 栄養価の誤植修正や改訂を反映してデプロイするだけで、**ユーザー DO に 1 行も書き込まず全ユーザー（SaaS・セルフホスト両方）へ即座に最新値が反映**される（過去ログは `meal_logs` にスナップショット済みなので影響なし）。
- 別表を追加しても、レジストリに 1 データセット登録するだけで全ユーザーの検索・`resolve_foods`・記録・レシピで即利用可能。
- `import_food_table` MCP ツールは**完全廃止**でき、`GOMA-210` の管理者ツール整理とセルフホスト初期セットアップの簡素化を同時に達成できる。

#### 2. `FoodCatalog` 抽象と格納場所

```ts
export interface CatalogFood extends FoodRow {
  catalogKey: string;   // 例: "mext2023:06153"
  dataset: string;      // 例: "mext2023"
  readonly: true;
}

export interface FoodCatalog {
  list(): readonly CatalogFood[];
  getById(id: number): CatalogFood | undefined;
  getByKey(key: string): CatalogFood | undefined;
  /** 検索・#19 resolve_foods 用の事前計算済みインデックス */
  getSearchIndex(): readonly IndexedCatalogFood[];
}
```

- **初期実装（フェーズ 1）**: `server/src/catalog/` にデータセットごとのモジュール（`mext2023.ts`、`registry.ts`）を同梱し、Worker 起動時にメモリ上で 1 回だけ `CatalogFood[]` と正規化インデックスを生成してキャッシュする。
  - レイテンシ 0ms・DB 読み取り課金 0 円・ホットスポットなし・セルフホストでも D1 不要・Git + CI で出典と数値の差分レビューが可能。
- **将来の拡張（フェーズ 2）**: 別表が増え Worker バンドルサイズ（Paid 10MB 圧縮後）に近づいた場合は、`FoodCatalog` の裏側実装だけを R2 静的 JSON（Cache API 経由）または管理用 D1 へ差し替えられる。呼び出し元（`actions.ts` / `mcp.ts`）の変更は不要。

#### 3. 合成ルールと書き込み制御

- **読み取り（`search_foods`, `get_foods`, `list_frequent_foods`, `suggest_related_foods`, `#19 resolve_foods`）**:
  - 共通ヘルパー `FoodStore`（`UserDb` 内）が「共有マスタ（＋DO 内 `catalog_food_usage` の `useCount`/`lastUsedAt` マージ）＋ DO 内 `foods`」を合成して扱う。
  - `log_meal` 実行時: `foodId >= 1_000_000` なら `catalog_food_usage` を UPSERT でインクリメント、`< 1_000_000` なら従来どおり `foods.use_count` を更新する。
- **書き込み（`update_food`, `delete_food`）**:
  - `id >= 1_000_000` が指定された場合は書き込み不可エラーを返す（「公式マスタの食品は直接編集・削除できません。独自の値を使いたい場合は新規食品として登録してください」）。

### 3.4 既存本番 D1（オーナーデータ）の移行方針（GOMA-204）

現在の単一ユーザー本番 D1（`gomameshi`）には、`foods` テーブルに `source='table'`（`tableNo` あり）とユーザー登録品が混在し、旧 ID（`1..2600`）が `meal_logs`・`recipes`・`foods.blend_json`・`consumption_groups` から参照されている。

移行スクリプト（`scripts/migrate-d1-to-do.ts`、ドライラン対応・冪等）の手順:
1. 現行本番 D1 の全テーブルを JSON ダンプ（既存 `backup.ts` 相当）で取得・退避する。
2. 旧 `foods` を走査して ID 変換マップ `idMap: Map<oldId, newId>` を構築する:
   - `source === 'table' && tableNo != null` かつ共有マスタに存在する行 → `newId = 1_000_000 + parseInt(tableNo, 10)` にマップ。`use_count > 0` なら `catalog_food_usage` 投入対象にする（DO `foods` には入れない）。
   - それ以外（市販品・AI 調査・手入力・配合、および `tableNo == null` のカスタム行）→ 旧 `id` のまま DO `foods` に投入対象とする。
3. 参照 ID を `idMap` で張り替える:
   - `meal_logs.food_id`
   - `recipes.ingredients_json` 内の `matchedFoodId`
   - `foods.blend_json` 内の `parts[].foodId`
   - `consumption_groups.food_ids`（JSON 配列）
4. オーナーのアカウントを管理用 D1 に作成し、オーナーの `UserDb` DO の `importOwnerSnapshot()`（管理者専用の一時/CLI エンドポイント経由、またはオフライン SQLite 検証後に投入）で全テーブル＋`sqlite_sequence` を無欠損投入する。
5. 検証: レコード件数・日次合計 PFC（過去全期間）・レシピ数・摂取グループ・よく使う食品トップ 20 が移行前後で完全一致することを確認する。

### 3.5 GitHub #18・#19 への影響整理

- **GitHub #18（利用者ごとのメモ）**:
  - `UserDb` DO 内に `user_notes` テーブルを配置。`get_profile`（目標＋メモ一覧を返す読み取りツール）と `set_note`（メモの追加・更新・論理削除を行う `write` スコープ＋監査ログ対象ツール）を `GOMA-204` で実装する。
  - JSON エクスポートおよび退会/自動削除時の `deleteAll()` に自動で含まれる。
- **GitHub #19（`resolve_foods`）**:
  - 共有マスタ側（約 2,500 件＋将来の別表）の `coreMatchKey`・`foldKana`・bigram を `FoodCatalog.getSearchIndex()` で Worker 起動時に 1 回だけ事前計算しメモリ保持する。
  - 呼び出し時は DO 内のユーザー登録品（数十〜数百件）だけ正規化して共有インデックスと突合するため、1 回の呼び出しで最大 30 品目を高速・低 CPU で解決できる。

---

## 4. データ削除ポリシー・バックアップ・再トライアル防止

「他人の食事記録を無限に預かり続けない」原則に基づき、保持期間・削除処理・バックアップ残存期間を明確化する。

### 4.1 保持期間と自動削除の条件

| ケース | `/mcp` 利用 | `/account`・JSON エクスポート・再契約 | 自動データ削除タイミング |
|---|---|---|---|
| 無料トライアル中（14 日間） | 可 | 可 | なし |
| トライアル終了（未契約・`expired`） | **停止** | 可（猶予期間内） | トライアル終了から **30 日後** |
| 有料契約中（`active` / 解約予約中含む） | 可 | 可 | なし |
| 決済失敗（`past_due`） | 可（Stripe 再試行中のみ） | 可 | Stripe 側でサブスク終了（`customer.subscription.deleted`）後、有料解約と同様に **90 日後** |
| 有料解約後（契約期間終了・`canceled`） | **停止** | 可（猶予期間内） | 契約期間終了から **90 日後** |
| ユーザーが「退会」ボタン押下 | **即時停止** | **即時不可** | **即時削除** |

- **事前通知方針**: メール送信は行わない。代わりに、アカウント画面（`/account`）に「トライアル終了日」「次回更新日 / 契約終了日」「データ自動削除予定日」を常時表示し、利用規約および初回同意画面に削除ルールを明記する。

### 4.2 即時退会および自動削除 Cron の実行手順（冪等・順序保証）

退会ボタン押下（`POST /account/delete`）および日次 Cron（毎日 03:00 JST、対象: `billing_status IN ('expired', 'canceled') AND grace_ends_at <= now AND data_purged_at IS NULL`）は、共通の **`purgeUser(userId, reason)`** パイプラインを実行する。途中失敗しても再実行（冪等）で完了できる順序に固定する。

1. **Stripe サブスクリプション即時解約**（`reason === 'user_requested'` かつ `stripe_subscription_id` がアクティブな場合のみ）
   - Stripe API で `DELETE /v1/subscriptions/{id}` を実行（既に `canceled` なら無視して継続）。
   - Webhook による再書き込みを防ぐため、後続で `billing_status = 'deleted'` へ遷移したレコードは Webhook 側で無視する（`deleted` は終端状態）。
2. **OAuth 全グラント・トークンの即時失効**
   - `workers-oauth-provider` の `oauth.listUserGrants(userId)` で全グラントを取得し、`oauth.revokeGrant(grant.id, userId)` で全件失効する。
3. **ブラウザセッション全削除**
   - 管理用 D1 `DELETE FROM sessions WHERE user_id = ?`。
4. **ユーザー DO の全データ完全削除**
   - `await env.USER_DB.get(env.USER_DB.idFromName(userId)).purgeAll()` → 内部で `await this.ctx.storage.deleteAll()` を実行。
   - SQLite 全テーブル（食事ログ・食品・レシピ・目標・摂取グループ・メモ・監査ログ）とメタデータ・アラームがアトミックに消滅する。
5. **管理用 D1 `users` の個人情報消去・状態確定**
   - `UPDATE users SET google_sub = NULL, email = NULL, billing_status = 'deleted', stripe_subscription_id = NULL, grace_ends_at = NULL, data_purged_at = ?, deleted_at = COALESCE(deleted_at, ?), updated_at = ? WHERE id = ?`
   - `trial_fingerprints` のハッシュ行のみ保持（再トライアル防止）。

> 注意: 自動削除 Cron は 1 回の実行で大量件数に当たってもタイムアウトしないよう、バッチ上限（例: 1 実行あたり最大 50 ユーザー）＋処理結果の構造化ログ（個人メール等は出さず件数と匿名 ID のみ）＋ドライラン検証モード（`GOMA-210`）を備える。

### 4.3 バックアップと残存期間の扱い（プライバシーポリシー整合）

DO 採用により、バックアップ責務をクリーンに分離できる。

| 対象 | SaaS モード | セルフホストモード |
|---|---|---|
| ユーザー個人データ（`UserDb` DO） | **DO 標準の 30 日 PITR**（ユーザー単位復旧）＋ **ユーザー自身による JSON エクスポート**。他人の食事ログを R2 へ日次ダンプしない | 毎日 03:00 JST の Cron で `"selfhost"` DO の全テーブル JSON を **R2 (`BACKUPS`) へ保存（90 日自動失効）** ＋ DO 30 日 PITR |
| 管理用 D1（`DB`） | 毎日 03:00 JST の Cron で **R2 (`BACKUPS`) へ保存（90 日自動失効）** ＋ D1 Time Travel | D1 未使用 |

**プライバシーポリシー・利用規約への明記ポイント（`GOMA-206` 連携）**:
- 退会または猶予期間満了時に、食事記録・食品・レシピ・メモ等の個人データはサーバーから即時削除される。
- ただし、インフラ（Cloudflare）の障害復旧用ポイントインタイムリカバリ（PITR）ログに最大 30 日間、また管理用データベース（契約状態・アカウント管理情報）の暗号化バックアップ（R2）に最大 90 日間残存した後、自動的に完全消去される。
- 決済・請求履歴は Stripe 社の規約・法定保存期間に従い Stripe 側に保持される。

### 4.4 同一 Google アカウントでの再トライアル悪用防止

- 初回サインアップ時:
  1. `subHash = hmacSha256(googleSub, env.TRIAL_HASH_PEPPER)` を計算。
  2. `trial_fingerprints` に `subHash` が **存在しない** → 新規 `users`（`billing_status = 'trialing'`, `trial_ends_at = now + 14d`, `grace_ends_at = trial_ends_at + 30d`）と `trial_fingerprints` を作成。
  3. `trial_fingerprints` に `subHash` が **既に存在する**（過去に退会・削除済みの Google アカウント）→ 新規 `users`（新しい `userId`・空の新 DO）を作成する。ただし無料トライアルは付与せず **`billing_status = 'expired'`, `grace_ends_at = now + 30d`** で作成し、アカウント画面で「無料トライアルは既にご利用済みです。月額 290 円で契約するとすぐにご利用いただけます」と案内する。
- これにより、正当な再契約ユーザーを締め出さず、かつ無料トライアルの無限ループだけを最小データ（ハッシュのみ）で防げる。

---

## 5. 認証・セッション管理・セルフホスト切替・ルーティング設計

### 5.1 切替設定と Fail-Closed 原則

モード切替は環境変数 **`APP_MODE`** 1 本を主軸とする。

| `APP_MODE` の値 | 動作モード | 認証方式 | 課金ゲート | ユーザー DO キー | 管理用 D1 |
|---|---|---|---|---|---|
| `"selfhost"`（デフォルト） | セルフホストモード | Cloudflare Access JWT（＋開発時 `ACCESS_DEV_BYPASS=1`） | バイパス | `"selfhost"` 固定 | 不要 |
| `"saas"` | 有料公開 SaaS モード | Google OAuth (OIDC) ＋ ブラウザセッション Cookie | 有効 | `users.id`（UUID） | 必須 |

- **Fail-Closed 原則**:
  - `APP_MODE` 未設定時は `"selfhost"` として扱い、現行の `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` 未設定時は全員拒否する安全挙動を維持する。
  - `APP_MODE="saas"` で必須シークレット（`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET`, `TRIAL_HASH_PEPPER`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID`）や `DB` バインディングが欠けている場合、該当エンドポイントは 500/503 で安全側に閉じる（`ACCESS_DEV_BYPASS` は `APP_MODE="saas"` では完全に無視する）。

### 5.2 環境変数・Secrets 一覧

| 変数名 | 種別 | 対象モード | 用途 |
|---|---|---|---|
| `APP_MODE` | Var | 共通 | `"selfhost"`（既定）または `"saas"` |
| `MCP_RESOURCE_URL` | Var | 共通 | 正規 MCP URL（例: `https://gomameshi.marufeuille.dev/mcp`）。トークン audience になる |
| `REDIRECT_URI_ALLOWLIST` | Var | 共通 | 認可コード返却許可リダイレクト URI 一覧（既存維持） |
| `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` | Var | selfhost | Cloudflare Access 検証用（`scripts/ensure-access.mjs` で注入） |
| `ACCESS_DEV_BYPASS` | `.dev.vars` のみ | selfhost 開発 | ローカル開発・テスト専用バイパス（`saas` モードでは無効） |
| `GOOGLE_CLIENT_ID` | Var / Secret | saas | Google OAuth クライアント ID |
| `GOOGLE_CLIENT_SECRET` | Secret | saas | Google OAuth クライアントシークレット |
| `SESSION_SECRET` | Secret | saas | OAuth 状態 Cookie（`state`/`nonce`/PKCE/`return_to`）の署名・暗号化鍵（32 バイト以上ランダム） |
| `TRIAL_HASH_PEPPER` | Secret | saas | `trial_fingerprints.sub_hash` 用 HMAC ペッパー（32 バイト以上ランダム） |
| `STRIPE_SECRET_KEY` | Secret | saas | Stripe API シークレットキー（`sk_test_...` / `sk_live_...`） |
| `STRIPE_WEBHOOK_SECRET` | Secret | saas | Stripe Webhook 署名検証用（`whsec_...`） |
| `STRIPE_PRICE_ID` | Var | saas | 月額 290 円（JPY 税込）サブスクリプションの Price ID（`price_...`） |
| `ADMIN_MIGRATION_TOKEN` | Secret（一時） | saas 移行時のみ | 既存本番 D1 → オーナー DO 移行用の一時トークン（移行完了後に削除） |

> 備考: ブラウザセッション Cookie は管理用 D1 `sessions` テーブル照合＋`__Host-session`（`HttpOnly; Secure; SameSite=Lax; Path=/`）を使うため、Cookie 自体にはランダム 256-bit トークンを入れる。OAuth 状態 Cookie（Google ログイン時の `state` / `nonce` / PKCE `code_verifier` / `return_to`）の改ざん防止・暗号化には `SESSION_SECRET`（Secret）を用いる。

### 5.3 ルーティング構成

| パス | メソッド | SaaS モード | セルフホストモード | 認証要件 |
|---|---|---|---|---|
| `/` | GET | LP（概要・料金・Google で始める・セルフホスト案内・法務リンク） | 現行のプレーン案内テキスト | 不要 |
| `/terms`, `/privacy`, `/tokushoho` | GET | 利用規約・プライバシーポリシー・特商法表記 | 404 | 不要 |
| `/auth/google` | GET | Google OAuth 開始（PKCE + `state` + `nonce`、Cookie にバインド） | 404 | 不要 |
| `/auth/google/callback` | GET | Google OAuth コールバック → ユーザー登録/更新 → セッション発行 → `return_to`（`/account` または `/authorize?...`）へリダイレクト | 404 | OAuth state 検証 |
| `/auth/logout` | POST | D1 `sessions` 削除 ＋ Cookie 破棄 → `/` へ | 404 | CSRF 保護 |
| `/authorize` | GET / POST | 未ログインなら `/auth/google?return_to=/authorize?...` へ誘導。ログイン済みなら現行 `workers-oauth-provider` 同意画面（`beginConsent` / `approveConsent` / `denyConsent`）を表示・処理 | 現行どおり Cloudflare Access JWT 検証 → 同意画面 | SaaS: Session / Selfhost: Access |
| `/token`, `/register`, `/.well-known/*` | * | `workers-oauth-provider` 処理 | 同左 | OAuth 仕様準拠 |
| `/mcp` | POST / GET / DELETE | OAuth Bearer 検証 → RateLimit → **課金ゲート** → `UserDb` DO (`userId`) | OAuth Bearer 検証 → RateLimit → `UserDb` DO (`"selfhost"`) | OAuth Bearer Token |
| `/account` | GET | アカウント画面（契約状態・削除予定日・課金導線・MCP 接続案内・接続済みクライアント一覧・エクスポート・退会） | 404 | Session |
| `/account/grants/:id/revoke` | POST | OAuth グラント失効（`oauth.revokeGrant`） | 404 | Session + CSRF |
| `/account/export` | GET | 自身の DO 全データ JSON ダウンロード（猶予期間中も許可） | 404 | Session |
| `/account/delete` | POST | 確認チェック後 `purgeUser(userId, 'user_requested')` 実行 → 完了画面 | 404 | Session + CSRF |
| `/billing/checkout` | POST | 特商法最終確認同意チェック → Stripe Customer 作成（初回のみ）→ Stripe Checkout Session 作成・リダイレクト | 404 | Session + CSRF |
| `/billing/portal` | POST | Stripe Customer Portal セッション作成・リダイレクト | 404 | Session + CSRF |
| `/webhooks/stripe` | POST | Web Crypto（`SubtleCrypto`）による Stripe 署名検証 → 冪等性チェック → 契約状態同期 | 404 | Stripe 署名検証 |

> セキュリティ共通事項:
> - 全 HTML ページに `Content-Security-Policy`（最小権限）・`X-Frame-Options: DENY`・`X-Content-Type-Options: nosniff`・`Referrer-Policy: strict-origin-when-cross-origin` を付与する。
> - すべての状態変更 POST（`/account/*`, `/billing/*`, `/auth/logout`）は `Origin` / `Sec-Fetch-Site` 検証＋ダブルサブミットまたはフォーム CSRF トークンで保護する。
> - `return_to` パラメータは同一オリジンの相対パス（例: `/account`, `/authorize?...`）のみ許可し、オープンリダイレクトを防止する。

### 5.4 Google OAuth ＋ `/authorize` 認証フロー（SaaS モード）

```mermaid
sequenceDiagram
  participant AI as AI クライアント
  participant B as ブラウザ
  participant W as gomameshi Worker
  participant D1 as 管理用 D1
  participant G as Google OAuth

  AI->>B: /authorize?client_id=...&redirect_uri=...&code_challenge=...
  B->>W: GET /authorize
  W->>W: parseAuthRequest + REDIRECT_URI_ALLOWLIST 検証
  alt 未ログイン（有効なセッション Cookie なし）
    W-->>B: 302 /auth/google?return_to=/authorize?...
    B->>W: GET /auth/google
    W-->>B: 302 Google 認可画面 (PKCE + state + nonce + __Host-oauth_state Cookie)
    B->>G: Google ログイン・同意
    G-->>B: 302 /auth/google/callback?code=...&state=...
    B->>W: GET /auth/google/callback
    W->>G: code 交換 → ID トークン検証 (iss, aud, exp, nonce, sub)
    W->>D1: google_sub でユーザー検索（なければ新規作成 + trial_fingerprints 確認）
    W->>D1: sessions 作成
    W-->>B: 302 /authorize?... (Set-Cookie: __Host-session)
  end
  B->>W: GET /authorize (セッションあり)
  W-->>B: MCP アクセス許可同意画面（契約状態・利用規約リンク併記）
  B->>W: POST /authorize (decision=approve)
  W->>W: completeAuthorization(userId = users.id, props = { userId })
  W-->>B: 302 AI クライアント redirect_uri?code=...
```

- **トークン内の `userId` の統一**:
  - 現行コード（`server/src/oauth.ts` L187）は `identity.email ?? identity.sub` を `userId` にしていたが、SaaS モードでは **必ず不変の内部 UUID `users.id`** を `userId` に設定する（メール変更で壊れない、かつ `workers-oauth-provider` のコロン禁止制約を満たす）。
  - セルフホストモードでは `userId = "selfhost"`（監査ログの識別用メールは `props.email` に保持）に統一し、`UserDb` の名前キーと一致させる。

### 5.5 CI・デプロイの切替（`GOMA-205` / `GOMA-210`）

- セルフホスト用 `scripts/ensure-access.mjs` は `APP_MODE=selfhost` のデプロイ時のみ実行する。
- SaaS 本番デプロイでは `/authorize` に Cloudflare Access を被せない（一般ユーザーが Google でログインするため）。代わりに管理用 D1 の `wrangler d1 migrations apply DB --remote` と `wrangler deploy` を実行する。

---

## 6. 課金・サブスクリプション状態遷移設計

### 6.1 状態定義と許可操作マトリクス

| 状態 (`billing_status`) | 意味 | `/mcp` 許可 | `/account`・JSON エクスポート | 課金アクション |
|---|---|---|---|---|
| `trialing` | 14 日無料トライアル中（カード未登録、`now < trial_ends_at`） | **許可** | 許可 | Checkout（月額 290 円契約へ） |
| `active` | 有料サブスクリプション有効（`cancel_at_period_end=1` の期間内含む） | **許可** | 許可 | Customer Portal（支払方法変更・解約・領収書） |
| `past_due` | 更新決済失敗・Stripe Smart Retries による再試行中 | **許可**（猶予扱い） | 許可（警告バナー表示） | Customer Portal（カード更新を案内） |
| `canceled` | 有料契約の期間終了・解約確定（90 日猶予中） | **拒否** | 許可（削除予定日を表示） | Checkout（再契約で即 `active` へ） |
| `expired` | トライアル期限切れ未契約（30 日猶予中）、または再登録直後の未契約 | **拒否** | 許可（削除予定日を表示） | Checkout（契約で即 `active` へ） |
| `deleted` | 退会完了または猶予満了により DO `deleteAll()` 済み（終端状態） | **拒否** | 不可（新規登録扱い） | 不可（同じ Google で再ログインすると新 `users` 行が `expired` で作られる） |

> `trialing` の期限切れ判定: Cron の実行タイミングを待たず、**`/mcp` と `/account` のアクセス時点で `billing_status === 'trialing' && now >= trial_ends_at` を検出したら即座に `expired` 相当として扱い（必要なら DB も `expired` へ更新）**、14 日を超えた利用を確実に止める。同様に `active` でも `current_period_end` を大幅に過ぎた不整合がないか Webhook と整合させる。

### 6.2 状態遷移図

```mermaid
stateDiagram-v2
  [*] --> trialing : 初回 Google 登録<br/>(trial_fingerprints 未登録)<br/>trial_ends_at = +14d<br/>grace_ends_at = +44d
  [*] --> expired : 再登録 Google ユーザー<br/>(trial_fingerprints 登録済)<br/>grace_ends_at = +30d

  trialing --> active : Checkout 完了 /<br/>subscription.created(active)<br/>grace_ends_at = NULL
  trialing --> expired : 14 日経過 (未契約)<br/>grace_ends_at = trial_ends_at + 30d

  expired --> active : Checkout 完了<br/>grace_ends_at = NULL
  expired --> deleted : 30 日猶予満了 (Cron パージ)

  active --> past_due : invoice.payment_failed /<br/>subscription.updated(past_due)
  active --> canceled : subscription.deleted<br/>(期末解約完了)<br/>grace_ends_at = now + 90d

  past_due --> active : 再決済成功<br/>subscription.updated(active)
  past_due --> canceled : 回収不能で終了<br/>subscription.deleted<br/>grace_ends_at = now + 90d

  canceled --> active : 再契約 Checkout 完了<br/>grace_ends_at = NULL
  canceled --> deleted : 90 日猶予満了 (Cron パージ)

  trialing --> deleted : ユーザー退会 (即時パージ)
  active --> deleted : ユーザー退会 (Stripe 即時解約 + 即時パージ)
  past_due --> deleted : ユーザー退会 (Stripe 即時解約 + 即時パージ)
  canceled --> deleted : ユーザー退会 (即時パージ)
  expired --> deleted : ユーザー退会 (即時パージ)
```

### 6.3 Stripe イベントマッピングと冪等性・順序逆転耐性

Cloudflare Workers 環境では、依存を軽く保つため **Stripe REST API の直接呼び出し ＋ Web Crypto API (`crypto.subtle`) による Webhook 署名検証（`Stripe-Signature` HMAC-SHA256 + タイムスタンプ許容 5 分）** を採用する。

| Stripe Webhook イベント | 処理内容 |
|---|---|
| `checkout.session.completed` | `client_reference_id`（`users.id`）から `stripe_customer_id`・`stripe_subscription_id` を紐づけ、最新サブスク状態を反映 |
| `customer.subscription.created` | サブスク状態（`active` 等）・`current_period_end`・`cancel_at_period_end` を同期。`grace_ends_at = NULL` |
| `customer.subscription.updated` | `status`（`active` / `past_due` / `unpaid` / `canceled`）・`current_period_end`・`cancel_at_period_end` を同期。`active` 復帰時は `grace_ends_at = NULL` |
| `customer.subscription.deleted` | 対象が現在の `stripe_subscription_id` と一致し、かつ `users.billing_status !== 'deleted'` の場合のみ `billing_status = 'canceled'`, `grace_ends_at = now + 90d` を設定 |
| `invoice.payment_failed` | 対象サブスクが現在有効なら `billing_status = 'past_due'` を記録（`customer.subscription.updated` と併用） |

**冪等性・順序逆転への対策**:
1. **イベント重複排除**: `INSERT OR IGNORE INTO stripe_events (event_id, type, processed_at)` で重複イベントは即 200 OK でスキップする。
2. **順序逆転耐性**:
   - `checkout.session.completed` と `customer.subscription.created/updated` は前後して届くことがある。イベント到着時に **Stripe API（`GET /v1/subscriptions/{id}`）で最新状態を確認するか、サブスクの `stripe_subscription_id` 一致と `users.billing_status !== 'deleted'` を検証**したうえで更新する。
   - 古いサブスク（再契約前の解約済み `sub_old`）の遅延イベントが新しい `sub_new` を上書きしないよう、`subscription.deleted` / `updated` は `users.stripe_subscription_id` が一致するか `NULL` の場合のみ適用する。
   - `users.billing_status === 'deleted'`（退会済み）の行は一切更新しない。

### 6.4 トライアル中の有料申込の扱い

- カードなし 14 日トライアル中にユーザーが「月額 290 円で契約する」を押した場合:
  - **方式**: 残りトライアル日数を引き継ぐため、Checkout Session 作成時に `subscription_data.trial_end` に `Math.floor(trial_ends_at / 1000)` を指定する（ただし Stripe 仕様上 `trial_end` は現在時刻の 48 時間以上先である必要があるため、残り 48 時間未満の場合は即時課金開始とし、最終確認画面に「本日より課金開始」と明示する）。
  - ユーザーがトライアルを無駄にせず安心して早めにカード登録できる。

### 6.5 `/mcp` 課金ゲートの挙動

`server/src/worker.ts` の `mcpApi.fetch` で、`MCP_LIMITER` チェック直後・`UserDb` DO 呼び出し直前に課金ゲートを実行する（`APP_MODE === "saas"` のみ）。

1. 管理用 D1 から `users` の `billing_status`, `trial_ends_at`, `grace_ends_at` を 1 クエリ（主キー検索）で取得する。
2. 許可条件:
   - `billing_status === 'active'`
   - または `billing_status === 'past_due'`
   - または `billing_status === 'trialing' && now < trial_ends_at`
3. 拒否時のレスポンス（**`401` は返さない** — MCP プロトコル上、課金切れで HTTP 401 を返すと Claude / ChatGPT が無意味に OAuth 再ログインループに入ってしまうため）:
   - アカウントが存在しない / `deleted` の場合のみ `401 invalid_token`（トークン無効化済み）。
   - `expired` / `canceled` の場合は **HTTP 403 Forbidden（JSON エラー）または MCP ツール呼び出しに対する `isError: true` メッセージ** で「無料トライアル期間（または有料契約）が終了しています。継続利用またはデータ書き出しはアカウント画面（`https://<host>/account`）から行えます」と明確に返す。`GOMA-207` で Claude / ChatGPT 側の見え方を検証して最終確定する。

---

## 7. 後続チケットへの落とし込み（曖昧点の解消チェック）

本設計により、後続の各実装チケットの前提を以下に固定する。

| チケット | 確定した前提・実装スコープ |
|---|---|
| **GOMA-204**<br/>マルチテナント化 | ・`UserDb` DO（SQLite、`new_sqlite_classes`）を新設し、SaaS・セルフホスト両方のユーザーデータ保存先を統一<br/>・`drizzle-orm/durable-sqlite`＋起動時 `blockConcurrencyWhile` 自動マイグレーション<br/>・共有食品マスタ `FoodCatalog`（予約 ID 帯 `1_000_000+`）と `catalog_food_usage` テーブル実装、`import_food_table` 廃止<br/>・GitHub `#18`（`user_notes`, `get_profile`, `set_note`）を DO スキーマに組み込み<br/>・既存本番 D1 → オーナー DO 移行スクリプト（ID マッピング変換含む）と `purgeAll()` / `exportAll()` 基盤を作成 |
| **GOMA-205**<br/>Google OAuth・切替 | ・管理用 D1（`drizzle-control/`）に `users`, `trial_fingerprints`, `sessions` を作成<br/>・Google OIDC（PKCE / `state` / `nonce`）＋ `HMAC-SHA256(sub, pepper)` 再トライアル防止<br/>・`APP_MODE=saas\|selfhost` 切替、`users.id` (UUID) を OAuth `userId` に統一<br/>・セルフホスト時は Cloudflare Access JWT＋`UserDb("selfhost")`＋`ACCESS_DEV_BYPASS=1` を維持 |
| **GOMA-207**<br/>Stripe 連携 | ・管理用 D1 `stripe_events` で冪等性保証＋Web Crypto 署名検証（Stripe REST 直接呼び出し）<br/>・状態機械（`trialing`/`active`/`past_due`/`canceled`/`expired`/`deleted`）と猶予期限（30日/90日）連動<br/>・トライアル中申込は残り 48 時間以上なら `trial_end` 引き継ぎ<br/>・`/mcp` 課金ゲート（401 を避け、アカウント画面 URL 付きの案内を返す） |
| **GOMA-209**<br/>アカウント画面 | ・`/account`, `/account/export`, `/account/delete`, `/account/grants/:id/revoke` を実装<br/>・契約状態・削除予定日・MCP 接続案内・接続済みクライアント一覧（`listUserGrants`）・JSON エクスポート（猶予中も可）・即時退会（`purgeUser`）を提供 |
| **GOMA-206**<br/>公開準備 | ・LP (`/`)・利用規約 (`/terms`)・プライバシーポリシー (`/privacy`)・特商法 (`/tokushoho`)・最終確認表示を実装<br/>・削除ポリシー（30日/90日・メール通知なし・DO PITR 最大 30 日・管理用 D1 R2 バックアップ最大 90 日・要配慮個人情報不保持）を規約・PP に反映 |
| **GOMA-210**<br/>運用・手続き | ・`import_food_table` は `GOMA-204` の共有マスタ化で廃止済みのため、残りの管理操作（オーナー移行用一時トークン撤去等）を整理<br/>・日次 Cron（03:00 JST）: SaaS は期限切れユーザー自動パージ（ドライラン対応）＋管理用 D1 の R2 バックアップ、セルフホストは `"selfhost"` DO の R2 バックアップ<br/>・副業申請トリガー確認・本番リリースチェックリスト |
| **GOMA-208**<br/>記録体験 (#19〜#22) | ・`#19 resolve_foods` は `FoodCatalog.getSearchIndex()` のメモリキャッシュ＋ユーザー DO `foods` を横断検索して実装 |
