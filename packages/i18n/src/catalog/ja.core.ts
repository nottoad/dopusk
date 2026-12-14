import { app } from "./ja/app";
import { auth } from "./ja/auth";
import { common } from "./ja/common";
import { demo } from "./ja/demo";
import { home } from "./ja/home";
import { nav } from "./ja/nav";
import { reason } from "./ja/reason";
import { shell } from "./ja/shell";
import { state } from "./ja/state";
import { status } from "./ja/status";

// The sign-in and home screens. Single keys of other sections are copied, as importing those
// objects would ship the sections whole; `bun run i18n:check` compares the copies.
export const jaCore = {
  ...app,
  ...auth,
  ...common,
  ...demo,
  ...home,
  ...nav,
  ...reason,
  ...shell,
  ...state,
  ...status,
  "catalog.systemFilterAll": "すべてのシステム",
  "catalog.systemFilterLabel": "システム",
  "kit.state.forbiddenTitle": "アクセス権がありません",
  "kit.state.notfoundTitle": "見つかりません",
  "myAccess.emptyAction": "カタログを開く",
  "myAccess.emptyTitle": "アクセスはまだありません",
  "myAccess.now.expiringFew": "{count}件がまもなく期限切れ",
  "myAccess.now.expiringOne": "{count}件がまもなく期限切れ",
  "myAccess.now.expiringOther": "{count}件がまもなく期限切れ",
  "myAccess.now.title": "Now",
  "reason.connector.smtp_insecure": "VPNプロファイルの配信には安全なSMTPが必要です",
  "reason.connector.smtp_insecure.action":
    "TLSまたはSTARTTLSを使用するようSMTPを設定してから再試行してください",
  "requests.requestAccess": "アクセスを申請",
  "settings.language.en": "英語",
  "settings.language.ja": "日本語",
  "settings.language.ru": "ロシア語",
  "settings.language.zh": "簡体字中国語",
  "systems.allApplications": "すべてのアプリ",
  "systems.kind.code": "コード",
  "systems.kind.database": "データベース",
  "systems.kind.identity": "サインインとアプリ",
  "systems.kind.infrastructure": "インフラ",
  "systems.kind.network": "ネットワーク",
  "systems.kind.other": "その他",
} as const;
