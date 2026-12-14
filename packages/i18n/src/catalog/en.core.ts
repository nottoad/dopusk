import { app } from "./en/app";
import { auth } from "./en/auth";
import { common } from "./en/common";
import { demo } from "./en/demo";
import { home } from "./en/home";
import { nav } from "./en/nav";
import { reason } from "./en/reason";
import { shell } from "./en/shell";
import { state } from "./en/state";
import { status } from "./en/status";

// The sign-in and home screens. Single keys of other sections are copied, as importing those
// objects would ship the sections whole; `bun run i18n:check` compares the copies.
export const enCore = {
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
  "catalog.systemFilterAll": "All systems",
  "catalog.systemFilterLabel": "System",
  "kit.state.forbiddenTitle": "No access",
  "kit.state.notfoundTitle": "Not found",
  "myAccess.emptyAction": "Open catalog",
  "myAccess.emptyTitle": "No access yet",
  "myAccess.now.expiringFew": "{count} access items expire soon",
  "myAccess.now.expiringOne": "{count} access item expires soon",
  "myAccess.now.expiringOther": "{count} access items expire soon",
  "myAccess.now.title": "Now",
  "reason.connector.smtp_insecure": "VPN profile delivery requires secure SMTP",
  "reason.connector.smtp_insecure.action": "Configure SMTP with TLS or STARTTLS, then retry",
  "requests.requestAccess": "Request access",
  "settings.language.en": "English",
  "settings.language.ja": "Japanese",
  "settings.language.ru": "Russian",
  "settings.language.zh": "Simplified Chinese",
  "systems.allApplications": "all applications",
  "systems.kind.code": "Code",
  "systems.kind.database": "Databases",
  "systems.kind.identity": "Sign-in and applications",
  "systems.kind.infrastructure": "Infrastructure",
  "systems.kind.network": "Network",
  "systems.kind.other": "Other",
} as const;
