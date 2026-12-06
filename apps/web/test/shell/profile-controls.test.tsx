import { createMeResponse } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  localStorage.clear();
});
afterAll(() => mockServer.close());

function renderApp(role: "admin" | "user", path = "/", productName = "dopusk") {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role, locale: "en", theme: "light" })),
    ),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName },
  });
  return render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

it("shows and ends another session without offering to end the current session", async () => {
  let revoked = "";
  mockServer.use(
    http.get("*/api/me/sessions", () =>
      HttpResponse.json({
        items: [
          {
            id: "other",
            current: false,
            createdAt: "2026-01-01T10:00:00.000Z",
            expiresAt: "2026-01-01T12:00:00.000Z",
          },
          {
            id: "current",
            current: true,
            createdAt: "2026-01-01T10:00:00.000Z",
            expiresAt: "2026-01-01T12:00:00.000Z",
          },
        ],
      }),
    ),
    http.post("*/api/me/sessions/:id/revoke", ({ params }) => {
      revoked = String(params.id);
      return HttpResponse.json({ revoked: 1 });
    }),
  );
  renderApp("user", "/?panel=sessions");
  const current = await screen.findByText("This session");
  const row = current.closest(".li");
  expect(row).not.toBeNull();
  expect(within(row as HTMLElement).queryByRole("button", { name: "End" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "End" }));
  await waitFor(() => expect(revoked).toBe("other"));
});

it("opens sessions from the account menu on the catalog page", async () => {
  mockServer.use(http.get("*/api/me/sessions", () => HttpResponse.json({ items: [] })));
  renderApp("user", "/catalog");
  fireEvent.click(await screen.findByRole("button", { name: "Account menu" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "My sessions" }));
  expect(await screen.findByRole("dialog", { name: "My sessions" })).toBeDefined();
});

it.each(["/catalog?panel=sessions", "/onboarding?panel=sessions"])(
  "keeps the sessions panel open after loading %s",
  async (path) => {
    mockServer.use(http.get("*/api/me/sessions", () => HttpResponse.json({ items: [] })));
    renderApp("admin", path);
    await screen.findByRole("dialog", { name: "My sessions" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(screen.getByRole("dialog", { name: "My sessions" })).toBeDefined();
  },
);

it("saves and applies the theme to the same profile", async () => {
  let saved: unknown;
  mockServer.use(
    http.patch("*/api/me", async ({ request }) => {
      saved = await request.json();
      return HttpResponse.json(createMeResponse({ role: "user", locale: "en", theme: "dark" }));
    }),
  );
  renderApp("user");
  await screen.findByRole("button", { name: "Account menu" });
  fireEvent.click(screen.getByRole("button", { name: /Switch theme:/ }));
  await waitFor(() =>
    expect(saved).toMatchObject({ theme: "dark", expectedPersonId: createMeResponse().person.id }),
  );
  expect(document.documentElement.classList.contains("dark")).toBe(true);
});

it("shows the project link only to admins of dopusk", async () => {
  const { unmount } = renderApp("user");
  await screen.findByRole("button", { name: "Account menu" });
  expect(screen.queryByRole("link", { name: /Star dopusk/ })).toBeNull();
  unmount();
  renderApp("admin");
  const projectLink = await screen.findByRole("link", { name: /Star dopusk/ });
  expect(projectLink.getAttribute("href")).toBe("https://github.com/nottoad/dopusk");
  expect(projectLink.closest(".side-foot-project")?.textContent?.trim()).toBe(
    projectLink.textContent?.trim(),
  );
  cleanup();
  renderApp("admin", "/", "Custom");
  await screen.findByRole("button", { name: "Account menu" });
  expect(screen.queryByRole("link", { name: /Star dopusk/ })).toBeNull();
});
