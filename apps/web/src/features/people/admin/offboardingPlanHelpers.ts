import type { OffboardOwnershipTransfer } from "@dopusk/contract";

export function replaceTransferRecipient(
  transfer: OffboardOwnershipTransfer | undefined,
  fromPersonId: number,
  toPersonId: number,
): OffboardOwnershipTransfer | undefined {
  if (!transfer) return undefined;
  const swap = (id: number) => (id === fromPersonId ? toPersonId : id);
  return {
    ...(transfer.defaultToPersonId !== undefined
      ? { defaultToPersonId: swap(transfer.defaultToPersonId) }
      : {}),
    ...(transfer.systems
      ? {
          systems: transfer.systems.map((entry) => ({
            ...entry,
            toPersonId: swap(entry.toPersonId),
          })),
        }
      : {}),
    ...(transfer.entitlements
      ? {
          entitlements: transfer.entitlements.map((entry) => ({
            ...entry,
            toPersonId: swap(entry.toPersonId),
          })),
        }
      : {}),
    ...(transfer.serviceIdentities
      ? {
          serviceIdentities: transfer.serviceIdentities.map((entry) => ({
            ...entry,
            toPersonId: swap(entry.toPersonId),
          })),
        }
      : {}),
  };
}
