export const notify = {
  // Channel notifications (docs/WRITING.md, section 3.3 and 4.2)
  "notify.term.perpetual": "無期限",
  "notify.term.until": "{date}まで",

  "notify.link.openRequest": "申請を開く",
  "notify.link.openMyAccess": "マイアクセスを開く",
  "notify.link.openDrift": "ドリフト項目を開く",
  "notify.link.openReconciliation": "リコンサイルを開く",
  "notify.link.openPerson": "メンバーカードを開く",
  "notify.link.openCatalog": "カタログを開く",
  "notify.link.openUsers": "ユーザーを開く",
  "notify.link.openSettings": "設定を開く",
  "notify.link.openSystems": "システムを開く",
  "notify.link.openSecretRunbook": "ローテーションガイドを開く",

  "notify.request.awaiting_approval.title": "承認待ちの申請：{resource}",
  "notify.request.awaiting_approval.body":
    "申請者：{person}、期間：{term}。承認ステップ：{total}回中{step}回目。",

  "notify.item.approved.title": "承認しました：{resource}",
  "notify.item.approved.body": "承認者：{person}、{date}。付与は自動的に始まります。",

  "notify.item.rejected.title": "却下しました：{resource}",
  "notify.item.rejected.body": "承認者：{person}、{date}。コメント：「{comment}」。",

  "notify.grant.active.title": "アクセスを付与しました：{resource}",
  "notify.grant.active.body": "対象者：{person}、期間：{term}。マイアクセスで確認できます。",

  "notify.grant.level_change_failed.title": "アクセスレベルを変更できませんでした：{resource}",
  "notify.grant.level_change_failed.body": "アクセスレベルは変更されません。{reason}。",
  "notify.item.cancelled_grant_revoked.title": "アクセスの変更をキャンセルしました：{resource}",
  "notify.item.cancelled_grant_revoked.body": "{reason}。",
  "notify.grant.failed.title": "アクセスを付与できませんでした：{resource}",
  "notify.grant.failed.body": "対象者：{person}、{date}：{reason}。{action}。",

  "notify.revoke.failed.title": "アクセスを取り上げられませんでした：{resource}",
  "notify.revoke.failed.body": "保持者：{person}、{date}：{reason}。{action}。",

  "notify.grant.expiry_reminder.title": "アクセスの期限まであと{days}です：{resource}",
  "notify.grant.expiry_reminder.body":
    "保持者：{person}、有効期限：{date}。アクセスがまだ必要な場合は延長してください。",

  "notify.grant.revoked.title": "アクセスを取り上げました：{resource}",
  "notify.grant.revoked.body":
    "保持者：{person}、{date}：{reason}。再びアクセスが必要な場合は、新しい申請を送信してください。",

  "notify.request.auto_cancelled.title": "申請をキャンセルしました：#{request}",
  "notify.request.auto_cancelled.body": "申請者：{person}、{date}：{reason}。{action}。",

  "notify.offboarding.completed.title": "オフボーディングが完了しました：{person}",
  "notify.offboarding.completed.body":
    "{date}に完了。取り上げたアクセス項目：{revokedCount}件、失敗：{failedCount}件。",

  "notify.drift.detected.title": "ドリフトを検出しました：{system}",
  "notify.drift.detected.body":
    "{date}の実行：過剰なアクセス：{extraCount}件、不足しているアクセス：{missingCount}件、グループ設定：{objectCount}件、アカウント：{accountCount}件。リコンサイルで項目を確認してください。",

  "notify.drift.extra_removed.title": "過剰なアクセスを削除しました：{resource}",
  "notify.drift.extra_removed.body":
    "{date}のリコンサイルで、{system}における{person}の過剰なアクセスを削除しました。",

  "notify.drift.regrant_failed.title": "アクセスを付与できませんでした：{resource}",
  "notify.drift.regrant_failed.body":
    "{date}のリコンサイル：{system}で{reason}。アクセスは有効なままですが、自動再試行は行われません。{action}。",

  "notify.drift.account_enabled.title": "アカウントを有効化しました：{person}",
  "notify.drift.account_enabled.body":
    "{date}のリコンサイルで、{system}のアカウントを有効化しました。",

  "notify.drift.account_disabled.title": "アカウントを無効化しました：{person}",
  "notify.drift.account_disabled.body":
    "{date}のリコンサイルで、{system}のアカウントを無効化しました。",

  "notify.drift.account_failed.title": "アカウント状態を更新できませんでした：{person}",
  "notify.drift.account_failed.body":
    "{date}のリコンサイル：{system}で{reason}。自動再試行は行われません。{action}。",

  "notify.secret.expiring.title": "シークレットの期限まであと{days}です：{system}",
  "notify.secret.expiring.body":
    "認証情報{credentialName}の有効期限は{date}です。期限前にローテーションしてください。",

  "notify.secret.rejected.title": "シークレットが受け付けられませんでした：{system}",
  "notify.secret.rejected.body":
    "{system}は{date}に{credentialName}を拒否しました。認証情報をローテーションして再試行してください。",

  "notify.vpn.device_created.title": "VPNデバイスを作成しました：{resource}",
  "notify.database_password.issued.title": "データベースのパスワードを発行しました：{system}",
  "notify.database_password.issued.body":
    "{date}に{username}のパスワードを発行しました。申請していない場合は管理者に連絡してください。",
  "notify.vpn.device_created.body":
    "{date}にデバイス「{deviceName}」が追加されました。心当たりがない場合は、マイアクセスで取り上げてください。",

  "notify.vpn.profile_failed.title": "VPNプロファイルを送信できませんでした：{resource}",
  "notify.vpn.profile_failed.body": "{date}の配信に失敗しました：{reason}。{action}。",

  "notify.role.granted.title": "管理者ロールを付与しました：{person}",
  "notify.role.granted.body":
    "{date}に{actor}が付与しました。ロールに有効期限はありません。ユーザーとロールで確認してください。",

  "notify.role.removed.title": "管理者ロールを削除しました：{person}",
  "notify.role.removed.body":
    "{date}に{actor}が削除しました。心当たりがない場合はユーザーとロールで確認してください。",

  "notify.role.first_admin.title": "最初の管理者を作成しました：{person}",
  "notify.role.first_admin.body":
    "{date}に初期設定で作成しました。特権申請に承認者がいるように、2人目の管理者を追加してください。",

  "notify.cli.role_changed.title": "CLIでロールを変更しました：{person}",
  "notify.cli.role_changed.body":
    "{date}にロールを{role}に設定しました。ユーザーとロールで確認してください。",

  "notify.cli.person_reactivated.title": "CLIでメンバーを再有効化しました：{person}",
  "notify.cli.person_reactivated.body":
    "{date}に再有効化しました。付与は復元されていません。dopuskは自分が無効化したアカウントを可能な範囲で有効化します。それ以外のシステムでは、runbookに従って有効化してください。",

  "notify.account.linked.title": "アカウントをメンバーに紐付けました：{person}",
  "notify.account.linked.body": "{actor}が{date}に{system}のアカウント{account}を紐付けました。",

  "notify.account.failed.title": "アカウントを作成できませんでした：{person}",
  "notify.account.failed.body": "{date}の{system}でのオンボーディング：{reason}。{action}。",

  "notify.drift.accepted.title": "ドリフトを受け入れました：{resource}",
  "notify.drift.accepted.body":
    "{actor}が{date}に{person}の過剰なアクセスを受け入れました。インポート済みの付与記録が作成されました。",

  "notify.entitlement.apply_failed.title": "リソースを適用できませんでした：{resource}",
  "notify.entitlement.apply_failed.body": "システム{system}、{date}：{reason}。{action}。",

  "notify.entitlement.roles_changed.title": "グループのロールを変更しました：{resource}",
  "notify.entitlement.roles_changed.body":
    "{actor}が{date}に{system}のロールを更新しました。変更は自動的に適用されます。",

  "notify.settings.changed.title": "設定を変更しました：{actor}",
  "notify.settings.changed.body":
    "{date}に管理ルールを更新しました（変更点：{count}件）。設定ページで確認してください。",

  "notify.request.for_recipient.title": "あなたのためにアクセスが申請されました：{resource}",
  "notify.request.for_recipient.body":
    "申請者：{person}、期間：{term}、{date}。二人ともこの申請は承認できません。",

  "notify.item.cancelled_by_requester.title": "項目をキャンセルしました：{resource}",
  "notify.item.cancelled_by_requester.body":
    "申請#{request}は{date}に{person}がキャンセルしました。",

  "notify.item.cancelled_retired.title": "項目をキャンセルしました：{resource}",
  "notify.item.cancelled_retired.body":
    "アクセスは{date}に廃止され、申請できなくなりました。申請#{request}の他の項目は通常どおり続行されます。",

  "notify.extension.cancelled_retired.title": "延長申請をキャンセルしました：{resource}",
  "notify.extension.cancelled_retired.body":
    "アクセスは{date}に廃止されました。現在のアクセスは{expires}まで残りますが、延長はできません。",

  "notify.extension.cancelled_grant_revoked.title": "延長申請をキャンセルしました：{resource}",
  "notify.extension.cancelled_grant_revoked.body": "申請#{request}（{date}）：{reason}。{action}。",

  "notify.request.submitted.title": "申請を送信しました：#{request}",
  "notify.request.submitted.body":
    "対象者：{person}、{date}。アクセス：{resources}。各項目が決定されるたびにメールが届きます。",

  "notify.email.footer":
    "このメールは自動送信です。dopuskの申請に関係しているか、アクセスを保持している方にお送りしています。返信は不要です。",
} as const;
