# ローカルでのセキュリティ監査手順

このリポジトリの [THREAT-MODEL.md](../THREAT-MODEL.md) を前提に、[cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) をローカルで実行するための手順です。
対話エージェント（Claude Code など）で回す方法と、`GEMINI_API_KEY` を使って OpenCode ハーネス経由の CLI で回す方法の両方を記載しています。

## 公開リポジトリとの境界

このリポジトリは公開リポジトリです。ここに置くのは **`THREAT-MODEL.md` と汎用的な実行手順だけ**です。

- 監査の出力（`FINAL-REPORT.md` / `report.md` / `findings.json` / `baseline.json` / `audit.sarif` など）には、未修正の欠陥位置や再現条件が含まれます。**必ずリポジトリ外のディレクトリ**（例: `~/audits/gomameshi/run-YYYYMMDD`）へ出力し、公開リポジトリや公開 GitHub Actions の Artifact には置かないでください。
- 監査結果の保管、検証・棄却メモ、課題管理、`baseline.json` の長期保管は、リポジトリ外の非公開領域で行ってください。
- 公開ドキュメントである本ファイルや `THREAT-MODEL.md` には、運営計画・実施周期・コスト試算・環境固有値・未対応の個別欠陥を書かないでください。

## 前提・初回セットアップ

### 必要なツール

- Node.js 18 以上
- `git`
- エージェントハーネス（以下のいずれか）
  - **Claude Code**（対話モードで実行する場合）
  - **OpenCode**（`GEMINI_API_KEY` を使って CLI で実行する場合）

### スキルの取得（実体コピー）

監査の途中でルールやスクリプトが変わらないよう、シンボリックリンクではなく**実体コピー**（`cp -rL`）で固定して使います。

```sh
# 任意の作業場所へ clone
git clone https://github.com/cloudflare/security-audit-skill.git ~/tools/security-audit-skill

# 監査ごとに使う実体コピー先を用意（symlink は避ける）
mkdir -p ~/tools/security-audit-pinned
rm -rf ~/tools/security-audit-pinned/security-audit
cp -rL ~/tools/security-audit-skill/skills/security-audit ~/tools/security-audit-pinned/security-audit
```

### 共通の環境変数

以降のコマンド例では次の変数を使います。`OUT` は必ずリポジトリ外のディレクトリを指定してください（リポジトリ内に置くと次回プラン作成時に対象ファイルへ混入する恐れがあります）。

```sh
REPO="$(pwd)"                                   # gomameshi チェックアウトのルート
SKILL_DIR="$HOME/tools/security-audit-pinned/security-audit"
OUT="$HOME/audits/gomameshi/run-$(date +%Y%m%d)"
mkdir -p "$OUT"

# 2 回目以降（差分監査・diff-review で既存指摘を参照する場合）
BASELINE="$HOME/audits/gomameshi/<前回のrun>/report/baseline.json"
```

## 1. 事前確認（モデル呼び出しなし）

エージェントを起動する前に、`advise.cjs` で対象規模と推奨ステップを確認します。このコマンドはネットワークにもモデルにも接続しません。

```sh
node "$SKILL_DIR/advise.cjs" --repo "$REPO"
```

確認するポイント:

- `Threat model: THREAT-MODEL.md` と表示されていること
- `units` / `files` の数と、`Lenses:` の `stated invariants` 抽出件数
- 推奨ステップごとのエージェント数・所要時間の目安

## 2. パターン A: 対話エージェント（Claude Code 等）で実行する

1. スキルを Claude Code のスキルディレクトリへ**実体コピー**します（シンボリックリンク不可）。

   ```sh
   mkdir -p ~/.claude/skills
   rm -rf ~/.claude/skills/security-audit
   cp -rL "$SKILL_DIR" ~/.claude/skills/security-audit
   ```

2. 監査対象リポジトリ外のディレクトリ（または任意の作業ディレクトリ）から Claude Code を起動し、対象パスと出力先を伝えて依頼します。

   - **フル監査（全工程・ベースライン作成）**:
     ```text
     security audit /path/to/gomameshi, output to ~/audits/gomameshi/run-YYYYMMDD
     ```
   - **差分監査（前回ベースラインからの変更分のみ）**:
     ```text
     security audit of the changes since the last audit for /path/to/gomameshi, baseline ~/audits/gomameshi/<前回のrun>/report/baseline.json, output to ~/audits/gomameshi/run-YYYYMMDD
     ```

