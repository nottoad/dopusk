import { afterAll, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assetUploadUrl,
  isRetryableUpload,
  parseCreatedDraft,
  planAssets,
} from "./publish-agent-assets";

const directory = mkdtempSync(join(tmpdir(), "dopusk-release-assets-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const names = ["first", "second", "SHA256SUMS"];
for (const name of names) writeFileSync(join(directory, name), name);
const asset = (name: string) => ({
  id: 1,
  name,
  size: Buffer.byteLength(name),
  digest: `sha256:${createHash("sha256").update(name).digest("hex")}`,
  state: "uploaded",
});

it("reuses a matching uploaded asset and requests the missing assets", () => {
  expect(planAssets(directory, names, [asset("first")])).toEqual({
    missing: ["second", "SHA256SUMS"],
    starters: [],
  });
});

it("refuses an uploaded asset with different bytes", () => {
  expect(() =>
    planAssets(directory, names, [{ ...asset("first"), digest: `sha256:${"0".repeat(64)}` }]),
  ).toThrow("Remote asset differs");
});

it("refuses an unexpected uploaded asset", () => {
  expect(() => planAssets(directory, names, [asset("other")])).toThrow("Unexpected remote asset");
});

it("only permits an empty starter in a draft", () => {
  const starter = { id: 2, name: "second", size: 0, digest: null, state: "starter" };
  expect(planAssets(directory, names, [asset("first"), starter], true)).toEqual({
    missing: ["second", "SHA256SUMS"],
    starters: [2],
  });
  expect(() => planAssets(directory, names, [starter])).toThrow("Remote asset differs");
  expect(() => planAssets(directory, names, [{ ...starter, size: 1 }], true)).toThrow(
    "Remote asset differs",
  );
});

it("builds an HTTPS asset upload URL from the release upload_url template", () => {
  expect(
    assetUploadUrl(
      "https://uploads.github.com/repos/example/project/releases/1/assets{?name,label}",
      "dopusk-vpn-agent-2026.12.1-linux-x64",
    ),
  ).toBe(
    "https://uploads.github.com/repos/example/project/releases/1/assets?name=dopusk-vpn-agent-2026.12.1-linux-x64",
  );
  expect(() =>
    assetUploadUrl(
      "http://uploads.github.com/repos/example/project/releases/1/assets{?name,label}",
      "SHA256SUMS",
    ),
  ).toThrow("Invalid release upload URL");
  expect(() =>
    assetUploadUrl(
      "https://uploads.github.com/repos/{owner}/project/releases/1/assets{?name,label}",
      "SHA256SUMS",
    ),
  ).toThrow("Invalid release upload URL");
  expect(() =>
    assetUploadUrl("https://uploads.github.com/repos/example/project/releases/1", "SHA256SUMS"),
  ).toThrow("Invalid release upload URL");
});

it("validates the created draft response before using it", () => {
  const draft = {
    id: 42,
    tag_name: "v2026.12.1",
    draft: true,
    body: "notes\n<!-- dopusk-release-run=123 sha=abc -->\n",
    upload_url: "https://uploads.github.com/repos/example/project/releases/42/assets{?name,label}",
  };
  expect(parseCreatedDraft(JSON.stringify(draft), "v2026.12.1")).toEqual(draft);
  expect(() => parseCreatedDraft(JSON.stringify({ ...draft, draft: false }), "v2026.12.1")).toThrow(
    "Invalid created draft response",
  );
  expect(() =>
    parseCreatedDraft(JSON.stringify({ ...draft, tag_name: "v2026.12.2" }), "v2026.12.1"),
  ).toThrow("Invalid created draft response");
  expect(() => parseCreatedDraft(JSON.stringify({ ...draft, id: 0 }), "v2026.12.1")).toThrow(
    "Invalid created draft response",
  );
  expect(() =>
    parseCreatedDraft(JSON.stringify({ ...draft, upload_url: "http://example.com" }), "v2026.12.1"),
  ).toThrow("Invalid release upload URL");
});

it("retries an upload only after a server error or a transport failure", () => {
  expect(isRetryableUpload("gh: Bad Gateway (HTTP 502)\n")).toBe(true);
  expect(isRetryableUpload("gh: HTTP 503\n")).toBe(true);
  expect(isRetryableUpload("gh: upstream answered HTTP 404 (HTTP 502)\n")).toBe(true);
  expect(isRetryableUpload("error connecting to uploads.github.com\n")).toBe(true);
  expect(isRetryableUpload("gh: Payload Too Large (HTTP 413)\n")).toBe(false);
  expect(isRetryableUpload("gh: Validation Failed (HTTP 422)\n")).toBe(false);
  expect(isRetryableUpload("gh: Too Many Requests (HTTP 429)\n")).toBe(false);
});
