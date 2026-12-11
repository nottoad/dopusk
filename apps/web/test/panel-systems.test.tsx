import {
  createAdminSystemSummary,
  createErrorEnvelope,
  createMeResponse,
  createPanelSystem,
  createTaskAccepted,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  PANEL_SYSTEM_FORMS,
  panelConnectionPayload,
  panelScopePayload,
} from "../src/features/systems/panelSystemForm";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { resetMockState } from "../src/mocks/controller";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

const CHECK_JOB_ID = 950;
// Looks like a credential typed into the panel; nothing of it may leave the browser.
const TYPED_SECRET = "glpat-typed-secret-value-0123456789abcdef"; // gitleaks:allow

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

function renderSystems() {
  const queryClient = createQueryClient({ retry: false });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/admin/systems"] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

interface CheckStub {
  created: unknown[];
  enabled: number[];
  disabled: number[];
}

// Answers the wizard the way the API and the worker do; `check` is the task result of the worker.
function stubWizard(check: Record<string, unknown>): CheckStub {
  const stub = { created: [] as unknown[], enabled: [] as number[], disabled: [] as number[] };
  const draft = createPanelSystem({
    id: 77,
    code: "gitlab-second",
    name: "GitLab second",
    status: "draft",
    lastCheckedAt: null,
    lastCheckOk: null,
    secretStatus: {},
  });
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
    http.post("*/api/admin/panel-systems", async ({ request }) => {
      stub.created.push(await request.json());
      return HttpResponse.json(draft, { status: 201 });
    }),
    http.patch("*/api/admin/panel-systems/:id", async ({ request }) => {
      stub.created.push(await request.json());
      return HttpResponse.json(draft);
    }),
    http.post("*/api/admin/panel-systems/:id/check", () =>
      HttpResponse.json(createTaskAccepted({ taskId: CHECK_JOB_ID }), { status: 202 }),
    ),
    http.get(`*/api/tasks/${CHECK_JOB_ID}`, () =>
      HttpResponse.json({
        id: CHECK_JOB_ID,
        operation: "check_connection",
        status: "done",
        attempts: 1,
        createdAt: "2026-12-09T10:00:00.000Z",
        finishedAt: "2026-12-09T10:00:01.000Z",
        result: check,
      }),
    ),
    http.post("*/api/admin/panel-systems/:id/enable", ({ params }) => {
      stub.enabled.push(Number(params.id));
      return HttpResponse.json({ ...draft, status: "enabled" });
    }),
    http.post("*/api/admin/panel-systems/:id/disable", ({ params }) => {
      stub.disabled.push(Number(params.id));
      return HttpResponse.json({ ...draft, status: "disabled" });
    }),
  );
  return stub;
}

