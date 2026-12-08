import {
  DEFAULT_ROLE_LEVELS,
  type HierarchyResponse,
  NAMING_PATTERN_PRESETS,
  updateHierarchyBodySchema,
  validatedHierarchyPatchSchema,
} from "@dopusk/contract";
import {
  createAdminSettingsResponse,
  createErrorEnvelope,
  createMeResponse,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

const DEFAULT_TEXT =
  "viewer, view, reader, read, readonly, ro, observer\n" +
  "guest\n" +
  "reporter, triage\n" +
  "user, member, editor, edit, writer, write, rw, contributor\n" +
  "developer\n" +
  "maintainer, maintain, operator, manager, poweruser\n" +
  "admin, administrator, owner, superuser";

let saved: HierarchyResponse;

// The API answers with the issue paths of the contract's own schema.
function validate(body: unknown) {
  const parsed = validatedHierarchyPatchSchema.safeParse(body);
  return parsed.success
    ? parsed.data
    : parsed.error.issues.map(({ path, message }) => ({
        path: path.map(String).join(".") || "root",
        message,
      }));
}

function validationResponse(issues: { path: string; message: string }[]) {
  return HttpResponse.json(createErrorEnvelope("validation", { details: { issues } }), {
    status: 422,
  });
}

function useHierarchyMocks(levels: readonly (readonly string[])[] = DEFAULT_ROLE_LEVELS) {
  saved = {
    levels: levels.map((words) => [...words]),
    systems: [],
    presets: [...NAMING_PATTERN_PRESETS],
    revision: 1,
  };
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
    ),
    http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
    http.get("*/api/admin/hierarchy", () => HttpResponse.json(saved)),
    http.post("*/api/admin/hierarchy/preview", async ({ request }) => {
      const patch = validate(await request.json());
      return Array.isArray(patch) ? validationResponse(patch) : HttpResponse.json({ systems: [] });
    }),
    http.put("*/api/admin/hierarchy", async ({ request }) => {
      const { revision, ...input } = updateHierarchyBodySchema.parse(await request.json());
      const patch = validate(input);
      if (Array.isArray(patch)) return validationResponse(patch);
      saved = { ...saved, levels: patch.levels ?? saved.levels, revision: revision + 1 };
      return HttpResponse.json(saved);
    }),
  );
}

