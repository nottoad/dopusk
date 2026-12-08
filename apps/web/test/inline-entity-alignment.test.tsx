import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createMeResponse,
  createPersonSummary,
  createRequestDetail,
  createRequestItemDetail,
} from "@dopusk/contract/testing";
import { ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterAll(() => {
  mockServer.close();
});

describe("@dopusk/web inline entity link alignment", () => {
  it("styles .entity-link.entity-link-inline as baseline inline with compact avatar tokens", () => {
    const css = readFileSync(
      resolve(__dirname, "../../../packages/ui/src/styles/components/entity-link.css"),
      "utf8",
    );
    expect(css).toMatch(/\.entity-link\.entity-link-inline\s*\{[^}]*display:\s*inline;/);
    expect(css).toMatch(/\.entity-link\.entity-link-inline\s*\{[^}]*vertical-align:\s*baseline;/);
    expect(css).toMatch(
      /\.entity-link\.entity-link-inline\s+\.entity-link-text\s*\{[^}]*display:\s*inline;/,
    );
    expect(css).toMatch(/width:\s*var\(--size-20\)/);
    expect(css).toMatch(/height:\s*var\(--size-20\)/);
  });

  it("uses avatarSize={24} (.av.s) for inline current approvers in RequestDetailView", async () => {
    const approver = createPersonSummary({
      id: 44,
      login: "sergey.orlov",
      fullName: "Sergey Orlov",
    });
    const detail = createRequestDetail({
      id: 214,
      items: [
        createRequestItemDetail({
          id: 501,
          status: "pending",
          currentStep: 1,
          stepsTotal: 1,
          currentApprovers: {
            kind: "owners",
            people: [approver],
            noApprover: false,
          },
        }),
      ],
    });

    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/requests/214", () => HttpResponse.json(detail)),
    );

    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/requests/214"] }),
      context: { productName: "dopusk" },
    });

    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <I18nProvider initialLocale="en">
          <ToastProvider closeLabel="Close">
            <RouterProvider router={router} />
          </ToastProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );

    const link = await screen.findByRole("link", { name: "Sergey Orlov" });
    expect(link.className).toContain("entity-link-inline");
    const avatar = link.querySelector(".av");
    expect(avatar).not.toBeNull();
    expect(avatar?.classList.contains("s")).toBe(true);
  });
});
