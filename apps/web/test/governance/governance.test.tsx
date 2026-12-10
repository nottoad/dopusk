import { ThemeProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { GovernanceApprovals } from "../../src/features/governance/GovernanceApprovals";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
});
afterAll(() => mockServer.close());

it("shows the change, prevents self-approval and sends another person's approval", async () => {
  const requests = [
    {
      id: 1,
      kind: "reconcile_mode",
      status: "pending",
      entitlementId: 7,
      systemId: null,
      previousMode: "enforce",
      targetMode: "off",
      summary: { name: "Finance", code: "finance" },
      containsOwnAccount: false,
      initiatedBy: 1,
      initiatorName: "First Admin",
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: 2,
      kind: "member_import",
      status: "pending",
      entitlementId: null,
      systemId: 9,
      previousMode: null,
      targetMode: null,
      summary: {
        memberCount: 2,
        system: "team",
        systemName: "Finance system",
        entitlements: [{ id: 8, name: "Finance", code: "finance-two" }],
      },
      containsOwnAccount: true,
      initiatedBy: 2,
      initiatorName: "Second Admin",
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: 3,
      kind: "system_ceiling",
      status: "pending",
      entitlementId: null,
      systemId: 7,
      previousMode: "enforce",
      targetMode: "off",
      summary: { name: "Finance system", code: "finance-system" },
      containsOwnAccount: false,
      initiatedBy: 2,
      initiatorName: "Second Admin",
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const submitted: number[] = [];
  mockServer.use(
    http.get("*/api/admin/governance", () => HttpResponse.json({ requests })),
    http.post("*/api/admin/governance/:id/approve", ({ params }) => {
      submitted.push(Number(params.id));
      return HttpResponse.json({
        ...requests[1],
        status: "approved",
        decidedBy: 1,
        decidedAt: "2026-01-02T00:00:00.000Z",
      });
    }),
  );
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <GovernanceApprovals personId={1} enabled />
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findAllByText("Enforce → Off")).toHaveLength(2);
  expect(screen.getByText("Access reconciliation mode")).toBeDefined();
  expect(screen.getByText("System reconciliation ceiling")).toBeDefined();
  expect(screen.getByRole("link", { name: "Finance (finance)" }).getAttribute("href")).toBe(
    "/catalog/7",
  );
  expect(screen.getByRole("link", { name: "Finance (finance-two)" }).getAttribute("href")).toBe(
    "/catalog/8",
  );
  expect(
    screen.getByRole("link", { name: "Finance system (finance-system)" }).getAttribute("href"),
  ).toBe("/systems/finance-system");
  expect(screen.getByRole("link", { name: "Finance system (team)" }).getAttribute("href")).toBe(
    "/systems/team",
  );
  expect(screen.getByText("2 grants expected")).toBeDefined();
  expect(screen.getByText("Includes the requester’s account")).toBeDefined();
  const own = screen.getByText("Requested by First Admin").closest<HTMLElement>(".stack");
  const other = screen.getByText("Includes the requester’s account").closest<HTMLElement>(".stack");
  if (!own || !other) throw new Error("Missing request cards");
  expect(within(own).queryByRole("button", { name: "Approve" })).toBeNull();
  fireEvent.click(within(other).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(submitted).toEqual([2]));
});

it("uses governance-specific guidance for duplicate, decided and stale requests", async () => {
  const { SUPPORTED_LOCALES, translate } = await import("@dopusk/i18n");
  const { governanceErrorDisplay } = await import("../../src/features/governance/errors");
  const { parseApiError } = await import("../../src/lib/errors");
  for (const locale of SUPPORTED_LOCALES) {
    for (const [reason, key] of [
      ["already_requested", "governance.error.alreadyRequested"],
      ["already_decided", "governance.error.alreadyDecided"],
      ["stale_revision", "governance.error.stale"],
    ] as const) {
      const error = parseApiError(
        { code: "conflict", message: "conflict", details: { reason } },
        409,
      );
      expect(governanceErrorDisplay(error, locale, true).description).toBe(translate(locale, key));
    }
  }
});

it("distinguishes same-name targets for each kind of governance request", async () => {
  const common = {
    status: "pending",
    previousMode: "observe",
    targetMode: "off",
    containsOwnAccount: false,
    initiatedBy: 2,
    initiatorName: "Another Admin",
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const requests = ["a", "b"].flatMap((suffix, index) => [
    {
      ...common,
      id: index * 3 + 1,
      kind: "reconcile_mode",
      entitlementId: index + 10,
      systemId: null,
      summary: { name: "Readers", code: `readers-${suffix}` },
    },
    {
      ...common,
      id: index * 3 + 2,
      kind: "system_ceiling",
      entitlementId: null,
      systemId: index + 20,
      summary: { name: "Directory", code: `directory-${suffix}` },
    },
    {
      ...common,
      id: index * 3 + 3,
      kind: "member_import",
      entitlementId: null,
      systemId: index + 20,
      previousMode: null,
      targetMode: null,
      summary: {
        system: `directory-${suffix}`,
        systemName: "Directory",
        memberCount: 1,
        entitlements: [{ id: index + 30, name: "Readers", code: `import-${suffix}` }],
      },
    },
  ]);
  mockServer.use(http.get("*/api/admin/governance", () => HttpResponse.json({ requests })));
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <GovernanceApprovals personId={1} enabled />
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  for (const suffix of ["a", "b"]) {
    expect(await screen.findByRole("link", { name: `Readers (readers-${suffix})` })).toBeDefined();
    expect(screen.getAllByRole("link", { name: `Directory (directory-${suffix})` })).toHaveLength(
      2,
    );
    expect(screen.getByRole("link", { name: `Readers (import-${suffix})` })).toBeDefined();
  }
  expect(screen.getAllByText("1 grant expected")).toHaveLength(2);
  expect(screen.getAllByText("Requested by Another Admin")).toHaveLength(6);
});
