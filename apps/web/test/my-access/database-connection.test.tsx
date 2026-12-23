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

function useGrants(read: () => MyGrant[], readMe?: () => ReturnType<typeof createMeResponse>) {
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(readMe ? readMe() : createMeResponse({ role: "user", owns: [] })),
    ),
    http.get("*/api/grants/mine", () =>
      HttpResponse.json({ items: read(), nextCursor: null, serverTime: "2026-12-01T10:00:00Z" }),
    ),
  );
}

function renderMyAccess(
  items: MyGrant[] | (() => MyGrant[]),
  readMe?: () => ReturnType<typeof createMeResponse>,
) {
  useGrants(typeof items === "function" ? items : () => items, readMe);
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
  return { queryClient, router };
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

function connectionButtonName(resource = "Orders read-only") {
  return `How to connect to ${resource}`;
}

async function findConnectionButton(resource = "Orders read-only") {
  return screen.findByRole("button", { name: connectionButtonName(resource) });
}

async function openConnectionDialog(resource = "Orders read-only") {
  const button = await findConnectionButton(resource);
  fireEvent.click(button);
  const dialog = await screen.findByRole("dialog");
  return { button, dialog, view: within(dialog) };
}

function currentConnectionDialog() {
  const dialog = screen.getByRole("dialog");
  return { dialog, view: within(dialog) };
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
          cannotOrderReason: "password_reissue_off",
          lastDeliveredAt: "2026-12-01T10:00:00Z",
        },
      },
    }),
  ]);
  const { view } = await openConnectionDialog();
  expect(view.getByText("dopusk_example")).toBeDefined();
  expect(view.getByText(/Last received:/)).toBeTruthy();
  expect(view.getByRole("button", { name: "Get password" }).hasAttribute("disabled")).toBe(true);
  expect(
    view.getByText("A password has already been delivered during this access period"),
  ).toBeTruthy();
  expect(view.queryByText("Sign in to Yandex Cloud once:")).toBeNull();
  expect(view.queryByText(/The way checked for IAM/)).toBeNull();
});

it.each([
  ["grant_not_active", "The access is no longer active"],
  ["account_missing", "no account in the system"],
  ["yandex_mdb_user_conflict", "The database account cannot be confirmed"],
  ["password_order_pending", "A password order is already in progress"],
  ["password_reissue_off", "A password has already been delivered during this access period"],
  ["mail_not_configured", "Email delivery is not configured"],
  ["email_missing", "Your account has no usable email address"],
] as const)("says why a password cannot be ordered: %s", async (reason, text) => {
  renderMyAccess([
    mdbGrant({
      databaseConnection: {
        ...connection(),
        auth: { method: "password", canOrder: false, cannotOrderReason: reason },
      },
    }),
  ]);
  const { view } = await openConnectionDialog();
  expect(view.getByRole("button", { name: "Get password" }).hasAttribute("disabled")).toBe(true);
  expect(view.getByText(text)).toBeTruthy();
});

it("keeps IAM connection instructions without a password action", async () => {
  renderMyAccess([mdbGrant()]);
  const { view } = await openConnectionDialog();
  expect(view.getByText("Sign in to Yandex Cloud once:")).toBeTruthy();
  expect(view.getByText(/The way checked for IAM/)).toBeTruthy();
  expect(view.queryByRole("button", { name: "Get password" })).toBeNull();
});

it("shows a How to connect button in row actions and opens a modal without inline details", async () => {
  renderMyAccess([mdbGrant()]);
  const row = await screen.findByRole("row", { name: /Orders read-only/ });
  expect(row.querySelector("details")).toBeNull();
  const button = within(row).getByRole("button", { name: connectionButtonName() });
  expect(button.getAttribute("aria-haspopup")).toBe("dialog");
  expect(button.getAttribute("data-connection-grant-id")).toBe("701");
  expect(button.textContent).toBe("How to connect");

  fireEvent.click(button);
  const dialog = await screen.findByRole("dialog");
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(within(dialog).getByText("How to connect")).toBeDefined();
  expect(within(dialog).getByText("Orders read-only")).toBeDefined();
  expect(document.querySelector("details")).toBeNull();
  expect(dialog.querySelector("details")).toBeNull();
});

