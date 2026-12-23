import { webcrypto } from "node:crypto";
import {
  ML_KEM_CIPHERTEXT_BYTES,
  openForRecipient,
  openServiceCredential,
  SEAL_VERSION,
  sealForRecipient,
  sealServiceCredential,
} from "@dopusk/connector-kit";
import {
  openProfile,
  sealProfile,
  VPN_PRIVATE_KEY_PLACEHOLDER,
} from "@dopusk/connector-vpn/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let libraryLoads = 0;
let secretKeys: Uint8Array[] = [];

beforeEach(() => {
  libraryLoads = 0;
  secretKeys = [];
  vi.resetModules();
  vi.doMock("@noble/post-quantum/ml-kem.js", async (importOriginal) => {
    libraryLoads++;
    const { ml_kem768 } = await importOriginal<typeof import("@noble/post-quantum/ml-kem.js")>();
    return {
      ml_kem768: {
        ...ml_kem768,
        keygen: () => {
          const pair = ml_kem768.keygen();
          secretKeys.push(pair.secretKey);
          return pair;
        },
      },
    };
  });
  vi.stubGlobal("crypto", webcrypto);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const loadKeys = () => import("../src/lib/recipientKeys");

// Node's WebCrypto with chosen methods hidden and chosen key algorithms refused.
function browserCrypto({
  without = [],
  refuses = [],
  refusesImport = [],
}: {
  without?: string[];
  refuses?: string[];
  refusesImport?: string[];
}) {
  const subtle = new Proxy(webcrypto.subtle, {
    get(target, name) {
      if (typeof name !== "string" || without.includes(name)) return undefined;
      const method = Reflect.get(target, name).bind(target);
      if (name !== "generateKey" && name !== "importKey") return method;
      return (...args: unknown[]) => {
        const algorithm = name === "generateKey" ? args[0] : args[2];
        const refused = name === "generateKey" ? refuses : refusesImport;
        return typeof algorithm === "string" && refused.includes(algorithm)
          ? Promise.reject(new DOMException("Unsupported", "NotSupportedError"))
          : method(...args);
      };
    },
  });
  return { subtle, getRandomValues: webcrypto.getRandomValues.bind(webcrypto) };
}

const noKemMethods = browserCrypto({ without: ["encapsulateBits", "decapsulateBits"] });
const noMlKemKeys = browserCrypto({ refuses: ["ML-KEM-768"] });
const noMlKemImport = browserCrypto({ refusesImport: ["ML-KEM-768"] });
const webKits = [
  ["WebCrypto has no ML-KEM methods", noKemMethods],
  ["ML-KEM key generation is refused", noMlKemKeys],
] as const;

const isZeroed = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);

const databaseContext = ["81", "42", "91", "7"];
const credentialContext = {
  credentialId: "81",
  grantId: "42",
  taskId: "91",
  ownerPersonId: "7",
};
const vpnContext = {
  deviceId: "445",
  grantId: "1002",
  taskId: "423",
  personId: "7",
  deviceKeyFingerprint: "ab".repeat(32),
};

describe("supportsSealedPickup", () => {
  it.each([
    ["crypto", undefined],
    ["crypto.subtle", { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) }],
    ["getRandomValues", { subtle: webcrypto.subtle }],
    ["a WebCrypto method it needs", browserCrypto({ without: ["deriveKey"] })],
    ["ML-KEM and X25519", browserCrypto({ refuses: ["ML-KEM-768", "X25519"] })],
    ["X25519 next to a native ML-KEM", browserCrypto({ refuses: ["X25519"] })],
  ])("is false without %s", async (_missing, crypto) => {
    const { supportsSealedPickup } = await loadKeys();
    vi.stubGlobal("crypto", crypto);

    await expect(supportsSealedPickup()).resolves.toBe(false);
    expect(libraryLoads).toBe(0);
  });

  it.each([
    ["ML-KEM is native", webcrypto] as const,
    ...webKits,
    ["ML-KEM public key import is refused", noMlKemImport] as const,
  ])("is true when %s, without loading the library", async (_case, crypto) => {
    const { supportsSealedPickup } = await loadKeys();
    vi.stubGlobal("crypto", crypto);

    await expect(supportsSealedPickup()).resolves.toBe(true);
    expect(libraryLoads).toBe(0);
  });

  it.each([
    [true, "ML-KEM is native", webcrypto],
    [false, "WebCrypto has no ML-KEM methods", noKemMethods],
    [false, "WebCrypto cannot encapsulate", browserCrypto({ without: ["encapsulateBits"] })],
    [false, "WebCrypto cannot decapsulate", browserCrypto({ without: ["decapsulateBits"] })],
    [false, "ML-KEM key generation is refused", noMlKemKeys],
    [false, "ML-KEM public key import is refused", noMlKemImport],
  ] as const)("is %s in the demo build when %s", async (expected, _case, crypto) => {
    const { supportsSealedPickup } = await loadKeys();
    vi.stubEnv("MODE", "demo");
    vi.stubGlobal("crypto", crypto);

    await expect(supportsSealedPickup()).resolves.toBe(expected);
    expect(libraryLoads).toBe(0);
  });
});

