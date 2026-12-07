import {
  GITHUB_CONNECTOR_SCHEMA,
  githubConnectionSchema,
  parseGitHubObject,
} from "@dopusk/connector-github/schema";
import type { SnapshotObject } from "@dopusk/contract";
import { SelectField, TextField } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";

interface GitHubCatalogFieldsProps {
  idPrefix: string;
  connection: Record<string, unknown> | undefined;
  snapshotObjects: readonly SnapshotObject[];
  isLoadingObjects: boolean;
  objectLocked: boolean;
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

export function GitHubCatalogFields({
  idPrefix,
  connection,
  snapshotObjects,
  isLoadingObjects,
  objectLocked,
  object,
  level,
  maxLevel,
  objectError,
  levelError,
  maxLevelError,
  onObjectChange,
  onLevelChange,
  onMaxLevelChange,
}: GitHubCatalogFieldsProps) {
  const { t } = useI18n();
  const parsed = githubConnectionSchema.safeParse(connection);
  const config = parsed.success ? parsed.data : undefined;
  const objects = snapshotObjects.flatMap(({ kind, externalId, name, forbidden }) => {
    if (!config || kind !== "group" || forbidden) return [];
    const ref = parseGitHubObject(externalId);
    if (!ref || ref.org !== config.org || ref.kind === "repo") return [];
    if (ref.kind === "org" && config.scope?.org !== true) return [];
    if (ref.kind === "team" && config.scope?.teams && !config.scope.teams.includes(ref.slug)) {
      return [];
    }
    return [{ value: externalId, label: name ?? externalId }];
  });
  const currentLabel = objects.find(({ value }) => value === object)?.label ?? object;
  if (object && !objects.some(({ value }) => value === object)) {
    objects.unshift({ value: object, label: currentLabel });
  }
  const levelOptions = (GITHUB_CONNECTOR_SCHEMA.levels?.(object) ?? []).map((value) => ({
    value,
    label:
      value === "member"
        ? t("github.level.member")
        : value === "maintainer"
          ? t("github.level.maintainer")
          : value,
  }));
  const defaultIndex = levelOptions.findIndex(({ value }) => value === level);
  const maxIndex = levelOptions.findIndex(({ value }) => value === maxLevel);
  const defaultOptions = maxIndex < 0 ? levelOptions : levelOptions.slice(0, maxIndex + 1);

  return (
    <div className="col gap-ui-16">
      {objectLocked || objects.length === 0 ? (
        <TextField
          id={`${idPrefix}-github-object`}
          label={t("github.catalog.object")}
          value={currentLabel}
          readOnly
          error={objectError}
          hint={
            objectLocked
              ? t("github.catalog.locked")
              : isLoadingObjects
                ? t("github.catalog.loading")
                : t("github.catalog.empty")
          }
        />
      ) : (
        <SelectField
          id={`${idPrefix}-github-object`}
          label={t("github.catalog.object")}
          value={object}
          options={[{ value: "", label: t("github.catalog.pickObject") }, ...objects]}
          onValueChange={(next) => {
            onObjectChange(next);
            onLevelChange(GITHUB_CONNECTOR_SCHEMA.levels?.(next)?.[0] ?? "");
            onMaxLevelChange("");
          }}
          error={objectError}
        />
      )}
      <SelectField
        id={`${idPrefix}-github-level`}
        label={t("common.defaultAccessLevel")}
        value={level}
        options={[{ value: "", label: t("github.catalog.pickLevel") }, ...defaultOptions]}
        onValueChange={onLevelChange}
        error={levelError}
      />
      <SelectField
        id={`${idPrefix}-github-max-level`}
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
