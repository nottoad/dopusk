import { createHash, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import type { AppConfig } from "@dopusk/config";
import type { Connector } from "@dopusk/connector-kit";
import { renderProfileQrPng, type VpnConnector } from "@dopusk/connector-vpn";
import {
  openVpnPublicKeySchema,
  sealProfile,
  tunnelPublicKeySchema,
  VPN_PRIVATE_KEY_PLACEHOLDER,
} from "@dopusk/connector-vpn/schema";
import {
  createOutbox,
  issueVpnProfile,
  type OutboxRegistry,
  recoverUndeliveredVpnProfile,
  TaskError,
  type VpnProfileOptions,
  type WorkerLogger,
} from "@dopusk/core";
import { createSecretEmailSender, type Notifier, type VpnProfileEmail } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { type SystemConnectorDeps, toTaskError } from "./common";

type ProfileSender = (message: VpnProfileEmail, signal: AbortSignal) => Promise<void>;
type RecipientSubtleCrypto = SubtleCrypto & {
  importKey(
    format: "raw-public",
    keyData: BufferSource,
    algorithm: "ML-KEM-768",
    extractable: false,
    keyUsages: ["encapsulateBits"],
  ): Promise<CryptoKey>;
};

const ML_KEM_768_PUBLIC_KEY_BYTES = 1184;

interface VpnProfileHandlerDeps extends SystemConnectorDeps {
  config: AppConfig;
  boss: PgBoss;
  notifier: Notifier;
  logger?: WorkerLogger;
  sendProfile?: ProfileSender;
  onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
}

function generateKeys() {
  const pair = generateKeyPairSync("x25519");
  const { x } = pair.publicKey.export({ format: "jwk" });
  const { d } = pair.privateKey.export({ format: "jwk" });
  if (!x || !d) throw new Error("Cannot export the generated VPN key pair");
  const publicBytes = Buffer.from(x, "base64url");
  return {
    publicKey: publicBytes.toString("base64"),
    privateKey: Buffer.from(d, "base64url").toString("base64"),
    presharedKey: randomBytes(32).toString("base64"),
    fingerprint: createHash("sha256").update(publicBytes).digest("hex"),
  };
}

function generateOpenVpnKeys() {
  const pair = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const spki = pair.publicKey.export({ format: "der", type: "spki" });
  const privateKey = pair.privateKey.export({ format: "pem", type: "pkcs8" });
  return {
    publicKey: spki.toString("base64"),
    spki,
    privateKey,
    fingerprint: createHash("sha256").update(spki).digest("hex"),
  };
}

type OpenVpnSignerConnector = Connector &
  Pick<VpnConnector, "issueOpenVpnCertificate" | "openVpnControlChannelKey">;

function canIssueOpenVpnCertificate(connector: Connector): connector is OpenVpnSignerConnector {
  return (
    "issueOpenVpnCertificate" in connector &&
    typeof connector.issueOpenVpnCertificate === "function" &&
    "openVpnControlChannelKey" in connector &&
    typeof connector.openVpnControlChannelKey === "function"
  );
}

function invalidDeviceKey() {
  return new TaskError("permanent", "Invalid VPN device public key", {
    code: "system_denied",
  });
}

async function validateX25519Key(bytes: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey("raw", bytes, "X25519", false, []);
  const probe = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  const shared = await crypto.subtle.deriveBits(
    { name: "X25519", public: key },
    probe.privateKey,
    256,
  );
  new Uint8Array(shared).fill(0);
}

function invalidRecipientKey() {
  return new TaskError("permanent", "Invalid VPN profile recipient key", { code: "system_denied" });
}

async function validateRecipientKey(recipientKey: string) {
  const recipient = Buffer.from(recipientKey, "base64url");
  const subtle = crypto.subtle as RecipientSubtleCrypto;
  try {
    await subtle.importKey(
      "raw-public",
      recipient.subarray(0, ML_KEM_768_PUBLIC_KEY_BYTES),
      "ML-KEM-768",
      false,
      ["encapsulateBits"],
    );
    await validateX25519Key(recipient.subarray(ML_KEM_768_PUBLIC_KEY_BYTES));
  } catch {
    throw invalidRecipientKey();
  }
}

function validateOpenVpnPublicKey(publicKey: string) {
  if (!openVpnPublicKeySchema.safeParse(publicKey).success) throw invalidDeviceKey();
  const spki = Buffer.from(publicKey, "base64");
  try {
    const key = createPublicKey({ key: spki, format: "der", type: "spki" });
    if (
      key.asymmetricKeyType !== "ec" ||
      key.asymmetricKeyDetails?.namedCurve !== "secp384r1" ||
      !key.export({ format: "der", type: "spki" }).equals(spki)
    ) {
      throw invalidDeviceKey();
    }
  } catch (error) {
    if (error instanceof TaskError) throw error;
    throw invalidDeviceKey();
  }
  return {
    publicKey,
    spki,
    fingerprint: createHash("sha256").update(spki).digest("hex"),
  };
}

async function validateOpenVpnBrowserKeys(publicKey: string, recipientKey: string) {
  const validated = validateOpenVpnPublicKey(publicKey);
  await validateRecipientKey(recipientKey);
  return {
    publicKey: validated.publicKey,
    fingerprint: validated.fingerprint,
  };
}

async function generateBrowserKeys(publicKey: string, recipientKey: string) {
  if (!tunnelPublicKeySchema.safeParse(publicKey).success) throw invalidDeviceKey();
  const bytes = Buffer.from(publicKey, "base64");
  try {
    await validateX25519Key(bytes);
  } catch {
    throw invalidDeviceKey();
  }
  await validateRecipientKey(recipientKey);
  return {
    publicKey,
    privateKey: VPN_PRIVATE_KEY_PLACEHOLDER,
    presharedKey: randomBytes(32).toString("base64"),
    fingerprint: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function registerVpnProfileHandler(
  registry: OutboxRegistry,
  deps: VpnProfileHandlerDeps,
): void {
  let sender = deps.sendProfile;
  const options: VpnProfileOptions = {
    systems: deps.config.systems,
    identitySystem: deps.config.auth.identitySystem,
    outbox: createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox }),
    logger: deps.logger,
    secretValues: deps.secretValues,
    generateKeys,
    openVpn: {
      async issueCertificate({ systemCode, endpoint, commonName, now, days, publicKey }) {
        const connector = deps.resolveConnector(systemCode);
        if (!canIssueOpenVpnCertificate(connector)) {
          throw new TaskError("permanent", "OpenVPN certificate signing is unavailable", {
            code: "vpn_endpoint_unknown",
          });
        }
        const keys =
          publicKey === undefined
            ? generateOpenVpnKeys()
            : {
                ...validateOpenVpnPublicKey(publicKey),
                privateKey: VPN_PRIVATE_KEY_PLACEHOLDER,
              };
        try {
          const issued = connector.issueOpenVpnCertificate({
            endpoint,
            commonName,
            publicKey: keys.spki,
            now,
            days,
          });
          return {
            publicKey: keys.publicKey,
            privateKey: keys.privateKey,
            certificate: issued.certificate,
            serial: issued.serial,
            notAfter: issued.notAfter,
            issuer: issued.issuer,
            controlChannelKey: issued.controlChannelKey,
            fingerprint: keys.fingerprint,
          };
        } catch (error) {
          await deps.onSecretRejected(systemCode, error);
          toTaskError(
            error,
            publicKey === undefined
              ? [...(deps.secretValues ?? []), keys.privateKey]
              : (deps.secretValues ?? []),
            systemCode,
          );
        }
      },
      async readControlChannelKey({ systemCode, endpoint }) {
        const connector = deps.resolveConnector(systemCode);
        if (!canIssueOpenVpnCertificate(connector)) {
          throw new TaskError("permanent", "OpenVPN certificate signing is unavailable", {
            code: "vpn_endpoint_unknown",
          });
        }
        try {
          return connector.openVpnControlChannelKey(endpoint);
        } catch (error) {
          await deps.onSecretRejected(systemCode, error);
          toTaskError(error, deps.secretValues ?? [], systemCode);
        }
      },
    },
    browser: {
      generateKeys: generateBrowserKeys,
      validateOpenVpnKeys: validateOpenVpnBrowserKeys,
      async seal(profile, recipientKey, context) {
        try {
          return Buffer.from(
            await sealProfile(profile, Buffer.from(recipientKey, "base64url"), context),
          );
        } catch {
          throw invalidRecipientKey();
        }
      },
      async notifyDeviceCreated(trx, device) {
        await deps.notifier.notify(trx, {
          event: "vpn.device_created",
          dedupeKey: `vpn.device_created:${device.deviceId}`,
          recipients: [device.personId],
          payload: {
            grantId: device.grantId,
            deviceId: device.deviceId,
            deviceName: device.name,
            resource: device.resource,
            occurredAt: device.createdAt.toISOString(),
          },
        });
      },
    },
    async apply(systemCode, account, ref, devices, secretValues) {
      try {
        await deps.resolveConnector(systemCode).grant(account, ref, { devices });
      } catch (error) {
        await deps.onSecretRejected(systemCode, error);
        toTaskError(error, secretValues, systemCode);
      }
    },
    async send({ protocol, deviceId, to, locale, profile }, signal) {
      if (!sender) {
        const email = deps.config.notify.email;
        if (!email?.enabled || email.from === undefined || email.smtp === undefined) {
          throw new TaskError("permanent", "Email delivery is not enabled", {
            code: "smtp_not_configured",
          });
        }
        sender = createSecretEmailSender(
          { env: deps.config.env, from: email.from, smtp: email.smtp },
          { password: deps.config.secrets.smtpPassword },
        ).sendVpnProfile;
      }

      const emailProtocol =
        protocol === "openvpn" ? "ovpn" : protocol === "wireguard" ? "wg" : "awg";
      await sender(
        {
          to,
          locale,
          protocol: emailProtocol,
          profile,
          ...(emailProtocol === "ovpn" ? {} : { qrPng: renderProfileQrPng(profile) }),
          messageId: `<vpn-profile-${deviceId}@${new URL(deps.config.app.baseUrl).hostname}>`,
        },
        signal,
      );
    },
  };
  registry.register("issue_vpn_profile", {
    execute: (task, ctx) => issueVpnProfile(task, ctx, options),
    async onFailure(trx, task, failure, { clock }) {
      if (task.payload?.delivery !== "email") return;
      const entitlement = await trx
        .selectFrom("access_grant")
        .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
        .select(["entitlement.id", "entitlement.name"])
        .where("access_grant.id", "=", task.grantId)
        .executeTakeFirstOrThrow();
      await deps.notifier.notify(trx, {
        event: "vpn.profile_failed",
        dedupeKey: `vpn.profile_failed:${task.id}`,
        payload: {
          entitlementId: entitlement.id,
          resource: entitlement.name,
          occurredAt: clock.now().toISOString(),
          reasonCode: failure.code ?? "unknown",
        },
      });
      return recoverUndeliveredVpnProfile(trx, task, clock, options, failure.kind === "retryable");
    },
  });
}
