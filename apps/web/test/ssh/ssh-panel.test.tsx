import type { RequestSshCertificateBody, SshCertificateResult } from "@dopusk/contract";
import {
  createErrorEnvelope,
  createMeResponse,
  createMyGrant,
  createPersonCard,
  createSecondPersonSummary,
  createSystemSummaryRef,
  createTaskResponse,
  MOCK_NOW,
} from "@dopusk/contract/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";

const sshSystem = {
  ...createSystemSummaryRef({ code: "ssh-lab", name: "SSH Lab" }),
  connectorType: "ssh-ca",
};
const certificate: SshCertificateResult = {
  serial: "9007199254740993",
  principals: ["lab.deploy"],
  validAfter: MOCK_NOW,
  validBefore: "2026-11-27T20:40:00Z",
  certificate: "Fixture SSH certificate\n",
};

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => mockServer.close());

function renderPanel(path: string, role: "user" | "admin") {
  const me = createMeResponse({ role, owns: [] });
  mockServer.use(http.get("*/api/me", () => HttpResponse.json(me)));
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { productName: "dopusk" },
  });
  render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <I18nProvider initialLocale="en">
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function sshGrant(id: number, name: string) {
  const grant = createMyGrant({ id, system: sshSystem, expiresAt: undefined });
  return { ...grant, entitlement: { ...grant.entitlement, name } };
}

it("selects only eligible SSH access across pages and waits for the certificate", async () => {
  const bodies: RequestSshCertificateBody[] = [];
  const unsupportedKey = "ssh-dss AAAA test";
  let polls = 0;
  mockServer.use(
    http.get("*/api/grants/mine", ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor");
      return HttpResponse.json({
        items: cursor
          ? [
              sshGrant(102, "SSH read"),
              { ...sshGrant(103, "Expired SSH"), expiresAt: MOCK_NOW },
              { ...sshGrant(104, "Revoking SSH"), status: "revoking" },
              { ...sshGrant(105, "Other system"), system: { ...sshSystem, code: "ssh-other" } },
            ]
          : [sshGrant(101, "SSH deploy")],
        nextCursor: cursor ? null : "next",
        serverTime: MOCK_NOW,
      });
    }),
    http.post("*/api/ssh/certificates", async ({ request }) => {
      const body = (await request.json()) as RequestSshCertificateBody;
      bodies.push(body);
      if (body.publicKey === unsupportedKey) {
        return HttpResponse.json(
          createErrorEnvelope("validation", {
            details: { issues: [{ path: "publicKey", message: "ssh_key_unsupported" }] },
          }),
          { status: 422 },
        );
      }
      return HttpResponse.json({ taskId: 817 }, { status: 202 });
    }),
    http.get("*/api/tasks/817", () => {
      polls += 1;
      return HttpResponse.json(
        createTaskResponse({
          id: 817,
          operation: "issue_ssh_certificate",
          status: polls === 1 ? "queued" : "done",
          ...(polls > 1 ? { result: certificate } : {}),
        }),
      );
    }),
  );
  renderPanel("/access", "user");

  fireEvent.click(await screen.findByRole("button", { name: /more.*SSH deploy/i }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Get SSH certificate" }));
  const dialog = within(await screen.findByRole("dialog"));
  const read = await dialog.findByRole("checkbox", { name: "SSH read" });
  expect(read.getAttribute("aria-checked")).toBe("true");
  expect(dialog.queryByRole("checkbox", { name: /Expired|Revoking|Other system/ })).toBeNull();
  const readInput = read.parentElement?.querySelector<HTMLInputElement>("input[type=checkbox]");
  if (!readInput) throw new Error("Missing checkbox input");
  fireEvent.click(readInput);
  expect(read.getAttribute("aria-checked")).toBe("false");

  const key = dialog.getByLabelText("SSH public key");
  const issue = dialog.getByRole("button", { name: "Get SSH certificate" });
  fireEvent.change(key, { target: { value: "-----BEGIN OPENSSH PRIVATE KEY-----" } });
  fireEvent.click(issue);
  expect(await dialog.findByText(/this SSH public key cannot be used/i)).toBeDefined();
  expect(bodies).toHaveLength(0);

  fireEvent.change(key, { target: { value: unsupportedKey } });
  fireEvent.click(issue);
  expect(await dialog.findAllByText(/this SSH public key cannot be used/i)).toHaveLength(1);

  const publicKey = "ssh-ed25519 AAAA test";
  fireEvent.change(key, { target: { value: publicKey } });
  fireEvent.click(issue);
  expect(await dialog.findByText("Issuing SSH certificate…")).toBeDefined();
  const output = await dialog.findByRole<HTMLTextAreaElement>(
    "textbox",
    { name: "SSH certificate" },
    { timeout: 5000 },
  );
  expect(output.value).toBe(certificate.certificate);
  expect(bodies).toEqual([
    { system: "ssh-lab", publicKey: unsupportedKey, grantIds: [101] },
    { system: "ssh-lab", publicKey, grantIds: [101] },
  ]);
  expect(polls).toBe(2);
  expect(dialog.getByText(certificate.principals[0] ?? "")).toBeDefined();

  const createUrl = vi.spyOn(URL, "createObjectURL");
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  fireEvent.click(dialog.getByRole("button", { name: "Download certificate" }));
  const blob = createUrl.mock.calls[0]?.[0];
  if (!(blob instanceof Blob)) throw new Error("Missing certificate download");
  expect(await blob.text()).toBe(certificate.certificate);
}, 10000);

it.each([
  { role: "admin", path: "/people/2", personFilter: "2" },
  { role: "user", path: "/people/1", personFilter: null },
] as const)("loads the certificate list for $role", async ({ role, path, personFilter }) => {
  const filters: (string | null)[] = [];
  mockServer.use(
    http.get("*/api/ssh/certificates", ({ request }) => {
      filters.push(new URL(request.url).searchParams.get("person"));
      return HttpResponse.json({
        items: [
          {
            serial: certificate.serial,
            principals: certificate.principals,
            validAfter: certificate.validAfter,
            validBefore: certificate.validBefore,
            personId: role === "admin" ? 2 : 1,
            system: sshSystem.code,
            keyFingerprint: "SHA256:fixture",
            caFingerprint: "SHA256:ca-fixture",
            issuedAt: MOCK_NOW,
          },
        ],
        nextCursor: null,
      });
    }),
  );
  renderPanel(path, role);

  expect(await screen.findByText(certificate.serial)).toBeDefined();
  expect(filters).toEqual([personFilter]);
  expect(screen.getByText("SHA256:fixture")).toBeDefined();
});

it("keeps another person's certificate history hidden from non-admins", async () => {
  const person = { ...createSecondPersonSummary(), createdAt: MOCK_NOW };
  const loadCertificates = vi.fn(() => HttpResponse.json({ items: [], nextCursor: null }));
  mockServer.use(
    http.get("*/api/people/2", () => HttpResponse.json(createPersonCard({ person }))),
    http.get("*/api/ssh/certificates", loadCertificates),
  );
  renderPanel("/people/2", "user");

  await screen.findByRole("heading", { level: 1, name: new RegExp(person.fullName) });
  expect(screen.queryByRole("heading", { name: "SSH certificates" })).toBeNull();
  expect(loadCertificates).not.toHaveBeenCalled();
});
