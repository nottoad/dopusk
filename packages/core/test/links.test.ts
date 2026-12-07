import { describe, expect, it } from "bun:test";
import { createEntitlementBodySchema, updateEntitlementBodySchema } from "@dopusk/contract";
import { adminLinkFields, linkForWrite, resolveLink } from "../src/catalog/links";

const invalidLinks = [
  "javascript:alert(1)",
  "data:text/plain,resource",
  "java\tscript:alert(1)",
  "https://tools.exam\nple.com/",
  " https://tools.example.com/",
  "https://user:pass@example.com/",
  `https://tools.example.com/${"a".repeat(2048)}`,
  `https://tools.example.com/${"é".repeat(350)}`,
  `https://tools.example.com/\${client}`,
  "https://tools.example.com/*",
  "//tools.example.com/",
];

describe("manual resource link input", () => {
  it.each(invalidLinks)("rejects an invalid address (%#)", (link) => {
    const create = createEntitlementBodySchema.safeParse({
      system: "gitlab",
      code: "tools",
      name: "Tools",
      externalRef: { object: "group:tools" },
      approvalClass: "standard",
      termPolicy: "class",
      isRequestable: true,
      reconcileMode: "observe",
      linkMode: "manual",
      link,
    });
    const update = updateEntitlementBodySchema.safeParse({ revision: 1, linkMode: "manual", link });
    for (const result of [create, update]) {
      expect(result.error?.issues ?? []).toContainEqual(
        expect.objectContaining({ path: ["link"], message: "invalid_link" }),
      );
    }
  });

  it("requires a URL for manual mode and normalizes a valid address", () => {
    expect(() => linkForWrite("manual", null)).toThrow(
      expect.objectContaining({
        details: { issues: [{ path: "link", message: "link_required" }] },
      }),
    );
    expect(linkForWrite("manual", "HTTPS://Tools.Example.com")).toEqual({
      link_mode: "manual",
      link: "https://tools.example.com/",
    });
    expect(linkForWrite("auto", "https://tools.example.com/")).toEqual({
      link_mode: "auto",
      link: null,
    });
  });
});

describe("resolved resource links", () => {
  const auto = { link_mode: "auto", link: null };
  const snapshot = { webUrl: "https://tools.example.com", webUrlLabel: "Tools" };

  it("uses only the selected source", () => {
    expect(resolveLink({ link_mode: "none", link: null }, snapshot)).toBeUndefined();
    expect(resolveLink({ link_mode: "manual", link: "http://localhost:3000" }, snapshot)).toEqual({
      url: "http://localhost:3000/",
      source: "manual",
    });
    expect(resolveLink(auto, snapshot)).toEqual({
      url: "https://tools.example.com/",
      source: "snapshot",
      label: "Tools",
    });
    expect(resolveLink(auto, undefined)).toBeUndefined();
    expect(resolveLink(auto, { webUrl: "http://[fd00::1]" })).toEqual({
      url: "http://[fd00::1]/",
      source: "snapshot",
    });
  });

  it.each(invalidLinks)("drops unsafe addresses at read time (%#)", (link) => {
    expect(resolveLink(auto, { webUrl: link })).toBeUndefined();
    expect(resolveLink({ link_mode: "manual", link }, snapshot)).toBeUndefined();
  });

  it.each([
    "https://dev.localhost./",
    "http://127.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[fe80::1]/",
  ])("omits a local-only snapshot address (%#)", (link) => {
    expect(resolveLink(auto, { webUrl: link })).toBeUndefined();
  });

  it("provides a safe admin preview even when links are off", () => {
    const hidden = { link_mode: "none", link: null };
    expect(
      adminLinkFields(hidden, { ...snapshot, webUrlFrom: { client: "tools", field: "home" } }),
    ).toEqual({
      linkMode: "none",
      autoLink: {
        url: "https://tools.example.com/",
        source: "snapshot",
        from: { client: "tools", field: "home" },
      },
    });
    expect(
      adminLinkFields(auto, {
        webUrl: "https://user:pass@example.com/",
        webUrlMissing: "ambiguous",
        webUrlCandidates: [
          { url: "HTTPS://Tools.Example.com", client: "tools" },
          { url: "data:text/plain,resource", client: "discard" },
        ],
      }),
    ).toEqual({
      linkMode: "auto",
      autoLinkMissing: "ambiguous",
      linkCandidates: [{ url: "https://tools.example.com/", client: "tools" }],
    });
    expect(adminLinkFields(auto, undefined)).toEqual({
      linkMode: "auto",
      autoLinkMissing: "no_snapshot",
    });
  });
});
