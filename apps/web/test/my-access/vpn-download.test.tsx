// @vitest-environment happy-dom-native-fetch
import { createHash, createPrivateKey, createPublicKey, webcrypto } from "node:crypto";
import { sealProfile, VPN_PRIVATE_KEY_PLACEHOLDER } from "@dopusk/connector-vpn/schema";
import { issueVpnProfilePayloadSchema, type VpnGrantDevicesResponse } from "@dopusk/contract";
import { createMeResponse, createMyGrant } from "@dopusk/contract/testing";
import { ThemeProvider, ToastProvider } from "@dopusk/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import decodeQR from "qr/decode.js";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/lib/i18n";
import { createQueryClient } from "../../src/lib/query";
import { insertDevicePrivateKey } from "../../src/lib/vpn/keys";
import { mockServer } from "../../src/mocks/server";
import { routeTree } from "../../src/routeTree.gen";
import { taskKeys } from "../../src/services/tasks";

const holder = createMeResponse({ role: "user", owns: [] });
const ordinaryGrant = createMyGrant({ id: 1001, status: "active", expiresAt: undefined });
const vpnGrant = {
  ...createMyGrant({ id: 1002, status: "active", expiresAt: undefined }),
  entitlement: { ...ordinaryGrant.entitlement, name: "Tunnel access" },
  system: { ...ordinaryGrant.system, connectorType: "vpn" },
};

const secretKeys = vi.hoisted(() => [] as Uint8Array[]);
vi.mock("@noble/post-quantum/ml-kem.js", async (importOriginal) => {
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

// WebKit's WebCrypto: no ML-KEM key generation or decapsulation. The fake server still encapsulates.
function webKitCrypto({
  refuses = ["ML-KEM-768"],
  beforeX25519,
}: {
  refuses?: string[];
  beforeX25519?: () => Promise<void> | undefined;
} = {}) {
  const generateKey = vi.fn(async (algorithm: unknown, ...rest: unknown[]) => {
    if (typeof algorithm === "string" && refuses.includes(algorithm)) {
      throw new DOMException("Unsupported", "NotSupportedError");
    }
    if (algorithm === "X25519") await beforeX25519?.();
    return Reflect.apply(webcrypto.subtle.generateKey, webcrypto.subtle, [algorithm, ...rest]);
  });
  const subtle = new Proxy(webcrypto.subtle, {
    get(target, name) {
      if (name === "decapsulateBits") return undefined;
      if (name === "generateKey") return generateKey;
      return Reflect.get(target, name).bind(target);
    },
  });
  return { subtle, generateKey, getRandomValues: webcrypto.getRandomValues.bind(webcrypto) };
}

const isZeroed = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);

beforeAll(() => {
  vi.stubGlobal("crypto", webcrypto);
  mockServer.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  cleanup();
  mockServer.resetHandlers();
  mockServer.events.removeAllListeners("request:start");
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
  vi.stubGlobal("crypto", webcrypto);
  secretKeys.length = 0;
});

afterAll(() => {
  mockServer.close();
  vi.unstubAllGlobals();
});

function renderMyAccess() {
  mockServer.use(
    http.get("*/api/me", () => HttpResponse.json(holder)),
    http.get("*/api/grants/mine", () =>
      HttpResponse.json({ items: [ordinaryGrant, vpnGrant], nextCursor: null }),
    ),
  );
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/access"] }),
    context: { productName: "dopusk" },
  });
  const queryClient = createQueryClient({ retry: false });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <ToastProvider closeLabel="Close">
            <RouterProvider router={router} />
          </ToastProvider>
        </ThemeProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

async function openVpnProfile() {
  fireEvent.click(await screen.findByRole("button", { name: "More actions: Tunnel access" }));
  await screen.findByRole("menuitem", { name: "Give up access" });
  fireEvent.click(screen.getByRole("menuitem", { name: "VPN profile" }));
}

function endpoint(protocol: "wireguard" | "amneziawg"): VpnGrantDevicesResponse {
  return {
    items: [],
    endpoint: {
      protocol,
      publicKey: "fixture",
      listenPort: 51820,
      publicAddress: "vpn.example.test:51820",
      routes: ["192.0.2.0/24"],
    },
  };
}

