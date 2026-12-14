export const serviceIdentities = {
  // サービスIDとエージェントキー
  "serviceIdentities.title": "マイサービスID",
  "serviceIdentities.lead":
    "パイプライン、ボット、スクリプト向けにあなたが所有する非人間IDです。通常のアクセスと同様に申請・承認されます。",
  "serviceIdentities.leadDisabled":
    "設定でサービスIDの新規作成はオフになっています。既存のサービスIDの確認と廃止は引き続き行えます。",
  "serviceIdentities.summary.unit": "有効",
  "serviceIdentities.summary.active": "有効",
  "serviceIdentities.summary.retired": "廃止済み",
  "serviceIdentities.createAction": "サービスIDを作成",
  "serviceIdentities.colIdentity": "サービスID",
  "serviceIdentities.colLogin": "ログイン名",
  "serviceIdentities.colPurpose": "用途",
  "serviceIdentities.colStatus": "ステータス",
  "serviceIdentities.colActions": "操作",
  "serviceIdentities.statusActive": "有効",
  "serviceIdentities.statusRetired": "廃止済み",
  "serviceIdentities.emptyTitle": "サービスIDはまだありません",
  "serviceIdentities.emptyBody":
    "CIジョブ、ボット、スクリプトのアクセスを申請するにはサービスIDを作成してください。",
  "serviceIdentities.emptyDisabledBody": "設定でサービスIDの作成はオフになっています。",
  "serviceIdentities.footerCount": "表示中のサービスID：{count}",
  "serviceIdentities.footerNote": "廃止されたサービスIDも履歴のために表示されます。",
  "serviceIdentities.disabledTitle": "サービスIDはオフになっています",
  "serviceIdentities.disabledBody": "管理者が設定でサービスIDを有効にできます。",

  "serviceIdentities.create.title": "サービスIDを作成",
  "serviceIdentities.create.description":
    "新しいサービスIDはアクセスなしで作成されます。カタログからアクセスを申請してください。",
  "serviceIdentities.create.nameLabel": "名前",
  "serviceIdentities.create.namePlaceholder": "リリースパイプラインボット",
  "serviceIdentities.create.loginLabel": "ログイン名",
  "serviceIdentities.create.loginPlaceholder": "svc-release-bot",
  "serviceIdentities.create.loginHint":
    "英数字、ドット、アンダースコア、ハイフンのみ使用できます。重複不可。",
  "serviceIdentities.create.purposeLabel": "用途",
  "serviceIdentities.create.purposePlaceholder": "CIからリリース成果物をデプロイ",
  "serviceIdentities.create.purposeHint":
    "このIDを利用する対象と目的を記入してください（最大500文字）。",
  "serviceIdentities.create.nameRequired": "名前を入力してください",
  "serviceIdentities.create.loginRequired": "ログイン名を入力してください",
  "serviceIdentities.create.loginInvalid":
    "英数字、ドット、アンダースコア、ハイフンのみを使用してください",
  "serviceIdentities.create.purposeRequired": "用途を入力してください",
  "serviceIdentities.create.confirm": "作成",
  "serviceIdentities.create.busy": "作成中…",
  "serviceIdentities.create.toast": "サービスIDを作成しました · {name}",

  "serviceIdentities.retire.action": "廃止",
  "serviceIdentities.retire.title": "{name}を廃止しますか？",
  "serviceIdentities.retire.description":
    "このサービスIDは無効化され、有効なアクセスはすべて取り消されます。",
  "serviceIdentities.retire.justificationLabel": "理由（任意）",
  "serviceIdentities.retire.justificationPlaceholder": "別ワークフローへの移行完了",
  "serviceIdentities.retire.confirm": "廃止",
  "serviceIdentities.retire.busy": "廃止中…",
  "serviceIdentities.retire.toast": "サービスIDを廃止しました · {name}",

  "serviceIdentities.owner.changeAction": "オーナーを変更",
  "serviceIdentities.owner.assignAction": "オーナーを割り当て",
  "serviceIdentities.owner.title": "{name}のオーナーを変更",
  "serviceIdentities.owner.assignTitle": "{name}にオーナーを割り当て",
  "serviceIdentities.owner.description":
    "このサービスIDのオーナーとなる有効な従業員またはゲストを選択してください。",
  "serviceIdentities.owner.searchLabel": "新しいオーナー",
  "serviceIdentities.owner.searchPlaceholder": "名前またはログイン名",
  "serviceIdentities.owner.searchHint":
    "有効な従業員・ゲストを検索するには2文字以上入力してください。",
  "serviceIdentities.owner.searchEmpty": "該当するメンバーが見つかりません。",
  "serviceIdentities.owner.selected": "選択されたオーナー",
  "serviceIdentities.owner.required": "新しいオーナーを選択してください",
  "serviceIdentities.owner.confirm": "オーナーを保存",
  "serviceIdentities.owner.busy": "保存中…",
  "serviceIdentities.owner.toast": "オーナーを更新しました · {name}",

  "serviceIdentities.agents.title": "エージェントキー",
  "serviceIdentities.agents.subtitle": "あなたの代理で動作するMCPエージェント用キー",
  "serviceIdentities.agents.issueAction": "キーを発行",
  "serviceIdentities.agents.disabledNote":
    "設定でエージェントアクセスはオフになっています。既存のキーは動作しませんが、失効させることはできます。",
  "serviceIdentities.agents.emptyTitle": "エージェントキーはありません",
  "serviceIdentities.agents.emptyBody":
    "キーを発行すると、選択したスコープでMCPエージェントが動作できます。",
  "serviceIdentities.agents.unlabeled": "ラベルなしのキー",
  "serviceIdentities.agents.created": "発行日時：{date}",
  "serviceIdentities.agents.expires": "有効期限：{date}",
  "serviceIdentities.agents.revokedAt": "失効日時：{date}",
  "serviceIdentities.agents.statusActive": "有効",
  "serviceIdentities.agents.statusExpired": "期限切れ",
  "serviceIdentities.agents.statusRevoked": "失効済み",
  "serviceIdentities.agents.revokeAction": "失効",
  "serviceIdentities.agents.revokeConfirmTitle": "このエージェントキーを失効させますか？",
  "serviceIdentities.agents.revokeConfirmBody":
    "{label}を使用しているエージェントは直ちにアクセスを失います。",
  "serviceIdentities.agents.revokeBusy": "失効中…",
  "serviceIdentities.agents.revokedToast": "エージェントキーを失効させました",
  "serviceIdentities.agents.scope.read": "付与とカタログの読み取り（mcp:read）",
  "serviceIdentities.agents.scope.request": "アクセス申請の送信（mcp:request）",
  "serviceIdentities.agents.scope.approve": "標準承認の決定（mcp:approve）",
  "serviceIdentities.agents.scope.drift": "ドリフトの閲覧と解決（mcp:drift）",
  "serviceIdentities.agents.scope.offboard":
    "メンバーのオフボーディングの確認と実行（mcp:offboard）",
  "serviceIdentities.agents.issue.title": "エージェントキーを発行",
  "serviceIdentities.agents.issue.description":
    "キーは発行後に一度だけ表示されます。安全に保管してください。",
  "serviceIdentities.agents.issue.labelField": "ラベル（任意）",
  "serviceIdentities.agents.issue.labelPlaceholder": "ローカルIDEアシスタント",
  "serviceIdentities.agents.issue.labelHint": "このキーを識別するための最大64文字のラベルです。",
  "serviceIdentities.agents.issue.scopesLabel": "スコープ",
  "serviceIdentities.agents.issue.scopesRequired": "スコープを1つ以上選択してください",
  "serviceIdentities.agents.issue.ttlLabel": "有効期間（日）",
  "serviceIdentities.agents.issue.ttlHint": "1〜90日。",
  "serviceIdentities.agents.issue.ttlInvalid": "1〜90の整数を入力してください",
  "serviceIdentities.agents.issue.confirm": "キーを発行",
  "serviceIdentities.agents.issue.busy": "発行中…",
  "serviceIdentities.agents.reveal.title": "エージェントキーを保存",
  "serviceIdentities.agents.reveal.warning":
    "このキーは一度だけ表示されます。閉じる前にコピーしてください。",
  "serviceIdentities.agents.reveal.copy": "キーをコピー",
  "serviceIdentities.agents.reveal.copied": "コピーしました",
  "serviceIdentities.agents.reveal.done": "完了",

  "serviceIdentities.credentials.title": "アクセストークン",
  "serviceIdentities.credentials.colResource": "リソース",
  "serviceIdentities.credentials.colTokenId": "トークンID",
  "serviceIdentities.credentials.colExpires": "有効期限",
  "serviceIdentities.credentials.colStatus": "状態",
  "serviceIdentities.credentials.statusActive": "有効",
  "serviceIdentities.credentials.statusRevoked": "失効済み",
  "serviceIdentities.credentials.deliveredAt": "受け取り日時：{date}",
  "serviceIdentities.credentials.notPickedUp": "未受け取り",
  "serviceIdentities.credentials.issueAction": "トークンを発行",
  "serviceIdentities.credentials.issue.title": "アクセストークンを発行",
  "serviceIdentities.credentials.issue.description":
    "{resource}（{system}）のアクセストークンをローテーションし、一度だけ受け取ります。",
  "serviceIdentities.credentials.issue.rotationWarning":
    "新しいトークンを発行すると、対象システム上の以前のトークンは直ちに失効します。古いトークンを使用している処理はすぐに停止します。",
  "serviceIdentities.credentials.issue.unsupportedBrowser":
    "このブラウザーは封印されたトークンの受け取り（ML-KEM-768）に対応していません。最新のブラウザーでdopuskを開いてください。",
  "serviceIdentities.credentials.issue.confirm": "トークンを発行",
  "serviceIdentities.credentials.issue.busy": "発行中…",
  "serviceIdentities.credentials.issue.error":
    "アクセストークンを発行できませんでした。もう一度お試しください。",
  "serviceIdentities.credentials.issue.pickupError":
    "トークンはローテーションされましたが、受け取りに失敗したか期限切れになりました。もう一度発行してください。",
  "serviceIdentities.credentials.reveal.title": "アクセストークンを保存",
  "serviceIdentities.credentials.reveal.warning":
    "このトークンは一度だけ表示され、dopuskには保存されません。閉じる前にコピーしてください。",
  "serviceIdentities.credentials.reveal.copy": "トークンをコピー",
  "serviceIdentities.credentials.reveal.copied": "コピーしました",
  "serviceIdentities.credentials.reveal.copiedToast": "トークンをコピーしました",
  "serviceIdentities.credentials.reveal.done": "完了",
} as const;