describe("createRecipientKeyPair with native ML-KEM", () => {
  it("opens a server seal without loading the library, and dispose() does nothing", async () => {
    const { createRecipientKeyPair } = await loadKeys();
    const pair = await createRecipientKeyPair();
    const sealed = await sealForRecipient(
      "fictional-password",
      pair.recipient.publicKey,
      "dopusk/database-password/v1",
      databaseContext,
    );
    pair.dispose();

    expect(typeof pair.recipient.mlKemPrivateKey).not.toBe("function");
    await expect(
      openForRecipient(sealed, pair.recipient, "dopusk/database-password/v1", databaseContext),
    ).resolves.toBe("fictional-password");
    expect(libraryLoads).toBe(0);
  });
});

describe.each(webKits)("createRecipientKeyPair when %s", (_case, webKit) => {
  async function createInWebKit() {
    const { createRecipientKeyPair } = await loadKeys();
    vi.stubGlobal("crypto", webKit);
    const pair = await createRecipientKeyPair();
    // The server seals with its own WebCrypto.
    vi.stubGlobal("crypto", webcrypto);
    return pair;
  }

  async function sealPassword(publicKey: Uint8Array) {
    return sealForRecipient(
      "fictional-password",
      publicKey,
      "dopusk/database-password/v1",
      databaseContext,
    );
  }

  it("opens the three server seals with the lazily loaded library", async () => {
    const template = `PrivateKey = ${VPN_PRIVATE_KEY_PLACEHOLDER}`;
    const password = await createInWebKit();
    const token = await createInWebKit();
    const profile = await createInWebKit();
    const sealedPassword = await sealPassword(password.recipient.publicKey);
    const sealedToken = await sealServiceCredential(
      "fictional-token",
      token.recipient.publicKey,
      credentialContext,
    );
    const sealedProfile = await sealProfile(template, profile.recipient.publicKey, vpnContext);
    vi.stubGlobal("crypto", webKit);

    expect(libraryLoads).toBe(1);
    expect(Buffer.from(password.recipientKey, "base64url")).toHaveLength(1216);
    expect(sealedPassword[0]).toBe(SEAL_VERSION);
    await expect(
      openForRecipient(
        sealedPassword,
        password.recipient,
        "dopusk/database-password/v1",
        databaseContext,
      ),
    ).resolves.toBe("fictional-password");
    await expect(
      openServiceCredential(sealedToken, token.recipient, credentialContext),
    ).resolves.toBe("fictional-token");
    await expect(openProfile(sealedProfile, profile.recipient, vpnContext)).resolves.toBe(template);
    expect(secretKeys).toHaveLength(3);
    expect(secretKeys.every(isZeroed)).toBe(true);
  });

  it("decapsulates once and then refuses the zeroed key", async () => {
    const pair = await createInWebKit();
    const sealed = await sealPassword(pair.recipient.publicKey);
    vi.stubGlobal("crypto", webKit);
    const open = () =>
      openForRecipient(sealed, pair.recipient, "dopusk/database-password/v1", databaseContext);
    expect(secretKeys.some(isZeroed)).toBe(false);

    await expect(open()).resolves.toBe("fictional-password");
    expect(secretKeys.every(isZeroed)).toBe(true);
    await expect(open()).rejects.toThrow("Recipient key has already been disposed");
  });

  it("zeroes the key on dispose() and refuses it afterwards", async () => {
    const pair = await createInWebKit();
    const sealed = await sealPassword(pair.recipient.publicKey);
    vi.stubGlobal("crypto", webKit);
    pair.dispose();

    expect(secretKeys).toHaveLength(1);
    expect(secretKeys.every(isZeroed)).toBe(true);
    await expect(
      openForRecipient(sealed, pair.recipient, "dopusk/database-password/v1", databaseContext),
    ).rejects.toThrow("Recipient key has already been disposed");
  });

  it("refuses a ciphertext of the wrong length", async () => {
    const { recipient, dispose } = await createInWebKit();
    const decapsulate = recipient.mlKemPrivateKey;
    if (typeof decapsulate !== "function") throw new Error("Expected the library decapsulator");

    for (const length of [ML_KEM_CIPHERTEXT_BYTES - 1, ML_KEM_CIPHERTEXT_BYTES + 1]) {
      expect(() => decapsulate(new Uint8Array(length))).toThrow("Invalid ML-KEM ciphertext length");
    }
    dispose();
  });
});

