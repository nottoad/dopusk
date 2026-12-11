import type { ContractMockController } from "@dopusk/contract/testing";

// The package catalog shares its prefix with the catalog item route, which the catalog sections
// would answer as an unknown item, so this section answers it first.
export function createBundleMockHandlers(handlerMap: ContractMockController["handlerMap"]) {
  return [handlerMap["catalogBundles.list"], handlerMap["catalogBundles.get"]];
}
