import { app } from "./ru/app";
import { auth } from "./ru/auth";
import { common } from "./ru/common";
import { demo } from "./ru/demo";
import { home } from "./ru/home";
import { nav } from "./ru/nav";
import { reason } from "./ru/reason";
import { shell } from "./ru/shell";
import { state } from "./ru/state";
import { status } from "./ru/status";

// The sign-in and home screens. Single keys of other sections are copied, as importing those
// objects would ship the sections whole; `bun run i18n:check` compares the copies.
export const ruCore = {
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
  "catalog.systemFilterAll": "Все системы",
  "catalog.systemFilterLabel": "Система",
  "kit.state.forbiddenTitle": "Нет доступа",
  "kit.state.notfoundTitle": "Не\u00a0найдено",
  "myAccess.emptyAction": "Открыть каталог",
  "myAccess.emptyTitle": "Доступов пока нет",
  "myAccess.now.expiringFew": "{count}\u00a0доступа скоро истекут",
  "myAccess.now.expiringOne": "{count}\u00a0доступ скоро истечёт",
  "myAccess.now.expiringOther": "{count}\u00a0доступов скоро истекут",
  "myAccess.now.title": "Что сейчас",
  "reason.connector.smtp_insecure": "для отправки профиля VPN нужен защищённый SMTP",
  "reason.connector.smtp_insecure.action":
    "Настройте SMTP с\u00a0TLS или STARTTLS, затем повторите",
  "requests.requestAccess": "Запросить доступ",
  "settings.language.en": "Английский",
  "settings.language.ja": "Японский",
  "settings.language.ru": "Русский",
  "settings.language.zh": "Китайский (упрощённый)",
  "systems.allApplications": "все приложения",
  "systems.kind.code": "Код",
  "systems.kind.database": "Базы данных",
  "systems.kind.identity": "Вход и\u00a0приложения",
  "systems.kind.infrastructure": "Инфраструктура",
  "systems.kind.network": "Сеть",
  "systems.kind.other": "Другие",
} as const;
