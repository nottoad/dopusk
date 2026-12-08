import {
  Button,
  Panel,
  PanelBody,
  PanelHeader,
  SkeletonRows,
  Tabs,
  TextAreaField,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { hierarchyQueryOptions } from "../../services/hierarchy";
import { BlockErrorState } from "../shell/StateScreens";
import { HierarchyEditor } from "./HierarchyEditor";
import {
  parseRoleLevels,
  RoleLevelsBuilder,
  RoleLevelsList,
  roleLevelDomId,
  roleLevelIssueTarget,
  serializeRoleLevels,
} from "./RoleLevelsBuilder";

type RoleLevelsMode = "builder" | "text";

export function RoleLevelsPanel({
  systemNames,
  onDirtyChange,
}: {
  systemNames: ReadonlyMap<string, string>;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const fieldId = useId();
  const query = useQuery(hierarchyQueryOptions());
  const [editing, setEditing] = useState(false);
  const [mode, setMode] = useState<RoleLevelsMode>("builder");
  const data = query.data;
  const text = data ? serializeRoleLevels(data.levels) : "";

  return (
    <Panel>
      {editing && data ? (
        <PanelHeader>
          <h2 className="h2">{t("hierarchy.levels.title")}</h2>
          <span className="sp" />
          <Tabs<RoleLevelsMode>
            ariaLabel={t("hierarchy.levels.modeAria")}
            value={mode}
            onValueChange={setMode}
            items={[
              { value: "builder", label: t("hierarchy.levels.modeBuilder") },
              { value: "text", label: t("hierarchy.levels.modeText") },
            ]}
          />
        </PanelHeader>
      ) : (
        <PanelHeader
          title={t("hierarchy.levels.title")}
          actions={
            data ? (
              <Button
                onClick={() => {
                  setMode("builder");
                  setEditing(true);
                }}
              >
                {t("hierarchy.edit")}
              </Button>
            ) : null
          }
        />
      )}
      {editing && data ? (
        <HierarchyEditor
          initialDraft={text}
          revision={data.revision}
          toPatch={(draft) => ({ levels: parseRoleLevels(draft) })}
          previewLabel="hierarchy.preview.checkImpact"
          onClose={() => setEditing(false)}
          onDirtyChange={onDirtyChange}
          onReload={async () => (await query.refetch()).isSuccess}
          issueField={({ path }, message) => {
            const target = roleLevelIssueTarget(path);
            if (!target) return { id: fieldId, message };
            const number = target.level + 1;
            if (mode === "text") {
              return { id: fieldId, message: t("hierarchy.levels.rowError", { number, message }) };
            }
            return {
              id: roleLevelDomId(fieldId, target.level, target.word),
              message: t("hierarchy.levels.stepError", { number, message }),
            };
          }}
          renderFields={(draft, change, issues) =>
            mode === "builder" ? (
              <RoleLevelsBuilder
                id={fieldId}
                levels={parseRoleLevels(draft)}
                issues={issues}
                onChange={(levels) => change(serializeRoleLevels(levels))}
              />
            ) : (
              <TextAreaField
                id={fieldId}
                label={t("hierarchy.levels.title")}
                rows={8}
                hint={t("hierarchy.levels.hint")}
                error={issues[0]?.message}
                value={draft}
                onChange={(event) => change(event.target.value)}
                spellCheck={false}
              />
            )
          }
          renderPreview={({ systems }) => (
            <section aria-live="polite" className="col gap-ui-8">
              <h3 className="h3">{t("hierarchy.preview.title")}</h3>
              {systems.length > 0 ? (
                <dl className="dl">
                  {systems.map(({ code, diff, affectedPeople }) => (
                    <div key={code}>
                      <dt>{systemNames.get(code) ?? code}</dt>
                      <dd className="col gap-ui-4">
                        <span>
                          {t("hierarchy.preview.links", {
                            added: diff.added.length,
                            removed: diff.removed.length,
                          })}
                        </span>
                        <span className="hint">
                          {t("hierarchy.preview.people", { count: affectedPeople })}
                        </span>
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="m-0 mu">{t("hierarchy.preview.noSystems")}</p>
              )}
            </section>
          )}
        />
      ) : data ? (
        <PanelBody pad>
          <RoleLevelsList levels={data.levels} />
        </PanelBody>
      ) : query.isError ? (
        <PanelBody pad>
          <BlockErrorState
            description={getErrorDisplay(query.error, locale).description}
            onRetry={() => void query.refetch()}
          />
        </PanelBody>
      ) : (
        <PanelBody pad>
          <SkeletonRows rows={3} />
        </PanelBody>
      )}
    </Panel>
  );
}
