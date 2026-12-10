import type { Locale } from "@dopusk/i18n";

export const DOCS_URL = "https://docs.dopusk.dev";

// The install guide has no Japanese translation, so Japanese readers get the English one.
type GuideLanguage = Exclude<Locale, "ja">;

export const CONNECTOR_GUIDE_PATHS = {
  keycloak: {
    en: "INSTALL#2-keycloak-realm",
    ru: "ru/INSTALL#2-realm-keycloak",
    zh: "zh/INSTALL#2-keycloak-realm",
  },
  gitlab: {
    en: "INSTALL#3-gitlab-token",
    ru: "ru/INSTALL#3-токен-gitlab",
    zh: "zh/INSTALL#3-gitlab-令牌",
  },
  "google-workspace": {
    en: "INSTALL#google-workspace",
    ru: "ru/INSTALL#google-workspace",
    zh: "zh/INSTALL#google-workspace",
  },
  github: {
    en: "INSTALL#github",
    ru: "ru/INSTALL#github",
    zh: "zh/INSTALL#github",
  },
  postgres: {
    en: "INSTALL#connecting-a-postgresql-target",
    ru: "ru/INSTALL#подключение-целевой-базы-postgresql",
    zh: "zh/INSTALL#接入-postgresql-目标库",
  },
  kubernetes: {
    en: "INSTALL#connecting-a-kubernetes-cluster",
    ru: "ru/INSTALL#подключение-кластера-kubernetes",
    zh: "zh/INSTALL#接入-kubernetes-集群",
  },
  "ssh-ca": {
    en: "INSTALL#connecting-an-ssh-certificate-authority",
    ru: "ru/INSTALL#подключение-центра-сертификации-ssh",
    zh: "zh/INSTALL#接入-ssh-证书颁发机构",
  },
  tailscale: {
    en: "INSTALL#connecting-tailscale-and-headscale",
    ru: "ru/INSTALL#подключение-tailscale-и-headscale",
    zh: "zh/INSTALL#接入-tailscale-与-headscale",
  },
  headscale: {
    en: "INSTALL#connecting-tailscale-and-headscale",
    ru: "ru/INSTALL#подключение-tailscale-и-headscale",
    zh: "zh/INSTALL#接入-tailscale-与-headscale",
  },
  vpn: {
    en: "INSTALL#connecting-a-vpn-gateway-compose",
    ru: "ru/INSTALL#подключение-vpn-шлюза-compose",
    zh: "zh/INSTALL#接入-vpn-网关（compose）",
  },
} as const satisfies Record<string, Record<GuideLanguage, string>>;

export function systemDocsUrl(locale: Locale, connectorType?: string): string {
  if (connectorType && Object.hasOwn(CONNECTOR_GUIDE_PATHS, connectorType)) {
    const guides = CONNECTOR_GUIDE_PATHS[connectorType as keyof typeof CONNECTOR_GUIDE_PATHS];
    return `${DOCS_URL}/${locale === "ja" ? guides.en : guides[locale]}`;
  }
  return `${DOCS_URL}/${locale === "en" || locale === "ja" ? "INSTALL" : `${locale}/INSTALL`}`;
}
