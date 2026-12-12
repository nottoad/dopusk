import type { OffboardBody, OffboardingPlan } from "@dopusk/contract";
import {
  createAdminSettings,
  createAdminSettingsResponse,
  createErrorEnvelope,
  createMeResponse,
  createOffboardingPlan,
  createPersonCard,
  createPersonDirectoryItem,
} from "@dopusk/contract/testing";
import { createTranslator } from "@dopusk/i18n";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { OffboardPersonDialog } from "../src/features/offboarding";
import { OffboardingPlanBanner } from "../src/features/people/admin";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { resetMockState } from "../src/mocks/controller";
import { resetPeopleMockState } from "../src/mocks/people";
import { mockServer } from "../src/mocks/server";
import { peopleKeys } from "../src/services";

const t = createTranslator("en");

const leaver = createPersonDirectoryItem({
  id: 20,
  login: "plain.user",
  fullName: "Plain User",
  status: "active",
});
const card = createPersonCard({
  person: { ...leaver, createdAt: "2026-09-01T08:00:00Z" },
  owns: [],
  ownedSystems: [],
});

const initiator = { id: 2, login: "oleg.kuznetsov", fullName: "Oleg Kuznetsov" };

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

function renderBanner(plan: OffboardingPlan, options: { meId?: number; isOwnPage?: boolean } = {}) {
  const queryClient = createQueryClient({ retry: false });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <ToastProvider closeLabel={t("common.close")}>
          <OffboardingPlanBanner
            card={{ ...card, offboardingPlan: plan }}
            plan={plan}
            me={createMeResponse({
              person: { ...createMeResponse().person, id: options.meId ?? 1 },
            })}
            isOwnPage={options.isOwnPage ?? false}
          />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function renderDialog(approval: boolean) {
  mockServer.use(
    http.get("*/api/admin/settings", () =>
      HttpResponse.json(
        createAdminSettingsResponse({
          settings: createAdminSettings({ offboardingRequiresApproval: approval }),
        }),
      ),
    ),
  );
  const queryClient = createQueryClient({ retry: false });
  const onStarted = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <ToastProvider closeLabel={t("common.close")}>
          <OffboardPersonDialog open card={card} onOpenChange={vi.fn()} onStarted={onStarted} />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { onStarted };
}

function fillRequiredFields() {
  fireEvent.change(screen.getByLabelText(t("offboarding.dialog.reasonLabel")), {
    target: { value: "Contract ended" },
  });
  fireEvent.change(
    screen.getByLabelText(t("offboarding.dialog.loginLabel", { login: "plain.user" })),
    { target: { value: "plain.user" } },
  );
}

describe("OffboardPersonDialog timing and approval", () => {
  it("shows the approval notice and asks for approval when the setting is on", async () => {
    let postedBody: OffboardBody | undefined;
    mockServer.use(
      http.post("*/api/people/20/offboard", async ({ request }) => {
        postedBody = (await request.json()) as OffboardBody;
        return HttpResponse.json(createOffboardPlan(), { status: 202 });
      }),
    );
    const { onStarted } = renderDialog(true);

    expect(await screen.findByText(t("offboarding.dialog.approvalNote"))).toBeTruthy();
    fillRequiredFields();
    fireEvent.click(
      screen.getByRole("button", {
        name: t("offboarding.dialog.confirmRequest", { person: "Plain User" }),
      }),
    );

    await waitFor(() => expect(postedBody).toEqual({ justification: "Contract ended" }));
    expect(
      await screen.findByText(t("offboarding.toastRequested", { person: "Plain User" })),
    ).toBeTruthy();
    expect(onStarted).not.toHaveBeenCalled();
  });

  it("sends the chosen date as an ISO instant and keeps the person on the card", async () => {
    let postedBody: OffboardBody | undefined;
    mockServer.use(
      http.post("*/api/people/20/offboard", async ({ request }) => {
        postedBody = (await request.json()) as OffboardBody;
        return HttpResponse.json(createOffboardPlan({ status: "scheduled" }), { status: 202 });
      }),
    );
    const { onStarted } = renderDialog(false);
    expect(screen.queryByText(t("offboarding.dialog.approvalNote"))).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: t("offboarding.dialog.timingScheduled") }));
    const local = "2099-01-15T10:30";
    fireEvent.change(await screen.findByLabelText(t("offboarding.dialog.scheduleLabel")), {
      target: { value: local },
    });
    fillRequiredFields();
    fireEvent.click(
      screen.getByRole("button", {
        name: t("offboarding.dialog.confirmSchedule", { person: "Plain User" }),
      }),
    );

    await waitFor(() => expect(postedBody).toBeDefined());
    expect(postedBody?.effectiveAt).toBe(new Date(local).toISOString());
    expect(
      await screen.findByText(t("offboarding.toastScheduled", { person: "Plain User" })),
    ).toBeTruthy();
    expect(onStarted).not.toHaveBeenCalled();
  });

  it("refuses a date in the past before sending anything", async () => {
    let posted = false;
    mockServer.use(
      http.post("*/api/people/20/offboard", () => {
        posted = true;
        return HttpResponse.json(createOffboardPlan(), { status: 202 });
      }),
    );
    renderDialog(false);

    fireEvent.click(screen.getByRole("radio", { name: t("offboarding.dialog.timingScheduled") }));
    fireEvent.change(await screen.findByLabelText(t("offboarding.dialog.scheduleLabel")), {
      target: { value: "2020-01-01T08:00" },
    });
    fillRequiredFields();
    fireEvent.click(
      screen.getByRole("button", {
        name: t("offboarding.dialog.confirmSchedule", { person: "Plain User" }),
      }),
    );

    expect(await screen.findByText(t("offboarding.dialog.scheduleRequired"))).toBeTruthy();
    expect(posted).toBe(false);
  });
});

