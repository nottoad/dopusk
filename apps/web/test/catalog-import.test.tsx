import {
  type ImportGroupsApplyBody,
  importGroupsApplyBodySchema,
  importGroupsPreviewResponseSchema,
} from "@dopusk/contract";
import {
  createAdminSystemSummary,
  createImportGroupPreviewItem,
  createImportGroupsPreviewResponse,
  createMeResponse,
} from "@dopusk/contract/testing";
import { translate } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { getResponse, HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { createCatalogAdminDevHandlers } from "../src/mocks/catalogAdmin";
import { resetMockState } from "../src/mocks/controller";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

const SKIPPED_REASON =
  "Not imported: the group has a forbidden role. Remove the role in the system or add the group to the exclusion list.";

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

function createGitLabAutoSelectGroups(extraRecommendedCount = 0) {
  const root = "group:eng";
  const core = "group:eng/core";
  const frontend = "group:eng/frontend";
  const portal = "project:eng/frontend/portal";
  const isolatedRoot = "group:ops";
  const isolatedChild = "group:ops/alerts";

  const extra = Array.from({ length: extraRecommendedCount }, (_, index) =>
    createImportGroupPreviewItem({
      path: `project:eng/frontend/service-${index + 1}`,
      name: `Service ${index + 1}`,
      roles: [],
      members: 2,
      parentPath: frontend,
      covered: 1,
      elevated: 1,
      onlyHere: 0,
      recommended: true,
      suggestedAccessLevel: "developer",
    }),
  );

  return {
    root,
    core,
    frontend,
    portal,
    isolatedRoot,
    isolatedChild,
    groups: [
      createImportGroupPreviewItem({
        path: root,
        name: "Engineering",
        roles: [],
        members: 8,
        parentPath: null,
        covered: 0,
        elevated: 0,
        onlyHere: 8,
        recommended: true,
        suggestedAccessLevel: "developer",
      }),
      createImportGroupPreviewItem({
        path: core,
        name: "Core",
        roles: [],
        members: 4,
        parentPath: root,
        covered: 2,
        elevated: 1,
        onlyHere: 1,
        recommended: true,
        suggestedAccessLevel: "maintainer",
      }),
      createImportGroupPreviewItem({
        path: frontend,
        name: "Frontend",
        roles: [],
        members: 6,
        parentPath: root,
        covered: 6,
        elevated: 0,
        onlyHere: 0,
        recommended: false,
        suggestedAccessLevel: "reporter",
      }),
      createImportGroupPreviewItem({
        path: portal,
        name: "Portal",
        roles: [],
        members: 5,
        parentPath: frontend,
        covered: 2,
        elevated: 1,
        onlyHere: 2,
        recommended: true,
        suggestedAccessLevel: "developer",
      }),
      ...extra,
      createImportGroupPreviewItem({
        path: isolatedRoot,
        name: "Operations",
        roles: [],
        members: 3,
        parentPath: null,
        covered: 0,
        elevated: 0,
        onlyHere: 3,
        recommended: true,
        suggestedAccessLevel: "developer",
      }),
      createImportGroupPreviewItem({
        path: isolatedChild,
        name: "Alerts",
        roles: [],
        members: 2,
        parentPath: isolatedRoot,
        covered: 2,
        elevated: 0,
        onlyHere: 0,
        recommended: false,
        suggestedAccessLevel: null,
      }),
    ],
  };
}

describe("@dopusk/web catalog-import groups step", () => {
  it("shows the skip reason on a skipped group and leaves it out of apply", async () => {
    const appliedPaths: string[][] = [];
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", owns: [], adminCount: 2 })),
      ),
      http.post("*/api/admin/catalog/import/apply", async ({ request }) => {
        const body = importGroupsApplyBodySchema.parse(await request.json());
        appliedPaths.push(body.paths);
        return HttpResponse.json({ created: body.paths.length, skipped: 0, disappeared: [] });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const skippedRow = await screen.findByRole("row", { name: /Platform Owners/ });
    const selectableRow = screen.getByRole("row", { name: /Billing Viewers/ });

    expect(within(skippedRow).getByText("New")).toBeDefined();
    expect(within(skippedRow).getByText(SKIPPED_REASON)).toBeDefined();
    expect(within(skippedRow).queryByRole("checkbox")).toBeNull();
    expect(within(selectableRow).getByRole("checkbox")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Import" }));

    await waitFor(() => expect(appliedPaths).toHaveLength(1));
    expect(appliedPaths[0]).toContain("/billing/viewers");
    expect(appliedPaths[0]).not.toContain("/platform/owners");
  });

  it("uses the suggested level and lets the admin choose a level for each GitLab object", async () => {
    const group = "group:team";
    const project = "project:team/app";
    const submissions: ImportGroupsApplyBody[] = [];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" })],
        }),
      ),
      http.get("*/api/admin/catalog/import/preview", () =>
        HttpResponse.json(
          createImportGroupsPreviewResponse({
            system: "gitlab",
            groups: [
              createImportGroupPreviewItem({
                path: group,
                name: "Team",
                roles: [],
                suggestedAccessLevel: "developer",
              }),
              createImportGroupPreviewItem({
                path: project,
                name: "App",
                roles: [],
                members: 0,
                suggestedAccessLevel: null,
              }),
            ],
          }),
        ),
      ),
      http.post("*/api/admin/catalog/import/apply", async ({ request }) => {
        submissions.push(importGroupsApplyBodySchema.parse(await request.json()));
        return HttpResponse.json({ created: 2, skipped: 0, disappeared: [] });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import?system=gitlab"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const groupLevel = await screen.findByRole<HTMLSelectElement>("combobox", {
      name: "Access level for Team",
    });
    const projectLevel = screen.getByRole<HTMLSelectElement>("combobox", {
      name: "Access level for App",
    });
    expect(groupLevel.value).toBe("developer");
    expect(projectLevel.value).toBe("");
    const projectSelection = within(
      screen.getByRole("row", { name: /project:team\/app/ }),
    ).getByRole<HTMLInputElement>("checkbox");
    expect(projectSelection.checked).toBe(false);
    fireEvent.click(projectSelection);
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await screen.findByText("Choose an access level for each selected item.");
    expect(submissions).toEqual([]);

    groupLevel.focus();
    fireEvent.change(groupLevel, { target: { value: "maintainer" } });
    expect(document.activeElement).toBe(groupLevel);
    fireEvent.change(projectLevel, { target: { value: "reporter" } });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(submissions).toEqual([
        {
          system: "gitlab",
          paths: [group, project],
          accessLevels: { [group]: "maintainer", [project]: "reporter" },
        },
      ]),
    );
  });

  it("keeps GitLab default-only submission when suggestedMaxLevel is present and untouched", async () => {
    const group = "group:team";
    const submissions: ImportGroupsApplyBody[] = [];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" })],
        }),
      ),
      http.get("*/api/admin/catalog/import/preview", () =>
        HttpResponse.json(
          createImportGroupsPreviewResponse({
            system: "gitlab",
            groups: [
              createImportGroupPreviewItem({
                path: group,
                name: "Team",
                roles: [],
                members: 3,
                recommended: true,
                accessLevels: ["guest", "reporter", "developer", "maintainer", "owner"],
                suggestedAccessLevel: "developer",
                suggestedMaxLevel: "maintainer",
              }),
            ],
          }),
        ),
      ),
      http.post("*/api/admin/catalog/import/apply", async ({ request }) => {
        submissions.push(importGroupsApplyBodySchema.parse(await request.json()));
        return HttpResponse.json({ created: 1, skipped: 0, disappeared: [] });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import?system=gitlab"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const groupLevel = await screen.findByRole<HTMLSelectElement>("combobox", {
      name: "Access level for Team",
    });
    const groupMaxLevel = screen.getByRole<HTMLSelectElement>("combobox", {
      name: "Maximum access level for Team",
    });
    expect(groupLevel.value).toBe("developer");
    expect(groupMaxLevel.value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(submissions).toEqual([
        {
          system: "gitlab",
          paths: [group],
          accessLevels: { [group]: "developer" },
        },
      ]),
    );
  });

  it("shows the suggestion reason when a recommended GitLab group has elevated owner members and no suggested level", async () => {
    const parent = "group:team";
    const sub = "group:team/owners";
    const submissions: ImportGroupsApplyBody[] = [];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" })],
        }),
      ),
      http.get("*/api/admin/catalog/import/preview", () =>
        HttpResponse.json(
          createImportGroupsPreviewResponse({
            system: "gitlab",
            groups: [
              createImportGroupPreviewItem({
                path: parent,
                name: "Team",
                roles: [],
                members: 2,
                parentPath: null,
                covered: 0,
                elevated: 0,
                onlyHere: 2,
                recommended: true,
                accessLevels: ["guest", "reporter", "developer", "maintainer", "owner"],
                suggestedAccessLevel: "developer",
                suggestedMaxLevel: "developer",
              }),
              createImportGroupPreviewItem({
                path: sub,
                name: "Team Owners",
                roles: [],
                members: 1,
                parentPath: parent,
                covered: 0,
                elevated: 1,
                onlyHere: 0,
                recommended: true,
                accessLevels: ["guest", "reporter", "developer", "maintainer", "owner"],
                suggestedAccessLevel: null,
                suggestedMaxLevel: null,
                suggestionReason: "owner_only",
              }),
            ],
          }),
        ),
      ),
      http.post("*/api/admin/catalog/import/apply", async ({ request }) => {
        submissions.push(importGroupsApplyBodySchema.parse(await request.json()));
        return HttpResponse.json({ created: 2, skipped: 0, disappeared: [] });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import?system=gitlab"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const subRow = await screen.findByRole("row", { name: /group:team\/owners/ });
    expect(within(subRow).getByText("Owner level is chosen manually")).toBeDefined();

    const subLevel = within(subRow).getByRole<HTMLSelectElement>("combobox", {
      name: "Access level for Team Owners",
    });
    expect(subLevel.value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await screen.findByText("Choose an access level for each selected item.");
    expect(submissions).toEqual([]);

    fireEvent.change(subLevel, { target: { value: "owner" } });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(submissions).toEqual([
        {
          system: "gitlab",
          paths: [parent, sub],
          accessLevels: { [parent]: "developer", [sub]: "owner" },
        },
      ]),
    );
  });

  it("blocks GitHub apply until a missing level is chosen and submits accessLevels and maxAccessLevels by path", async () => {
    const org = "org:engineering";
    const team = "team:engineering/docs";
    const submissions: ImportGroupsApplyBody[] = [];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [createAdminSystemSummary({ code: "github", name: "GitHub", type: "github" })],
        }),
      ),
      http.get("*/api/admin/catalog/import/preview", () =>
        HttpResponse.json(
          createImportGroupsPreviewResponse({
            system: "github",
            groups: [
              createImportGroupPreviewItem({
                path: org,
                name: "Engineering organization",
                roles: [],
                members: 9,
                accessLevels: ["member"],
                suggestedAccessLevel: "member",
              }),
              createImportGroupPreviewItem({
                path: team,
                name: "Documentation team",
                roles: [],
                members: 0,
                accessLevels: ["member", "maintainer"],
                suggestedAccessLevel: null,
              }),
            ],
          }),
        ),
      ),
      http.post("*/api/admin/catalog/import/apply", async ({ request }) => {
        submissions.push(importGroupsApplyBodySchema.parse(await request.json()));
        return HttpResponse.json({ created: 2, skipped: 0, disappeared: [] });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import?system=github"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const orgLevel = await screen.findByRole<HTMLSelectElement>("combobox", {
      name: "Access level for Engineering organization",
    });
    const teamLevel = screen.getByRole<HTMLSelectElement>("combobox", {
      name: "Access level for Documentation team",
    });
    const teamMaxLevel = screen.getByRole<HTMLSelectElement>("combobox", {
      name: "Maximum access level for Documentation team",
    });

    expect(orgLevel.value).toBe("member");
    expect(
      screen.queryByRole("combobox", {
        name: "Maximum access level for Engineering organization",
      }),
    ).toBeNull();
    expect(teamLevel.value).toBe("");
    expect(teamMaxLevel.value).toBe("");
    expect(Array.from(teamLevel.options).map((o) => [o.value, o.textContent])).toEqual([
      ["", "Choose a level"],
      ["member", "Member"],
      ["maintainer", "Maintainer"],
    ]);

    const teamLevelCell = teamLevel.closest("td");
    const teamMaxCell = teamMaxLevel.closest("td");
    expect(teamLevelCell?.getAttribute("data-label")).toBe("Access level");
    expect(teamMaxCell?.getAttribute("data-label")).toBe("Maximum access level");
    expect(teamLevelCell?.classList.contains("col-p-med")).toBe(false);
    expect(teamMaxCell?.classList.contains("col-p-med")).toBe(false);

    const teamSelection = within(
      screen.getByRole("row", { name: /team:engineering\/docs/ }),
    ).getByRole<HTMLInputElement>("checkbox");
    expect(teamSelection.checked).toBe(false);

    fireEvent.click(teamSelection);
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Choose an access level for each selected item.",
    );
    expect(submissions).toEqual([]);

    fireEvent.change(teamLevel, { target: { value: "member" } });
    expect(Array.from(teamMaxLevel.options).map((o) => o.value)).toEqual([
      "",
      "member",
      "maintainer",
    ]);
    fireEvent.change(teamMaxLevel, { target: { value: "member" } });
    expect(teamMaxLevel.value).toBe("member");

    fireEvent.change(teamLevel, { target: { value: "maintainer" } });
    expect(Array.from(teamMaxLevel.options).map((o) => o.value)).toEqual(["", "maintainer"]);
    expect(teamMaxLevel.value).toBe("");

    fireEvent.change(teamLevel, { target: { value: "member" } });
    expect(teamMaxLevel.value).toBe("");

    teamMaxLevel.focus();
    fireEvent.change(teamMaxLevel, { target: { value: "maintainer" } });
    expect(document.activeElement).toBe(teamMaxLevel);

    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(submissions).toEqual([
        {
          system: "github",
          paths: [org, team],
          accessLevels: { [org]: "member", [team]: "member" },
          maxAccessLevels: { [team]: "maintainer" },
        },
      ]),
    );
  });

  it("renders localized GitHub levels in Russian and serves contract-valid GitHub demo mocks", async () => {
    const handlers = createCatalogAdminDevHandlers();
    const previewRes = await getResponse(
      handlers,
      new Request("http://localhost/api/admin/catalog/import/preview?system=github"),
    );
    expect(previewRes?.status).toBe(200);
    const preview = importGroupsPreviewResponseSchema.parse(await previewRes?.json());
    expect(
      preview.groups.some(
        (group) => (group.accessLevels?.length ?? 0) > 1 && group.suggestedAccessLevel === null,
      ),
    ).toBe(true);

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "ru" })),
      ),
      ...handlers,
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import?system=github"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="ru">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const teamLevel = await screen.findByRole<HTMLSelectElement>("combobox", {
      name: "Уровень доступа для Documentation team",
    });
    const teamMaxLevel = screen.getByRole<HTMLSelectElement>("combobox", {
      name: "Наибольший уровень доступа для Documentation team",
    });

    expect(Array.from(teamLevel.options).map((o) => o.textContent)).toEqual([
      "Выберите уровень",
      "Участник",
      "Сопровождающий",
    ]);
    expect(teamMaxLevel.closest("td")?.getAttribute("data-label")).toBe("Наибольший уровень");
  });

  it("uses the interface language for the Kubernetes cluster object", async () => {
    const system = "kubernetes";
    const cluster = "cluster";
    const namespace = "team-a";
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "ru" })),
      ),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [createAdminSystemSummary({ code: system, name: "Kubernetes", type: system })],
        }),
      ),
      http.get("*/api/admin/catalog/import/preview", () =>
        HttpResponse.json(
          createImportGroupsPreviewResponse({
            system,
            groups: [
              createImportGroupPreviewItem({
                path: cluster,
                name: "Cluster",
                accessLevels: ["view"],
                suggestedAccessLevel: "view",
              }),
              createImportGroupPreviewItem({ path: `ns:${namespace}`, name: namespace }),
            ],
          }),
        ),
      ),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: [`/admin/import?system=${system}`] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="ru">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const label = translate("ru", "catalogAdmin.form.kubernetesCluster");
    const clusterRow = await screen.findByRole("row", { name: new RegExp(label) });
    expect(within(clusterRow).getByText(label)).toBeDefined();
    expect(within(clusterRow).getByText(cluster)).toBeDefined();
    expect(within(clusterRow).getByRole("checkbox", { name: new RegExp(label) })).toBeDefined();
    expect(
      within(screen.getByRole("row", { name: /ns:team-a/ })).getByText(namespace),
    ).toBeDefined();
  });

  it("announces auto-selected recommended items on a top-level group and offers Top level only without clearing manual selections", async () => {
    const { root, core, frontend, portal, isolatedRoot, groups } = createGitLabAutoSelectGroups();
    const submissions: ImportGroupsApplyBody[] = [];

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" })],
        }),
      ),
      http.get("*/api/admin/catalog/import/preview", () =>
        HttpResponse.json(createImportGroupsPreviewResponse({ system: "gitlab", groups })),
      ),
      http.post("*/api/admin/catalog/import/apply", async ({ request }) => {
        submissions.push(importGroupsApplyBodySchema.parse(await request.json()));
        return HttpResponse.json({ created: 3, skipped: 0, disappeared: [] });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import?system=gitlab"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const rootRow = await screen.findByRole("row", { name: /Engineering/ });
    const isolatedRow = screen.getByRole("row", { name: /Operations/ });
    const rootCheckbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Select GitLab object: Engineering",
    });
    const coreCheckbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Select GitLab object: Core",
    });
    const frontendCheckbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Select GitLab object: Frontend",
    });
    const portalCheckbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Select GitLab object: Portal",
    });

    expect([
      rootCheckbox.checked,
      coreCheckbox.checked,
      frontendCheckbox.checked,
      portalCheckbox.checked,
    ]).toEqual([true, true, false, true]);
    expect(
      within(rootRow).getByText("Also selected 2 recommended items automatically"),
    ).toBeDefined();
    expect(within(isolatedRow).queryByRole("button", { name: "Top level only" })).toBeNull();

    // Manually selecting a non-recommended subgroup stays intact when clearing auto-selections.
    fireEvent.click(frontendCheckbox);
    expect(frontendCheckbox.checked).toBe(true);
    expect(
      within(rootRow).getByText("Also selected 2 recommended items automatically"),
    ).toBeDefined();

    fireEvent.click(within(rootRow).getByRole("button", { name: "Top level only" }));
    expect([
      rootCheckbox.checked,
      coreCheckbox.checked,
      frontendCheckbox.checked,
      portalCheckbox.checked,
    ]).toEqual([true, false, true, false]);
    expect(within(rootRow).queryByText(/Also selected/)).toBeNull();
    expect(within(rootRow).queryByRole("button", { name: "Top level only" })).toBeNull();

    // Unchecking and re-checking the top-level group re-selects recommended items and announces them.
    fireEvent.click(rootCheckbox);
    expect(rootCheckbox.checked).toBe(false);
    fireEvent.click(rootCheckbox);
    expect([
      rootCheckbox.checked,
      coreCheckbox.checked,
      frontendCheckbox.checked,
      portalCheckbox.checked,
    ]).toEqual([true, true, true, true]);
    expect(
      within(rootRow).getByText("Also selected 2 recommended items automatically"),
    ).toBeDefined();

    // Unchecking one auto-selected item updates the count; unchecking the top-level group clears only remaining auto-selections.
    fireEvent.click(coreCheckbox);
    expect(
      within(rootRow).getByText("Also selected 1 recommended item automatically"),
    ).toBeDefined();
    fireEvent.click(rootCheckbox);
    expect([
      rootCheckbox.checked,
      coreCheckbox.checked,
      frontendCheckbox.checked,
      portalCheckbox.checked,
    ]).toEqual([false, false, true, false]);
    expect(within(rootRow).queryByRole("button", { name: "Top level only" })).toBeNull();

    // Re-checking Engineering and clicking Top level only leaves only the top-level group, manual subgroup, and Operations.
    fireEvent.click(rootCheckbox);
    expect(
      within(rootRow).getByText("Also selected 2 recommended items automatically"),
    ).toBeDefined();
    fireEvent.click(within(rootRow).getByRole("button", { name: "Top level only" }));
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(submissions).toEqual([
        {
          system: "gitlab",
          paths: [isolatedRoot, frontend, root],
          accessLevels: {
            [isolatedRoot]: "developer",
            [frontend]: "reporter",
            [root]: "developer",
          },
        },
      ]),
    );
    expect(submissions[0]?.paths).not.toContain(core);
    expect(submissions[0]?.paths).not.toContain(portal);
  });

  it("keeps auto-selection tracking consistent when unchecking via filtered table header and preserves hidden manual selections", async () => {
    const { root, core, frontend, portal, isolatedRoot, groups } = createGitLabAutoSelectGroups();
    const submissions: ImportGroupsApplyBody[] = [];

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" })],
        }),
      ),
      http.get("*/api/admin/catalog/import/preview", () =>
        HttpResponse.json(createImportGroupsPreviewResponse({ system: "gitlab", groups })),
      ),
      http.post("*/api/admin/catalog/import/apply", async ({ request }) => {
        submissions.push(importGroupsApplyBodySchema.parse(await request.json()));
        return HttpResponse.json({ created: 3, skipped: 0, disappeared: [] });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import?system=gitlab"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const rootRow = await screen.findByRole("row", { name: /Engineering/ });
    const frontendCheckbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Select GitLab object: Frontend",
    });
    fireEvent.click(frontendCheckbox);
    expect(frontendCheckbox.checked).toBe(true);

    // Filter down so only the top-level Engineering row is visible.
    fireEvent.change(screen.getByRole("searchbox", { name: "Search the snapshot" }), {
      target: { value: "Engineering" },
    });
    await waitFor(() => expect(screen.queryByRole("row", { name: /Core/ })).toBeNull());
    expect(screen.queryByRole("row", { name: /Operations/ })).toBeNull();

    const headerSelectAll = within(screen.getByRole("table")).getByRole<HTMLInputElement>(
      "checkbox",
      {
        name: "Select all available items",
      },
    );
    fireEvent.click(headerSelectAll);

    const rootCheckbox = within(rootRow).getByRole<HTMLInputElement>("checkbox", {
      name: "Select GitLab object: Engineering",
    });
    expect(rootCheckbox.checked).toBe(false);

    // Re-checking the root restores the counter and Top level only for remaining hidden auto-selections.
    fireEvent.click(rootCheckbox);
    const topLevelOnlyButton = within(rootRow).getByRole("button", { name: "Top level only" });
    expect(
      within(rootRow).getByText("Also selected 2 recommended items automatically"),
    ).toBeDefined();

    fireEvent.click(topLevelOnlyButton);
    expect(within(rootRow).queryByText(/Also selected/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(submissions).toEqual([
        {
          system: "gitlab",
          paths: [isolatedRoot, frontend, root],
          accessLevels: {
            [isolatedRoot]: "developer",
            [frontend]: "reporter",
            [root]: "developer",
          },
        },
      ]),
    );
    expect(submissions[0]?.paths).not.toContain(core);
    expect(submissions[0]?.paths).not.toContain(portal);
  });

  it("clears filtered root auto-selections before immediate apply and rejects an empty selection", async () => {
    const { root, core, frontend, portal, groups } = createGitLabAutoSelectGroups();
    const submissions: ImportGroupsApplyBody[] = [];

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" })],
        }),
      ),
      http.get("*/api/admin/catalog/import/preview", () =>
        HttpResponse.json(createImportGroupsPreviewResponse({ system: "gitlab", groups })),
      ),
      http.post("*/api/admin/catalog/import/apply", async ({ request }) => {
        submissions.push(importGroupsApplyBodySchema.parse(await request.json()));
        return HttpResponse.json({ created: 1, skipped: 0, disappeared: [] });
      }),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import?system=gitlab"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole("row", { name: /Engineering/ });
    const header = within(screen.getByRole("table")).getByRole<HTMLInputElement>("checkbox", {
      name: "Select all available items",
    });
    fireEvent.click(header);
    fireEvent.click(header);
    expect(screen.getByText("0 of 6 available selected")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Select at least one item to continue.",
    );
    expect(submissions).toEqual([]);

    fireEvent.click(screen.getByRole("checkbox", { name: "Select GitLab object: Frontend" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search the snapshot" }), {
      target: { value: "Engineering" },
    });
    await waitFor(() => expect(screen.queryByRole("row", { name: /Frontend/ })).toBeNull());
    const rootRow = screen.getByRole("row", { name: /Engineering/ });
    const rootCheckbox = within(rootRow).getByRole<HTMLInputElement>("checkbox", {
      name: "Select GitLab object: Engineering",
    });
    fireEvent.click(rootCheckbox);
    expect(
      within(rootRow).getByText("Also selected 2 recommended items automatically"),
    ).toBeDefined();
    fireEvent.click(header);
    expect(rootCheckbox.checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(submissions).toHaveLength(1));
    expect(submissions[0]?.paths).toEqual([frontend]);
    expect(submissions[0]?.paths).not.toContain(root);
    expect(submissions[0]?.paths).not.toContain(core);
    expect(submissions[0]?.paths).not.toContain(portal);
  });

  it("announces auto-selection count updates in a live region and returns focus to the root checkbox when Top level only disappears", async () => {
    const { groups } = createGitLabAutoSelectGroups();

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" })],
        }),
      ),
      http.get("*/api/admin/catalog/import/preview", () =>
        HttpResponse.json(createImportGroupsPreviewResponse({ system: "gitlab", groups })),
      ),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import?system=gitlab"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const rootRow = await screen.findByRole("row", { name: /Engineering/ });
    const rootCheckbox = within(rootRow).getByRole<HTMLInputElement>("checkbox", {
      name: "Select GitLab object: Engineering",
    });
    const coreCheckbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Select GitLab object: Core",
    });

    const status = within(rootRow).getByRole("status");
    expect(status.textContent).toBe("Also selected 2 recommended items automatically");

    fireEvent.click(coreCheckbox);
    expect(status.textContent).toBe("Also selected 1 recommended item automatically");

    const topLevelOnlyButton = within(rootRow).getByRole("button", { name: "Top level only" });
    topLevelOnlyButton.focus();
    expect(document.activeElement).toBe(topLevelOnlyButton);

    fireEvent.click(topLevelOnlyButton);
    expect(within(rootRow).queryByRole("button", { name: "Top level only" })).toBeNull();
    expect(status.textContent).toBe("");
    expect(document.activeElement).toBe(rootCheckbox);
  });

  it("renders Russian plural forms covering groups and projects and indicating automatic selection", async () => {
    const { groups } = createGitLabAutoSelectGroups(3);

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "ru" })),
      ),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" })],
        }),
      ),
      http.get("*/api/admin/catalog/import/preview", () =>
        HttpResponse.json(createImportGroupsPreviewResponse({ system: "gitlab", groups })),
      ),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({ initialEntries: ["/admin/import?system=gitlab"] });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="ru">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const rootRow = await screen.findByRole("row", { name: /Engineering/ });
    const status = within(rootRow).getByRole("status");
    expect(status.textContent).toBe("Также автоматически выбрано 5\u00a0рекомендованных объектов");

    for (const serviceName of ["Service 1", "Service 2", "Service 3"]) {
      fireEvent.click(
        screen.getByRole("checkbox", { name: `Выбрать объект GitLab: ${serviceName}` }),
      );
    }
    expect(status.textContent).toBe("Также автоматически выбрано 2\u00a0рекомендованных объекта");

    fireEvent.click(screen.getByRole("checkbox", { name: "Выбрать объект GitLab: Core" }));
    expect(status.textContent).toBe("Также автоматически выбран 1\u00a0рекомендованный объект");

    fireEvent.click(within(rootRow).getByRole("button", { name: "Только верхний уровень" }));
    expect(status.textContent).toBe("");
  });
});

