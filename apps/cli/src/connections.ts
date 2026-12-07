import { type AppConfig, getConfigSecretValues } from "@dopusk/config";
import { validateConfiguredConnections as validateConnections } from "@dopusk/core";

export function validateConfiguredConnections(
  config: AppConfig,
  secretValues: readonly string[] = getConfigSecretValues(config),
): void {
  validateConnections(config.systems, secretValues);
}