it("keeps email available when the browser has neither ML-KEM-768 nor X25519", async () => {
  const webKit = webKitCrypto({ refuses: ["ML-KEM-768", "X25519"] });
  vi.stubGlobal("crypto", webKit);
  mockServer.use(
    http.get("*/api/grants/1002/devices", () => HttpResponse.json(endpoint("wireguard"))),
    http.post("*/api/grants/1002/vpn-profile", async ({ request }) => {
      expect(await request.json()).toEqual({ delivery: "email" });
      return HttpResponse.json({ taskId: 423 }, { status: 202 });
    }),
    http.get("*/api/tasks/423", () =>
      HttpResponse.json({
        id: 423,
        operation: "issue_vpn_profile",
        status: "done",
        attempts: 1,
        createdAt: "2026-11-27T12:40:00Z",
      }),
    ),
  );
  renderMyAccess();
  await openVpnProfile();
  const email = await screen.findByRole("button", { name: "Send by email" });
  await waitFor(() =>
    expect(webKit.generateKey).toHaveBeenCalledWith("X25519", false, ["deriveBits"]),
  );
  await act(() => Promise.allSettled(webKit.generateKey.mock.results.map((call) => call.value)));
  expect(screen.queryByRole("button", { name: "Download to this device or phone" })).toBe(null);
  fireEvent.click(email);
  await screen.findByText("VPN profile sent by email");
});

