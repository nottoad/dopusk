import type { MeResponse, VpnDevice } from "@dopusk/contract";
import { createMeResponse, createPersonSummary } from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { resetMockState } from "../../src/mocks/controller";
import { devPeopleHandlers, resetPeopleMockState } from "../../src/mocks/people";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";
import { vpnKeys } from "../../src/services/vpn";

const personDevicesFixture: readonly VpnDevice[] = [
  {
    id: 701,
    grantId: 217,
    systemCode: "lab-vpn",
    endpoint: "lab-tunnel",
    protocol: "wireguard",
    name: "Office workstation",
    origin: "imported",
    publicKey: "CQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
    address: "192.0.2.12",
    hasPsk: true,
    lastSeenAt: "2026-11-26T18:05:00Z",
    createdAt: "2026-10-01T08:00:00Z",
  },
  {
    id: 702,
    grantId: 218,
    systemCode: "lab-vpn",
    endpoint: "lab-openvpn",
    protocol: "openvpn",
    name: "Travel laptop",
    origin: "emailed",
    certNotAfter: "2027-11-15T00:00:00Z",
    createdAt: "2026-11-15T10:00:00Z",
  },
];

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  resetPeopleMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function renderPeopleApp(initialPath: string, locale: "en" | "ru" = "en") {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });

  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale={locale}>
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  return { queryClient };
}

function mockMe(me: MeResponse) {
  mockServer.use(http.get("*/api/me", () => HttpResponse.json(me)));
}

