import { createAuditEvent, createMeResponse } from "@dopusk/contract/testing";
import { createTranslator } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

const t = createTranslator("en");

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterAll(() => mockServer.close());

it("links audit actors and holders with person IDs and keeps system and unlinked actors plain", async () => {
  const user = createAuditEvent({
    actorId: 31,
    actorLogin: "reviewer",
    details: { entitlementId: 7, personId: 45, personName: "Sam Lee" },
  });
  const system = createAuditEvent({
    id: 1002,
    actorKind: "system",
    actorId: 31,
    actorLogin: "scheduler",
  });
  const agent = createAuditEvent({
    id: 1003,
    actorKind: "agent",
    actorId: undefined,
    actorLogin: "automation",
  });
  mockServer.use(
    http.get("*/api/me", () =>
      HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
    ),
    http.get("*/api/audit", () =>
      HttpResponse.json({ items: [user, system, agent], nextCursor: null }),
    ),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/audit?period=all"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );

  const table = within(await screen.findByRole("table"));
  const systemActor = table.getByRole("cell", { name: t("audit.actor.automatically") });
  const agentActor = table.getByRole("cell", {
    name: `${agent.actorLogin} ${t("audit.actor.agent")}`,
  });
  expect(within(systemActor).queryByRole("link")).toBeNull();
  expect(within(agentActor).queryByRole("link")).toBeNull();
  const userActor = table.getByRole("link", { name: user.actorLogin });
  expect(userActor.getAttribute("href")).toBe("/people/31");

  const userRow = userActor.closest("tr");
  if (!userRow) throw new Error("Missing audit event row");
  fireEvent.click(within(userRow).getByRole("button", { name: t("audit.expandAria") }));
  expect(
    table.getAllByRole("link", { name: user.actorLogin }).map((link) => link.getAttribute("href")),
  ).toEqual(["/people/31", "/people/31"]);
  expect(table.getByRole("link", { name: "Sam Lee" }).getAttribute("href")).toBe("/people/45");
});
