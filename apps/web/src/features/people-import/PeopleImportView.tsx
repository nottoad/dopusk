import type { PeopleImportPreviewResponse } from "@dopusk/contract";
import { formatNumber } from "@dopusk/i18n";
import {
  Button,
  Checkbox,
  FilterSelect,
  PageHead,
  Panel,
  PanelBody,
  PanelHeader,
  SkeletonRows,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminSystemsQueryOptions,
  meQueryOptions,
  peopleImportApplyMutationOptions,
  peopleImportPreviewQueryOptions,
  peopleKeys,
} from "../../services";
import { BlockErrorState, NoAccessState } from "../shell/StateScreens";
import { SnapshotData } from "../snapshot/SnapshotData";

export function supportsPeopleImport(type: string): boolean {
  return ["keycloak", "gitlab", "github", "google-workspace", "sentry"].includes(type);
}

type Candidate = PeopleImportPreviewResponse["candidates"][number];

function defaultSelection(candidates: Candidate[]): string[] {
  return candidates
    .filter(
      (row) =>
        row.state !== "possible_duplicate" && (row.kind === "employee" || row.kind === "guest"),
    )
    .map((row) => row.externalId);
}

export function PeopleImportView({
  system,
  onSystemChange,
}: {
  system: string;
  onSystemChange: (system: string) => void;
}) {
  const { t, locale } = useI18n();
  const me = useQuery(meQueryOptions());
  const systems = useQuery({ ...adminSystemsQueryOptions(), enabled: me.data?.role === "admin" });
  if (me.data && me.data.role !== "admin") return <NoAccessState requiredAccess="admin" />;
  const choices = (systems.data?.items ?? []).filter((item) => supportsPeopleImport(item.type));
  const selectedSystem = choices.find((item) => item.code === system);
  return (
    <div className="stack">
      <PageHead
        crumbs={
          <>
            <Link to="/people">{t("people.title")}</Link>
            <span aria-hidden="true">/</span>
            <span>{t("peopleImport.title")}</span>
          </>
        }
        title={t("peopleImport.title")}
        lead={t("peopleImport.lead")}
      />
      <Panel>
        <PanelHeader title={t("peopleImport.system")} />
        <PanelBody pad>
          {me.isLoading || systems.isLoading ? (
            <SkeletonRows rows={1} />
          ) : me.isError ? (
            <BlockErrorState
              description={getErrorDisplay(me.error, locale).description}
              onRetry={() => void me.refetch()}
            />
          ) : systems.isError ? (
            <BlockErrorState
              description={getErrorDisplay(systems.error, locale).description}
              onRetry={() => void systems.refetch()}
            />
          ) : (
            <FilterSelect
              ariaLabel={t("peopleImport.system")}
              value={selectedSystem?.code ?? ""}
              options={[
                { value: "", label: t("peopleImport.chooseSystem") },
                ...choices.map((item) => ({ value: item.code, label: item.name })),
              ]}
              onValueChange={onSystemChange}
            />
          )}
        </PanelBody>
      </Panel>
      {selectedSystem ? (
        <ImportPreview key={selectedSystem.code} system={selectedSystem.code} />
      ) : null}
    </div>
  );
}

