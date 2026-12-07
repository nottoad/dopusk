import {
  listSshCertificatesQuerySchema,
  ROUTES,
  type SshCertificateListResponse,
} from "@dopusk/contract";
import { createErrorEnvelope, MOCK_NOW } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";
import { getMockActor } from "./sessionHandlers";

function denyNonAdmin() {
  if (getMockActor().role !== "admin") {
    return HttpResponse.json(createErrorEnvelope("forbidden", {}, "admin_required"), {
      status: 403,
    });
  }
}

export const sshHistoryFilterAccess = http.get(`*${ROUTES["ssh.list"].path}`, ({ request }) => {
  const filters = new URL(request.url).searchParams;
  if (["person", "system", "serial"].some((key) => filters.get(key))) {
    const denied = denyNonAdmin();
    if (denied) return denied;
  }
  if (getMockScenario() !== "default") return undefined;
  const parsed = listSshCertificatesQuerySchema.safeParse(Object.fromEntries(filters));
  if (!parsed.success) return HttpResponse.json(createErrorEnvelope("validation"), { status: 422 });

  const certificate = {
    serial: "9007199254740993",
    personId: getMockActor().person.id,
    system: "ssh-lab",
    principals: ["lab.deploy"],
    keyFingerprint: "SHA256:demoUserKey",
    caFingerprint: "SHA256:demoCaKey",
    issuedAt: MOCK_NOW,
    validAfter: MOCK_NOW,
    validBefore: "2026-11-27T20:40:00Z",
  } satisfies SshCertificateListResponse["items"][number];
  const { person, system, serial, cursor } = parsed.data;
  const matches =
    (person === undefined || person === certificate.personId) &&
    (system === undefined || system === certificate.system) &&
    (serial === undefined || serial === certificate.serial) &&
    (cursor === undefined || BigInt(cursor) > BigInt(certificate.serial));
  return HttpResponse.json({ items: matches ? [certificate] : [], nextCursor: null });
});

export const sshCaAccess = http.get(`*${ROUTES["systems.sshCa"].path}`, denyNonAdmin);
