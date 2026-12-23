// @vitest-environment happy-dom-native-fetch
import { webcrypto } from "node:crypto";
import { sealForRecipient } from "@dopusk/connector-kit";
import type { MyGrant } from "@dopusk/contract";
import { createMeResponse, createMyGrant, createTaskResponse } from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

const SECRET = "fictional-password-for-focus";

beforeAll(() => {
  vi.stubGlobal("crypto", webcrypto);
  mockServer.listen({ onUnhandledFrame: "error" });
});
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});
afterAll(() => {
  mockServer.close();
  vi.unstubAllGlobals();
});

function passwordGrant(overrides: Partial<MyGrant> = {}): MyGrant {
  const base = createMyGrant({ id: 701, expiresAt: undefined });
  return {
    ...base,
    entitlement: { ...base.entitlement, id: 71, code: "orders-readonly", name: "Orders read-only" },
    system: { ...base.system, code: "pg-orders", name: "Orders database" },
    databaseConnection: {
      provider: "yandex_mdb",
      clusterId: "c9q00000000000000000",
      host: "db.example.test",
      port: 6432,
      directTls: { mode: "verify-full", caUrl: "https://example.test/ca.pem" },
      databases: ["orders"],
      role: "app_readonly",
      auth: { method: "password", login: "dopusk_example", canOrder: true },
    },
    ...overrides,
  };
}

function fillerGrants(count: number): MyGrant[] {
  return Array.from({ length: count }, (_, index) => {
    const base = createMyGrant({ id: 800 + index, expiresAt: undefined });
    return {
      ...base,
      entitlement: { ...base.entitlement, id: 80 + index, name: `Filler ${index}` },
      system: { ...base.system, code: `sys-${index}`, name: `System ${index}` },
    };
  });
}

// The server answers with what `items` returns, after `gate` when a test holds the list back.
function renderMyAccess(items: () => MyGrant[], gate: () => Promise<void> = async () => {}) {
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "user", owns: [] }))),
    http.get("*/api/grants/mine", async () => {
      await gate();
      return HttpResponse.json({
        items: items(),
        nextCursor: null,
        serverTime: "2026-12-01T10:00:00Z",
      });
    }),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/access"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <ToastProvider closeLabel="Close">
            <RouterProvider router={router} />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function mockDelivery(onPickup: () => void) {
  let sealed = "";
  mockServer.use(
    http.post("*/api/grants/701/database-password", async ({ request }) => {
      const { recipientKey } = (await request.json()) as { recipientKey: string };
      sealed = Buffer.from(
        await sealForRecipient(
          SECRET,
          Buffer.from(recipientKey, "base64url"),
          "dopusk/database-password/v1",
          ["81", "701", "91", String(createMeResponse().person.id)],
        ),
      ).toString("base64url");
      return HttpResponse.json({ taskId: 91 }, { status: 202 });
    }),
    http.get("*/api/tasks/91", () =>
      HttpResponse.json(
        createTaskResponse({
          id: 91,
          operation: "issue_database_password",
          result: { credentialId: 81 },
        }),
      ),
    ),
    http.post("*/api/database-passwords/81/pickup", () => {
      onPickup();
      return HttpResponse.json({ sealed });
    }),
  );
}

const connectionButton = () =>
  document.querySelector<HTMLButtonElement>('button[data-connection-grant-id="701"]');
const groupCount = () => document.querySelectorAll("tr.grp-row").length;

async function getPassword() {
  const trigger = await screen.findByRole("button", {
    name: "How to connect to Orders read-only",
  });
  trigger.focus();
  fireEvent.click(trigger);
  const connection = within(await screen.findByRole("dialog"));
  fireEvent.click(connection.getByRole("button", { name: "Get password" }));
  const confirm = within(await screen.findByRole("dialog")).getByRole("button", {
    name: "Get password",
  });
  await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
  fireEvent.click(confirm);
  await screen.findByText(SECRET);
}

// Returns the row button that took the focus, which a later refresh will replace.
async function closePasswordDialog() {
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(connectionButton()));
  const focused = connectionButton();
  if (!focused) throw new Error("The row button is missing");
  return focused;
}

const regroupings = [
  {
    name: "the refresh adds the group headers",
    initial: [passwordGrant(), ...fillerGrants(5)],
    refreshed: [passwordGrant(), ...fillerGrants(6)],
    groups: [0, 1],
  },
  {
    name: "the refresh moves the grant to another group",
    initial: [passwordGrant(), ...fillerGrants(6)],
    refreshed: [passwordGrant({ expiresAt: "2027-06-01T00:00:00Z" }), ...fillerGrants(6)],
    groups: [1, 2],
  },
] as const;

it.each(regroupings)(
  "returns focus to the new row button after Close when $name",
  async ({ initial, refreshed, groups }) => {
    let items: readonly MyGrant[] = initial;
    mockDelivery(() => {
      items = refreshed;
    });
    renderMyAccess(() => [...items]);
    await screen.findByText("Orders read-only");
    expect(groupCount()).toBe(groups[0]);
    const before = connectionButton();
    await getPassword();
    await waitFor(() => expect(groupCount()).toBe(groups[1]));

    await closePasswordDialog();
    expect(before?.isConnected).toBe(false);
  },
);

it.each(regroupings)(
  "keeps focus on the row button when Close comes before $name",
  async ({ initial, refreshed, groups }) => {
    let items: readonly MyGrant[] = initial;
    let held: Promise<void> | undefined;
    const release = Promise.withResolvers<void>();
    mockDelivery(() => {
      items = refreshed;
      held = release.promise;
    });
    renderMyAccess(
      () => [...items],
      async () => held,
    );
    await screen.findByText("Orders read-only");
    await getPassword();
    expect(groupCount()).toBe(groups[0]);

    const focused = await closePasswordDialog();
    release.resolve();
    await waitFor(() => expect(groupCount()).toBe(groups[1]));
    expect(focused.isConnected).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(connectionButton()));
  },
);

async function closeThenHoldRefresh(refreshed: readonly MyGrant[]) {
  let items: readonly MyGrant[] = [passwordGrant(), ...fillerGrants(6)];
  let held: Promise<void> | undefined;
  const release = Promise.withResolvers<void>();
  mockDelivery(() => {
    items = refreshed;
    held = release.promise;
  });
  renderMyAccess(
    () => [...items],
    async () => held,
  );
  await screen.findByText("Orders read-only");
  await getPassword();
  return { focused: await closePasswordDialog(), release };
}

it("moves focus to the search input when the late refresh removes the row", async () => {
  const { release } = await closeThenHoldRefresh(fillerGrants(6));

  release.resolve();
  await waitFor(() => expect(screen.queryByText("Orders read-only")).toBeNull());
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("searchbox", { name: "Filter my access" }),
    ),
  );
});

it("leaves focus where the user moved it before the late refresh", async () => {
  const { focused, release } = await closeThenHoldRefresh([
    passwordGrant({ expiresAt: "2027-06-01T00:00:00Z" }),
    ...fillerGrants(6),
  ]);
  const search = screen.getByRole("searchbox", { name: "Filter my access" });
  search.focus();

  release.resolve();
  await waitFor(() => expect(groupCount()).toBe(2));
  expect(focused.isConnected).toBe(false);
  expect(document.activeElement).toBe(search);
});
