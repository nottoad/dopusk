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
import { taskKeys } from "../../src/services/tasks";

const secretKeys = vi.hoisted(() => [] as Uint8Array[]);
vi.mock("@noble/post-quantum/ml-kem.js", async (importOriginal) => {
  const { ml_kem768 } = await importOriginal<typeof import("@noble/post-quantum/ml-kem.js")>();
  return {
    ml_kem768: {
      ...ml_kem768,
      keygen: () => {
        const pair = ml_kem768.keygen();
        secretKeys.push(pair.secretKey);
        return pair;
      },
    },
  };
});

// WebKit's WebCrypto: no ML-KEM key generation or decapsulation. The fake server still encapsulates.
function webKitCrypto({
  refuses = ["ML-KEM-768"],
  beforeX25519,
}: {
  refuses?: string[];
  beforeX25519?: () => Promise<void> | undefined;
} = {}) {
  const generateKey = vi.fn(async (algorithm: unknown, ...rest: unknown[]) => {
    if (typeof algorithm === "string" && refuses.includes(algorithm)) {
      throw new DOMException("Unsupported", "NotSupportedError");
    }
    if (algorithm === "X25519") await beforeX25519?.();
    return Reflect.apply(webcrypto.subtle.generateKey, webcrypto.subtle, [algorithm, ...rest]);
  });
  const subtle = new Proxy(webcrypto.subtle, {
    get(target, name) {
      if (name === "decapsulateBits") return undefined;
      if (name === "generateKey") return generateKey;
      return Reflect.get(target, name).bind(target);
    },
  });
  return { subtle, generateKey, getRandomValues: webcrypto.getRandomValues.bind(webcrypto) };
}

const isZeroed = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);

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
  vi.stubGlobal("crypto", webcrypto);
  secretKeys.length = 0;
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

it("picks up a password in a browser without native ML-KEM and zeroes the key", async () => {
  vi.stubGlobal("crypto", webKitCrypto());
  const secret = "fictional-password-for-webkit";
  let sealed = "";
  let pickups = 0;
  mockServer.use(
    http.post("*/api/grants/42/database-password", async ({ request }) => {
      const body = (await request.json()) as { recipientKey: string };
      sealed = Buffer.from(
        await sealForRecipient(
          secret,
          Buffer.from(body.recipientKey, "base64url"),
          "dopusk/database-password/v1",
          ["81", "42", "91", "7"],
        ),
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
  renderDialog();
  await submit();
  await screen.findByText(secret);
  expect(pickups).toBe(1);
  expect(secretKeys).toHaveLength(1);
  expect(secretKeys.every(isZeroed)).toBe(true);
});

it("blocks the order in a browser without X25519", async () => {
  const webKit = webKitCrypto({ refuses: ["ML-KEM-768", "X25519"] });
  vi.stubGlobal("crypto", webKit);
  renderDialog();
  await waitFor(() => expect(webKit.generateKey).toHaveBeenCalled());
  await act(() => Promise.allSettled(webKit.generateKey.mock.results.map((call) => call.value)));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("alert").textContent).toContain(
    "This browser cannot securely receive a password.",
  );
  expect(
    within(dialog).getByRole("button", { name: "Get password" }).hasAttribute("disabled"),
  ).toBe(true);
  expect(secretKeys).toHaveLength(0);
});

it("zeroes the key when cancelled while the order waits", async () => {
  vi.stubGlobal("crypto", webKitCrypto());
  const task = Promise.withResolvers<void>();
  let started = false;
  let pickups = 0;
  mockServer.use(
    http.post("*/api/grants/42/database-password", () =>
      HttpResponse.json({ taskId: 91 }, { status: 202 }),
    ),
    http.get("*/api/tasks/91", async () => {
      started = true;
      await task.promise;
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
  const queryClient = renderDialog();
  await submit();
  await waitFor(() => expect(started).toBe(true));
  expect(secretKeys.map(isZeroed)).toEqual([false]);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  expect(secretKeys.map(isZeroed)).toEqual([true]);
  task.resolve();
  await waitFor(() => expect(queryClient.getQueryData(taskKeys.detail(91))).toBeDefined());
  expect(pickups).toBe(0);
});

it("zeroes the key when closed while the key pair is still being created", async () => {
  let held: Promise<void> | undefined;
  vi.stubGlobal("crypto", webKitCrypto({ beforeX25519: () => held }));
  const sent = vi.spyOn(globalThis, "fetch");
  renderDialog();
  const button = await screen.findByRole("button", { name: "Get password" });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  const gate = Promise.withResolvers<void>();
  held = gate.promise;
  fireEvent.click(button);
  await waitFor(() => expect(secretKeys).toHaveLength(1));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  gate.resolve();
  await waitFor(() => expect(secretKeys.map(isZeroed)).toEqual([true]));
  expect(sent.mock.calls.map(([url]) => String(url))).not.toContainEqual(
    expect.stringMatching(/\/database-password$/),
  );
});
