import { createAdminSettings } from "@dopusk/contract/testing";
import { describe, expect, it } from "vitest";
import {
  adminSettingsToFormValues,
  buildUpdateSettingsBody,
  getModifiedFieldSet,
  getTighteningWarnings,
  parseDomainDraft,
  rebaseFormValues,
  validateSettingsForm,
} from "../src/features/settings/settingsModel";

const closed = createAdminSettings({ registration: { mode: "closed", allowedDomains: [] } });
const domain = createAdminSettings({
  registration: { mode: "domain", allowedDomains: ["example.com"] },
});

describe("settings model: sign-in, extension window and language", () => {
  it("normalizes a typed domain and refuses invalid, repeated and surplus ones", () => {
    expect(parseDomainDraft("  Mail.Example.COM ", [])).toEqual({
      ok: true,
      domain: "mail.example.com",
    });
    for (const raw of [
      "a@example.com",
      "*.example.com",
      "exa mple.com",
      "localhost",
      "example.com.",
    ]) {
      expect(parseDomainDraft(raw, [])).toEqual({ ok: false, error: "domainInvalid" });
    }
    expect(parseDomainDraft("EXAMPLE.com", ["example.com"])).toEqual({
      ok: false,
      error: "domainDuplicate",
    });
    const fifty = Array.from({ length: 50 }, (_, idx) => `d${idx}.example.com`);
    expect(parseDomainDraft("more.example.com", fifty)).toEqual({
      ok: false,
      error: "domainTooMany",
    });
  });

  it("does not let the domain mode be saved without a domain, nor a window outside 1..365", () => {
    const values = adminSettingsToFormValues(domain);
    expect(validateSettingsForm({ ...values, allowedDomains: [] })).toEqual({
      allowedDomains: "domainRequired",
    });
    expect(
      validateSettingsForm({ ...values, registrationMode: "closed", allowedDomains: [] }),
    ).toEqual({});
    expect(validateSettingsForm({ ...values, extensionWindowDays: "0" })).toEqual({
      extensionWindowDays: "windowRange",
    });
    expect(validateSettingsForm({ ...values, extensionWindowDays: "366" })).toEqual({
      extensionWindowDays: "windowRange",
    });
    expect(validateSettingsForm({ ...values, recertificationPeriodDays: "0" })).toEqual({
      recertificationPeriodDays: "recertificationPeriodRange",
    });
    expect(validateSettingsForm({ ...values, recertificationPeriodDays: "3651" })).toEqual({
      recertificationPeriodDays: "recertificationPeriodRange",
    });
    expect(validateSettingsForm({ ...values, recertificationDueDays: "0" })).toEqual({
      recertificationDueDays: "recertificationDueRange",
    });
    expect(validateSettingsForm({ ...values, recertificationDueDays: "366" })).toEqual({
      recertificationDueDays: "recertificationDueRange",
    });
  });

  it("sends only what changed and keeps the list when the mode changes", () => {
    const values = adminSettingsToFormValues(domain);
    expect(buildUpdateSettingsBody(domain, values, 4)).toEqual({ settings: {}, revision: 4 });

    const body = buildUpdateSettingsBody(
      domain,
      {
        ...values,
        registrationMode: "closed",
        extensionWindowDays: "30",
        defaultLanguage: "ru",
      },
      4,
    );
    expect(body.settings).toEqual({
      registration: { mode: "closed" },
      extensionWindowDays: 30,
      defaultLanguage: "ru",
    });

    const reordered = { ...values, allowedDomains: ["example.org", "example.com"] };
    expect(getModifiedFieldSet(domain, reordered)).toEqual(new Set(["allowedDomains"]));
    expect(buildUpdateSettingsBody(domain, reordered, 4).settings.registration).toEqual({
      allowedDomains: ["example.org", "example.com"],
    });
    expect(getModifiedFieldSet(domain, { ...values, allowedDomains: ["example.com"] }).size).toBe(
      0,
    );

    const recertBody = buildUpdateSettingsBody(
      domain,
      {
        ...values,
        recertificationEnabled: true,
        recertificationPeriodDays: "30",
        recertificationDueDays: "7",
      },
      4,
    );
    expect(recertBody.settings).toEqual({
      recertificationEnabled: true,
      recertificationPeriodDays: 30,
      recertificationDueDays: 7,
    });
  });

  it("warns about what a looser rule lets in and what a tighter one stops", () => {
    const asDomain = { ...adminSettingsToFormValues(closed), registrationMode: "domain" as const };
    expect(getTighteningWarnings(closed, { ...asDomain, allowedDomains: ["example.org"] })).toEqual(
      [{ key: "registrationDomainsAdded", domains: "@example.org" }],
    );

    expect(getTighteningWarnings(closed, { ...asDomain, registrationMode: "open" })).toEqual([
      { key: "registrationOpen" },
    ]);

    const values = adminSettingsToFormValues(domain);
    expect(
      getTighteningWarnings(domain, { ...values, allowedDomains: ["example.com", "example.org"] }),
    ).toEqual([{ key: "registrationDomainsAdded", domains: "@example.org" }]);
    expect(getTighteningWarnings(domain, { ...values, registrationMode: "closed" })).toEqual([
      { key: "registrationTightened" },
    ]);
    expect(getTighteningWarnings(domain, { ...values, allowedDomains: ["example.org"] })).toEqual([
      { key: "registrationDomainsAdded", domains: "@example.org" },
      { key: "registrationTightened" },
    ]);
    expect(getTighteningWarnings(domain, values)).toEqual([]);
  });

  it("never marks an unanswered telemetry choice as modified and stays aligned with the update body", () => {
    const unanswered = createAdminSettings({ telemetry: { enabled: null } });
    const off = createAdminSettings({ telemetry: { enabled: false } });
    const on = createAdminSettings({ telemetry: { enabled: true } });

    const unansweredValues = adminSettingsToFormValues(unanswered);

    for (const baseline of [unanswered, off, on]) {
      expect(getModifiedFieldSet(baseline, unansweredValues).has("telemetryEnabled")).toBe(false);
      expect(buildUpdateSettingsBody(baseline, unansweredValues, 2)).toEqual({
        settings: {},
        revision: 2,
      });
    }

    expect(
      getModifiedFieldSet(unanswered, { ...unansweredValues, telemetryEnabled: true }),
    ).toEqual(new Set(["telemetryEnabled"]));
    expect(
      buildUpdateSettingsBody(unanswered, { ...unansweredValues, telemetryEnabled: true }, 2),
    ).toEqual({
      settings: { telemetry: { enabled: true } },
      revision: 2,
    });

    expect(
      getModifiedFieldSet(unanswered, { ...unansweredValues, telemetryEnabled: false }),
    ).toEqual(new Set(["telemetryEnabled"]));
    expect(
      buildUpdateSettingsBody(unanswered, { ...unansweredValues, telemetryEnabled: false }, 2),
    ).toEqual({
      settings: { telemetry: { enabled: false } },
      revision: 2,
    });

    expect(getModifiedFieldSet(off, { ...unansweredValues, telemetryEnabled: false }).size).toBe(0);
    expect(getModifiedFieldSet(off, { ...unansweredValues, telemetryEnabled: true })).toEqual(
      new Set(["telemetryEnabled"]),
    );
    expect(getModifiedFieldSet(on, { ...unansweredValues, telemetryEnabled: false })).toEqual(
      new Set(["telemetryEnabled"]),
    );
    expect(getModifiedFieldSet(on, { ...unansweredValues, telemetryEnabled: true }).size).toBe(0);
  });
});

