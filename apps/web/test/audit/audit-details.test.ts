import { createAuditEvent } from "@dopusk/contract/testing";
import { translate } from "@dopusk/i18n";
import { describe, expect, it } from "vitest";
import {
  formatAuditFields,
  formatAuditRowBriefDetails,
  isExtensionAuditEvent,
  resolveAuditObjectDisplay,
  resolveAuditObjectLink,
} from "../../src/features/audit/auditFormat";

describe("audit details", () => {
  it("describes changed settings as localized field differences", () => {
    const event = createAuditEvent({
      action: "settings.changed",
      objectType: "setting",
      details: {
        before: {
          justification: "always",
          leadsManagementEnabled: false,
          telemetry: { enabled: true },
          terms: { privileged: { maxDays: 90, reminderDays: [14, 7, 1], defaultDays: 30 } },
        },
        after: {
          justification: "privileged",
          leadsManagementEnabled: true,
          telemetry: { enabled: false },
          terms: { privileged: { maxDays: 14, reminderDays: [4, 1], defaultDays: 30 } },
        },
      },
    });
    const result = formatAuditRowBriefDetails(event, "ru", (key, params) =>
      translate("ru", key, params),
    );
    expect(result).toContain("90 → 14 дней");
    expect(result).toContain("14, 7, 1 → 4, 1 дней");
    expect(result).toContain("Всегда → Только для привилегированных");
    expect(result).toContain("Доступы под управлением руководителей: Нет → Да");
    expect(result).toContain("Статистика использования: Да → Нет");
    expect(result).not.toContain("defaultDays");
    expect(result).not.toContain("{");
  });

  it("uses the actor login for an administrator's sign-in object", () => {
    const event = createAuditEvent({
      action: "admin.sign_in",
      objectType: "auth_user",
      actorLogin: "admin@example.com",
      details: { userId: "opaque-id" },
    });
    expect(
      resolveAuditObjectDisplay(event, (key, params) => translate("en", key, params)).title,
    ).toBe("admin@example.com");
  });

  it("expands nested extra values and hides secret keys", () => {
    const lines = formatAuditFields(
      undefined,
      { nested: { note: "hello", password: "hidden" }, entries: [{ name: "first" }] },
      "en",
      (key, params) => translate("en", key, params),
      false,
    );
    expect(lines.join(" ")).toContain("nested.note: hello");
    expect(lines.join(" ")).toContain("entries.1.name: first");
    expect(lines.join(" ")).not.toContain("hidden");
    expect(lines.join(" ")).not.toContain("{");
  });

  it("labels the fields of a profile sync event from the catalog in both languages", () => {
    const event = createAuditEvent({
      action: "person.updated",
      objectType: "person",
      actorKind: "system",
      actorLogin: "system",
      details: {
        source: "identity_account",
        before: { email: null, fullName: "Ivanova Anna", title: null, team: null },
        after: {
          email: "anna@example.com",
          fullName: "Anna Ivanova",
          title: "Engineer",
          team: "Core",
        },
      },
    });
    const ru = formatAuditRowBriefDetails(event, "ru", (key, params) =>
      translate("ru", key, params),
    );
    expect(ru).toContain("Email: нет → anna@example.com");
    expect(ru).toContain("ФИО: Ivanova Anna → Anna Ivanova");
    expect(ru).toContain("Должность: нет → Engineer");
    expect(ru).toContain("Команда: нет → Core");
    const en = formatAuditRowBriefDetails(event, "en", (key, params) =>
      translate("en", key, params),
    );
    expect(en).toContain("Full name: Ivanova Anna → Anna Ivanova");
    expect(en).not.toContain("fullName");
  });

  it("formats access package and grant source audit events", () => {
    const bundleCreated = createAuditEvent({
      action: "bundle.created",
      objectType: "access_bundle",
      objectId: 1,
      details: {
        after: { code: "dev-onboard", name: "Developer onboarding" },
      },
    });
    expect(resolveAuditObjectLink(bundleCreated)).toBe("/catalog?tab=bundles");
    expect(
      resolveAuditObjectDisplay(bundleCreated, (key, params) => translate("en", key, params)).title,
    ).toBe("Developer onboarding");

    const bundleExtended = createAuditEvent({
      action: "bundle_grant.extended",
      objectType: "bundle_grant",
      objectId: 40,
      details: {
        bundleName: "Developer onboarding",
        personName: "Elena Sokolova",
        requestId: 214,
        previousExpiresAt: "2026-12-01T00:00:00Z",
        expiresAt: "2027-02-01T23:59:59Z",
      },
    });
    expect(isExtensionAuditEvent(bundleExtended)).toBe(true);
    expect(resolveAuditObjectLink(bundleExtended)).toBe("/requests/214");

    const sourceAdded = createAuditEvent({
      action: "grant.source_added",
      objectType: "access_grant",
      objectId: 101,
      details: {
        sourceKind: "bundle",
        bundleGrantId: 40,
      },
    });
    expect(
      formatAuditRowBriefDetails(sourceAdded, "en", (key, params) => translate("en", key, params)),
    ).toContain("package grant #40");
  });
});
