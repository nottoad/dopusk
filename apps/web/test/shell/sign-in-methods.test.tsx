import {
  createAdminUser,
  createErrorEnvelope,
  createMeResponse,
  createPersonCard,
  createPersonDirectoryItem,
  createPersonSummary,
  createSignInMethod,
  createSignInMethodsResponse,
} from "@dopusk/contract/testing";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { UserSessionsPanel } from "../../src/features/users-roles/UserSessionsPanel";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { devPeopleHandlers, resetPeopleMockState } from "../../src/mocks/people";
import { mockServer } from "../../src/mocks/server";
import { resetSignInMethodsMockState } from "../../src/mocks/sessionHandlers";
import { routeTree } from "../../src/routeTree.gen";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  resetPeopleMockState();
  resetSignInMethodsMockState();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});
afterAll(() => mockServer.close());

const keycloak = createSignInMethod({
  id: "account-1",
  providerId: "keycloak",
  providerName: "Keycloak",
  type: "oidc",
  linkedAt: "2026-11-20T08:00:00.000Z",
});
const github = createSignInMethod({
  id: "account-2",
  providerId: "github",
  providerName: "GitHub",
  type: "github",
  linkedAt: "2026-11-25T08:00:00.000Z",
});
const lastKeycloak = { ...keycloak, canUnlink: false };
const providers = {
  providers: [
    { id: "keycloak", name: "Keycloak", type: "oidc" },
    { id: "github", name: "GitHub", type: "github" },
  ],
};

function renderApp(role: "admin" | "user", path = "/") {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role, locale: "en", theme: "light" })),
    ),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName: "dopusk" },
  });
  return render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function rowOf(text: string) {
  const row = screen.getByText(text).closest(".li");
  if (!(row instanceof HTMLElement)) throw new Error(`No row for ${text}`);
  return row;
}

const confirmUnlink = async () => {
  const confirm = await screen.findByRole("alertdialog");
  fireEvent.click(within(confirm).getByRole("button", { name: "Unlink" }));
};

describe("sign-in providers on the sign-in page", () => {
  it("names the GitHub provider itself and marks it with a glyph", async () => {
    mockServer.use(http.get("*/api/auth/providers", () => HttpResponse.json(providers)));
    sessionStorage.setItem("dopusk.mockSignedIn", "false");

    renderApp("user", "/login");

    const githubButton = await screen.findByRole("button", { name: "Sign in with GitHub" });
    expect(githubButton.querySelector("svg")).not.toBeNull();
    const ssoButton = screen.getByRole("button", { name: "Sign in with SSO (Keycloak)" });
    expect(within(ssoButton).queryByText("GitHub")).toBeNull();
  });
});

describe("sign-in methods in the sessions panel", () => {
  it("keeps the only method and sends the browser to the provider to connect another one", async () => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    const connects: string[] = [];
    mockServer.use(
      http.get("*/api/me/sessions", () => HttpResponse.json({ items: [] })),
      http.get("*/api/auth/providers", () => HttpResponse.json(providers)),
      http.get("*/api/me/sign-in-methods", () =>
        HttpResponse.json(createSignInMethodsResponse({ items: [lastKeycloak] })),
      ),
      http.post("*/api/me/sign-in-methods/:providerId/connect", ({ params }) => {
        connects.push(String(params.providerId));
        return HttpResponse.json({
          url: "https://github.example.test/login/oauth/authorize?state=s1",
        });
      }),
    );

    renderApp("user", "/?panel=sessions");
    await screen.findByRole("dialog", { name: "My sessions" });

    expect(await screen.findByText("Keycloak")).toBeDefined();
    expect(screen.getByText(/^Linked /).textContent).toMatch(/^Linked .+/);
    expect(screen.getByText("Keep at least one sign-in method")).toBeDefined();
    expect(
      within(rowOf("Keycloak")).getByRole("button", { name: "Unlink" }).hasAttribute("disabled"),
    ).toBe(true);

    fireEvent.click(within(rowOf("GitHub")).getByRole("button", { name: "Connect GitHub" }));
    await waitFor(() => expect(connects).toEqual(["github"]));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(expect.stringContaining("state=s1")));
  });

  it("unlinks a method after a confirmation and offers the freed provider again", async () => {
    let current = createSignInMethodsResponse({
      items: [keycloak, { ...github, canUnlink: true }],
    });
    const unlinks: string[] = [];
    mockServer.use(
      http.get("*/api/me/sessions", () => HttpResponse.json({ items: [] })),
      http.get("*/api/auth/providers", () => HttpResponse.json(providers)),
      http.get("*/api/me/sign-in-methods", () => HttpResponse.json(current)),
      http.delete("*/api/me/sign-in-methods/:id", ({ params }) => {
        unlinks.push(String(params.id));
        current = createSignInMethodsResponse({ items: [{ ...github, canUnlink: false }] });
        return HttpResponse.json({ id: String(params.id), unlinked: true });
      }),
    );

    renderApp("user", "/?panel=sessions");
    await screen.findByRole("dialog", { name: "My sessions" });

    await screen.findByText("Keycloak");
    fireEvent.click(within(rowOf("Keycloak")).getByRole("button", { name: "Unlink" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("Unlink this sign-in method?")).toBeDefined();
    expect(within(confirm).getByText("You will no longer sign in with Keycloak.")).toBeDefined();
    fireEvent.click(within(confirm).getByRole("button", { name: "Unlink" }));
    await waitFor(() => expect(unlinks).toEqual(["account-1"]));
    expect(await screen.findByText("Sign-in method unlinked")).toBeDefined();
    // The freed provider can be linked again; one method is left.
    expect(await screen.findByRole("button", { name: "Connect Keycloak" })).toBeDefined();
    expect(screen.getAllByRole("button", { name: "Unlink" })).toHaveLength(1);
  });

  it("shows the reason when the server refuses an unlink", async () => {
    mockServer.use(
      http.get("*/api/me/sessions", () => HttpResponse.json({ items: [] })),
      http.get("*/api/me/sign-in-methods", () =>
        HttpResponse.json(createSignInMethodsResponse({ items: [keycloak, github] })),
      ),
      http.delete("*/api/me/sign-in-methods/:id", () =>
        HttpResponse.json(createErrorEnvelope("conflict", {}, "last_sign_in_method"), {
          status: 409,
        }),
      ),
    );

    renderApp("user", "/?panel=sessions");
    await screen.findByText("Keycloak");
    fireEvent.click(within(rowOf("Keycloak")).getByRole("button", { name: "Unlink" }));
    await confirmUnlink();

    // Another session unlinked the second method first: the reason is all the dialog adds.
    const confirm = screen.getByRole("alertdialog");
    expect(await within(confirm).findByText("Keep at least one sign-in method")).toBeDefined();
    expect(screen.getByText("Keycloak")).toBeDefined();
  });

  it.each([
    ["/?panel=sessions&signInMethod=linked", "Sign-in method connected"],
    [
      "/?panel=sessions&error=sign_in_method_in_use",
      "The sign-in method was not connected: This sign-in method is already in use",
    ],
    [
      "/?panel=sessions&error=domain_not_allowed",
      "The sign-in method was not connected: Email is not from an allowed domain or is not verified.",
    ],
    [
      "/?panel=sessions&error=membership_required",
      "The sign-in method was not connected: Your sign-in account does not have the required membership. Contact an admin.",
    ],
    [
      "/?panel=sessions&error=state_mismatch",
      "The sign-in method was not connected: The sign-in provider did not confirm the account. Try again.",
    ],
  ])("reports the outcome of the provider round trip at %s", async (path, expected) => {
    mockServer.use(
      http.get("*/api/me/sessions", () => HttpResponse.json({ items: [] })),
      http.get("*/api/me/sign-in-methods", () =>
        HttpResponse.json(createSignInMethodsResponse({ items: [lastKeycloak] })),
      ),
    );

    renderApp("user", path);

    expect(await screen.findByText(expected)).toBeDefined();
  });
});

