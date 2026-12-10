import { afterAll, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planAssets } from "./publish-agent-assets";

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
