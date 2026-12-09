export const cart = {
  // Cart & recipient picker
  "cart.title": "申請",
  "cart.subtitle": "ステップ1/3 · 誰が・何を",
  "cart.requestForLabel": "申請の対象",
  "cart.requestForMeLine": "申請の対象：自分（{person}）",
  "cart.requestForRestrictedHint":
    "他の人のために申請できるのは、アクセスのオーナーか管理者だけです。",
  "cart.recipientResetNotice":
    "他の人のために申請できるのは、アクセスのオーナーと管理者だけになりました。対象者はあなた自身に切り替わり、項目は保持されています。",
  "cart.recipientHint": "{person}に通知されます。二人ともこの申請は承認できません。",
  "cart.personSearchLabel": "メンバー：名前またはログイン名",
  "cart.personSearchPlaceholder": "名前またはログイン名",
  "cart.personSearchHint":
    "2文字以上の名前またはログイン名。オフボーディング済みのメンバーは表示されません。",
  "cart.personSearchNavHint": "↑ ↓で移動、Enterで選択",
  "cart.personSearchEmpty": "見つかりません。オフボーディング済みのメンバーは選択できません。",
  "cart.personSearchOnboarding": "新しいメンバーは管理者が追加します（オンボーディング）",
  "cart.personSelfNote": "これはあなたです · 「自分のため」に切り替えてください",
  "cart.personKindEmployee": "従業員",
  "cart.personKindGuest": "ゲスト",
  "cart.personKindService": "サービスアカウント",
  "cart.personKindLegacy": "レガシー",
  "cart.personOverlapGranted": "{total}件中{granted}件は付与済み",
  "cart.personOverlapPending": "{pending}件が承認待ち",
  "cart.emptyTitle": "まだ何も選択されていません",
  "cart.emptyBody": "表で必要なアクセスの横にある「追加」を選択してください。",
  "cart.privilegedNote": "管理者のみ承認可",
  "cart.excludedAlreadyGranted":
    "{person}は{date}まで既にこのアクセスを保持しています · 送信対象から除外",
  "cart.excludedAlreadyGrantedNoDate":
    "{person}は既にこのアクセスを保持しています · 送信対象から除外",
  "cart.excludedPending": "承認待ち · 送信対象から除外",
  "cart.excludedUnavailable": "アクセスを申請できません · 送信対象から除外",
  "cart.summaryWillSend": "{total}件中{sendable}件を送信します",
  "cart.noSendableItems":
    "選択した項目はすべて、選択した対象者について申請できないか、既に付与されています。",
  "cart.nextStep": "次へ：期間と申請理由",
  "cart.draftFootnote": "下書きはこのブラウザに保存されます。",
  "cart.changeRecipient": "変更",
} as const;
