import { Button, Panel, PanelBody, PanelHeader, SkeletonRows, TextAreaField } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { hierarchyQueryOptions } from "../../services/hierarchy";
import { BlockErrorState } from "../shell/StateScreens";
import { HierarchyEditor } from "./HierarchyEditor";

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
  const data = query.data;
  const text = data?.levels.map((level) => level.join(", ")).join("\n") ?? "";

  return (
    <Panel>
      <PanelHeader
        title={t("hierarchy.levels.title")}
        actions={
          data && !editing ? (
            <Button onClick={() => setEditing(true)}>{t("hierarchy.edit")}</Button>
          ) : null
        }
      />
      {editing && data ? (
        <HierarchyEditor
          initialDraft={text}
          revision={data.revision}
          toPatch={(draft) => ({
            levels: draft
              .trimEnd()
              .split(/\r?\n/)
              .map((line) => line.split(",").map((word) => word.trim())),
          })}
          previewLabel="hierarchy.preview.checkImpact"
          onClose={() => setEditing(false)}
          onDirtyChange={onDirtyChange}
          onReload={async () => (await query.refetch()).isSuccess}
          issueField={({ path }, message) => {
            const line = /^levels\.(\d+)/.exec(path);
            return {
              id: fieldId,
              message: line
                ? t("hierarchy.levels.rowError", { number: Number(line[1]) + 1, message })
                : message,
            };
          }}
          renderFields={(draft, change, issues) => (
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
          )}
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
          <ol className="m-0 list-inside list-decimal col gap-ui-4">
            {data.levels.map((words) => (
              <li key={words.join(",")} className="wrap-anywhere">
                {words.join(", ")}
              </li>
            ))}
          </ol>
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
