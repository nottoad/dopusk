import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createOpenVpnCaSigner } from "@dopusk/connector-vpn";

test.each([
  ["p384 default", [], "secp384r1", 3650],
  ["p256 with custom lifetime", ["--curve", "p256", "--days", "20"], "prime256v1", 20],
] as const)(
  "vpn-ca init (%s) prints only the CA certificate",
  async (_label, flags, curve, days) => {
    const directory = await mkdtemp(join(tmpdir(), "dopusk-vpn-ca-test-"));
    const keyPath = join(directory, "ca.key");
    const run = () =>
      Bun.spawnSync(
        [
          process.execPath,
          resolve(import.meta.dir, "../src/main.ts"),
          "vpn-ca",
          "init",
          "--cn",
          "Fixture VPN CA",
          "--key-out",
          keyPath,
          ...flags,
        ],
        { cwd: directory, env: {}, stdout: "pipe", stderr: "pipe" },
      );
    try {
      const result = run();
      expect(result.exitCode).toBe(0);
      expect(result.stderr.length).toBe(0);
      const stdout = result.stdout.toString();
      const ca = new X509Certificate(stdout);
      expect(stdout === ca.toString()).toBe(true);
      expect(ca.subject).toBe("CN=Fixture VPN CA");
      expect(ca.ca).toBe(true);
      expect(ca.checkIssued(ca)).toBe(true);
      expect(ca.verify(ca.publicKey)).toBe(true);
      expect(ca.validToDate.getTime() - ca.validFromDate.getTime()).toBe(days * 86_400_000);

      const original = await readFile(keyPath);
      const key = createPrivateKey(original);
      expect(ca.checkPrivateKey(key)).toBe(true);
      expect(key.asymmetricKeyDetails?.namedCurve).toBe(curve);
      expect((await stat(keyPath)).mode & 0o777).toBe(0o600);

      const signer = createOpenVpnCaSigner(original.toString(), undefined, stdout);
      const { publicKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
      const client = signer.signClient({
        commonName: "fixture.42",
        publicKey: publicKey.export({ format: "der", type: "spki" }),
        now: ca.validFromDate,
      });
      const certificate = new X509Certificate(client.certificate);
      expect(certificate.verify(ca.publicKey)).toBe(true);
      expect(certificate.checkIssued(ca)).toBe(true);
      expect(client.notAfter.getTime() - ca.validFromDate.getTime()).toBe(
        Math.min(days, 365) * 86_400_000,
      );

      const retry = run();
      expect(retry.exitCode).toBe(1);
      expect(retry.stdout.length).toBe(0);
      expect(retry.stderr.toString() === "OpenVPN CA key file already exists\n").toBe(true);
      expect((await readFile(keyPath)).equals(original)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("vpn-ca init deletes the key file on write failure so retry succeeds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dopusk-vpn-ca-test-"));
  const keyPath = join(directory, "ca.key");
  const mainPath = resolve(import.meta.dir, "../src/main.ts");
  try {
    const failed = Bun.spawnSync(
      [
        "/bin/sh",
        "-c",
        'ulimit -f 0 && exec "$1" "$2" vpn-ca init --cn "Fixture VPN CA" --key-out "$3"',
        "sh",
        process.execPath,
        mainPath,
        keyPath,
      ],
      { cwd: directory, env: {}, stdout: "pipe", stderr: "pipe" },
    );
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout.length).toBe(0);
    await expect(stat(keyPath)).rejects.toThrow();

    const retry = Bun.spawnSync(
      [
        process.execPath,
        mainPath,
        "vpn-ca",
        "init",
        "--cn",
        "Fixture VPN CA",
        "--key-out",
        keyPath,
      ],
      { cwd: directory, env: {}, stdout: "pipe", stderr: "pipe" },
    );
    expect(retry.exitCode).toBe(0);
    expect(retry.stderr.length).toBe(0);
    const ca = new X509Certificate(retry.stdout.toString());
    const key = createPrivateKey(await readFile(keyPath));
    expect(ca.checkPrivateKey(key)).toBe(true);
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("vpn-ca init deletes the key file when writing the certificate to stdout fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dopusk-vpn-ca-test-"));
  const keyPath = join(directory, "ca.key");
  const args = [
    resolve(import.meta.dir, "../src/main.ts"),
    "vpn-ca",
    "init",
    "--cn",
    "Fixture VPN CA",
    "--key-out",
    keyPath,
  ];
  try {
    const failed = spawn(process.execPath, args, {
      cwd: directory,
      env: {},
      stdio: ["ignore", "pipe", "pipe"],
    });
    failed.stdout.destroy();
    let stderr = "";
    failed.stderr.setEncoding("utf8");
    failed.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const exitCode = await new Promise<number | null>((resolveExit, reject) => {
      failed.once("error", reject);
      failed.once("close", resolveExit);
    });
    expect(exitCode).toBe(1);
    await expect(stat(keyPath)).rejects.toThrow();
    expect(stderr).toBe("Could not initialize the OpenVPN CA\n");

    const retry = Bun.spawnSync([process.execPath, ...args], {
      cwd: directory,
      env: {},
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(retry.exitCode).toBe(0);
    expect(retry.stderr.length).toBe(0);
    const stdout = retry.stdout.toString();
    const ca = new X509Certificate(stdout);
    expect(stdout).toBe(ca.toString());
    const key = createPrivateKey(await readFile(keyPath));
    expect(ca.checkPrivateKey(key)).toBe(true);
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