3. 最初に表示される `advise.cjs` の実行計画（エージェント数・依存チェックの OSV 送信可否など）を確認・承認して進めます。

## 3. パターン B: `GEMINI_API_KEY`（OpenCode ハーネス）で CLI 実行する

`delegate/run-agents.cjs` は `opencode` ハーネスに対応しており、読み取り専用ツールへの制限・隔離セルフテスト・並列実行・失敗時のリトライをまとめて扱えます。

### 環境変数とモデル設定

```sh
# OpenCode の Google プロバイダが参照する環境変数へ渡す
export GOOGLE_GENERATIVE_AI_API_KEY="$GEMINI_API_KEY"

MODEL="google/gemini-4-neon"   # 任意の Gemini モデルを指定
EFFORT="medium"                # より深く見る場合は high
PARALLEL="2"                   # 429 レート制限が出る場合は 2、余裕があれば 4
```

### 3.1 ツール隔離セルフテスト（初回のみ）

対象ソースを渡す前に、シェル実行・書き込み・許可外ディレクトリ読み取り・ローカル HTTP アクセスが遮断されていることを検証します。

```sh
node "$SKILL_DIR/delegate/run-agents.cjs" \
  --harness opencode --self-test --yes \
  --replies "$OUT/self-test" \
  --repo "$REPO" \
  --model "$MODEL" \
  --effort "$EFFORT"
```

終了コードが `0` 以外（特に `5`: 隔離失敗）の場合は、原因を解消するまで監査を開始しないでください。

### 3.2 プラン生成

```sh
# フル監査
node "$SKILL_DIR/unit-review/plan-units.cjs" --repo "$REPO" --out "$OUT/plan"

# 差分監査（変更のあったユニットだけ再レビュー）
node "$SKILL_DIR/unit-review/plan-units.cjs" --repo "$REPO" --out "$OUT/plan" \
  --baseline "$BASELINE" --stale-only
```

- 差分監査で終了コード `10` が返った場合は、全ユニットが最新の状態です。ユニットレビュー（3.3）を飛ばしてマージ（3.4）だけ実行すると、前回結果を新しいコミットへ引き継いだ `baseline.json` が生成されます。
- `plan-units.cjs` の出力に `unmatched_paths` がある場合は、`THREAT-MODEL.md` の `paths:` glob を確認してください。

### 3.3 ユニットレビュー実行

```sh
mkdir -p "$OUT/results"
node "$SKILL_DIR/delegate/run-agents.cjs" \
  --harness opencode \
  --packets "$OUT/plan/packets" \
  --replies "$OUT/results" \
  --repo "$REPO" \
  --marker "=== REVIEW DATA ===" \
  --model "$MODEL" \
  --effort "$EFFORT" \
  --parallel "$PARALLEL" \
  --yes
```

失敗したユニットがある場合（終了コード `3`）、同じコマンドを再実行すると未取得のユニットだけ再試行されます。

### 3.4 マージと二次検証パケット生成

```sh
# フル監査
node "$SKILL_DIR/unit-review/merge-units.cjs" \
  --plan "$OUT/plan/plan.json" \
  --results "$OUT/results" \
  --out "$OUT/report" \
  --repo "$REPO" \
  --sarif "$OUT/report/audit.sarif" \
  --check-packets "$OUT/check" \
  --check-severity low

# 差分監査（--baseline "$BASELINE" を追加）
node "$SKILL_DIR/unit-review/merge-units.cjs" \
  --plan "$OUT/plan/plan.json" \
  --results "$OUT/results" \
  --out "$OUT/report" \
  --repo "$REPO" \
  --sarif "$OUT/report/audit.sarif" \
  --baseline "$BASELINE" \
  --check-packets "$OUT/check" \
  --check-severity low
```

### 3.5 二次検証の実行と判定マージ

`$OUT/check` ディレクトリが生成された場合のみ実行します。

