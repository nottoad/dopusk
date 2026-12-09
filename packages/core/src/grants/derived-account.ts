import type { ConnectorAccount, ConnectorSchema } from "@dopusk/connector-kit";
import { VPN_CONNECTOR_TYPE } from "@dopusk/connector-vpn/schema";

// A person has no account row in such a system: the connector addresses the person by login.
export function derivesAccountFromLogin(schema: ConnectorSchema): boolean {
  return schema.type === VPN_CONNECTOR_TYPE && schema.accountDirectory === "derived";
}

export function derivedAccount(person: { readonly login: string }) {
  return { externalId: person.login, login: person.login } satisfies ConnectorAccount;
}
