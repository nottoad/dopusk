// @vitest-environment happy-dom-native-fetch
import { webcrypto } from "node:crypto";
import { sealForRecipient } from "@dopusk/connector-kit";
import type { MyGrant } from "@dopusk/contract";
import { createMeResponse, createMyGrant, createTaskResponse } from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
    auth: {
      method: "iam",
      login: LOGIN,
      federationId: FEDERATION_ID,
      ...(auth?.method === "iam" ? auth : {}),
    },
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

function fillerGrants(count: number, firstId = 800): MyGrant[] {
  return Array.from({ length: count }, (_, index) => {
    const base = createMyGrant({ id: firstId + index, expiresAt: undefined });
    return {
      ...base,
      entitlement: {
        ...base.entitlement,
        id: 80 + firstId + index,
        code: `filler-${firstId + index}`,
        name: `Filler ${firstId + index}`,
      },
      system: { ...base.system, code: `sys-${firstId + index}`, name: `System ${firstId + index}` },
    };
  });
}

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

async function openSection(scope: ReturnType<typeof within> = screen) {
  const summary = await scope.findByText("How to connect");
  const details = summary.closest("details");
  if (!details) throw new Error("How to connect is not a details element");
  fireEvent.click(summary);
  return within(details);
}

it("shows password availability without the IAM sign-in instructions", async () => {
  renderMyAccess([
    mdbGrant({
      databaseConnection: {
        ...connection(),
        auth: {
          method: "password",
          login: "dopusk_example",
          canOrder: false,
          lastDeliveredAt: "2026-12-01T10:00:00Z",
        },
      },
    }),
  ]);
  const section = await openSection();
  expect(section.getByText("dopusk_example")).toBeTruthy();
  expect(section.getByText(/Last received:/)).toBeTruthy();
  expect(section.getByRole("button", { name: "Get password" }).hasAttribute("disabled")).toBe(true);
  expect(section.getByText("A new password isn’t available right now.")).toBeTruthy();
  expect(section.queryByText("Sign in to Yandex Cloud once:")).toBeNull();
  expect(section.queryByText(/The way checked for IAM/)).toBeNull();
});

it("keeps IAM connection instructions without a password action", async () => {
  renderMyAccess([mdbGrant()]);
  const section = await openSection();
  expect(section.getByText("Sign in to Yandex Cloud once:")).toBeTruthy();
  expect(section.getByText(/The way checked for IAM/)).toBeTruthy();
  expect(section.queryByRole("button", { name: "Get password" })).toBeNull();
});

async function openTwoConnectionSections() {
  renderMyAccess([
    mdbGrant(),
    plainGrant({ databaseConnection: connection({ databases: ["reports"] }) }),
  ]);
  const ordersRow = await screen.findByRole("row", { name: /Orders read-only/ });
  const reportsRow = await screen.findByRole("row", { name: /Reports read-only/ });
  const orders = await openSection(within(ordersRow));
  const reports = await openSection(within(reportsRow));
  return { orders, reports };
}

async function refresh(queryClient: {
  invalidateQueries: () => Promise<void>;
  isFetching: () => number;
}) {
  await queryClient.invalidateQueries();
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
}

function groupTitles() {
  return Array.from(document.querySelectorAll("tr.grp-row"), (row) => row.textContent ?? "");
}

function passwordGrant(overrides: Partial<MyGrant> = {}) {
  return mdbGrant({
    databaseConnection: {
      ...connection(),
      auth: { method: "password", login: "dopusk_example", canOrder: true },
    },
    ...overrides,
  });
}

const passwordFixture = "fictional-password-for-regrouping";

function mockPasswordDelivery({
  onOrder,
  beforeTaskDone,
  onPickup,
}: {
  onOrder?: () => void;
  beforeTaskDone?: Promise<void>;
  onPickup?: () => void;
} = {}) {
  let sealed = "";
  const ordered = vi.fn();
  mockServer.use(
    http.post("*/api/grants/701/database-password", async ({ request }) => {
      ordered();
      const { recipientKey } = (await request.json()) as { recipientKey: string };
      sealed = Buffer.from(
        await sealForRecipient(
          passwordFixture,
          Buffer.from(recipientKey, "base64url"),
          "dopusk/database-password/v1",
          ["81", "701", "91", String(createMeResponse().person.id)],
        ),
      ).toString("base64url");
      onOrder?.();
      return HttpResponse.json({ taskId: 91 }, { status: 202 });
    }),
    http.get("*/api/tasks/91", async () => {
      await beforeTaskDone;
      return HttpResponse.json(
        createTaskResponse({
          id: 91,
          operation: "issue_database_password",
          result: { credentialId: 81 },
        }),
      );
    }),
    http.post("*/api/database-passwords/81/pickup", () => {
      onPickup?.();
      return HttpResponse.json({ sealed });
    }),
  );
  return ordered;
}