it.each([
  [0, "flat table"],
  [6, "grouped table"],
])("offers the connection action in the %s filler %s branch", async (fillers, branch) => {
  renderMyAccess([mdbGrant(), ...fillerGrants(fillers)]);
  const row = await screen.findByRole("row", { name: /Orders read-only/ });
  expect(row.querySelector("details")).toBeNull();
  if (branch === "grouped table") {
    expect(groupTitles()).toHaveLength(1);
  }
  const button = within(row).getByRole("button", { name: connectionButtonName() });
  fireEvent.click(button);
  const dialog = await screen.findByRole("dialog");
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(within(dialog).getByText(`c-${CLUSTER_ID}.rw.mdb.yandexcloud.net`)).toBeDefined();
});

it("keeps the connection action on an active but expired grant beside Request again", async () => {
  renderMyAccess([mdbGrant({ expiresAt: "2026-11-01T00:00:00Z" })]);
  const row = await screen.findByRole("row", { name: /Orders read-only/ });
  const button = within(row).getByRole("button", { name: connectionButtonName() });
  const requestAgain = within(row).getByRole("link", { name: "Request again" });
  expect(
    button.compareDocumentPosition(requestAgain) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  fireEvent.click(button);
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText(`c-${CLUSTER_ID}.rw.mdb.yandexcloud.net`)).toBeDefined();
});

it("places How to connect before Extend and the row menu", async () => {
  renderMyAccess([
    mdbGrant({
      expiresAt: "2026-12-06T00:00:00Z",
      canExtend: true,
      canChangeLevel: true,
    }),
  ]);
  const row = await screen.findByRole("row", { name: /Orders read-only/ });
  const button = within(row).getByRole("button", { name: connectionButtonName() });
  const extend = within(row).getByRole("button", { name: "Extend" });
  const menu = within(row).getByRole("button", { name: /More actions/ });
  expect(button.compareDocumentPosition(extend) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(extend.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("offers no connection action without an active grant that carries the connection", async () => {
  renderMyAccess([
    plainGrant(),
    createMyGrant({
      id: 703,
      status: "pending",
      expiresAt: undefined,
      databaseConnection: connection(),
    }),
    createMyGrant({
      id: 704,
      status: "revoked",
      expiresAt: undefined,
      databaseConnection: connection(),
    }),
  ]);

  await screen.findByText("Reports read-only");
  expect(screen.queryByRole("button", { name: /How to connect to/ })).toBeNull();
});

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
  const { view: connectionView } = await openConnectionDialog();
  fireEvent.click(connectionView.getByRole("button", { name: "Get password" }));
  const dialog = await screen.findByRole("dialog");
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  const dialogView = within(dialog);
  const confirm = dialogView.getByRole("button", { name: "Get password" });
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
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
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
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText(passwordFixture)).toBeNull();
});

it("disables a new order in the open dialog when the grant disappears", async () => {
  let items = [passwordGrant(), ...fillerGrants(1)];
  const { queryClient } = renderMyAccess(() => items);
  await openPasswordDialog();

  items = items.slice(1);
  await refresh(queryClient);
  await waitFor(() => expect(screen.queryByText("Orders read-only")).toBeNull());
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  const confirm = within(screen.getByRole("dialog")).getByRole("button", {
    name: "Get password",
  });
  expect(confirm.hasAttribute("disabled")).toBe(true);
});

it("hands off from the connection dialog to the password dialog in a single update", async () => {
  renderMyAccess([passwordGrant()]);
  const { button, view } = await openConnectionDialog();
  const open = view.getByRole("button", { name: "Get password" });
  fireEvent.click(open);

  const dialog = await screen.findByRole("dialog");
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  const next = within(dialog);
  expect(next.getByRole("button", { name: "Get password" })).toBeDefined();
  expect(next.getByRole("button", { name: "Cancel" })).toBeDefined();
  expect(next.queryByText(`c-${CLUSTER_ID}.rw.mdb.yandexcloud.net`)).toBeNull();
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  expect(document.activeElement).toBe(next.getByRole("button", { name: "Cancel" }));
  expect(document.activeElement).not.toBe(button);

  fireEvent.click(next.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: connectionButtonName() }),
    ),
  );
});