function renderSettings() {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/admin/settings"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const levelInput = (number: number) =>
  screen.getByRole("textbox", { name: `Role name for level ${number}` });
const steps = () =>
  within(screen.getByRole("group", { name: "Role levels" })).getAllByRole("listitem");
const impactButton = () => screen.getByRole("button", { name: "Check impact" });

async function openBuilder() {
  renderSettings();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  await screen.findByRole("textbox", { name: "Role name for level 1" });
}

function addSynonym(number: number, word: string) {
  fireEvent.change(levelInput(number), { target: { value: word } });
  fireEvent.keyDown(levelInput(number), { key: "Enter" });
}

beforeAll(() => {
  mockServer.listen();
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
});

afterAll(() => {
  mockServer.close();
});

describe("Settings: role levels builder", () => {
  it("lists the saved levels as numbered tags without edit controls", async () => {
    useHierarchyMocks();
    renderSettings();

    const list = await screen.findByRole("list", { name: "Role levels" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(7);
    expect(items[0]?.textContent).toBe("1viewerviewreaderreadreadonlyroobserver");
    expect(items[1]?.textContent).toBe("2guest");
    expect(items[6]?.textContent).toBe("7adminadministratorownersuperuser");
    expect(within(list).queryByRole("button")).toBeNull();
    expect(screen.getByRole("heading", { name: "Role levels" })).toBeTruthy();
  });

  it("adds and removes a synonym and marks the draft dirty", async () => {
    useHierarchyMocks();
    await openBuilder();
    expect(impactButton().hasAttribute("disabled")).toBe(true);

    addSynonym(1, "auditor");
    await screen.findByRole("button", { name: "Remove auditor from level 1" });
    expect(impactButton().hasAttribute("disabled")).toBe(false);

    fireEvent.change(levelInput(1), { target: { value: "reader, visitor" } });
    fireEvent.keyDown(levelInput(1), { key: "," });
    await screen.findByRole("button", { name: "Remove visitor from level 1" });
    expect(screen.getAllByRole("button", { name: "Remove reader from level 1" })).toHaveLength(1);
    expect(levelInput(1)).toHaveProperty("value", "");

    fireEvent.change(levelInput(2), { target: { value: "viewer" } });
    fireEvent.click(screen.getByRole("button", { name: "Add role name to level 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove visitor from level 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove auditor from level 1" }));
    await screen.findByRole("button", { name: "Remove viewer from level 2" });
    expect(impactButton().hasAttribute("disabled")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Remove viewer from level 2" }));
    await waitFor(() => expect(impactButton().hasAttribute("disabled")).toBe(true));
  });

  it("moves, removes and adds levels", async () => {
    useHierarchyMocks();
    await openBuilder();

    fireEvent.click(screen.getByRole("button", { name: "Move level 2 up" }));
    expect(steps()[0]?.textContent).toContain("guest");
    expect(steps()[1]?.textContent).toContain("viewer");
    expect(screen.getByRole("button", { name: "Move level 1 up" }).hasAttribute("disabled")).toBe(
      true,
    );

    // An uncommitted synonym follows its level.
    fireEvent.change(levelInput(1), { target: { value: "visitor" } });
    fireEvent.click(screen.getByRole("button", { name: "Move level 1 down" }));
    expect(levelInput(2)).toHaveProperty("value", "visitor");
    expect(levelInput(1)).toHaveProperty("value", "");

    fireEvent.click(screen.getByRole("button", { name: "Remove level 3" }));
    expect(steps()).toHaveLength(6);
    expect(steps()[2]?.textContent).toContain("user");

    fireEvent.click(screen.getByRole("button", { name: "Add level" }));
    expect(steps()).toHaveLength(7);

    // The empty level is the last line of the text and comes back from it.
    fireEvent.click(screen.getByRole("tab", { name: "Text" }));
    const textarea = screen.getByRole("textbox", { name: "Role levels" });
    expect(textarea).toHaveProperty("value", `${DEFAULT_TEXT}\n`.replace("reporter, triage\n", ""));
    fireEvent.click(screen.getByRole("tab", { name: "Builder" }));
    expect(steps()).toHaveLength(7);
    expect(levelInput(7)).toHaveProperty("value", "");

    addSynonym(7, "auditor");
    await screen.findByRole("button", { name: "Remove auditor from level 7" });
    fireEvent.click(screen.getByRole("button", { name: "Move level 7 up" }));
    await screen.findByRole("button", { name: "Remove auditor from level 6" });
  });

  it("keeps two levels as the minimum and twelve as the maximum", async () => {
    useHierarchyMocks(Array.from({ length: 12 }, (_, index) => [`role${index + 1}`]));
    await openBuilder();
    expect(steps()).toHaveLength(12);
    expect(screen.getByRole("button", { name: "Add level" }).hasAttribute("disabled")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Remove level 12" }));
    expect(steps()).toHaveLength(11);
    expect(screen.getByRole("button", { name: "Add level" }).hasAttribute("disabled")).toBe(false);
    cleanup();

    useHierarchyMocks([["viewer"], ["admin"]]);
    await openBuilder();
    expect(screen.getByRole("button", { name: "Remove level 1" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getByRole("button", { name: "Remove level 2" }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("switches between the builder and the text of the same draft", async () => {
    useHierarchyMocks();
    await openBuilder();
    addSynonym(3, "reviewer");

    fireEvent.click(screen.getByRole("tab", { name: "Text" }));
    const textarea = screen.getByRole("textbox", { name: "Role levels" });
    expect(textarea).toHaveProperty(
      "value",
      DEFAULT_TEXT.replace("reporter, triage", "reporter, triage, reviewer"),
    );
    expect(screen.queryByRole("textbox", { name: "Role name for level 1" })).toBeNull();

    fireEvent.change(textarea, { target: { value: "viewer\nguest, visitor\n\nadmin" } });
    fireEvent.click(screen.getByRole("tab", { name: "Builder" }));
    expect(steps()).toHaveLength(4);
    expect(steps()[0]?.textContent).toBe("1viewer+↑↓");
    expect(steps()[1]?.textContent).toBe("2guestvisitor+↑↓");
    expect(steps()[2]?.textContent).toBe("3+↑↓");
    expect(levelInput(2)).toHaveProperty("value", "");

    fireEvent.click(screen.getByRole("tab", { name: "Text" }));
    expect(screen.getByRole("textbox", { name: "Role levels" })).toHaveProperty(
      "value",
      "viewer\nguest, visitor\n\nadmin",
    );
  });

  it("highlights the level and the synonym a validation issue names", async () => {
    useHierarchyMocks();
    await openBuilder();
    addSynonym(1, "guest");
    fireEvent.click(impactButton());

    const input = levelInput(2);
    await waitFor(() => expect(input.getAttribute("aria-invalid")).toBe("true"));
    const describedBy = input.getAttribute("aria-describedby");
    if (!describedBy) throw new Error("the level input does not name its error");
    const message = document.getElementById(describedBy);
    expect(message?.textContent).toBe("Level 2: This value is already listed");
    expect(message?.closest("li")).toBe(input.closest("li"));
    expect(screen.getAllByText("Level 2: This value is already listed")).toHaveLength(2);
    expect(levelInput(1).getAttribute("aria-invalid")).toBeNull();

    const synonym = screen
      .getByRole("button", { name: "Remove guest from level 2" })
      .closest(".rl-word");
    expect(synonym?.classList.contains("bad")).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(synonym));
    expect(
      screen
        .getByRole("button", { name: "Remove guest from level 1" })
        .closest(".rl-word")
        ?.classList.contains("bad"),
    ).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Remove guest from level 1" }));
    await waitFor(() =>
      expect(screen.queryByText("Level 2: This value is already listed")).toBeNull(),
    );
    expect(input.getAttribute("aria-invalid")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remove guest from level 2" }));
    fireEvent.click(impactButton());
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(document.getElementById(describedBy)?.textContent).toBe(
      "Level 2: Add the required values",
    );
  });

  it("names the line of a validation issue in the text mode", async () => {
    useHierarchyMocks();
    await openBuilder();
    fireEvent.click(screen.getByRole("tab", { name: "Text" }));

    const textarea = screen.getByRole("textbox", { name: "Role levels" });
    fireEvent.change(textarea, { target: { value: "viewer\nguest, viewer\nadmin" } });
    fireEvent.click(impactButton());
    // The issue is listed in the summary above the form and under the field.
    await waitFor(() =>
      expect(screen.getAllByText("Line 2: This value is already listed")).toHaveLength(2),
    );
    await waitFor(() => expect(document.activeElement).toBe(textarea));
    expect(screen.queryByText("Level 2: This value is already listed")).toBeNull();
  });

  it("saves the levels built in the builder", async () => {
    useHierarchyMocks();
    await openBuilder();
    addSynonym(2, "visitor");
    fireEvent.click(screen.getByRole("button", { name: "Move level 7 up" }));
    fireEvent.click(impactButton());
    await screen.findByText("No systems have naming patterns enabled.");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const list = await screen.findByRole("list", { name: "Role levels" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(7);
    expect(items[1]?.textContent).toBe("2guestvisitor");
    expect(items[5]?.textContent).toBe("6adminadministratorownersuperuser");
    expect(items[6]?.textContent).toBe("7maintainermaintainoperatormanagerpoweruser");
    expect(saved.levels[1]).toEqual(["guest", "visitor"]);
    expect(saved.levels[5]?.[0]).toBe("admin");
  });
});