describe("settings model: moving a draft onto newer settings", () => {
  // Two settings that disagree in every field of the form.
  const before = createAdminSettings({
    telemetry: { enabled: false },
    terms: {
      standard: { perpetualDefault: true, reminderDays: [14] },
      privileged: { perpetualDefault: false, defaultDays: 20, maxDays: 90, reminderDays: [7] },
    },
  });
  const after = createAdminSettings({
    accessVisibility: "admins",
    requestVisibility: "participants",
    approvals: {
      standardMode: "owner_only",
      privilegedRequired: 2,
      autoApproveOwnerRequests: true,
    },
    justification: "always",
    terms: {
      standard: { perpetualDefault: false, defaultDays: 45, maxDays: 60, reminderDays: [10] },
      privileged: { perpetualDefault: false, defaultDays: 25, maxDays: 100, reminderDays: [3] },
    },
    requestForOthers: "admins",
    leadsManagementEnabled: true,
    agentsEnabled: true,
    serviceIdentitiesEnabled: true,
    autoCancelDays: 21,
    registration: { mode: "open", allowedDomains: ["example.org"] },
    extensionWindowDays: 30,
    defaultLanguage: "ru",
    telemetry: { enabled: true },
    recertificationEnabled: true,
    recertificationPeriodDays: 30,
    recertificationDueDays: 7,
    offboardingRequiresApproval: true,
    reconcileModeRequiresApproval: true,
    memberImportApproval: "all",
    peopleImportAuto: true,
  });

  it("takes the newer value of every field the person did not edit", () => {
    expect(rebaseFormValues(before, after, adminSettingsToFormValues(before))).toEqual(
      adminSettingsToFormValues(after),
    );
  });

  it("keeps every field the person edited, an unreadable maximum included", () => {
    const draft = adminSettingsToFormValues(after);
    expect(rebaseFormValues(before, before, draft)).toEqual(draft);

    const untouched = adminSettingsToFormValues(before);
    const unreadable = { ...untouched.standardTerm, maxDays: "soon" };
    expect(
      rebaseFormValues(before, after, { ...untouched, standardTerm: unreadable }).standardTerm
        .maxDays,
    ).toBe("soon");
  });

  it("compares normalized fields independently of the expiry modes", () => {
    const previous = createAdminSettings({
      terms: {
        standard: { perpetualDefault: true, reminderDays: [7, 14] },
        privileged: { perpetualDefault: false, defaultDays: 20, reminderDays: [7] },
      },
    });
    const latest = createAdminSettings({
      terms: {
        standard: { perpetualDefault: true, defaultDays: 45, maxDays: 90, reminderDays: [3] },
        privileged: { perpetualDefault: true, defaultDays: 25, maxDays: 90, reminderDays: [3] },
      },
      autoCancelDays: 21,
    });
    const values = adminSettingsToFormValues(previous);
    const rebased = rebaseFormValues(previous, latest, {
      ...values,
      standardTerm: {
        ...values.standardTerm,
        perpetualDefault: false,
        defaultDays: " 30 ",
        maxDays: " ",
        reminderDays: "14, 7, 14",
      },
      privilegedTerm: { ...values.privilegedTerm, defaultDays: "60", maxDays: "soon" },
      autoCancelDays: "014",
    });

    expect(rebased.standardTerm).toEqual({
      perpetualDefault: false,
      defaultDays: "45",
      maxDays: "90",
      reminderDays: "3",
    });
    expect(rebased.privilegedTerm).toEqual({
      perpetualDefault: true,
      defaultDays: "60",
      maxDays: "soon",
      reminderDays: "3",
    });
    expect(rebased.autoCancelDays).toBe("21");
    expect(buildUpdateSettingsBody(latest, rebased, 8)).toEqual({
      revision: 8,
      settings: { terms: { standard: { perpetualDefault: false } } },
    });
  });
});
