import type { VpnDevice, VpnGrantDevicesResponse } from "@dopusk/contract";
import { createMeResponse, createMyGrant } from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";
import { vpnKeys } from "../../src/services/vpn";

const holder = createMeResponse({ role: "user", owns: [] });
const baseGrant = createMyGrant({ id: 1002, status: "active", expiresAt: undefined });
const vpnGrant = {
  ...baseGrant,
  entitlement: { ...baseGrant.entitlement, name: "Tunnel access" },
  system: { ...baseGrant.system, connectorType: "vpn" },
};

const sampleDevices: readonly VpnDevice[] = [
  {
    id: 501,
    grantId: vpnGrant.id,
    systemCode: "lab-vpn",
    endpoint: "lab-tunnel",
    protocol: "wireguard",
    name: "Work laptop",
    origin: "browser",
    publicKey: "BQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
    address: "192.0.2.11",
    hasPsk: true,
    lastSeenAt: "2026-11-27T11:30:00Z",
    createdAt: "2026-11-10T09:15:00Z",
    deliveredAt: "2026-11-10T09:16:00Z",
  },
  {
    id: 502,
    grantId: vpnGrant.id,
    systemCode: "lab-vpn",
    endpoint: "lab-tunnel",
    protocol: "openvpn",
    name: "Imported phone",
    origin: "imported",
    certNotAfter: "2027-11-15T00:00:00Z",
    createdAt: "2026-10-01T08:00:00Z",
  },
];

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function renderMyAccess() {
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

async function openVpnProfile() {
  fireEvent.click(await screen.findByRole("button", { name: "More actions: Tunnel access" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "VPN profile" }));
}

describe("VpnProfileDialog devices (#330)", () => {
  it("lists owner's grant devices without calling admin endpoint and revokes after confirmation", async () => {
    let devices: VpnDevice[] = [...sampleDevices];
    let personDevicesCalls = 0;
    const deletedIds: number[] = [];

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(holder)),
      http.get("*/api/grants/mine", () =>
        HttpResponse.json({ items: [vpnGrant], nextCursor: null }),
      ),
      http.get("*/api/grants/1002/devices", () =>
        HttpResponse.json({
          items: devices,
          endpoint: {
            protocol: "wireguard",
            publicKey: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
            listenPort: 51820,
            publicAddress: "vpn.example.test:51820",
            routes: ["192.0.2.0/24"],
          },
        } satisfies VpnGrantDevicesResponse),
      ),
      http.get("*/api/people/:id/vpn-devices", () => {
        personDevicesCalls += 1;
        return HttpResponse.json(
          { code: "forbidden", message: "Admin required", details: { reason: "admin_required" } },
          { status: 403 },
        );
      }),
      http.delete("*/api/vpn/devices/:id", ({ params }) => {
        const id = Number(params.id);
        deletedIds.push(id);
        devices = devices.filter((device) => device.id !== id);
        return HttpResponse.json({ taskId: 901 }, { status: 202 });
      }),
    );

    const { queryClient } = renderMyAccess();
    queryClient.setQueryData(vpnKeys.personDevices(holder.person.id), { items: devices });

    await openVpnProfile();

    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Work laptop")).toBeDefined();
    expect(within(dialog).getByText("Imported phone")).toBeDefined();
    expect(within(dialog).getByText("WireGuard")).toBeDefined();
    expect(within(dialog).getByText("OpenVPN")).toBeDefined();
    expect(within(dialog).getByText("imported")).toBeDefined();
    expect(within(dialog).getByText("192.0.2.11")).toBeDefined();
    expect(personDevicesCalls).toBe(0);

    const listItems = within(dialog).getAllByRole("listitem");
    expect(listItems).toHaveLength(2);
    const laptopRow = listItems[0];
    if (!laptopRow) throw new Error("Missing device row");

    // Cancel confirmation with Keep
    fireEvent.click(within(laptopRow).getByRole("button", { name: "Revoke" }));
    expect(await within(dialog).findByText("Revoke “Work laptop”?")).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep" }));
    expect(deletedIds).toEqual([]);
    expect(await within(dialog).findByText("Work laptop")).toBeDefined();

    // Confirm revoke
    const refreshedRows = within(dialog).getAllByRole("listitem");
    const firstRow = refreshedRows[0];
    if (!firstRow) throw new Error("Missing device row");
    fireEvent.click(within(firstRow).getByRole("button", { name: "Revoke" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Revoke device" }));

    await waitFor(() => {
      expect(deletedIds).toEqual([501]);
      expect(within(dialog).queryByText("Work laptop")).toBeNull();
    });
    expect(within(dialog).getByText("Imported phone")).toBeDefined();
    expect(screen.getByText("VPN device revoking · Work laptop")).toBeDefined();
    expect(queryClient.getQueryState(vpnKeys.personDevices(holder.person.id))?.isInvalidated).toBe(
      true,
    );
    expect(personDevicesCalls).toBe(0);
  });

  it("shows API reason error in confirmation step without closing the dialog", async () => {
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(holder)),
      http.get("*/api/grants/mine", () =>
        HttpResponse.json({ items: [vpnGrant], nextCursor: null }),
      ),
      http.get("*/api/grants/1002/devices", () => HttpResponse.json({ items: [sampleDevices[0]] })),
      http.delete("*/api/vpn/devices/501", () =>
        HttpResponse.json(
          {
            code: "conflict",
            message: "VPN grant is not active",
            details: { reason: "grant_not_active" },
          },
          { status: 409 },
        ),
      ),
    );

    renderMyAccess();
    await openVpnProfile();

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Work laptop");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Revoke device" }));

    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "The access is no longer active",
    );
    expect(screen.getByRole("dialog")).toBeDefined();
  });
});
