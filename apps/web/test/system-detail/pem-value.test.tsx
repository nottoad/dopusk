import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PemValue } from "../../src/features/settings/PemValue";
import { I18nProvider } from "../../src/lib/i18n";

// Fictional self-signed certificates. The private keys were discarded after signing.
// The fingerprints and the dates are the output of `openssl x509 -fingerprint -sha256 -dates`.
const CERTIFICATE = `
-----BEGIN CERTIFICATE-----
MIIDQTCCAimgAwIBAgIPByUpe3h7/bh6d4IwLT86MA0GCSqGSIb3DQEBCwUAMEMx
CzAJBgNVBAYTAk5MMRAwDgYDVQQKDAdFeGFtcGxlMSIwIAYDVQQDDBlkb3B1c2st
d29ya2VyLmV4YW1wbGUuY29tMB4XDTI2MDYwMTAwMDAwMFoXDTI4MDYwMTAwMDAw
MFowQzELMAkGA1UEBhMCTkwxEDAOBgNVBAoMB0V4YW1wbGUxIjAgBgNVBAMMGWRv
cHVzay13b3JrZXIuZXhhbXBsZS5jb20wggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAw
ggEKAoIBAQDlCYFnjO8xeWnRZrcafHby53oC1XUc1qNOCWH+Wku2M0sGDdzwEGLn
ew77Yt2SXxJvtf5h7oqyRupUJmzZHAYGK+B8bB08RFCGvQcSOcLbu9qyCLc8Jrha
KXB24BczVA+IfNar75Z5dv6gosycOEURRvDG7K/+osX7qaBNBB9/DkTxZvyYmLvD
Rnux6lZVCBMfNMSRYDJc3oKDpbUTsE7OQ8JKc/I+/iIMPH+EWViLoOacnPcU8EMp
srkf80DGIQ6JGypXDypdPEvigWLY1noHsOjWlqMNbpUdDixfJK4e+i2kjIe9U92t
GWFiqFRbunWiTkfw+rf1W16WSLOX9cnFAgMBAAGjMjAwMB0GA1UdDgQWBBTjglpR
Fm/PuUQ8qSvYYbkUI//65zAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUA
A4IBAQAbb7uxtR3cUW4bdS6DtwjfrCGlivU01TWnXlI0mCIV8qeX8O3MPi8WqI3a
YZr31zN1qSgbsXWHU5wGd4m2JG7jpLE0hEW1rS7GSMRmQTAZ9BCa4PaFDbjuFYXV
b6jt0PVOBZXPaPAYI0t+IQFc7o6Tb2EWWR7SuZ4ZaGeBoyvbyXDUZa28F+U9DG0I
TbpcyzNaYlvuV23iNBCSaa5r7Anz/1iZMH255pA4NvWrrfBhbgZ6skWpPHBpsBKg
RvaO3b6Tvcg+6VR6HfrlMOyEyYqYQSKg3RZhRYWFNpXLikanJmpB0sIUKQr8AReW
+SDtwyByevc55OIKKJCbQhblqksM
-----END CERTIFICATE-----
`;
const FINGERPRINT =
  "11:95:B8:15:A6:EB:98:16:72:7A:1C:02:FE:C2:4A:7E:12:A6:05:D3:2D:C2:19:69:04:71:9C:65:4A:C1:8D:83";
// `openssl req -x509 -x509v1` with `string_mask = default`: no version field, PrintableString
// names, a date before 2000 in UTCTime and a date from 2050 in GeneralizedTime.
const V1_CERTIFICATE = `
-----BEGIN CERTIFICATE-----
MIIBfjCCASQCDwdhuCoBu9xgX0Defpg46DAKBggqhkjOPQQDAjBDMQswCQYDVQQG
EwJOTDEQMA4GA1UEChMHRXhhbXBsZTEiMCAGA1UEAxMZbGVnYWN5LmNsaWVudC5l
eGFtcGxlLmNvbTAgFw05OTA2MDEwMDAwMDBaGA8yMDU1MDYwMTAwMDAwMFowQzEL
MAkGA1UEBhMCTkwxEDAOBgNVBAoTB0V4YW1wbGUxIjAgBgNVBAMTGWxlZ2FjeS5j
bGllbnQuZXhhbXBsZS5jb20wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATDmXzS
nCqDhkPSHQIpOEcIJggQPnSNReP81OBHB+71ee7ugq5+nrA4MA9qGeD5Cu5FIh4W
lDmF7S9LVpoAWJRcMAoGCCqGSM49BAMCA0gAMEUCIAEg8UeFHttq54FoxRsh1PXJ
je1oKBNtNT7yoN9sMkYtAiEAmaebasjYGJsnsYb1iiHxo4cUvFTgI36SWus9KkYd
Bxg=
-----END CERTIFICATE-----
`;
const V1_FINGERPRINT =
  "E0:DC:F7:30:F1:78:1E:4D:70:15:41:3E:19:80:83:00:3A:95:3A:9D:FD:A0:70:32:92:E7:C2:6E:5A:5A:D3:CA";
