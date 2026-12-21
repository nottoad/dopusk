export const reason = {
  "reason.auth.last_group_owner":
    "トップレベルグループの唯一のオーナーです。先に GitLab で別のオーナーを追加してください",
  "reason.auth.yandex_mdb_iam_subject_missing":
    "保持者に有効なIAMサブジェクトIDがありません。サインインシステムで設定し、スナップショットを更新してから再試行してください",
  "reason.auth.yandex_mdb_iam_subject_conflict":
    "保持者のIAMサブジェクトIDが紐付け済みのクラスターアカウントと一致しないか、サインインシステムのスナップショットで別のアカウントに同じIDが設定されています。IAMサブジェクトIDの所有者とクラスターの同名ユーザーを確認し、古いアカウントを移行してから再試行してください",
  "reason.connector.last_group_owner": "トップレベルグループの唯一のオーナーです",
  "reason.connector.last_group_owner.action":
    "GitLab で別のオーナーを追加してスナップショットを更新し、再試行してください",
  "reason.auth.archive_not_allowed": "申請者、対象者、管理者のみアーカイブできます",
  "reason.auth.not_archivable": "この申請はアーカイブできません",
  "reason.approval.no_other_owner": "決定できる他のリソースオーナーがいません",
  "reason.approval.owner_request_auto_approved": "自動承認：オーナーによる申請",
  // Section 4 reason catalog (docs/WRITING.md)
  "reason.cancel.author_cancelled": "申請者によるキャンセル",
  "reason.cancel.retired": "アクセスの廃止",
  "reason.cancel.auto_cancel_timeout": "{days}間決定がありませんでした",
  "reason.cancel.auto_cancel_timeout.action": "申請をもう一度送信してください",
  "reason.cancel.offboarding": "メンバーのオフボーディング",
  "reason.cancel.term_passed": "申請された有効期限が過ぎました",
  "reason.cancel.term_passed.action": "新しい有効期限で申請を送信してください",
  "reason.cancel.already_granted": "アクセスが既に付与済み",
  "reason.cancel.grant_revoked": "アクセスが既に取り上げ済み",
  "reason.cancel.grant_revoked.action": "アクセスを再度申請してください",
  "reason.cancel.bundle_closed": "アクセスパッケージの申請が終了",

  "reason.retire.retired": "アクセスの廃止",
  "reason.retire.retired.full":
    "項目をキャンセルしました：「{resource}」は{date}に廃止されました。申請はできなくなりました。",
  "reason.retire.retired.status": "廃止済み · {date}",
  "reason.retire.retired.cart": "アクセスは廃止済み · 削除",

  "reason.hierarchy.no_match": "命名パターンに一致しませんでした",
  "reason.hierarchy.unknown_role": "ロールが辞書に登録されていません",
  "reason.hierarchy.has_levels": "この項目のアクセスレベルはシステムから提供されます",
  "reason.hierarchy.no_naming": "名前の一致判定を利用できません",
  "reason.hierarchy.app_and_role_required":
    "アプリケーション部分とロール部分をそれぞれ1回ずつ使用してください",
  "reason.hierarchy.part_repeated": "各部分は最大1回まで使用してください",
  "reason.hierarchy.unknown_part": "サポートされている部分のみ使用してください",
  "reason.hierarchy.parts_need_separator": "部分の間に区切り文字を入れてください",
  "reason.hierarchy.empty_segment": "スラッシュの間にテキストまたは部分を入れてください",
  "reason.hierarchy.invalid_literal": "パターンから制御文字を削除してください",
  "reason.hierarchy.too_short": "3文字以上にしてください",
  "reason.hierarchy.too_long": "64文字以内にしてください",
  "reason.hierarchy.too_few": "必須の値を追加してください",
  "reason.hierarchy.too_many": "値をいくつか削除してください",
  "reason.hierarchy.duplicate": "この値はすでに登録されています",
  "reason.hierarchy.invalid_word": "1〜32文字の英数字を使用してください",
  "reason.hierarchy.unknown_system": "システムが構成に登録されていません",

  "reason.revoke.expired": "期限切れ",
  "reason.revoke.manual": "手動での取り上げ",
  "reason.revoke.given_up": "保持者による返却",
  "reason.revoke.given_up.self": "あなたが返却しました",
  "reason.revoke.offboarding": "メンバーのオフボーディング",

  "reason.connector.account_missing": "システムにアカウントがありません",
  "reason.connector.account_missing.action":
    "アカウントを作成するか既存のアカウントを紐付けてから、再試行してください",
  "reason.connector.group_missing": "システムにグループが見つかりません",
  "reason.connector.group_missing.action": "カタログのリソースを修正してから再試行してください",
  "reason.connector.role_missing": "システムにロールまたはクライアントが見つかりません",
  "reason.connector.role_missing.action":
    "カタログのリソースのロールを修正してから再試行してください",
  "reason.connector.level_not_allowed": "レベルが許可された範囲外です",
  "reason.connector.level_not_allowed.action":
    "カタログ項目のレベル範囲を確認してから再試行してください",
  "reason.connector.system_denied": "システムが操作を拒否しました",
  "reason.connector.system_denied.action":
    "サービスアカウントの権限を確認してから再試行してください",
  "reason.connector.protected_account": "アカウントが保護されています",
  "reason.connector.unmanaged_access": "アクセスはdopuskの外でも付与されています",
  "reason.connector.unmanaged_access.action": "システムでアクセスを削除してから再試行してください",
  "reason.connector.email_missing": "メンバーにメールアドレスがありません",
  "reason.connector.email_missing.action":
    "メンバーのメールアドレスを追加してから再試行してください",
  "reason.connector.email_mismatch":
    "このログイン名のアカウントには別のメールアドレスが設定されています",
  "reason.connector.email_mismatch.action": "ログイン名とメールアドレスを確認してください",
  "reason.connector.mail_not_configured": "サインイン用のシステムでメールが設定されていません",
  "reason.connector.mail_not_configured.action": "メール送信を設定してから再試行してください",
  "reason.connector.account_ldap_blocked": "アカウントがLDAPでブロックされています",
  "reason.connector.account_ldap_blocked.action":
    "ディレクトリでブロックを解除してから再試行してください",
  "reason.connector.account_banned": "アカウントはシステムで利用停止されています",
  "reason.connector.account_banned.action": "システムで利用停止を解除してから再試行してください",
  "reason.connector.smtp_unavailable": "SMTPリレーを利用できません",
  "reason.connector.smtp_rejected": "SMTPリレーがメールを拒否しました",
  "reason.connector.smtp_auth_failed": "SMTPリレーが認証情報を拒否しました",
  "reason.connector.smtp_not_configured": "SMTP送信が無効か、設定に誤りがあります",
  "reason.connector.recipient_unavailable": "受信者に有効なメールアドレスがありません",
  "reason.connector.vpn_endpoint_unknown": "VPNエンドポイントが存在しないか不完全です",
  "reason.connector.vpn_address_pool_exhausted": "VPNアドレスプールに空きアドレスがありません",
  "reason.connector.vpn_device_limit": "VPNデバイスが多すぎます",
  "reason.connector.vpn_key_in_use": "VPN公開鍵は既に使用されています",
  "reason.connector.vpn_account_unsupported": "このVPNアカウントはOpenVPNに使用できません",
  "reason.connector.vpn_account_unsupported.action":
    "英字または数字で始まる1〜44文字の英数字・ドット・ハイフン・アンダースコアを使用してから、再試行してください",
  "reason.connector.yandex_mdb_connection_budget_exceeded": "接続上限に空きがありません",
  "reason.connector.yandex_mdb_connection_budget_exceeded.action":
    "ユーザーの接続上限の合計とmax_connectionsを確認し、予約した接続を解放するかconnLimitを下げてから再試行してください",
  "reason.connector.yandex_mdb_iam_subject_missing": "IAMサブジェクトIDがありません",
  "reason.connector.yandex_mdb_iam_subject_missing.action":
    "サインインシステムで対象者のIAMサブジェクトIDを設定するか、フェデレーションを使う場合は代わりに対象者のアカウントを有効にし、スナップショットを更新してから再試行してください",
  "reason.connector.yandex_mdb_iam_subject_conflict": "IAMサブジェクトIDが競合しています",
  "reason.connector.yandex_mdb_iam_subject_conflict.action":
    "IAMサブジェクトIDの所有者とクラスターの同名ユーザーを確認し、古いアカウントを移行してから再試行してください",
  "reason.connector.yandex_mdb_user_conflict": "クラスターのユーザーの所有者を確認できません",
  "reason.connector.yandex_mdb_user_conflict.action":
    "クラスター管理者にユーザーの確認を依頼してから再試行してください",
  "reason.connector.yandex_mdb_auth_method_mismatch":
    "クラスターのユーザーのサインイン方法が異なります",
  "reason.connector.yandex_mdb_auth_method_mismatch.action":
    "対象者を該当するサインイン方法のシステムに移行してください",
  "reason.connector.yandex_mdb_user_name_invalid":
    "ログイン名をクラスターのユーザー名に使用できません",
  "reason.connector.yandex_mdb_user_name_invalid.action":
    "英字、数字、ドット、ハイフン、アンダースコア、@を使った56文字以内のログイン名を設定してから再試行してください",
  "reason.connector.system_unavailable": "システムを利用できません",
  "reason.connector.system_unavailable.action": "しばらくしてから再試行してください",
  "reason.connector.ssh_grant_inactive": "選択したSSHアクセスは有効ではなくなりました",
  "reason.connector.ssh_grant_inactive.action": "有効なSSHアクセスを選んでもう一度お試しください",
  "reason.connector.ssh_key_unsupported": "このSSH公開鍵は使用できません",
  "reason.connector.ssh_key_unsupported.action":
    "サポートされているSSH公開鍵を選んでもう一度お試しください",
  "reason.connector.ssh_ca_algorithm_unavailable": "SSH CAの署名アルゴリズムを利用できません",
  "reason.connector.ssh_ca_algorithm_unavailable.action": "SSH CAの構成を確認してください",
  "reason.connector.credential_inactive": "アクセストークンはシステムで有効ではなくなりました",
  "reason.connector.service_credential_exists":
    "このサービスIDにはこのシステムで有効なアクセストークンが既にあります",
  "reason.connector.owner_changed":
    "トークンのローテーション前にサービスIDのオーナーが変更されました",
  "reason.connector.unknown": "原因は特定できていません",
  "reason.connector.unknown.action": "詳細は監査ログを確認してください",
  "reason.check.invalidResult": "接続確認の結果を読み取れませんでした",
  "reason.check.missingPermissions": "権限が不足しています（{details}）",
  "reason.checkPermission.authentication": "サービスアカウントの有効な認証情報",
  "reason.checkPermission.api": "トークンのAPIスコープ",
  "reason.checkPermission.admin_mode": "トークンのAdmin Modeスコープ",
  "reason.checkPermission.admin": "トークンアカウントの管理者権限",
  "reason.checkPermission.realm_view": "realm設定の閲覧",
  "reason.checkPermission.groups_view": "グループの閲覧",
  "reason.checkPermission.groups_view_members": "グループメンバーの閲覧",
  "reason.checkPermission.groups_manage_memberships": "グループメンバーの管理",
  "reason.checkPermission.roles_view": "ロールの閲覧",
  "reason.checkPermission.roles_bind": "ロールの割り当て",
  "reason.checkPermission.clients_view": "クライアントの閲覧",
  "reason.checkPermission.delegated_admin": "カスタムロールを持つ専用の管理者アカウントの使用",
  "reason.checkPermission.users_view": "ユーザーの閲覧",
  "reason.checkPermission.postgres_create_role":
    "CREATEROLEを持ちSUPERUSERでない専用のPostgreSQLロール",
  "reason.checkPermission.postgres_signal_backend": "pg_signal_backendの継承されたメンバーシップ",
  "reason.checkPermission.postgres_sql_role_management": "PostgreSQLでのSQLによるロール管理",
  "reason.checkPermission.postgres_group_role":
    "設定済みグループすべてに対する、既存の非特権NOLOGINロール",
  "reason.checkPermission.postgres_role_admin_option":
    "設定済みのPostgreSQLグループロールすべてに対するADMIN OPTION",
  "reason.checkPermission.postgres_role_isolation":
    "設定済みのPostgreSQLグループロールすべてに対するINHERIT FALSEとSET FALSE",
  "reason.checkPermission.policy_view": "ネットワークポリシーの閲覧",
  "reason.checkPermission.policy_manage": "ネットワークポリシーの編集",
  "reason.checkPermission.users_manage": "ユーザーの管理",
  "reason.checkPermission.users_map_roles": "ユーザーのロールマッピングの管理",
  "reason.checkWarning.server_error": "システムがリクエストを処理しませんでした",
  "reason.checkWarning.response_forbidden":
    "システムがサービスアカウントのリクエストを拒否しました",
  "reason.checkWarning.unexpected_response": "システムが予期しない応答を返しました",
  "reason.checkWarning.credentials_rejected":
    "システムがサービスアカウントの認証情報を受け付けませんでした",
  "reason.checkWarning.no_response": "システムが応答しませんでした",
  "reason.checkWarning.realm_not_found": "サインイン用のシステムにrealmが見つかりませんでした",
  "reason.checkWarning.version_unsupported":
    "システムのバージョンがサポート対象の最低バージョン未満です",
  "reason.checkWarning.fine_grained_permissions_disabled":
    "サインイン用のシステムで細分化された管理者権限が無効です",
  "reason.checkWarning.admin_permissions_disabled": "realmで管理者権限が有効になっていません",
  "reason.checkWarning.delegated_admin_unsafe":
    "Super Admin権限のない委任アカウントを使用してください",
  "reason.checkWarning.nested_groups": "間接メンバーを持つグループがあります",
  "reason.checkWarning.permissions_excessive": "サービスアカウントに必要以上の権限があります",
  "reason.checkWarning.level_roles_missing": "一部のレベルロールがシステムにありません",
  "reason.checkWarning.postgres_provider_connector_required":
    "Yandex Managed PostgreSQLにはプロバイダーのコネクタが必要です",
  "reason.checkWarning.postgres_role_writable":
    "設定済みのPostgreSQLロールの一部に、このデータベースへの書き込み権限があります",
  "reason.checkWarning.policy_read_only": "ネットワークポリシーは読み取り専用です",
  "reason.checkWarning.policy_externally_managed": "ネットワークポリシーは外部で管理されています",
  "reason.checkWarning.policy_group_missing":
    "設定済みグループの一部がネットワークポリシーにありません",
  "reason.checkWarning.vpn_endpoint_missing":
    "設定済みのVPNエンドポイントが存在しないか、別のプロトコルを使用しています",
  "reason.checkWarning.vpn_endpoint_read_only": "VPNエンドポイントが読み取り専用モードです",
  "reason.checkWarning.vpn_revocation_dir_missing": "OpenVPNの失効ディレクトリがありません",
  "reason.checkWarning.vpn_management_unavailable": "OpenVPNの管理ソケットを利用できません",
  "reason.checkWarning.vpn_agent_version_mismatch":
    "VPNゲートウェイエージェントのバージョンがサポート対象のリリースと異なります",
  "reason.checkWarning.token_details_unavailable": "システムがトークンの詳細を公開していません",

  "reason.drift.extra": "過剰なアクセス",
  "reason.drift.missing": "不足しているアクセス",
  "reason.drift.object": "グループ設定",
  "reason.drift.account": "アカウント状態",
  "reason.drift.level_differs": "レベルは{actual}、期待値は{expected}",
  "reason.drift.roles_differ": "ロールがカタログと一致しません。不足：{missing}。過剰：{extra}。",
  "reason.drift.account_missing": "システムにアカウントがありません",
  "reason.drift.group_missing": "システムにグループが見つかりません",
  "reason.drift.will_remove": "次回の実行で削除されます",
  "reason.drift.will_grant": "次回の実行で付与されます",
  "reason.drift.will_restore": "次回の実行で復元されます",
  "reason.drift.reconcile_enforced": "リコンサイルにより削除",
  "reason.drift.reconcile_regranted": "再付与",
  "reason.drift.settings_restored": "グループをカタログの設定に復元",
  "reason.drift.level_restored": "レベルを{expected}に復元",
  "reason.drift.accepted": "受け入れ：インポート済みの付与記録を作成しました",
  "reason.drift.level_accepted": "受け入れ：アクセスレベルを{level}に設定しました",
  "reason.drift.disappeared": "自然解消",

  "reason.auth.person_disabled": "アカウントは無効化されています。管理者にお問い合わせください。",
  "reason.auth.sign_in_blocked": "サインインはブロックされています。管理者にお問い合わせください。",
  "reason.auth.registration_closed":
    "サインインは登録済みの従業員のみ可能です。管理者にお問い合わせください。",
  "reason.auth.domain_not_allowed":
    "メールアドレスが許可されたドメインのものではないか、確認されていません。",
  "reason.auth.account_not_linked":
    "サインインアカウントがプロフィールに紐付けられていません。管理者にお問い合わせください。",
  "reason.auth.membership_required":
    "サインインアカウントに必要なメンバーシップがありません。管理者にお問い合わせください。",
  "reason.auth.login_link_invalid":
    "このサインインリンクは期限切れか、既に使用されています。サーバーのCLIで新しいリンクを発行してください。",
  "reason.auth.rate_limited": "試行回数が多すぎます。1分ほど待ってからもう一度お試しください。",
  "reason.auth.own_request": "自分の申請は承認も却下もできません。別の承認者が決定します",
  "reason.auth.own_role": "自分のロールは変更できません",
  "reason.auth.last_admin": "管理者が1人しかいません。2人目を追加してください",
  "reason.auth.own_account": "自分自身のアカウントです。別の管理者が決定します",
  "reason.auth.author_only": "キャンセルできるのは申請者だけです",
  "reason.auth.already_decided": "{person}が決定済みです",
  "reason.auth.stale_revision":
    "別の管理者がこのレコードを変更しました。再読み込みして、もう一度編集してください。",
  "reason.auth.visibility": "アクセスできません：公開範囲の設定により非表示です",
  "reason.auth.admin_required": "管理者のみ利用できます",
  "reason.auth.owner_required": "リソースのオーナーのみ利用できます",
  "reason.auth.owner_or_admin_required": "リソースのオーナーと管理者のみ利用できます",
  "reason.auth.session_required": "メンバーのセッションでのみ利用できます",
  "reason.auth.current_session": "現在のセッションを終了するにはサインアウトを使用してください",
  "reason.auth.session_user_changed":
    "別のユーザーがサインインしました。ページを再読み込みしてください。",
  "reason.auth.previous_step_approver":
    "あなたは前のステップを決定済みです。別の承認者が決定します",
  "reason.auth.not_eligible": "この項目は他の承認者が決定します",
  "reason.auth.holder_only": "アクセスを延長できるのは保持者だけです",
  "reason.auth.vpn_download_holder_only":
    "プロファイルをダウンロードできるのはVPN付与の保持者だけです",
  "reason.auth.revoke_not_allowed":
    "このアクセスを取り上げられるのは、保持者、オーナー、管理者だけです",
  "reason.auth.give_up_only": "自分のアクセスは「アクセスを返却」でのみ取り上げられます",
  "reason.auth.request_for_others_off": "他の人のための申請は設定でオフになっています",
  "reason.auth.request_for_others_closed":
    "申請が関係者にのみ公開されている間、アクセスを申請できるのは自分のためだけです",
  "reason.auth.task_requester_only": "状態を確認できるのは、管理者または操作を開始した人だけです",
  "reason.auth.item_not_pending": "この項目は決定待ちではなくなりました",
  "reason.auth.no_pending_step": "この項目の承認ステップはすでにクローズされています",
  "reason.auth.snapshot_missing":
    "システムのスナップショットがまだありません。再取得してから再試行してください",
  "reason.auth.external_object_taken": "このオブジェクトは別のアクセス項目で使用されています",
  "reason.auth.nested_groups": "このグループには間接メンバーがいます。observeを選択してください。",
  "reason.auth.managed_by_leads":
    "このアクセスはリードが管理しています。observeまたはoffを選択してください。",
  "reason.auth.leads_management_disabled": "先に設定でリードによるアクセス管理を許可してください。",
  "reason.auth.leads_management_in_use":
    "オフにする前に、残りのカタログ項目（{count}件）をdopuskに切り替えてください。",
  "reason.auth.group_membership_unverified":
    "enforceを有効にする前に、スナップショットを再取得してグループのメンバーシップを確認してください。",
  "reason.auth.external_object_locked": "アクセスが付与されると、オブジェクトは変更できません",
  "reason.auth.invalid_catalog_tag":
    "タグは1〜32文字にしてください。英数字で始まり、英数字・ハイフン・アンダースコアのみを使用します。",
  "reason.auth.too_many_catalog_tags": "タグは最大10個です。",
  "reason.auth.invalid_link":
    "認証情報を含まない、2048文字以内のHTTPまたはHTTPSのリンクを入力してください。",
  "reason.auth.link_required": "リンクを入力してください。",
  "reason.auth.invalid_application_slug":
    "1〜64文字の小文字・数字・ハイフンを使用してください。先頭と末尾は英数字にしてください。",
  "reason.auth.invalid_application_name": "1行・1〜120文字の名前を入力してください。",
  "reason.auth.invalid_application_mark": "1〜32文字の小文字・数字・ハイフンを使用してください。",
  "reason.auth.invalid_application_description": "1000文字以内で、制御文字を含めないでください。",
  "reason.auth.application_update_empty": "少なくとも1つのフィールドを変更してください。",
  "reason.auth.entitlements_required": "アクセス項目を1つ以上選択してください。",
  "reason.auth.application_slug_taken": "このスラッグは既に使用されています。",
  "reason.auth.invalid_application_id": "一覧からアプリケーションを選択してください。",
  "reason.auth.confirmation_required":
    "グループのロールの削除を確認してください：このアクセスには保持者がいます",
  "reason.auth.already_retired": "このアクセスは廃止済みです",
  "reason.auth.not_retired": "このアクセスは廃止されていません",
  "reason.auth.governance_separate_change":
    "先に照合の変更を承認申請し、その後で他の変更を保存してください。",
  "reason.auth.governance_pending":
    "承認待ちの申請があるため削除できません。先に申請を処理してください。",
  "reason.auth.has_history":
    "削除できません：このアクセスには付与、申請、ドリフトがあります。代わりに廃止してください。",
  "reason.auth.apply_running":
    "削除できません：このアクセスへの変更を適用中です。しばらくしてから再試行してください。",
  "reason.auth.already_resolved": "このドリフト項目はクローズ済みです",
  "reason.auth.missing_not_acceptable":
    "受け入れできるのは過剰なアクセスまたはレベルの差異だけです",
  "reason.auth.object_not_acceptable": "グループ設定を復元するか、カタログで編集してください。",
  "reason.auth.account_not_acceptable": "アカウント状態のドリフトは受け入れできません。",
  "reason.auth.direct_role_not_acceptable": "直接ロールのドリフトは受け入れできません。",
  "reason.auth.apply_not_supported": "このシステムはカタログ設定の適用に対応していません。",
  "reason.auth.account_action_not_supported":
    "このシステムはこのアカウント操作に対応していません。",
  "reason.auth.level_not_allowed": "このアクセスレベルは許可された範囲外です。",
  "reason.auth.level_changed":
    "この項目の検出後にアクセスレベルが変更されました。一覧を再読み込みしてください。",
  "reason.auth.level_below_inherited": "レベルが親グループから継承されたレベルを下回っています。",
  "reason.auth.cover_self": "アクセス項目は自分自身を包含できません。",
  "reason.auth.cover_other_system": "同じシステムのアクセス項目を選択してください。",
  "reason.auth.cover_has_levels": "レベルを持つアクセス項目は手動でリンクできません。",
  "reason.auth.cover_reverse_link": "選択したアクセス項目は、すでにこの項目を包含しています。",
  "reason.auth.open_grant_exists": "このメンバーは既にこのアクセスを保持しています",
  "reason.auth.protected_account": "保護されたアカウントは変更できません",
  "reason.auth.no_external_account": "このドリフト項目にはシステム内のアカウントがありません",
  "reason.auth.grant_not_active": "このアクセスは有効ではなくなりました",
  "reason.connector.grant_not_active": "このアクセスは有効ではなくなりました",
  "reason.auth.password_reissue_off": "このアクセス期間には既にパスワードを受け取っています",
  "reason.auth.password_order_pending": "パスワードの発行を処理しています",
  "reason.auth.mail_not_configured": "メール送信が設定されていません",
  "reason.auth.email_missing": "アカウントに有効なメールアドレスがありません",
  "reason.auth.yandex_mdb_user_conflict": "データベースのアカウントを確認できません",
  "reason.auth.yandex_mdb_auth_method_mismatch": "データベースのサインイン方式が異なります",
  "reason.audit.password_first": "このアクセス期間の最初のパスワード",
  "reason.audit.password_reissue": "再発行したパスワード",
  "reason.auth.vpn_endpoint_unknown": "このVPNエンドポイントではプロファイルを配信できません",
  "reason.auth.vpn_device_limit": "新しいプロファイルを送信する前に、VPNデバイスを削除してください",
  "reason.auth.account_linked": "このアカウントは既にメンバーに紐付けられています",
  "reason.auth.account_not_disabled": "このアカウントは無効化されていません",
  "reason.auth.email_mismatch":
    "アカウントのメールアドレスがメンバーのメールアドレスと一致しません",
  "reason.auth.account_login_ambiguous": "システム内にこのログイン名のアカウントが複数あります",
  "reason.auth.account_link_not_manual": "このメンバーはアカウントに手動で紐付けられていません",
  "reason.auth.identity_system_manual_link":
    "サインイン用のアイデンティティシステムではアカウントの手動紐付けを利用できません",
  "reason.auth.person_has_account": "このメンバーはこのシステムにアカウントを既に持っています",
  "reason.auth.level_change_pending": "アクセスレベルの変更は既に承認待ちです",
  "reason.auth.level_unchanged": "別のアクセスレベルを選択してください",
  "reason.auth.extension_pending": "延長申請は既に承認待ちです",
  "reason.auth.bundle_managed":
    "アクセスパッケージで付与されています。パッケージを変更してください",
  "reason.auth.bundle_component_busy": "このアクセスは変更中です。後でもう一度お試しください。",
  "reason.auth.bundle_already_granted":
    "このメンバーには既にこのアクセスパッケージが付与されています",
  "reason.auth.bundle_grant_not_active": "このアクセスパッケージは有効ではなくなりました",
  "reason.auth.bundle_has_history":
    "削除できません：このアクセスパッケージには申請または付与があります。代わりに廃止してください。",
  "reason.auth.bundle_level_conflict":
    "レベルが同じパッケージ内の親グループのレベルを下回っています。",
  "reason.auth.bundle_not_requestable": "このアクセスパッケージは申請できません",
  "reason.auth.bundle_request_item": "アクセスパッケージの申請はまとめて取り消します",
  "reason.auth.entitlement_in_bundle":
    "削除できません：このアクセスはアクセスパッケージに含まれています。先にパッケージから外してください。",
  "reason.auth.not_retryable": "再試行できるのは、付与または取り上げに失敗したアクセスだけです",
  "reason.auth.not_failed": "クローズできるのは、付与に失敗したアクセスだけです",
  "reason.auth.not_offboarded": "このメンバーはオフボーディングされていません",
  "reason.auth.offboarding_already_open":
    "このメンバーのオフボーディングはすでに承認または実行日時を待っています",
  "reason.auth.offboarding_not_open":
    "このメンバーのオフボーディングで、承認または実行日時を待っているものはありません",
  "reason.auth.offboarding_not_pending": "このオフボーディングはすでに承認されています",
  "reason.auth.offboarding_not_scheduled": "このオフボーディングはまだ承認されていません",
  "reason.auth.admin_target": "管理者のオフボーディングはパネルでのみ行えます",
  "reason.auth.service_identity_target": "サービスIDはオフボーディングではなく廃止します",
  "reason.auth.idempotency_conflict":
    "この再試行キーは別の値で既に使用されています。新しいキーを使ってください",
  "reason.auth.account_exists": "このメンバーは既にアカウントを持っています",
  "reason.auth.no_approved_item": "承認された項目はまだありません",
  "reason.auth.account_not_failed": "アカウント作成の再試行は、失敗後にのみ可能です",
  "reason.auth.already_requested": "この対象者には既にこのアクセスが申請されています",
  "reason.auth.not_requestable": "このアクセスは申請できなくなりました。申請から削除してください。",
  "reason.auth.nothing_to_cancel":
    "キャンセルするものがありません：項目は決定待ちではなくなっています",
  "reason.auth.login_taken": "このログイン名は既に使用されています",
  "reason.auth.email_taken": "このメールアドレスは既に使用されています",
  "reason.auth.enqueue_failed":
    "操作をキューに入れられませんでした。しばらくしてから再試行してください。",
  "reason.auth.request_unavailable": "このメンバーに対して申請を送信できません",
  "reason.auth.cross_origin_request":
    "リクエストがパネルから送られていません。パネルのアドレスで開いてもう一度お試しください。",
  "reason.auth.merge_blocked":
    "この2人のメンバーは統合できません。示された理由を解消してから再試行してください。",
  "reason.auth.merge_same_system_account": "両方のメンバーが同じシステムにアカウントを持っています",
  "reason.auth.merge_open_grant_conflict": "両方のメンバーが同じアクセスを保持しています",
  "reason.auth.merge_open_bundle_conflict":
    "両方のメンバーが同じアクセスパッケージを保持しています",
  "reason.auth.merge_source_has_sign_in":
    "統合されるメンバーはサインインを持っています。代わりにそのメンバーを残してください",
  "reason.auth.merge_in_progress":
    "統合されるメンバーのアクセス変更が進行中です。しばらくしてから再試行してください。",
  "reason.auth.merge_open_request": "統合されるメンバーには未完了の申請があります",
  "reason.auth.merge_open_offboarding":
    "2人のどちらかに、承認または実行日時を待っているオフボーディングがあります",
  "reason.auth.merge_same_item_decision": "両方のメンバーが同じ申請項目を決定しています",
  "reason.auth.merge_derived_account_grant":
    "統合されるメンバーには、アカウントではなくメンバー名の付いたアクセスがあります",
  "reason.auth.merge_derived_account_row":
    "統合されるメンバーには、メンバー名から付けられたシステムアカウントがあります",
  "reason.auth.merge_owner_request_conflict":
    "統合されるメンバーは、残すメンバーが申請したリソースを所有しています",
  "reason.auth.merge_identity_link_untrusted":
    "統合すると、未確認のサインインアカウントの紐付けが信頼されることになります",
  "reason.auth.merge_person_disabled": "2人のうち1人は無効化されています",
  "reason.auth.merge_service_identity": "オーナーのいるサービスIDは統合できません",
  "reason.auth.sign_in_method_in_use": "このサインイン方法は既に使用されています",
  "reason.auth.last_sign_in_method": "サインイン方法を1つ以上残してください",
  "reason.auth.person_merged": "このメンバーは別のメンバーに統合されており、復元できません",
  "reason.auth.panel_systems_disabled": "インストール構成でパネルシステムが無効になっています",
  "reason.auth.panel_system_unchecked": "有効化する前に接続確認を実行してください",
  "reason.auth.system_code_taken": "このシステムコードは既に使用されています",
  "reason.auth.recertification_disabled": "再認定は設定でオフになっています",
  "reason.auth.recertification_own_access": "自分自身のアクセス：別のオーナーが決定します",
  "reason.auth.recertification_campaign_not_open": "キャンペーンは既にクローズされています",
  "reason.auth.recertification_peer_approval_required":
    "共同オーナーのアクセスは、別のオーナーまたは管理者への申請を通じて取り上げられます",
  "reason.auth.agents_disabled": "エージェントによるアクセスは設定でオフになっています",
  "reason.auth.scope_beyond_role": "スコープが自分のロールの範囲を超えています",
  "reason.auth.service_identities_disabled": "サービスIDは設定でオフになっています",
  "reason.auth.service_identity_has_sign_in":
    "このサービスIDにはサインインアカウントがあるため、オーナーを設定できません",
  "reason.auth.owner_not_eligible": "オーナーは有効な従業員またはゲストである必要があります",
  "reason.auth.service_account_missing":
    "このシステムにサービスIDの紐付け済みアカウントがありません",
  "reason.auth.service_identity": "サービスIDはパネルにサインインできません",
} as const;
