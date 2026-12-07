import type { CurrentApprovers } from "@dopusk/contract";
import {
  createMeResponse,
  createPersonSummary,
  createRequestDetail,
  createRequestItemDetail,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { resetMockState } from "../src/mocks/controller";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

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

const OWNER = createPersonSummary({
  id: 42,
  login: "alice.owner",
  fullName: "Alice Owner",
  kind: "employee",
  status: "active",
});

async function renderRequestWithApprovers(approvers: CurrentApprovers, locale: "en" | "ru") {
  const me = createMeResponse({ locale });
  const detail = createRequestDetail({
    id: 901,
    status: "pending",
    author: me.person,
    beneficiary: me.person,
    items: [
      createRequestItemDetail({
        id: 9011,
        status: "pending",
        canDecide: false,
        currentStep: 1,
        stepsTotal: 1,
        currentApprovers: approvers,
        timeline: [
          { stage: "submitted", at: "2026-11-27T12:30:00Z", actor: me.person },
          {
            stage: "awaiting_approval",
            step: 1,
            stepsTotal: 1,
            approvers,
          },
        ],
      }),
    ],
  });

  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(me)),
    http.get("*/api/requests/901", () => HttpResponse.json(detail)),
  );

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/requests/901"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale={locale}>
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  await screen.findByRole("heading", { name: locale === "ru" ? "Позиции" : "Items" });
}

describe("RequestDetailView approver pool display", () => {
  it("shows both owners and admins for owners_or_admins in EN and RU", async () => {
    await renderRequestWithApprovers({ kind: "owners_or_admins", people: [OWNER] }, "en");
    const englishCaption = await screen.findByText(/Decides:\s+or admins$/);
    const ownerLink = await within(englishCaption).findByRole("link", { name: OWNER.fullName });
    expect(ownerLink.getAttribute("href")).toBe(`/people/${OWNER.id}`);
    const englishStage = within(screen.getByRole("list", { name: "Item stages" })).getByText(
      /Waiting for access owners or admins ·$/,
    );
    expect(englishStage.textContent).toBe("Waiting for access owners or admins · Alice Owner");
    expect(
      within(englishStage).getByRole("link", { name: OWNER.fullName }).getAttribute("href"),
    ).toBe(`/people/${OWNER.id}`);

    cleanup();

    await renderRequestWithApprovers({ kind: "owners_or_admins", people: [OWNER] }, "ru");
    const russianCaption = await screen.findByText(/Решает:\s+или администраторы$/);
    expect(within(russianCaption).getByRole("link", { name: OWNER.fullName })).toBeDefined();
    const russianStage = within(screen.getByRole("list", { name: "Этапы позиции" })).getByText(
      /Ждёт владельцев доступа или администраторов ·$/,
    );
    expect(russianStage.textContent).toBe(
      "Ждёт владельцев доступа или администраторов · Alice Owner",
    );
    expect(
      within(russianStage).getByRole("link", { name: OWNER.fullName }).getAttribute("href"),
    ).toBe(`/people/${OWNER.id}`);
  });

  it("keeps owners-only and admins-only captions distinct", async () => {
    await renderRequestWithApprovers({ kind: "owners", people: [OWNER] }, "en");
    const ownersLine = await screen.findByText(/Decides:$/);
    expect(within(ownersLine).getByRole("link", { name: OWNER.fullName })).toBeDefined();
    expect(ownersLine.textContent).not.toContain("or admins");

    cleanup();

    await renderRequestWithApprovers({ kind: "admins", people: [OWNER] }, "ru");
    await screen.findByText(/Решают администраторы/);
  });
});