function ImportPreview({ system }: { system: string }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const preview = useQuery(peopleImportPreviewQueryOptions(system));
  const [selected, setSelected] = useState<string[]>([]);
  const [duplicates, setDuplicates] = useState(false);
  const apply = useMutation({
    ...peopleImportApplyMutationOptions(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
    },
  });
  useEffect(() => {
    if (preview.data) setSelected(defaultSelection(preview.data.candidates));
  }, [preview.data]);
  const toggle = (id: string, checked: boolean) =>
    setSelected((previous) =>
      checked ? [...previous, id] : previous.filter((item) => item !== id),
    );
  if (preview.isFetching)
    return (
      <Panel>
        <PanelBody>
          <SkeletonRows rows={3} />
        </PanelBody>
      </Panel>
    );
  if (preview.isError || !preview.data)
    return (
      <Panel>
        <BlockErrorState
          description={
            preview.error instanceof ApiError && preview.error.is("validation")
              ? t("peopleImport.validationError")
              : getErrorDisplay(preview.error, locale).description
          }
          onRetry={() => void preview.refetch()}
        />
      </Panel>
    );
  const data = preview.data;
  const applyError = apply.isError
    ? apply.error instanceof ApiError && apply.error.is("validation")
      ? t("peopleImport.validationError")
      : apply.error instanceof ApiError && apply.error.is("conflict")
        ? t("peopleImport.conflictError")
        : getErrorDisplay(apply.error, locale).description
    : null;
  const action = (mobile: boolean) => (
    <Button
      size={mobile ? "lg" : undefined}
      disabled={selected.length === 0 || selected.length > 1000 || apply.isPending}
      onClick={() =>
        apply.mutate({
          system,
          externalIds: selected,
          createPossibleDuplicates: duplicates,
        })
      }
    >
      {t("peopleImport.apply", { count: formatNumber(selected.length, locale) })}
    </Button>
  );
  return (
    <Panel>
      <PanelHeader title={t(apply.data ? "peopleImport.result" : "peopleImport.preview")} />
      <PanelBody pad>
        {apply.data ? (
          <div className="stack">
            <p>
              {t("peopleImport.resultCounts", {
                created: formatNumber(apply.data.created, locale),
                linked: formatNumber(apply.data.linked, locale),
                skipped: formatNumber(apply.data.skipped.length, locale),
              })}
            </p>
            <Skipped rows={apply.data.skipped} />
            <Button
              variant="secondary"
              onClick={() => {
                apply.reset();
                void preview.refetch();
              }}
            >
              {t("peopleImport.refresh")}
            </Button>
          </div>
        ) : (
          <div className="stack">
            <SnapshotData snapshotAt={data.snapshotAt} snapshotMissing={data.snapshotMissing} />
            <div>
              <Button
                variant="secondary"
                size="sm"
                disabled={apply.isPending}
                onClick={() => void preview.refetch()}
              >
                {t("peopleImport.refresh")}
              </Button>
            </div>
            <p>{t("peopleImport.signInNote")}</p>
            {data.snapshotMissing ? <p>{t("peopleImport.snapshotMissing")}</p> : null}
            {data.candidates.length === 0 ? (
              <p>{t("peopleImport.empty")}</p>
            ) : (
              <div className="tbl-scroll">
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>{t("peopleImport.account")}</th>
                      <th>{t("peopleImport.kind")}</th>
                      <th>{t("peopleImport.action")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.candidates.map((row, index) => (
                      <tr key={row.externalId}>
                        <td className="min-w-0 wrap-anywhere">
                          <div className="min-w-0 wrap-anywhere">
                            <Checkbox
                              id={`people-import-account-${index}`}
                              label={row.fullName || row.login || row.externalId}
                              checked={selected.includes(row.externalId)}
                              onCheckedChange={(checked) => toggle(row.externalId, checked)}
                            />
                          </div>
                          <div className="sm mu min-w-0 wrap-anywhere">
                            {[row.login, row.email].filter(Boolean).join(" · ")}
                          </div>
                        </td>
                        <td className="min-w-0 wrap-anywhere" data-label={t("peopleImport.kind")}>
                          <span className="min-w-0 wrap-anywhere">
                            {t(`peopleImport.kind.${row.kind}`)}
                          </span>
                        </td>
                        <td className="min-w-0 wrap-anywhere" data-label={t("peopleImport.action")}>
                          <span className="min-w-0 wrap-anywhere">
                            {t(`peopleImport.state.${row.state}`)}
                            {row.person
                              ? ` · ${row.person.fullName}`
                              : row.candidate
                                ? ` · ${row.candidate.fullName}`
                                : null}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <Skipped rows={data.skipped} />
            <Checkbox
              id="people-import-duplicates"
              label={t("peopleImport.allowDuplicates")}
              checked={duplicates}
              onCheckedChange={setDuplicates}
            />
            {selected.length > 1000 ? <p>{t("peopleImport.tooMany")}</p> : null}
            {applyError ? (
              <p className="d-only" role="alert">
                {applyError}
              </p>
            ) : null}
            <div className="d-only">{action(false)}</div>
            <div className="m-bar flex-wrap">
              {applyError ? (
                <p className="w-full" role="alert">
                  {applyError}
                </p>
              ) : null}
              {action(true)}
            </div>
          </div>
        )}
      </PanelBody>
    </Panel>
  );
}

function Skipped({ rows }: { rows: PeopleImportPreviewResponse["skipped"] }) {
  const { t } = useI18n();
  if (!rows.length) return null;
  return (
    <div>
      <p>{t("peopleImport.skipped")}</p>
      <ul>
        {rows.map((row) => (
          <li className="min-w-0 wrap-anywhere" key={`${row.externalId}-${row.reason}`}>
            {row.login || row.externalId}: {t(`peopleImport.reason.${row.reason}`)}
          </li>
        ))}
      </ul>
    </div>
  );
}
