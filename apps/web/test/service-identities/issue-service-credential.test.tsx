// @vitest-environment happy-dom-native-fetch
import { webcrypto } from "node:crypto";
import { sealServiceCredential } from "@dopusk/connector-kit";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useState } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { IssueServiceCredentialDialog } from "../../src/features/service-identities/IssueServiceCredentialDialog";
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
    return open ? (
      <IssueServiceCredentialDialog
        open
        target={{ grantId: 42, entitlementName: "Deploy bot", systemName: "Git" }}
        ownerPersonId={7}
        onOpenChange={setOpen}
      />
    ) : null;
  }
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <ToastProvider closeLabel="Close">
            <Wrapper />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

async function issueButton() {
  const button = await screen.findByRole("button", { name: "Issue token" });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  return button;
}

const doneTask = {
  id: 91,
  operation: "issue_credential",
  status: "done",
  attempts: 1,
  createdAt: "2026-12-01T10:00:00Z",
  result: { credentialId: 81 },
};

it("issues a token in a browser without native ML-KEM and zeroes the key", async () => {
  vi.stubGlobal("crypto", webKitCrypto());
  const token = "fictional-token-for-webkit";
  let sealed = "";
  let pickups = 0;
  mockServer.use(
    http.post("*/api/grants/42/credential", async ({ request }) => {
      const body = (await request.json()) as { recipientKey: string };
      sealed = Buffer.from(
        await sealServiceCredential(token, Buffer.from(body.recipientKey, "base64url"), {
          credentialId: "81",
          grantId: "42",
          taskId: "91",
          ownerPersonId: "7",
        }),
      ).toString("base64url");
      return HttpResponse.json({ taskId: 91 }, { status: 202 });
    }),
    http.get("*/api/tasks/91", () => HttpResponse.json(doneTask)),
    http.post("*/api/service-credentials/81/pickup", () => {
      pickups++;
      return HttpResponse.json({ sealed });
    }),
  );
  renderDialog();
  fireEvent.click(await issueButton());
  await screen.findByText(token);
  expect(pickups).toBe(1);
  expect(secretKeys).toHaveLength(1);
  expect(secretKeys.every(isZeroed)).toBe(true);
});

it("blocks issuing in a browser without X25519", async () => {
  const webKit = webKitCrypto({ refuses: ["ML-KEM-768", "X25519"] });
  vi.stubGlobal("crypto", webKit);
  renderDialog();
  await waitFor(() => expect(webKit.generateKey).toHaveBeenCalled());
  await act(() => Promise.allSettled(webKit.generateKey.mock.results.map((call) => call.value)));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("alert").textContent).toContain(
    "This browser does not support sealed token pickup",
  );
  expect(within(dialog).getByRole("button", { name: "Issue token" }).hasAttribute("disabled")).toBe(
    true,
  );
  expect(secretKeys).toHaveLength(0);
});

it("zeroes the key when the page is left while the order waits", async () => {
  vi.stubGlobal("crypto", webKitCrypto());
  const task = Promise.withResolvers<void>();
  let started = false;
  let pickups = 0;
  mockServer.use(
    http.post("*/api/grants/42/credential", () =>
      HttpResponse.json({ taskId: 91 }, { status: 202 }),
    ),
    http.get("*/api/tasks/91", async () => {
      started = true;
      await task.promise;
      return HttpResponse.json(doneTask);
    }),
    http.post("*/api/service-credentials/81/pickup", () => {
      pickups++;
      return HttpResponse.json({ sealed: "" });
    }),
  );
  const queryClient = renderDialog();
  fireEvent.click(await issueButton());
  await waitFor(() => expect(started).toBe(true));
  expect(secretKeys.map(isZeroed)).toEqual([false]);
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
  expect(screen.queryByRole("dialog")).toBeNull();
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
  const button = await issueButton();
  const gate = Promise.withResolvers<void>();
  held = gate.promise;
  fireEvent.click(button);
  await waitFor(() => expect(secretKeys).toHaveLength(1));
  act(() => {
    window.dispatchEvent(new Event("popstate"));
  });
  gate.resolve();
  await waitFor(() => expect(secretKeys.map(isZeroed)).toEqual([true]));
  expect(sent.mock.calls.map(([url]) => String(url))).not.toContainEqual(
    expect.stringMatching(/\/credential$/),
  );
});
