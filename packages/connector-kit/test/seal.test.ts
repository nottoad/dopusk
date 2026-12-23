import { afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import {
  ML_KEM_CIPHERTEXT_BYTES,
  type MlKemDecapsulator,
  openForRecipient,
  SEAL_VERSION,
  type SealedRecipient,
  sealForRecipient,
} from "../src";

const label = "dopusk/test/v1";
const fields = ["1", "2"];
const plaintext = "fictional-secret";

type KemSubtleCrypto = SubtleCrypto & {
  generateKey(
    algorithm: "ML-KEM-768",
    extractable: false,
    usages: ["decapsulateBits"],
  ): Promise<CryptoKeyPair>;
  exportKey(format: "raw-public", key: CryptoKey): Promise<ArrayBuffer>;
  encapsulateBits(
    algorithm: "ML-KEM-768",
    key: CryptoKey,
  ): Promise<{ sharedKey: ArrayBuffer; ciphertext: ArrayBuffer }>;
  decapsulateBits(
    algorithm: "ML-KEM-768",
    key: CryptoKey,
    ciphertext: Uint8Array<ArrayBuffer>,
  ): Promise<ArrayBuffer>;
};

const subtle = crypto.subtle as KemSubtleCrypto;

async function createRecipient() {
  const mlKem = await subtle.generateKey("ML-KEM-768", false, ["decapsulateBits"]);
  const x25519 = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  const mlKemPublicKey = await subtle.exportKey("raw-public", mlKem.publicKey);
  const x25519PublicKey = await crypto.subtle.exportKey("raw", x25519.publicKey);
  const publicKey = new Uint8Array(mlKemPublicKey.byteLength + x25519PublicKey.byteLength);
  publicKey.set(new Uint8Array(mlKemPublicKey));
  publicKey.set(new Uint8Array(x25519PublicKey), mlKemPublicKey.byteLength);
  return { publicKey, mlKemPrivateKey: mlKem.privateKey, x25519PrivateKey: x25519.privateKey };
}

function isZeroed(bytes: ArrayBuffer | Uint8Array): boolean {
  return new Uint8Array(bytes).every((byte) => byte === 0);
}

function flipByte(sealed: Uint8Array, index: number): Uint8Array {
  const altered = Uint8Array.from(sealed);
  altered[index] = (altered[index] ?? 0) ^ 1;
  return altered;
}

// Records the X25519 shared secrets and the HKDF input that openForRecipient works with.
function observeSecrets({ failHkdfImport = false } = {}) {
  const x25519Secrets: ArrayBuffer[] = [];
  const hkdfInputs: Uint8Array[] = [];
  const deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
  spyOn(crypto.subtle, "deriveBits").mockImplementation(async (...args) => {
    const bits = await deriveBits(...args);
    x25519Secrets.push(bits);
    return bits;
  });
  const importKey = crypto.subtle.importKey.bind(crypto.subtle) as (
    ...args: unknown[]
  ) => Promise<CryptoKey>;
  spyOn(crypto.subtle, "importKey").mockImplementation(((...args: unknown[]) => {
    if (args[2] !== "HKDF") return importKey(...args);
    hkdfInputs.push(args[1] as Uint8Array);
    return failHkdfImport ? Promise.reject(new Error("injected failure")) : importKey(...args);
  }) as typeof crypto.subtle.importKey);
  return { x25519Secrets, hkdfInputs };
}

describe("sealForRecipient", () => {
  afterEach(() => {
    mock.restore();
  });

  it("zeroes the ML-KEM shared secret when deriveBits fails", async () => {
    const { publicKey } = await createRecipient();
    const encapsulateBits = subtle.encapsulateBits.bind(subtle);
    const returned: ArrayBuffer[] = [];
    spyOn(subtle, "encapsulateBits").mockImplementation(async (...args) => {
      const result = await encapsulateBits(...args);
      expect(isZeroed(result.sharedKey)).toBe(false);
      returned.push(result.sharedKey);
      return result;
    });
    spyOn(crypto.subtle, "deriveBits").mockRejectedValue(new Error("injected failure"));

    await expect(sealForRecipient(plaintext, publicKey, label, fields)).rejects.toThrow(
      "injected failure",
    );
    expect(returned.map((shared) => shared.byteLength)).toEqual([32]);
    expect(returned.every(isZeroed)).toBe(true);
  });
});

describe("openForRecipient", () => {
  let recipient: Awaited<ReturnType<typeof createRecipient>>;
  let other: Awaited<ReturnType<typeof createRecipient>>;
  let sealed: Uint8Array<ArrayBuffer>;

  beforeAll(async () => {
    recipient = await createRecipient();
    other = await createRecipient();
    sealed = await sealForRecipient(plaintext, recipient.publicKey, label, fields);
  });

  afterEach(() => {
    mock.restore();
  });

  // Decapsulates with WebCrypto and keeps every buffer it hands out.
  function withDecapsulator(privateKey = recipient.mlKemPrivateKey) {
    const handedOut: Uint8Array<ArrayBuffer>[] = [];
    const decapsulate: MlKemDecapsulator = async (ciphertext) => {
      expect(ciphertext.length).toBe(ML_KEM_CIPHERTEXT_BYTES);
      const shared = new Uint8Array(
        await subtle.decapsulateBits("ML-KEM-768", privateKey, ciphertext),
      );
      expect(isZeroed(shared)).toBe(false);
      handedOut.push(shared);
      return shared;
    };
    const callbackRecipient: SealedRecipient = { ...recipient, mlKemPrivateKey: decapsulate };
    return { recipient: callbackRecipient, handedOut };
  }

  it("opens a version 2 envelope with a decapsulator and zeroes every shared secret", async () => {
    const callback = withDecapsulator();
    const { x25519Secrets, hkdfInputs } = observeSecrets();

    expect(sealed[0]).toBe(SEAL_VERSION);
    expect(SEAL_VERSION).toBe(0x02);
    expect(await openForRecipient(sealed, callback.recipient, label, fields)).toBe(plaintext);
    expect(callback.handedOut).toHaveLength(1);
    expect(x25519Secrets).toHaveLength(1);
    expect(hkdfInputs).toHaveLength(1);
    expect([...callback.handedOut, ...x25519Secrets, ...hkdfInputs].every(isZeroed)).toBe(true);
  });

  it("zeroes a shared secret handed out as an ArrayBuffer", async () => {
    let handedOut: ArrayBuffer | undefined;
    const decapsulate: MlKemDecapsulator = async (ciphertext) => {
      handedOut = await subtle.decapsulateBits("ML-KEM-768", recipient.mlKemPrivateKey, ciphertext);
      return handedOut;
    };

    const opened = await openForRecipient(
      sealed,
      { ...recipient, mlKemPrivateKey: decapsulate },
      label,
      fields,
    );
    expect(opened).toBe(plaintext);
    expect(handedOut?.byteLength).toBe(32);
    expect(isZeroed(handedOut ?? new ArrayBuffer(0))).toBe(true);
  });

  it("zeroes the shared secret returned by the native decapsulation", async () => {
    const decapsulateBits = subtle.decapsulateBits.bind(subtle);
    const returned: ArrayBuffer[] = [];
    spyOn(subtle, "decapsulateBits").mockImplementation(async (...args) => {
      const shared = await decapsulateBits(...args);
      returned.push(shared);
      return shared;
    });

    expect(await openForRecipient(sealed, recipient, label, fields)).toBe(plaintext);
    expect(returned).toHaveLength(1);
    expect(returned.every(isZeroed)).toBe(true);
  });

  for (const length of [31, 33]) {
    it(`rejects a ${length}-byte shared secret and zeroes it`, async () => {
      const shared = new Uint8Array(length).fill(7);
      const { x25519Secrets } = observeSecrets();

      await expect(
        openForRecipient(sealed, { ...recipient, mlKemPrivateKey: () => shared }, label, fields),
      ).rejects.toThrow("Invalid ML-KEM shared secret length");
      expect(x25519Secrets).toHaveLength(0);
      expect(isZeroed(shared)).toBe(true);
    });
  }

  for (const step of ["deriveBits", "importKey", "digest", "deriveKey", "decrypt"] as const) {
    it(`zeroes the shared secrets when ${step} fails`, async () => {
      const callback = withDecapsulator();
      const { x25519Secrets, hkdfInputs } = observeSecrets({
        failHkdfImport: step === "importKey",
      });
      if (step !== "importKey") {
        spyOn(crypto.subtle, step).mockRejectedValue(new Error("injected failure"));
      }

      await expect(openForRecipient(sealed, callback.recipient, label, fields)).rejects.toThrow(
        "injected failure",
      );
      expect(callback.handedOut).toHaveLength(1);
      expect([...callback.handedOut, ...x25519Secrets, ...hkdfInputs].every(isZeroed)).toBe(true);
    });
  }

  for (const [name, altered] of [
    ["a changed ML-KEM ciphertext byte", () => flipByte(sealed, 1)],
    ["a changed authentication tag byte", () => flipByte(sealed, sealed.length - 1)],
  ] as const) {
    it(`rejects ${name} with either kind of ML-KEM key`, async () => {
      const callback = withDecapsulator();

      await expect(openForRecipient(altered(), recipient, label, fields)).rejects.toThrow();
      await expect(
        openForRecipient(altered(), callback.recipient, label, fields),
      ).rejects.toThrow();
      expect(callback.handedOut).toHaveLength(1);
      expect(callback.handedOut.every(isZeroed)).toBe(true);
    });
  }

  it("rejects the key of another recipient", async () => {
    const callback = withDecapsulator(other.mlKemPrivateKey);

    await expect(openForRecipient(sealed, callback.recipient, label, fields)).rejects.toThrow();
    expect(callback.handedOut.every(isZeroed)).toBe(true);
  });

  it("rejects another context", async () => {
    const callback = withDecapsulator();

    await expect(openForRecipient(sealed, callback.recipient, label, ["1", "3"])).rejects.toThrow();
    expect(callback.handedOut.every(isZeroed)).toBe(true);
  });

  it("rejects a truncated ciphertext or another version before decapsulating", async () => {
    const callback = withDecapsulator();

    await expect(
      openForRecipient(
        sealed.subarray(0, ML_KEM_CIPHERTEXT_BYTES),
        callback.recipient,
        label,
        fields,
      ),
    ).rejects.toThrow("Truncated seal");
    for (const version of [0x01, 0x03]) {
      const altered = sealed.slice();
      altered[0] = version;
      await expect(openForRecipient(altered, callback.recipient, label, fields)).rejects.toThrow(
        "Unsupported seal version",
      );
    }
    expect(callback.handedOut).toHaveLength(0);
  });
});
