import type { OffboardBody, PersonCard } from "@dopusk/contract";
import {
  createAuditEvent,
  createGitLabSystemRef,
  createMeResponse,
  createPersonCard,
  createPersonDirectoryItem,
  createRequestDetail,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { createTranslator } from "@dopusk/i18n";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { OffboardPersonDialog } from "../src/features/offboarding";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { resetMockState } from "../src/mocks/controller";
import { resetPeopleMockState } from "../src/mocks/people";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

const t = createTranslator("en");

const keycloakSystem = createSystemSummaryRef();
const gitlabSystem = createGitLabSystemRef();
const grafanaSystem = createSystemSummaryRef({
  code: "grafana",
  name: "Grafana",
  mark: 2,
  iconAt: undefined,
});

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  resetMockState();
  resetPeopleMockState();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

function renderDialog(card: PersonCard, onStarted = vi.fn()) {
  const queryClient = createQueryClient({ retry: false });
  const onOpenChange = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <ToastProvider closeLabel={t("common.close")}>
          <OffboardPersonDialog
            open
            card={card}
            onOpenChange={onOpenChange}
            onStarted={onStarted}
          />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { onOpenChange, onStarted };
}

function clickSelectOption(option: HTMLElement) {
  fireEvent.pointerDown(option);
  fireEvent.mouseDown(option);
  fireEvent.click(option);
}

async function selectBaseOption(trigger: HTMLElement, optionName: string | RegExp) {
  fireEvent.click(trigger);
  const option = await screen.findByRole("option", { name: optionName });
  clickSelectOption(option);
}

describe("OffboardPersonDialog ownership handoff", () => {
  it("keeps the dialog clean without an ownership section when the person owns nothing", async () => {
    let peopleListRequested = false;
    let postedBody: OffboardBody | undefined;

    const targetCard = createPersonCard({
      person: {
        ...createPersonDirectoryItem({
          id: 20,
          login: "plain.user",
          fullName: "Plain User",
          status: "active",
        }),
        createdAt: "2026-09-01T08:00:00Z",
      },
      owns: [],
      ownedSystems: [],
    });

    mockServer.use(
      http.get("*/api/people", () => {
        peopleListRequested = true;
        return HttpResponse.json({ items: [], nextCursor: null });
      }),
      http.post("*/api/people/20/offboard", async ({ request }) => {
        postedBody = (await request.json()) as OffboardBody;
        return HttpResponse.json(
          createRequestDetail({ id: 501, kind: "offboarding", status: "completed" }),
          { status: 201 },
        );
      }),
    );

    const onStarted = vi.fn();
    renderDialog(targetCard, onStarted);

    expect(screen.queryByText(t("offboarding.dialog.ownershipTitle"))).toBeNull();
    expect(peopleListRequested).toBe(false);

    fireEvent.change(screen.getByLabelText(t("offboarding.dialog.reasonLabel")), {
      target: { value: "Contract ended" },
    });
    fireEvent.change(
      screen.getByLabelText(t("offboarding.dialog.loginLabel", { login: "plain.user" })),
      { target: { value: "plain.user" } },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: t("offboarding.dialog.confirm", { person: "Plain User" }),
      }),
    );

    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
    expect(postedBody).toEqual({ justification: "Contract ended" });
  });

  it("shows bulk and per-item selectors for owned systems and direct entitlements, filters candidates, and submits ownershipTransfer", async () => {
    let postedBody: OffboardBody | undefined;

    const targetCard = createPersonCard({
      person: {
        ...createPersonDirectoryItem({
          id: 2,
          login: "oleg.kuznetsov",
          fullName: "Oleg Kuznetsov",
          status: "active",
        }),
        createdAt: "2026-09-01T08:00:00Z",
      },
      ownedSystems: [gitlabSystem],
      owns: [
        {
          id: 10,
          code: "grafana-editor",
          name: "Grafana Editor",
          system: grafanaSystem,
          inherited: false,
        },
        {
          id: 11,
          code: "gitlab-core",
          name: "Core Repository",
          system: gitlabSystem,
          inherited: true,
        },
      ],
      serviceIdentities: [
        {
          id: 91,
          login: "svc.deploy",
          fullName: "Deploy Bot",
          status: "active",
          purpose: "CI deployments",
          createdAt: "2026-09-01T08:00:00Z",
        },
        {
          id: 92,
          login: "svc.retired",
          fullName: "Retired Bot",
          status: "disabled",
          purpose: "Old CI",
          createdAt: "2026-08-01T08:00:00Z",
          disabledAt: "2026-08-15T08:00:00Z",
        },
      ],
    });

    const candidates = [
      createPersonDirectoryItem({
        id: 2,
        login: "oleg.kuznetsov",
        fullName: "Oleg Kuznetsov",
        status: "active",
      }),
      createPersonDirectoryItem({
        id: 7,
        login: "maria.orlova",
        fullName: "Maria Orlova",
        status: "active",
      }),
      createPersonDirectoryItem({
        id: 8,
        login: "dmitry.volkov",
        fullName: "Dmitry Volkov",
        status: "active",
      }),
      createPersonDirectoryItem({
        id: 6,
        login: "timur.akhmetov",
        fullName: "Timur Akhmetov",
        status: "disabled",
      }),
      createPersonDirectoryItem({
        id: 16,
        login: "legacy.merged",
        fullName: "Legacy Merged",
        status: "active",
        mergedInto: {
          id: 7,
          login: "maria.orlova",
          fullName: "Maria Orlova",
          kind: "employee",
          status: "active",
        },
      }),
    ];

    mockServer.use(
      http.get("*/api/people", () => HttpResponse.json({ items: candidates, nextCursor: null })),
      http.post("*/api/people/2/offboard", async ({ request }) => {
        postedBody = (await request.json()) as OffboardBody;
        return HttpResponse.json(
          createRequestDetail({ id: 502, kind: "offboarding", status: "in_progress" }),
          { status: 201 },
        );
      }),
    );

    const onStarted = vi.fn();
    renderDialog(targetCard, onStarted);

    expect(screen.getByText(t("offboarding.dialog.ownershipTitle"))).toBeTruthy();

    // Wait for candidates to load and verify bulk selector appears (2 owned items: 1 system + 1 direct entitlement)
    const bulkTrigger = await screen.findByRole("combobox", {
      name: t("offboarding.dialog.ownershipAllLabel"),
    });
    expect(screen.getByText("GitLab")).toBeTruthy();
    expect(screen.getByText("Grafana Editor")).toBeTruthy();
    expect(screen.getByText("Deploy Bot")).toBeTruthy();
    // Inherited entitlement and already-disabled service identity must not be listed
    expect(screen.queryByText("Core Repository")).toBeNull();
    expect(screen.queryByText("Retired Bot")).toBeNull();

    // Open bulk selector and verify candidate filtering
    fireEvent.click(bulkTrigger);
    expect(
      await screen.findByRole("option", { name: t("offboarding.dialog.ownershipDoNotTransfer") }),
    ).toBeTruthy();
    expect(screen.getByRole("option", { name: "Maria Orlova (maria.orlova)" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Dmitry Volkov (dmitry.volkov)" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Oleg Kuznetsov/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /Timur Akhmetov/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /Legacy Merged/ })).toBeNull();

    // Apply bulk selection to Maria Orlova
    clickSelectOption(screen.getByRole("option", { name: "Maria Orlova (maria.orlova)" }));

    // Override the direct entitlement row to Dmitry Volkov
    const entTrigger = screen.getByRole("combobox", {
      name: t("offboarding.dialog.ownershipRecipientAria", { item: "Grafana Editor" }),
    });
    await selectBaseOption(entTrigger, "Dmitry Volkov (dmitry.volkov)");

    // Verify service identity row offers "Retire with owner" and takes Maria Orlova from bulk
    const siTrigger = screen.getByRole("combobox", {
      name: t("offboarding.dialog.ownershipRecipientAria", { item: "Deploy Bot" }),
    });
    fireEvent.click(siTrigger);
    expect(
      await screen.findByRole("option", {
        name: t("offboarding.dialog.ownershipRetireServiceIdentity"),
      }),
    ).toBeTruthy();
    clickSelectOption(screen.getByRole("option", { name: "Maria Orlova (maria.orlova)" }));

    fireEvent.change(screen.getByLabelText(t("offboarding.dialog.reasonLabel")), {
      target: { value: "Role transition" },
    });
    fireEvent.change(
      screen.getByLabelText(t("offboarding.dialog.loginLabel", { login: "oleg.kuznetsov" })),
      { target: { value: "oleg.kuznetsov" } },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: t("offboarding.dialog.confirm", { person: "Oleg Kuznetsov" }),
      }),
    );

    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
    expect(postedBody).toEqual({
      justification: "Role transition",
      ownershipTransfer: {
        systems: [{ systemCode: "gitlab", toPersonId: 7 }],
        entitlements: [{ entitlementId: 10, toPersonId: 8 }],
        serviceIdentities: [{ personId: 91, toPersonId: 7 }],
      },
    });
  });

  it("hides the transfer-all selector when only a single item is owned and omits ownershipTransfer if left unselected", async () => {
    let postedBody: OffboardBody | undefined;

    const singleSystemCard = createPersonCard({
      person: {
        ...createPersonDirectoryItem({
          id: 21,
          login: "single.owner",
          fullName: "Single Owner",
          status: "active",
        }),
        createdAt: "2026-09-01T08:00:00Z",
      },
      ownedSystems: [keycloakSystem],
      owns: [],
    });

    mockServer.use(
      http.get("*/api/people", () =>
        HttpResponse.json({
          items: [
            createPersonDirectoryItem({
              id: 7,
              login: "maria.orlova",
              fullName: "Maria Orlova",
              status: "active",
            }),
          ],
          nextCursor: null,
        }),
      ),
      http.post("*/api/people/21/offboard", async ({ request }) => {
        postedBody = (await request.json()) as OffboardBody;
        return HttpResponse.json(
          createRequestDetail({ id: 503, kind: "offboarding", status: "completed" }),
          { status: 201 },
        );
      }),
    );

    const onStarted = vi.fn();
    renderDialog(singleSystemCard, onStarted);

    await screen.findByRole("combobox", {
      name: t("offboarding.dialog.ownershipRecipientAria", { item: "Keycloak" }),
    });
    expect(
      screen.queryByRole("combobox", { name: t("offboarding.dialog.ownershipAllLabel") }),
    ).toBeNull();

    fireEvent.change(screen.getByLabelText(t("offboarding.dialog.reasonLabel")), {
      target: { value: "Leaving without handoff" },
    });
    fireEvent.change(
      screen.getByLabelText(t("offboarding.dialog.loginLabel", { login: "single.owner" })),
      { target: { value: "single.owner" } },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: t("offboarding.dialog.confirm", { person: "Single Owner" }),
      }),
    );

    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
    expect(postedBody).toEqual({ justification: "Leaving without handoff" });
  });
});