describe("OffboardingPlanBanner", () => {
  it("keeps rescheduling disabled until the approval setting loads", async () => {
    let release = () => {};
    const settingsLoaded = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockServer.use(
      http.get("*/api/admin/settings", async () => {
        await settingsLoaded;
        return HttpResponse.json(
          createAdminSettingsResponse({
            settings: createAdminSettings({ offboardingRequiresApproval: false }),
          }),
        );
      }),
    );
    renderBanner(
      createOffboardingPlan({
        personId: 20,
        status: "scheduled",
        effectiveAt: "2099-01-15T10:30:00.000Z",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: t("offboarding.plan.reschedule") }));
    fireEvent.change(screen.getByLabelText(t("offboarding.dialog.scheduleLabel")), {
      target: { value: "2099-02-01T09:00" },
    });
    const buttons = screen.getAllByRole("button", { name: t("offboarding.plan.reschedule") });
    const confirm = buttons[buttons.length - 1] as HTMLButtonElement;
    try {
      expect(confirm.disabled).toBe(true);
    } finally {
      release();
    }
    await waitFor(() => expect(confirm.disabled).toBe(false));
  });

  it("removes a completed plan from the card after an immediate reschedule", async () => {
    const scheduled = createOffboardingPlan({
      personId: 20,
      status: "scheduled",
      effectiveAt: "2099-01-15T10:30:00.000Z",
    });
    mockServer.use(
      http.get("*/api/admin/settings", () =>
        HttpResponse.json(
          createAdminSettingsResponse({
            settings: createAdminSettings({ offboardingRequiresApproval: false }),
          }),
        ),
      ),
      http.post("*/api/people/20/offboard/reschedule", () =>
        HttpResponse.json(createOffboardPlan({ status: "completed", requestId: 42 })),
      ),
    );
    const queryClient = createQueryClient({ retry: false });
    function BannerFromCard() {
      const { data } = useQuery({
        queryKey: peopleKeys.detail(20),
        queryFn: async () => {
          throw new Error("refresh unavailable");
        },
        initialData: { ...card, offboardingPlan: scheduled },
        staleTime: Infinity,
      });
      return data.offboardingPlan ? (
        <OffboardingPlanBanner
          card={data}
          plan={data.offboardingPlan}
          me={createMeResponse()}
          isOwnPage={false}
        />
      ) : null;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <ToastProvider closeLabel={t("common.close")}>
            <BannerFromCard />
          </ToastProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: t("offboarding.plan.reschedule") }));
    fireEvent.change(screen.getByLabelText(t("offboarding.dialog.scheduleLabel")), {
      target: { value: "2020-01-01T09:00" },
    });
    const buttons = screen.getAllByRole("button", { name: t("offboarding.plan.reschedule") });
    const confirm = buttons[buttons.length - 1] as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(
        screen.queryByText(new RegExp(`^${t("offboarding.plan.statusScheduled")}:`)),
      ).toBeNull(),
    );
    expect(
      queryClient.getQueryData<typeof card>(peopleKeys.detail(20))?.offboardingPlan,
    ).toBeUndefined();
  });

  it("warns about approval when rescheduling with approval enabled", async () => {
    mockServer.use(
      http.get("*/api/admin/settings", () =>
        HttpResponse.json(
          createAdminSettingsResponse({
            settings: createAdminSettings({ offboardingRequiresApproval: true }),
          }),
        ),
      ),
    );
    renderBanner(
      createOffboardingPlan({
        personId: 20,
        status: "scheduled",
        effectiveAt: "2099-01-15T10:30:00.000Z",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: t("offboarding.plan.reschedule") }));
    expect(await screen.findByText(t("offboarding.dialog.approvalNote"))).toBeTruthy();
    expect(screen.queryByText(t("offboarding.plan.rescheduleDialog.description"))).toBeNull();
  });

  it("shows the returned pending plan after rescheduling even if refresh fails", async () => {
    const scheduled = createOffboardingPlan({
      personId: 20,
      status: "scheduled",
      initiatedBy: initiator,
      effectiveAt: "2099-01-15T10:30:00.000Z",
    });
    const pending = createOffboardingPlan({
      personId: 20,
      status: "pending_approval",
      initiatedBy: initiator,
      effectiveAt: "2099-02-01T09:00:00.000Z",
    });
    mockServer.use(
      http.get("*/api/admin/settings", () =>
        HttpResponse.json(
          createAdminSettingsResponse({
            settings: createAdminSettings({ offboardingRequiresApproval: true }),
          }),
        ),
      ),
      http.post("*/api/people/20/offboard/reschedule", () => HttpResponse.json(pending)),
    );
    const queryClient = createQueryClient({ retry: false });
    function BannerFromCard() {
      const { data } = useQuery({
        queryKey: peopleKeys.detail(20),
        queryFn: async () => {
          throw new Error("refresh unavailable");
        },
        initialData: { ...card, offboardingPlan: scheduled },
        staleTime: Infinity,
      });
      return (
        <OffboardingPlanBanner
          card={data}
          plan={data.offboardingPlan}
          me={createMeResponse()}
          isOwnPage={false}
        />
      );
    }
    render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <ToastProvider closeLabel={t("common.close")}>
            <BannerFromCard />
          </ToastProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: t("offboarding.plan.reschedule") }));
    fireEvent.change(screen.getByLabelText(t("offboarding.dialog.scheduleLabel")), {
      target: { value: "2099-02-01T09:00" },
    });
    const buttons = screen.getAllByRole("button", { name: t("offboarding.plan.reschedule") });
    await waitFor(() =>
      expect((buttons[buttons.length - 1] as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(buttons[buttons.length - 1] as HTMLElement);
    expect(
      await screen.findByText(new RegExp(`^${t("offboarding.plan.statusPending")}:`)),
    ).toBeTruthy();
  });
  it("lets a second admin approve or reject a pending request", () => {
    renderBanner(createOffboardingPlan({ personId: 20, initiatedBy: initiator }));

    expect(
      screen.getByText(
        new RegExp(`^${t("offboarding.plan.statusPending")}: requested by Oleg Kuznetsov`),
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: t("offboarding.plan.approve") })).toBeTruthy();
    expect(screen.getByRole("button", { name: t("offboarding.plan.reject") })).toBeTruthy();
    expect(screen.getByRole("button", { name: t("offboarding.plan.cancel") })).toBeTruthy();
    expect(screen.queryByRole("button", { name: t("offboarding.plan.reschedule") })).toBeNull();
  });

  it("does not offer approval to the admin who requested it", () => {
    renderBanner(createOffboardingPlan({ personId: 20, initiatedBy: initiator }), { meId: 2 });

    expect(screen.queryByRole("button", { name: t("offboarding.plan.approve") })).toBeNull();
    expect(screen.queryByRole("button", { name: t("offboarding.plan.reject") })).toBeNull();
    expect(screen.getByRole("button", { name: t("offboarding.plan.cancel") })).toBeTruthy();
  });

  it("shows no actions to the person being offboarded", () => {
    renderBanner(createOffboardingPlan({ personId: 20, initiatedBy: initiator }), {
      isOwnPage: true,
    });

    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("shows the handoff recipients and approves the displayed plan, not a newer one on the server", async () => {
    let submitted: unknown;
    mockServer.use(
      http.get("*/api/people/8", () =>
        HttpResponse.json(
          createPersonCard({
            person: {
              ...createPersonDirectoryItem({ id: 8, fullName: "New Owner" }),
              createdAt: "2026-09-01T08:00:00Z",
            },
          }),
        ),
      ),
      http.get("*/api/people/9", () =>
        HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 }),
      ),
      http.get("*/api/people/20", () =>
        HttpResponse.json({
          ...card,
          offboardingPlan: { ...plan, effectiveAt: "2099-02-15T10:30:00.000Z" },
        }),
      ),
      http.post("*/api/people/20/offboard/approve", async ({ request }) => {
        submitted = await request.json();
        return HttpResponse.json(createOffboardPlan({ status: "scheduled" }));
      }),
    );
    const plan = createOffboardingPlan({
      personId: 20,
      initiatedBy: initiator,
      effectiveAt: "2099-01-15T10:30:00.000Z",
      ownershipTransfer: {
        defaultToPersonId: 8,
        systems: [{ systemCode: "example", toPersonId: initiator.id }],
        entitlements: [{ entitlementId: 42, toPersonId: 9 }],
      },
    });
    renderBanner(plan);

    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: t("offboarding.plan.approve") }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(screen.queryByText(/All remaining ownership to New Owner/)).toBeTruthy();
    expect(screen.queryByText(/System example to Oleg Kuznetsov/)).toBeTruthy();
    expect(screen.queryByText(/Resource 42 to Person #9/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t("offboarding.plan.approve") }));

    await waitFor(() =>
      expect(submitted).toEqual({
        planId: plan.id,
        effectiveAt: plan.effectiveAt,
        ownershipTransfer: plan.ownershipTransfer,
      }),
    );
    expect(
      await screen.findByText(t("offboarding.plan.toastApproved", { person: "Plain User" })),
    ).toBeTruthy();
  });

  it("reloads the card and explains a changed plan after approval is refused", async () => {
    const plan = createOffboardingPlan({
      personId: 20,
      initiatedBy: initiator,
      effectiveAt: "2099-01-15T10:30:00.000Z",
    });
    const changed = { ...plan, effectiveAt: "2099-02-15T10:30:00.000Z" };
    let reloads = 0;
    mockServer.use(
      http.post("*/api/people/20/offboard/approve", () =>
        HttpResponse.json(createErrorEnvelope("conflict", {}, "stale_revision"), { status: 409 }),
      ),
    );
    const queryClient = createQueryClient({ retry: false });
    function BannerFromCard() {
      const { data } = useQuery({
        queryKey: peopleKeys.detail(20),
        queryFn: async () => {
          reloads += 1;
          return { ...card, offboardingPlan: changed };
        },
        initialData: { ...card, offboardingPlan: plan },
        staleTime: Infinity,
      });
      return (
        <OffboardingPlanBanner
          card={data}
          plan={data.offboardingPlan}
          me={createMeResponse()}
          isOwnPage={false}
        />
      );
    }
    render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <ToastProvider closeLabel={t("common.close")}>
            <BannerFromCard />
          </ToastProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: t("offboarding.plan.approve") }));
    await waitFor(() => expect(reloads).toBe(1));
    expect(screen.queryByText(t("offboarding.plan.changed"))).toBeTruthy();
    expect(queryClient.getQueryData<typeof card>(peopleKeys.detail(20))?.offboardingPlan).toEqual(
      changed,
    );
    expect(
      screen.queryByText(t("offboarding.plan.toastApproved", { person: "Plain User" })),
    ).toBeNull();
  });

  it("explains a held plan and moves the handoff to a new owner when rescheduling", async () => {
    let body: { effectiveAt?: string; ownershipTransfer?: unknown } | undefined;
    mockServer.use(
      http.get("*/api/people", () =>
        HttpResponse.json({
          items: [
            createPersonDirectoryItem({ id: 7, login: "maria.orlova", fullName: "Maria Orlova" }),
          ],
          nextCursor: null,
        }),
      ),
      http.post("*/api/people/20/offboard/reschedule", async ({ request }) => {
        body = (await request.json()) as typeof body;
        return HttpResponse.json(createOffboardPlan({ status: "scheduled" }));
      }),
    );
    renderBanner(
      createOffboardingPlan({
        personId: 20,
        status: "scheduled",
        effectiveAt: "2099-01-15T10:30:00.000Z",
        ownershipTransfer: {
          defaultToPersonId: 9,
          systems: [{ systemCode: "gitlab", toPersonId: 9 }],
          serviceIdentities: [{ personId: 91, toPersonId: 9 }],
        },
        blockedReason: "successor_disabled",
        blockedPerson: { id: 9, login: "timur.akhmetov", fullName: "Timur Akhmetov" },
      }),
    );

    expect(
      screen.getByText(
        t("offboarding.plan.blocked.successor_disabled", {
          status: t("offboarding.plan.statusBlocked"),
          person: "Timur Akhmetov",
        }),
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t("offboarding.plan.reschedule") }));
    const confirm = await screen.findByRole("button", {
      name: t("offboarding.plan.reschedule"),
      hidden: false,
    });
    expect(confirm).toBeTruthy();
    fireEvent.change(screen.getByLabelText(t("offboarding.dialog.scheduleLabel")), {
      target: { value: "2099-02-01T09:00" },
    });
    fireEvent.click(
      screen.getByRole("combobox", { name: t("offboarding.plan.rescheduleDialog.owner") }),
    );
    const option = await screen.findByRole("option", { name: /Maria Orlova/ });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    const buttons = screen.getAllByRole("button", { name: t("offboarding.plan.reschedule") });
    fireEvent.click(buttons[buttons.length - 1] as HTMLElement);

    await waitFor(() => expect(body).toBeDefined());
    expect(body?.effectiveAt).toBe(new Date("2099-02-01T09:00").toISOString());
    expect(body?.ownershipTransfer).toEqual({
      defaultToPersonId: 7,
      systems: [{ systemCode: "gitlab", toPersonId: 7 }],
      serviceIdentities: [{ personId: 91, toPersonId: 7 }],
    });
  });

  it("names the status of a scheduled plan at the start of the banner text", () => {
    renderBanner(
      createOffboardingPlan({
        personId: 20,
        status: "scheduled",
        effectiveAt: "2099-01-15T10:30:00.000Z",
      }),
    );

    expect(
      screen.getByText(
        new RegExp(`^${t("offboarding.plan.statusScheduled")}: offboarding runs on`),
      ),
    ).toBeTruthy();
  });

  it("asks for one new owner of everything when the planned handoff no longer holds", async () => {
    let body: { effectiveAt?: string; ownershipTransfer?: unknown } | undefined;
    mockServer.use(
      http.get("*/api/people", () =>
        HttpResponse.json({
          items: [
            createPersonDirectoryItem({ id: 7, login: "maria.orlova", fullName: "Maria Orlova" }),
          ],
          nextCursor: null,
        }),
      ),
      http.post("*/api/people/20/offboard/reschedule", async ({ request }) => {
        body = (await request.json()) as typeof body;
        return HttpResponse.json(createOffboardPlan({ status: "scheduled" }));
      }),
    );
    renderBanner(
      createOffboardingPlan({
        personId: 20,
        status: "scheduled",
        effectiveAt: "2099-01-15T10:30:00.000Z",
        ownershipTransfer: { systems: [{ systemCode: "gitlab", toPersonId: 9 }] },
        blockedReason: "transfer_invalid",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: t("offboarding.plan.reschedule") }));
    fireEvent.change(await screen.findByLabelText(t("offboarding.dialog.scheduleLabel")), {
      target: { value: "2099-02-01T09:00" },
    });
    const buttons = () => screen.getAllByRole("button", { name: t("offboarding.plan.reschedule") });
    expect((buttons()[buttons().length - 1] as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(
      screen.getByRole("combobox", { name: t("offboarding.plan.rescheduleDialog.ownerAll") }),
    );
    const option = await screen.findByRole("option", { name: /Maria Orlova/ });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    fireEvent.click(buttons()[buttons().length - 1] as HTMLElement);

    await waitFor(() => expect(body).toBeDefined());
    expect(body?.ownershipTransfer).toEqual({ defaultToPersonId: 7 });
  });
});

function createOffboardPlan(overrides: Partial<OffboardingPlan> = {}): OffboardingPlan {
  return createOffboardingPlan({ personId: 20, initiatedBy: initiator, ...overrides });
}