describe("@dopusk/web catalog-import members step", () => {
  it("renders level_not_allowed alongside other orphan reasons in preview and summary", async () => {
    const orphans = [
      {
        entitlementId: 11,
        externalId: "gl-101",
        login: "dmitry.contractor",
        reason: "no_email" as const,
      },
      {
        entitlementId: 11,
        externalId: "gl-102",
        login: "legacy.bot",
        reason: "disabled" as const,
      },
      {
        entitlementId: 11,
        externalId: "gl-103",
        login: "maria.owner",
        reason: "level_not_allowed" as const,
      },
    ];

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", owns: [], adminCount: 2 })),
      ),
      http.get("*/api/admin/catalog/import/members/preview", () =>
        HttpResponse.json({
          snapshotAt: "2026-12-01T10:00:00.000Z",
          snapshotMissing: false,
          grants: [
            {
              entitlementId: 11,
              entitlementName: "Core Repository",
              count: 4,
              perpetual: false,
              defaultDays: 30,
            },
          ],
          orphans,
          termRange: { perpetualCount: 0, minDays: 30, maxDays: 30 },
        }),
      ),
      http.post("*/api/admin/catalog/import/members/apply", () =>
        HttpResponse.json({
          created: 4,
          skipped: 0,
          byEntitlement: [{ entitlementId: 11, created: 4, skipped: 0 }],
          orphans,
          emptyEntitlements: [],
        }),
      ),
      ...createCatalogAdminDevHandlers(),
    );

    const history = createMemoryHistory({
      initialEntries: ["/admin/import?step=members&system=gitlab&entitlement=11"],
    });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const noEmailRow = await screen.findByRole("row", { name: /dmitry\.contractor/ });
    const disabledRow = screen.getByRole("row", { name: /legacy\.bot/ });
    const differentLevelRow = screen.getByRole("row", { name: /maria\.owner/ });

    expect(within(noEmailRow).getByText("No email")).toBeDefined();
    expect(within(disabledRow).getByText("Disabled in source")).toBeDefined();
    expect(within(differentLevelRow).getByText("Access level not allowed")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Import members" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Import members" }));

    const summaryDifferentLevelRow = await screen.findByRole("row", { name: /maria\.owner/ });
    expect(within(summaryDifferentLevelRow).getByText("Access level not allowed")).toBeDefined();
  });
});

