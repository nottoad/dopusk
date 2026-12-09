import type { PanelSystem, PanelSystemCeiling, PanelSystemType } from "@dopusk/contract";
import type { TranslationKey } from "@dopusk/i18n";

export interface PanelConnectionField {
  readonly key: string;
  readonly kind: "url" | "number" | "text";
  readonly label: TranslationKey;
}

export interface PanelSystemForm {
  readonly connection: readonly PanelConnectionField[];
  // Each scope field is a list edited as one value per line.
  readonly scope: readonly { readonly key: string; readonly label: TranslationKey }[];
  readonly credential: { readonly slot: string; readonly label: TranslationKey };
}

// The connector schemas of these types stay in the worker; the server validates what is sent.
export const PANEL_SYSTEM_FORMS: Record<PanelSystemType, PanelSystemForm> = {
  gitlab: {
    connection: [{ key: "baseUrl", kind: "url", label: "panelSystems.field.baseUrl" }],
    scope: [
      { key: "groups", label: "panelSystems.field.groups" },
      { key: "projects", label: "panelSystems.field.projects" },
    ],
    credential: { slot: "tokenEnv", label: "panelSystems.credential.gitlab" },
  },
  github: {
    connection: [
      { key: "org", kind: "text", label: "panelSystems.field.org" },
      { key: "appId", kind: "number", label: "panelSystems.field.appId" },
      { key: "clientId", kind: "text", label: "panelSystems.field.clientId" },
    ],
    scope: [{ key: "teams", label: "panelSystems.field.teams" }],
    credential: { slot: "privateKeyEnv", label: "panelSystems.credential.github" },
  },
  "google-workspace": {
    connection: [{ key: "domain", kind: "text", label: "panelSystems.field.domain" }],
    scope: [{ key: "groups", label: "panelSystems.field.groups" }],
    credential: { slot: "serviceAccountKeyEnv", label: "panelSystems.credential.google-workspace" },
  },
  tailscale: {
    connection: [{ key: "oauthClientId", kind: "text", label: "panelSystems.field.oauthClientId" }],
    scope: [{ key: "groups", label: "panelSystems.field.groups" }],
    credential: { slot: "oauthClientSecretEnv", label: "panelSystems.credential.tailscale" },
  },
  headscale: {
    connection: [{ key: "baseUrl", kind: "url", label: "panelSystems.field.baseUrl" }],
    scope: [{ key: "groups", label: "panelSystems.field.groups" }],
    credential: { slot: "apiKeyEnv", label: "panelSystems.credential.headscale" },
  },
};

export interface PanelFormValues {
  readonly code: string;
  readonly name: string;
  readonly ceiling: PanelSystemCeiling;
  readonly connection: Readonly<Record<string, string>>;
  readonly scope: Readonly<Record<string, string>>;
  // Credential file names by connector slot; a value never has a field of its own.
  readonly secretRefs: Readonly<Record<string, string>>;
}

function storedString(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function storedScope(system: PanelSystem | undefined): Readonly<Record<string, unknown>> {
  return system?.scope ?? {};
}

function linesOf(value: unknown): string {
  return Array.isArray(value) ? value.map(storedString).filter(Boolean).join("\n") : "";
}

export function panelFormValues(form: PanelSystemForm, system?: PanelSystem): PanelFormValues {
  const connection: Record<string, string> = {};
  const scope: Record<string, string> = {};
  const secretRefs: Record<string, string> = {};
  for (const field of form.connection) {
    connection[field.key] = storedString(system?.connection[field.key]);
  }
  for (const field of form.scope) {
    scope[field.key] = linesOf(storedScope(system)[field.key]);
  }
  secretRefs[form.credential.slot] = system?.credentialRefs[form.credential.slot] ?? "";
  return {
    code: system?.code ?? "",
    name: system?.name ?? "",
    ceiling: system?.reconcileCeiling ?? "observe",
    connection,
    scope,
    secretRefs,
  };
}

// Settings the form does not show stay as they were stored.
export function panelConnectionPayload(
  form: PanelSystemForm,
  values: PanelFormValues,
  stored: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const connection: Record<string, unknown> = { ...stored };
  for (const field of form.connection) {
    const value = (values.connection[field.key] ?? "").trim();
    if (value === "") {
      delete connection[field.key];
    } else {
      connection[field.key] =
        field.kind === "number" && /^\d+$/.test(value) ? Number(value) : value;
    }
  }
  return connection;
}

export function panelScopePayload(
  form: PanelSystemForm,
  values: PanelFormValues,
  stored: Readonly<Record<string, unknown>> | null,
): Record<string, unknown> | null {
  const scope: Record<string, unknown> = { ...(stored ?? {}) };
  for (const field of form.scope) {
    const list = (values.scope[field.key] ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (list.length === 0) {
      delete scope[field.key];
    } else {
      scope[field.key] = list;
    }
  }
  return Object.keys(scope).length === 0 ? null : scope;
}

export function panelSecretRefsPayload(
  form: PanelSystemForm,
  values: PanelFormValues,
): Record<string, string> {
  return { [form.credential.slot]: (values.secretRefs[form.credential.slot] ?? "").trim() };
}
