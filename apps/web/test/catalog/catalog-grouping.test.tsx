import {
  createAdminCatalogItem,
  createCatalogItem,
  createGitLabSystemRef,
  createMeResponse,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function renderRoute(initialPath: string, locale: "en" | "ru" = "en") {
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });

  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale={locale}>
        <ThemeProvider>
          <ToastProvider closeLabel="Close">
            <RouterProvider router={router} />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { ...rendered, router, queryClient };
}

function getGroupHeaders(container: HTMLElement): Array<{ title: string; count: string }> {
  return Array.from(container.querySelectorAll("tbody tr.grp-row .grp")).map((el) => ({
    title: el.querySelector("b")?.textContent?.trim() ?? "",
    count: el.querySelector(".gc")?.textContent?.trim() ?? "",
  }));
}

function getGroupHeaderNotes(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("tbody tr.grp-row .grp .gn")).map(
    (el) => el.textContent?.trim() ?? "",
  );
}

function getRowNames(container: HTMLElement): string[] {
  return Array.from(
    container.querySelectorAll("tbody tr:not(.grp-row) td.col-main a.row-link"),
  ).map((el) => el.textContent?.trim() ?? "");
}

describe("catalog row metadata", () => {
  const describedItem = createCatalogItem({
    code: "dashboards-editors",
    name: "Dashboard Editor",
    description: "Create and edit dashboards",
    nameParts: { app: "dashboards", role: "editor", rank: 2 },
  });

  async function renderCatalogRow(item: typeof describedItem) {
    mockServer.use(
      http.get("*/api/catalog", () => HttpResponse.json({ items: [item], nextCursor: null })),
    );
    const { container } = renderRoute("/catalog");
    const row = (await screen.findByRole("link", { name: item.name })).closest("tr");
    if (!row) throw new Error("Missing catalog row");
    return { row: within(row), rowEl: row, container };
  }

  it("keeps the system name, hides the group path for a described item with a level tag, and omits Holders", async () => {
    const { row, container } = await renderCatalogRow(describedItem);

    expect(row.queryByText(describedItem.code, { exact: false })).toBeNull();
    expect(row.getByText(describedItem.system.name)).toBeDefined();
    expect(row.getByText("editor")).toBeDefined();
    expect(row.getByText("Create and edit dashboards")).toBeDefined();
    expect(screen.queryByRole("columnheader", { name: "Holders" })).toBeNull();
    expect(container.querySelector("td[data-label='Holders']")).toBeNull();
  });

  it.each([
    ["without a description", { description: undefined }],
    ["with a blank description", { description: "  " }],
    ["without a level tag", { nameParts: undefined, tags: ["monitoring"] }],
    [
      "with extra words in the code",
      {
        name: "Corporate VPN",
        code: "corp-vpn-full",
        description: "Full VPN access",
        nameParts: undefined,
      },
    ],
  ])("keeps the group code for an item %s", async (_case, overrides) => {
    const item = { ...describedItem, ...overrides };
    const { row } = await renderCatalogRow(item);

    expect(row.queryByText(`${item.system.name} · ${item.code}`)).not.toBeNull();
  });

  it.each([
    [
      "when the title equals the code",
      { name: "dashboards-editors", code: "dashboards-editors", description: undefined },
    ],
    [
      "when every code word appears in the title",
      { name: "QA Team", code: "qa-team", description: "QA access", nameParts: undefined },
    ],
  ])("hides the group code %s", async (_case, overrides) => {
    const item = { ...describedItem, ...overrides };
    const { row } = await renderCatalogRow(item);

    expect(row.queryByText(`${item.system.name} · ${item.code}`)).toBeNull();
    expect(row.getByText(item.system.name)).toBeDefined();
  });

  it("hides the level tag when it matches the title case-insensitively", async () => {
    const { row, rowEl } = await renderCatalogRow(
      createCatalogItem({
        name: "Developer",
        code: "argocd-insight-developer",
        description: undefined,
        nameParts: { app: "argocd", team: "insight", role: "developer", rank: 2 },
      }),
    );

    expect(rowEl.querySelector(".tag")).toBeNull();
    expect(row.getByText("Keycloak · argocd-insight-developer")).toBeDefined();
  });

  it("hides nested-group code under app header and hides system under system header in /catalog", async () => {
    const kc = createSystemSummaryRef();
    const gl = createGitLabSystemRef();
    const items = [
      createCatalogItem({
        id: 1,
        system: kc,
        name: "developer",
        code: "argocd-insight-developer",
        description: undefined,
        nameParts: { app: "argocd", team: "insight", role: "developer", rank: 2 },
      }),
      createCatalogItem({
        id: 2,
        system: kc,
        name: "argocd-insight-admin",
        code: "argocd-insight-admin",
        description: undefined,
        nameParts: { app: "argocd", team: "insight", role: "admin", rank: 3 },
      }),
      createCatalogItem({
        id: 3,
        system: kc,
        name: "Corporate VPN",
        code: "corp-vpn-full",
        description: undefined,
        nameParts: undefined,
      }),
      createCatalogItem({
        id: 4,
        system: kc,
        name: "Grafana Viewer",
        code: "grafana-viewer",
        nameParts: { app: "grafana", role: "viewer", rank: 1 },
      }),
      createCatalogItem({
        id: 5,
        system: kc,
        name: "Grafana Editor",
        code: "grafana-editor",
        nameParts: { app: "grafana", role: "editor", rank: 2 },
      }),
      createCatalogItem({
        id: 6,
        system: gl,
        name: "Platform Maintainer",
        code: "platform-maintainers",
        nameParts: undefined,
      }),
      createCatalogItem({
        id: 7,
        system: kc,
        name: "QA Team",
        code: "qa-team",
        nameParts: undefined,
      }),
      createCatalogItem({
        id: 8,
        system: kc,
        name: "Error Tracker",
        code: "sentry-prod-maintainer",
        description: undefined,
        nameParts: { app: "sentry", env: "prod", role: "maintainer", rank: 2 },
      }),
    ];

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
      ),
      http.get("*/api/systems", () => HttpResponse.json({ items: [kc, gl] })),
      http.get("*/api/catalog", () => HttpResponse.json({ items, nextCursor: null })),
    );

    renderRoute("/catalog", "en");
    const devRowEl = (await screen.findByRole("link", { name: "developer" })).closest("tr");
    const flatRowEl = screen.getByRole("link", { name: "argocd-insight-admin" }).closest("tr");
    const vpnRowEl = screen.getByRole("link", { name: "Corporate VPN" }).closest("tr");
    const sentryRowEl = screen.getByRole("link", { name: "Error Tracker" }).closest("tr");
    if (!devRowEl || !flatRowEl || !vpnRowEl || !sentryRowEl) {
      throw new Error("Missing catalog rows");
    }

    expect(devRowEl.querySelector(".tag")).toBeNull();
    expect(within(devRowEl).getByText(kc.name)).toBeDefined();
    expect(within(devRowEl).queryByText("argocd-insight-developer", { exact: false })).toBeNull();

    expect(within(flatRowEl).getByText("admin")).toBeDefined();
    expect(within(flatRowEl).getByText(kc.name)).toBeDefined();
    expect(within(flatRowEl).queryByText(`${kc.name} · argocd-insight-admin`)).toBeNull();

    expect(within(vpnRowEl).getByText("corp-vpn-full")).toBeDefined();
    expect(within(vpnRowEl).queryByText(kc.name, { exact: false })).toBeNull();

    expect(within(sentryRowEl).getByText("maintainer")).toBeDefined();
    expect(within(sentryRowEl).getByText(kc.name)).toBeDefined();
    expect(within(sentryRowEl).queryByText("sentry-prod-maintainer", { exact: false })).toBeNull();

    const groupFieldset = screen.getByRole("group", { name: "Group by" });
    fireEvent.click(within(groupFieldset).getByRole("button", { name: "System" }));

    await waitFor(() => {
      const devSysRow = screen.getByRole("link", { name: "developer" }).closest("tr");
      expect(devSysRow).not.toBeNull();
      expect(within(devSysRow as HTMLElement).getByText("argocd-insight-developer")).toBeDefined();
    });

    const devSysRow = screen.getByRole("link", { name: "developer" }).closest("tr") as HTMLElement;
    const flatSysRow = screen
      .getByRole("link", { name: "argocd-insight-admin" })
      .closest("tr") as HTMLElement;
    const vpnSysRow = screen
      .getByRole("link", { name: "Corporate VPN" })
      .closest("tr") as HTMLElement;
    const sentrySysRow = screen
      .getByRole("link", { name: "Error Tracker" })
      .closest("tr") as HTMLElement;

    expect(within(devSysRow).queryByText(kc.name, { exact: false })).toBeNull();
    expect(within(flatSysRow).queryByText(kc.name, { exact: false })).toBeNull();
    expect(flatSysRow.querySelector("span.sm.mu.mono")).toBeNull();
    expect(within(vpnSysRow).getByText("corp-vpn-full")).toBeDefined();
    expect(within(vpnSysRow).queryByText(kc.name, { exact: false })).toBeNull();
    expect(within(sentrySysRow).getByText("sentry-prod-maintainer")).toBeDefined();
    expect(within(sentrySysRow).queryByText(kc.name, { exact: false })).toBeNull();
  });

  it("shares row rules, shows descriptions, and omits group notes in /admin/catalog", async () => {
    const kc = createSystemSummaryRef();
    const gl = createGitLabSystemRef();
    const items = [
      createAdminCatalogItem({
        id: 1,
        system: kc,
        name: "developer",
        code: "argocd-insight-developer",
        description: "Deploy insight services",
        nameParts: { app: "argocd", team: "insight", role: "developer", rank: 2 },
      }),
      createAdminCatalogItem({
        id: 2,
        system: kc,
        name: "viewer",
        code: "argocd-insight-viewer",
        description: undefined,
        nameParts: { app: "argocd", team: "insight", role: "viewer", rank: 1 },
      }),
      createAdminCatalogItem({
        id: 3,
        system: kc,
        name: "argocd-insight-admin",
        code: "argocd-insight-admin",
        description: undefined,
        nameParts: { app: "argocd", team: "insight", role: "admin", rank: 3 },
      }),
      createAdminCatalogItem({
        id: 4,
        system: kc,
        name: "Corporate VPN",
        code: "corp-vpn-full",
        description: "Full corporate VPN",
        nameParts: undefined,
      }),
      createAdminCatalogItem({
        id: 5,
        system: kc,
        name: "Grafana Editor",
        code: "grafana-editor",
        description: "Edit Grafana dashboards",
        nameParts: { app: "grafana", role: "editor", rank: 2 },
      }),
      createAdminCatalogItem({
        id: 6,
        system: gl,
        name: "Platform Maintainer",
        code: "platform-maintainers",
        description: "Maintain platform repositories",
        nameParts: undefined,
      }),
      createAdminCatalogItem({
        id: 7,
        system: kc,
        name: "QA Team",
        code: "qa-team",
        description: undefined,
        nameParts: undefined,
      }),
    ];

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
      ),
      http.get("*/api/systems", () => HttpResponse.json({ items: [kc, gl] })),
      http.get("*/api/admin/catalog", () => HttpResponse.json({ items, nextCursor: null })),
    );

    const { container } = renderRoute("/admin/catalog", "en");
    const devRowEl = (await screen.findByRole("link", { name: "developer" })).closest("tr");
    const viewerRowEl = screen.getByRole("link", { name: "viewer" }).closest("tr");
    const vpnRowEl = screen.getByRole("link", { name: "Corporate VPN" }).closest("tr");
    if (!devRowEl || !viewerRowEl || !vpnRowEl) throw new Error("Missing admin catalog rows");

    expect(getGroupHeaderNotes(container)).toEqual([]);

    expect(devRowEl.querySelector(".tag")).toBeNull();
    expect(within(devRowEl).getByText(kc.name)).toBeDefined();
    expect(within(devRowEl).queryByText("argocd-insight-developer", { exact: false })).toBeNull();
    expect(within(devRowEl).getByText("Deploy insight services")).toBeDefined();

    expect(viewerRowEl.querySelector(".tag")).toBeNull();
    expect(within(viewerRowEl).getByText(kc.name)).toBeDefined();
    expect(within(viewerRowEl).queryByText("argocd-insight-viewer", { exact: false })).toBeNull();

    expect(within(vpnRowEl).getByText("corp-vpn-full")).toBeDefined();
    expect(within(vpnRowEl).queryByText(kc.name, { exact: false })).toBeNull();
    expect(within(vpnRowEl).getByText("Full corporate VPN")).toBeDefined();

    const groupFieldset = screen.getByRole("group", { name: "Group by" });
    fireEvent.click(within(groupFieldset).getByRole("button", { name: "System" }));

    await waitFor(() => {
      const viewerSysRow = screen.getByRole("link", { name: "viewer" }).closest("tr");
      expect(viewerSysRow).not.toBeNull();
      expect(within(viewerSysRow as HTMLElement).getByText("argocd-insight-viewer")).toBeDefined();
    });

    const viewerSysRow = screen.getByRole("link", { name: "viewer" }).closest("tr") as HTMLElement;
    const devSysRow = screen.getByRole("link", { name: "developer" }).closest("tr") as HTMLElement;
    expect(within(viewerSysRow).queryByText(kc.name, { exact: false })).toBeNull();
    expect(within(devSysRow).queryByText(kc.name, { exact: false })).toBeNull();
    expect(within(devSysRow).queryByText("argocd-insight-developer", { exact: false })).toBeNull();
  });
});