async function openPasswordDialog() {
  const section = await openSection();
  fireEvent.click(section.getByRole("button", { name: "Get password" }));
  const dialog = within(await screen.findByRole("dialog"));
  const confirm = dialog.getByRole("button", { name: "Get password" });
  await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
  return confirm;
}

it("keeps polling for the password when the order refresh adds group headers", async () => {
  let items = [passwordGrant(), ...fillerGrants(5)];
  const task = Promise.withResolvers<void>();
  const ordered = mockPasswordDelivery({
    onOrder: () => {
      items = [...items, ...fillerGrants(1, 820)];
    },
    beforeTaskDone: task.promise,
  });
  renderMyAccess(() => items);
  const confirm = await openPasswordDialog();
  expect(groupTitles()).toEqual([]);

  try {
    act(() => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });
    await waitFor(() => expect(groupTitles()).toHaveLength(1));
    expect(screen.queryByRole("dialog")).not.toBeNull();
    expect(screen.queryByText(passwordFixture)).toBeNull();
  } finally {
    task.resolve();
  }

  expect(await screen.findByText(passwordFixture)).toBeDefined();
  expect(ordered).toHaveBeenCalledTimes(1);
});

it("keeps the displayed password when the pickup refresh moves the grant to another group", async () => {
  const fillers = fillerGrants(6);
  let items = [passwordGrant(), ...fillers];
  mockPasswordDelivery({
    onPickup: () => {
      items = [passwordGrant({ expiresAt: "2027-06-01T00:00:00Z" }), ...fillers];
    },
  });
  const { queryClient } = renderMyAccess(() => items);
  const confirm = await openPasswordDialog();
  expect(groupTitles()).toHaveLength(1);

  fireEvent.click(confirm);
  expect(await screen.findByText(passwordFixture)).toBeDefined();
  await waitFor(() => expect(groupTitles()).toHaveLength(2));
  expect(screen.queryByText(passwordFixture)).not.toBeNull();

  items = fillers;
  await refresh(queryClient);
  await waitFor(() => expect(screen.queryByText("Orders read-only")).toBeNull());
  expect(screen.queryByText(passwordFixture)).not.toBeNull();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
  expect(screen.queryByText(passwordFixture)).toBeNull();
});

it("disables a new order in the open dialog when the grant disappears", async () => {
  let items = [passwordGrant(), ...fillerGrants(1)];
  const { queryClient } = renderMyAccess(() => items);
  await openPasswordDialog();

  items = items.slice(1);
  await refresh(queryClient);
  await waitFor(() => expect(screen.queryByText("Orders read-only")).toBeNull());
  expect(screen.queryByRole("dialog")).not.toBeNull();
  const confirm = within(screen.getByRole("dialog")).getByRole("button", { name: "Get password" });
  expect(confirm.hasAttribute("disabled")).toBe(true);
});

// The sign-in block comes first and the connect block last; a grant without a federation has one.
function connectStatus(section: ReturnType<typeof within>) {
  const regions = section.getAllByRole("status");
  const region = regions[regions.length - 1];
  if (!region) throw new Error("No status region");
  return region;
}