const CONFIRM_DUPLICATES = "Create separate people for possible duplicates";

function duplicateOrphan(entitlementId: number, login: string, id: number, fullName: string) {
  return {
    entitlementId,
    externalId: `gl-${login}`,
    login,
    reason: "possible_duplicate" as const,
    candidate: { id, login, fullName },
  };
}

const MIRA = duplicateOrphan(11, "mira.q", 7, "Mira Quinn");
const NOOR = duplicateOrphan(12, "noor.a", 8, "Noor Adel");

// Entitlement 11 lists two new people and Mira; entitlement 12 lists one new person and Noor.
function renderDuplicateImport(entitlements: readonly number[]) {
  const submissions: unknown[] = [];
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", owns: [], adminCount: 2 })),
    ),
    http.get("*/api/admin/catalog/import/members/preview", ({ request }) => {
      const ids = new URL(request.url).searchParams
        .getAll("entitlement")
        .flatMap((value) => value.split(","))
        .map((value) => Number(value.replace(/[[\]"]/g, "")));
      const rows = [
        { entitlementId: 11, entitlementName: "Core Repository", count: 3, added: 2, held: MIRA },
        { entitlementId: 12, entitlementName: "Docs Portal", count: 1, added: 1, held: NOOR },
      ].filter((row) => ids.includes(row.entitlementId));
      return HttpResponse.json({
        snapshotAt: "2026-12-01T10:00:00.000Z",
        snapshotMissing: false,
        grants: rows.map(({ entitlementId, entitlementName, count }) => ({
          entitlementId,
          entitlementName,
          count,
          possibleDuplicates: 1,
          perpetual: true,
        })),
        orphans: rows.map((row) => row.held),
        newPeople: rows.reduce((total, row) => total + row.added, 0),
        termRange: { perpetualCount: rows.length },
      });
    }),
    http.post("*/api/admin/catalog/import/members/apply", async ({ request }) => {
      submissions.push(await request.json());
      return HttpResponse.json({
        created: 3,
        skipped: 0,
        byEntitlement: [{ entitlementId: 11, created: 3, skipped: 0 }],
        orphans: [MIRA],
        emptyEntitlements: [],
      });
    }),
    ...createCatalogAdminDevHandlers(),
  );

  const query = entitlements.map((id) => `&entitlement=${id}`).join("");
  const history = createMemoryHistory({
    initialEntries: [`/admin/import?step=members&system=gitlab${query}`],
  });
  const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return submissions;
}

const countOf = (label: string) => screen.queryByText(label)?.nextElementSibling?.textContent;
const peopleCounts = () => [
  countOf("People to create"),
  countOf("Held back as possible duplicates"),
];

// jsdom does not honor the checkbox's `preventDefault` on its label, so click the label text.
const toggleConfirmation = () => fireEvent.click(screen.getByText(CONFIRM_DUPLICATES));
const toggleAllResources = () => fireEvent.click(screen.getByText("Select all resources"));

const confirmationState = () =>
  screen.getByRole("checkbox", { name: CONFIRM_DUPLICATES }).getAttribute("aria-checked");
const resourceCheckbox = (name: string) =>
  screen.getByRole("checkbox", { name: `Select resource: ${name}` });
const grantsOf = (name: string) =>
  resourceCheckbox(name).closest("tr")?.querySelector('td[data-label="Grants"]')?.textContent;

async function importThroughDialog(title: string) {
  fireEvent.click(screen.getByRole("button", { name: "Import members" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).queryByText(title)).not.toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Import members" }));
}

describe("@dopusk/web catalog-import possible duplicates", () => {
  it("shows the candidate and leaves duplicates out unless the admin chooses otherwise", async () => {
    const submissions = renderDuplicateImport([11]);

    const row = await screen.findByRole("row", { name: /mira\.q/ });
    expect(peopleCounts()).toEqual(["2", "1"]);
    expect(within(row).queryByText("Possible duplicate")).not.toBeNull();
    expect(within(row).queryByRole("link", { name: "Mira Quinn" })?.getAttribute("href")).toBe(
      "/people/7",
    );
    expect(
      screen.getByRole("checkbox", { name: CONFIRM_DUPLICATES }).getAttribute("aria-checked"),
    ).toBe("false");

    await importThroughDialog("Import 3 access grants?");

    await waitFor(() => expect(submissions).toEqual([{ entitlementIds: [11] }]));
    const reported = await screen.findByRole("row", { name: /mira\.q/ });
    expect(within(reported).queryByRole("link", { name: "Mira Quinn" })).not.toBeNull();
  });

  it("sends the confirmation and counts the extra people and grants once chosen", async () => {
    const submissions = renderDuplicateImport([11]);

    await screen.findByRole("row", { name: /mira\.q/ });
    expect(peopleCounts()).toEqual(["2", "1"]);
    toggleConfirmation();
    expect(peopleCounts()).toEqual(["3", "0"]);
    expect(screen.queryByText("Grants to create: 4, resources: 1")).not.toBeNull();

    await importThroughDialog("Import 4 access grants?");

    await waitFor(() =>
      expect(submissions).toEqual([{ entitlementIds: [11], createPossibleDuplicates: true }]),
    );
  });

  it("counts people for the selected resources and drops a confirmation of another list", async () => {
    renderDuplicateImport([11, 12]);

    await screen.findByRole("row", { name: /mira\.q/ });
    expect(peopleCounts()).toEqual(["3", "2"]);
    const docs = () => screen.getByRole("checkbox", { name: "Select resource: Docs Portal" });

    fireEvent.click(docs());
    await waitFor(() => expect(peopleCounts()).toEqual(["2", "1"]));
    toggleConfirmation();
    expect(peopleCounts()).toEqual(["3", "0"]);

    fireEvent.click(docs());
    await waitFor(() => expect(peopleCounts()).toEqual(["3", "2"]));
    expect(
      screen.getByRole("checkbox", { name: CONFIRM_DUPLICATES }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("does not restore a confirmation when an earlier selection comes back", async () => {
    const submissions = renderDuplicateImport([11, 12]);

    await screen.findByRole("row", { name: /mira\.q/ });
    fireEvent.click(resourceCheckbox("Docs Portal"));
    await waitFor(() => expect(peopleCounts()).toEqual(["2", "1"]));
    toggleConfirmation();
    expect(peopleCounts()).toEqual(["3", "0"]);

    fireEvent.click(resourceCheckbox("Docs Portal"));
    await waitFor(() => expect(peopleCounts()).toEqual(["3", "2"]));
    fireEvent.click(resourceCheckbox("Docs Portal"));

    expect(confirmationState()).toBe("false");
    expect(peopleCounts()).toEqual(["2", "1"]);
    await importThroughDialog("Import 3 access grants?");
    await waitFor(() => expect(submissions).toEqual([{ entitlementIds: [11] }]));
  });

  it("drops the confirmation when every resource is cleared and selected again", async () => {
    renderDuplicateImport([11, 12]);

    await screen.findByRole("row", { name: /mira\.q/ });
    toggleConfirmation();
    expect(peopleCounts()).toEqual(["5", "0"]);

    toggleAllResources();
    await waitFor(() => expect(peopleCounts()).toEqual(["0", "0"]));
    toggleAllResources();

    expect(confirmationState()).toBe("false");
    expect(peopleCounts()).toEqual(["3", "2"]);
  });

  it("adds held back grants only to the rows of selected resources", async () => {
    renderDuplicateImport([11, 12]);

    await screen.findByRole("row", { name: /mira\.q/ });
    fireEvent.click(resourceCheckbox("Docs Portal"));
    await waitFor(() => expect(peopleCounts()).toEqual(["2", "1"]));
    toggleConfirmation();

    expect([grantsOf("Core Repository"), grantsOf("Docs Portal")]).toEqual(["4", "1"]);
  });
});

describe("@dopusk/web catalog-import sign-in account reasons (#455)", () => {
  it("shows why a VPN member could not be created and where to fix it", async () => {
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", owns: [], adminCount: 2 })),
      ),
      http.get("*/api/admin/catalog/import/members/preview", () =>
        HttpResponse.json({
          snapshotAt: "2026-12-01T10:00:00.000Z",
          snapshotMissing: false,
          grants: [{ entitlementId: 11, entitlementName: "Office VPN", count: 0, perpetual: true }],
          orphans: [
            { login: "mira.q", reason: "idp_account_missing" },
            { login: "noor.a", reason: "idp_account_disabled" },
            { login: "oleg.s", reason: "idp_account_ambiguous" },
            { login: "pia.r", reason: "idp_account_linked" },
          ].map((orphan) => ({ ...orphan, entitlementId: 11, externalId: orphan.login })),
          termRange: { perpetualCount: 1 },
        }),
      ),
      ...createCatalogAdminDevHandlers(),
    );
    const history = createMemoryHistory({
      initialEntries: ["/admin/import?step=members&system=gitlab&entitlement=11"],
    });
    const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const reasonOf = async (login: string, label: string) =>
      within(
        await screen.findByRole("row", { name: new RegExp(login.replace(".", "\\.")) }),
      ).queryByText(label);
    expect(await reasonOf("mira.q", "No account in sign-in system")).not.toBeNull();
    expect(await reasonOf("noor.a", "Disabled in sign-in system")).not.toBeNull();
    expect(await reasonOf("oleg.s", "Several sign-in accounts")).not.toBeNull();
    expect(await reasonOf("pia.r", "Sign-in account already linked")).not.toBeNull();
    expect(
      screen.queryByText(translate("en", "catalogImport.step2.identityOrphansNote")),
    ).not.toBeNull();
    expect(screen.queryByText(translate("en", "catalogImport.step2.orphansNote"))).toBeNull();
  });
});
