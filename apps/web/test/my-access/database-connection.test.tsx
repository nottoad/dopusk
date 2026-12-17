import type { MyGrant } from "@dopusk/contract";
import { createMeResponse, createMyGrant } from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

type DatabaseConnection = NonNullable<MyGrant["databaseConnection"]>;

const CLUSTER_ID = "c9q00000000000000000";
const FEDERATION_ID = "bpf00000000000000000";
const LOGIN = "aje00000000000000001";
const CA_URL = "https://storage.yandexcloud.net/cloud-certs/CA.pem";

function connection(overrides: Partial<DatabaseConnection> = {}): DatabaseConnection {
  const { auth, ...rest } = overrides;
  return {
    provider: "yandex_mdb",
    clusterId: CLUSTER_ID,
    host: `c-${CLUSTER_ID}.rw.mdb.yandexcloud.net`,
    port: 6432,
    directTls: { mode: "verify-full", caUrl: CA_URL },
    databases: ["orders", "billing"],
    role: "app_readonly",
    auth: { method: "iam", login: LOGIN, federationId: FEDERATION_ID, ...auth },
    ...rest,
  };
}

function mdbGrant(overrides: Partial<MyGrant> = {}): MyGrant {
  const base = createMyGrant({ id: 701, expiresAt: undefined });
  return {
    ...base,
    entitlement: { ...base.entitlement, id: 71, code: "orders-readonly", name: "Orders read-only" },
    system: {
      ...base.system,
      code: "pg-orders",
      name: "Orders database",
      connectorType: "postgres",
    },
    databaseConnection: connection(),
    ...overrides,
  };
}

function plainGrant(overrides: Partial<MyGrant> = {}): MyGrant {
  const base = createMyGrant({ id: 702, expiresAt: undefined });
  return {
    ...base,
    entitlement: {
      ...base.entitlement,
      id: 72,
      code: "reports-readonly",
      name: "Reports read-only",
    },
    system: {
      ...base.system,
      code: "pg-reports",
      name: "Reports database",
      connectorType: "postgres",
    },
    ...overrides,
  };
}

beforeAll(() => {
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
});

function useGrants(read: () => MyGrant[]) {
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "user", owns: [] }))),
    http.get("*/api/grants/mine", () =>
      HttpResponse.json({ items: read(), nextCursor: null, serverTime: "2026-12-01T10:00:00Z" }),
    ),
  );
}

