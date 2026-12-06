import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject, X509Certificate } from "node:crypto";
import { ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { createOpenVpnCa, createOpenVpnCaSigner } from "../src/index";
import { caExtensions, encodeName, signCertificate, signingAlgorithm } from "../src/x509";

function fixtureCertificate(
  key: KeyObject,
  constraints = "CA:TRUE",
  keyUsage?: string,
): X509Certificate {
  const { status, stdout } = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-key",
      "/dev/stdin",
      "-subj",
      "/C=XX/O=Fixture Org/CN=Fixture OpenVPN Issuer",
      "-days",
      "10",
      "-addext",
      `basicConstraints=critical,${constraints}`,
      ...(keyUsage ? ["-addext", `keyUsage=critical,${keyUsage}`] : []),
    ],
    { input: key.export({ format: "pem", type: "pkcs8" }), stdio: ["pipe", "pipe", "ignore"] },
  );
  if (status !== 0) throw new Error("Unable to create the OpenVPN certificate fixture");
  return new X509Certificate(stdout);
}

function tbsFields(certificate: X509Certificate): Buffer[] {
  const bytes = certificate.raw;
  const endOf = (start: number) => {
    let value = start + 2;
    let length = bytes.readUInt8(start + 1);
    if (length > 127) {
      const octets = length - 128;
      length = bytes.readUIntBE(value, octets);
      value += octets;
    }
    return { value, end: value + length };
  };
  const tbs = endOf(endOf(0).value);
  const fields: Buffer[] = [];
  for (let cursor = tbs.value; cursor < tbs.end; ) {
    const { end } = endOf(cursor);
    fields.push(bytes.subarray(cursor, end));
    cursor = end;
  }
  return fields;
}

function intermediateCa(key: KeyObject): X509Certificate {
  const now = new Date();
  const root = createOpenVpnCa({ commonName: "Fixture Root", now });
  const publicKey = key.export({ format: "der", type: "spki" });
  const { certificate } = signCertificate(
    {
      issuer: encodeName("Fixture Root"),
      subject: encodeName("Fixture Intermediate"),
      notBefore: now,
      notAfter: new Date(now.getTime() + 10 * 86_400_000),
      publicKey,
      extensions: caExtensions(publicKey),
    },
    root.privateKey,
    signingAlgorithm(root.privateKey),
  );
  const intermediate = new X509Certificate(certificate);
  expect(intermediate.verify(new X509Certificate(root.certificate).publicKey)).toBe(true);
  return intermediate;
}

test.each(["RSA", "P-384"] as const)(
  "issues an OpenVPN client certificate under a %s CA",
  (type) => {
    const { privateKey, publicKey: caPublicKey } =
      type === "RSA"
        ? generateKeyPairSync("rsa", { modulusLength: 2048 })
        : generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const ca =
      type === "RSA"
        ? fixtureCertificate(privateKey, "CA:TRUE", "keyCertSign,cRLSign")
        : intermediateCa(caPublicKey);
    const passphrase = crypto.randomUUID();
    const signer = createOpenVpnCaSigner(
      privateKey.export({ format: "pem", type: "pkcs8", cipher: "aes-256-cbc", passphrase }),
      passphrase,
      ca.toString(),
    );
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const spki = publicKey.export({ format: "der", type: "spki" });
    const now = new Date(ca.validFromDate.getTime() + 1000);
    const signed = signer.signClient({ commonName: "fixture.42", publicKey: spki, now });
    const client = new X509Certificate(signed.certificate);
    const otherCa = new X509Certificate(
      createOpenVpnCa({ commonName: "Other CA", now }).certificate,
    );

    expect(client.verify(ca.publicKey)).toBe(true);
    expect(client.checkIssued(ca)).toBe(true);
    expect(client.verify(otherCa.publicKey)).toBe(false);
    expect(client.checkIssued(otherCa)).toBe(false);
    expect(tbsFields(client)[3]).toEqual(tbsFields(ca)[5]);
    expect(client.subject).toBe("CN=fixture.42");
    expect(client.publicKey.export({ format: "der", type: "spki" })).toEqual(spki);
    expect(client.keyUsage).toEqual(["1.3.6.1.5.5.7.3.2"]);
    expect(client.ca).toBe(false);
    const constraints = spawnSync("openssl", ["x509", "-noout", "-ext", "basicConstraints"], {
      input: signed.certificate,
      stdio: ["pipe", "pipe", "ignore"],
    });
    expect(constraints.status).toBe(0);
    expect(constraints.stdout.toString()).toMatch(/Basic Constraints: critical\s+CA:FALSE/);
    expect(client.serialNumber.toLowerCase()).toBe(signed.serial);
    expect(signed.serial).toMatch(/^[89a-f][0-9a-f]{31}$/);
    expect(tbsFields(client)[1]?.subarray(0, 3)).toEqual(Buffer.of(0x02, 17, 0));
    expect(signed.issuer).toBe(ca.fingerprint256.replaceAll(":", "").toLowerCase());
    expect(client.validToDate).toEqual(ca.validToDate);
    expect(signed.notAfter).toEqual(client.validToDate);

    const shorter = signer.signClient({ commonName: "fixture.43", publicKey: spki, now, days: 2 });
    expect(shorter.serial).not.toBe(signed.serial);
    expect(shorter.notAfter.getTime() - now.getTime()).toBe(2 * 86_400_000);
  },
);

test("rejects a mismatched OpenVPN CA key", () => {
  const now = new Date();
  const { certificate } = createOpenVpnCa({ commonName: "Fixture Issuer", now });
  const { privateKey } = createOpenVpnCa({ commonName: "Other Issuer", now });
  expect(() =>
    createOpenVpnCaSigner(
      privateKey.export({ format: "pem", type: "sec1" }),
      undefined,
      certificate,
    ),
  ).toThrow(ConnectorSecretRejectedError);
});

test.each([
  ["a leaf certificate", "CA:FALSE", "digitalSignature"],
  ["a CA without keyCertSign", "CA:TRUE", undefined],
] as const)("rejects %s even with the matching private key", (_fixture, constraints, keyUsage) => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const certificate = fixtureCertificate(privateKey, constraints, keyUsage);
  expect(() =>
    createOpenVpnCaSigner(
      privateKey.export({ format: "pem", type: "sec1" }),
      undefined,
      certificate.toString(),
    ),
  ).toThrow(ConnectorSecretRejectedError);
});

test("enforces the 64-character common name limit", () => {
  const now = new Date();
  const maxCn = "a".repeat(64);
  const tooLongCn = "a".repeat(65);

  const ca = createOpenVpnCa({ commonName: maxCn, now });
  const caCert = new X509Certificate(ca.certificate);
  expect(caCert.subject).toBe(`CN=${maxCn}`);

  expect(() => createOpenVpnCa({ commonName: tooLongCn, now })).toThrow(/64 characters/);

  const signer = createOpenVpnCaSigner(
    ca.privateKey.export({ format: "pem", type: "pkcs8" }),
    undefined,
    ca.certificate,
  );
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const spki = publicKey.export({ format: "der", type: "spki" });

  const signed = signer.signClient({ commonName: maxCn, publicKey: spki, now });
  expect(new X509Certificate(signed.certificate).subject).toBe(`CN=${maxCn}`);

  expect(() => signer.signClient({ commonName: tooLongCn, publicKey: spki, now })).toThrow(
    /64 characters/,
  );
});
