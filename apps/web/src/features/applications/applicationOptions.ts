import type { ApplicationSummary, CatalogApplicationItem } from "@dopusk/contract";
import type { TranslationKey } from "@dopusk/i18n";
import type { FilterSelectGroup, FilterSelectOption, SelectOption } from "@dopusk/ui";

// The first option stands for "no application"; its label depends on the control.
export function applicationOptions(
  applications: readonly ApplicationSummary[] | undefined,
  emptyLabel: string,
): SelectOption[] {
  return [
    { value: "", label: emptyLabel },
    ...(applications ?? []).map(({ id, name }) => ({ value: id, label: name })),
  ];
}

type SystemKind = "identity" | "code" | "database" | "network" | "infrastructure" | "other";

// Sections of the System filter in display order (docs/UI.md, "Filter toolbar").
const KIND_SECTIONS: readonly (readonly [SystemKind, TranslationKey])[] = [
  ["identity", "systems.kind.identity"],
  ["code", "systems.kind.code"],
  ["database", "systems.kind.database"],
  ["network", "systems.kind.network"],
  ["infrastructure", "systems.kind.infrastructure"],
  ["other", "systems.kind.other"],
];

const CONNECTORS = new Map<string, { kind: SystemKind; name: string }>([
  ["keycloak", { kind: "identity", name: "Keycloak" }],
  ["google-workspace", { kind: "identity", name: "Google Workspace" }],
  ["gitlab", { kind: "code", name: "GitLab" }],
  ["github", { kind: "code", name: "GitHub" }],
  ["postgres", { kind: "database", name: "PostgreSQL" }],
  ["vpn", { kind: "network", name: "VPN" }],
  ["tailscale", { kind: "network", name: "Tailscale" }],
  ["headscale", { kind: "network", name: "Headscale" }],
  ["kubernetes", { kind: "infrastructure", name: "Kubernetes" }],
  ["ssh-ca", { kind: "infrastructure", name: "SSH CA" }],
  ["sentry", { kind: "other", name: "Sentry" }],
]);

export interface SystemFilterSystem {
  code: string;
  name: string;
  type?: string;
  // How many entries of the screen the system holds, shown next to its name.
  count?: number;
}

export interface SystemSelection {
  system?: string;
  applicationId?: string;
}

export interface SystemFilterModel {
  shown: boolean;
  value: string;
  options: FilterSelectOption[];
  groups: FilterSelectGroup[];
  // The same choices as one flat list, for the labelled field of the filters drawer.
  fieldOptions: SelectOption[];
  selectionOf: (value: string) => SystemSelection;
}

const squash = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const counted = (label: string, count: number | undefined) =>
  count === undefined ? label : `${label} · ${count}`;

// The connector type to name next to a system, unless its own name already says it.
function unnamedType({ name, type }: SystemFilterSystem): string | undefined {
  if (!type) return undefined;
  const typeName = CONNECTORS.get(type)?.name ?? type;
  const squashed = squash(name);
  return [type, typeName].some((word) => squashed.includes(squash(word))) ? undefined : typeName;
}

const choiceValue = ({ system = "", applicationId }: SystemSelection) =>
  applicationId ? `${system}\u001f${applicationId}` : system;

export function systemFilterModel({
  systems,
  applications = [],
  selection,
  filterLabel,
  allLabel,
  t,
}: {
  systems: readonly SystemFilterSystem[];
  applications?: readonly CatalogApplicationItem[];
  selection: SystemSelection;
  filterLabel: string;
  allLabel: string;
  t: (key: TranslationKey) => string;
}): SystemFilterModel {
  const titled = (label: string) => `${filterLabel}: ${label}`;
  const selections = new Map<string, SystemSelection>([["", {}]]);
  const sections = new Map<SystemKind, { rows: FilterSelectOption[]; fields: SelectOption[] }>();

  for (const system of systems) {
    const kind = CONNECTORS.get(system.type ?? "")?.kind ?? "other";
    const section = sections.get(kind) ?? { rows: [], fields: [] };
    sections.set(kind, section);
    const nested = applications.filter((item) => item.systemCodes.includes(system.code));
    const type = unnamedType(system);
    selections.set(system.code, { system: system.code });
    section.rows.push({
      value: system.code,
      label: counted(system.name, system.count),
      caption: type ?? (nested.length > 0 ? t("systems.allApplications") : undefined),
    });
    section.fields.push({
      value: system.code,
      label: counted(type ? `${system.name} (${type})` : system.name, system.count),
    });
    for (const application of nested) {
      const choice = { system: system.code, applicationId: application.id };
      const value = choiceValue(choice);
      const path = `${system.name} › ${application.name}`;
      selections.set(value, choice);
      section.rows.push({ value, label: application.name, indented: true, title: titled(path) });
      section.fields.push({ value, label: path });
    }
  }

  const application = applications.find((item) => item.id === selection.applicationId);
  // A link may name the application alone: with one system behind it, that entry is the choice.
  const homes = application?.systemCodes.filter((code) => selections.has(code)) ?? [];
  const current =
    !selection.system && homes.length === 1 ? { ...selection, system: homes[0] } : selection;
  const value = choiceValue(current);

  const options: FilterSelectOption[] = [
    { value: "", label: allLabel, title: titled(t("common.all")) },
  ];
  const fields: SelectOption[] = [{ value: "", label: allLabel }];
  if (!selections.has(value)) {
    // The address names a choice the list does not offer: show it rather than an empty control.
    const systemName = systems.find((item) => item.code === current.system)?.name ?? current.system;
    const label = [systemName, application?.name ?? current.applicationId]
      .filter(Boolean)
      .join(" › ");
    selections.set(value, current);
    options.push({ value, label, title: titled(label) });
    fields.push({ value, label });
  }

  const present = KIND_SECTIONS.flatMap(([kind, key]) => {
    const section = sections.get(kind);
    return section ? [{ key, ...section }] : [];
  });

  return {
    shown: systems.length > 0 || value !== "",
    value,
    options,
    groups: present.map(({ key, rows }) => ({
      label: present.length > 1 ? t(key) : undefined,
      options: rows,
    })),
    fieldOptions: [...fields, ...present.flatMap((section) => section.fields)],
    selectionOf: (next) => selections.get(next) ?? {},
  };
}