describe("sign-in methods of a person for an administrator", () => {
  it("lists them on the Sign-in tab of the person card and unlinks one after a confirmation", async () => {
    const unlinks: string[] = [];
    let current = createSignInMethodsResponse({ items: [keycloak, github] });
    mockServer.use(
      http.get("*/api/people/7", () =>
        HttpResponse.json(
          createPersonCard({
            person: {
              ...createPersonDirectoryItem({
                id: 7,
                login: "timur.akhmetov",
                fullName: "Timur Akhmetov",
              }),
              createdAt: "2026-08-10T09:00:00Z",
            },
            owns: [],
            grants: [],
            history: [],
            authUser: { id: "user-7", role: "user", banned: false },
          }),
        ),
      ),
      ...devPeopleHandlers,
      http.get("*/api/people/7/sign-in-methods", () => HttpResponse.json(current)),
      http.delete("*/api/people/7/sign-in-methods/:accountId", ({ params }) => {
        unlinks.push(String(params.accountId));
        current = createSignInMethodsResponse({ items: [{ ...github, canUnlink: false }] });
        return HttpResponse.json({ id: String(params.accountId), unlinked: true });
      }),
    );

    renderApp("admin", "/people/7?tab=sign-in");
    await screen.findByRole("heading", { level: 1, name: /Timur Akhmetov/ });

    expect(await screen.findByText("Sign-in methods")).toBeDefined();
    expect(screen.getByText("Keycloak")).toBeDefined();
    expect(screen.queryByRole("button", { name: /Connect/ })).toBeNull();

    fireEvent.click(within(rowOf("Keycloak")).getByRole("button", { name: "Unlink" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("You will no longer sign in with Keycloak.")).toBeDefined();
    fireEvent.click(within(confirm).getByRole("button", { name: "Unlink" }));
    await waitFor(() => expect(unlinks).toEqual(["account-1"]));
    expect(await screen.findByText("Sign-in method unlinked")).toBeDefined();
    await waitFor(() => expect(screen.queryByText("Keycloak")).toBeNull());
  });

  it("lists them in the sessions panel of a user and keeps the last one", async () => {
    mockServer.use(
      http.get("*/api/admin/users/user-7/sessions", () => HttpResponse.json({ items: [] })),
      http.get("*/api/people/7/sign-in-methods", () =>
        HttpResponse.json(createSignInMethodsResponse({ items: [lastKeycloak] })),
      ),
    );
    // The panel links to the person, which needs a router.
    const rootRoute = createRootRoute({
      component: () => (
        <ToastProvider closeLabel="Close">
          <UserSessionsPanel
            userId="user-7"
            user={createAdminUser({ id: "user-7", person: createPersonSummary({ id: 7 }) })}
            onClose={() => {}}
          />
        </ToastProvider>
      ),
    });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider
            router={createRouter({ routeTree: rootRoute, history: createMemoryHistory() })}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Sign-in methods")).toBeDefined();
    expect(await screen.findByText("Keep at least one sign-in method")).toBeDefined();
    expect(screen.getByText("Keycloak")).toBeDefined();
    expect(
      within(rowOf("Keycloak")).getByRole("button", { name: "Unlink" }).hasAttribute("disabled"),
    ).toBe(true);
  });
});
