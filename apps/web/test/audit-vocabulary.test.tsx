import { AUDIT_ACTIONS, AUDIT_OBJECT_TYPES, auditEventSchema } from "@dopusk/contract";
import { createAuditEvent, createMeResponse } from "@dopusk/contract/testing";
import { getCatalog, SUPPORTED_LOCALES, type TranslationKey, translate } from "@dopusk/i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AuditView } from "../src/features/audit/AuditView";
import {
  AUDIT_ACTION_KEYS,
  AUDIT_OBJECT_TYPE_KEYS,
  FILTERABLE_AUDIT_ACTIONS,
  FILTERABLE_OBJECT_TYPES,
  findMissingAuditLabels,
  resolveAuditActionLabel,
  resolveAuditObjectLink,
  resolveAuditObjectTypeLabel,
} from "../src/features/audit/auditFormat";
import { HistoryTab } from "../src/features/resource-card/HistoryTab";
import { I18nProvider } from "../src/lib/i18n";
import { createQueryClient } from "../src/lib/query";
import { MOCK_AUDIT_EVENTS } from "../src/mocks/auditHandlers";
import { mockServer } from "../src/mocks/server";
import { routeTree } from "../src/routeTree.gen";

const BACKEND_AUDIT_ACTIONS = [
  "request.sent",
  "request.cancelled",
  "request.archived",
  "request_item.cancelled",
  "request.auto_cancelled",
  "request_item.decided",
  "grant.granted",
  "grant.closed",
  "grant.extended",
  "grant.level_changed",
  "grant.failed",
  "grant.retried",
  "grant.revoked",
  "grant.source_added",
  "grant.source_released",
  "person.onboarded",
  "person.imported",
  "person.offboarded",
  "person.offboarding.requested",
  "person.offboarding.approved",
  "person.offboarding.rejected",
  "person.offboarding.scheduled",
  "person.offboarding.cancelled",
  "person.offboarding.blocked",
  "governance.requested",
  "governance.approved",
  "governance.rejected",
  "governance.cancelled",
  "catalog.changed",
  "settings.changed",
  "setup.completed",
  "group.created",
  "group.roles_changed",
  "role.granted",
  "role.revoked",
  "user.blocked",
  "user.unblocked",
  "user.sessions_revoked",
  "admin.bootstrapped",
  "cli.command",
  "admin.sign_in",
  "admin.login_link_issued",
  "admin.login_link_used",
  "admin.login_link_failed",
  "auth_account.linked",
  "auth_account.unlinked",
  "import.applied",
  "external_account.linked",
  "external_account.unlinked",
  "person.reactivated",
  "person.updated",
  "person.merged",
  "drift.enforce_enqueued",
  "drift.enforce_skipped",
  "drift.resolved",
  "connector.service_account",
  "ssh_certificate.issued",
  "vpn_profile.issued",
  "application.created",
  "application.updated",
  "application.deleted",
  "application.assigned",
  "bundle.created",
  "bundle.changed",
  "bundle.retired",
  "bundle.restored",
  "bundle.deleted",
  "bundle_grant.granted",
  "bundle_grant.revoked",
  "bundle_grant.extended",
  "panel_system.created",
  "panel_system.changed",
  "panel_system.enabled",
  "panel_system.disabled",
  "recertification.campaign_created",
  "recertification.campaign_completed",
  "recertification.campaign_cancelled",
  "recertification.item_decided",
  "agent_credential.issued",
  "agent_credential.revoked",
  "service_identity.created",
  "service_identity.owner_changed",
  "service_identity.retired",
  "service_credential.issued",
  "service_credential.delivered",
  "database_password.issued",
  "database_password.delivered",
  "database_password.refused",
] as const;

const BACKEND_OBJECT_TYPES = [
  "person",
  "target_system",
  "external_account",
  "entitlement",
  "auth_user",
  "request",
  "request_item",
  "access_grant",
  "drift_event",
  "setting",
  "governance_request",
  "cli",
  "ssh_certificate",
  "vpn_device",
  "application",
  "recertification_campaign",
  "recertification_item",
  "agent_credential",
  "service_credential",
  "access_bundle",
  "bundle_grant",
] as const;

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

