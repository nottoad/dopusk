import type { CatalogItem, MeResponse } from "@dopusk/contract";
import {
  createCatalogItem,
  createEffectiveSettings,
  createMeResponse,
  createOnboardingCheckResponse,
  createOwnerPerson,
  createPersonSummary,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { catalogItemToDraftItem, writeRequestDraft } from "../src/features/catalog/draftStore";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { resetMockState } from "../src/mocks/controller";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

const SYS_OWNER = createOwnerPerson({
  id: 10,
  login: "sergei.system",
  fullName: "Sergei SystemOwner",
  inherited: true,
});

const ITEM_OWNER = createOwnerPerson({
  id: 20,
  login: "irina.item",
  fullName: "Irina ItemOwner",
  inherited: false,
});

const DUAL_OWNER = createOwnerPerson({
  id: 30,
  login: "dmitry.dual",
  fullName: "Dmitry DualOwner",
  inherited: true,
  direct: true,
});

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function renderRoute(path: string, me: MeResponse, items: CatalogItem[]) {
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(me)),
    http.get("*/api/settings/effective", () => HttpResponse.json(createEffectiveSettings())),
    http.get("*/api/onboarding/check", () => HttpResponse.json(createOnboardingCheckResponse())),
    http.get("*/api/catalog", () =>
      HttpResponse.json({
        items,
        total: items.length,
        nextCursor: null,
        snapshotAt: "2026-11-29T10:00:00Z",
        snapshotStale: false,
      }),
    ),
  );

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function rowFor(name: string): HTMLElement {
  const row = screen.getByText(name).closest<HTMLElement>(".li, .sunk");
  if (!row) throw new Error(`Missing container row for ${name}`);
  return row;
}

describe("pre-submit approver previews (#109 Option B2)", () => {
  it("shows only item owners on RequestStep2View and avoids false self-owner warning for overridden system owners", async () => {
    const me = createMeResponse({
      person: createPersonSummary({
        id: SYS_OWNER.id,
        login: SYS_OWNER.login,
        fullName: SYS_OWNER.fullName,
      }),
    });
    const standardOverride = createCatalogItem({
      id: 101,
      name: "Standard Override",
      code: "std-override",
      approvalClass: "standard",
      owners: [SYS_OWNER, ITEM_OWNER],
    });
    const dualOwnership = createCatalogItem({
      id: 102,
      name: "Dual Ownership",
      code: "dual-own",
      approvalClass: "standard",
      owners: [SYS_OWNER, DUAL_OWNER],
    });
    const privilegedItem = createCatalogItem({
      id: 103,
      name: "Privileged Role",
      code: "priv-role",
      approvalClass: "privileged",
      owners: [SYS_OWNER, ITEM_OWNER],
    });

    const items = [standardOverride, dualOwnership, privilegedItem];
    writeRequestDraft(me.person.id, {
      recipientMode: "me",
      recipient: null,
      items: items.map(catalogItemToDraftItem),
      justification: "Need access for deployment",
      updatedAt: Date.now(),
    });

    renderRoute("/requests/new", me, items);

    await screen.findByText("Standard Override");

    const stdRow = rowFor("Standard Override");
    expect(within(stdRow).getByText("Approver: Irina ItemOwner")).toBeDefined();
    expect(stdRow.textContent).not.toContain("Sergei SystemOwner");
    expect(
      within(stdRow).queryByText("You are an owner — another owner or an admin will decide"),
    ).toBeNull();

    const dualRow = rowFor("Dual Ownership");
    expect(within(dualRow).getByText("Approver: Dmitry DualOwner")).toBeDefined();
    expect(dualRow.textContent).not.toContain("Sergei SystemOwner");

    const privRow = rowFor("Privileged Role");
    expect(within(privRow).getByText("Approver: Admins")).toBeDefined();
    expect(privRow.textContent).not.toContain("Sergei SystemOwner");
    expect(privRow.textContent).not.toContain("Irina ItemOwner");
  });

  it("falls back to system owners on RequestStep2View when the sole item owner is the requester", async () => {
    const me = createMeResponse({
      person: createPersonSummary({
        id: ITEM_OWNER.id,
        login: ITEM_OWNER.login,
        fullName: ITEM_OWNER.fullName,
      }),
    });
    const standardOverride = createCatalogItem({
      id: 104,
      name: "Fallback Check",
      code: "fallback-check",
      approvalClass: "standard",
      owners: [SYS_OWNER, ITEM_OWNER],
    });

    writeRequestDraft(me.person.id, {
      recipientMode: "me",
      recipient: null,
      items: [catalogItemToDraftItem(standardOverride)],
      justification: "Need access for deployment",
      updatedAt: Date.now(),
    });

    renderRoute("/requests/new", me, [standardOverride]);

    await screen.findByText("Fallback Check");
    const row = rowFor("Fallback Check");
    expect(within(row).getByText("Approver: Sergei SystemOwner")).toBeDefined();
    expect(
      within(row).getByText("You are an owner — another owner or an admin will decide"),
    ).toBeDefined();
  });

  it("shows only primary approvers on RequestStep3View", async () => {
    const me = createMeResponse({
      person: createPersonSummary({
        id: SYS_OWNER.id,
        login: SYS_OWNER.login,
        fullName: SYS_OWNER.fullName,
      }),
    });
    const standardOverride = createCatalogItem({
      id: 201,
      name: "Review Override",
      code: "review-override",
      approvalClass: "standard",
      owners: [SYS_OWNER, ITEM_OWNER],
    });
    const privilegedItem = createCatalogItem({
      id: 202,
      name: "Review Privileged",
      code: "review-priv",
      approvalClass: "privileged",
      owners: [SYS_OWNER, ITEM_OWNER],
    });

    const items = [standardOverride, privilegedItem];
    writeRequestDraft(me.person.id, {
      recipientMode: "me",
      recipient: null,
      items: items.map(catalogItemToDraftItem),
      justification: "Need access for deployment",
      updatedAt: Date.now(),
    });

    renderRoute("/requests/new/review", me, items);

    await screen.findByText("Review Override");
    const stdRow = rowFor("Review Override");
    expect(stdRow.textContent).toContain("Approver: Irina ItemOwner");
    expect(stdRow.textContent).not.toContain("Sergei SystemOwner");

    const privRow = rowFor("Review Privileged");
    expect(privRow.textContent).toContain("Approver: Admins");
    expect(privRow.textContent).not.toContain("Irina ItemOwner");
  });

  it("shows only primary approvers on OnboardingView", async () => {
    const me = createMeResponse({
      person: createPersonSummary({
        id: 99,
        login: "hr.manager",
        fullName: "HR Manager",
      }),
    });
    const standardOverride = createCatalogItem({
      id: 301,
      name: "Onboarding Override",
      code: "onboard-override",
      approvalClass: "standard",
      owners: [SYS_OWNER, ITEM_OWNER],
    });

    window.sessionStorage.setItem(
      `dopusk.onboardingDraft.v1:${me.person.id}`,
      JSON.stringify({
        values: {
          fullName: "Roman Grigoriev",
          login: "roman.grigoriev",
          email: "roman.grigoriev@example.com",
          kind: "employee",
          justification: "New QA engineer onboarding",
        },
        items: [catalogItemToDraftItem(standardOverride)],
      }),
    );

    renderRoute("/onboarding", me, [standardOverride]);

    await screen.findByText("Onboarding Override");
    const row = rowFor("Onboarding Override");
    expect(within(row).getByText("Approver: Irina ItemOwner")).toBeDefined();
    expect(row.textContent).not.toContain("Sergei SystemOwner");
  });
});