describe("AuditExpandedDetails ownership transfer rendering", () => {
  it("renders transferred system and entitlement ownerships with links and keeps them out of additional fields", async () => {
    const offboardEvent = createAuditEvent({
      id: 2001,
      action: "person.offboarded",
      objectType: "person",
      objectId: 2,
      actorId: 1,
      actorLogin: "elena.sokolova",
      details: {
        personId: 2,
        personLogin: "oleg.kuznetsov",
        personName: "Oleg Kuznetsov",
        reason: "offboarding",
        comment: "Planned handoff",
        transferredSystemOwnerships: [
          {
            systemId: 2,
            systemCode: "gitlab",
            systemName: "GitLab",
            toPersonId: 7,
            toPersonLogin: "maria.orlova",
            toPersonName: "Maria Orlova",
          },
        ],
        transferredEntitlementOwnerships: [
          {
            entitlementId: 10,
            entitlementCode: "grafana-editor",
            entitlementName: "Grafana Editor",
            systemCode: "grafana",
            toPersonId: 8,
            toPersonLogin: "dmitry.volkov",
            toPersonName: "Dmitry Volkov",
          },
        ],
      },
    });

    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", locale: "en" })),
      ),
      http.get("*/api/audit", () =>
        HttpResponse.json({ items: [offboardEvent], nextCursor: null }),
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
    const expandBtn = table.getByRole("button", { name: t("audit.expandAria") });
    fireEvent.click(expandBtn);

    expect(table.getByText(t("offboarding.audit.ownershipTransferred"))).toBeTruthy();
    expect(table.getByRole("link", { name: "GitLab" }).getAttribute("href")).toBe(
      "/systems/gitlab",
    );
    expect(
      table.getByRole("link", { name: "Maria Orlova (maria.orlova)" }).getAttribute("href"),
    ).toBe("/people/7");
    expect(table.getByRole("link", { name: "Grafana Editor" }).getAttribute("href")).toBe(
      "/catalog/10",
    );
    expect(
      table.getByRole("link", { name: "Dmitry Volkov (dmitry.volkov)" }).getAttribute("href"),
    ).toBe("/people/8");
    expect(table.queryByText(/transferredSystemOwnerships/)).toBeNull();
    expect(table.queryByText(/transferredEntitlementOwnerships/)).toBeNull();
  });
});
