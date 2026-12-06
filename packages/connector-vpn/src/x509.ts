import { createHash, type KeyObject, randomBytes, sign } from "node:crypto";
import { OPENVPN_COMMON_NAME_MAX_LENGTH } from "./schema";

const basicConstraintsOid = oid(0x55, 0x1d, 0x13);
const keyUsageOid = oid(0x55, 0x1d, 0x0f);
const subjectKeyIdentifierOid = oid(0x55, 0x1d, 0x0e);
const extendedKeyUsageOid = oid(0x55, 0x1d, 0x25);
const authorityKeyIdentifierOid = oid(0x55, 0x1d, 0x23);
const clientAuthOid = oid(0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x02);
const derTrue = der(0x01, Buffer.of(0xff));

function der(tag: number, value: Uint8Array): Buffer {
  const length: number[] = [];
  for (let rest = value.length; rest > 0; rest = Math.floor(rest / 256)) {
    length.unshift(rest % 256);
  }
  const size = value.length < 128 ? [value.length] : [0x80 | length.length, ...length];
  return Buffer.concat([Buffer.of(tag, ...size), value]);
}

function sequence(...fields: Uint8Array[]): Buffer {
  return der(0x30, Buffer.concat(fields));
}

function oid(...bytes: number[]): Buffer {
  return der(0x06, Buffer.from(bytes));
}

function bitString(bytes: Uint8Array, unused = 0): Buffer {
  return der(0x03, Buffer.concat([Buffer.of(unused), bytes]));
}

export function encodeName(commonName: string): Buffer {
  if (!commonName.trim() || /\p{Cc}/u.test(commonName)) {
    throw new Error("Expected a non-empty certificate common name without control characters");
  }
  if ([...commonName].length > OPENVPN_COMMON_NAME_MAX_LENGTH) {
    throw new Error("Certificate common name must be at most 64 characters");
  }
  return sequence(der(0x31, sequence(oid(0x55, 0x04, 0x03), der(0x0c, Buffer.from(commonName)))));
}

function encodeTime(time: Date): Buffer {
  const year = time.getUTCFullYear();
  if (!Number.isFinite(year) || year < 0 || year > 9999) {
    throw new Error("Certificate date is out of range");
  }
  const utcTime = year >= 1950 && year < 2050;
  const digits = time
    .toISOString()
    .slice(utcTime ? 2 : 0, 19)
    .replace(/[-T:]/g, "");
  return der(utcTime ? 0x17 : 0x18, Buffer.from(`${digits}Z`));
}

function extension(id: Buffer, value: Buffer, critical = false): Buffer {
  return sequence(id, ...(critical ? [derTrue] : []), der(0x04, value));
}

export function caExtensions(publicKey: Buffer): Buffer[] {
  return [
    extension(basicConstraintsOid, sequence(derTrue), true),
    extension(keyUsageOid, bitString(Buffer.of(0x06), 1), true),
    extension(subjectKeyIdentifierOid, der(0x04, publicKeyIdentifier(publicKey))),
  ];
}

export function clientExtensions(authorityKeyIdentifier: Buffer): Buffer[] {
  return [
    extension(basicConstraintsOid, sequence(), true),
    extension(keyUsageOid, bitString(Buffer.of(0x80), 7), true),
    extension(extendedKeyUsageOid, sequence(clientAuthOid)),
    extension(authorityKeyIdentifierOid, sequence(der(0x80, authorityKeyIdentifier))),
  ];
}

export function signingAlgorithm(key: KeyObject) {
  if (key.asymmetricKeyType === "rsa") {
    return {
      digest: "sha256",
      identifier: sequence(
        oid(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b),
        der(0x05, Buffer.alloc(0)),
      ),
    };
  }
  if (key.asymmetricKeyType === "ec") {
    switch (key.asymmetricKeyDetails?.namedCurve) {
      case "prime256v1":
        return {
          digest: "sha256",
          identifier: sequence(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2)),
        };
      case "secp384r1":
        return {
          digest: "sha384",
          identifier: sequence(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 3)),
        };
    }
  }
  throw new Error("Expected an RSA, P-256 or P-384 certificate signing key");
}

interface CertificateFields {
  issuer: Buffer;
  subject: Buffer;
  notBefore: Date;
  notAfter: Date;
  publicKey: Buffer;
  extensions: Buffer[];
}

