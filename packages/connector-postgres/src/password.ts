const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function generatePassword(): string {
  let password = "";
  while (password.length < 32) {
    const bytes = crypto.getRandomValues(new Uint8Array(64));
    for (const byte of bytes) {
      if (byte >= 248) continue;
      password += ALPHABET[byte % ALPHABET.length];
      if (password.length === 32) break;
    }
  }
  return password;
}