async function fillConnection() {
  fireEvent.click(await screen.findByRole("button", { name: "Connect a system" }));
  fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
  fireEvent.change(await screen.findByLabelText("Code"), { target: { value: "gitlab-second" } });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "GitLab second" } });
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "https://gitlab.example.com" },
  });
  fireEvent.change(screen.getByLabelText("GitLab token file"), {
    target: { value: "gitlab-second.token" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByRole("button", { name: "Check connection" });
}

describe("panel systems on the Systems screen", () => {
  it("omits PEM and multiline values from connection summaries", async () => {
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/systems", () =>
        HttpResponse.json({
          items: [
            createAdminSystemSummary({
              name: "VPN fixture",
              connection: {
                url: "https://vpn.example.com",
                certificate: "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----",
                notes: "first\nsecond",
                display: "https://vpn.example.com/line\u2028separator",
              },
            }),
          ],
        }),
      ),
    );
    renderSystems();
    const row = await screen.findByRole("row", { name: /VPN fixture/ });
    expect(row.textContent).toContain("https://vpn.example.com");
    expect(row.textContent).not.toContain("BEGIN CERTIFICATE");
    expect(row.textContent).not.toContain("first");
    expect(row.textContent).not.toContain("separator");
    expect(row.querySelector('[title*="separator"]')).toBeNull();
  });
  it("submits one credential file name and no field that could carry a secret", async () => {
    const stub = stubWizard({ ok: true, secrets: { tokenEnv: "found" } });
    renderSystems();
    await fillConnection();

    expect(screen.getByRole("button", { name: "Check connection" })).toBeDefined();
    fireEvent.change(screen.getByLabelText("Groups"), {
      target: { value: "platform\n  releases  \n\n" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));

    await waitFor(() => expect(stub.created).toHaveLength(1));
    const [body] = stub.created as [Record<string, unknown>];
    expect(body).toEqual({
      code: "gitlab-second",
      name: "GitLab second",
      type: "gitlab",
      connection: { baseUrl: "https://gitlab.example.com" },
      scope: { groups: ["platform", "releases"] },
      reconcileCeiling: "observe",
      secretRefs: { tokenEnv: "gitlab-second.token" },
    });
    // The form has no field for a credential value, so nothing else could carry one.
    expect(JSON.stringify(body)).not.toContain(TYPED_SECRET);
  });

  it("offers enabling only after a passed check and enables the checked system", async () => {
    const stub = stubWizard({ ok: true, secrets: { tokenEnv: "found" } });
    renderSystems();
    await fillConnection();
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));

    const next = await screen.findByRole("button", { name: "Continue" });
    await waitFor(() => expect(next).toHaveProperty("disabled", false));
    expect(screen.getByText("Found")).toBeDefined();
    expect(stub.enabled).toEqual([]);

    fireEvent.click(next);
    fireEvent.click(await screen.findByRole("button", { name: "Enable system" }));
    await waitFor(() => expect(stub.enabled).toEqual([77]));
  });

  it("keeps a system with a missing credential file out of the enabling step", async () => {
    const stub = stubWizard({
      ok: false,
      error: { code: "system_denied" },
      secrets: { tokenEnv: "missing" },
    });
    renderSystems();
    await fillConnection();
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));

    expect(await screen.findByText("Missing")).toBeDefined();
    expect(screen.getByText("Check failed")).toBeDefined();
    const next = screen.getByRole("button", { name: "Continue" });
    await waitFor(() => expect(next).toHaveProperty("disabled", true));
    expect(screen.getByText(/Create the missing files/)).toBeDefined();
    expect(stub.enabled).toEqual([]);
  });

  it("shows no file status beside a renamed credential file until a check has looked at it", async () => {
    let release = () => {};
    const saved = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/panel-systems", () =>
        HttpResponse.json({ items: [createPanelSystem({ secretStatus: { tokenEnv: "found" } })] }),
      ),
      http.patch("*/api/admin/panel-systems/:id", async () => {
        await saved;
        return HttpResponse.json(
          createPanelSystem({
            status: "draft",
            credentialRefs: { tokenEnv: "renamed.token" },
            lastCheckedAt: null,
            lastCheckOk: null,
            secretStatus: {},
          }),
        );
      }),
      http.post("*/api/admin/panel-systems/:id/check", () =>
        HttpResponse.json(createTaskAccepted({ taskId: CHECK_JOB_ID }), { status: 202 }),
      ),
      http.get(`*/api/tasks/${CHECK_JOB_ID}`, () =>
        HttpResponse.json({
          id: CHECK_JOB_ID,
          operation: "check_connection",
          status: "running",
          attempts: 1,
          createdAt: "2026-12-09T10:00:00.000Z",
          finishedAt: null,
          result: null,
        }),
      ),
    );
    renderSystems();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(await screen.findByLabelText("GitLab token file"), {
      target: { value: "renamed.token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Check connection" }));

    expect(screen.getByRole("button", { name: "Check connection" })).toBeDefined();
    expect(screen.queryByText("Checking…")).toBeNull();
    release();
    expect(await screen.findByText("renamed.token")).toBeDefined();
    await waitFor(() => expect(screen.getByText("Checking…")).toBeDefined());
    expect(screen.queryByText("Found")).toBeNull();
  });

  it("keeps pending ceiling changes separate and refreshes concurrent scope", async () => {
    let server = createPanelSystem({ scope: { groups: ["original-group"] } });
    const bodies: Record<string, unknown>[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/panel-systems", () => HttpResponse.json({ items: [server] })),
      http.patch("*/api/admin/panel-systems/:id", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if ("reconcileCeiling" in body) {
          await gate;
          return HttpResponse.json({ status: "pending", requestId: 77 });
        }
        server = { ...server, scope: body.scope as typeof server.scope };
        return HttpResponse.json(server);
      }),
      http.post("*/api/admin/panel-systems/:id/check", () =>
        HttpResponse.json(createTaskAccepted({ taskId: CHECK_JOB_ID })),
      ),
    );
    const client = renderSystems();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    fireEvent.change(await screen.findByLabelText("Groups"), { target: { value: "draft-group" } });
    const observed: unknown[] = [];
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === "panel-systems") observed.push(event.query.state.data);
    });
    expect(screen.getByRole("button", { name: "Change mode" }).hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByText("Save or cancel other changes before changing the reconciliation mode."),
    ).toBeDefined();
    fireEvent.change(screen.getByLabelText("Groups"), { target: { value: "original-group" } });
    const groups = screen.getByLabelText("Groups") as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodies).toEqual([{ revision: 1, reconcileCeiling: "off" }]));
    expect(
      within(dialog).getByRole("button", { name: "Observe" }).closest("fieldset[disabled]"),
    ).not.toBeNull();
    expect(within(dialog).getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(groups.closest("[data-base-ui-inert]")).not.toBeNull();
    expect(groups.value).toBe("original-group");
    server = { ...server, scope: { groups: ["concurrent-group"] } };
    release();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Change mode" })).toBeNull());
    expect(
      await screen.findByText("Request sent for approval. The change has not been applied."),
    ).toBeDefined();
    expect(
      ((await screen.findByDisplayValue("concurrent-group")) as HTMLTextAreaElement).value,
    ).toBe("concurrent-group");
    fireEvent.change(screen.getByLabelText("Projects"), { target: { value: "new-project" } });
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).not.toHaveProperty("reconcileCeiling");
    expect(bodies[1]).toMatchObject({
      scope: { groups: ["concurrent-group"], projects: ["new-project"] },
    });
    expect(server.scope).toMatchObject({ groups: ["concurrent-group"] });
    expect(JSON.stringify(observed)).not.toContain('"requestId":77');
    unsubscribe();
  });

  it("blocks system editing when the read after a direct mode change fails", async () => {
    const server = createPanelSystem();
    let fail = false;
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/panel-systems", () =>
        fail ? HttpResponse.json({}, { status: 500 }) : HttpResponse.json({ items: [server] }),
      ),
      http.patch("*/api/admin/panel-systems/:id", () => {
        fail = true;
        return HttpResponse.json({ ...server, reconcileCeiling: "off" });
      }),
    );
    const client = renderSystems();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(await screen.findByText(`${server.name}: draft saved`)).toBeDefined();
    expect(screen.queryByLabelText("Groups")).toBeNull();
    expect(client.getQueryData(["panel-systems", "list"])).toBeUndefined();
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByLabelText("Groups")).toBeDefined();
  });

  it("keeps concurrent scope after a delayed direct mode response", async () => {
    let server = createPanelSystem({ scope: { groups: ["original-group"] } });
    const bodies: Record<string, unknown>[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/panel-systems", () => HttpResponse.json({ items: [server] })),
      http.patch("*/api/admin/panel-systems/:id", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if ("reconcileCeiling" in body) {
          server = { ...server, reconcileCeiling: "off" };
          const response = server;
          await gate;
          return HttpResponse.json(response);
        }
        server = { ...server, scope: body.scope as typeof server.scope };
        return HttpResponse.json(server);
      }),
      http.post("*/api/admin/panel-systems/:id/check", () =>
        HttpResponse.json(createTaskAccepted({ taskId: CHECK_JOB_ID })),
      ),
    );
    const client = renderSystems();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    server = { ...server, scope: { groups: ["concurrent-group"] } };
    await client.refetchQueries({ queryKey: ["panel-systems", "list"] });
    const observed: unknown[] = [];
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === "panel-systems") observed.push(event.query.state.data);
    });
    release();
    await screen.findByDisplayValue("concurrent-group");
    expect(observed).not.toContainEqual(
      expect.objectContaining({
        items: [expect.objectContaining({ scope: { groups: ["original-group"] } })],
      }),
    );
    unsubscribe();
    fireEvent.change(screen.getByLabelText("Projects"), { target: { value: "new-project" } });
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toMatchObject({
      scope: { groups: ["concurrent-group"], projects: ["new-project"] },
    });
  });

  it("allows changing mode after saving normalized scope", async () => {
    let server = createPanelSystem({ scope: null });
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/panel-systems", () => HttpResponse.json({ items: [server] })),
      http.patch("*/api/admin/panel-systems/:id", async ({ request }) => {
        const body = (await request.json()) as { scope: typeof server.scope };
        server = { ...server, scope: body.scope };
        return HttpResponse.json(server);
      }),
      http.post("*/api/admin/panel-systems/:id/check", () =>
        HttpResponse.json(createTaskAccepted({ taskId: CHECK_JOB_ID })),
      ),
      http.get(`*/api/tasks/${CHECK_JOB_ID}`, () =>
        HttpResponse.json({
          id: CHECK_JOB_ID,
          operation: "check_connection",
          status: "done",
          attempts: 1,
          createdAt: "2026-12-09T10:00:00.000Z",
          finishedAt: "2026-12-09T10:00:01.000Z",
          result: { ok: true, secrets: { tokenEnv: "found" } },
        }),
      ),
    );
    renderSystems();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    fireEvent.change(await screen.findByLabelText("Groups"), {
      target: { value: "  normalized-group  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    await screen.findByText("Found");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("button", { name: "Change mode" }).hasAttribute("disabled")).toBe(
      false,
    );
  });

  it.each([
    { source: "created", result: "direct", failRead: false },
    { source: "created", result: "pending", failRead: false },
    { source: "created", result: "direct", failRead: true },
    { source: "created", result: "pending", failRead: true },
    { source: "opened", result: "direct", failRead: false },
    { source: "opened", result: "pending", failRead: false },
    { source: "opened", result: "direct", failRead: true },
    { source: "opened", result: "pending", failRead: true },
  ])(
    "restores $source system after $result mode change (read failure: $failRead)",
    async ({ source, result, failRead }) => {
      let server = createPanelSystem({
        id: 77,
        code: "gitlab-second",
        name: "GitLab second",
        status: "draft",
        scope: null,
      });
      let created = source === "opened";
      let fail = false;
      mockServer.use(
        http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
        http.get("*/api/admin/panel-systems", () =>
          fail
            ? HttpResponse.json({}, { status: 500 })
            : HttpResponse.json({ items: created ? [server] : [] }),
        ),
        http.post("*/api/admin/panel-systems", async ({ request }) => {
          const body = (await request.json()) as {
            connection: typeof server.connection;
            scope?: typeof server.scope;
            secretRefs: typeof server.credentialRefs;
          };
          server = {
            ...server,
            connection: body.connection,
            scope: body.scope ?? null,
            credentialRefs: body.secretRefs,
          };
          created = true;
          return HttpResponse.json(server, { status: 201 });
        }),
        http.post("*/api/admin/panel-systems/:id/check", () =>
          HttpResponse.json(createTaskAccepted({ taskId: CHECK_JOB_ID })),
        ),
        http.get(`*/api/tasks/${CHECK_JOB_ID}`, () =>
          HttpResponse.json({
            id: CHECK_JOB_ID,
            operation: "check_connection",
            status: "done",
            attempts: 1,
            createdAt: "2026-12-09T10:00:00.000Z",
            finishedAt: "2026-12-09T10:00:01.000Z",
            result: { ok: true, secrets: { tokenEnv: "found" } },
          }),
        ),
        http.patch("*/api/admin/panel-systems/:id", async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          if ("reconcileCeiling" in body) {
            if (result === "direct") server = { ...server, reconcileCeiling: "off" };
            fail = failRead;
            return result === "pending"
              ? HttpResponse.json({ status: "pending", requestId: 77 })
              : HttpResponse.json(server);
          }
          return HttpResponse.json(server);
        }),
      );
      renderSystems();
      if (source === "created") {
        await fillConnection();
      } else {
        fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
        fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
      }
      fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
      await screen.findByText("Found");
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      fireEvent.click(screen.getByRole("button", { name: "Change mode" }));
      const dialog = screen.getByRole("dialog", { name: "Change mode" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Change mode" })).toBeNull());
      if (failRead) {
        const retry = await screen.findByRole("button", { name: "Retry" });
        expect(screen.queryByLabelText("Groups")).toBeNull();
        fail = false;
        fireEvent.click(retry);
      }
      expect(await screen.findByLabelText("Groups")).toBeDefined();
      const mode = screen.getByRole("group", { name: "Mode ceiling" });
      expect(within(mode).getByText(result === "direct" ? "Off" : "Observe")).toBeDefined();
    },
  );

  it("blocks system editing until a failed refresh can be retried", async () => {
    const server = createPanelSystem();
    let failRead = false;
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/panel-systems", () =>
        failRead ? HttpResponse.json({}, { status: 500 }) : HttpResponse.json({ items: [server] }),
      ),
      http.patch("*/api/admin/panel-systems/:id", () => {
        failRead = true;
        return HttpResponse.json({ status: "pending", requestId: 77 });
      }),
    );
    const client = renderSystems();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByLabelText("Groups")).toBeNull();
    await waitFor(() => expect(client.getQueryData(["panel-systems", "list"])).toBeUndefined());
    failRead = false;
    fireEvent.click(retry);
    expect(await screen.findByLabelText("Groups")).toBeDefined();
  });

  it("shows the ceiling from the current systems query", async () => {
    const server = createPanelSystem();
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/panel-systems", () => HttpResponse.json({ items: [server] })),
    );
    const client = renderSystems();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    const mode = await screen.findByRole("group", { name: "Mode ceiling" });
    expect(within(mode).getByText("Observe")).toBeDefined();
    client.setQueryData(["panel-systems", "list"], {
      items: [{ ...server, reconcileCeiling: "off" }],
    });
    await waitFor(() => expect(within(mode).getByText("Off")).toBeDefined());
  });

  it("offers Retry on the direct system link after a failed pending refresh", async () => {
    const server = createPanelSystem({ id: 41, name: "Draft target", status: "draft" });
    let failRead = false;
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/panel-systems", () =>
        failRead ? HttpResponse.json({}, { status: 500 }) : HttpResponse.json({ items: [server] }),
      ),
      http.patch("*/api/admin/panel-systems/:id", () => {
        failRead = true;
        return HttpResponse.json({ status: "pending", requestId: 77 });
      }),
    );
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/admin/systems?panel=41"] }),
      context: { productName: "dopusk" },
    });
    const client = createQueryClient({ retry: false });
    render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    await screen.findByDisplayValue("Draft target");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Change mode" }));
    const dialog = screen.getByRole("dialog", { name: "Change mode" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Off" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(client.getQueryState(["panel-systems", "list"])?.status).toBe("error");
      expect(client.getQueryData(["panel-systems", "list"])).toBeUndefined();
    });
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByDisplayValue("Draft target")).toBeNull();
    failRead = false;
    fireEvent.click(retry);
    expect(await screen.findByLabelText("Groups")).toBeDefined();
  });

  it("opens a draft panel system from its approval link through the router", async () => {
    const draft = createPanelSystem({ id: 41, name: "Draft target", status: "draft" });
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/panel-systems", () => HttpResponse.json({ items: [draft] })),
    );
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/admin/systems?panel=41"] }),
      context: { productName: "dopusk" },
    });
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByDisplayValue("Draft target")).toBeDefined();
  });

  it("shows where each system comes from and keeps configuration systems on their guide", async () => {
    renderSystems();

    const connect = await screen.findByRole("button", { name: "Connect a system" });
    expect(connect).toBeDefined();
    expect(await screen.findByText("Panel")).toBeDefined();
    expect(screen.getByText("Configuration")).toBeDefined();

    const panelRow = screen.getByRole("row", { name: /GitLab panel/ });
    expect(within(panelRow).getByRole("button", { name: "Edit" })).toBeDefined();
    expect(within(panelRow).queryByRole("button", { name: "Test connection" })).toBeNull();

    const configRow = screen.getByRole("row", { name: /Keycloak/ });
    expect(
      within(configRow).getByRole("link", { name: "Configuration guide for Keycloak" }),
    ).toBeDefined();
    expect(within(configRow).getByRole("button", { name: "Test connection" })).toBeDefined();
  });

  it("sends the type step to the configuration guide for the types the panel cannot connect", async () => {
    renderSystems();
    fireEvent.click(await screen.findByRole("button", { name: "Connect a system" }));
    const guide = await screen.findByRole("link", { name: "Configuration guide" });
    expect(guide.getAttribute("href")).toBe("https://docs.dopusk.dev/INSTALL");
    expect(guide.getAttribute("target")).toBe("_blank");
    for (const type of ["GitLab", "GitHub App", "Google Workspace", "Tailscale", "Headscale"]) {
      expect(screen.getByText(type)).toBeDefined();
    }
  });

  it("sends the loaded revision, keeps input on 409 stale_revision, and reloads", async () => {
    let server = createPanelSystem({ id: 41, name: "Initial name", revision: 3 });
    const patches: Record<string, unknown>[] = [];
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/panel-systems", () => HttpResponse.json({ items: [server] })),
      http.patch("*/api/admin/panel-systems/:id", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patches.push(body);
        if (body.revision !== server.revision) {
          return HttpResponse.json(createErrorEnvelope("conflict", {}, "stale_revision"), {
            status: 409,
          });
        }
        server = {
          ...server,
          name: String(body.name ?? server.name),
          revision: server.revision + 1,
        };
        return HttpResponse.json(server);
      }),
    );

    renderSystems();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "My edited name" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    server = { ...server, name: "Remote admin name", revision: 4 };
    fireEvent.click(await screen.findByRole("button", { name: "Check connection" }));

    expect(
      await screen.findByText("Another admin changed this record. Reload and repeat the edit."),
    ).toBeDefined();
    expect(patches).toEqual([{ name: "My edited name", revision: 3 }]);

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(((await screen.findByLabelText("Name")) as HTMLInputElement).value).toBe(
      "My edited name",
    );

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(((await screen.findByDisplayValue("Remote admin name")) as HTMLInputElement).value).toBe(
      "Remote admin name",
    );
    expect(
      screen.queryByText("Another admin changed this record. Reload and repeat the edit."),
    ).toBeNull();
  });
});

