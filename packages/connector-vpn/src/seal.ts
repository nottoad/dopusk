import {
  openForRecipient,
  SEAL_MIN_BYTES,
  SEAL_RECIPIENT_KEY_BYTES,
  SEAL_VERSION,
  type SealedRecipient,
  sealForRecipient,
} from "@dopusk/connector-kit";

export const VPN_PRIVATE_KEY_PLACEHOLDER = "__DOPUSK_VPN_PRIVATE_KEY__";

const VPN_PROFILE_SEAL_LABEL = "dopusk/vpn-profile/v2";

export interface VpnProfileSealContext {
  deviceId: string;
  grantId: string;
  taskId: string;
  personId: string;
  deviceKeyFingerprint: string;
}

export type VpnProfileRecipient = SealedRecipient;

function vpnContextFields(context: VpnProfileSealContext): readonly string[] {
  return [
    context.deviceId,
    context.grantId,
    context.taskId,
    context.personId,
    context.deviceKeyFingerprint,
  ];
}

export async function sealProfile(
  profile: string,
  recipientKey: Uint8Array,
  context: VpnProfileSealContext,
): Promise<Uint8Array<ArrayBuffer>> {
  if (recipientKey.length !== SEAL_RECIPIENT_KEY_BYTES) {
    throw new RangeError("Invalid VPN profile recipient key length");
  }
  return sealForRecipient(profile, recipientKey, VPN_PROFILE_SEAL_LABEL, vpnContextFields(context));
}

export async function openProfile(
  sealed: Uint8Array,
  recipient: VpnProfileRecipient,
  context: VpnProfileSealContext,
): Promise<string> {
  if (sealed[0] !== SEAL_VERSION) {
    throw new RangeError("Unsupported VPN profile seal version");
  }
  if (sealed.length < SEAL_MIN_BYTES) {
    throw new RangeError("Truncated VPN profile seal");
  }
  if (recipient.publicKey.length !== SEAL_RECIPIENT_KEY_BYTES) {
    throw new RangeError("Invalid VPN profile recipient key length");
  }
  return openForRecipient(sealed, recipient, VPN_PROFILE_SEAL_LABEL, vpnContextFields(context));
}