it("offers VPN actions only on VPN grants and keeps email available for OpenVPN", async () => {
  const devices: VpnGrantDevicesResponse = {
    items: [
      {
        id: 445,
        grantId: vpnGrant.id,
        systemCode: vpnGrant.system.code,
        endpoint: "lab-tunnel",
        protocol: "openvpn",
        name: "Existing phone",
        origin: "imported",
        createdAt: "2026-11-27T12:40:00Z",
      },
    ],
  };
  mockServer.use(http.get("*/api/grants/1002/devices", () => HttpResponse.json(devices)));
  renderMyAccess();
  fireEvent.click(
    await screen.findByRole("button", {
      name: `More actions: ${ordinaryGrant.entitlement.name}`,
    }),
  );
  const giveUp = await screen.findByRole("menuitem", { name: "Give up access" });
  expect(screen.queryByRole("menuitem", { name: "VPN profile" })).toBe(null);
  fireEvent.keyDown(giveUp, { key: "Escape" });

  await openVpnProfile();
  await waitFor(() => {
    expect(screen.queryByText("Checking download availability…")).toBe(null);
  });
  expect(screen.getByRole("button", { name: "Send by email" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Download to this device or phone" })).toBe(null);
});

const marker = VPN_PRIVATE_KEY_PLACEHOLDER;

it("inserts the key at the single marker and rejects missing or repeated markers", () => {
  expect(insertDevicePrivateKey(`key=${marker}\npeer=x`, "fixture")).toBe("key=fixture\npeer=x");
  expect(() => insertDevicePrivateKey("peer=x", "fixture")).toThrow();
  expect(() => insertDevicePrivateKey(`key=${marker}\nextra=${marker}`, "fixture")).toThrow();
});

function readQr(source: string): string {
  const svg = decodeURIComponent(source.replace(/^data:image\/svg\+xml,/, ""));
  const document = new DOMParser().parseFromString(svg, "image/svg+xml");
  const width = Number(document.documentElement.getAttribute("viewBox")?.split(" ")[2]);
  const path = document.querySelector("path")?.getAttribute("d");
  if (!width || !path) throw new Error("Missing QR modules");
  const data = new Uint8Array(width * width * 3).fill(255);
  let x = 0;
  let y = 0;
  for (const [, move, dx, dy] of path.matchAll(/([Mm])(-?\d+) (-?\d+)h1v1(?:H\d+|h-1)Z/g)) {
    x = (move === "m" ? x : 0) + Number(dx);
    y = (move === "m" ? y : 0) + Number(dy);
    const pixel = (y * width + x) * 3;
    data.fill(0, pixel, pixel + 3);
  }
  return decodeQR({ width, height: width, data }, { format: "RGB" });
}

function installDownloadHandlers(protocol: "wireguard" | "amneziawg", template: string) {
  let sealed: string | undefined;
  let polls = 0;
  mockServer.use(
    http.get("*/api/grants/1002/devices", () => HttpResponse.json(endpoint(protocol))),
    http.post("*/api/grants/1002/vpn-profile", async ({ request }) => {
      const body = issueVpnProfilePayloadSchema.parse(await request.json());
      if (body.delivery !== "download") throw new Error("Expected browser delivery");
      const publicKey = Buffer.from(body.devicePublicKey, "base64");
      expect(publicKey.length).toBe(32);
      expect(body.deviceName).toBe("Phone");
      const recipient = Buffer.from(body.recipientKey, "base64url");
      expect(recipient.length).toBe(1216);
      sealed = Buffer.from(
        await sealProfile(template, recipient, {
          deviceId: "445",
          grantId: "1002",
          taskId: "423",
          personId: String(holder.person.id),
          deviceKeyFingerprint: createHash("sha256").update(publicKey).digest("hex"),
        }),
      ).toString("base64url");
      return HttpResponse.json({ taskId: 423 }, { status: 202 });
    }),
    http.get("*/api/tasks/423", () => {
      const done = polls++ > 0;
      return HttpResponse.json({
        id: 423,
        operation: "issue_vpn_profile",
        status: done ? "done" : "queued",
        attempts: done ? 1 : 0,
        result: done ? { deviceId: "445" } : undefined,
        createdAt: "2026-11-27T12:40:00Z",
      });
    }),
    http.post("*/api/vpn/devices/445/pickup", () => HttpResponse.json({ sealed })),
  );
}

async function orderFromDialog() {
  fireEvent.click(await screen.findByRole("button", { name: "Download to this device or phone" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Device name" }), {
    target: { value: "  Phone  " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Prepare profile" }));
}

it("downloads and displays the AmneziaWG profile without sending its secrets", async () => {
  const template = [
    "[Interface]",
    `PrivateKey = ${marker}`,
    "Address = 192.0.2.10/32",
    "Jc = 4",
    "Jmin = 40",
    "Jmax = 70",
    "[Peer]",
    "PresharedKey = AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "AllowedIPs = 192.0.2.0/24",
    "",
  ].join("\n");
  installDownloadHandlers("amneziawg", template);
  const requests: Request[] = [];
  mockServer.events.on("request:start", ({ request }) => {
    requests.push(request.clone());
  });
  const vpnTrace = [
    "GET /api/grants/1002/devices",
    "POST /api/grants/1002/vpn-profile",
    "GET /api/tasks/423",
    "GET /api/tasks/423",
    "POST /api/vpn/devices/445/pickup",
  ];
  const route = ({ method, url }: Request) => `${method} ${new URL(url).pathname}`;
  const isVpnRequest = (request: Request) => vpnTrace.includes(route(request));

  renderMyAccess();
  await screen.findByRole("button", { name: "More actions: Tunnel access" });
  expect(requests.some(isVpnRequest)).toBe(false);
  await openVpnProfile();
  await orderFromDialog();

  const file = await screen.findByRole("button", { name: "Download .conf" }, { timeout: 5000 });
  expect(screen.queryByRole("img", { name: "VPN profile QR code" })).toBe(null);
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test-profile");
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  fireEvent.click(file);
  expect(click).toHaveBeenCalledOnce();
  expect(revokeUrl).toHaveBeenCalledWith("blob:test-profile");
  const blob = createUrl.mock.calls[0]?.[0];
  if (!(blob instanceof Blob)) throw new Error("The .conf file was not created");
  const profile = await blob.text();
  const devicePrivateKey = profile.match(/^PrivateKey = ([A-Za-z0-9+/]{43}=)$/m)?.[1];
  if (!devicePrivateKey) throw new Error("The profile has no device private key");
  expect(profile === template.replace(marker, devicePrivateKey)).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "Show QR" }));
  const qr = screen.getByRole("img", { name: "VPN profile QR code" }).getAttribute("src");
  if (!qr) throw new Error("The VPN QR image has no source");
  expect(readQr(qr) === profile).toBe(true);
  const captured = await Promise.all(
    requests.map(async (request) => ({ request, body: await request.text() })),
  );
  const vpnRequests = captured.filter(({ request }) => isVpnRequest(request));
  expect(vpnRequests.map(({ request }) => route(request))).toEqual(vpnTrace);
  const order = issueVpnProfilePayloadSchema.parse(JSON.parse(vpnRequests[1]?.body ?? ""));
  if (order.delivery !== "download") throw new Error("Expected browser delivery");
  const pkcs8 = Buffer.concat([
    Buffer.from("302e020100300506032b656e04220420", "hex"),
    Buffer.from(devicePrivateKey, "base64"),
  ]);
  const privateKey = createPrivateKey({ key: pkcs8, type: "pkcs8", format: "der" });
  const derivedPublicKey = createPublicKey(privateKey).export({ format: "jwk" }).x ?? "";
  expect(
    Buffer.from(derivedPublicKey, "base64url").toString("base64") === order.devicePublicKey,
  ).toBe(true);
  const privateValues = [
    devicePrivateKey,
    Buffer.from(devicePrivateKey, "base64").toString("base64url"),
    profile,
    JSON.stringify(profile).slice(1, -1),
  ];
  const containsPrivateValue = (value: string) =>
    privateValues.some(
      (secret) => value.includes(secret) || value.includes(encodeURIComponent(secret)),
    );

  for (const {
    request: { url, headers },
    body,
  } of captured) {
    const fields = [
      url,
      ...Array.from(new URL(url).searchParams).flat(),
      ...Array.from(headers).flat(),
      body,
    ];
    expect(fields.some(containsPrivateValue), "The panel sent private material").toBe(false);
  }
  expect(vpnRequests.filter(({ body }) => body !== "")).toHaveLength(1);
  for (const storage of [window.localStorage, window.sessionStorage]) {
    const entries = Array.from({ length: storage.length }, (_, index) => {
      const key = storage.key(index) ?? "";
      return [key, storage.getItem(key) ?? ""];
    });
    expect(
      entries.flat().some(containsPrivateValue),
      "Browser storage contains private material",
    ).toBe(false);
  }

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("img", { name: "VPN profile QR code" })).toBe(null);
  await openVpnProfile();
  expect(screen.queryByRole("button", { name: "Download .conf" })).toBe(null);
});

it("downloads the exact OpenVPN .ovpn profile with a P-384 PKCS#8 private key and no QR without sending secrets", async () => {
  const fixtureCa = "-----BEGIN CERTIFICATE-----\nU0VSVkVSQ0E=\n-----END CERTIFICATE-----";
  const fixtureCert = "-----BEGIN CERTIFICATE-----\nQ0xJRU5UQ0VSVA==\n-----END CERTIFICATE-----";
  const fixtureTlsCrypt = [
    "-----BEGIN OpenVPN Static key V1-----",
    "0123456789abcdef0123456789abcdef",
    "-----END OpenVPN Static key V1-----",
  ].join("\n");
  const template = [
    "client",
    "dev tun",
    "proto udp",
    "remote vpn.example.test 1194",
    "nobind",
    "remote-cert-tls server",
    "<ca>",
    fixtureCa,
    "</ca>",
    "<cert>",
    fixtureCert,
    "</cert>",
    "<key>",
    marker,
    "</key>",
    "<tls-crypt>",
    fixtureTlsCrypt,
    "</tls-crypt>",
    "",
  ].join("\n");

  let sealed: string | undefined;
  let polls = 0;
  mockServer.use(
    http.get("*/api/grants/1002/devices", () =>
      HttpResponse.json({
        items: [],
        endpoint: {
          protocol: "openvpn",
          publicAddress: "vpn.example.test:1194",
          proto: "udp",
          controlChannel: "tls-crypt",
          serverCa: fixtureCa,
        },
      }),
    ),
    http.post("*/api/grants/1002/vpn-profile", async ({ request }) => {
      const body = issueVpnProfilePayloadSchema.parse(await request.json());
      if (body.delivery !== "download") throw new Error("Expected browser delivery");
      const publicKey = Buffer.from(body.devicePublicKey, "base64");
      expect(publicKey.length).toBe(120);
      const parsedPublicKey = createPublicKey({ key: publicKey, format: "der", type: "spki" });
      expect(parsedPublicKey.asymmetricKeyType).toBe("ec");
      expect(parsedPublicKey.asymmetricKeyDetails?.namedCurve).toBe("secp384r1");
      expect(body.deviceName).toBe("Laptop");
      const recipient = Buffer.from(body.recipientKey, "base64url");
      expect(recipient.length).toBe(1216);
      sealed = Buffer.from(
        await sealProfile(template, recipient, {
          deviceId: "446",
          grantId: "1002",
          taskId: "424",
          personId: String(holder.person.id),
          deviceKeyFingerprint: createHash("sha256").update(publicKey).digest("hex"),
        }),
      ).toString("base64url");
      return HttpResponse.json({ taskId: 424 }, { status: 202 });
    }),
    http.get("*/api/tasks/424", () => {
      const done = polls++ > 0;
      return HttpResponse.json({
        id: 424,
        operation: "issue_vpn_profile",
        status: done ? "done" : "queued",
        attempts: done ? 1 : 0,
        result: done ? { deviceId: "446" } : undefined,
        createdAt: "2026-11-27T12:40:00Z",
      });
    }),
    http.post("*/api/vpn/devices/446/pickup", () => HttpResponse.json({ sealed })),
  );

  const requests: Request[] = [];
  mockServer.events.on("request:start", ({ request }) => {
    requests.push(request.clone());
  });
  const vpnTrace = [
    "GET /api/grants/1002/devices",
    "POST /api/grants/1002/vpn-profile",
    "GET /api/tasks/424",
    "GET /api/tasks/424",
    "POST /api/vpn/devices/446/pickup",
  ];
  const route = ({ method, url }: Request) => `${method} ${new URL(url).pathname}`;
  const isVpnRequest = (request: Request) => vpnTrace.includes(route(request));

  renderMyAccess();
  await screen.findByRole("button", { name: "More actions: Tunnel access" });
  expect(requests.some(isVpnRequest)).toBe(false);
  await openVpnProfile();
  fireEvent.click(await screen.findByRole("button", { name: "Download to this device" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Device name" }), {
    target: { value: "  Laptop  " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Prepare profile" }));

  const file = await screen.findByRole("button", { name: "Download .ovpn" }, { timeout: 5000 });
  expect(
    screen.getByText("This profile is shown once. Save the file before closing."),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show QR" })).toBe(null);
  expect(screen.queryByRole("img", { name: "VPN profile QR code" })).toBe(null);

  let downloadedName = "";
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test-ovpn");
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloadedName = this.download;
  });
  fireEvent.click(file);
  expect(click).toHaveBeenCalledOnce();
  expect(downloadedName).toBe("vpn-profile.ovpn");
  expect(revokeUrl).toHaveBeenCalledWith("blob:test-ovpn");
  const blob = createUrl.mock.calls[0]?.[0];
  if (!(blob instanceof Blob)) throw new Error("The .ovpn file was not created");
  const profile = await blob.text();
  const keyMatch = /<key>\n([\s\S]+?)\n<\/key>/.exec(profile);
  const extractedKey = keyMatch?.[1];
  if (!extractedKey) throw new Error("The .ovpn profile has no private key");
  expect(profile === template.replace(marker, extractedKey)).toBe(true);

  const captured = await Promise.all(
    requests.map(async (request) => ({ request, body: await request.text() })),
  );
  const vpnRequests = captured.filter(({ request }) => isVpnRequest(request));
  expect(vpnRequests.map(({ request }) => route(request))).toEqual(vpnTrace);
  const order = issueVpnProfilePayloadSchema.parse(JSON.parse(vpnRequests[1]?.body ?? ""));
  if (order.delivery !== "download") throw new Error("Expected browser delivery");
  const pemLines = extractedKey.split("\n");
  expect(pemLines[0]).toBe(["-----BEGIN", "PRIVATE", "KEY-----"].join(" "));
  expect(pemLines.at(-1)).toBe(["-----END", "PRIVATE", "KEY-----"].join(" "));
  const base64Lines = pemLines.slice(1, -1);
  expect(base64Lines.length).toBeGreaterThan(0);
  expect(base64Lines.every((line) => /^[A-Za-z0-9+/]{1,64}={0,2}$/.test(line))).toBe(true);
  const pkcs8Der = Buffer.from(base64Lines.join(""), "base64");
  const parsedPrivateKey = createPrivateKey({
    key: pkcs8Der,
    format: "der",
    type: "pkcs8",
  });
  expect(parsedPrivateKey.asymmetricKeyType).toBe("ec");
  expect(parsedPrivateKey.asymmetricKeyDetails?.namedCurve).toBe("secp384r1");
  const derivedSpki = createPublicKey(parsedPrivateKey)
    .export({ format: "der", type: "spki" })
    .toString("base64");
  expect(derivedSpki === order.devicePublicKey).toBe(true);

  const keyBody = extractedKey
    .split(/\r?\n/)
    .filter((line) => line.length > 0 && !line.startsWith("-----"))
    .join("");
  const privateValues = [extractedKey, keyBody, profile, JSON.stringify(profile).slice(1, -1)];
  const containsPrivateValue = (value: string) =>
    privateValues.some(
      (secret) => value.includes(secret) || value.includes(encodeURIComponent(secret)),
    );
  for (const {
    request: { url, headers },
    body,
  } of captured) {
    const fields = [
      url,
      ...Array.from(new URL(url).searchParams).flat(),
      ...Array.from(headers).flat(),
      body,
    ];
    expect(fields.some(containsPrivateValue), "The panel sent private material").toBe(false);
  }
  for (const storage of [window.localStorage, window.sessionStorage]) {
    const entries = Array.from({ length: storage.length }, (_, index) => {
      const key = storage.key(index) ?? "";
      return [key, storage.getItem(key) ?? ""];
    });
    expect(
      entries.flat().some(containsPrivateValue),
      "Browser storage contains private material",
    ).toBe(false);
  }

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await openVpnProfile();
  expect(screen.queryByRole("button", { name: "Download .ovpn" })).toBe(null);
});

it.each(["no marker", `duplicate ${marker} ${marker}`])(
  "offers no file or QR when a sealed profile has an invalid marker count (%s)",
  async (template) => {
    installDownloadHandlers("wireguard", template);
    renderMyAccess();
    await openVpnProfile();
    await orderFromDialog();
    await screen.findByRole("alert", { name: "" }, { timeout: 5000 });
    expect(screen.getByText("Couldn’t open the VPN profile. Prepare a new profile.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download .conf" })).toBe(null);
    expect(screen.queryByRole("button", { name: "Show QR" })).toBe(null);
  },
);

it("stops pickup if the holder closes the dialog while the task is pending", async () => {
  const started = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const replied = Promise.withResolvers<void>();
  const pickup = vi.fn(() => HttpResponse.json({ sealed: "unused" }));
  mockServer.use(
    http.get("*/api/grants/1002/devices", () => HttpResponse.json(endpoint("wireguard"))),
    http.post("*/api/grants/1002/vpn-profile", () =>
      HttpResponse.json({ taskId: 423 }, { status: 202 }),
    ),
    http.get("*/api/tasks/423", async () => {
      started.resolve();
      await complete.promise;
      replied.resolve();
      return HttpResponse.json({
        id: 423,
        operation: "issue_vpn_profile",
        status: "done",
        attempts: 1,
        result: { deviceId: "445" },
        createdAt: "2026-11-27T12:40:00Z",
      });
    }),
    http.post("*/api/vpn/devices/445/pickup", pickup),
  );
  renderMyAccess();
  await openVpnProfile();
  await orderFromDialog();
  await started.promise;
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await act(async () => {
    complete.resolve();
    await replied.promise;
  });
  expect(pickup).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Download .conf" })).toBe(null);
});

it("aborts an in-flight pickup when the holder closes the dialog", async () => {
  const pickup = Promise.withResolvers<AbortSignal>();
  const complete = Promise.withResolvers<void>();
  mockServer.use(
    http.get("*/api/grants/1002/devices", () => HttpResponse.json(endpoint("wireguard"))),
    http.post("*/api/grants/1002/vpn-profile", () =>
      HttpResponse.json({ taskId: 423 }, { status: 202 }),
    ),
    http.get("*/api/tasks/423", () =>
      HttpResponse.json({
        id: 423,
        operation: "issue_vpn_profile",
        status: "done",
        attempts: 1,
        result: { deviceId: "445" },
        createdAt: "2026-11-27T12:40:00Z",
      }),
    ),
    http.post("*/api/vpn/devices/445/pickup", async ({ request }) => {
      pickup.resolve(request.signal);
      await complete.promise;
      return HttpResponse.json({ sealed: "unused" });
    }),
  );
  renderMyAccess();
  await openVpnProfile();
  await orderFromDialog();
  const signal = await pickup.promise;
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  try {
    expect(signal.aborted).toBe(true);
    expect(screen.queryByRole("button", { name: "Download .conf" })).toBe(null);
  } finally {
    complete.resolve();
  }
});

it("downloads a profile in a browser without native ML-KEM and zeroes the key", async () => {
  vi.stubGlobal("crypto", webKitCrypto());
  installDownloadHandlers("wireguard", `[Interface]\nPrivateKey = ${marker}\n`);
  renderMyAccess();
  await openVpnProfile();
  await orderFromDialog();
  await screen.findByRole("button", { name: "Download .conf" }, { timeout: 5000 });
  expect(secretKeys).toHaveLength(1);
  expect(secretKeys.every(isZeroed)).toBe(true);
});

it("zeroes the key when closed while the task is pending", async () => {
  vi.stubGlobal("crypto", webKitCrypto());
  const task = Promise.withResolvers<void>();
  const pickup = vi.fn(() => HttpResponse.json({ sealed: "unused" }));
  let started = false;
  mockServer.use(
    http.get("*/api/grants/1002/devices", () => HttpResponse.json(endpoint("wireguard"))),
    http.post("*/api/grants/1002/vpn-profile", () =>
      HttpResponse.json({ taskId: 423 }, { status: 202 }),
    ),
    http.get("*/api/tasks/423", async () => {
      started = true;
      await task.promise;
      return HttpResponse.json({
        id: 423,
        operation: "issue_vpn_profile",
        status: "done",
        attempts: 1,
        result: { deviceId: "445" },
        createdAt: "2026-11-27T12:40:00Z",
      });
    }),
    http.post("*/api/vpn/devices/445/pickup", pickup),
  );
  const queryClient = renderMyAccess();
  await openVpnProfile();
  await orderFromDialog();
  await waitFor(() => expect(started).toBe(true));
  expect(secretKeys.map(isZeroed)).toEqual([false]);
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(secretKeys.map(isZeroed)).toEqual([true]);
  task.resolve();
  await waitFor(() => expect(queryClient.getQueryData(taskKeys.detail(423))).toBeDefined());
  expect(pickup).not.toHaveBeenCalled();
});

it("zeroes the key when closed while the download keys are still being created", async () => {
  let held: Promise<void> | undefined;
  vi.stubGlobal("crypto", webKitCrypto({ beforeX25519: () => held }));
  mockServer.use(
    http.get("*/api/grants/1002/devices", () => HttpResponse.json(endpoint("wireguard"))),
  );
  const sent = vi.spyOn(globalThis, "fetch");
  renderMyAccess();
  await openVpnProfile();
  await screen.findByRole("button", { name: "Download to this device or phone" });
  const gate = Promise.withResolvers<void>();
  held = gate.promise;
  await orderFromDialog();
  await waitFor(() => expect(secretKeys).toHaveLength(1));
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  gate.resolve();
  await waitFor(() => expect(secretKeys.map(isZeroed)).toEqual([true]));
  expect(sent.mock.calls.map(([url]) => String(url))).not.toContainEqual(
    expect.stringMatching(/\/vpn-profile$/),
  );
});
