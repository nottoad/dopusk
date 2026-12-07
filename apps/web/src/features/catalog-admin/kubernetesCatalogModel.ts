import { createKubernetesConnectorSchema } from "@dopusk/connector-kubernetes/schema";
import type { TranslationKey } from "@dopusk/i18n";

interface KubernetesCatalogValues {
  externalObject: string;
  kubernetesLevel: string;
  kubernetesMaxLevel: string;
}

export function kubernetesExternalRef(values: KubernetesCatalogValues) {
  return {
    object: values.externalObject,
    level: values.kubernetesLevel,
    maxLevel: values.kubernetesMaxLevel || undefined,
  };
}

const refIssues: Record<string, [keyof KubernetesCatalogValues, TranslationKey]> = {
  object: ["externalObject", "catalogAdmin.err.kubernetesObject"],
  level: ["kubernetesLevel", "catalogAdmin.err.kubernetesLevel"],
  maxLevel: ["kubernetesMaxLevel", "catalogAdmin.err.kubernetesMaxLevel"],
};

export function kubernetesCatalogIssues(
  values: KubernetesCatalogValues,
  connection: Record<string, unknown> | undefined,
) {
  const parsed = createKubernetesConnectorSchema(connection ?? {}).externalRef.safeParse(
    kubernetesExternalRef(values),
  );
  return parsed.success
    ? []
    : parsed.error.issues.flatMap(({ path }) => {
        const issue = typeof path[0] === "string" ? refIssues[path[0]] : undefined;
        return issue ? [issue] : [];
      });
}
