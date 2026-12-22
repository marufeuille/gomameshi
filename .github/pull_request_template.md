## 概要

<!-- 何をなぜ変えたかを簡潔に記載してください。 -->

## リリースノート（お知らせ）

利用者から見える挙動が変わる場合は、`server/src/releaseNotes.ts` に追記し、`bun run gen:changelog` で `CHANGELOG.md` を更新してください。

- [ ] `server/src/releaseNotes.ts` に追記した（`announce`: 気づかせたい変更は `true`、軽微な調整や整理は `false`）
- [ ] `bun run gen:changelog` で `CHANGELOG.md` を同期した
- [ ] 対象外、または内部変更のみでリリースノート不要

<!--
利用者向け対象ファイルを触ったが、内部リファクタリング等で利用者から見える挙動変更が無い場合のみ、
コメント外に独立した行で以下を記載してください（記載した場合 `pr:risk` は事後レビュー推奨の `review` になり、他ルールで `high` でない限り CI 通過後に `needs-post-review` ラベル付きで自動マージ可）。

No-Release-Note: <具体的な理由を記載>
-->

## チェック

- [ ] `bun run check` が通過している
- [ ] `bun run check:release-notes -- --base origin/main` が通過している
- [ ] `bun run pr:risk -- --base origin/main` の結果を確認した（`review` は `needs-post-review` ラベル付与、`high` は自動マージしない）
- [ ] 公開リポジトリの境界を守っている（運営情報・環境固有値・要配慮個人情報を含まない）
