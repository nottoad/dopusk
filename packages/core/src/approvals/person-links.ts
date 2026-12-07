import type { AdminSettings } from "@dopusk/contract";
import type { Caller, RequestRow } from "../requests/common";

export async function canOpenCard(
  settings: AdminSettings,
  caller: Caller,
  request: Pick<RequestRow, "author_id" | "beneficiary_id">,
  hasApprovalStep: () => boolean | Promise<boolean>,
): Promise<boolean> {
  const pid = String(caller.personId);
  // Automatic owner approval is recorded under the requester.
  return (
    !caller.isAdmin &&
    (settings.accessVisibility !== "all" || settings.requestVisibility !== "all") &&
    request.author_id !== pid &&
    request.beneficiary_id !== pid &&
    (await hasApprovalStep())
  );
}