describe("partial failure after the ML-KEM key exists", () => {
  it("zeroes the key when X25519 generation fails", async () => {
    const { createRecipientKeyPair } = await loadKeys();
    vi.stubGlobal("crypto", browserCrypto({ refuses: ["ML-KEM-768", "X25519"] }));

    await expect(createRecipientKeyPair()).rejects.toThrow("Unsupported");
    expect(secretKeys).toHaveLength(1);
    expect(secretKeys.every(isZeroed)).toBe(true);
  });

  it.each(["generateKey", "exportKey"] as const)(
    "zeroes the key when %s fails for the VPN device key",
    async (step) => {
      const { createVpnDownloadKeys } = await import("../src/lib/vpn/keys");
      const { subtle, getRandomValues } = browserCrypto({ refuses: ["ML-KEM-768"] });
      const failing = new Proxy(subtle, {
        get(target, name) {
          const method = Reflect.get(target, name);
          if (name !== step) return method;
          return (first: unknown, ...rest: unknown[]) => {
            const isDeviceStep =
              step === "exportKey" ? first === "spki" : typeof first === "object";
            return isDeviceStep
              ? Promise.reject(new Error("injected failure"))
              : method(first, ...rest);
          };
        },
      });
      vi.stubGlobal("crypto", { subtle: failing, getRandomValues });

      await expect(createVpnDownloadKeys("openvpn")).rejects.toThrow("injected failure");
      expect(secretKeys).toHaveLength(1);
      expect(secretKeys.every(isZeroed)).toBe(true);
    },
  );

  it("disposes the recipient key through the VPN download keys", async () => {
    const { createVpnDownloadKeys } = await import("../src/lib/vpn/keys");
    vi.stubGlobal("crypto", browserCrypto({ refuses: ["ML-KEM-768"] }));
    const keys = await createVpnDownloadKeys("wireguard");
    expect(secretKeys.some(isZeroed)).toBe(false);

    keys.dispose();

    expect(secretKeys).toHaveLength(1);
    expect(secretKeys.every(isZeroed)).toBe(true);
  });
});
