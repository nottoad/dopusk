import { expect, test } from "bun:test";
import { systemClock } from "@dopusk/config";
import { ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { createSshCaConnector } from "../src";
import {
  createSshCaConnectorSchema,
  fingerprintSshPublicKey,
  parseSshPublicKey,
  sshCaConnectionSchema,
} from "../src/schema";
import {
  inspectSshCertificate,
  installSshCertificate,
  readSshFixtureFile,
  signInWithSshCertificate,
  startSshdFixture,
} from "../testing";

function word(value: string | Buffer): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

async function generateCa() {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const raw = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
  const privateBytes = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const blob = Buffer.concat([word("ssh-ed25519"), word(raw)]);
  return {
    publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
    privateKey: `-----BEGIN PRIVATE KEY-----\n${privateBytes.toString("base64")}\n-----END PRIVATE KEY-----\n`,
  };
}

test("CA check requires matching Ed25519 credentials and accepts PKCS#8", async () => {
  const [ca, otherCa] = await Promise.all([generateCa(), generateCa()]);
  const now = new Date("2026-01-01T10:00:00.500Z");
  const connection = { caPublicKey: `${ca.publicKey} test CA` };
  const makeConnector = (caPrivateKeyEnv: string) =>
    createSshCaConnector({ connection, secrets: { caPrivateKeyEnv } }, { now: () => now });
  const connector = makeConnector(ca.privateKey);
  const input = {
    userPublicKey: otherCa.publicKey,
    login: "alice",
    principals: ["web-prod.deploy"],
    serial: 1n,
  };

  expect((await connector.check()).error).toBeUndefined();
  const issued = await connector.issueSshCertificate(input);
  expect(issued.validAfter).toEqual(new Date("2026-01-01T09:55:00.000Z"));
  expect(issued.validBefore).toEqual(new Date("2026-01-01T18:00:00.000Z"));
  for (const login of ["", "alice ops", "alice\n", "alice\u0085"]) {
    await expect(connector.issueSshCertificate({ ...input, login })).rejects.toThrow(
      "Invalid SSH certificate identity",
    );
  }
  await expect(connector.issueSshCertificate({ ...input, principals: [] })).rejects.toThrow(
    "Invalid SSH certificate principals",
  );
  expect(await makeConnector(otherCa.privateKey).check()).toMatchObject({
    credentialsRejected: true,
  });
  expect(await makeConnector("invalid").check()).toMatchObject({ credentialsRejected: true });
  const withoutSecret = createSshCaConnector({ connection, secrets: {} }, systemClock);
  expect(await withoutSecret.check()).toMatchObject({ credentialsRejected: true });
  await expect(makeConnector(otherCa.privateKey).issueSshCertificate(input)).rejects.toBeInstanceOf(
    ConnectorSecretRejectedError,
  );

  expect(sshCaConnectionSchema.safeParse({ ...connection, certTtl: "24h" }).success).toBe(true);
  expect(sshCaConnectionSchema.safeParse({ ...connection, certTtl: "25h" }).success).toBe(false);
});

test("SSH catalog imports configured group and login pairs without host membership", async () => {
  const ca = await generateCa();
  const connection = {
    caPublicKey: ca.publicKey,
    hostGroups: { "web-prod": ["deploy", "audit"], "db-prod": ["audit"] },
  };
  const config = sshCaConnectionSchema.safeParse(connection);
  expect(config.success).toBe(true);
  if (!config.success) return;

  const connector = createSshCaConnector({ connection, secrets: {} }, systemClock);
  expect(connector.describe().supportsGroupImport).toBe(true);
  expect((await connector.listObjects()).map(({ kind, externalId }) => [kind, externalId])).toEqual(
    [
      ["group", "web-prod.deploy"],
      ["group", "web-prod.audit"],
      ["group", "db-prod.audit"],
    ],
  );
  expect(await connector.listMembers("web-prod.deploy")).toEqual([]);

  const { externalRef } = createSshCaConnectorSchema(connection);
  expect(externalRef.safeParse({ object: "web-prod.deploy" }).success).toBe(true);
  for (const object of [
    "web-prod.root",
    "web prod.deploy",
    "web*.deploy",
    "web-prod.",
    ".deploy",
  ]) {
    expect(externalRef.safeParse({ object }).success).toBe(false);
  }
  expect(
    sshCaConnectionSchema.safeParse({ ...connection, hostGroups: { "web-prod": ["root"] } })
      .success,
  ).toBe(false);
});

test("OpenSSH verifies issuance and enforces the principal, validity and trusted CA", async () => {
  const sshd = await startSshdFixture();
  try {
    const readKey = (name: string) => readSshFixtureFile(sshd, name);
    const [
      caPublicKey,
      caPrivateKey,
      otherCaPublicKey,
      otherCaPrivateKey,
      userPublicKey,
      userPrivateKey,
      shortRsaKey,
      rsaKey,
      ecdsaKey,
      encryptedCaPublicKey,
      encryptedCaPrivateKey,
    ] = await Promise.all([
      readKey("ca.pub"),
      readKey("ca"),
      readKey("other-ca.pub"),
      readKey("other-ca"),
      readKey("user.pub"),
      readKey("user"),
      readKey("rsa-short.pub"),
      readKey("rsa.pub"),
      readKey("ecdsa.pub"),
      readKey("encrypted-ca.pub"),
      readKey("encrypted-ca"),
    ]);

    const now = systemClock.now().getTime();
    const makeConnector = (
      caPublicKey: string,
      caPrivateKeyEnv: string,
      nowMs = now,
      connection = {},
    ) =>
      createSshCaConnector(
        { connection: { ...connection, caPublicKey }, secrets: { caPrivateKeyEnv } },
        { now: () => new Date(nowMs) },
      );
    const trusted = makeConnector(caPublicKey, caPrivateKey);
    const untrusted = makeConnector(otherCaPublicKey, otherCaPrivateKey);
    const input = {
      userPublicKey,
      login: "alice",
      principals: ["web-prod.deploy"],
      serial: 4_294_967_297n,
      expiresAt: new Date(now + 600_000),
    };

    for (const unsupported of [userPrivateKey, shortRsaKey, "ssh-dss AAAA"]) {
      expect(() => parseSshPublicKey(unsupported)).toThrow(
        /^Invalid or unsupported SSH public key$/,
      );
    }
    await expect(
      trusted.issueSshCertificate({ ...input, userPublicKey: userPrivateKey }),
    ).rejects.toThrow(/^Invalid or unsupported SSH public key$/);
    const invalidCaConfig = sshCaConnectionSchema.safeParse(
      { caPublicKey: userPrivateKey },
      { reportInput: true },
    );
    expect(invalidCaConfig.success).toBe(false);
    if (!invalidCaConfig.success) {
      expect(invalidCaConfig.error.issues.every((issue) => issue.input === undefined)).toBe(true);
    }

    const encryptedCa = makeConnector(encryptedCaPublicKey, encryptedCaPrivateKey);
    expect(await encryptedCa.check()).toMatchObject({ credentialsRejected: true });
    await expect(encryptedCa.issueSshCertificate(input)).rejects.toThrow(
      "Expected an unencrypted Ed25519 SSH CA private key",
    );

    expect((await trusted.check()).error).toBeUndefined();
    const valid = await trusted.issueSshCertificate(input);
    expect(valid.validBefore.getTime()).toBe(Math.floor(input.expiresAt.getTime() / 1000) * 1000);
    await installSshCertificate(sshd, valid.certificate);
    const inspection = await inspectSshCertificate(sshd);
    expect(inspection.exitCode).toBe(0);
    expect(inspection.stdout).toContain('Key ID: "dopusk:alice:4294967297"');
    expect(inspection.stdout).toContain("Serial: 4294967297");
    expect(inspection.stdout).toContain("web-prod.deploy");
    expect(inspection.stdout).toContain(await fingerprintSshPublicKey(userPublicKey));
    expect(inspection.stdout).toContain("Critical Options: (none)");
    const interactive = await signInWithSshCertificate(sshd, { allocatePty: true, command: "tty" });
    expect(interactive.exitCode, interactive.stderr).toBe(0);
    expect(interactive.stdout.trim()).toMatch(/^\/dev\/pts\/\d+$/);
    expect(inspection.stdout.split("Extensions:")[1]?.trim()).toBe("permit-pty");

    for (const extensions of [[], ["permit-port-forwarding"]]) {
      const configured = makeConnector(caPublicKey, caPrivateKey, now, { extensions });
      const { certificate } = await configured.issueSshCertificate(input);
      await installSshCertificate(sshd, certificate);
      const info = await inspectSshCertificate(sshd);
      expect(info.exitCode).toBe(0);
      expect(info.stdout.split("Extensions:")[1]?.trim()).toBe(extensions[0] ?? "(none)");
      const signedIn = await signInWithSshCertificate(sshd);
      expect(signedIn.exitCode, signedIn.stderr).toBe(0);
      expect(signedIn.stdout.trim()).toBe("deploy");
    }

    const restrictedSource = makeConnector(caPublicKey, caPrivateKey, now, {
      extensions: ["permit-pty"],
      sourceAddresses: ["192.0.2.0/24"],
    });
    const expired = makeConnector(caPublicKey, caPrivateKey, now - 7_200_000);
    const refused = [
      await trusted.issueSshCertificate({ ...input, principals: ["db-prod.deploy"] }),
      await expired.issueSshCertificate({ ...input, expiresAt: new Date(now - 3_600_000) }),
      await untrusted.issueSshCertificate(input),
      await restrictedSource.issueSshCertificate(input),
    ];
    for (const { certificate } of refused) {
      await installSshCertificate(sshd, certificate);
      expect((await inspectSshCertificate(sshd)).exitCode).toBe(0);
      const denied = await signInWithSshCertificate(sshd);
      expect(denied.exitCode).toBe(255);
      expect(denied.stderr).toContain("Permission denied (publickey)");
    }
    const restriction = await inspectSshCertificate(sshd);
    expect(restriction.exitCode).toBe(0);
    expect(restriction.stdout).toContain("source-address 192.0.2.0/24");
    expect(restriction.stdout).toContain("permit-pty");

    for (const key of [rsaKey, ecdsaKey]) {
      const issued = await trusted.issueSshCertificate({ ...input, userPublicKey: key });
      await installSshCertificate(sshd, issued.certificate);
      const info = await inspectSshCertificate(sshd);
      expect(info.exitCode).toBe(0);
      expect(info.stdout).toContain(await fingerprintSshPublicKey(key));
    }
  } finally {
    await sshd.stop();
  }
}, 150_000);