```sh
mkdir -p "$OUT/check-results"
node "$SKILL_DIR/delegate/run-agents.cjs" \
  --harness opencode \
  --packets "$OUT/check" \
  --replies "$OUT/check-results" \
  --repo "$REPO" \
  --marker "=== FINDINGS TO CHECK ===" \
  --model "$MODEL" \
  --effort "$EFFORT" \
  --parallel "$PARALLEL" \
  --yes

# 判定を取り込んで再マージ（差分監査時は --baseline "$BASELINE" を追加）
node "$SKILL_DIR/unit-review/merge-units.cjs" \
  --plan "$OUT/plan/plan.json" \
  --results "$OUT/results" \
  --out "$OUT/report" \
  --repo "$REPO" \
  --sarif "$OUT/report/audit.sarif" \
  --verdicts "$OUT/check-results" \
  --check-severity low
```

### 3.6 cross-unit パス（round 1）と最終レポート生成

```sh
node "$SKILL_DIR/unit-review/cross-unit.cjs" \
  --report "$OUT/report/findings.json" \
  --plan "$OUT/plan/plan.json" \
  --out "$OUT/cross-unit" \
  --repo "$REPO"

mkdir -p "$OUT/cross-unit-replies"
node "$SKILL_DIR/delegate/run-agents.cjs" \
  --harness opencode \
  --packets "$OUT/cross-unit" \
  --replies "$OUT/cross-unit-replies" \
  --repo "$REPO" \
  --marker "=== CROSS-UNIT DATA ===" \
  --model "$MODEL" \
  --effort "$EFFORT" \
  --parallel "$PARALLEL" \
  --yes

node "$SKILL_DIR/unit-review/cross-unit.cjs" \
  --report "$OUT/report/findings.json" \
  --packets "$OUT/cross-unit" \
  --replies "$OUT/cross-unit-replies" \
  --out "$OUT/report" \
  --repo "$REPO" \
  --check-packets "$OUT/cross-unit-check" \
  --check-severity low
```

`$OUT/cross-unit-check` が生成された場合は 3.5 と同様に `run-agents.cjs`（`--marker "=== FINDINGS TO CHECK ==="`）を実行し、`--check-packets` を `--verdicts <replies>` に差し替えて `cross-unit.cjs` を再実行します。

最後に全ステップを統合した最終レポートを生成します。

```sh
node "$SKILL_DIR/unit-review/final-report.cjs" --out "$OUT" --repo "$REPO"
```

`$OUT/FINAL-REPORT.md` が生成されます。追加パス（dependency check・cross-unit round 2・lifecycle・entry-point・history lens・variant search・chain step）まで一通り実行する場合は、`advise.cjs` の出力とスキル同梱の `UNIT-REVIEW.md` の手順に従ってください。

## 4. ブランチ・PR 単位の差分レビュー（`diff-review`）

小さな変更をピンポイントで確認したい場合は `diff-review` モードを使います。

```sh
# 1. 差分パケット生成（既存指摘の重複を抑える場合は --baseline "$BASELINE" を追加）
node "$SKILL_DIR/diff-review/build-packet.cjs" \
  --repo "$REPO" \
  --base origin/main \
  --head HEAD \
  --out "$OUT/review-packet.md" \
  --meta "$OUT/review-meta.json"

# 2. レビュー実行（対話エージェントへパケットを渡すか、CLI で単発実行して $OUT/review-output.txt へ保存）

# 3. 結果検証と Markdown レポート生成
node "$SKILL_DIR/diff-review/gate.cjs" \
  --input "$OUT/review-output.txt" \
  --meta "$OUT/review-meta.json" \
  --repo "$REPO" \
  --markdown "$OUT/review-comment.md"
```

## 5. `baseline.json` と `THREAT-MODEL.md` の扱い

- **`THREAT-MODEL.md` を変更した直後はフル監査を 1 回回す**: `THREAT-MODEL.md` が更新されると全ユニットが stale 扱いになります。新しいベースラインを作ってから、以降は差分監査（`--baseline --stale-only`）へ戻してください。
- **報告は必ず実コードで裏取りする**: 各 finding と二次検証はモデルの静的読解です。対応前に引用行の実コード（必要に応じて依存パッケージの実装）を確認し、実態に合わせて修正・棄却を判断します。
- **前提を更新し続ける**: 修正して有効になった防御は `THREAT-MODEL.md` の `invariants` に追加し、設計上許容して対応しないとした事項は理由・根拠付きで `Not wanted` に記録すると、次回以降のノイズが減ります。
- **複数回の再実行を統合する**: 重要な節目で別ディレクトリにもフル監査を回した場合は、`final-report.cjs --out "$OUT" --also "$OUT2" --repo "$REPO"` で重複を束ねたレポートを作れます。
