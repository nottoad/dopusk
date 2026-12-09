import { formatUtcDate } from "@dopusk/i18n";
import { Button } from "@dopusk/ui";
import { Fragment, useEffect, useMemo, useState } from "react";
import { useI18n } from "../../lib/i18n";

const ARMOR_RE = /-----BEGIN ([^-]+)-----/g;
const BEGIN_CERTIFICATE = "-----BEGIN CERTIFICATE-----";
const END_CERTIFICATE = "-----END CERTIFICATE-----";
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const COMMON_NAME_OID = [0x55, 0x04, 0x03];
const UTC_TIME_RE = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/;
const GENERAL_TIME_RE = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:[.,]\d+)?Z$/;

const utf8 = new TextDecoder();
const latin1 = new TextDecoder("latin1");
const utf16be = new TextDecoder("utf-16be");

interface DerValue {
  tag: number;
  content: Uint8Array<ArrayBuffer>;
  end: number;
}

interface PemCertificate {
  subject: string;
  notBefore: number;
  notAfter: number;
  der: Uint8Array<ArrayBuffer>;
}

export function isPem(value: string): boolean {
  return value.includes("-----BEGIN ");
}

function readDer(bytes: Uint8Array<ArrayBuffer>, start: number): DerValue | null {
  const tag = bytes[start];
  const size = bytes[start + 1];
  if (tag === undefined || size === undefined || (tag & 0x1f) === 0x1f) return null;
  let length = size;
  let offset = start + 2;
  if (size & 0x80) {
    const octets = size & 0x7f;
    if (octets === 0 || octets > 4 || offset + octets > bytes.length) return null;
    length = 0;
    for (let index = 0; index < octets; index += 1) {
      length = length * 0x100 + (bytes[offset + index] ?? 0);
    }
    if (length < 0x80) return null;
    offset += octets;
  }
  const end = offset + length;
  return end <= bytes.length ? { tag, content: bytes.subarray(offset, end), end } : null;
}

function readChildren(bytes: Uint8Array<ArrayBuffer>): DerValue[] | null {
  const values: DerValue[] = [];
  for (let offset = 0; offset < bytes.length; ) {
    const value = readDer(bytes, offset);
    if (!value) return null;
    values.push(value);
    offset = value.end;
  }
  return values;
}

// X.509 attribute strings: UTF8String, PrintableString, TeletexString, IA5String,
// VisibleString, GeneralString and BMPString.
function readText(value: DerValue): string | null {
  switch (value.tag) {
    case 0x0c:
      return utf8.decode(value.content);
    case 0x13:
    case 0x14:
    case 0x16:
    case 0x1a:
    case 0x1b:
      return latin1.decode(value.content);
    case 0x1e:
      return utf16be.decode(value.content);
    default:
      return null;
  }
}

function readSubject(name: DerValue): string {
  const commonNames: string[] = [];
  const values: string[] = [];
  for (const rdn of readChildren(name.content) ?? []) {
    if (rdn.tag !== 0x31) continue;
    for (const attribute of readChildren(rdn.content) ?? []) {
      const fields = attribute.tag === 0x30 ? readChildren(attribute.content) : null;
      const type = fields?.[0];
      const text = fields?.[1] ? readText(fields[1]) : null;
      if (type?.tag !== 0x06 || text === null) continue;
      const clean = text.trim();
      if (!clean) continue;
      values.push(clean);
      if (
        type.content.length === COMMON_NAME_OID.length &&
        type.content.every((byte, index) => byte === COMMON_NAME_OID[index])
      ) {
        commonNames.push(clean);
      }
    }
  }
  return commonNames[0] ?? values.join(", ");
}