function renderMyAccess(items: MyGrant[] | (() => MyGrant[])) {
  useGrants(typeof items === "function" ? items : () => items);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/access"] }),
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <ToastProvider closeLabel="Close">
            <RouterProvider router={router} />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { queryClient };
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

async function openSection() {
  const summary = await screen.findByText("How to connect");
  const details = summary.closest("details");
  if (!details) throw new Error("How to connect is not a details element");
  fireEvent.click(summary);
  return within(details);
}

describe("My access: How to connect on a database grant", () => {
  it("shows the values, the sign-in step and a database choice that changes the command", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderMyAccess([mdbGrant()]);
    const section = await openSection();

    expect(section.getByText(`c-${CLUSTER_ID}.rw.mdb.yandexcloud.net`)).toBeDefined();
    expect(section.getByText("6432")).toBeDefined();
    expect(section.getByText("verify-full")).toBeDefined();
    expect(section.getByRole("link", { name: "CA certificate" }).getAttribute("href")).toBe(CA_URL);
    expect(section.getByText("app_readonly")).toBeDefined();
    expect(section.getByText(LOGIN)).toBeDefined();
    expect(section.getByText(`yc init --federation-id=${FEDERATION_ID}`)).toBeDefined();

    const choice = section.getByRole("radiogroup", { name: "Database for the command" });
    const radios = within(choice).getAllByRole("radio");
    expect(radios.map((radio) => radio.parentElement?.textContent)).toEqual(["orders", "billing"]);
    expect(
      section.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeDefined();

    fireEvent.click(within(choice).getByRole("radio", { name: "billing" }));
    expect(
      section.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`),
    ).toBeDefined();
    expect(
      section.queryByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeNull();

    fireEvent.click(section.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`,
      ),
    );
    expect((await section.findByRole("status")).textContent).toBe("Command copied");
  });

  it("copies a database name that starts with a hyphen in the --db= form without a choice", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderMyAccess([mdbGrant({ databaseConnection: connection({ databases: ["-reports"] }) })]);
    const section = await openSection();

    expect(section.queryByRole("radiogroup")).toBeNull();
    const command = `yc managed-postgresql connect --id ${CLUSTER_ID} --db=-reports`;
    expect(section.getByText(command)).toBeDefined();

    fireEvent.click(section.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(command));
  });

  it("keeps the command visible and reports a failure when the clipboard rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    stubClipboard(writeText);
    renderMyAccess([mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) })]);
    const section = await openSection();

    fireEvent.click(section.getByRole("button", { name: "Copy connect command" }));
    expect((await section.findByRole("status")).textContent).toBe(
      "Clipboard unavailable. Select and copy the command.",
    );
    expect(
      section.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeDefined();
  });

  it("reports a failure when the browser has no clipboard", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    renderMyAccess([mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) })]);
    const section = await openSection();

    fireEvent.click(section.getByRole("button", { name: "Copy connect command" }));
    expect((await section.findByRole("status")).textContent).toBe(
      "Clipboard unavailable. Select and copy the command.",
    );
  });

  it("offers no connect command and asks for the databases when none are configured", async () => {
    renderMyAccess([mdbGrant({ databaseConnection: connection({ databases: undefined }) })]);
    const section = await openSection();

    expect(
      section.getByText("The list isn’t set up yet. Ask an administrator to add the databases."),
    ).toBeDefined();
    expect(section.queryByText(/--db=/)).toBeNull();
    expect(section.queryByRole("radiogroup")).toBeNull();
    expect(section.getByText("app_readonly")).toBeDefined();
    expect(section.getByText(LOGIN)).toBeDefined();
    expect(section.getByText(`yc init --federation-id=${FEDERATION_ID}`)).toBeDefined();
  });

  it("asks to contact an administrator when the database login is unknown", async () => {
    renderMyAccess([
      mdbGrant({
        databaseConnection: connection({
          databases: ["orders"],
          auth: { method: "iam", login: undefined },
        }),
      }),
    ]);
    const section = await openSection();

    expect(
      section.getByText("Your database login isn’t known yet. Contact an administrator."),
    ).toBeDefined();
    expect(
      section.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeDefined();
  });

  it("points to the own yc profile and drops the init step without a federation", async () => {
    renderMyAccess([
      mdbGrant({
        databaseConnection: connection({
          auth: { method: "iam", login: LOGIN, federationId: undefined },
        }),
      }),
    ]);
    const section = await openSection();

    expect(section.queryByText(/yc init/)).toBeNull();
    expect(
      section.getByText("Sign in with your own yc profile, as your administrator describes."),
    ).toBeDefined();
    expect(
      section.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeDefined();
  });

  it("shows the section only on a grant that carries the connection and is active", async () => {
    renderMyAccess([
      plainGrant(),
      createMyGrant({
        id: 703,
        status: "pending",
        expiresAt: undefined,
        databaseConnection: connection(),
      }),
    ]);

    await screen.findByText("Reports read-only");
    expect(screen.queryByText("How to connect")).toBeNull();
  });

  it("removes the section when a refresh no longer returns the connection", async () => {
    let items = [mdbGrant()];
    const { queryClient } = renderMyAccess(() => items);
    await openSection();

    items = [mdbGrant({ databaseConnection: undefined })];
    await queryClient.invalidateQueries();

    await waitFor(() => expect(screen.queryByText("How to connect")).toBeNull());
    expect(screen.getByText("Orders read-only")).toBeDefined();
  });

  it("keeps the section open and the chosen database when a refresh reorders the databases", async () => {
    let items = [mdbGrant()];
    const { queryClient } = renderMyAccess(() => items);
    const summary = await screen.findByText("How to connect");
    const details = summary.closest("details");
    fireEvent.click(summary);
    fireEvent.click(within(details as HTMLElement).getByRole("radio", { name: "billing" }));

    items = [mdbGrant({ databaseConnection: connection({ databases: ["billing", "orders"] }) })];
    await queryClient.invalidateQueries();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    const after = (await screen.findByText("How to connect")).closest("details");
    expect(after).toBe(details);
    expect(after?.open).toBe(true);
    expect(
      within(after as HTMLElement).getByText(
        `yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`,
      ),
    ).toBeDefined();
  });

  const UNAVAILABLE =
    "No command: a value on file has an unsupported format. Contact an administrator.";

  it("builds no command from values outside the format and points to an administrator", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderMyAccess([
      mdbGrant({
        databaseConnection: connection({
          clusterId: "project blue",
          databases: ["quarterly reports"],
          auth: { method: "iam", login: LOGIN, federationId: "identity team" },
        }),
      }),
    ]);
    const section = await openSection();

    expect(section.queryAllByText(/^yc /)).toEqual([]);
    expect(section.queryByRole("button", { name: "Copy sign-in command" })).toBeNull();
    expect(section.queryByRole("button", { name: "Copy connect command" })).toBeNull();
    expect(section.getAllByText(UNAVAILABLE)).toHaveLength(2);
    expect(section.getByText("6432")).toBeDefined();
    expect(section.getByText("app_readonly")).toBeDefined();
    expect(section.getByText(LOGIN)).toBeDefined();
    expect(section.getByText("quarterly reports")).toBeDefined();
    expect(writeText).not.toHaveBeenCalled();
  });

  it.each([
    ["clusterId", { clusterId: "c9q;touch x" }],
    ["clusterId", { clusterId: "-c9q" }],
    ["clusterId", { clusterId: `a${"b".repeat(64)}` }],
    ["database", { databases: ["orders reports"] }],
    ["database", { databases: ["$(id)"] }],
    ["database", { databases: ["x".repeat(64)] }],
    ["database", { databases: ["orders\n"] }],
    ["federationId", { auth: { method: "iam" as const, login: LOGIN, federationId: "bpf`id`" } }],
    ["federationId", { auth: { method: "iam" as const, login: LOGIN, federationId: "-bpf" } }],
  ])("offers no command for a %s outside the format (%j)", async (field, overrides) => {
    renderMyAccess([mdbGrant({ databaseConnection: connection(overrides) })]);
    const section = await openSection();

    const remaining =
      field === "federationId"
        ? `yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`
        : `yc init --federation-id=${FEDERATION_ID}`;
    expect(section.queryAllByText(/^yc /).map((node) => node.textContent)).toEqual([remaining]);
    expect(section.getAllByText(UNAVAILABLE)).toHaveLength(1);
  });

  it("keeps the longest allowed values and builds their commands", async () => {
    const clusterId = `a${"b".repeat(63)}`;
    const database = "d".repeat(63);
    renderMyAccess([
      mdbGrant({
        databaseConnection: connection({
          clusterId,
          databases: [database],
          auth: { method: "iam", login: LOGIN, federationId: clusterId },
        }),
      }),
    ]);
    const section = await openSection();

    expect(section.getByText(`yc init --federation-id=${clusterId}`)).toBeDefined();
    expect(
      section.getByText(`yc managed-postgresql connect --id ${clusterId} --db=${database}`),
    ).toBeDefined();
    expect(section.queryByText(UNAVAILABLE)).toBeNull();
  });

  it("builds a command only for the databases inside the format", async () => {
    renderMyAccess([
      mdbGrant({ databaseConnection: connection({ databases: ["quarterly reports", "billing"] }) }),
    ]);
    const section = await openSection();

    expect(section.queryByText(/--db=/)).toBeNull();
    expect(section.getByText(UNAVAILABLE)).toBeDefined();
    expect(section.queryByRole("button", { name: "Copy connect command" })).toBeNull();

    const choice = section.getByRole("radiogroup", { name: "Database for the command" });
    fireEvent.click(within(choice).getByRole("radio", { name: "billing" }));
    expect(
      section.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`),
    ).toBeDefined();
    expect(section.queryByText(UNAVAILABLE)).toBeNull();

    fireEvent.click(within(choice).getByRole("radio", { name: "quarterly reports" }));
    expect(section.queryByText(/--db=/)).toBeNull();
    expect(section.getByText(UNAVAILABLE)).toBeDefined();
  });
});
