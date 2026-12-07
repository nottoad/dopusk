import type { SystemConfig } from "@dopusk/config";
import type { ConnectorSchema, ConnectorSchemaMap } from "@dopusk/connector-kit";
import { getConnectorSchema } from "@dopusk/core";

// Keyed by system code so that forbiddenRoles from each system connection apply.
export function buildConnectorSchemaMap(systems: readonly SystemConfig[]): ConnectorSchemaMap {
  const entries: [string, ConnectorSchema][] = [];
  for (const system of systems) {
    const schema = getConnectorSchema(system.type, system.connection);
    if (schema) {
      entries.push([system.code, schema]);
    }
  }
  return Object.fromEntries(entries);
}