export function signCertificate(
  fields: CertificateFields,
  key: KeyObject,
  algorithm: ReturnType<typeof signingAlgorithm>,
): { certificate: string; serial: string } {
  const serial = randomBytes(16);
  // Keep all 128 bits significant and pad the DER INTEGER to keep it positive.
  serial[0] = serial.readUInt8(0) | 0x80;
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.of(2))),
    der(0x02, Buffer.concat([Buffer.of(0), serial])),
    algorithm.identifier,
    fields.issuer,
    sequence(encodeTime(fields.notBefore), encodeTime(fields.notAfter)),
    fields.subject,
    fields.publicKey,
    der(0xa3, sequence(...fields.extensions)),
  );
  const certificate = sequence(
    tbs,
    algorithm.identifier,
    bitString(sign(algorithm.digest, tbs, key)),
  );
  const base64 = [...certificate.toString("base64").matchAll(/.{1,64}/g)]
    .map(([line]) => line)
    .join("\n");
  return {
    certificate: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
    serial: serial.toString("hex"),
  };
}

interface DerField {
  tag: number;
  encoded: Buffer;
  value: Buffer;
}

function derFields(bytes: Buffer): DerField[] {
  const fields: DerField[] = [];
  for (let offset = 0; offset < bytes.length; ) {
    const start = offset;
    if (offset + 2 > bytes.length) throw new Error("Truncated DER field");
    const tag = bytes.readUInt8(offset++);
    let length = bytes.readUInt8(offset++);
    if (length >= 128) {
      const octets = length & 0x7f;
      if (octets === 0 || octets > 4 || offset + octets > bytes.length || bytes[offset] === 0) {
        throw new Error("Invalid DER length");
      }
      length = bytes.readUIntBE(offset, octets);
      if (length < 128) throw new Error("Invalid DER length");
      offset += octets;
    }
    const end = offset + length;
    if ((tag & 0x1f) === 0x1f || end > bytes.length) {
      throw new Error("Invalid DER field");
    }
    fields.push({ tag, encoded: bytes.subarray(start, end), value: bytes.subarray(offset, end) });
    offset = end;
  }
  return fields;
}

function derValue(bytes: Buffer, tag: number): Buffer {
  const fields = derFields(bytes);
  const [field] = fields;
  if (fields.length !== 1 || field?.tag !== tag) throw new Error("Unexpected DER field");
  return field.value;
}

function publicKeyIdentifier(spki: Buffer): Buffer {
  const [, key] = derFields(derValue(spki, 0x30));
  if (key?.tag !== 0x03 || key.value[0] !== 0) throw new Error("Invalid SPKI key bits");
  // RFC 7093, section 2, method 1.
  return createHash("sha256").update(key.value.subarray(1)).digest().subarray(0, 20);
}

export function readCaIdentity(raw: Buffer): { subject: Buffer; keyIdentifier: Buffer } {
  const [tbs] = derFields(derValue(raw, 0x30));
  if (tbs?.tag !== 0x30) throw new Error("Invalid certificate body");

  const fields = derFields(tbs.value);
  const subject = fields[5];
  const spki = fields[6];
  const extensions = fields.find((field) => field.tag === 0xa3);
  const version = fields[0];
  if (
    version?.tag !== 0xa0 ||
    !derValue(version.value, 0x02).equals(Buffer.of(2)) ||
    subject?.tag !== 0x30 ||
    spki?.tag !== 0x30 ||
    !extensions
  ) {
    throw new Error("Expected an X.509 v3 CA certificate");
  }

  const values = new Map<string, Buffer>();
  for (const field of derFields(derValue(extensions.value, 0x30))) {
    const [id, ...rest] = derFields(derValue(field.encoded, 0x30));
    const value = rest.at(-1);
    if (id?.tag !== 0x06 || value?.tag !== 0x04 || values.has(id.encoded.toString("hex"))) {
      throw new Error("Invalid certificate extension");
    }
    values.set(id.encoded.toString("hex"), value.value);
  }

  const constraints = values.get(basicConstraintsOid.toString("hex"));
  const usage = values.get(keyUsageOid.toString("hex"));
  const ca = constraints && derFields(derValue(constraints, 0x30))[0];
  const keyUsage = usage && derValue(usage, 0x03);
  if (
    !ca?.encoded.equals(derTrue) ||
    !keyUsage ||
    keyUsage.length < 2 ||
    (keyUsage.readUInt8(1) & 0x04) === 0 ||
    keyUsage.readUInt8(0) > (keyUsage.length === 2 ? 2 : 7)
  ) {
    throw new Error("Expected basicConstraints CA:TRUE and keyUsage keyCertSign");
  }
  const ski = values.get(subjectKeyIdentifierOid.toString("hex"));
  const keyIdentifier = ski ? derValue(ski, 0x04) : publicKeyIdentifier(spki.encoded);
  if (keyIdentifier.length === 0) throw new Error("Empty subject key identifier");
  return { subject: subject.encoded, keyIdentifier };
}
