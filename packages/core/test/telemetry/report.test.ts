import { expect, it } from "bun:test";
import { usageReportSchema } from "@dopusk/contract";
import { createAdminSettingsResponse } from "@dopusk/contract/testing";

it("rejects personal fields, unknown connector keys, and exact counts in usage reports", () => {
  const { preview } = createAdminSettingsResponse().telemetry;
  expect(usageReportSchema.safeParse(preview).success).toBe(true);

  const invalid = [
    { ...preview, name: "Example Person" },
    { ...preview, email: "person@example.com" },
    { ...preview, domain: "example.com" },
    { ...preview, groups: ["operators"] },
    { ...preview, version: "example.com" },
    { ...preview, connectors: { "example.com": "1-10" } },
    { ...preview, size: { ...preview.size, people: 7 } },
    { ...preview, reconcile: { ...preview.reconcile, groups: "1-10" } },
  ];
  for (const payload of invalid) {
    expect(usageReportSchema.safeParse(payload).success).toBe(false);
  }
});
