import {
  type ImportGroupsApplyBody,
  type ImportGroupsPreviewResponse,
  importGroupsApplyBodySchema,
  importGroupsPreviewResponseSchema,
} from "@dopusk/contract";
import {
  createAdminSystemSummary,
  createImportGroupPreviewItem,
  createImportGroupsPreviewResponse,
  createMeResponse,
} from "@dopusk/contract/testing";
import { createTranslator } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { buildImportTree } from "../../src/features/catalog-import/importTree";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";
import { adminKeys } from "../../src/services";

const t = createTranslator("en");

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => mockServer.close());

function renderGitLabImport(getPreview: () => ImportGroupsPreviewResponse) {
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
    http.get("*/api/admin/systems", () =>
      HttpResponse.json({
        items: [createAdminSystemSummary({ code: "gitlab", name: "GitLab", type: "gitlab" })],
      }),
    ),
    http.get("*/api/admin/catalog/import/preview", () => HttpResponse.json(getPreview())),
  );
  const history = createMemoryHistory({ initialEntries: ["/admin/import?system=gitlab"] });
  const router = createRouter({ routeTree, history, context: { productName: "dopusk" } });
  const queryClient = createQueryClient({ retry: false });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

it("keeps GitLab ancestry across group states and filters and displays direct membership coverage", async () => {
  const root = "group:team";
  const subgroup = "group:team/web";
  const project = "project:team/web/app";
  const groups = [
    createImportGroupPreviewItem({
      path: project,
      name: "App",
      parentPath: subgroup,
      roles: [],
      members: 11,
      covered: 5,
      elevated: 2,
      onlyHere: 3,
      recommended: true,
      suggestedAccessLevel: "developer",
    }),
    createImportGroupPreviewItem({
      path: subgroup,
      name: "Web",
      parentPath: root,
      roles: [],
      members: 4,
      covered: 4,
      elevated: 0,
      onlyHere: 0,
      recommended: false,
      suggestedAccessLevel: null,
    }),
    createImportGroupPreviewItem({
      path: root,
      name: "Team",
      state: "exists",
      parentPath: null,
      roles: [],
      members: 6,
      covered: 0,
      elevated: 0,
      onlyHere: 6,
      recommended: false,
    }),
    ...["docs", "design", "product", "support"].map((name) =>
      createImportGroupPreviewItem({
        path: `group:${name}`,
        name,
        state: "excluded",
        parentPath: null,
        roles: [],
        recommended: false,
      }),
    ),
  ];
  const preview = importGroupsPreviewResponseSchema.parse(
    createImportGroupsPreviewResponse({ system: "gitlab", groups }),
  );
  renderGitLabImport(() => preview);

  await screen.findByText(root, { exact: true });
  const table = within(screen.getByRole("table"));
  const rows = table.getAllByRole("row");
  expect(rows.slice(1, 4).map((row) => row.querySelector(".mono")?.textContent)).toEqual([
    root,
    subgroup,
    project,
  ]);
  const projectRow = within(table.getByRole("row", { name: /App project:team\/web\/app/ }));
  const subgroupRow = within(table.getByRole("row", { name: /Web group:team\/web/ }));
  const rootRow = within(table.getByRole("row", { name: /Team group:team/ }));
  for (const [heading, value] of [
    ["Direct", "11"],
    ["Covered by parent", "5"],
    ["Above parent", "2"],
    ["Only here", "3"],
  ]) {
    const header = table.getByRole<HTMLTableCellElement>("columnheader", { name: heading });
    expect(projectRow.getAllByRole("cell")[header.cellIndex]?.textContent).toBe(value);
  }
  expect(projectRow.getByText("Recommended")).toBeDefined();
  expect(subgroupRow.queryByText("Recommended")).toBeNull();
  expect(rootRow.getByText("Access to 1 subgroup through Team")).toBeDefined();

  fireEvent.change(screen.getByRole("searchbox", { name: t("catalogImport.step1.searchAria") }), {
    target: { value: "App" },
  });
  await waitFor(() => expect(screen.queryByText(root, { exact: true })).toBeNull());
  const projectPath = await screen.findByText(project, { exact: true });
  expect(screen.queryByText(subgroup, { exact: true })).toBeNull();
  expect(
    projectPath.closest<HTMLElement>(".import-tree-object")?.style.getPropertyValue("--depth"),
  ).toBe("2");
});