function readTime(value: DerValue | undefined): number | null {
  const text = value ? latin1.decode(value.content) : "";
  const match =
    value?.tag === 0x17
      ? UTC_TIME_RE.exec(text)
      : value?.tag === 0x18
        ? GENERAL_TIME_RE.exec(text)
        : null;
  if (!match || !value) return null;
  const [years = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = match
    .slice(1)
    .map(Number);
  const year = value.tag === 0x18 ? years : years + (years < 50 ? 2000 : 1900);
  const time = Date.UTC(year, month - 1, day, hour, minute, second);
  const date = new Date(time);
  // Date.UTC carries an impossible date over into the next month instead of rejecting it.
  const exact =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
  return exact ? time : null;
}

function parseCertificate(block: string): PemCertificate | null {
  const base64 = block.slice(BEGIN_CERTIFICATE.length, -END_CERTIFICATE.length).replace(/\s/g, "");
  if (base64.length % 4 !== 0 || !BASE64_RE.test(base64)) return null;
  const der = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const certificate = readDer(der, 0);
  if (certificate?.tag !== 0x30 || certificate.end !== der.length) return null;
  const tbs = readDer(certificate.content, 0);
  if (tbs?.tag !== 0x30) return null;
  const fields = readChildren(tbs.content);
  // The first field is the [0] version only in v3 certificates.
  const [serial, signature, issuer, validity, subject] =
    fields?.[0]?.tag === 0xa0 ? fields.slice(1) : (fields ?? []);
  if (
    serial?.tag !== 0x02 ||
    signature?.tag !== 0x30 ||
    issuer?.tag !== 0x30 ||
    validity?.tag !== 0x30 ||
    subject?.tag !== 0x30
  ) {
    return null;
  }
  const times = readChildren(validity.content);
  const notBefore = readTime(times?.[0]);
  const notAfter = readTime(times?.[1]);
  if (times?.length !== 2 || notBefore === null || notAfter === null) return null;
  return { subject: readSubject(subject), notBefore, notAfter, der };
}

function parseCertificates(value: string): PemCertificate[] | null {
  const certificates: PemCertificate[] = [];
  let offset = 0;
  let start = value.indexOf(BEGIN_CERTIFICATE);
  while (start !== -1) {
    const end = value.indexOf(END_CERTIFICATE, start);
    // Armor outside the blocks or a block without its end leaves nothing to summarize.
    if (end === -1 || value.slice(offset, start).includes("-----")) return null;
    const certificate = parseCertificate(value.slice(start, end + END_CERTIFICATE.length));
    if (!certificate) return null;
    certificates.push(certificate);
    offset = end + END_CERTIFICATE.length;
    start = value.indexOf(BEGIN_CERTIFICATE, offset);
  }
  return certificates.length > 0 && !value.slice(offset).includes("-----") ? certificates : null;
}

async function readFingerprints(certificates: PemCertificate[]): Promise<string[]> {
  const digests = await Promise.all(
    certificates.map(({ der }) => crypto.subtle.digest("SHA-256", der)),
  );
  return digests.map((digest) =>
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
      .join(":")
      .toUpperCase(),
  );
}

function downloadPem(value: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([`${value}\n`], { type: "application/x-pem-file" }));
  const link = document.createElement("a");
  try {
    link.href = url;
    link.download = fileName;
    link.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}

// A soft break after every pair keeps the digest from cutting a byte in half when it wraps.
function wrapFingerprint(fingerprint: string) {
  const pairs = fingerprint.split(":");
  return pairs.map((pair, index) => (
    <Fragment key={index}>
      {pair}
      {index < pairs.length - 1 ? (
        <>
          {":"}
          <wbr />
        </>
      ) : null}
    </Fragment>
  ));
}

export interface PemValueProps {
  value: string;
  label: string;
  downloadName: string;
  onCopy: (value: string) => void;
}

function CertificateValue({
  value,
  label,
  downloadName,
  onCopy,
  certificates,
}: PemValueProps & { certificates: PemCertificate[] }) {
  const { t, locale } = useI18n();
  const [fingerprints, setFingerprints] = useState<string[]>([]);
  useEffect(() => {
    let current = true;
    // SubtleCrypto is missing outside secure contexts; the rest of the summary still helps.
    readFingerprints(certificates).then(
      (digests) => {
        if (current) setFingerprints(digests);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [certificates]);

  return (
    <div className="pem">
      {certificates.map((certificate, index) => {
        const fingerprint = fingerprints[index];
        return (
          <div className="pem-cert" key={index}>
            {certificate.subject ? (
              <span className="pem-subject">{certificate.subject}</span>
            ) : null}
            {fingerprint ? (
              <span className="pem-line">
                <span className="pem-name">{t("systemDetail.connection.pem.fingerprint")}</span>
                <span className="pem-digest">{wrapFingerprint(fingerprint)}</span>
              </span>
            ) : null}
            <span className="pem-line">
              {t("systemDetail.connection.pem.valid", {
                from: formatUtcDate(certificate.notBefore, locale),
                to: formatUtcDate(certificate.notAfter, locale),
              })}
            </span>
          </div>
        );
      })}
      <div className="pem-actions">
        <Button
          variant="tertiary"
          size="sm"
          aria-label={t("systemDetail.connection.copyAria", { label })}
          onClick={() => onCopy(value)}
        >
          {t("systemDetail.connection.copy")}
        </Button>
        <Button
          variant="tertiary"
          size="sm"
          aria-label={t("systemDetail.connection.downloadAria", { label })}
          onClick={() => downloadPem(value, downloadName)}
        >
          {t("systemDetail.connection.download")}
        </Button>
      </div>
      <details className="pem-text">
        <summary>{t("systemDetail.connection.pem.certificateText")}</summary>
        <pre>{value}</pre>
      </details>
    </div>
  );
}

function UnparsedValue({ value, label, onCopy }: PemValueProps) {
  const { t } = useI18n();
  const kinds = [...new Set([...value.matchAll(ARMOR_RE)].map(([, kind]) => kind))].join(", ");
  return (
    <div className="pem">
      <span className="row gap-ui-8">
        <span className="pem-kind min-w-0 flex-1">{kinds}</span>
        <Button
          variant="tertiary"
          size="sm"
          aria-label={t("systemDetail.connection.copyAria", { label })}
          onClick={() => onCopy(value)}
        >
          {t("systemDetail.connection.copy")}
        </Button>
      </span>
      <details className="pem-text">
        <summary>{t("systemDetail.connection.pem.fullText")}</summary>
        <pre>{value}</pre>
      </details>
    </div>
  );
}

export function PemValue(props: PemValueProps) {
  const { value } = props;
  const certificates = useMemo(() => parseCertificates(value), [value]);
  return certificates ? (
    <CertificateValue key={value} {...props} certificates={certificates} />
  ) : (
    <UnparsedValue {...props} />
  );
}
