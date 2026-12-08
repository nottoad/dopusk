import type { VpnDevice } from "@dopusk/contract";
import type { TranslationKey } from "@dopusk/i18n";

export function getVpnProtocolLabelKey(protocol: VpnDevice["protocol"]): TranslationKey {
  switch (protocol) {
    case "wireguard":
      return "vpn.devices.protocol.wireguard";
    case "amneziawg":
      return "vpn.devices.protocol.amneziawg";
    case "openvpn":
      return "vpn.devices.protocol.openvpn";
  }
}

export function getVpnOriginLabelKey(origin: VpnDevice["origin"]): TranslationKey {
  switch (origin) {
    case "browser":
      return "vpn.devices.origin.browser";
    case "own_key":
      return "vpn.devices.origin.own_key";
    case "emailed":
      return "vpn.devices.origin.emailed";
    case "imported":
      return "vpn.devices.origin.imported";
  }
}

export function shortVpnKey(publicKey: string): string {
  if (publicKey.length <= 16) return publicKey;
  return `${publicKey.slice(0, 8)}…${publicKey.slice(-6)}`;
}
