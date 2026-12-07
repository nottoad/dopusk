import type { SystemConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  type Clock,
  getSshCa,
  listSshCertificates,
  type OutboxService,
  requestSshCertificate,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";

interface SshHandlersDeps {
  db: DopuskDatabase;
  systems: readonly SystemConfig[];
  clock: Clock;
  outbox: OutboxService;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
}

export function createSshHandlers({
  db,
  systems,
  clock,
  outbox,
  resolveRequestActor,
}: SshHandlersDeps): Pick<ContractHandlers, "ssh.create" | "ssh.list" | "systems.sshCa"> {
  return {
    "ssh.create": async ({ request, body }) =>
      requestSshCertificate(db, await resolveRequestActor(request), body, { clock, outbox }),
    "ssh.list": async ({ request, query }) =>
      listSshCertificates(db, await resolveRequestActor(request), query),
    "systems.sshCa": async ({ request, params }) =>
      getSshCa(await resolveRequestActor(request), systems, params.code),
  };
}
