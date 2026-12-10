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
      summary: { memberCount: 2 },
      containsOwnAccount: true,
      initiatedBy: 2,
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
  expect(screen.getByText("Finance")).toBeDefined();
  expect(screen.getByText("Finance system")).toBeDefined();
  expect(screen.getByText("Includes the requester’s account")).toBeDefined();
  const own = screen.getByText("Requested by person 1").closest<HTMLElement>(".stack");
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
