import type { HierarchyPreviewSystem, NAMING_PATTERN_PRESETS } from "@dopusk/contract";
import type { TranslationKey } from "@dopusk/i18n";
import { Button, Panel, PanelBody, PanelHeader, SelectField, TextField } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { hierarchyQueryOptions } from "../../services/hierarchy";
import { HierarchyEditor } from "../settings/HierarchyEditor";
import { BlockErrorState } from "../shell/StateScreens";

const CUSTOM_PATTERN = "custom";
const MAX_PATTERNS = 3;
const PRESET_LABELS = {
  "{app}-{role}": "hierarchy.pattern.appRole",
  "{app}_{role}": "hierarchy.pattern.appRoleUnderscore",
  "{role}-{app}": "hierarchy.pattern.roleApp",
  "{env}-{app}-{role}": "hierarchy.pattern.envAppRole",
  "{app}-{env}-{role}": "hierarchy.pattern.appEnvRole",
  "{app}/{role}": "hierarchy.pattern.nested",
  "{app}:{role}": "hierarchy.pattern.appRoleColon",
} satisfies Record<(typeof NAMING_PATTERN_PRESETS)[number], TranslationKey>;
const presetLabelKeys = new Map<string, TranslationKey>(Object.entries(PRESET_LABELS));

export function NamingHierarchyPanel({ code }: { code: string }) {
  const { t, locale } = useI18n();
  const query = useQuery(hierarchyQueryOptions());
  const [editing, setEditing] = useState(false);
  const data = query.data;
  const system = data?.systems.find((item) => item.code === code);

  if (!data && query.isError) {
    return (
      <Panel>
        <PanelHeader title={t("hierarchy.system.title")} />
        <BlockErrorState
          description={getErrorDisplay(query.error, locale).description}
          onRetry={() => void query.refetch()}
        />
      </Panel>
    );
  }
  if (!data || !system?.supportsNaming) return null;

  return (
    <Panel>
      <PanelHeader
        title={t("hierarchy.system.title")}
        actions={
          editing ? null : <Button onClick={() => setEditing(true)}>{t("hierarchy.edit")}</Button>
        }
      />
      {editing ? (
        <NamingPatternEditor
          code={code}
          patterns={system.patterns}
          presets={data.presets}
          revision={data.revision}
          onClose={() => setEditing(false)}
          onReload={async () => (await query.refetch()).isSuccess}
        />
      ) : (
        <PanelBody pad>
          {system.patterns.length > 0 ? (
            <ol className="m-0 list-decimal ps-ui-20 col gap-ui-4">
              {system.patterns.map((pattern) => (
                <li key={pattern}>
                  <code className="mono break-words">{pattern}</code>
                </li>
              ))}
            </ol>
          ) : (
            <p className="m-0 mu">{t("hierarchy.system.disabled")}</p>
          )}
        </PanelBody>
      )}
    </Panel>
  );
}

