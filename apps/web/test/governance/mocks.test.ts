import {
  createAdminUser,
  createContractMocks,
  createMeResponse,
  createPersonSummary,
} from "@dopusk/contract/testing";
import { getResponse } from "msw";
import { expect, it } from "vitest";
import { createCatalogAdminMock } from "../../src/mocks/catalogAdmin";
import { createGovernanceMockHandlers } from "../../src/mocks/governance";
import { browserMockHandlers } from "../../src/mocks/registry";
import { getMockActiveAdminCount } from "../../src/mocks/users";

async function call(
  handlers: Parameters<typeof getResponse>[0],
  method: string,
  path: string,
  body?: unknown,
) {
  const response = await getResponse(
    handlers,
    new Request(`http://localhost${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }),
  );
  if (!response) throw new Error(`Missing mock response: ${method} ${path}`);
  return response;
}

it("counts only active linked unbanned mock administrators for the settings guard", () => {
  const active = createAdminUser({
    role: "admin",
    banned: false,
    person: createPersonSummary({ status: "active" }),
  });
  const noPerson = createAdminUser({ role: "admin", banned: false, person: undefined });
  const disabled = createAdminUser({
    role: "admin",
    banned: false,
    person: createPersonSummary({ status: "disabled" }),
  });
  const banned = createAdminUser({ role: "admin", banned: true });
  const user = createAdminUser({ role: "user", banned: false });
  expect(getMockActiveAdminCount([active, noPerson, disabled, banned, user])).toBe(1);
});

it("uses settings, gates mock changes and applies a decision once", async () => {
  const settings = (await (
    await call(browserMockHandlers, "GET", "/api/admin/settings")
  ).json()) as { revision: number };
  expect(
    (
      await call(browserMockHandlers, "PUT", "/api/admin/settings", {
        revision: settings.revision,
        settings: { reconcileModeRequiresApproval: true, memberImportApproval: "all" },
      })
    ).status,
  ).toBe(200);
  const catalog = createCatalogAdminMock();
  const controller = createContractMocks();
  let actor = createMeResponse({ role: "admin" });
  const handlers = [
    ...createGovernanceMockHandlers(catalog, controller.handlerMap, () => actor),
    ...catalog.handlers,
    ...Object.values(controller.handlerMap),
  ];
  const before = catalog.getEntitlement(10);
  if (!before) throw new Error("Missing access fixture");
  const mode = before.reconcileMode === "off" ? "observe" : "off";
  const sent = await call(handlers, "PATCH", "/api/admin/entitlements/10", {
    revision: before.revision,
    reconcileMode: mode,
  });
  const pending = (await sent.json()) as { status: string; requestId: number };
  expect(pending.status).toBe("pending");
  expect(catalog.getEntitlement(10)?.reconcileMode).toBe(before.reconcileMode);
  expect(
    (await (await call(handlers, "GET", "/api/admin/governance")).json()).requests,
  ).toHaveLength(1);
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${pending.requestId}/approve`, {})).status,
  ).toBe(403);
  actor = { ...actor, person: { ...actor.person, id: 2 } };
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${pending.requestId}/approve`, {})).status,
  ).toBe(200);
  expect(catalog.getEntitlement(10)?.reconcileMode).toBe(mode);
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${pending.requestId}/approve`, {})).status,
  ).toBe(409);
  expect(
    (await (await call(handlers, "GET", "/api/admin/governance")).json()).requests,
  ).toHaveLength(0);
  actor = { ...actor, role: "user" };
  expect((await call(handlers, "GET", "/api/admin/governance")).status).toBe(403);
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${pending.requestId}/approve`, {})).status,
  ).toBe(403);
});

it("holds panel ceilings and imports until a decision and does not apply rejected batches", async () => {
  const settings = (await (
    await call(browserMockHandlers, "GET", "/api/admin/settings")
  ).json()) as { revision: number };
  expect(
    (
      await call(browserMockHandlers, "PUT", "/api/admin/settings", {
        revision: settings.revision,
        settings: { reconcileModeRequiresApproval: true, memberImportApproval: "all" },
      })
    ).status,
  ).toBe(200);
  const catalog = createCatalogAdminMock();
  const controller = createContractMocks();
  let actor = createMeResponse({ role: "admin" });
  const handlers = [
    ...createGovernanceMockHandlers(catalog, controller.handlerMap, () => actor),
    ...catalog.handlers,
    ...Object.values(controller.handlerMap),
  ];
  const panel = (await (await call(handlers, "GET", "/api/admin/panel-systems/41")).json()) as {
    reconcileCeiling: string;
    name: string;
  };
  const next = panel.reconcileCeiling === "off" ? "observe" : "off";
  const changed = (await (
    await call(handlers, "PATCH", "/api/admin/panel-systems/41", {
      reconcileCeiling: next,
      name: panel.name,
    })
  ).json()) as { status: string; requestId: number; saved?: boolean };
  expect(changed.status).toBe("pending");
  expect(changed.saved).toBeUndefined();
  expect(
    (await (await call(handlers, "GET", "/api/admin/panel-systems/41")).json()).reconcileCeiling,
  ).toBe(panel.reconcileCeiling);
  actor = { ...actor, person: { ...actor.person, id: 2 } };
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${changed.requestId}/approve`, {})).status,
  ).toBe(200);
  expect(
    (await (await call(handlers, "GET", "/api/admin/panel-systems/41")).json()).reconcileCeiling,
  ).toBe(next);
  actor = { ...actor, person: { ...actor.person, id: 1 } };
  const mixed = (await (
    await call(handlers, "PATCH", "/api/admin/panel-systems/41", {
      reconcileCeiling: panel.reconcileCeiling,
      name: "Renamed system",
    })
  ).json()) as { requestId: number; saved?: boolean };
  expect(mixed.saved).toBe(true);
  expect(await (await call(handlers, "GET", "/api/admin/panel-systems/41")).json()).toMatchObject({
    name: "Renamed system",
    reconcileCeiling: next,
  });
  actor = { ...actor, person: { ...actor.person, id: 2 } };
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${mixed.requestId}/reject`, {})).status,
  ).toBe(200);
  actor = { ...actor, person: { ...actor.person, id: 1 } };
  const before = catalog.getEntitlement(11)?.activeGrantsCount;
  const imported = (await (
    await call(handlers, "POST", "/api/admin/catalog/import/members/apply", {
      entitlementIds: [11],
    })
  ).json()) as { status: string; requestId: number };
  expect(imported.status).toBe("pending");
  expect(catalog.getEntitlement(11)?.activeGrantsCount).toBe(before);
  actor = { ...actor, person: { ...actor.person, id: 2 } };
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${imported.requestId}/reject`, {})).status,
  ).toBe(200);
  expect(catalog.getEntitlement(11)?.activeGrantsCount).toBe(before);
  const again = (await (
    await call(handlers, "POST", "/api/admin/catalog/import/members/apply", {
      entitlementIds: [11],
    })
  ).json()) as { requestId: number };
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${again.requestId}/cancel`, {})).status,
  ).toBe(200);
  expect(catalog.getEntitlement(11)?.activeGrantsCount).toBe(before);
});

it("distinguishes own-account imports and applies an approved batch once", async () => {
  const settings = (await (
    await call(browserMockHandlers, "GET", "/api/admin/settings")
  ).json()) as { revision: number };
  expect(
    (
      await call(browserMockHandlers, "PUT", "/api/admin/settings", {
        revision: settings.revision,
        settings: { reconcileModeRequiresApproval: false, memberImportApproval: "own_account" },
      })
    ).status,
  ).toBe(200);
  const catalog = createCatalogAdminMock();
  const controller = createContractMocks();
  let actor = createMeResponse({ role: "admin" });
  const handlers = [
    ...createGovernanceMockHandlers(catalog, controller.handlerMap, () => actor),
    ...catalog.handlers,
    ...Object.values(controller.handlerMap),
  ];
  const nonOwn = await (
    await call(handlers, "POST", "/api/admin/catalog/import/members/apply", {
      entitlementIds: [11],
    })
  ).json();
  expect(nonOwn.status).toBeUndefined();
  const before = catalog.getEntitlement(10)?.activeGrantsCount;
  const pending = (await (
    await call(handlers, "POST", "/api/admin/catalog/import/members/apply", {
      entitlementIds: [10],
    })
  ).json()) as { status: string; requestId: number };
  expect(pending.status).toBe("pending");
  const list = await (await call(handlers, "GET", "/api/admin/governance")).json();
  expect(list.requests[0].containsOwnAccount).toBe(true);
  expect(catalog.getEntitlement(10)?.activeGrantsCount).toBe(before);
  actor = { ...actor, person: { ...actor.person, id: 2 } };
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${pending.requestId}/approve`, {})).status,
  ).toBe(200);
  expect(catalog.getEntitlement(10)?.activeGrantsCount).toBeGreaterThan(before ?? 0);
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${pending.requestId}/approve`, {})).status,
  ).toBe(409);
});

it("exposes the governed flow and administrator guard through browser handlers", async () => {
  const settings = (await (
    await call(browserMockHandlers, "GET", "/api/admin/settings")
  ).json()) as { revision: number };
  expect(
    (
      await call(browserMockHandlers, "PUT", "/api/admin/settings", {
        revision: settings.revision,
        settings: { reconcileModeRequiresApproval: true, memberImportApproval: "all" },
      })
    ).status,
  ).toBe(200);
  const item = (await (
    await call(browserMockHandlers, "GET", "/api/admin/entitlements/10")
  ).json()) as { revision: number; reconcileMode: string };
  const mode = item.reconcileMode === "off" ? "observe" : "off";
  const pending = (await (
    await call(browserMockHandlers, "PATCH", "/api/admin/entitlements/10", {
      revision: item.revision,
      reconcileMode: mode,
    })
  ).json()) as { status: string; requestId: number };
  expect(pending.status).toBe("pending");
  expect(
    (await (await call(browserMockHandlers, "GET", "/api/admin/entitlements/10")).json())
      .reconcileMode,
  ).toBe(item.reconcileMode);
  expect(
    (await (await call(browserMockHandlers, "GET", "/api/admin/governance")).json()).requests,
  ).toHaveLength(1);
  window.sessionStorage.setItem("dopusk.mockRole", "user");
  try {
    expect((await call(browserMockHandlers, "GET", "/api/admin/governance")).status).toBe(403);
    expect(
      (
        await call(
          browserMockHandlers,
          "POST",
          `/api/admin/governance/${pending.requestId}/approve`,
          {},
        )
      ).status,
    ).toBe(403);
  } finally {
    window.sessionStorage.removeItem("dopusk.mockRole");
  }
  expect(
    (
      await call(
        browserMockHandlers,
        "POST",
        `/api/admin/governance/${pending.requestId}/cancel`,
        {},
      )
    ).status,
  ).toBe(200);
  expect(
    (await (await call(browserMockHandlers, "GET", "/api/admin/governance")).json()).requests,
  ).toHaveLength(0);
});
