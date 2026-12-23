// @vitest-environment happy-dom-native-fetch
import { webcrypto } from "node:crypto";
import { sealForRecipient } from "@dopusk/connector-kit";
import { createErrorEnvelope } from "@dopusk/contract/testing";
import { ThemeProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useState } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { DatabasePasswordDialog } from "../../src/features/my-access/DatabasePasswordDialog";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";

beforeAll(() => {
  vi.stubGlobal("crypto", webcrypto);
  mockServer.listen({ onUnhandledFrame: "error" });
});
afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});
afterAll(() => {
  mockServer.close();
  vi.unstubAllGlobals();
});

function renderDialog() {
  const queryClient = createQueryClient({ retry: false });
  function Wrapper() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Reopen
        </button>
        {open ? (
          <DatabasePasswordDialog
            grantId={42}
            personId={7}
            canOrder
            onClose={() => setOpen(false)}
          />
        ) : null}
      </>
    );
  }
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <Wrapper />
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

async function submit() {
  const dialog = await screen.findByRole("dialog");
  const button = within(dialog).getByRole("button", { name: "Get password" });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  fireEvent.click(button);
}

const closeMethods = ["close button", "pagehide", "popstate"] as const;

it.each(closeMethods)("picks up once with the tab key and clears on %s", async (method) => {
  const secret = "fictional-password-for-test";
  let sealed = "";
  let pickups = 0;
  const requests: { recipientKey: string }[] = [];
  mockServer.use(
    http.post("*/api/grants/42/database-password", async ({ request }) => {
      const body = (await request.json()) as { recipientKey: string };
      requests.push(body);
      const publicKey = Buffer.from(body.recipientKey, "base64url");
      sealed = Buffer.from(
        await sealForRecipient(secret, publicKey, "dopusk/database-password/v1", [
          "81",
          "42",
          "91",
          "7",
        ]),
      ).toString("base64url");
      return HttpResponse.json({ taskId: 91 }, { status: 202 });
    }),
    http.get("*/api/tasks/91", () =>
      HttpResponse.json({
        id: 91,
        operation: "issue_database_password",
        status: "done",
        attempts: 1,
        createdAt: "2026-12-01T10:00:00Z",
        result: { credentialId: 81 },
      }),
    ),
    http.post("*/api/database-passwords/81/pickup", () => {
      pickups++;
      return HttpResponse.json({ sealed });
    }),
  );
  const clipboard = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: clipboard },
    configurable: true,
  });
  const queryClient = renderDialog();
  await submit();
  await waitFor(() => expect(requests).toHaveLength(1));
  const request = requests[0];
  expect(request).toBeDefined();
  expect(Object.keys(request ?? {})).toEqual(["recipientKey"]);
  expect(Buffer.from(request?.recipientKey ?? "", "base64url").length).toBe(1216);
  await screen.findByText(secret);
  fireEvent.click(screen.getByRole("button", { name: "Copy password" }));
  await waitFor(() => expect(clipboard).toHaveBeenCalledWith(secret));
  expect(
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data),
    ),
  ).not.toContain(secret);
  expect(window.localStorage.length).toBe(0);
  expect(window.sessionStorage.length).toBe(0);
  if (method === "close button") {
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
  } else {
    act(() => {
      window.dispatchEvent(new Event(method));
    });
  }
  expect(screen.queryByText(secret)).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
  expect(screen.queryByText(secret)).toBeNull();
  expect(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Get password" }),
  ).toBeDefined();
  expect(pickups).toBe(1);
  expect(requests).toHaveLength(1);
});

const reasons = [
  ["password_order_pending", "A password order is already in progress"],
  ["password_reissue_off", "A password has already been delivered during this access period"],
  ["grant_not_active", "The access is no longer active"],
  ["account_missing", "no account in the system"],
  ["yandex_mdb_user_conflict", "The database account cannot be confirmed"],
  ["yandex_mdb_auth_method_mismatch", "The database uses a different sign-in method"],
  ["mail_not_configured", "Email delivery is not configured"],
  ["email_missing", "Your account has no usable email address"],
] as const;

it.each(reasons)(
  "shows the reason %s and makes a fresh key after refusal",
  async (reason, message) => {
    const keys: string[] = [];
    mockServer.use(
      http.post("*/api/grants/42/database-password", async ({ request }) => {
        const body = (await request.json()) as { recipientKey: string };
        keys.push(body.recipientKey);
        return HttpResponse.json(createErrorEnvelope("conflict", { message: "refused" }, reason), {
          status: 409,
        });
      }),
    );
    renderDialog();
    await submit();
    expect((await screen.findByRole("alert")).textContent).toContain(message);
    await submit();
    await waitFor(() => expect(keys).toHaveLength(2));
    expect(keys[0]).not.toBe(keys[1]);
  },
);

it("explains an expired pickup", async () => {
  mockServer.use(
    http.post("*/api/grants/42/database-password", () =>
      HttpResponse.json({ taskId: 91 }, { status: 202 }),
    ),
    http.get("*/api/tasks/91", () =>
      HttpResponse.json({
        id: 91,
        operation: "issue_database_password",
        status: "done",
        attempts: 1,
        createdAt: "2026-12-01T10:00:00Z",
        result: { credentialId: 81 },
      }),
    ),
    http.post("*/api/database-passwords/81/pickup", () =>
      HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 }),
    ),
  );
  renderDialog();
  await submit();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "This password is no longer available. Order a new one.",
  );
});

it("closing while the order waits never picks up the password", async () => {
  let releaseTask: (() => void) | undefined;
  let started = false;
  let pickups = 0;
  const taskBlocked = new Promise<void>((resolve) => {
    releaseTask = resolve;
  });
  mockServer.use(
    http.post("*/api/grants/42/database-password", () =>
      HttpResponse.json({ taskId: 91 }, { status: 202 }),
    ),
    http.get("*/api/tasks/91", async () => {
      started = true;
      await taskBlocked;
      return HttpResponse.json({
        id: 91,
        operation: "issue_database_password",
        status: "done",
        attempts: 1,
        createdAt: "2026-12-01T10:00:00Z",
        result: { credentialId: 81 },
      });
    }),
    http.post("*/api/database-passwords/81/pickup", () => {
      pickups++;
      return HttpResponse.json({ sealed: "" });
    }),
  );
  renderDialog();
  await submit();
  await waitFor(() => expect(started).toBe(true));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  releaseTask?.();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(pickups).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
  expect(screen.queryByText("Copy this password now. It won’t be shown again.")).toBeNull();
});
