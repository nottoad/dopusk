import { createMeResponse } from "@dopusk/contract/testing";
import { SUPPORTED_LOCALES, translate } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { LANGUAGE_NAME_KEY } from "../../src/lib/language";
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

const LANGUAGE_NAMES = SUPPORTED_LOCALES.map((locale) =>
  translate(locale, LANGUAGE_NAME_KEY[locale]),
);

function renderShell() {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ locale: "en", role: "user", theme: "light" })),
    ),
  );

  const history = createMemoryHistory({ initialEntries: ["/"] });
  const router = createRouter({
    routeTree,
    history,
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });

  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("shell footer controls (#55) and SlideDrawer trigger (#45)", () => {
  it("renders .side-foot with a language menu and a theme control inside .app-side and keeps search + user menu in topbar", async () => {
    const { container } = renderShell();

    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => {
      expect(within(nav).getByText("My access")).toBeDefined();
    });

    const app = container.querySelector(".app");
    const sideFoot = container.querySelector("aside.app-side .side-foot");
    const topbar = container.querySelector("header.app-top");
    const desktopRight = container.querySelector("header.app-top .tb-d");
    const searchWrap = container.querySelector("header.app-top .tb-search-wrap");

    expect(app?.className).toBe("app");
    expect(sideFoot).not.toBeNull();
    expect(topbar).not.toBeNull();
    expect(desktopRight).not.toBeNull();
    expect(searchWrap).not.toBeNull();

    if (!sideFoot || !desktopRight || !searchWrap) return;

    const langMenu = within(sideFoot as HTMLElement).getByRole("button", {
      name: "Language: English",
    });
    const themeBtn = within(sideFoot as HTMLElement).getByRole("button", { name: /Switch theme:/ });
    expect(langMenu.classList.contains("side-foot-btn")).toBe(true);
    expect(themeBtn.classList.contains("side-foot-btn")).toBe(true);
    expect(within(langMenu).getByText("English")).toBeDefined();
    expect(within(themeBtn).getByText("Light")).toBeDefined();

    // Topbar keeps only user menu in .tb-d and search in .tb-search-wrap.
    expect(
      within(desktopRight as HTMLElement).queryByRole("button", { name: "Language: English" }),
    ).toBeNull();
    expect(
      within(desktopRight as HTMLElement).queryByRole("button", { name: /Switch theme:/ }),
    ).toBeNull();
    expect(
      within(desktopRight as HTMLElement).getByRole("button", { name: "Account menu" }),
    ).toBeDefined();
    expect(within(searchWrap as HTMLElement).getByRole("searchbox")).toBeDefined();

    // Clicking sidebar theme button updates the mode and toggles the dark class.
    fireEvent.click(themeBtn);
    expect(within(themeBtn).getByText("Dark")).toBeDefined();
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // Every language is listed in its own words, whatever the interface language is.
    fireEvent.click(langMenu);
    for (const name of LANGUAGE_NAMES) {
      expect(await screen.findByRole("menuitem", { name })).toBeDefined();
    }
    expect(screen.getAllByRole("menuitem")).toHaveLength(SUPPORTED_LOCALES.length);
    fireEvent.click(screen.getByRole("menuitem", { name: translate("ru", LANGUAGE_NAME_KEY.ru) }));
    await waitFor(() =>
      expect(
        within(nav).getByRole("link", { name: translate("ru", "nav.myAccess") }),
      ).toBeDefined(),
    );
  });

  it("always renders .app-menu-btn in topbar and opens SlideDrawer with .side-foot controls on click", async () => {
    const { container } = renderShell();

    const nav = await screen.findByRole("navigation", { name: "Primary navigation" });
    await waitFor(() => {
      expect(within(nav).getByText("My access")).toBeDefined();
    });

    const menuBtn = container.querySelector("header.app-top .app-menu-btn") as HTMLElement | null;
    expect(menuBtn).not.toBeNull();
    if (!menuBtn) return;

    fireEvent.click(menuBtn);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("navigation", { name: "Primary navigation" })).toBeDefined();

    const drawerSideFoot = dialog.querySelector(".side-foot") as HTMLElement | null;
    expect(drawerSideFoot).not.toBeNull();
    if (!drawerSideFoot) return;

    // The drawer lists the languages in place of the menu.
    for (const name of LANGUAGE_NAMES) {
      expect(within(drawerSideFoot).getByRole("button", { name })).toBeDefined();
    }
    expect(
      within(drawerSideFoot).getByRole("button", { name: "English" }).getAttribute("aria-pressed"),
    ).toBe("true");
    const drawerThemeBtn = within(drawerSideFoot).getByRole("button", { name: /Switch theme:/ });
    expect(drawerThemeBtn.classList.contains("side-foot-btn")).toBe(true);
    expect(within(dialog).getByRole("button", { name: "Sign out" })).toBeDefined();
  });
});
