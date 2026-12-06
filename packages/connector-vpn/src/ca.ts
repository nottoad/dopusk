import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  X509Certificate,
} from "node:crypto";
import { ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { parseCertificateBundle } from "./certificate-bundle";
import {
  caExtensions,
  clientExtensions,
  encodeName,
  readCaIdentity,
  signCertificate,
  signingAlgorithm,
} from "./x509";

const millisecondsPerDay = 86_400_000;
const caCurves = { p256: "prime256v1", p384: "secp384r1" } as const;

function validityEnd(now: Date, days: number, limit = Infinity): Date {
  if (!Number.isSafeInteger(days) || days < 1) {
    throw new Error("Certificate lifetime must be a positive number of days");
  }
  return new Date(Math.min(now.getTime() + days * millisecondsPerDay, limit));
}

export function createOpenVpnCa({
  commonName,
  now,
  curve = "p384",
  days = 3650,
}: {
  commonName: string;
  now: Date;
  curve?: keyof typeof caCurves;
  days?: number;
}) {
  const name = encodeName(commonName);
  const notAfter = validityEnd(now, days);
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: caCurves[curve] });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const { certificate } = signCertificate(
    {
      issuer: name,
      subject: name,
      notBefore: now,
      notAfter,
      publicKey: spki,
      extensions: caExtensions(spki),
    },
    privateKey,
    signingAlgorithm(privateKey),
  );
  return { certificate, privateKey };
}

interface OpenVpnClientCertificateOptions {
  commonName: string;
  publicKey: Uint8Array;
  now: Date;
  days?: number;
}

export interface OpenVpnCaSigner {
  signClient(options: OpenVpnClientCertificateOptions): {
    certificate: string;
    serial: string;
    notAfter: Date;
    issuer: string;
  };
}

export function createOpenVpnCaSigner(
  key: string | undefined,
  passphrase: string | undefined,
  caCertificate: string,
): OpenVpnCaSigner {
  try {
    const [pem, ...otherCertificates] = parseCertificateBundle(caCertificate.trim()) ?? [];
    if (!key || !pem || otherCertificates.length !== 0) {
      throw new Error("Expected one CA certificate and a private key");
    }
    const ca = new X509Certificate(pem);
    if (!ca.ca) throw new Error("Expected a CA certificate");
    const privateKey = createPrivateKey({ key, passphrase });
    if (!ca.checkPrivateKey(privateKey)) throw new Error("CA private key does not match");

    const algorithm = signingAlgorithm(privateKey);
    const { subject, keyIdentifier } = readCaIdentity(ca.raw);
    const issuer = ca.fingerprint256.replaceAll(":", "").toLowerCase();
    const caStart = ca.validFromDate.getTime();
    const caEnd = ca.validToDate.getTime();
    const extensions = clientExtensions(keyIdentifier);

    return {
      signClient({ commonName, publicKey, now, days = 365 }) {
        const notBefore = new Date(Math.floor(now.getTime() / 1000) * 1000);
        const notAfter = validityEnd(notBefore, days, caEnd);
        if (!(notBefore.getTime() >= caStart && notBefore < notAfter)) {
          throw new Error("OpenVPN CA certificate is outside its validity period");
        }

        const input = Buffer.from(publicKey);
        const clientKey = createPublicKey({ key: input, format: "der", type: "spki" });
        const spki = clientKey.export({ format: "der", type: "spki" });
        if (
          !spki.equals(input) ||
          (clientKey.asymmetricKeyType !== "ec" && clientKey.asymmetricKeyType !== "rsa")
        ) {
          throw new Error("Expected an EC or RSA public key in DER SPKI format");
        }

        const signed = signCertificate(
          {
            issuer: subject,
            subject: encodeName(commonName),
            notBefore,
            notAfter,
            publicKey: spki,
            extensions,
          },
          privateKey,
          algorithm,
        );
        return { ...signed, notAfter, issuer };
      },
    };
  } catch {
    throw new ConnectorSecretRejectedError(
      "OpenVPN CA requires a certificate with keyCertSign and a matching RSA, P-256 or P-384 private key",
    );
  }
}
