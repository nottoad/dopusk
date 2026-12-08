import type { Locale } from "@dopusk/i18n";

export const DOCS_URL = "https://docs.dopusk.dev";

export const CONNECTOR_GUIDE_PATHS = {
  keycloak: {
    en: "INSTALL#2-keycloak-realm",
    ru: "ru/INSTALL#2-realm-keycloak",
  },
  gitlab: {
    en: "INSTALL#3-gitlab-token",
    ru: "ru/INSTALL#3-токен-gitlab",
  },
  "google-workspace": {
    en: "INSTALL#google-workspace",
    ru: "ru/INSTALL#google-workspace",
  },
  github: {
    en: "INSTALL#github",
    ru: "ru/INSTALL#github",
  },
  postgres: {
    en: "INSTALL#connecting-a-postgresql-target",
    ru: "ru/INSTALL#подключение-целевой-базы-postgresql",
  },
  kubernetes: {
    en: "INSTALL#connecting-a-kubernetes-cluster",
    ru: "ru/INSTALL#подключение-кластера-kubernetes",
  },
  "ssh-ca": {
    en: "INSTALL#connecting-an-ssh-certificate-authority",
    ru: "ru/INSTALL#подключение-центра-сертификации-ssh",
  },
  tailscale: {
    en: "INSTALL#connecting-tailscale-and-headscale",
    ru: "ru/INSTALL#подключение-tailscale-и-headscale",
  },
  headscale: {
    en: "INSTALL#connecting-tailscale-and-headscale",
    ru: "ru/INSTALL#подключение-tailscale-и-headscale",
  },
  vpn: {
    en: "INSTALL#connecting-a-vpn-gateway-compose",
    ru: "ru/INSTALL#подключение-vpn-шлюза-compose",
  },
} as const satisfies Record<string, Record<Locale, string>>;

export function systemDocsUrl(locale: Locale, connectorType?: string): string {
  if (connectorType && Object.hasOwn(CONNECTOR_GUIDE_PATHS, connectorType)) {
    const paths = CONNECTOR_GUIDE_PATHS[connectorType as keyof typeof CONNECTOR_GUIDE_PATHS];
    return `${DOCS_URL}/${paths[locale]}`;
  }
  return `${DOCS_URL}/${locale === "ru" ? "ru/INSTALL" : "INSTALL"}`;
}