describe("panel system form payload", () => {
  it("keeps settings the form does not show and drops a field that was cleared", () => {
    const form = PANEL_SYSTEM_FORMS.gitlab;
    const values = {
      code: "gitlab-main",
      name: "GitLab main",
      ceiling: "observe" as const,
      connection: { baseUrl: " https://team.example.com " },
      scope: { groups: "platform", projects: "" },
      secretRefs: { tokenEnv: "gitlab-main.token" },
    };
    expect(
      panelConnectionPayload(form, values, {
        baseUrl: "https://gitlab.example.com",
        protectedAccounts: ["root"],
      }),
    ).toEqual({
      baseUrl: "https://team.example.com",
      protectedAccounts: ["root"],
    });
    expect(panelScopePayload(form, values, { groups: ["old"], groupTrees: ["legacy"] })).toEqual({
      groups: ["platform"],
      groupTrees: ["legacy"],
    });
  });

  it("reads numbers as numbers and leaves an empty scope out", () => {
    const form = PANEL_SYSTEM_FORMS.github;
    const values = {
      code: "github",
      name: "GitHub",
      ceiling: "off" as const,
      connection: { org: "acme", appId: "123456", clientId: "" },
      scope: { teams: "\n  \n" },
      secretRefs: { privateKeyEnv: "github.key" },
    };
    expect(panelConnectionPayload(form, values, {})).toEqual({ org: "acme", appId: 123456 });
    expect(panelScopePayload(form, values, null)).toBeNull();
  });
});
