export const email = {
  "email.vpnProfile.subject": "VPN 配置文件：{protocol}",
  "email.vpnProfile.body": "将附件中的配置文件导入 {protocol}，并且仅在一台设备上使用。",
  "email.vpnProfile.keepPrivate": "妥善保管配置文件，勿与他人共享。",
  "reason.connector.smtp_insecure": "发送 VPN 配置文件需要安全的 SMTP",
  "reason.connector.smtp_insecure.action": "配置使用 TLS 或 STARTTLS 的 SMTP，然后重试",
} as const;
