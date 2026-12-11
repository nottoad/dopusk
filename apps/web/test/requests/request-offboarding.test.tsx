import type { RequestDetail } from "@dopusk/contract";
import {
  createAdminSystemSummary,
  createGitLabSystemRef,
  createMeResponse,
  createPersonSummary,
  createRequestDetail,
  createSecondPersonSummary,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { getReasonText } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

const TIMUR = createPersonSummary({
  id: 6,
  login: "timur.akhmetov",
  fullName: "Timur Akhmetov",
  status: "disabled",
});

const VPN_SYS = createSystemSummaryRef({
  code: "vpn",
  name: "Corporate VPN",
  mark: 4,
});

function buildPartialFailureOffboarding(
  overrides: Partial<NonNullable<RequestDetail["offboarding"]>> = {},
): RequestDetail {
  const keycloak = createSystemSummaryRef();
  const gitlab = createGitLabSystemRef();

  return createRequestDetail({
    id: 220,
    kind: "offboarding",
    author: createPersonSummary(),
    beneficiary: TIMUR,
    justification: "Contract ended",
    status: "failed",
    createdAt: "2026-11-29T07:00:00Z",
    canCancel: false,
    items: [],
    offboarding: {
      canRetry: true,
      accounts: [
        {
          accountId: 301,
          system: keycloak,
          login: TIMUR.login,
          status: "done",
          at: "2026-11-29T07:00:20Z",
          removedMemberships: ["/eng/platform", "/ops/oncall"],
          removedDirectRoles: ["realm:ops-viewer"],
        },
        {
          accountId: 302,
          system: gitlab,
          login: TIMUR.login,
          status: "done",
          at: "2026-11-29T07:00:35Z",
          removedMemberships: ["group:platform/core"],
        },
      ],
      grants: [
        {
          grantId: 901,
          entitlementId: 10,
          entitlementName: "Grafana Editor",
          system: keycloak,
          status: "revoked",
          at: "2026-11-29T07:00:40Z",
        },
        {
          grantId: 902,
          entitlementId: 11,
          entitlementName: "Core Repository",
          system: gitlab,
          status: "revoked",
          at: "2026-11-29T07:00:50Z",
        },
        {
          grantId: 903,
          entitlementId: 14,
          entitlementName: "Engineering VPN",
          system: VPN_SYS,
          status: "failed",
          error: "system_denied",
          at: "2026-11-29T07:01:05Z",
          failures: [{ at: "2026-11-29T07:01:05Z", error: "system_denied" }],
          errorDetail: { code: "vpn_endpoint_read_only", source: "attempt" },
        },
      ],
      retries: [],
      ...overrides,
    },
  });
}

beforeAll(() => mockServer.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterAll(() => mockServer.close());

async function renderOffboardingRequest(requestId: number, locale: "en" | "ru" = "en") {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [`/requests/${requestId}`] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale={locale}>
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole(
    "heading",
    { name: locale === "ru" ? "Что сейчас" : "Now" },
    { timeout: 5000 },
  );
}

describe("offboarding request card", () => {
  it("shows partial failure steps, removed access, localized readOnly and observe ceiling without Nothing to do", async () => {
    const detail = buildPartialFailureOffboarding();
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
      ),
      http.get("*/api/requests/220", () => HttpResponse.json(detail)),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [
            createAdminSystemSummary({
              code: "vpn",
              name: "Corporate VPN",
              type: "vpn",
              reconcileCeiling: "observe",
              effectiveCeiling: "observe",
            }),
          ],
        }),
      ),
    );

    await renderOffboardingRequest(220, "en");

    expect(screen.queryByText(/Nothing to do/i)).toBeNull();
    expect(screen.queryByText("Items")).toBeNull();
    expect(screen.getByText("Offboarding partly complete. Action needed")).toBeDefined();
    expect(screen.getByText(/1 left, action needed/)).toBeDefined();

    const stepsPanel = screen
      .getByRole("heading", { name: "Steps by system" })
      .closest<HTMLElement>(".panel");
    expect(stepsPanel).not.toBeNull();
    if (!stepsPanel) throw new Error("Missing Steps by system panel");

    expect(within(stepsPanel).getByText("Accounts")).toBeDefined();
    expect(within(stepsPanel).getByText("Access")).toBeDefined();
    expect(within(stepsPanel).getByText("/eng/platform")).toBeDefined();
    expect(within(stepsPanel).getByText("group:platform/core")).toBeDefined();
    expect(within(stepsPanel).getByText("realm:ops-viewer")).toBeDefined();
    expect(within(stepsPanel).getByText("Grafana Editor")).toBeDefined();
    expect(within(stepsPanel).getByText("Engineering VPN")).toBeDefined();

    const deniedText = getReasonText("en", "connector", "system_denied");
    const readOnlyText = getReasonText("en", "checkWarning", "vpn_endpoint_read_only");
    expect(
      within(stepsPanel).getByText(new RegExp(`${deniedText}.*${readOnlyText}`)),
    ).toBeDefined();
    expect(stepsPanel.textContent).not.toContain("system_denied");
    expect(stepsPanel.textContent).not.toContain("vpn_endpoint_read_only");
    expect(
      await within(stepsPanel).findByText(
        "Reconciliation is in observe mode and will not retry revocation. Retry manually once the system allows changes.",
      ),
    ).toBeDefined();
    expect(within(stepsPanel).getByRole("button", { name: "Retry" })).toBeDefined();

    const activityPanel = screen
      .getByRole("heading", { name: "Activity" })
      .closest<HTMLElement>(".panel");
    expect(activityPanel).not.toBeNull();
    if (!activityPanel) throw new Error("Missing Activity panel");
    expect(within(activityPanel).getByText(/Account disabled · Keycloak/)).toBeDefined();
    expect(within(activityPanel).getByText(/Account disabled · GitLab/)).toBeDefined();
    expect(within(activityPanel).getAllByText(/Access revoked/)).toHaveLength(2);
    expect(within(activityPanel).getByText(/Access not revoked/)).toBeDefined();
  });

  it("shows snapshot caveat when read_only comes from the last snapshot and Action needed when zero steps succeeded", async () => {
    const detail = buildPartialFailureOffboarding({
      accounts: [],
      grants: [
        {
          grantId: 903,
          entitlementId: 14,
          entitlementName: "Engineering VPN",
          system: VPN_SYS,
          status: "failed",
          error: "system_denied",
          at: "2026-11-29T07:01:05Z",
          failures: [{ at: "2026-11-29T07:01:05Z", error: "system_denied" }],
          errorDetail: { code: "vpn_endpoint_read_only", source: "snapshot" },
        },
      ],
    });
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "ru" })),
      ),
      http.get("*/api/requests/220", () => HttpResponse.json(detail)),
      http.get("*/api/admin/systems", () => HttpResponse.json({ items: [] })),
    );

    await renderOffboardingRequest(220, "ru");

    expect(screen.queryByText(/Делать ничего не\u00a0нужно/)).toBeNull();
    expect(screen.getByText("Требуются действия")).toBeDefined();
    expect(screen.getByText(/Остался 1, нужны действия/)).toBeDefined();
    const ruReadOnly = getReasonText("ru", "checkWarning", "vpn_endpoint_read_only").replaceAll(
      "\u00a0",
      " ",
    );
    const stepsPanel = screen
      .getByRole("heading", { name: "Шаги по\u00a0системам" })
      .closest<HTMLElement>(".panel");
    expect(stepsPanel).not.toBeNull();
    if (!stepsPanel) throw new Error("Missing Steps panel");
    expect(
      within(stepsPanel).getByText(new RegExp(`По последнему снимку: ${ruReadOnly}`)),
    ).toBeDefined();
  });

  it("hides steps and retry from non-admins while showing outcome and admin-action notice", async () => {
    const { offboarding: _hidden, ...visibleToUser } = buildPartialFailureOffboarding();
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "user", locale: "en" })),
      ),
      http.get("*/api/requests/220", () => HttpResponse.json(visibleToUser)),
    );

    await renderOffboardingRequest(220, "en");

    expect(screen.queryByText(/Nothing to do/i)).toBeNull();
    expect(screen.getByText("Action needed")).toBeDefined();
    expect(screen.getByText("Requires administrator action")).toBeDefined();
    expect(screen.queryByRole("heading", { name: "Steps by system" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByText("Engineering VPN")).toBeNull();
  });

  it("retries failed steps as admin, shows waiting state, then displays completed result and retry activity", async () => {
    const admin = createSecondPersonSummary({ id: 2, fullName: "Oleg Kuznetsov" });
    let phase: "failed" | "retrying" | "completed" = "failed";
    let retryCalls = 0;

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "en", person: admin })),
      ),
      http.get("*/api/admin/systems", () => HttpResponse.json({ items: [] })),
      http.get("*/api/requests/220", () => {
        if (phase === "failed") {
          return HttpResponse.json(buildPartialFailureOffboarding());
        }
        if (phase === "retrying") {
          const retrying = buildPartialFailureOffboarding({
            canRetry: false,
            retries: [{ at: "2026-11-29T07:05:00Z", actor: admin }],
            grants: [
              {
                grantId: 901,
                entitlementId: 10,
                entitlementName: "Grafana Editor",
                system: createSystemSummaryRef(),
                status: "revoked",
                at: "2026-11-29T07:00:40Z",
              },
              {
                grantId: 902,
                entitlementId: 11,
                entitlementName: "Core Repository",
                system: createGitLabSystemRef(),
                status: "revoked",
                at: "2026-11-29T07:00:50Z",
              },
              {
                grantId: 903,
                entitlementId: 14,
                entitlementName: "Engineering VPN",
                system: VPN_SYS,
                status: "revoking",
                failures: [{ at: "2026-11-29T07:01:05Z", error: "system_denied" }],
              },
            ],
          });
          phase = "completed";
          return HttpResponse.json({ ...retrying, status: "in_progress" });
        }
        const completed = buildPartialFailureOffboarding({
          canRetry: false,
          retries: [{ at: "2026-11-29T07:05:00Z", actor: admin }],
          grants: [
            {
              grantId: 901,
              entitlementId: 10,
              entitlementName: "Grafana Editor",
              system: createSystemSummaryRef(),
              status: "revoked",
              at: "2026-11-29T07:00:40Z",
            },
            {
              grantId: 902,
              entitlementId: 11,
              entitlementName: "Core Repository",
              system: createGitLabSystemRef(),
              status: "revoked",
              at: "2026-11-29T07:00:50Z",
            },
            {
              grantId: 903,
              entitlementId: 14,
              entitlementName: "Engineering VPN",
              system: VPN_SYS,
              status: "revoked",
              at: "2026-11-29T07:05:12Z",
              failures: [{ at: "2026-11-29T07:01:05Z", error: "system_denied" }],
            },
          ],
        });
        return HttpResponse.json({
          ...completed,
          status: "completed",
          closedAt: "2026-11-29T07:05:12Z",
        });
      }),
      http.post("*/api/requests/220/offboarding/retry", () => {
        retryCalls += 1;
        phase = "retrying";
        return HttpResponse.json({ tasks: [901] }, { status: 202 });
      }),
    );

    await renderOffboardingRequest(220, "en");

    const nowPanel = screen.getByRole("heading", { name: "Now" }).closest<HTMLElement>(".panel");
    expect(nowPanel).not.toBeNull();
    if (!nowPanel) throw new Error("Missing Now panel");

    fireEvent.click(within(nowPanel).getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(retryCalls).toBe(1);
      expect(screen.getByText("Offboarding in progress")).toBeDefined();
    });
    expect(screen.getByText("Failed steps retried")).toBeDefined();

    await waitFor(
      () => {
        expect(screen.getByText("All access removed")).toBeDefined();
      },
      { timeout: 5000 },
    );
    expect(screen.getByText("Offboarding completed")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
