import { afterAll, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { missingAssets } from "./publish-agent-assets";

const directory = mkdtempSync(join(tmpdir(), "dopusk-release-assets-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const names = ["first", "second", "SHA256SUMS"];
for (const name of names) writeFileSync(join(directory, name), name);
const asset = (name: string) => ({
  name,
  size: Buffer.byteLength(name),
  digest: `sha256:${createHash("sha256").update(name).digest("hex")}`,
  state: "uploaded",
});

it("reuses a matching uploaded asset and requests the missing assets", () => {
  expect(missingAssets(directory, names, [asset("first")])).toEqual(["second", "SHA256SUMS"]);
});

it("refuses an uploaded asset with different bytes", () => {
  expect(() =>
    missingAssets(directory, names, [{ ...asset("first"), digest: `sha256:${"0".repeat(64)}` }]),
  ).toThrow("Remote asset differs");
});

it("refuses an unexpected uploaded asset", () => {
  expect(() => missingAssets(directory, names, [asset("other")])).toThrow(
    "Unexpected remote asset",
  );
});