// The sign-in block comes first and the connect block last; a grant without a federation has one.
function connectStatus(view: ReturnType<typeof within>) {
  const regions = view.getAllByRole("status");
  const region = regions[regions.length - 1];
  if (!region) throw new Error("No status region");
  return region;
}

describe("My access: How to connect on a database grant", () => {
  it("shows the values, the sign-in step and a database choice that changes the command", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderMyAccess([mdbGrant()]);
    const { view } = await openConnectionDialog();

    expect(view.getByText(`c-${CLUSTER_ID}.rw.mdb.yandexcloud.net`)).toBeDefined();
    expect(view.getByText("6432")).toBeDefined();
    expect(view.getByText("verify-full")).toBeDefined();
    expect(view.getByRole("link", { name: "CA certificate" }).getAttribute("href")).toBe(CA_URL);
    expect(view.getByText("app_readonly")).toBeDefined();
    expect(view.getByText(LOGIN)).toBeDefined();
    expect(view.getByText(`yc init --federation-id=${FEDERATION_ID}`)).toBeDefined();

    const choice = view.getByRole("radiogroup", { name: "Database for the command" });
    const radios = within(choice).getAllByRole("radio");
    expect(radios.map((radio) => radio.parentElement?.textContent)).toEqual(["orders", "billing"]);
    expect(
      view.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeDefined();

    fireEvent.click(within(choice).getByRole("radio", { name: "billing" }));
    expect(
      view.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`),
    ).toBeDefined();
    expect(
      view.queryByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`,
      ),
    );
    await waitFor(() => expect(connectStatus(view).textContent).toBe("Command copied"));
  });

  it("copies a database name that starts with a hyphen in the --db= form without a choice", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderMyAccess([mdbGrant({ databaseConnection: connection({ databases: ["-reports"] }) })]);
    const { view } = await openConnectionDialog();

    expect(view.queryByRole("radiogroup")).toBeNull();
    const command = `yc managed-postgresql connect --id ${CLUSTER_ID} --db=-reports`;
    expect(view.getByText(command)).toBeDefined();

    fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(command));
  });

  it("keeps the command visible and reports a failure when the clipboard rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    stubClipboard(writeText);
    renderMyAccess([mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) })]);
    const { view } = await openConnectionDialog();

    fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() =>
      expect(connectStatus(view).textContent).toBe(
        "Clipboard unavailable. Select and copy the command.",
      ),
    );
    const command = view.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`);
    expect(command).toBeDefined();
    expect(getComputedStyle(command).userSelect).not.toBe("none");
  });

  it("reports a failure when the browser has no clipboard", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    renderMyAccess([mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) })]);
    const { view } = await openConnectionDialog();

    fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() =>
      expect(connectStatus(view).textContent).toBe(
        "Clipboard unavailable. Select and copy the command.",
      ),
    );
  });

  it("mounts the status regions before anything is copied and only changes their text", async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    renderMyAccess([mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) })]);
    const { view } = await openConnectionDialog();

    const regions = view.getAllByRole("status");
    expect(regions.map((region) => region.textContent)).toEqual(["", ""]);

    fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(regions[1]?.textContent).toBe("Command copied"));
    expect(view.getAllByRole("status")).toEqual(regions);
    expect(regions[0]?.textContent).toBe("");
  });

  it("offers no connect command and asks for the databases when none are configured", async () => {
    renderMyAccess([mdbGrant({ databaseConnection: connection({ databases: undefined }) })]);
    const { view } = await openConnectionDialog();

    expect(
      view.getByText("The list isn’t set up yet. Ask an administrator to add the databases."),
    ).toBeDefined();
    expect(view.queryByText(/--db=/)).toBeNull();
    expect(view.queryByRole("radiogroup")).toBeNull();
    expect(view.getByText("app_readonly")).toBeDefined();
    expect(view.getByText(LOGIN)).toBeDefined();
    expect(view.getByText(`yc init --federation-id=${FEDERATION_ID}`)).toBeDefined();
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
    const { view } = await openConnectionDialog();

    expect(
      view.getByText("Your database login isn’t known yet. Contact an administrator."),
    ).toBeDefined();
    expect(
      view.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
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
    const { view } = await openConnectionDialog();

    expect(view.queryByText(/yc init/)).toBeNull();
    expect(
      view.getByText("Sign in with your own yc profile, as your administrator describes."),
    ).toBeDefined();
    expect(
      view.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeDefined();
  });

  it("removes the action and closes the dialog when a refresh no longer returns the connection", async () => {
    let items = [mdbGrant(), plainGrant()];
    const { queryClient } = renderMyAccess(() => items);
    await openConnectionDialog();

    items = [mdbGrant({ databaseConnection: undefined }), plainGrant()];
    await refresh(queryClient);

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: connectionButtonName() })).toBeNull();
    expect(screen.getByText("Orders read-only")).toBeDefined();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("searchbox", { name: "Filter my access" }),
      ),
    );
  });

  it("closes the dialog when the grant disappears and stays closed when it returns", async () => {
    let items = [mdbGrant(), plainGrant()];
    const { queryClient } = renderMyAccess(() => items);
    await openConnectionDialog();

    items = [plainGrant()];
    await refresh(queryClient);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText("Orders read-only")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("searchbox", { name: "Filter my access" }),
      ),
    );

    items = [mdbGrant(), plainGrant()];
    await refresh(queryClient);
    expect(await findConnectionButton()).toBeDefined();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes the dialog when the grant is revoked and never reopens it when it returns", async () => {
    let items = [mdbGrant(), plainGrant()];
    const { queryClient } = renderMyAccess(() => items);
    const { view } = await openConnectionDialog();
    fireEvent.click(view.getByRole("radio", { name: "billing" }));

    items = [mdbGrant({ status: "revoking" }), plainGrant()];
    await refresh(queryClient);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    items = [mdbGrant(), plainGrant()];
    await refresh(queryClient);
    expect(await findConnectionButton()).toBeDefined();
    expect(screen.queryByRole("dialog")).toBeNull();

    const reopened = await openConnectionDialog();
    expect(reopened.view.getByRole("radio", { name: "orders" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(
      reopened.view.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeDefined();
  });

  it("keeps the dialog open and the chosen database when a refresh reorders the databases", async () => {
    let items = [mdbGrant()];
    const { queryClient } = renderMyAccess(() => items);
    const { dialog, view } = await openConnectionDialog();
    fireEvent.click(view.getByRole("radio", { name: "billing" }));

    items = [mdbGrant({ databaseConnection: connection({ databases: ["billing", "orders"] }) })];
    await refresh(queryClient);

    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(view.getByRole("radio", { name: "billing" }).getAttribute("aria-checked")).toBe("true");
    expect(
      view.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`),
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
    const { view } = await openConnectionDialog();

    expect(view.queryAllByText(/^yc /)).toEqual([]);
    expect(view.queryByRole("button", { name: "Copy sign-in command" })).toBeNull();
    expect(view.queryByRole("button", { name: "Copy connect command" })).toBeNull();
    expect(view.getAllByText(UNAVAILABLE)).toHaveLength(2);
    expect(view.getByText(`c-${CLUSTER_ID}.rw.mdb.yandexcloud.net`)).toBeDefined();
    expect(view.getByText("6432")).toBeDefined();
    expect(view.getByText("verify-full")).toBeDefined();
    expect(view.getByRole("link", { name: "CA certificate" }).getAttribute("href")).toBe(CA_URL);
    expect(view.getByText("app_readonly")).toBeDefined();
    expect(view.getByText(LOGIN)).toBeDefined();
    expect(view.getByText("quarterly reports")).toBeDefined();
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
    const { view } = await openConnectionDialog();

    const remaining =
      field === "federationId"
        ? `yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`
        : `yc init --federation-id=${FEDERATION_ID}`;
    expect(view.queryAllByText(/^yc /).map((node) => node.textContent)).toEqual([remaining]);
    expect(view.getAllByText(UNAVAILABLE)).toHaveLength(1);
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
    const { view } = await openConnectionDialog();

    expect(view.getByText(`yc init --federation-id=${clusterId}`)).toBeDefined();
    expect(
      view.getByText(`yc managed-postgresql connect --id ${clusterId} --db=${database}`),
    ).toBeDefined();
    expect(view.queryByText(UNAVAILABLE)).toBeNull();
  });

  it("builds a command only for the databases inside the format", async () => {
    renderMyAccess([
      mdbGrant({ databaseConnection: connection({ databases: ["quarterly reports", "billing"] }) }),
    ]);
    const { view } = await openConnectionDialog();

    expect(view.queryByText(/--db=/)).toBeNull();
    expect(view.getByText(UNAVAILABLE)).toBeDefined();
    expect(view.queryByRole("button", { name: "Copy connect command" })).toBeNull();

    const choice = view.getByRole("radiogroup", { name: "Database for the command" });
    fireEvent.click(within(choice).getByRole("radio", { name: "billing" }));
    expect(
      view.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`),
    ).toBeDefined();
    expect(view.queryByText(UNAVAILABLE)).toBeNull();

    fireEvent.click(within(choice).getByRole("radio", { name: "quarterly reports" }));
    expect(view.queryByText(/--db=/)).toBeNull();
    expect(view.getByText(UNAVAILABLE)).toBeDefined();
  });

  it("keeps the dialog open and the chosen database when a refresh adds the group headers", async () => {
    let items = [mdbGrant(), ...fillerGrants(5)];
    const { queryClient } = renderMyAccess(() => items);
    const { dialog, view } = await openConnectionDialog();
    fireEvent.click(view.getByRole("radio", { name: "billing" }));
    expect(groupTitles()).toEqual([]);

    items = [...items, ...fillerGrants(1, 820)];
    await refresh(queryClient);

    await waitFor(() => expect(groupTitles()).toHaveLength(1));
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(
      currentConnectionDialog()
        .view.getByRole("radio", { name: "billing" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      currentConnectionDialog().view.getByText(
        `yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`,
      ),
    ).toBeDefined();
  });

  it("keeps the dialog open and the chosen database when the grant moves to another group", async () => {
    let items = [mdbGrant(), ...fillerGrants(6)];
    const { queryClient } = renderMyAccess(() => items);
    const { dialog, view } = await openConnectionDialog();
    fireEvent.click(view.getByRole("radio", { name: "billing" }));
    await waitFor(() => expect(groupTitles()).toHaveLength(1));
    expect(groupTitles()[0]).toContain("No expiry");

    items = [mdbGrant({ expiresAt: "2027-06-01T00:00:00Z" }), ...fillerGrants(6)];
    await refresh(queryClient);

    await waitFor(() => expect(groupTitles()).toHaveLength(2));
    expect(groupTitles()[0]).toContain("With an expiry date");
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(
      currentConnectionDialog()
        .view.getByRole("radio", { name: "billing" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      currentConnectionDialog().view.getByText(
        `yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`,
      ),
    ).toBeDefined();
  });

  it("keeps the first database selected after the removed choice returns", async () => {
    let items = [mdbGrant()];
    const { queryClient } = renderMyAccess(() => items);
    const { view } = await openConnectionDialog();
    fireEvent.click(view.getByRole("radio", { name: "billing" }));

    items = [mdbGrant({ databaseConnection: connection({ databases: ["orders", "reports"] }) })];
    await refresh(queryClient);

    expect(view.queryByRole("radio", { name: "billing" })).toBeNull();
    expect(view.getByRole("radio", { name: "reports" })).toBeDefined();
    expect(view.getByRole("radio", { name: "orders" }).getAttribute("aria-checked")).toBe("true");

    items = [
      mdbGrant({ databaseConnection: connection({ databases: ["orders", "reports", "billing"] }) }),
    ];
    await refresh(queryClient);

    expect(view.getByRole("radio", { name: "billing" })).toBeDefined();
    expect(view.getByRole("radio", { name: "orders" }).getAttribute("aria-checked")).toBe("true");
    expect(
      view.getByText(`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`),
    ).toBeDefined();
  });

  it("closes the dialog and clears the target when switching to History", async () => {
    const items = [mdbGrant()];
    const { router } = renderMyAccess(() => items);
    await openConnectionDialog();

    await act(async () => {
      await router.navigate({ to: "/access", search: { tab: "history" } });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("searchbox", { name: "Filter my access" }),
      ),
    );

    await act(async () => {
      await router.navigate({ to: "/access", search: { tab: "active" } });
    });
    expect(await findConnectionButton()).toBeDefined();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("drops copy state when the dialog closes and does not leak it to another grant", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderMyAccess([
      mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) }),
      plainGrant({
        databaseConnection: connection({ databases: ["orders"] }),
      }),
    ]);
    const first = await openConnectionDialog("Orders read-only");
    fireEvent.click(first.view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(connectStatus(first.view).textContent).toBe("Command copied"));
    fireEvent.click(first.view.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    const second = await openConnectionDialog("Reports read-only");
    expect(second.view.getAllByRole("status").map((region) => region.textContent)).toEqual([
      "",
      "",
    ]);
    fireEvent.click(second.view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(connectStatus(second.view).textContent).toBe("Command copied"));
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText.mock.calls).toEqual([
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`],
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`],
    ]);
  });

  it("keeps a late clipboard rejection from a closed dialog away from another grant", async () => {
    const closedCopy = Promise.withResolvers<void>();
    const writeText = vi.fn().mockReturnValueOnce(closedCopy.promise).mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderMyAccess([
      mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) }),
      plainGrant({
        databaseConnection: connection({ databases: ["orders"] }),
      }),
    ]);
    const first = await openConnectionDialog("Orders read-only");
    fireEvent.click(first.view.getByRole("button", { name: "Copy connect command" }));
    expect(writeText).toHaveBeenCalledTimes(1);
    fireEvent.click(first.view.getByRole("button", { name: "Close" }));

    const second = await openConnectionDialog("Reports read-only");
    fireEvent.click(second.view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(connectStatus(second.view).textContent).toBe("Command copied"));

    await act(async () => closedCopy.reject(new Error("denied")));
    expect(connectStatus(second.view).textContent).toBe("Command copied");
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
    const { view } = await openConnectionDialog();
    const copyConnect = view.getByRole("button", { name: "Copy connect command" });

    fireEvent.click(copyConnect);
    fireEvent.click(view.getByRole("radio", { name: "billing" }));
    fireEvent.click(copyConnect);
    expect(writeText.mock.calls).toEqual([
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`],
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=billing`],
    ]);

    await act(async () => billingCopy.resolve());
    expect(connectStatus(view).textContent).toBe("Command copied");
    await act(async () => ordersCopy.reject(new Error("denied")));

    expect(view.getAllByRole("status").map((region) => region.textContent)).toEqual([
      "",
      "Command copied",
    ]);
  });

  it("clears a connect copy status when switching away and back without copying again", async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    renderMyAccess([mdbGrant()]);
    const { view } = await openConnectionDialog();

    fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(connectStatus(view).textContent).toBe("Command copied"));
    fireEvent.click(view.getByRole("radio", { name: "billing" }));
    expect(connectStatus(view).textContent).toBe("");
    fireEvent.click(view.getByRole("radio", { name: "orders" }));

    expect(view.getAllByRole("status").map((region) => region.textContent)).toEqual(["", ""]);
  });

  it("keeps the sign-in copy status when only the database changes", async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    renderMyAccess([mdbGrant()]);
    const { view } = await openConnectionDialog();

    fireEvent.click(view.getByRole("button", { name: "Copy sign-in command" }));
    await waitFor(() => expect(view.getAllByRole("status")[0]?.textContent).toBe("Command copied"));
    fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(connectStatus(view).textContent).toBe("Command copied"));
    fireEvent.click(view.getByRole("radio", { name: "billing" }));

    expect(view.getAllByRole("status").map((region) => region.textContent)).toEqual([
      "Command copied",
      "",
    ]);
  });

  it.each(["resolve", "reject"])(
    "ignores a late connect copy that %ss after the command changed and returned",
    async (outcome) => {
      const pendingCopy = Promise.withResolvers<void>();
      stubClipboard(vi.fn().mockReturnValue(pendingCopy.promise));
      renderMyAccess([mdbGrant()]);
      const { view } = await openConnectionDialog();

      fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
      fireEvent.click(view.getByRole("radio", { name: "billing" }));
      fireEvent.click(view.getByRole("radio", { name: "orders" }));
      await act(async () => {
        if (outcome === "resolve") pendingCopy.resolve();
        else pendingCopy.reject(new Error("denied"));
        await Promise.resolve();
      });

      expect(view.getAllByRole("status").map((region) => region.textContent)).toEqual(["", ""]);
    },
  );

  it("clears the sign-in copy status when the federation changes and returns", async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    let items = [mdbGrant()];
    const { queryClient } = renderMyAccess(() => items);
    const { view } = await openConnectionDialog();
    fireEvent.click(view.getByRole("button", { name: "Copy sign-in command" }));
    await waitFor(() => expect(view.getAllByRole("status")[0]?.textContent).toBe("Command copied"));

    items = [
      mdbGrant({
        databaseConnection: connection({
          auth: { method: "iam", login: LOGIN, federationId: "bpf00000000000000001" },
        }),
      }),
    ];
    await refresh(queryClient);
    await view.findByText("yc init --federation-id=bpf00000000000000001");
    expect(view.getAllByRole("status")[0]?.textContent).toBe("");

    items = [mdbGrant()];
    await refresh(queryClient);
    await view.findByText(`yc init --federation-id=${FEDERATION_ID}`);
    expect(view.getAllByRole("status")[0]?.textContent).toBe("");
  });

  it("only confirms the sign-in copy when returning to a previously copied database", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    renderMyAccess([mdbGrant()]);
    const { view } = await openConnectionDialog();

    fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(connectStatus(view).textContent).toBe("Command copied"));
    fireEvent.click(view.getByRole("radio", { name: "billing" }));
    expect(view.queryByText("Command copied")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Copy sign-in command" }));
    await view.findByText("Command copied");
    fireEvent.click(view.getByRole("radio", { name: "orders" }));

    expect(writeText.mock.calls).toEqual([
      [`yc managed-postgresql connect --id ${CLUSTER_ID} --db=orders`],
      [`yc init --federation-id=${FEDERATION_ID}`],
    ]);
    expect(view.getAllByRole("status").map((region) => region.textContent)).toEqual([
      "Command copied",
      "",
    ]);
  });

  it("keeps a successful sign-in copy status beside a failed connect copy status", async () => {
    stubClipboard(
      vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied")),
    );
    renderMyAccess([mdbGrant()]);
    const { view } = await openConnectionDialog();

    fireEvent.click(view.getByRole("button", { name: "Copy sign-in command" }));
    await view.findByText("Command copied");
    fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
    await view.findByText("Clipboard unavailable. Select and copy the command.");

    expect(view.getAllByRole("status").map((region) => region.textContent)).toEqual([
      "Command copied",
      "Clipboard unavailable. Select and copy the command.",
    ]);
  });

  it.each(["sign-in", "connect"])(
    "drops the copied status when a refresh changes the %s command",
    async (command) => {
      stubClipboard(vi.fn().mockResolvedValue(undefined));
      let items = [mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) })];
      const { queryClient } = renderMyAccess(() => items);
      const { view } = await openConnectionDialog();
      fireEvent.click(view.getByRole("button", { name: `Copy ${command} command` }));
      await view.findByText("Command copied");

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

      await view.findByText(`yc managed-postgresql connect --id ${clusterId} --db=orders`);
      expect(view.queryByText("Command copied")).toBeNull();

      fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
      await waitFor(() => expect(connectStatus(view).textContent).toBe("Command copied"));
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
    const { view } = await openConnectionDialog();
    fireEvent.click(view.getByRole("button", { name: "Copy connect command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));

    const clusterId = "c9q00000000000000001";
    items = [mdbGrant({ databaseConnection: connection({ clusterId, databases: ["orders"] }) })];
    await refresh(queryClient);
    await view.findByText(`yc managed-postgresql connect --id ${clusterId} --db=orders`);

    await act(async () => {
      finishCopy();
      await Promise.resolve();
    });

    expect(view.queryByText("Command copied")).toBeNull();
    expect(connectStatus(view).textContent).toBe("");
  });

  it("focuses the top of the dialog on open and returns focus to the trigger once on close", async () => {
    renderMyAccess([mdbGrant()]);
    const button = await findConnectionButton();
    button.focus();
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog");
    const top = dialog.querySelector<HTMLElement>(".database-connection-body");
    expect(top?.getAttribute("tabindex")).toBe("-1");
    await waitFor(() => expect(document.activeElement).toBe(top));

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: connectionButtonName() }),
      ),
    );
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    renderMyAccess([mdbGrant()]);
    const button = await findConnectionButton();
    button.focus();
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: connectionButtonName() }),
      ),
    );
  });

  it.each([
    ["popstate", () => window.dispatchEvent(new Event("popstate"))],
    ["pagehide", () => window.dispatchEvent(new Event("pagehide"))],
  ])("closes on %s and returns focus to the trigger", async (_event, dispatch) => {
    renderMyAccess([mdbGrant()]);
    const button = await findConnectionButton();
    button.focus();
    fireEvent.click(button);
    await screen.findByRole("dialog");

    act(() => dispatch());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: connectionButtonName() }),
      ),
    );
  });

  it("does not steal focus on a background refresh while the dialog is open", async () => {
    let items = [mdbGrant()];
    const { queryClient } = renderMyAccess(() => items);
    const { dialog, view } = await openConnectionDialog();
    const close = view.getByRole("button", { name: "Close" });
    close.focus();
    expect(document.activeElement).toBe(close);

    items = [mdbGrant({ databaseConnection: connection({ databases: ["orders", "billing"] }) })];
    await refresh(queryClient);
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(document.activeElement).toBe(close);
  });

  it("returns focus to the search input when the trigger is hidden before closing", async () => {
    renderMyAccess([mdbGrant()]);
    const button = await findConnectionButton();
    button.focus();
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog");
    const style = document.createElement("style");
    style.textContent = 'button[data-connection-grant-id="701"] { display: none; }';
    document.head.appendChild(style);
    try {
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByRole("searchbox", { name: "Filter my access" }),
        ),
      );
    } finally {
      style.remove();
    }
  });

  it("closes the password dialog when the current user changes", async () => {
    const items = [passwordGrant(), ...fillerGrants(1)];
    let personId = createMeResponse().person.id;
    const { queryClient } = renderMyAccess(
      () => items,
      () =>
        createMeResponse({
          role: "user",
          owns: [],
          person: { ...createMeResponse().person, id: personId },
        }),
    );
    await openPasswordDialog();

    personId += 1;
    await queryClient.invalidateQueries({ queryKey: ["me"] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("moves focus to the dialog when a focused action becomes disabled on refresh", async () => {
    let items = [passwordGrant()];
    const { queryClient } = renderMyAccess(() => items);
    const { dialog, view } = await openConnectionDialog();
    const getPassword = view.getByRole("button", { name: "Get password" });
    getPassword.focus();
    expect(document.activeElement).toBe(getPassword);

    items = [
      passwordGrant({
        databaseConnection: {
          ...connection(),
          auth: {
            method: "password",
            login: "dopusk_example",
            canOrder: false,
            cannotOrderReason: "password_order_pending",
          },
        },
      }),
    ];
    await refresh(queryClient);

    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(getPassword.hasAttribute("disabled")).toBe(true);
    const top = dialog.querySelector<HTMLElement>(".database-connection-body");
    await waitFor(() => expect(document.activeElement).toBe(top));
  });

  it("returns focus inside the dialog when a focused control disappears on refresh", async () => {
    let items = [mdbGrant()];
    const { queryClient } = renderMyAccess(() => items);
    const { dialog, view } = await openConnectionDialog();
    const billing = view.getByRole("radio", { name: "billing" });
    billing.focus();
    expect(document.activeElement).toBe(billing);

    items = [mdbGrant({ databaseConnection: connection({ databases: ["orders"] }) })];
    await refresh(queryClient);

    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(view.queryByRole("radiogroup")).toBeNull();
    const top = dialog.querySelector<HTMLElement>(".database-connection-body");
    await waitFor(() => expect(document.activeElement).toBe(top));
  });
});
