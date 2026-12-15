# セキュリティポリシー

## 脆弱性の報告

ごまめしに脆弱性を見つけた場合は、公開の Issue や Pull Request には書かず、GitHub の非公開の脆弱性報告（Private Vulnerability Reporting）から知らせてください。

1. このリポジトリの [Security タブ](https://github.com/marufeuille/gomameshi/security) を開く
2. **Report a vulnerability** を押し、[報告フォーム](https://github.com/marufeuille/gomameshi/security/advisories/new) に記入する

報告には、次の内容があると調査が速く進みます。

- 影響を受ける箇所（ファイル、エンドポイント、MCP ツール名など）
- 再現手順、または概念実証
- 想定される影響（読み取れる・書き換えられるデータ、必要な前提条件など）

報告の内容は、修正が公開されるまで非公開のまま扱います。受け取った報告には GitHub 上で返信し、修正の見通しをお知らせします。

## 対象

- このリポジトリの `main` ブランチのコード
- セルフホスト版の構成（`wrangler.jsonc`・[DEPLOY.md](DEPLOY.md) の手順）

ご自身で構築したセルフホスト環境の設定ミス（Cloudflare Access の未設定など）や、依存パッケージそのものの脆弱性は、それぞれの提供元へ報告してください。依存パッケージの脆弱性がごまめしに影響する場合は、上記の手順で知らせてもらえると助かります。

## 調査をされる方へ

- 他の利用者のデータにアクセスしたり、サービスの提供を妨げたりする試験は行わないでください
- 試験はご自身で構築したセルフホスト環境で行ってください
