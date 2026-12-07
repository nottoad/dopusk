import type { ClockLike } from "@dopusk/config";
import type { Connector, ConnectorContext } from "@dopusk/connector-kit";
import {
  type IssuedSshCertificate,
  type IssueSshCertificateInput,
  issueSshCertificate,
} from "./certificate";
import {
  configuredSshPrincipals,
  createSshCaConnectorSchema,
  type SshCaExternalRef,
  sshCaConnectionSchema,
} from "./schema";
import { createSshCaSigner, type SshCaSigner } from "./signer";

export type { IssuedSshCertificate, IssueSshCertificateInput } from "./certificate";
export { SSH_CA_CONNECTOR_TYPE } from "./schema";

export interface SshCaConnector extends Connector<SshCaExternalRef> {
  issueSshCertificate(input: IssueSshCertificateInput): Promise<IssuedSshCertificate>;
}

export function createSshCaConnector(context: ConnectorContext, clock: ClockLike): SshCaConnector {
  const config = sshCaConnectionSchema.parse(context.connection);
  const schema = createSshCaConnectorSchema(config);
  let signer: Promise<SshCaSigner> | undefined;
  const getSigner = () => {
    signer ??= createSshCaSigner(context.secrets.caPrivateKeyEnv, config.caPublicKey);
    return signer;
  };

  return {
    describe: () => schema,
    async check() {
      try {
        await getSigner();
        return { reachable: true, warnings: [], missingPermissions: [] };
      } catch {
        return {
          reachable: true,
          warnings: ["credentials_rejected"],
          missingPermissions: ["authentication"],
          error: { code: "system_denied" },
          credentialsRejected: true,
        };
      }
    },
    async listObjects() {
      return configuredSshPrincipals(config).map((principal) => ({
        kind: "group",
        externalId: principal,
        name: principal,
        attrs: {},
      }));
    },
    async listMembers() {
      return [];
    },
    async grant(_account, ref) {
      schema.externalRef.parse(ref);
      return { result: "already" };
    },
    async revoke() {
      return { result: "already" };
    },
    async ensureAccount(person) {
      return { result: "already", account: { externalId: person.login, login: person.login } };
    },
    async issueSshCertificate(input) {
      return issueSshCertificate(await getSigner(), config, clock, input);
    },
  };
}
