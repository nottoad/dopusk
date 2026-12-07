const beginMarker = "-----BEGIN CERTIFICATE-----";
const endMarker = "-----END CERTIFICATE-----";
const certificateBody = /^\s[A-Za-z0-9+/=\s]+$/;
const whitespace = /\s/;

export function parseCertificateBundle(bundle: string): string[] | undefined {
  const certificates: string[] = [];
  let start = 0;
  while (bundle.startsWith(beginMarker, start)) {
    const bodyStart = start + beginMarker.length;
    const bodyEnd = bundle.indexOf(endMarker, bodyStart);
    if (bodyEnd === -1 || !certificateBody.test(bundle.slice(bodyStart, bodyEnd))) {
      return undefined;
    }
    const certificateEnd = bodyEnd + endMarker.length;
    certificates.push(bundle.slice(start, certificateEnd));
    start = certificateEnd;
    while (whitespace.test(bundle.charAt(start))) start += 1;
  }
  return start === bundle.length && certificates.length > 0 ? certificates : undefined;
}