async function currentSection() {
  const details = (await screen.findByText("How to connect")).closest("details");
  if (!details) throw new Error("How to connect is not a details element");
  return { details, section: within(details) };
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
    await waitFor(() => expect(connectStatus(section).textContent).toBe("Command copied"));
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
    await waitFor(() =>
      expect(connectStatus(section).textContent).toBe(
        "Clipboard unavailable. Select and copy the command.",
      ),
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
    await waitFor(() =>
      expect(connectStatus(section).textContent).toBe(
        "Clipboard unavailable. Select and copy the command.",
      ),
    );
  });

  it("mounts the status regions before anything is copied and only changes their text", async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    renderMyAccess([mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) })]);
    const section = await openSection();

    const regions = section.getAllByRole("status");
    expect(regions.map((region) => region.textContent)).toEqual(["", ""]);

    fireEvent.click(section.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(regions[1]?.textContent).toBe("Command copied"));
    expect(section.getAllByRole("status")).toEqual(regions);
    expect(regions[0]?.textContent).toBe("");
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
    expect(section.getByText(`c-${CLUSTER_ID}.rw.mdb.yandexcloud.net`)).toBeDefined();
    expect(section.getByText("6432")).toBeDefined();
    expect(section.getByText("verify-full")).toBeDefined();
    expect(section.getByRole("link", { name: "CA certificate" }).getAttribute("href")).toBe(CA_URL);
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

  it("keeps the section open and the chosen database when a refresh adds the group headers", async () => {
    let items = [mdbGrant(), ...fillerGrants(5)];
    const { queryClient } = renderMyAccess(() => items);
    const opened = await openSection();
    fireEvent.click(opened.getByRole("radio", { name: "billing" }));
    expect(groupTitles()).toEqual([]);

    items = [...items, ...fillerGrants(1, 820)];
    await refresh(queryClient);

    await waitFor(() => expect(groupTitles()).toHaveLength(1));
    const { details, section } = await currentSection();
    expect(details.open).toBe(true);
    expect(section.getByRole("radio", { name: "billing" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(
      section.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`),
    ).toBeDefined();
  });

  it("keeps the section open and the chosen database when the grant moves to another group", async () => {
    let items = [mdbGrant(), ...fillerGrants(6)];
    const { queryClient } = renderMyAccess(() => items);
    const opened = await openSection();
    fireEvent.click(opened.getByRole("radio", { name: "billing" }));
    await waitFor(() => expect(groupTitles()).toHaveLength(1));
    expect(groupTitles()[0]).toContain("No expiry");

    items = [mdbGrant({ expiresAt: "2027-06-01T00:00:00Z" }), ...fillerGrants(6)];
    await refresh(queryClient);

    await waitFor(() => expect(groupTitles()).toHaveLength(2));
    expect(groupTitles()[0]).toContain("With an expiry date");
    const { details, section } = await currentSection();
    expect(details.open).toBe(true);
    expect(section.getByRole("radio", { name: "billing" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(
      section.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`),
    ).toBeDefined();
  });

  it("keeps the first database selected after the removed choice returns", async () => {
    let items = [mdbGrant()];
    const { queryClient } = renderMyAccess(() => items);
    const opened = await openSection();
    fireEvent.click(opened.getByRole("radio", { name: "billing" }));

    items = [mdbGrant({ databaseConnection: connection({ databases: ["orders", "reports"] }) })];
    await refresh(queryClient);

    const { details, section } = await currentSection();
    expect(details.open).toBe(true);
    expect(await section.findByRole("radio", { name: "reports" })).toBeDefined();
    expect(section.getByRole("radio", { name: "orders" }).getAttribute("aria-checked")).toBe(
      "true",
    );

    items = [
      mdbGrant({ databaseConnection: connection({ databases: ["orders", "reports", "billing"] }) }),
    ];
    await refresh(queryClient);

    expect(await section.findByRole("radio", { name: "billing" })).toBeDefined();
    expect(details.open).toBe(true);
    expect(section.getByRole("radio", { name: "orders" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(
      section.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeDefined();
  });

  it("starts with a closed section and the default database when a grant returns", async () => {
    let items = [mdbGrant(), plainGrant()];
    const { queryClient } = renderMyAccess(() => items);
    const opened = await openSection();
    fireEvent.click(opened.getByRole("radio", { name: "billing" }));

    items = [plainGrant()];
    await refresh(queryClient);
    await waitFor(() => expect(screen.queryByText("How to connect")).toBeNull());

    items = [mdbGrant(), plainGrant()];
    await refresh(queryClient);

    const { details } = await currentSection();
    expect(details.open).toBe(false);
    const section = await openSection();
    expect(section.getByRole("radio", { name: "orders" }).getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  it("moves copy confirmation between sections and shows it for matching commands", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    const { orders, reports } = await openTwoConnectionSections();

    fireEvent.click(orders.getByRole("button", { name: "Copy connect command" }));
    await orders.findByText("Command copied");
    fireEvent.click(reports.getByRole("button", { name: "Copy connect command" }));
    await reports.findByText("Command copied");

    expect(writeText.mock.calls).toEqual([
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`],
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=reports`],
    ]);
    expect(connectStatus(orders).textContent).toBe("");
    expect(connectStatus(reports).textContent).toBe("Command copied");

    fireEvent.click(reports.getByRole("button", { name: "Copy sign-in command" }));
    await waitFor(() => {
      expect(orders.getAllByRole("status").map((region) => region.textContent)).toEqual([
        "Command copied",
        "",
      ]);
      expect(reports.getAllByRole("status").map((region) => region.textContent)).toEqual([
        "Command copied",
        "",
      ]);
    });
    expect(writeText).toHaveBeenLastCalledWith(`yc init --federation-id=${FEDERATION_ID}`);
  });

  it("keeps the copy confirmation when an earlier write in another section rejects", async () => {
    const ordersCopy = Promise.withResolvers<void>();
    const writeText = vi.fn().mockReturnValueOnce(ordersCopy.promise).mockResolvedValue(undefined);
    stubClipboard(writeText);
    const { orders, reports } = await openTwoConnectionSections();

    fireEvent.click(orders.getByRole("button", { name: "Copy connect command" }));
    fireEvent.click(reports.getByRole("button", { name: "Copy connect command" }));
    await reports.findByText("Command copied");
    expect(writeText.mock.calls).toEqual([
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`],
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=reports`],
    ]);
    await act(async () => ordersCopy.reject(new Error("denied")));

    expect(orders.getAllByRole("status").map((region) => region.textContent)).toEqual(["", ""]);
    expect(connectStatus(reports).textContent).toBe("Command copied");
  });

  it("keeps the successful copy status when an earlier write rejects", async () => {
    const ordersCopy = Promise.withResolvers<void>();
    const billingCopy = Promise.withResolvers<void>();
    const writeText = vi
      .fn()
      .mockReturnValueOnce(ordersCopy.promise)
      .mockReturnValueOnce(billingCopy.promise);
    stubClipboard(writeText);
    renderMyAccess([mdbGrant()]);
    const section = await openSection();
    const copyConnect = section.getByRole("button", { name: "Copy connect command" });

    fireEvent.click(copyConnect);
    fireEvent.click(section.getByRole("radio", { name: "billing" }));
    fireEvent.click(copyConnect);
    expect(writeText.mock.calls).toEqual([
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`],
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`],
    ]);

    await act(async () => billingCopy.resolve());
    expect(connectStatus(section).textContent).toBe("Command copied");
    await act(async () => ordersCopy.reject(new Error("denied")));

    expect(section.getAllByRole("status").map((region) => region.textContent)).toEqual([
      "",
      "Command copied",
    ]);
  });

  it("only confirms the sign-in copy when returning to a previously copied database", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderMyAccess([mdbGrant()]);
    const section = await openSection();

    fireEvent.click(section.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(connectStatus(section).textContent).toBe("Command copied"));
    fireEvent.click(section.getByRole("radio", { name: "billing" }));
    expect(section.queryByText("Command copied")).toBeNull();
    fireEvent.click(section.getByRole("button", { name: "Copy sign-in command" }));
    await section.findByText("Command copied");
    fireEvent.click(section.getByRole("radio", { name: "orders" }));

    expect(writeText.mock.calls).toEqual([
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`],
      [`yc init --federation-id=${FEDERATION_ID}`],
    ]);
    expect(section.getAllByRole("status").map((region) => region.textContent)).toEqual([
      "Command copied",
      "",
    ]);
  });

  it("replaces a successful sign-in copy status with a failed connect copy status", async () => {
    stubClipboard(
      vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied")),
    );
    renderMyAccess([mdbGrant()]);
    const section = await openSection();

    fireEvent.click(section.getByRole("button", { name: "Copy sign-in command" }));
    await section.findByText("Command copied");
    fireEvent.click(section.getByRole("button", { name: "Copy connect command" }));
    await section.findByText("Clipboard unavailable. Select and copy the command.");

    expect(section.getAllByRole("status").map((region) => region.textContent)).toEqual([
      "",
      "Clipboard unavailable. Select and copy the command.",
    ]);
  });

  it.each(["sign-in", "connect"])(
    "drops the copied status when a refresh changes the %s command",
    async (command) => {
      stubClipboard(vi.fn().mockResolvedValue(undefined));
      let items = [mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) })];
      const { queryClient } = renderMyAccess(() => items);
      const opened = await openSection();
      fireEvent.click(opened.getByRole("button", { name: `Copy ${command} command` }));
      await opened.findByText("Command copied");

      const clusterId = "c9q00000000000000001";
      items = [
        mdbGrant({
          databaseConnection: connection({
            clusterId,
            databases: ["orders"],
            auth: { method: "iam", login: LOGIN, federationId: "bpf00000000000000001" },
          }),
        }),
      ];
      await refresh(queryClient);

      const { section } = await currentSection();
      await section.findByText(`yc managed-postgresql connect --id ${clusterId} --db=orders`);
      expect(section.queryByText("Command copied")).toBeNull();

      fireEvent.click(section.getByRole("button", { name: "Copy connect command" }));
      await waitFor(() => expect(connectStatus(section).textContent).toBe("Command copied"));
    },
  );

  it("does not show a late copy result for a command that has changed", async () => {
    let finishCopy: () => void = () => undefined;
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCopy = resolve;
        }),
    );
    stubClipboard(writeText);
    let items = [mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) })];
    const { queryClient } = renderMyAccess(() => items);
    const opened = await openSection();
    fireEvent.click(opened.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));

    const clusterId = "c9q00000000000000001";
    items = [mdbGrant({ databaseConnection: connection({ clusterId, databases: ["orders"] }) })];
    await refresh(queryClient);
    const { section } = await currentSection();
    await section.findByText(`yc managed-postgresql connect --id ${clusterId} --db=orders`);

    await act(async () => {
      finishCopy();
      await Promise.resolve();
    });

    expect(section.queryByText("Command copied")).toBeNull();
    expect(connectStatus(section).textContent).toBe("");
  });
});
