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

it("serializes concurrent decisions for overlapping imports", async () => {
  const settings = (await (
    await call(browserMockHandlers, "GET", "/api/admin/settings")
  ).json()) as { revision: number };
  await call(browserMockHandlers, "PUT", "/api/admin/settings", {
    revision: settings.revision,
    settings: { memberImportApproval: "all" },
  });
  const catalog = createCatalogAdminMock();
  const controller = createContractMocks();
  let actor = createMeResponse({ role: "admin" });
  const handlers = [
    ...createGovernanceMockHandlers(catalog, controller.handlerMap, () => actor),
    ...catalog.handlers,
    ...Object.values(controller.handlerMap),
  ];
  const first = (await (
    await call(handlers, "POST", "/api/admin/catalog/import/members/apply", {
      entitlementIds: [10],
    })
  ).json()) as { requestId: number };
  const second = (await (
    await call(handlers, "POST", "/api/admin/catalog/import/members/apply", {
      entitlementIds: [10, 12],
    })
  ).json()) as { requestId: number };
  actor = { ...actor, person: { ...actor.person, id: 2 } };
  const results = await Promise.all(
    [first, second].map(({ requestId }) =>
      call(handlers, "POST", `/api/admin/governance/${requestId}/approve`, {}),
    ),
  );
  expect(results.map((result) => result.status)).toEqual([200, 409]);
  expect(await results[1]?.json()).toMatchObject({ details: { reason: "stale_revision" } });
  expect(
    (await (await call(handlers, "GET", "/api/admin/governance")).json()).requests,
  ).toHaveLength(1);
});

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

it("keeps a requested access item until its governance request is cancelled", async () => {
  const settings = (await (
    await call(browserMockHandlers, "GET", "/api/admin/settings")
  ).json()) as { revision: number };
  expect(
    (
      await call(browserMockHandlers, "PUT", "/api/admin/settings", {
        revision: settings.revision,
        settings: { reconcileModeRequiresApproval: true },
      })
    ).status,
  ).toBe(200);
  const catalog = createCatalogAdminMock();
  const controller = createContractMocks();
  const handlers = [
    ...createGovernanceMockHandlers(catalog, controller.handlerMap),
    ...catalog.handlers,
    ...Object.values(controller.handlerMap),
  ];
  const item = catalog.getEntitlement(13);
  if (!item) throw new Error("Missing access fixture");
  const response = await call(handlers, "PATCH", "/api/admin/entitlements/13", {
    revision: item.revision,
    reconcileMode: item.reconcileMode === "off" ? "observe" : "off",
  });
  const pending = (await response.json()) as { requestId: number };
  const blocked = await call(handlers, "DELETE", "/api/admin/entitlements/13");
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({ details: { reason: "governance_pending" } });
  expect(catalog.getEntitlement(13)).toBeDefined();
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${pending.requestId}/cancel`, {})).status,
  ).toBe(200);
  expect((await call(handlers, "DELETE", "/api/admin/entitlements/13")).status).toBe(200);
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
    revision: number;
  };
  const next = panel.reconcileCeiling === "off" ? "observe" : "off";
  const changed = (await (
    await call(handlers, "PATCH", "/api/admin/panel-systems/41", {
      revision: panel.revision,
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
  const afterApprove = (await (
    await call(handlers, "GET", "/api/admin/panel-systems/41")
  ).json()) as { reconcileCeiling: string; revision: number };
  expect(afterApprove.reconcileCeiling).toBe(next);
  actor = { ...actor, person: { ...actor.person, id: 1 } };
  const mixed = await call(handlers, "PATCH", "/api/admin/panel-systems/41", {
    revision: afterApprove.revision,
    reconcileCeiling: panel.reconcileCeiling,
    name: "Renamed system",
  });
  expect(mixed.status).toBe(409);
  expect(await (await call(handlers, "GET", "/api/admin/panel-systems/41")).json()).toMatchObject({
    name: panel.name,
    reconcileCeiling: next,
  });
  actor = { ...actor, person: { ...actor.person, id: 1 } };
  const before = catalog.getEntitlement(11)?.activeGrantsCount;
  const imported = (await (
    await call(handlers, "POST", "/api/admin/catalog/import/members/apply", {
      entitlementIds: [11],
    })
  ).json()) as { status: string; requestId: number };
  expect(imported.status).toBe("pending");
  expect((await call(handlers, "DELETE", "/api/admin/entitlements/11")).status).toBe(409);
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

it("rechecks an import preview after another pending batch is applied", async () => {
  const settings = (await (
    await call(browserMockHandlers, "GET", "/api/admin/settings")
  ).json()) as { revision: number };
  expect(
    (
      await call(browserMockHandlers, "PUT", "/api/admin/settings", {
        revision: settings.revision,
        settings: { memberImportApproval: "all" },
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
  const first = (await (
    await call(handlers, "POST", "/api/admin/catalog/import/members/apply", {
      entitlementIds: [10],
    })
  ).json()) as { requestId: number };
  const second = (await (
    await call(handlers, "POST", "/api/admin/catalog/import/members/apply", {
      entitlementIds: [10, 12],
    })
  ).json()) as { requestId: number };
  actor = { ...actor, person: { ...actor.person, id: 2 } };
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${first.requestId}/approve`, {})).status,
  ).toBe(200);
  const stale = await call(
    handlers,
    "POST",
    `/api/admin/governance/${second.requestId}/approve`,
    {},
  );
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ details: { reason: "stale_revision" } });
  const pending = (await (await call(handlers, "GET", "/api/admin/governance")).json()) as {
    requests: { id: number }[];
  };
  expect(pending.requests.map((request) => request.id)).toContain(second.requestId);
});

it("rejects an import after an approved mode change in the same system", async () => {
  const settings = (await (
    await call(browserMockHandlers, "GET", "/api/admin/settings")
  ).json()) as { revision: number };
  expect(
    (
      await call(browserMockHandlers, "PUT", "/api/admin/settings", {
        revision: settings.revision,
        settings: { memberImportApproval: "all", reconcileModeRequiresApproval: true },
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
  const item = catalog.getEntitlement(13);
  if (!item) throw new Error("Missing access fixture");
  const pending = (await (
    await call(handlers, "POST", "/api/admin/catalog/import/members/apply", {
      entitlementIds: [13],
    })
  ).json()) as { requestId: number };
  const mode = (await (
    await call(handlers, "PATCH", "/api/admin/entitlements/13", {
      revision: item.revision,
      reconcileMode: "observe",
    })
  ).json()) as { requestId: number };
  actor = { ...actor, person: { ...actor.person, id: 2 } };
  expect(
    (await call(handlers, "POST", `/api/admin/governance/${mode.requestId}/approve`, {})).status,
  ).toBe(200);
  const stale = await call(
    handlers,
    "POST",
    `/api/admin/governance/${pending.requestId}/approve`,
    {},
  );
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ details: { reason: "stale_revision" } });
  const list = (await (await call(handlers, "GET", "/api/admin/governance")).json()) as {
    requests: { id: number }[];
  };
  expect(list.requests.map((request) => request.id)).toContain(pending.requestId);
});
