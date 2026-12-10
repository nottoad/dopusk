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
      summary: {},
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
  expect(await screen.findByText("enforce → off")).toBeDefined();
  expect(screen.getByText("Includes the requester’s account")).toBeDefined();
  const own = screen.getByText("Requested by person 1").closest<HTMLElement>(".stack");
  const other = screen.getByText("Requested by person 2").closest<HTMLElement>(".stack");
  if (!own || !other) throw new Error("Missing request cards");
  expect(within(own).queryByRole("button", { name: "Approve" })).toBeNull();
  fireEvent.click(within(other).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(submitted).toEqual([2]));
});
