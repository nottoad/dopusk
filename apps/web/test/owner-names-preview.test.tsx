import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { OwnerPerson } from "@dopusk/contract";
import { createMeResponse } from "@dopusk/contract/testing";
import { ThemeProvider } from "@dopusk/ui";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OwnerNames } from "../src/features/lists/OwnerNames";
import { I18nProvider } from "../src/lib/i18n";

afterEach(cleanup);

function renderOwnerNames(owners: readonly OwnerPerson[], resourceId = 42) {
  const me = createMeResponse({ role: "admin" });
  const viewer = {
    me,
    settings: { accessVisibility: "all", requestVisibility: "all" } as const,
  };
  const root = createRootRoute({
    component: () => (
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <OwnerNames owners={owners} resourceId={resourceId} viewer={viewer} />
        </ThemeProvider>
      </I18nProvider>
    ),
  });
  const match = createRoute({ getParentRoute: () => root, path: "$" });
  const router = createRouter({
    routeTree: root.addChildren([match]),
    history: createMemoryHistory({ initialEntries: ["/catalog"] }),
  });
  return render(<RouterProvider router={router} />);
}

describe("@dopusk/web OwnerNames preview card", () => {
  const owners: OwnerPerson[] = [
    {
      id: 1,
      login: "elena.sokolova",
      fullName: "Elena Sokolova",
      direct: true,
      inherited: false,
    },
    {
      id: 2,
      login: "ivan.petrov",
      fullName: "Ivan Petrov",
      direct: false,
      inherited: true,
    },
    {
      id: 3,
      login: "olga.ivanova",
      fullName: "Olga Ivanova",
      direct: true,
      inherited: true,
    },
  ];

  it("removes native title on +N trigger and opens PreviewCard with all owners on hover and focus", async () => {
    const css = readFileSync(
      resolve(__dirname, "../../../packages/ui/src/styles/components/preview-card.css"),
      "utf8",
    );
    expect(css).toContain("var(--card)");
    expect(css).toContain("var(--line)");
    expect(css).toContain("var(--radius-md)");
    expect(css).toContain("var(--sh-pop)");

    renderOwnerNames(owners);

    const moreTrigger = await screen.findByRole("link", { name: "+2 more" });
    expect(moreTrigger.getAttribute("href")).toBe("/catalog/42");
    expect(moreTrigger.getAttribute("title")).toBeNull();

    fireEvent.focus(moreTrigger);

    await waitFor(() => {
      expect(screen.getByText("Ivan Petrov")).toBeDefined();
      expect(screen.getByText("ivan.petrov")).toBeDefined();
      expect(screen.getByText("Olga Ivanova")).toBeDefined();
      expect(screen.getByText("olga.ivanova")).toBeDefined();
      expect(screen.getByText("elena.sokolova")).toBeDefined();
    });
    expect(screen.getAllByText("inherited from system")).toHaveLength(1);

    fireEvent.blur(moreTrigger);
    await waitFor(() => {
      expect(screen.queryByText("Ivan Petrov")).toBeNull();
    });

    const triggerWrap = moreTrigger.closest(".preview-card-trigger") ?? moreTrigger;
    fireEvent.mouseEnter(triggerWrap);
    await waitFor(() => {
      expect(screen.getByText("Ivan Petrov")).toBeDefined();
    });
  });
});
