import {
  type ListSshCertificatesQuery,
  type RequestSshCertificateBody,
  sshCertificateResultSchema,
  type TaskResponse,
} from "@dopusk/contract";
import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../lib/api";
import { unwrapEden } from "../lib/errors";

export const sshCertificateKeys = {
  all: ["ssh-certificates"] as const,
  list: (viewerId: number, query: ListSshCertificatesQuery) =>
    [...sshCertificateKeys.all, viewerId, query] as const,
};

export function sshCertificatesQueryOptions(viewerId: number, query: ListSshCertificatesQuery) {
  return queryOptions({
    queryKey: sshCertificateKeys.list(viewerId, query),
    queryFn: async () => unwrapEden(await api.api.ssh.certificates.get({ query })),
  });
}

export function requestSshCertificateMutationOptions() {
  return mutationOptions({
    mutationFn: async (body: RequestSshCertificateBody) =>
      unwrapEden(await api.api.ssh.certificates.post(body)),
  });
}

function restoreIsoString(value: unknown): unknown {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : value;
}

export function getSshCertificateResult(task: TaskResponse | undefined) {
  if (task?.operation !== "issue_ssh_certificate" || task.status !== "done" || !task.result) {
    return undefined;
  }
  // Eden revives ISO dates before the result can be checked against the contract.
  const parsed = sshCertificateResultSchema.safeParse({
    ...task.result,
    validAfter: restoreIsoString(task.result.validAfter),
    validBefore: restoreIsoString(task.result.validBefore),
  });
  return parsed.success ? parsed.data : undefined;
}
