import { createAdminSettingsResponse, createMeResponse } from "@dopusk/contract/testing";
import { Panel, PanelFooter, ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { HierarchyEditor } from "../../src/features/settings/HierarchyEditor";
import { SnapshotData } from "../../src/features/snapshot/SnapshotData";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { mockServer } from "../../src/mocks/server";

beforeAll(() => {
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
});

afterAll(() => {
  mockServer.close();
});

describe("@dopusk/web panel header/footer, hierarchy editor, and snapshot row", () => {
  it("omits empty .pf-txt and wraps footer actions in HierarchyEditor form", () => {
    mockServer.use(
      http.get("*/api/me", () => HttpResponse.json(createMeResponse({ role: "admin" }))),
      http.get("*/api/admin/settings", () => HttpResponse.json(createAdminSettingsResponse())),
    );
    const queryClient = createQueryClient({ retry: false });

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <ThemeProvider>
            <ToastProvider closeLabel="Close">
              <Panel>
                <HierarchyEditor
                  initialDraft={{ patterns: ["{app}-{role}"] }}
                  revision={1}
                  toPatch={(draft) => ({ systems: { gitlab: { patterns: draft.patterns } } })}
                  previewLabel="hierarchy.preview.check"
                  onClose={() => {}}
                  onReload={async () => true}
                  issueField={(_issue, message) => ({ id: "field", message })}
                  renderFields={() => <span className="hint">Very long hint</span>}
                  renderPreview={() => null}
                />
              </Panel>
            </ToastProvider>
          </ThemeProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );

    const form = container.querySelector("form");
    expect(form?.className).toContain("min-w-0");

    const footer = container.querySelector(".panel-f.ctl");
    expect(footer).not.toBeNull();
    expect(footer?.querySelector(".pf-txt")).toBeNull();

    const actionWrap = footer?.querySelector(".row.gap-ui-8.flex-wrap");
    expect(actionWrap).not.toBeNull();
    expect(actionWrap?.querySelectorAll("button").length).toBe(3);
  });

  it("keeps .pf-txt when PanelFooter has count or note and wraps actions", () => {
    const { container } = render(
      <Panel>
        <PanelFooter
          count="5 items"
          note="Footer note"
          actions={<button type="button">Next</button>}
        />
      </Panel>,
    );

    const footer = container.querySelector(".panel-f.ctl");
    expect(footer?.querySelector(".pf-txt")?.textContent).toContain("5 items");
    expect(footer?.querySelector(".pf-txt")?.textContent).toContain("Footer note");
    expect(footer?.querySelector(".row.gap-ui-8.flex-wrap button")?.textContent).toBe("Next");
  });

  it("renders SnapshotData in a single aligned horizontal row in normal state", () => {
    const { container } = render(
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <SnapshotData snapshotAt="2026-11-27T12:40:00Z" onRefresh={() => {}} />
        </ThemeProvider>
      </I18nProvider>,
    );

    const root = container.querySelector(".dk")?.firstElementChild;
    expect(root?.className).toContain("row");
    expect(root?.className).toContain("items-center");
    expect(root?.className).toContain("flex-wrap");
    expect(container.querySelector(".col")).toBeNull();
    expect(screen.getByText(/Data as of/)).toBeDefined();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeDefined();
  });
});
