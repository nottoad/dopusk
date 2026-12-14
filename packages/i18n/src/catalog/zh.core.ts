import { app } from "./zh/app";
import { auth } from "./zh/auth";
import { common } from "./zh/common";
import { demo } from "./zh/demo";
import { home } from "./zh/home";
import { nav } from "./zh/nav";
import { reason } from "./zh/reason";
import { shell } from "./zh/shell";
import { state } from "./zh/state";
import { status } from "./zh/status";

// The sign-in and home screens. Single keys of other sections are copied, as importing those
// objects would ship the sections whole; `bun run i18n:check` compares the copies.
export const zhCore = {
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
  "catalog.systemFilterAll": "全部系统",
  "catalog.systemFilterLabel": "系统",
  "kit.state.forbiddenTitle": "无访问权限",
  "kit.state.notfoundTitle": "未找到",
  "myAccess.emptyAction": "打开权限目录",
  "myAccess.emptyTitle": "暂无权限",
  "myAccess.now.expiringFew": "{count} 个权限项即将到期",
  "myAccess.now.expiringOne": "{count} 个权限项即将到期",
  "myAccess.now.expiringOther": "{count} 个权限项即将到期",
  "myAccess.now.title": "当前待办",
  "reason.connector.smtp_insecure": "发送 VPN 配置文件需要安全的 SMTP",
  "reason.connector.smtp_insecure.action": "配置使用 TLS 或 STARTTLS 的 SMTP，然后重试",
  "requests.requestAccess": "申请权限",
  "settings.language.en": "英语",
  "settings.language.ja": "日语",
  "settings.language.ru": "俄语",
  "settings.language.zh": "简体中文",
  "systems.allApplications": "全部应用",
  "systems.kind.code": "代码",
  "systems.kind.database": "数据库",
  "systems.kind.identity": "登录与应用",
  "systems.kind.infrastructure": "基础设施",
  "systems.kind.network": "网络",
  "systems.kind.other": "其他",
} as const;