const FINGERPRINT_PATTERN = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/;
const PUBLIC_KEY =
  "-----BEGIN PUBLIC KEY-----\nMCwwDQYJKoZIhvcNAQEBBQADGwAwGAIRAOu7s1Fv8pY=\n-----END PUBLIC KEY-----\n";
const LABEL = "Worker certificate";

function renderValue(value: string) {
  const onCopy = vi.fn();
  const view = render(
    <I18nProvider initialLocale="en">
      <PemValue value={value} label={LABEL} downloadName="worker.pem" onCopy={onCopy} />
    </I18nProvider>,
  );
  return { onCopy, view };
}

function copyButton() {
  return screen.getByRole("button", { name: `Copy ${LABEL}` });
}

// Rewrites every run of the fixture with another of the same length.
function certificateWith(from: string, to: string): string {
  const der = Uint8Array.from(atob(CERTIFICATE.replace(/-----[A-Z ]+-----|\s/g, "")), (char) =>
    char.charCodeAt(0),
  );
  const run = [...from].map((char) => char.charCodeAt(0));
  let found = false;
  for (let index = 0; index <= der.length - run.length; index += 1) {
    if (!run.every((byte, offset) => byte === der[index + offset])) continue;
    found = true;
    [...to].forEach((char, offset) => {
      der[index + offset] = char.charCodeAt(0);
    });
  }
  if (!found) throw new Error("The run is missing from the fixture");
  return `-----BEGIN CERTIFICATE-----\n${btoa(String.fromCharCode(...der))}\n-----END CERTIFICATE-----\n`;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PemValue", () => {
  it("shows a certificate as a summary and keeps its text collapsed", async () => {
    const { onCopy, view } = renderValue(CERTIFICATE);

    expect(await screen.findByText(FINGERPRINT)).toBeTruthy();
    expect(screen.getByText("dopusk-worker.example.com")).toBeTruthy();
    expect(screen.getByText("Valid from 01/06/2026 to 01/06/2028")).toBeTruthy();

    const details = view.container.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("summary")?.textContent).toBe("Certificate text");
    expect(details?.querySelector("pre")?.textContent).toBe(CERTIFICATE);

    fireEvent.click(copyButton());
    expect(onCopy).toHaveBeenCalledWith(CERTIFICATE);

    let downloadedName = "";
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test-certificate");
    const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloadedName = this.download;
    });
    fireEvent.click(screen.getByRole("button", { name: `Download ${LABEL}` }));
    expect(downloadedName).toBe("worker.pem");
    expect(revokeUrl).toHaveBeenCalledWith("blob:test-certificate");
    const file = createUrl.mock.calls[0]?.[0];
    if (!(file instanceof Blob)) throw new Error("The .pem file was not created");
    expect(await file.text()).toBe(`${CERTIFICATE}\n`);
  });

  it("lists every certificate of a bundle", async () => {
    renderValue(CERTIFICATE + CERTIFICATE);

    expect(await screen.findAllByText(FINGERPRINT)).toHaveLength(2);
    expect(screen.getAllByText("Valid from 01/06/2026 to 01/06/2028")).toHaveLength(2);
  });

  it("reads a v1 certificate with PrintableString names and dates before 2000 and from 2050", async () => {
    renderValue(V1_CERTIFICATE);

    expect(await screen.findByText(V1_FINGERPRINT)).toBeTruthy();
    expect(screen.getByText("legacy.client.example.com")).toBeTruthy();
    expect(screen.getByText("Valid from 01/06/1999 to 01/06/2055")).toBeTruthy();
  });

  it("joins the subject attributes when there is no common name", async () => {
    // The common name OID (bytes 55 04 03) becomes the serial number OID (bytes 55 04 04).
    renderValue(
      certificateWith(String.fromCharCode(0x55, 0x04, 0x03), String.fromCharCode(0x55, 0x04, 0x04)),
    );

    expect(await screen.findByText("NL, Example, dopusk-worker.example.com")).toBeTruthy();
    expect(await screen.findByText(FINGERPRINT_PATTERN)).toBeTruthy();
  });

  it("reads a date before 1950 and refuses an impossible one", async () => {
    const { view } = renderValue(certificateWith("260601000000Z", "550601000000Z"));
    expect(await screen.findByText("Valid from 01/06/1955 to 01/06/2028")).toBeTruthy();
    view.unmount();

    renderValue(certificateWith("260601000000Z", "260231000000Z"));
    expect(screen.queryByRole("button", { name: `Download ${LABEL}` })).toBeNull();
    expect(screen.getByText("Full text")).toBeTruthy();
  });

  it("drops the fingerprint of the previous value while the new one is hashed", async () => {
    const { view } = renderValue(CERTIFICATE);
    await screen.findByText(FINGERPRINT);
    vi.stubGlobal("crypto", {
      subtle: { digest: () => new Promise<ArrayBuffer>(() => undefined) },
    });

    view.rerender(
      <I18nProvider initialLocale="en">
        <PemValue value={V1_CERTIFICATE} label={LABEL} downloadName="worker.pem" onCopy={vi.fn()} />
      </I18nProvider>,
    );

    expect(screen.getByText("legacy.client.example.com")).toBeTruthy();
    expect(screen.queryByText(FINGERPRINT)).toBeNull();
  });

  it("omits the fingerprint where the browser has no SubtleCrypto", async () => {
    vi.stubGlobal("crypto", {});

    renderValue(CERTIFICATE);

    expect(await screen.findByText("dopusk-worker.example.com")).toBeTruthy();
    expect(screen.getByText("Valid from 01/06/2026 to 01/06/2028")).toBeTruthy();
    expect(screen.queryByText(FINGERPRINT_PATTERN)).toBeNull();
    expect(screen.getByRole("button", { name: `Download ${LABEL}` })).toBeTruthy();
  });

  it.each([
    ["PEM that is not a certificate", PUBLIC_KEY, "PUBLIC KEY"],
    [
      "another kind of PEM block before the certificate",
      PUBLIC_KEY + CERTIFICATE,
      "PUBLIC KEY, CERTIFICATE",
    ],
    [
      "another kind of PEM block after the certificate",
      CERTIFICATE + PUBLIC_KEY,
      "CERTIFICATE, PUBLIC KEY",
    ],
    [
      "a certificate block that is not base64",
      "-----BEGIN CERTIFICATE-----\nnot base64!\n-----END CERTIFICATE-----\n",
      "CERTIFICATE",
    ],
    [
      "a certificate block with characters outside base64",
      "-----BEGIN CERTIFICATE-----\nAAAA****\n-----END CERTIFICATE-----\n",
      "CERTIFICATE",
    ],
    [
      "a certificate block that is not DER",
      "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
      "CERTIFICATE",
    ],
    [
      "a certificate block with trailing bytes",
      CERTIFICATE.replace("-----END CERTIFICATE-----", "AAAA\n-----END CERTIFICATE-----"),
      "CERTIFICATE",
    ],
    [
      "a certificate block without its end",
      CERTIFICATE.slice(0, CERTIFICATE.indexOf("-----END")),
      "CERTIFICATE",
    ],
    [
      "a bundle with a truncated second certificate",
      CERTIFICATE + CERTIFICATE.slice(0, CERTIFICATE.indexOf("-----END")),
      "CERTIFICATE",
    ],
    [
      "a bundle with a second block that is not DER",
      `${CERTIFICATE}-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n`,
      "CERTIFICATE",
    ],
  ])("keeps %s collapsed with Copy", (_case, value, kind) => {
    let rendered: ReturnType<typeof renderValue> | undefined;
    expect(() => {
      rendered = renderValue(value);
    }).not.toThrow();
    if (!rendered) throw new Error("The value was not rendered");
    const { onCopy, view } = rendered;

    expect(screen.queryByText(FINGERPRINT)).toBeNull();
    expect(screen.queryByRole("button", { name: `Download ${LABEL}` })).toBeNull();
    expect(view.container.querySelector(".pem-kind")?.textContent).toBe(kind);
    const details = view.container.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("summary")?.textContent).toBe("Full text");
    expect(details?.querySelector("pre")?.textContent).toBe(value);

    fireEvent.click(copyButton());
    expect(onCopy).toHaveBeenCalledWith(value);
  });
});