it("preselects recommended GitLab objects and requires a level when none is suggested", async () => {
  const root = "group:eng";
  const subgroup = "group:eng/sub";
  const groups = [
    createImportGroupPreviewItem({
      path: root,
      name: "Engineering",
      parentPath: null,
      roles: [],
      members: 0,
      covered: 0,
      elevated: 0,
      onlyHere: 0,
      recommended: true,
      suggestedAccessLevel: null,
    }),
    createImportGroupPreviewItem({
      path: subgroup,
      name: "Subgroup",
      parentPath: root,
      roles: [],
      members: 1,
      covered: 0,
      elevated: 0,
      onlyHere: 1,
      recommended: false,
      suggestedAccessLevel: "developer",
    }),
  ];
  let preview = importGroupsPreviewResponseSchema.parse(
    createImportGroupsPreviewResponse({ system: "gitlab", groups }),
  );
  const submissions: ImportGroupsApplyBody[] = [];
  mockServer.use(
    http.post("*/api/admin/catalog/import/apply", async ({ request }) => {
      const body = importGroupsApplyBodySchema.parse(await request.json());
      submissions.push(body);
      return HttpResponse.json({ created: 0, skipped: 0, disappeared: body.paths });
    }),
  );
  const queryClient = renderGitLabImport(() => preview);

  const rootCheckbox = await screen.findByRole<HTMLInputElement>("checkbox", {
    name: "Select GitLab object: Engineering",
  });
  const subgroupCheckbox = screen.getByRole<HTMLInputElement>("checkbox", {
    name: "Select GitLab object: Subgroup",
  });
  expect([rootCheckbox.checked, subgroupCheckbox.checked]).toEqual([true, false]);

  const submit = screen.getByRole("button", { name: "Import" });
  fireEvent.click(submit);
  expect((await screen.findByRole("alert")).textContent).toBe(
    t("catalogImport.err.selectAccessLevels"),
  );
  expect(submissions).toEqual([]);

  preview = {
    ...preview,
    groups: preview.groups.map((group) => ({ ...group, recommended: true })),
  };
  await act(() =>
    queryClient.invalidateQueries({
      queryKey: adminKeys.importGroupsPreview({ system: "gitlab" }),
    }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: "Select GitLab object: Subgroup" })
        .checked,
    ).toBe(true),
  );

  const level = screen.getByRole("combobox", { name: "Access level for Engineering" });
  fireEvent.change(level, { target: { value: "reporter" } });
  fireEvent.click(submit);
  await waitFor(() =>
    expect(submissions).toEqual([
      {
        system: "gitlab",
        paths: [root, subgroup],
        accessLevels: { [root]: "reporter", [subgroup]: "developer" },
      },
    ]),
  );
});

it("keeps every GitLab object when the preview contains cyclic parent references", () => {
  const self = "group:self";
  const first = "group:first";
  const second = "group:second";
  const rows = buildImportTree([
    createImportGroupPreviewItem({ path: self, parentPath: self }),
    createImportGroupPreviewItem({ path: first, parentPath: second }),
    createImportGroupPreviewItem({ path: second, parentPath: first }),
  ]);

  expect([...(rows?.keys() ?? [])]).toEqual([self, first, second]);
  expect(rows?.get(self)).toMatchObject({ depth: 0, subgroups: 0 });
  expect(rows?.get(first)).toMatchObject({ depth: 0, subgroups: 1 });
  expect(rows?.get(second)).toMatchObject({ depth: 1, subgroups: 0 });
});
