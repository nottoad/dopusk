import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function verifyAgentAssets(directory: string, version: string): void {
  if (!/^\d{4}\.(?:[1-9]|1[0-2])\.[1-9]\d{0,2}$/.test(version)) {
    throw new Error("Invalid release version");
  }
  const names = ["x64", "arm64"].map((arch) => `dopusk-vpn-agent-${version}-linux-${arch}`);
  const expected = [...names, "SHA256SUMS"].sort();
  const entries = readdirSync(directory).sort();
  if (entries.length !== expected.length || entries.some((entry, i) => entry !== expected[i])) {
    throw new Error(
      `Unexpected agent asset set: expected [${expected.join(", ")}], found [${entries.join(", ")}]`,
    );
  }
  for (const name of expected) {
    const stat = lstatSync(join(directory, name));
    if (!stat.isFile() || stat.size === 0) throw new Error(`Invalid asset: ${name}`);
  }
  const lines = readFileSync(join(directory, "SHA256SUMS"), "utf8").split("\n");
  if (lines.pop() !== "" || lines.length !== names.length) {
    throw new Error("Unexpected checksum list");
  }
  for (const [index, name] of names.entries()) {
    const digest = createHash("sha256")
      .update(readFileSync(join(directory, name)))
      .digest("hex");
    if (lines[index] !== `${digest}  ${name}`) throw new Error(`Checksum mismatch: ${name}`);
  }
}

if (import.meta.main) {
  const [directory, version] = process.argv.slice(2);
  if (!directory || !version) throw new Error("Usage: agent-assets.ts <directory> <version>");
  verifyAgentAssets(directory, version);
  console.log("Agent assets verified");
}
