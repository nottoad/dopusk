import { afterEach, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyAgentAssets } from "./agent-assets";

const version = "2026.12.1";
const names = ["x64", "arm64"].map((arch) => `dopusk-vpn-agent-${version}-linux-${arch}`);
const directory = mkdtempSync(join(tmpdir(), "dopusk-agent-assets-"));

function prepare(): void {
  mkdirSync(directory, { recursive: true });
  const lines = names.map((name) => {
    writeFileSync(join(directory, name), name);
    return `${createHash("sha256").update(name).digest("hex")}  ${name}`;
  });
  writeFileSync(join(directory, "SHA256SUMS"), `${lines.join("\n")}\n`);
}

afterEach(() => rmSync(directory, { recursive: true, force: true }));

it("accepts the exact two checked assets", () => {
  prepare();
  expect(() => verifyAgentAssets(directory, version)).not.toThrow();
});

it("refuses a changed asset", () => {
  prepare();
  writeFileSync(join(directory, names[0] as string), "changed");
  expect(() => verifyAgentAssets(directory, version)).toThrow("Checksum mismatch");
});

it("refuses a missing checksum line", () => {
  prepare();
  const name = names[0] as string;
  writeFileSync(
    join(directory, "SHA256SUMS"),
    `${createHash("sha256").update(name).digest("hex")}  ${name}\n`,
  );
  expect(() => verifyAgentAssets(directory, version)).toThrow("Unexpected checksum list");
});

it("refuses an incomplete asset set", () => {
  prepare();
  unlinkSync(join(directory, names[1] as string));
  expect(() => verifyAgentAssets(directory, version)).toThrow("Unexpected agent asset set");
});