describe("@dopusk/web catalog application grouping (#80)", () => {
  it("groups /catalog by application with ordered roles, role badges, system fallback groups last, and persists switch", async () => {
    const kc = createSystemSummaryRef();
    const gl = createGitLabSystemRef();
    const items = [
      createCatalogItem({
        id: 1,
        system: kc,
        code: "airflow-admin",
        nameParts: { app: "airflow", role: "admin", rank: 3 },
        name: "airflow-admin",
      }),
      createCatalogItem({
        id: 2,
        system: kc,
        code: "airflow-user",
        nameParts: { app: "airflow", role: "user", rank: 2 },
        name: "airflow-user",
      }),
      createCatalogItem({
        id: 3,
        system: kc,
        code: "airflow-viewer",
        nameParts: { app: "airflow", role: "viewer", rank: 1 },
        name: "airflow-viewer",
      }),
      createCatalogItem({
        id: 4,
        system: kc,
        code: "grafana-admin",
        nameParts: { app: "grafana", role: "admin", rank: 3 },
        name: "grafana-admin",
      }),
      createCatalogItem({
        id: 5,
        system: kc,
        code: "grafana-viewer",
        nameParts: { app: "grafana", role: "viewer", rank: 1 },
        name: "grafana-viewer",
      }),
      createCatalogItem({ id: 6, system: gl, code: "gitlab-core", name: "Core Repository" }),
      createCatalogItem({ id: 7, system: kc, code: "vpn", name: "Corporate VPN" }),
    ];

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
      ),
      http.get("*/api/systems", () => HttpResponse.json({ items: [kc, gl] })),
      http.get("*/api/catalog", () => HttpResponse.json({ items, nextCursor: null })),
    );

    const { container, unmount } = renderRoute("/catalog", "en");
    await screen.findByRole("link", { name: "airflow-admin" });

    expect(getGroupHeaders(container)).toEqual([
      { title: "airflow", count: "3" },
      { title: "grafana", count: "2" },
      { title: gl.name, count: "1" },
      { title: kc.name, count: "1" },
    ]);
    expect(getGroupHeaderNotes(container)).toEqual([]);

    expect(getRowNames(container)).toEqual([
      "airflow-viewer",
      "airflow-user",
      "airflow-admin",
      "grafana-viewer",
      "grafana-admin",
      "Core Repository",
      "Corporate VPN",
    ]);

    const adminRow = screen.getByRole("link", { name: "airflow-admin" }).closest("tr");
    expect(adminRow).not.toBeNull();
    expect(within(adminRow as HTMLElement).getByText("admin")).toBeDefined();
    expect(within(adminRow as HTMLElement).getByText(kc.name)).toBeDefined();
    expect(within(adminRow as HTMLElement).queryByText(`${kc.name} · airflow-admin`)).toBeNull();

    const vpnRow = screen.getByRole("link", { name: "Corporate VPN" }).closest("tr");
    expect(vpnRow).not.toBeNull();
    expect(vpnRow?.querySelector(".tag")).toBeNull();

    const groupFieldset = screen.getByRole("group", { name: "Group by" });
    fireEvent.click(within(groupFieldset).getByRole("button", { name: "System" }));

    await waitFor(() => {
      expect(getGroupHeaders(container)).toEqual([
        { title: kc.name, count: "6" },
        { title: gl.name, count: "1" },
      ]);
    });
    expect(getGroupHeaderNotes(container)).toEqual([]);

    unmount();

    const remounted = renderRoute("/catalog", "en");
    await screen.findByRole("link", { name: "airflow-admin" });
    expect(getGroupHeaders(remounted.container)).toEqual([
      { title: kc.name, count: "6" },
      { title: gl.name, count: "1" },
    ]);
  });

  it("groups /admin/catalog by application and merges Show more pages into groups", async () => {
    const kc = createSystemSummaryRef();
    const gl = createGitLabSystemRef();
    const page1 = [
      createAdminCatalogItem({
        id: 101,
        system: kc,
        code: "airflow-admin",
        nameParts: { app: "airflow", role: "admin", rank: 3 },
        name: "Airflow Admin",
      }),
      createAdminCatalogItem({
        id: 102,
        system: kc,
        code: "airflow-user",
        nameParts: { app: "airflow", role: "user", rank: 2 },
        name: "Airflow User",
      }),
      createAdminCatalogItem({ id: 106, system: gl, code: "gitlab-core", name: "Core Repository" }),
      createAdminCatalogItem({ id: 107, system: kc, code: "vpn", name: "Corporate VPN" }),
      createAdminCatalogItem({
        id: 103,
        system: kc,
        code: "grafana-admin",
        nameParts: { app: "grafana", role: "admin", rank: 3 },
        name: "Grafana Admin",
      }),
      createAdminCatalogItem({
        id: 104,
        system: kc,
        code: "grafana-editor",
        nameParts: { app: "grafana", role: "editor", rank: 2 },
        name: "Grafana Editor",
      }),
      createAdminCatalogItem({
        id: 105,
        system: kc,
        code: "grafana-viewer",
        nameParts: { app: "grafana", role: "viewer", rank: 1 },
        name: "Grafana Viewer",
      }),
    ];
    const page2 = [
      createAdminCatalogItem({
        id: 108,
        system: kc,
        code: "airflow-viewer",
        nameParts: { app: "airflow", role: "viewer", rank: 1 },
        name: "Read-only Airflow",
      }),
    ];

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "ru" })),
      ),
      http.get("*/api/systems", () => HttpResponse.json({ items: [kc, gl] })),
      http.get("*/api/admin/catalog", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        if (cursor === "p2") {
          return HttpResponse.json({ items: page2, nextCursor: null });
        }
        return HttpResponse.json({ items: page1, nextCursor: "p2" });
      }),
    );

    const { container } = renderRoute("/admin/catalog", "ru");
    await screen.findByRole("link", { name: "Airflow Admin" });

    expect(getGroupHeaders(container)).toEqual([
      { title: "airflow", count: "2" },
      { title: "grafana", count: "3" },
      { title: gl.name, count: "1" },
      { title: kc.name, count: "1" },
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Показать ещё" }));
    await screen.findByRole("link", { name: "Read-only Airflow" });

    expect(getGroupHeaders(container)).toEqual([
      { title: "airflow", count: "3" },
      { title: "grafana", count: "3" },
      { title: gl.name, count: "1" },
      { title: kc.name, count: "1" },
    ]);
    expect(getRowNames(container).slice(0, 3)).toEqual([
      "Read-only Airflow",
      "Airflow User",
      "Airflow Admin",
    ]);

    const groupFieldset = screen.getByRole("group", { name: "Группировка" });
    fireEvent.click(within(groupFieldset).getByRole("button", { name: "Система" }));

    await waitFor(() => {
      expect(getGroupHeaders(container)).toEqual([
        { title: kc.name, count: "7" },
        { title: gl.name, count: "1" },
      ]);
    });
  });

  it("appends /catalog Show more pages into application groups and keeps the cursor out of the address", async () => {
    const kc = createSystemSummaryRef();
    const gl = createGitLabSystemRef();
    const requestedCursors: Array<string | null> = [];
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
      ),
      http.get("*/api/systems", () => HttpResponse.json({ items: [kc, gl] })),
      http.get("*/api/catalog", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        requestedCursors.push(cursor);
        return HttpResponse.json(
          cursor === "p2"
            ? {
                items: [
                  createCatalogItem({
                    id: 3,
                    system: kc,
                    code: "airflow-viewer",
                    nameParts: { app: "airflow", role: "viewer", rank: 1 },
                    name: "airflow-viewer",
                  }),
                ],
                nextCursor: null,
              }
            : {
                items: [
                  createCatalogItem({
                    id: 1,
                    system: kc,
                    code: "airflow-admin",
                    nameParts: { app: "airflow", role: "admin", rank: 3 },
                    name: "airflow-admin",
                  }),
                  createCatalogItem({
                    id: 2,
                    system: kc,
                    code: "airflow-user",
                    nameParts: { app: "airflow", role: "user", rank: 2 },
                    name: "airflow-user",
                  }),
                  createCatalogItem({
                    id: 4,
                    system: kc,
                    code: "grafana-admin",
                    nameParts: { app: "grafana", role: "admin", rank: 3 },
                    name: "grafana-admin",
                  }),
                  createCatalogItem({
                    id: 5,
                    system: kc,
                    code: "grafana-viewer",
                    nameParts: { app: "grafana", role: "viewer", rank: 1 },
                    name: "grafana-viewer",
                  }),
                  createCatalogItem({
                    id: 6,
                    system: gl,
                    code: "gitlab-core",
                    name: "Core Repository",
                  }),
                  createCatalogItem({ id: 7, system: kc, code: "vpn", name: "Corporate VPN" }),
                  createCatalogItem({ id: 8, system: kc, code: "jira", name: "Jira" }),
                ],
                nextCursor: "p2",
              },
        );
      }),
    );

    const { container, router } = renderRoute("/catalog");
    await screen.findByRole("link", { name: "airflow-admin" });

    expect(getGroupHeaders(container)).toEqual([
      { title: "airflow", count: "2" },
      { title: "grafana", count: "2" },
      { title: gl.name, count: "1" },
      { title: kc.name, count: "2" },
    ]);
    expect(screen.queryByRole("link", { name: "airflow-viewer" })).toBeNull();
    const showMore = screen.getByRole("button", { name: "Show more" });
    expect(document.querySelector(".summary .sum-n")?.textContent).toBe("7+");
    expect(screen.getByText("Showing 7+ items")).toBeDefined();

    fireEvent.click(showMore);
    await screen.findByRole("link", { name: "airflow-viewer" });

    expect(getGroupHeaders(container)).toEqual([
      { title: "airflow", count: "3" },
      { title: "grafana", count: "2" },
      { title: gl.name, count: "1" },
      { title: kc.name, count: "2" },
    ]);
    expect(getRowNames(container)).toEqual([
      "airflow-viewer",
      "airflow-user",
      "airflow-admin",
      "grafana-viewer",
      "grafana-admin",
      "Core Repository",
      "Corporate VPN",
      "Jira",
    ]);
    expect(document.querySelector(".summary .sum-n")?.textContent).toBe("8");
    expect(screen.getByText("Showing 8 items")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(requestedCursors).toEqual([null, "p2"]);
    expect(router.state.location.search).toEqual({});
    expect(router.state.location.href).toBe("/catalog");
  });

  it("groups unmatched GitLab items under GitLab with localized location paths and shows path in cart", async () => {
    const kc = createSystemSummaryRef();
    const gl = createGitLabSystemRef();
    const items = [
      createCatalogItem({
        id: 1,
        system: kc,
        code: "grafana-viewer",
        name: "Grafana Viewer",
        nameParts: { app: "grafana", role: "viewer", rank: 1 },
      }),
      createCatalogItem({
        id: 2,
        system: kc,
        code: "grafana-editor",
        name: "Grafana Editor",
        nameParts: { app: "grafana", role: "editor", rank: 2 },
      }),
      createCatalogItem({
        id: 3,
        system: gl,
        code: "group-data-backend",
        name: "backend",
        location: { kind: "group", path: "data / backend" },
      }),
      createCatalogItem({
        id: 4,
        system: gl,
        code: "project-devops-images-keycloak",
        name: "keycloak",
        location: { kind: "project", path: "devops / images / keycloak" },
      }),
      createCatalogItem({
        id: 5,
        system: gl,
        code: "group-platform",
        name: "platform",
        location: { kind: "group", path: "platform" },
      }),
      createCatalogItem({
        id: 6,
        system: kc,
        code: "vpn-access",
        name: "VPN",
      }),
      createCatalogItem({
        id: 7,
        system: kc,
        code: "billing-ro",
        name: "Billing",
      }),
    ];

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "ru" })),
      ),
      http.get("*/api/systems", () => HttpResponse.json({ items: [kc, gl] })),
      http.get("*/api/catalog", () => HttpResponse.json({ items, nextCursor: null })),
    );

    const { container } = renderRoute("/catalog", "ru");
    await screen.findByRole("link", { name: "backend" });

    expect(getGroupHeaders(container)).toEqual([
      { title: "grafana", count: "2" },
      { title: gl.name, count: "3" },
      { title: kc.name, count: "2" },
    ]);

    const groupRow = screen.getByRole("link", { name: "backend" }).closest("tr") as HTMLElement;
    const projectRow = screen.getByRole("link", { name: "keycloak" }).closest("tr") as HTMLElement;

    const groupSubtitle = within(groupRow).getByText("Группа · data / backend");
    expect(groupSubtitle.getAttribute("title")).toContain("group-data-backend");
    expect(within(groupRow).queryByText("GitLab", { exact: false })).toBeNull();

    const projectSubtitle = within(projectRow).getByText("Проект · devops / images / keycloak");
    expect(projectSubtitle.getAttribute("title")).toContain("project-devops-images-keycloak");
    expect(within(projectRow).queryByText("GitLab", { exact: false })).toBeNull();

    fireEvent.click(
      within(projectRow).getByRole("button", { name: "Добавить в\u00a0заявку: keycloak" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Оформить заявку" }));

    const dialog = within(await screen.findByRole("dialog"));
    const cartSubtitle = dialog.getByText("GitLab · Проект · devops / images / keycloak");
    expect(cartSubtitle.getAttribute("title")).toContain("project-devops-images-keycloak");
  });
});
