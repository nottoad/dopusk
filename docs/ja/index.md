---
title: "dopuskドキュメント"
---

[English](../index.md) · [Русский](../ru/index.md) · [简体中文](../zh/index.md) · 日本語

# dopuskドキュメント索引

読者別のドキュメント案内です。一般ユーザーとリソースオーナー、管理者と運用担当者、開発者とコントリビューターに分けています。英語のドキュメントを正式な情報源とし、日本語訳は順次追加しています。日本語訳のないドキュメントには「（英語）」と付記しています。完全な英語の索引は[docs/index.md](../index.md)、プロジェクトの概要は[README.ja.md](https://github.com/nottoad/dopusk/blob/main/README.ja.md)を参照してください。

---

## 一般ユーザーとリソースオーナー

| ドキュメント | 内容 |
|---|---|
| [USER.md](./USER.md) | サインイン、UIの言語とテーマ、**My access**（有効期限、延長、アクセスの返却）、アクセスの申請、申請の確認とキャンセル、**People**、リソースオーナーとしての承認 |

---

## 管理者と運用担当者

| ドキュメント | 内容 |
|---|---|
| [ADMIN.md](../ADMIN.md)（英語） | ロールとアクセス制御、初期設定ウィザード、登録モード、管理者設定、カタログ管理、インポート、オンボーディング、オフボーディング、リコンサイルとドリフト、コネクタのシークレットのローテーション、バックアップ |
| [ADOPTION.md](../ADOPTION.md)（英語） | コードとしてのインフラストラクチャとの境界（Terraformの`removed`ブロック）と、`import` → `observe` → `enforce`の段階的な移行 |
| [INSTALL.md](../INSTALL.md)（英語） | HelmとComposeによるインストール、コネクタの設定、シークレット、通知、利用統計、コネクタの検証、緊急時用CLI |
| [SECURITY-HARDENING.md](../SECURITY-HARDENING.md)（英語） | PostgreSQL、Ingress、Keycloak、SMTPリレーのTLS 1.3ハイブリッド鍵交換、エンドポイントごとの検証、上流の依存関係 |
| [MCP.md](../MCP.md)（英語） | MCPのトランスポート、委任された認証情報、利用できるツール、監査の帰属 |
| [TELEMETRY.md](../TELEMETRY.md)（英語） | 匿名の利用統計、レポートの項目、プレビュー、オプトアウト |
| [Runbooks](../runbooks/index.md)（英語） | インシデント、データベースの復元、コネクタの認証情報やSSH CAの漏洩、サービスの復旧の手順 |
| [ローカル環境](https://github.com/nottoad/dopusk/blob/main/deploy/compose/README.md)（英語） | ローカルテスト用のDocker Compose環境、テストアカウント、Mailpit、時刻の早送り。1台構成の[minimal compose](https://github.com/nottoad/dopusk/blob/main/deploy/compose/minimal/README.md)と[フルデモスタック](https://github.com/nottoad/dopusk/blob/main/deploy/compose/full/README.md) |

---

## 開発者とコントリビューター

| ドキュメント | 内容 |
|---|---|
| [GLOSSARY.md](./GLOSSARY.md) | 日本語の規定用語集と表記規則 |
| [ARCHITECTURE.md](../ARCHITECTURE.md)（英語） | プロセス、信頼境界、パッケージの階層、データモデル、ステートマシン、信頼性の保証、コネクタ、サイジングの既定値、残存リスク |
| [adr/](../adr/)（英語） | [認証とトランザクショナルアウトボックス](../adr/0001-better-auth-and-pg-boss.md)、[Keycloakのサービスクライアント](../adr/0002-keycloak-service-client.md)、[GitLabの管理者トークン](../adr/0003-gitlab-admin-token.md)、[PostgreSQLの対象データベース](../adr/0004-database-access.md)、[Google Workspace](../adr/0005-google-workspace-service-account.md)、[GitHub App](../adr/0006-github-app.md)、[KubernetesのRBAC](../adr/0007-kubernetes-rbac.md)、[SSH認証局](../adr/0008-ssh-certificate-authority.md)、[VPNモジュールとプロファイルの配布](../adr/0009-vpn-module.md)、[TailscaleとHeadscale](../adr/0010-tailscale-connector.md)、[VPNゲートウェイのエージェント](../adr/0011-vpn-agent-on-gateway.md)、[静的なAstroランディングページ](../adr/0012-static-landing-page.md)、[OIDCプロバイダー一覧](../adr/0013-oidc-provider-list.md)、[OIDCメールの信頼とアカウントの紐付け](../adr/0014-oidc-email-trust-and-linking.md) |
| [API.md](../API.md)（英語） | 正規のHTTPルート一覧、アクセス制御のルール、クロスオリジンリクエストの検証、エラーレスポンスの形式 |
| [STACK.md](../STACK.md)（英語） | 固定されたランタイム、データベース、ライブラリのバージョンと「1つのジョブに1つのライブラリ」の原則 |
| [TESTING.md](../TESTING.md)（英語） | 正規の「Tests — minimum」テスト方針、テストの階層、ローカルチェックのコマンド、非目標 |
| [UI.md](../UI.md)（英語） | Webパネルのカラートークン、サーフェス、タイポグラフィ、`@dopusk/ui`コンポーネント、ページテンプレート、画面の挙動、`dopusk-art`のグラフィック |
| [apps/site/](https://github.com/nottoad/dopusk/blob/main/apps/site/README.md)（英語） | ランディングページ`dopusk.dev`（英語・ロシア語・簡体字中国語・日本語）。ビルド、文案、`@dopusk/ui`のスタイル、リンクチェック |
| [apps/telemetry/](https://github.com/nottoad/dopusk/blob/main/apps/telemetry/README.md)（英語） | 利用統計の受信、保持、ローカルテスト、デプロイ |
| [WRITING.md](../WRITING.md)（英語） | UI文案の原則、テンプレート、理由カタログ、RU → EN用語表 |
| [design/logo/](../design/logo/index.md)（英語） | ブランドのワードマーク、ロゴのSVG、アプリアイコン、PNGの書き出し |
| [screens/](https://github.com/nottoad/dopusk/tree/main/docs/screens) | ドキュメントで使うWebパネルの参考スクリーンショット |
| [RELEASING.md](../RELEASING.md)（英語） | CalVerのバージョン、**Release**ワークフロー、リリースノート、過去シリーズの修正、サイトの公開、Mintlify（`docs.dopusk.dev`）の設定、リリースの検証 |

ドキュメントサイト`https://docs.dopusk.dev`は[`docs/docs.json`](https://github.com/nottoad/dopusk/blob/main/docs/docs.json)で設定します（`docs/`をMintlifyのルートディレクトリとし、`main`ブランチから直接公開します。バージョンごとのMarkdownのコピーは保持しません。Mintlify GitHub Appの接続と`docs`DNSレコードの設定は`maintainer-only`です。詳細は[RELEASING.md](../RELEASING.md#documentation-site-docs-dopusk-dev)を参照してください）。リポジトリのコントリビュートの手順とエージェントのルールは、リポジトリルートの[CONTRIBUTING.md](https://github.com/nottoad/dopusk/blob/main/CONTRIBUTING.md)と[AGENTS.md](https://github.com/nottoad/dopusk/blob/main/AGENTS.md)（英語）にあります。

[//]: # (dopusk-en-source: 6f0776334f33f3713e4db12a3567a152e153bec92b7b435756080d40fad9cec1)
