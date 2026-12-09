export const onboarding = {
  "onboarding.title": "新しい従業員",
  "onboarding.lead": "アカウントとアクセス項目のセットを、1件の申請で作成します。",
  "onboarding.personSectionTitle": "メンバー",
  "onboarding.fullNameLabel": "氏名",
  "onboarding.fullNamePlaceholder": "Roman Grigoriev",
  "onboarding.loginLabel": "ログイン名",
  "onboarding.loginPlaceholder": "roman.grigoriev",
  "onboarding.loginHint": "英字・数字・ドット。後から変更できません。",
  "onboarding.loginAvailable": "dopuskとKeycloakで利用できます。",
  "onboarding.loginAvailableDopuskOnly":
    "dopuskで利用できます。Keycloakのスナップショットはまだ取得されていません。",
  "onboarding.loginTakenSnapshot":
    "ログイン名{login}はKeycloakで既に使用されています。別のものを入力してください（例：{suggestion}）。",
  "onboarding.loginTakenDopusk":
    "ログイン名{login}はdopuskで既に使用されています。別のものを入力してください（例：{suggestion}）。",
  "onboarding.loginTaken":
    "ログイン名{login}は既に使用されています。別のものを入力してください（例：{suggestion}）。",
  "onboarding.emailLabel": "メールアドレス",
  "onboarding.emailPlaceholder": "roman.grigoriev@example.com",
  "onboarding.emailHint": "本人にリンク付きのメールが届き、自分でパスワードを設定します。",
  "onboarding.emailTakenSnapshot":
    "メールアドレス{email}はKeycloakで既に使用されています。別のものを入力してください。",
  "onboarding.emailTakenDopusk":
    "メールアドレス{email}はdopuskで既に使用されています。別のものを入力してください。",
  "onboarding.emailTaken":
    "メールアドレス{email}は既に使用されています。別のものを入力してください。",
  "onboarding.kindLabel": "種別",
  "onboarding.kindEmployee": "従業員",
  "onboarding.kindGuest": "ゲスト",
  "onboarding.justificationLabel": "申請理由",
  "onboarding.justificationPlaceholder": "アカウントとアクセスが必要な理由",
  "onboarding.accessSectionTitle": "アクセス",
  "onboarding.accessSectionSub": "各項目は個別に承認・付与されます",
  "onboarding.accessEmptyTitle": "アクセスが選択されていません",
  "onboarding.accessEmptyBody":
    "カタログでアクセスを選択してください。入力済みのフィールドは保持されます。",
  "onboarding.chooseInCatalog": "カタログで選択",
  "onboarding.catalogPanelTitle": "アクセスカタログ",
  "onboarding.catalogPanelSubtitle": "新しいメンバーのアクセス項目を選択します",
  "onboarding.catalogPanelDone": "完了",
  "onboarding.approverSelfSubmitNote":
    "この申請の送信者はあなたなので、自分で承認することはできません。別の管理者またはアクセスのオーナーが承認します。",
  "onboarding.submitButton": "承認に送る",
  "onboarding.submitNote":
    "アカウントは、申請の送信時ではなく、最初の項目が完全に承認された時点で作成されます（2回の承認が必要な場合は2回目の承認後）。残りの項目は承認されるたびに付与されます。",
  "onboarding.nextStep1": "各項目は、アクセスのオーナーまたは別の管理者が決定します。",
  "onboarding.nextStep2":
    "承認後にKeycloakで作成されます。それまではメンバーの状態は「アカウント待ち」です。",
  "onboarding.nextStep3": "承認されたアクセスは自動的に付与され、進行状況は申請に表示されます。",
  "onboarding.errFullNameRequired": "氏名を入力してください",
  "onboarding.errLoginRequired": "ログイン名を入力してください",
  "onboarding.errLoginFormat": "ログイン名には英字・数字・ドットのみを使用してください",
  "onboarding.errEmailRequired": "メールアドレスを入力してください",
  "onboarding.errEmailFormat": "有効なメールアドレスを入力してください",
  "onboarding.errSummaryLoginTaken":
    "ログイン名は既に使用されています。ほかの入力内容は保持されています。",
  "onboarding.errSummaryGoToField": "フィールドへ移動",
  "onboarding.snapshotRefreshAria": "Keycloakのスナップショットを再取得",
  "onboarding.toastSnapshotRefreshed": "Keycloak：スナップショットを再取得しました",
  "onboarding.checkingAvailability": "利用可否を確認中…",
  "onboarding.stepsTitle": "ステップ",
  "onboarding.stepApprovals": "項目の承認",
  "onboarding.stepAccount": "アカウント",
  "onboarding.stepEmail": "メール",
  "onboarding.stepGranting": "アクセスの付与",
  "onboarding.stepAfterAccount": "アカウント作成後",
  "onboarding.stepAwaitingFirstApproval": "最初の項目の承認を待っています",
  "onboarding.stepAwaitingStep2": "2回目の承認（2/2）を待っています",
  "onboarding.stepNoAccountRejected": "承認された項目がありません",
  "onboarding.stepAccountCreated": "アカウントを作成しました",
  "onboarding.stepEmailSent": "メールを送信しました",
  "onboarding.stepEmailPasswordHint":
    "本人にリンク付きのメールが届き、自分でパスワードを設定します。",
  "onboarding.sendEmailAgain": "メールを再送",
  "onboarding.toastEmailSent": "メールを送信しました",
  "onboarding.retryCreation": "作成を再試行",
  "onboarding.toastAccountCreated": "アカウントを作成しました",
  "onboarding.accountNotCreatedWithReason": "アカウントを作成できませんでした：{reason}",
  "onboarding.accountFailedSummary":
    "アカウントが作成されておらず、判断が必要です。承認されたアクセスはアカウントの作成を待っています。",
  "onboarding.accountFailedHint":
    "Keycloakが時間内に応答せず、自動的な試行も失敗しました。承認は保持されており、やり直す必要はありません。",
  "onboarding.allGrantedSummaryOne":
    "アカウントを作成し、{count}件のアクセス項目を付与しました。メンバーは有効です。",
  "onboarding.allGrantedSummaryFew":
    "アカウントを作成し、{count}件すべてのアクセス項目を付与しました。メンバーは有効です。",
  "onboarding.allGrantedSummaryOther":
    "アカウントを作成し、{count}件すべてのアクセス項目を付与しました。メンバーは有効です。",
  "onboarding.approvalsProgress": "{total}件中{approved}件を承認",
  "onboarding.grantingProgress": "{total}件中{granted}件を付与",
  "onboarding.personStatusLabel": "メンバーの状態",
  "onboarding.personStatusPending": "アカウント待ち",
  "onboarding.personStatusActive": "有効",
  "onboarding.personStatusDisabled": "オフボーディング済み",
  "onboarding.statusCreated": "作成済み",
  "onboarding.statusNotCreated": "未作成",
  "onboarding.statusAwaitingApproval": "承認待ち",
  "onboarding.statusCreating": "作成中",
} as const;