function NamingPatternEditor({
  code,
  patterns,
  presets,
  revision,
  onClose,
  onReload,
}: {
  code: string;
  patterns: string[];
  presets: string[];
  revision: number;
  onClose: () => void;
  onReload: () => Promise<boolean>;
}) {
  const { t } = useI18n();
  const fieldId = useId();
  const nextId = useRef(patterns.length);
  const options = [
    ...presets.map((pattern) => {
      const labelKey = presetLabelKeys.get(pattern);
      return { value: pattern, label: labelKey ? t(labelKey, { pattern }) : pattern };
    }),
    { value: CUSTOM_PATTERN, label: t("hierarchy.pattern.custom") },
  ];

  return (
    <HierarchyEditor
      initialDraft={patterns.map((pattern, id) => ({
        id,
        pattern,
        custom: !presets.includes(pattern),
      }))}
      revision={revision}
      toPatch={(draft) => ({ systems: { [code]: { patterns: draft.map((row) => row.pattern) } } })}
      previewLabel="hierarchy.preview.check"
      onClose={onClose}
      onReload={onReload}
      issueField={({ path }, message) => {
        const prefix = `systems.${code}.patterns.`;
        const index = path.startsWith(prefix) ? Number(path.slice(prefix.length)) : Number.NaN;
        return { id: Number.isInteger(index) ? `${fieldId}-${index}` : fieldId, message };
      }}
      renderFields={(draft, change, issues) => (
        <>
          {draft.map((row, index) => {
            const id = `${fieldId}-${index}`;
            const error = issues.find((issue) => issue.id === id)?.message;
            const replace = (values: { pattern: string; custom: boolean }) =>
              change(
                draft.map((candidate) =>
                  candidate.id === row.id ? { ...row, ...values } : candidate,
                ),
              );
            return (
              <div className="col gap-ui-8" key={row.id}>
                <SelectField
                  id={row.custom ? `${id}-preset` : id}
                  label={t("hierarchy.pattern.label", { number: index + 1 })}
                  options={options}
                  value={row.custom ? CUSTOM_PATTERN : row.pattern}
                  onValueChange={(value) =>
                    replace(
                      value === CUSTOM_PATTERN
                        ? { pattern: row.pattern, custom: true }
                        : { pattern: value, custom: false },
                    )
                  }
                  error={row.custom ? undefined : error}
                />
                {row.custom ? (
                  <TextField
                    id={id}
                    label={t("hierarchy.pattern.custom")}
                    value={row.pattern}
                    error={error}
                    onChange={(event) => replace({ pattern: event.target.value, custom: true })}
                    spellCheck={false}
                  />
                ) : null}
                <Button
                  className="self-start"
                  variant="tertiary"
                  aria-label={t("hierarchy.pattern.remove", { number: index + 1 })}
                  onClick={() => change(draft.filter((candidate) => candidate.id !== row.id))}
                >
                  {t("common.remove")}
                </Button>
              </div>
            );
          })}
          <Button
            id={fieldId}
            className="self-start"
            disabled={draft.length >= MAX_PATTERNS}
            onClick={() => {
              const pattern = presets.find(
                (preset) => !draft.some((row) => row.pattern === preset),
              );
              change([
                ...draft,
                { id: nextId.current++, pattern: pattern ?? "", custom: pattern === undefined },
              ]);
            }}
          >
            {t("hierarchy.pattern.add")}
          </Button>
          <p className="hint m-0">{t("hierarchy.pattern.hint")}</p>
        </>
      )}
      renderPreview={({ systems }) => {
        const result = systems.find((item) => item.code === code);
        return result ? <NamingPreview result={result} /> : null;
      }}
    />
  );
}

function NamingPreview({ result }: { result: HierarchyPreviewSystem }) {
  const { t } = useI18n();
  const { groups, positions, diff, affectedPeople } = result;
  const byId = new Map(positions.map((item) => [item.id, item]));
  const skipped = positions.filter((item) => "skip" in item);
  const linkChanges = [
    { label: "hierarchy.preview.added", pairs: diff.added },
    { label: "hierarchy.preview.removed", pairs: diff.removed },
  ] as const;

  return (
    <section aria-live="polite" className="col gap-ui-8">
      <h3 className="h3">{t("hierarchy.preview.title")}</h3>
      <p className="m-0">
        {t("hierarchy.preview.recognized", {
          matched: positions.length - skipped.length,
          total: positions.length,
        })}
      </p>
      {groups.length > 0 ? (
        <dl className="dl">
          {groups.map(({ key, positions: ids }) => (
            <div key={JSON.stringify(key)}>
              <dt className="break-words">
                {t("hierarchy.preview.group", {
                  name: [...key.context, key.app, key.env, key.team].filter(Boolean).join(" · "),
                  number: key.pattern + 1,
                })}
              </dt>
              <dd>
                <ul className="m-0 col gap-ui-4">
                  {ids.map((id) => {
                    const item = byId.get(id);
                    return item && "match" in item ? (
                      <li key={id} className="break-words">
                        {t("hierarchy.preview.role", { item: item.name, role: item.match.role })}
                      </li>
                    ) : null;
                  })}
                </ul>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {skipped.length > 0 ? (
        <details>
          <summary>{t("hierarchy.preview.unrecognized", { count: skipped.length })}</summary>
          <dl className="dl">
            {skipped.map((item) => (
              <div key={item.id}>
                <dt className="break-words">{item.name}</dt>
                <dd>{t(`reason.hierarchy.${item.skip}`)}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
      <p className="m-0">
        {t("hierarchy.preview.links", { added: diff.added.length, removed: diff.removed.length })}
      </p>
      {linkChanges.map(({ label, pairs }) =>
        pairs.length > 0 ? (
          <details key={label}>
            <summary>{t(label, { count: pairs.length })}</summary>
            <ul className="m-0 list-disc ps-ui-20">
              {pairs.map(({ entitlementId, coveredId }) => (
                <li key={`${entitlementId}-${coveredId}`} className="break-words">
                  {t("hierarchy.preview.link", {
                    covering: byId.get(entitlementId)?.name ?? entitlementId,
                    covered: byId.get(coveredId)?.name ?? coveredId,
                  })}
                </li>
              ))}
            </ul>
          </details>
        ) : null,
      )}
      <p className="hint m-0">{t("hierarchy.preview.people", { count: affectedPeople })}</p>
    </section>
  );
}