describe("Person card VPN devices (#330)", () => {
  it("translates generated imported names while preserving a custom name", async () => {
    const [device] = personDevicesFixture;
    if (!device) throw new Error("Missing VPN device fixture");
    mockMe(createMeResponse({ role: "admin", adminCount: 2, locale: "ru" }));
    mockServer.use(
      http.get("*/api/people/2/vpn-devices", () =>
        HttpResponse.json({
          items: [
            { ...device, name: `Imported ${device.address}` },
            { ...device, id: 703, name: "Custom name" },
          ],
        }),
      ),
      ...devPeopleHandlers,
    );
    renderPeopleApp("/people/2", "ru");
    const name = await screen.findByText("Импортировано: 192.0.2.12");
    expect(screen.getByText("Custom name")).toBeDefined();
    const row = name.closest("tr");
    if (!row) throw new Error("Missing imported device row");
    fireEvent.click(within(row).getByRole("button", { name: "Отозвать" }));
    expect(
      await screen.findByRole("alertdialog", { name: /Импортировано: 192.0.2.12/ }),
    ).toBeDefined();
  });
  it("shows VPN devices to admins and revokes a device with confirmation and query invalidation", async () => {
    let devices: VpnDevice[] = [...personDevicesFixture];
    const deletedIds: number[] = [];

    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/2/vpn-devices", () => HttpResponse.json({ items: devices })),
      http.delete("*/api/vpn/devices/:id", ({ params }) => {
        const id = Number(params.id);
        deletedIds.push(id);
        devices = devices.filter((device) => device.id !== id);
        return HttpResponse.json({ taskId: 902 }, { status: 202 });
      }),
      ...devPeopleHandlers,
    );

    const { queryClient } = renderPeopleApp("/people/2");
    queryClient.setQueryData(vpnKeys.grantDevices(217), { items: [personDevicesFixture[0]] });

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Oleg Kuznetsov/ })).toBeDefined();
    });

    const heading = await screen.findByRole("heading", { level: 2, name: "VPN devices" });
    const panel = heading.closest("section");
    if (!panel) throw new Error("Missing VPN devices panel");

    expect(await within(panel).findByText("Office workstation")).toBeDefined();
    expect(within(panel).getByText("Travel laptop")).toBeDefined();
    expect(within(panel).getByText("WireGuard")).toBeDefined();
    expect(within(panel).getByText("OpenVPN")).toBeDefined();
    expect(within(panel).getByText("imported")).toBeDefined();
    expect(within(panel).getByText("Sent by email")).toBeDefined();

    const rows = within(panel).getAllByRole("row");
    const firstDataRow = rows[1];
    if (!firstDataRow) throw new Error("Missing first VPN device row");

    // Cancel first
    fireEvent.click(within(firstDataRow).getByRole("button", { name: "Revoke" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(within(confirmDialog).getByText("Revoke “Office workstation”?")).toBeDefined();
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Keep" }));
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
    expect(deletedIds).toEqual([]);

    // Confirm revoke
    fireEvent.click(within(firstDataRow).getByRole("button", { name: "Revoke" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke device" }));

    await waitFor(() => {
      expect(deletedIds).toEqual([701]);
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(within(panel).queryByText("Office workstation")).toBeNull();
    });
    expect(within(panel).getByText("Travel laptop")).toBeDefined();
    expect(screen.getByText("VPN device revoking · Office workstation")).toBeDefined();
    expect(queryClient.getQueryState(vpnKeys.grantDevices(217))?.isInvalidated).toBe(true);
  });

  it("hides VPN devices panel and does not call /api/people/:id/vpn-devices for non-admins", async () => {
    let personVpnCalls = 0;

    mockMe(
      createMeResponse({
        role: "user",
        adminCount: undefined,
        person: createPersonSummary({ id: 1 }),
      }),
    );
    mockServer.use(
      http.get("*/api/people/:id/vpn-devices", () => {
        personVpnCalls += 1;
        return HttpResponse.json(
          { code: "forbidden", message: "Admin required", details: { reason: "admin_required" } },
          { status: 403 },
        );
      }),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/1");

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 1, name: /Elena Sokolova/ })).toBeDefined();
    });
    expect(screen.queryByRole("heading", { level: 2, name: "VPN devices" })).toBeNull();
    expect(personVpnCalls).toBe(0);
  });

  it("marks a tunnel device without a PSK (#454)", async () => {
    const [withPsk, openVpn] = personDevicesFixture;
    if (!withPsk || !openVpn) throw new Error("Missing VPN device fixtures");
    const legacy: VpnDevice = { ...withPsk, id: 703, name: "Legacy tablet", hasPsk: false };

    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/2/vpn-devices", () =>
        HttpResponse.json({ items: [withPsk, legacy, openVpn] }),
      ),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/2");

    const row = async (name: string) => {
      const cell = await screen.findByText(name);
      const found = cell.closest("tr");
      if (!found) throw new Error(`Missing row of ${name}`);
      return within(found);
    };
    expect((await row("Legacy tablet")).getByText("no PSK")).toBeDefined();
    expect((await row("Office workstation")).queryByText("no PSK")).toBeNull();
    expect((await row("Travel laptop")).queryByText("no PSK")).toBeNull();
  });

  it("surfaces error in revoke dialog without closing it", async () => {
    mockMe(createMeResponse({ role: "admin", adminCount: 2 }));
    mockServer.use(
      http.get("*/api/people/2/vpn-devices", () =>
        HttpResponse.json({ items: [personDevicesFixture[0]] }),
      ),
      http.delete("*/api/vpn/devices/701", () =>
        HttpResponse.json(
          {
            code: "conflict",
            message: "VPN grant is not active",
            details: { reason: "grant_not_active" },
          },
          { status: 409 },
        ),
      ),
      ...devPeopleHandlers,
    );

    renderPeopleApp("/people/2");

    const heading = await screen.findByRole("heading", { level: 2, name: "VPN devices" });
    const panel = heading.closest("section");
    if (!panel) throw new Error("Missing VPN devices panel");
    await within(panel).findByText("Office workstation");

    fireEvent.click(within(panel).getByRole("button", { name: "Revoke" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke device" }));

    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "The access is no longer active",
    );
    expect(screen.getByRole("alertdialog")).toBeDefined();
  });
});