describe("audit vocabulary alignment", () => {
  it("maps and translates every backend audit action in every supported language without raw code fallback", () => {
    expect([...AUDIT_ACTIONS]).toEqual([...BACKEND_AUDIT_ACTIONS]);
    expect(findMissingAuditLabels()).toEqual([]);

    for (const action of AUDIT_ACTIONS) {
      const key = AUDIT_ACTION_KEYS[action];
      expect(key).toBeDefined();
      for (const locale of SUPPORTED_LOCALES) {
        const catalog: Readonly<Record<string, string>> = getCatalog(locale);
        const text = key ? catalog[key] : undefined;
        expect(typeof text).toBe("string");
        expect(text?.trim().length).toBeGreaterThan(0);
        const label = resolveAuditActionLabel(action, (k, p) => translate(locale, k, p));
        expect(label).not.toBe(action);
      }
    }
    expect([...FILTERABLE_AUDIT_ACTIONS]).toEqual([...AUDIT_ACTIONS]);
  });

  it("fails the label check when an audit action has no translation key or catalog entry", () => {
    const missingKeyErrors = findMissingAuditLabels(["unlabeled.action"], []);
    expect(missingKeyErrors).toEqual(["action:unlabeled.action:missing_key"]);

    const brokenMap: Readonly<Record<string, TranslationKey>> = {
      ...AUDIT_ACTION_KEYS,
      "broken.action": "nonexistent.audit.key" as TranslationKey,
    };
    const missingTextErrors = findMissingAuditLabels(["broken.action"], [], brokenMap);
    expect(missingTextErrors).toEqual(
      SUPPORTED_LOCALES.map((locale) => `action:broken.action:${locale}:nonexistent.audit.key`),
    );
  });

  it("maps and translates every backend object type and resolves links for target_system and auth_user", () => {
    expect([...AUDIT_OBJECT_TYPES]).toEqual([...BACKEND_OBJECT_TYPES]);
    for (const objectType of AUDIT_OBJECT_TYPES) {
      const key = AUDIT_OBJECT_TYPE_KEYS[objectType];
      expect(key).toBeDefined();
      for (const locale of SUPPORTED_LOCALES) {
        const catalog: Readonly<Record<string, string>> = getCatalog(locale);
        const text = key ? catalog[key] : undefined;
        expect(typeof text).toBe("string");
        expect(text?.trim().length).toBeGreaterThan(0);
        const label = resolveAuditObjectTypeLabel(objectType, (k, p) => translate(locale, k, p));
        expect(label).not.toBe(objectType);
      }
    }
    expect([...FILTERABLE_OBJECT_TYPES]).toEqual([...AUDIT_OBJECT_TYPES]);

    expect(
      resolveAuditObjectLink(
        createAuditEvent({
          action: "import.applied",
          objectType: "target_system",
          details: { systemCode: "gitlab" },
        }),
      ),
    ).toBe("/systems/gitlab");
    expect(
      resolveAuditObjectLink(
        createAuditEvent({
          action: "role.granted",
          objectType: "auth_user",
          details: { targetLogin: "oleg.kuznetsov" },
        }),
      ),
    ).toBe("/admin/users");
  });

  it("uses backend audit action and objectType names in MOCK_AUDIT_EVENTS", () => {
    const allowedActions = new Set<string>(AUDIT_ACTIONS);
    const allowedObjectTypes = new Set<string>(AUDIT_OBJECT_TYPES);

    for (const event of MOCK_AUDIT_EVENTS) {
      expect(allowedActions.has(event.action)).toBe(true);
      expect(allowedObjectTypes.has(event.objectType)).toBe(true);
      expect(() => auditEventSchema.parse(event)).not.toThrow();
    }
  });

  it("renders backend audit actions in AuditView with translated labels instead of raw codes", async () => {
    mockServer.use(
      http.get("*/api/me", () =>
        HttpResponse.json(createMeResponse({ role: "admin", adminCount: 2 })),
      ),
      http.get("*/api/audit", () =>
        HttpResponse.json({
          items: [
            createAuditEvent({
              id: 4001,
              action: "role.granted",
              objectType: "auth_user",
              details: { targetLogin: "oleg.kuznetsov" },
            }),
            createAuditEvent({
              id: 4002,
              action: "settings.changed",
              objectType: "setting",
              details: { setting: "registration.mode" },
            }),
            createAuditEvent({
              id: 4003,
              action: "admin.sign_in",
              objectType: "auth_user",
              details: { userId: "u-1" },
            }),
            createAuditEvent({
              id: 4004,
              action: "cli.command",
              objectType: "cli",
              details: {},
            }),
          ],
          nextCursor: null,
        }),
      ),
    );

    const qc = createQueryClient({ retry: false });
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/audit"] }),
      context: { productName: "dopusk" },
    });
    await router.load();

    render(
      <QueryClientProvider client={qc}>
        <I18nProvider initialLocale="en">
          <RouterProvider
            router={router}
            defaultComponent={() => (
              <AuditView search={{}} onSearchChange={() => {}} onReset={() => {}} />
            )}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Role assigned")).toBeDefined();
      expect(screen.getByText("Settings changed")).toBeDefined();
      expect(screen.getByText("Admin sign-in")).toBeDefined();
      expect(screen.getByText("CLI command")).toBeDefined();
    });
    expect(screen.queryByText("role.granted")).toBeNull();
    expect(screen.queryByText("settings.changed")).toBeNull();
    expect(screen.queryByText("admin.sign_in")).toBeNull();
    expect(screen.queryByText("cli.command")).toBeNull();
  });

  it("renders backend entitlement actions in HistoryTab with translated labels", async () => {
    mockServer.use(
      http.get("*/api/audit", () =>
        HttpResponse.json({
          items: [
            createAuditEvent({
              id: 3001,
              action: "catalog.changed",
              objectType: "entitlement",
              objectId: 10,
              details: { before: "observe", after: "enforce" },
            }),
            createAuditEvent({
              id: 3002,
              action: "group.roles_changed",
              objectType: "entitlement",
              objectId: 10,
              details: {},
            }),
          ],
          nextCursor: null,
        }),
      ),
    );

    const qc = createQueryClient({ retry: false });
    const router = createRouter({
      routeTree: createRootRoute({ component: () => <HistoryTab entitlementId={10} /> }),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    render(
      <QueryClientProvider client={qc}>
        <I18nProvider initialLocale="en">
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Catalog changed")).toBeDefined();
      expect(screen.getByText("Group roles changed")).toBeDefined();
    });
    expect(screen.queryByText("catalog.changed")).toBeNull();
    expect(screen.queryByText("group.roles_changed")).toBeNull();
  });
});
