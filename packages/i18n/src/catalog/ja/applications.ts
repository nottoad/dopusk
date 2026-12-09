export const applications = {
  // Applications tab of the catalog and the application directory
  "applications.title": "アプリケーション",
  "applications.lead":
    "アプリケーションは、カタログのアクセス項目をまとめる単位です。アクセス項目をアプリケーションに1件ずつ、または一括で紐付けられます。",
  "applications.label": "アプリケーション",
  "applications.add": "アプリケーションを追加",
  "applications.searchAria": "アプリケーションを検索",
  "applications.searchPlaceholder": "名前、スラッグ、または説明",
  "applications.colApplication": "アプリケーション",
  "applications.colSlug": "スラッグ",
  "applications.colDescription": "説明",
  "applications.colAccessItems": "アクセス項目",
  "applications.colActions": "操作",
  "applications.accessItemsOne": "アクセス項目{count}件",
  "applications.accessItemsFew": "アクセス項目{count}件",
  "applications.accessItemsOther": "アクセス項目{count}件",
  "applications.accessItemsAria": "{name}のアクセス項目",
  "applications.summaryUnitOne": "個のアプリケーション",
  "applications.summaryUnitFew": "個のアプリケーション",
  "applications.summaryUnitOther": "個のアプリケーション",
  "applications.footerCountOne": "{count}件のアプリケーションを表示",
  "applications.footerCountFew": "{count}件のアプリケーションを表示",
  "applications.footerCountOther": "{count}件のアプリケーションを表示",
  "applications.footerMore": "{count}件のアプリケーションを表示",
  "applications.emptyTitle": "アプリケーションはまだありません",
  "applications.emptyBody":
    "アプリケーションを追加すると、カタログのアクセス項目を1つの名前の下にまとめられます。",
  "applications.actionEdit": "アプリケーションを編集",
  "applications.actionDelete": "アプリケーションを削除",
  "applications.actionAssign": "アプリケーションを割り当て",
  "applications.toast.created": "アプリケーションを追加しました · {name}",
  "applications.toast.updated": "アプリケーションを更新しました · {name}",
  "applications.toast.deleted": "アプリケーションを削除しました · {name}",
  "applications.toast.assigned": "アプリケーションを割り当てました",
  // Application form
  "applications.form.createTitle": "アプリケーションを追加",
  "applications.form.editTitle": "アプリケーションを編集",
  "applications.form.name": "名前",
  "applications.form.namePlaceholder": "例：経理",
  "applications.form.nameHint": "1行・120文字以内。",
  "applications.form.slug": "スラッグ",
  "applications.form.slugHint": "1〜64文字の小文字・数字・ハイフン。",
  "applications.form.mark": "マーク",
  "applications.form.markAuto": "自動（名前から生成）",
  "applications.form.markOption": "マーク{number}",
  "applications.form.markHint": "組み込みの12種類のマークのいずれか。",
  "applications.form.description": "説明",
  "applications.form.descriptionHint": "1000文字以内。",
  // Delete dialog
  "applications.delete.title": "アプリケーション「{name}」を削除しますか？",
  "applications.delete.bodyNone":
    "アプリケーションを一覧から削除します。紐付けられたアクセス項目はありません。",
  "applications.delete.bodyOne":
    "アプリケーションを一覧から削除し、{count}件のアクセス項目の紐付けを外します。",
  "applications.delete.bodyFew":
    "アプリケーションを一覧から削除し、{count}件のアクセス項目の紐付けを外します。",
  "applications.delete.bodyOther":
    "アプリケーションを一覧から削除し、{count}件のアクセス項目の紐付けを外します。",
  // Assign dialog
  "applications.assign.title": "アプリケーションを割り当て",
  "applications.assign.body":
    "選択した各アクセス項目に紐付けられているアプリケーションを置き換えます。",
  "applications.assign.bodyOne":
    "このアクセス項目に紐付けられているアプリケーションを置き換えます。",
  "applications.assign.none": "アプリケーションなし",
  "applications.assign.confirm": "割り当て",
  "applications.assign.change": "変更",
} as const;
