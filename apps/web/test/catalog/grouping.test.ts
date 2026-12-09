import { afterEach, describe, expect, it } from "vitest";
import {
  CATALOG_GROUP_MODE_STORAGE_KEY,
  type CatalogGroupableItem,
  groupCatalogRows,
  readStoredGroupMode,
  writeStoredGroupMode,
} from "../../src/features/catalog/grouping";

function makeItem(
  code: string,
  opts?: {
    name?: string;
    systemCode?: string;
    systemName?: string;
    nameParts?: CatalogGroupableItem["nameParts"];
  },
): CatalogGroupableItem {
  return {
    code,
    name: opts?.name ?? code,
    nameParts: opts?.nameParts,
    system: {
      code: opts?.systemCode ?? "keycloak",
      name: opts?.systemName ?? "Keycloak",
    },
  };
}

afterEach(() => {
  window.localStorage.clear();
});

describe("groupCatalogRows", () => {
  it("groups matched items by application and falls back to sorted system groups without Other", () => {
    const lead = makeItem("ops-lead", {
      nameParts: { app: "Airflow", role: "lead", rank: 7, env: "dev" },
    });
    const read = makeItem("ops-read", {
      nameParts: { app: "Airflow", role: "audit", rank: 2, env: "dev" },
    });
    const prod = makeItem("ops-prod", {
      nameParts: { app: "Airflow", role: "lead", rank: 7, env: "prod" },
    });
    const grafana = makeItem("dashboard", { nameParts: { app: "Grafana", role: "read", rank: 1 } });
    const unmatched = makeItem("airflow-admin");
    const vpn = makeItem("vpn", { systemCode: "gitlab", systemName: "GitLab" });

    const groups = groupCatalogRows([grafana, prod, lead, unmatched, read, vpn], (item) => item, {
      mode: "app",
    });

    expect(groups.map(({ title, groupKind, rows }) => ({ title, groupKind, rows }))).toEqual([
      { title: "Airflow · dev", groupKind: "app", rows: [read, lead] },
      { title: "Airflow · prod", groupKind: "app", rows: [prod] },
      { title: "Grafana", groupKind: "app", rows: [grafana] },
      { title: "GitLab", groupKind: "system", rows: [vpn] },
      { title: "Keycloak", groupKind: "system", rows: [unmatched] },
    ]);
    expect(groups.every((group) => !("note" in group))).toBe(true);
  });

  it("names a group after the application of the directory and keeps the parsed names for the rest", () => {
    const grafana = { id: "a-grafana", slug: "grafana", name: "Grafana", mark: null };
    const billing = { id: "a-billing", slug: "billing", name: "Billing", mark: "1" };
    const editor = {
      ...makeItem("grafana-editor", {
        nameParts: { app: "grafana", role: "editor", rank: 2 },
      }),
      application: grafana,
    };
    const viewer = {
      ...makeItem("grafana-viewer", {
        nameParts: { app: "grafana", role: "viewer", rank: 1 },
      }),
      application: grafana,
    };
    // The parsed name says Grafana, the directory says Billing: the directory wins.
    const invoices = {
      ...makeItem("billing-invoices", {
        systemCode: "gitlab",
        systemName: "GitLab",
        nameParts: { app: "grafana", role: "admin", rank: 9 },
      }),
      application: billing,
    };
    const airflow = makeItem("airflow-lead", {
      nameParts: { app: "Airflow", role: "lead", rank: 7 },
    });
    const vpn = makeItem("vpn");
    const items = [editor, airflow, invoices, viewer, vpn];

    const groups = groupCatalogRows(items, (item) => item, { mode: "app" });

    expect(
      groups.map(({ key, title, groupKind, application, rows }) => ({
        key,
        title,
        groupKind,
        application: application?.slug,
        rows,
      })),
    ).toEqual([
      {
        key: 'app:["Airflow",null,null]',
        title: "Airflow",
        groupKind: "app",
        application: undefined,
        rows: [airflow],
      },
      {
        key: "application:a-billing",
        title: "Billing",
        groupKind: "app",
        application: "billing",
        rows: [invoices],
      },
      {
        key: "application:a-grafana",
        title: "Grafana",
        groupKind: "app",
        application: "grafana",
        rows: [viewer, editor],
      },
      {
        key: "sys:keycloak",
        title: "Keycloak",
        groupKind: "system",
        application: undefined,
        rows: [vpn],
      },
    ]);

    // Grouping by system ignores the directory.
    const bySystem = groupCatalogRows(items, (item) => item, { mode: "system" });
    expect(bySystem.map(({ title, groupKind, rows }) => ({ title, groupKind, rows }))).toEqual([
      { title: "Keycloak", groupKind: "system", rows: [editor, airflow, viewer, vpn] },
      { title: "GitLab", groupKind: "system", rows: [invoices] },
    ]);
    expect(bySystem.every((group) => !("application" in group))).toBe(true);
  });

  it("restores system grouping in first-seen order", () => {
    const items = [
      makeItem("grafana-admin", { systemCode: "keycloak", systemName: "Keycloak" }),
      makeItem("gitlab-core", { systemCode: "gitlab", systemName: "GitLab" }),
      makeItem("grafana-viewer", { systemCode: "keycloak", systemName: "Keycloak" }),
    ];

    const groups = groupCatalogRows(items, (item) => item, {
      mode: "system",
    });

    expect(groups).toEqual([
      {
        key: "sys:keycloak",
        title: "Keycloak",
        groupKind: "system",
        rows: [items[0], items[2]],
      },
      {
        key: "sys:gitlab",
        title: "GitLab",
        groupKind: "system",
        rows: [items[1]],
      },
    ]);
  });
});

describe("stored group mode preference", () => {
  it("defaults to app and persists system locally", () => {
    expect(readStoredGroupMode(CATALOG_GROUP_MODE_STORAGE_KEY)).toBe("app");
    writeStoredGroupMode(CATALOG_GROUP_MODE_STORAGE_KEY, "system");
    expect(readStoredGroupMode(CATALOG_GROUP_MODE_STORAGE_KEY)).toBe("system");
    window.localStorage.setItem(CATALOG_GROUP_MODE_STORAGE_KEY, "unexpected");
    expect(readStoredGroupMode(CATALOG_GROUP_MODE_STORAGE_KEY)).toBe("app");
  });
});
