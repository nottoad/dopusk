export function normalizeEmail(email: string): string {
  // The second NFC composes pairs that only have a precomposed form in lowercase (T + U+0308).
  return email.normalize("NFC").trim().toLowerCase().normalize("NFC");
}
