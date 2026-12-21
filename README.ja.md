<div align="center">

<img alt="dopusk" src="docs/design/logo/wordmark.svg#gh-light-mode-only" width="190">
<img alt="dopusk" src="docs/design/logo/wordmark-dark.svg#gh-dark-mode-only" width="190">

**アクセスは、時間通りに付与し、時間通りに取り上げる。**

エンジニアリングチーム向けのセルフホスト型アクセスライフサイクル管理：
申請 → 承認 → 自動付与 → 期限切れまたは延長 → 取り上げ → オフボーディング、そして追記専用の監査ログ。

<img alt="文字盤で表したdopuskのアクセスライフサイクル：申請、承認、付与、時間通りに終わる期限、リコンサイル" src="docs/screens/readme/dial-en-light.svg#gh-light-mode-only" width="560">
<img alt="文字盤で表したdopuskのアクセスライフサイクル：申請、承認、付与、時間通りに終わる期限、リコンサイル" src="docs/screens/readme/dial-en-dark.svg#gh-dark-mode-only" width="560">

[English](README.md) · [Русский](README.ru.md) · [简体中文](README.zh.md) · 日本語

[![CI](https://github.com/nottoad/dopusk/actions/workflows/ci.yml/badge.svg)](https://github.com/nottoad/dopusk/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/nottoad/dopusk/badge)](https://scorecard.dev/viewer/?uri=github.com/nottoad/dopusk)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/18195/badge)](https://www.bestpractices.dev/projects/18195)
[![Release](https://img.shields.io/github/v/release/nottoad/dopusk)](https://github.com/nottoad/dopusk/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![DCO](https://img.shields.io/badge/DCO-required-brightgreen.svg)](https://developercertificate.org/)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196.svg?logo=conventionalcommits&logoColor=white)](https://www.conventionalcommits.org/)
<br>
[![Bun](https://img.shields.io/badge/Bun-000000.svg?logo=bun&logoColor=white)](https://bun.sh/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178c6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169e1.svg?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![React](https://img.shields.io/badge/React-61dafb.svg?logo=react&logoColor=black)](https://react.dev/)

[機能](#機能) · [コネクタ](#コネクタ) · [アーキテクチャ](#アーキテクチャ) · [クイックスタート](#クイックスタート) · [ドキュメント](#ドキュメント) · [コントリビュート](#コントリビュート)

[![ライブデモを試す](https://img.shields.io/badge/Try_the_live_demo-dopusk.dev%2Fdemo-0969da?style=for-the-badge)](https://dopusk.dev/demo/)
[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/nottoad/dopusk?quickstart=1)

<img alt="dopuskのWebパネル：承認待ちのアクセス申請、アクセスカタログ、リコンサイルのレポート" src="docs/screens/readme/hero-light.png#gh-light-mode-only" width="100%">
<img alt="dopuskのWebパネル：承認待ちのアクセス申請、アクセスカタログ、リコンサイルのレポート" src="docs/screens/readme/hero-dark.png#gh-dark-mode-only" width="100%">

<sub>スクリーンショット：<a href="docs/screens/en/light/">英語（ライト）</a>、<a href="docs/screens/en/dark/">英語（ダーク）</a>、<a href="docs/screens/ru/light/">ロシア語（ライト）</a>、<a href="docs/screens/ru/dark/">ロシア語（ダーク）</a>。パネルの画像は<code>bun run screens:readme</code>、文字盤は<code>bun run --cwd apps/site readme-dial</code>で再生成します。</sub>

</div>

---

## なぜ dopusk なのか

数十人規模のチームでは、アクセスはたいてい手作業で渡されます。チャットで一言頼む、IdPのグループに入れる、プロジェクトにメンバーを加える。そうして渡ったアクセスは、取り上げられることなく忘れられがちです。dopuskは、誰がどのアクセスをいつまで持つべきか、そして誰が承認したかを、ただ1つの情報源として管理し、コネクタを通じて対象システムをその状態に保ちます。

dopuskがツールのサインイン経路に介在することはありません。dopuskが止まっても、付与済みのアクセスはそのまま使えます。

## 機能

- **ホーム** — リンクを持つ有効な付与からワークツールを1つのランチャーで開けます。よく使うタイルをブラウザに固定したり、**Now**から承認待ちの申請や期限が近いアクセスへ直接移動したりできます。
- **アクセスカタログと申請** — システム、オーナー、アプリケーション、アクセスパッケージ、タグ、承認クラス、包含関係、有効期限のルールを1か所に集約します。1件の申請に複数の項目を追加したり、複合パッケージを1ステップで申請したりでき、自分にも他の人にも申請できます。
- **承認と自動承認** — 職務分離を備えた1段階または2段階の承認と、メールやメッセンジャーへの通知。オプションで、オーナーが自分の標準アクセスを他の人のために申請したときに、第1段階を自動で承認できます。
- **有効期限と取り上げ** — 延長のリマインダー、期限前の返却、付与のレベル変更。期限が切れると、実効的な`enforce`では外部システムへの取り上げをキューに入れ、`observe`または`off`ではdopusk内で付与を閉じます。オンボーディングとオフボーディングは1つのフローで実行されます。
- **ドリフトのリコンサイル** — dopuskを情報源として、定期チェックが過剰なアクセス、不足しているアクセス、Keycloakのグループ設定のずれを検出します。`observe`ではドリフトを記録し、`enforce`では修正します。
- **再認定** — オーナーが、すべてのアクセス、1つのシステム、または1つのカタログ項目を対象とするキャンペーンで、アクセスを確認または取り消します。すべてのアクセスを対象とする定期キャンペーンを設定で有効にできます。
- **カタログとメンバーのインポート** — スナップショットから既存のグループ、チーム、ロールをカタログの下書きとしてインポートし、稼働中のアクセスを止めることなく、現在のメンバーを有効な付与として記録します。その後、`observe`から`enforce`へ移行できます。
- **ハッシュチェーン監査ログ** — 各申請、決定、付与、取り上げは、状態変更と同じトランザクションで監査レコードを書き込みます。データベースロールとトリガーが追記専用のストレージを強制し、`dopusk audit verify`がハッシュチェーンの完全性を検証します。
- **サービスIDとエージェントキー** — パイプラインやボット向けにオーナー付きの非人間IDを作成し、通常の承認、有効期限、廃止、監査を適用できます。また、プロフィールからエージェント向けに使い切りのスコープを限定したMCPキーを発行できます。
- **MCPエンドポイント** — パネルのアドレスで`POST /mcp`を受け付けます。スコープを限定した認証情報を使い、エージェントが同じルールと監査のもとで付与の読み取り、メンバーの検索、申請の送信、標準項目の承認、ドリフトの解消に加え、管理者の代理としてプレビュー後のオフボーディングを行えます（[MCPエンドポイント](docs/MCP.md)）。
- **SSOの経路から独立** — dopuskが止まっても、付与済みのアクセスはそのまま使えます。コネクタのシークレットは`worker`に隔離され、データベースには入りません。

## コネクタ

コネクタは冪等（べきとう）で、`worker`の中に隔離されています。そのため、申請、承認、監査のロジックを変えずに、コネクタキット経由で新しい対象システムを追加できます。サインインは、Keycloak、Google Workspace、その他のOIDC発行者に加え、OAuth経由のGitHubから選べる設定可能なプロバイダー一覧に対応します（[ADR-0013](docs/adr/0013-oidc-provider-list.md)、[ADR-0014](docs/adr/0014-oidc-email-trust-and-linking.md)、[インストールガイド](docs/INSTALL.md)）。ユーザーはプロフィールから別のサインイン方法を紐付けられます。最後の1つは紐付けを解除できません。

- **Keycloak** — グループ、realmとクライアントのロールマッピング、メンバーシップ、アカウント、グループ設定のドリフト、OIDCサインイン。
- **GitHub** — GitHub App経由の、スコープを限定したチームメンバーシップと、オプションで組織への直接メンバーシップ。チームのレベルとカタログのインポートに対応。GitHubを拠点とするチーム向けに、OAuthサインインも提供。
- **GitLab** — 付与ごとのアクセスレベルと有効期限付きの、スコープを限定したグループおよびプロジェクトのメンバーシップ。グループツリーのインポートと、オプションのアカウントプロビジョニングに対応。
- **Kubernetes** — 設定済みの`ClusterRole`の段階に沿って、OIDCユーザーにスコープを限定した名前空間の`RoleBinding`を付与。RBACと`ValidatingAdmissionPolicy`で保護されます。
- **Tailscale** — OAuth経由で、既存のtailnetポリシーグループへのスコープを限定したメンバーシップを管理。ETagによる安全な更新と、紐付け済みユーザーのインポートに対応。
- **Headscale** — APIキー経由で、セルフホストのHeadscaleポリシーグループへのスコープを限定したメンバーシップを管理。バージョンチェックと、紐付け済みユーザーのインポートに対応。
- **PostgreSQL** — 設定済みグループロールのSQLメンバーシップ。パスワードレスの個人アカウントまたはJITアカウントに対応。JITアカウントは、管理対象の最後の付与が取り上げられたあとにサインインを無効化し、セッションを終了します。KeycloakのSAMLフェデレーションと組み合わせることで、dopuskは一時的なManaged PostgreSQLアクセス向けのYandex Cloudアカウントも管理できます。また、**My access**には各保持者向けに、ホスト、TLS、データベース、`yc`コマンドを示すダイアログを開く**How to connect**ボタンが表示されます。Yandex Managed PostgreSQLでは、`yandex_mdb`システムでもパスワード方式を使えます。dopuskはクラスターユーザーを`dopusk_<lowercased login>`として作成し、生成したパスワードを依頼に応じてブラウザで一度だけ届けます（受け取り期限は5分）。アクセスが終了すると、そのパスワードを置き換えてサインインを無効化するため、利用者はYandex CloudアカウントもIAMバインディングも必要ありません。
- **SSH証明書** — `worker`だけで動作するEd25519 CAが、有効なホストグループの付与に対して短命のOpenSSHユーザー証明書を署名して発行します。
- **WireGuard / AmneziaWG** — スタンドアロンのゲートウェイエージェントによるピア管理。`.conf`ファイルとQRコードをメールで送るか、保持者がブラウザで一度だけ受け取って、`.conf`をダウンロードしたりQRコードを表示したりできます。
- **Google Workspace** — GoogleのOIDCサインインと、Directory API経由のスコープを限定したGoogle Groupsへの直接メンバーシップ。
- **Sentry** — 内部インテグレーション経由で組織ロールとチームメンバーシップを管理。メンバーの招待と、オフボーディング時の削除に対応。セルフホストのSentry 24.10以降、またはsentry.io。
- **コネクタキット** — さらなるシステムを追加するための拡張可能なインターフェース（`packages/connector-kit`）。

## 他の選択肢との比較

dopuskは、自社のツール全体で申請、期限付きの付与、再認定、オフボーディングを扱いたい中小規模のエンジニアリングチーム向けです。1つのイメージとPostgreSQLでセルフホストできます。他製品の情報は2026年12月時点の公式ページによるものです。訂正を歓迎します。

| 製品 | ライセンス | セルフホスト | 承認付きの申請 | 期限付き・自動取り上げ | 再認定 | オフボーディング |
|---|---|---|---|---|---|---|
| **dopusk**<br><sub>アクセスライフサイクル</sub> | Apache-2.0 | ✅ 1つのイメージ + PostgreSQL | ✅ | ✅ | ✅ | ✅ |
| midPoint<br><sub>オープンソースIGA</sub> | EUPL-1.2 | ✅ | ✅ | ✅ 有効期間で対応 | ✅ | ✅ |
| Teleport Community<br><sub>インフラアクセス</sub> | AGPL-3.0 ⚠️ 小規模企業向け無償バイナリ | ✅ | ⚠️ CLI、管理者が審査 | ➖ 記載なし | ❌ | ❌ SCIMなし |
| Teleport Enterprise<br><sub>インフラアクセス</sub> | 商用 | ✅ またはクラウド | ✅ | ✅ | ✅ | ✅ |
| Opal<br><sub>SaaSのアクセス管理</sub> | ➖ 記載なし | ✅ 要ライセンス、またはクラウド | ✅ | ✅ | ✅ | ✅ |
| C1 (ConductorOne)<br><sub>SaaSのアクセス管理</sub> | ➖ 記載なし、SDK Apache-2.0 | ⚠️ コネクタのみ | ✅ | ✅ | ✅ | ✅ |
| チケットやチャット<br><sub>手作業</sub> | — | — | ⚠️ メッセージで | ❌ 人の記憶頼み | ⚠️ 手作業 | ⚠️ チェックリストで |
| TerraformやGit + PRレビュー<br><sub>コードとして</sub> | — | ✅ | ⚠️ PRレビュー | ⚠️ 別途の定期変更 | ⚠️ Gitの履歴 | ⚠️ システムごとに変更 |

## アーキテクチャ

1つのコンテナイメージ、1つのPostgreSQLデータベース、1つのエントリポイント`dopusk <command>`：

| プロセス | 役割 |
|---|---|
| `dopusk api` | HTTP API、OIDCとGitHubのサインイン、Webパネルの配信 |
| `dopusk worker` | ジョブキュー、スケジュール、リコンサイル、通知、コネクタの呼び出し |
| `dopusk migrate` | マイグレーション、キューの初期化、最初の管理者の作成 |
| `dopusk admin` | 緊急時用のメンテナンスコマンド |

```
  browser ──HTTPS──> api ──SQL──> PostgreSQL <──SQL── worker ──> target systems (via connectors)
                      │                                 └──────> notifications (email, messenger)
                      └─sign-in──> IdP, GitHub (sign-in only)
```

- `api`と`worker`が通信するのは、データベースを通してだけです。
- 外部システムに接続してコネクタのシークレットを保持するのは`worker`だけです。データベースにはシークレットを保存しません。
- 状態変更、監査レコード、ジョブは1つのトランザクションで書き込まれます（pg-bossのトランザクショナルアウトボックス）。

詳細は[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)を参照してください。

匿名の利用統計は、管理者が初期設定ウィザードで送信を選択するまでオフのままです（[TELEMETRY.md](docs/TELEMETRY.md)（英語））。

## 技術スタック

| レイヤー | 選択 |
|---|---|
| ランタイム | Bun、TypeScript、Bun workspaces |
| API | Elysia + Eden Treaty、zod |
| データ | PostgreSQL、Kysely、pg-boss |
| 認証 | better-auth（OIDCとGitHub OAuth、adminプラグイン） |
| Web | React、Vite、TanStack Router / Query / Form / Table、Base UI、Tailwind CSS |
| オブザーバビリティ | LogTape、OpenTelemetry、Prometheusメトリクス |
| デリバリー | GHCRのコンテナイメージ、Helmチャート、Docker Compose |

バージョンの固定は[docs/STACK.md](docs/STACK.md)を参照してください。

## リリース状況

dopuskは中小規模のエンジニアリングチームでの本番利用に対応しており、すでに1つの環境が本番で稼働しています。dopuskはCalVer（`YYYY.M.MICRO`）で定期的にリリースしています。公開中のバージョンとリリースノートは[GitHub Releases](https://github.com/nottoad/dopusk/releases)にあります。

- **アップグレード。** リリースは飛ばしてもかまいません。`migrate`が未適用のデータベースマイグレーションをすべて順番に適用します。飛ばした各リリースのリリースノートを読み、アップグレードの前には毎回データベースをバックアップしてください（[Upgrade](docs/INSTALL.md#upgrade)）。
- **サポート。** 修正は、セキュリティ修正も含めて最新リリースにのみ入ります。
- **メンテナンス。** 1人のメンテナーがすべての変更をレビューし、マージします。

## クイックスタート

まずはブラウザで[ライブデモ](https://dopusk.dev/demo/)を試せます。架空のデータを使ったパネルで、インストールは不要、何も保存されません。[Open in Codespaces](https://codespaces.new/nottoad/dopusk?quickstart=1)から、サンプルデータ入りの最新リリースを実行できます。パネルが開いたら、[転送アドレスの説明](docs/INSTALL.md#try-it-in-github-codespaces)に従って、下記のサインインと申請の手順を試してください。

ローカル環境は、PostgreSQL、Keycloakのテスト用realm、Mailpit、GitLabのスタブ、`api`、`worker`をDocker Composeで起動します。以下の手順で、クローンから、dopuskによる申請・承認・付与までを一通り体験できます。

**始める前に**

- BunとDocker Compose（`docker compose version`）がインストール済みで、Dockerデーモンが起動していること。
- `127.0.0.1`の以下のポートが空いていること（ローカル環境は他のマシンには公開されません）。`3000`（パネル）、`8080`（Keycloak）、`8025`（Mailpit）、`1025`（SMTP）、`5432`（PostgreSQL）、`8089`（GitLabのスタブ）、`9464`（メトリクス）。使用中のポートがある場合は、対応する`DOPUSK_STAND_*_PORT`変数を設定してください（[一覧](deploy/compose/README.md#urls)）。
- プライベートウィンドウを開けるブラウザ。

```sh
git clone https://github.com/nottoad/dopusk.git && cd dopusk
bun install
bun run stand:up     # イメージをビルドし、サービスを起動してKeycloakを設定します。最後にURLとテストアカウントを出力します
bun run stand:seed   # サンプルのカタログ、システムオーナー、@example.comのサインアップルールを投入します
```

初回の`stand:up`はイメージをビルドするため、最も時間がかかります。`stand:seed`も必ず実行してください。実行するまで、サインインできるのは管理者だけです。

### 試してみる：`carol`がDev Teamのアクセスを取得する

すべてのテストアカウントのパスワードは`test-user-password`です。dopuskからサインアウトしてもKeycloakのセッションは残り、同じブラウザプロファイルのプライベートウィンドウは通常Cookieを共有するため、2つ目のウィンドウでも再び`carol`としてサインインしてしまいます。アカウントごとに別々のセッションを使ってください。別のブラウザか別のブラウザプロファイルを使うか、アカウントを切り替えるたびに<http://localhost:8080/realms/dopusk-test/protocol/openid-connect/logout>でKeycloakのセッションを終了します（サインアウトの確認が求められます）。以下のアドレスは既定のポートを使います。ポートを変更した場合は、`stand:up`が出力したアドレスを使ってください。

1. 1つ目のブラウザのプライベートウィンドウで<http://localhost:3000>を開き、**Sign in with SSO**を選んで`carol`としてサインインします。
2. **Catalog**を開き、*Dev Team*の行の**Request**をクリックします。期間を選び、申請理由を入力して、**Send request**をクリックします。
3. 2つ目のブラウザ（またはプロファイル）で、システムオーナーの`alice`としてサインインします。**Approvals**（*Awaiting me*）を開き、申請を承認します。
4. `carol`のウィンドウに戻って**My access**を開きます。`worker`の付与が完了すると、*Dev Team*が有効な項目として表示されます。この流れでdopuskが送信したメールは、<http://localhost:8025>のMailpitで確認できます。
5. Keycloakのコンソール<http://localhost:8080/admin/master/console/#/dopusk-test/groups>を開き、`admin`とパスワード`test-bootstrap-admin-password`でサインインします（これはローカル環境のKeycloak管理者であり、dopuskのアカウントではありません）。**dev-team** → **Members**に`carol`が並んでいます（最初は`/qa-team`だけに所属していました）。

ローカル環境は`bun run stand:down`で停止します。`bun run stand:reset`は、フィクスチャから環境を作り直します。ポート、アカウント、Mailpit、時刻の早送りについては[deploy/compose/README.md](deploy/compose/README.md)を参照してください。パネルの使い方は[ユーザーガイド](docs/ja/USER.md)にあります。

必要なものはBunとDockerです。デプロイについては、[docs/INSTALL.md](docs/INSTALL.md)（Kubernetes、Helmチャート）、[deploy/compose/minimal/README.md](deploy/compose/minimal/README.md)（1台のホストで動かすDocker Compose）、[deploy/compose/full/README.md](deploy/compose/full/README.md)（Keycloak、Mailpit、Prometheus、Grafanaを1台のホストにまとめたフルスタック。デモ用であり、本番用ではありません）を参照してください。

## ドキュメント

読者別の完全なドキュメント索引は、[docs/index.md](docs/index.md)（英語）と[docs/ja/index.md](docs/ja/index.md)（日本語の索引）にあります。日本語訳のないドキュメントには、以下「（英語）」と付記しています。

**利用と運用**

| ドキュメント | 対象 |
|---|---|
| [ユーザーガイド](docs/ja/USER.md) | アクセスの申請、延長、承認。マイアクセス。メンバー |
| [管理者ガイド](docs/ADMIN.md)（英語） | ロール、設定、カタログ、インポート、ドリフト、シークレットのローテーション |
| [Adoption](docs/ADOPTION.md)（英語） | Terraformの`removed`ブロック、インポート、`observe`から`enforce`への移行 |
| [インストールガイド](docs/INSTALL.md)（英語） | Kubernetes、Helmの値、シークレット、コネクタの検証。[1台のホストで動かすDocker Compose](deploy/compose/minimal/README.md)。[1台のホストにまとめたフルスタック](deploy/compose/full/README.md)（デモ） |
| [Runbooks](docs/runbooks/index.md)（英語） | 障害、コネクタの失敗、認証情報の漏洩、復元 |
| [ローカル環境](deploy/compose/README.md)（英語） | Docker Composeによるローカル環境、テストアカウント、時刻の早送り |

**開発**

| ドキュメント | 内容 |
|---|---|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md)（英語） | システムアーキテクチャ、データモデル、ステートマシン、信頼性、コネクタ、リスク |
| [adr/](docs/adr/)（英語） | アーキテクチャ決定記録（ADR） |
| [API.md](docs/API.md)（英語） | 正規のHTTPルート一覧とエラーレスポンスの形式 |
| [MCP.md](docs/MCP.md)（英語） | `/mcp` のMCPエンドポイント、スコープを限定した認証情報、ツール一覧 |
| [STACK.md](docs/STACK.md)（英語） | 技術スタックと固定バージョン |
| [TESTING.md](docs/TESTING.md)（英語） | テストの方針と、自動テストの最小範囲 |
| [UI.md](docs/UI.md)（英語） | Webパネルのトークン、サーフェス、コンポーネント、ページテンプレート、画面の挙動、グラフィック |
| [apps/site/](apps/site/README.md)（英語） | ランディングページ`dopusk.dev`。パネルのスタイルを使った、英語・ロシア語・簡体字中国語・日本語の静的ページ |
| [apps/telemetry/](apps/telemetry/README.md)（英語） | 利用統計の受信、保持、ローカルテスト、デプロイ |
| [WRITING.md](docs/WRITING.md)（英語） | UI文案のルール、テンプレート、理由カタログ、RU → EN用語表 |
| [GLOSSARY.md](docs/ja/GLOSSARY.md) | 日本語の規定用語集と表記規則 |
| [design/logo/](docs/design/logo/index.md)（英語） | dopuskのワードマークとロゴのアセット |

**ローカル環境を起動：**[クイックスタート](#クイックスタート) · **コントリビュート：**[CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md)

## コントリビュート

Issueとプルリクエストを歓迎します。メンテナーがすべての変更をレビューし、マージします。
質問やアイデアは[GitHub Discussions](https://github.com/nottoad/dopusk/discussions)へどうぞ。
まず[CONTRIBUTING.md](CONTRIBUTING.md)をお読みください。ルール、ローカルチェック、Conventional Commits、DCOの署名（`git commit -s`、CLAは不要）がまとまっています。開発環境の構築は[クイックスタート](#クイックスタート)に従ってください。
人間のコントリビューターとAIエージェントのためのルールは[AGENTS.md](AGENTS.md)にあります。

参加は[行動規範](CODE_OF_CONDUCT.md)に基づきます。セキュリティの脆弱性は、[SECURITY.md](SECURITY.md)の説明に従ってGitHubのプライベートな脆弱性報告から知らせてください。公開Issueでは開示しないでください。

[![Repobeats の分析：コミット、プルリクエスト、Issue、主なコントリビューター](https://repobeats.axiom.co/api/embed/d7613c73c35ed3085cf35b680bf7a6579d380e44.svg "Repobeats analytics image")](https://github.com/nottoad/dopusk/graphs/contributors)

## ライセンス

[Apache License 2.0](LICENSE)。

[//]: # (dopusk-en-source: 83a9673e1333a5e7d7b76fe611222ed2c9dcdb0ff4b16527d0b3885c2a4d48ae)
