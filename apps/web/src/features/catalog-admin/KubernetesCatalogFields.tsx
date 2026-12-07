import {
  kubernetesConnectionSchema,
  kubernetesObjectLevels,
  scopedNamespace,
} from "@dopusk/connector-kubernetes/schema";
import type { SnapshotObject } from "@dopusk/contract";
import { SelectField, TextField } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";

interface KubernetesCatalogFieldsProps {
  idPrefix: string;
  connection: Record<string, unknown> | undefined;
  snapshotObjects: readonly SnapshotObject[];
  isLoadingObjects: boolean;
  namespaceLocked: boolean;
  object: string;
  level: string;
  maxLevel: string;
  objectError?: string;
  levelError?: string;
  maxLevelError?: string;
  onObjectChange: (object: string) => void;
  onLevelChange: (level: string) => void;
  onMaxLevelChange: (level: string) => void;
}

export function KubernetesCatalogFields({
  idPrefix,
  connection,
  snapshotObjects,
  isLoadingObjects,
  namespaceLocked,
  object,
  level,
  maxLevel,
  objectError,
  levelError,
  maxLevelError,
  onObjectChange,
  onLevelChange,
  onMaxLevelChange,
}: KubernetesCatalogFieldsProps) {
  const { t } = useI18n();
  const parsed = kubernetesConnectionSchema.safeParse(connection);
  const config = parsed.success ? parsed.data : undefined;
  const clusterAllowed = config?.scope.cluster === true;
  const clusterLabel = t("catalogAdmin.form.kubernetesCluster");
  const objectLabel = t("catalogAdmin.form.kubernetesObject");
  const namespaces = snapshotObjects.flatMap(({ kind, externalId, forbidden }) => {
    if (!config || kind !== "group" || forbidden) return [];
    const namespace = scopedNamespace(externalId, config);
    return namespace ? [{ value: externalId, label: namespace }] : [];
  });
  const objects = clusterAllowed
    ? [{ value: "cluster", label: clusterLabel }, ...namespaces]
    : namespaces;
  const selectedLabel = object === "cluster" ? clusterLabel : object.replace(/^ns:/, "");
  const levels = config ? kubernetesObjectLevels(object, config) : null;
  const levelOptions = (levels ?? []).map((value) => ({ value, label: value }));
  const defaultIndex = levelOptions.findIndex(({ value }) => value === level);
  const maxIndex = levelOptions.findIndex(({ value }) => value === maxLevel);
  const defaultOptions = maxIndex < 0 ? levelOptions : levelOptions.slice(0, maxIndex + 1);
  function changeObject(next: string) {
    onObjectChange(next);
    const nextLevels = config ? kubernetesObjectLevels(next, config) : null;
    const nextDefault = nextLevels?.indexOf(level) ?? -1;
    const nextMax = nextLevels?.indexOf(maxLevel) ?? -1;
    if (level && nextDefault < 0) onLevelChange("");
    if (maxLevel && (nextMax < 0 || nextMax < nextDefault)) onMaxLevelChange("");
  }

  return (
    <div className="col gap-ui-16">
      {namespaceLocked || objects.length === 0 ? (
        <TextField
          id={`${idPrefix}-kubernetes-namespace`}
          label={objectLabel}
          value={selectedLabel}
          readOnly
          error={objectError}
          hint={
            namespaceLocked
              ? t("catalogAdmin.form.kubernetesObjectLocked")
              : isLoadingObjects
                ? t("catalogAdmin.form.kubernetesNamespacesLoading")
                : t("catalogAdmin.form.kubernetesNamespacesEmpty")
          }
        />
      ) : (
        <SelectField
          id={`${idPrefix}-kubernetes-namespace`}
          label={objectLabel}
          value={object}
          options={[
            {
              value: "",
              label: t(
                clusterAllowed
                  ? "catalogAdmin.form.kubernetesObjectPick"
                  : "catalogAdmin.form.kubernetesNamespacePick",
              ),
            },
            ...objects,
          ]}
          onValueChange={changeObject}
          error={objectError}
        />
      )}
      <SelectField
        id={`${idPrefix}-kubernetes-level`}
        label={t("common.defaultAccessLevel")}
        value={level}
        options={[
          { value: "", label: t("catalogAdmin.form.kubernetesLevelPick") },
          ...defaultOptions,
        ]}
        onValueChange={onLevelChange}
        error={levelError}
      />
      <SelectField
        id={`${idPrefix}-kubernetes-max-level`}
        label={t("common.maxAccessLevel")}
        value={maxLevel}
        options={[
          { value: "", label: t("common.defaultAccessLevelOnly") },
          ...levelOptions.slice(Math.max(0, defaultIndex)),
        ]}
        onValueChange={onMaxLevelChange}
        error={maxLevelError}
      />
    </div>
  );
}
