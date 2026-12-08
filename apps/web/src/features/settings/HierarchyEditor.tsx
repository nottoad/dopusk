import {
  HIERARCHY_VALIDATION_CODES,
  type HierarchyPatch,
  type HierarchyPreviewResponse,
} from "@dopusk/contract";
import type { TranslationKey } from "@dopusk/i18n";
import { Banner, Button, PanelBody, PanelFooter, useToast } from "@dopusk/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { ApiError, getErrorDisplay, type ValidationFieldIssue } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { catalogKeys, grantKeys } from "../../services";
import {
  hierarchyQueryOptions,
  previewHierarchyMutationOptions,
  updateHierarchyMutationOptions,
} from "../../services/hierarchy";

type FieldIssue = { id: string; message: string };

interface HierarchyEditorProps<Draft> {
  initialDraft: Draft;
  revision: number;
  toPatch: (draft: Draft) => HierarchyPatch;
  previewLabel: TranslationKey;
  onClose: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onReload: () => Promise<boolean>;
  issueField: (issue: ValidationFieldIssue, message: string) => FieldIssue;
  renderFields: (draft: Draft, change: (draft: Draft) => void, issues: FieldIssue[]) => ReactNode;
  renderPreview: (preview: HierarchyPreviewResponse) => ReactNode;
}

export function HierarchyEditor<Draft>({
  initialDraft,
  revision,
  toPatch,
  previewLabel,
  onClose,
  onDirtyChange,
  onReload,
  issueField,
  renderFields,
  renderPreview,
}: HierarchyEditorProps<Draft>) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const client = useQueryClient();
  const [baseRevision] = useState(revision);
  const [baseline] = useState(() => toPatch(initialDraft));
  const [draft, setDraft] = useState(initialDraft);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState(false);
  const preview = useMutation(previewHierarchyMutationOptions());
  const save = useMutation(updateHierarchyMutationOptions());

  const patch = toPatch(draft);
  const dirty = JSON.stringify(patch) !== JSON.stringify(baseline);
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const stale =
    revision !== baseRevision || (save.error instanceof ApiError && save.error.is("conflict"));
  const busy = preview.isPending || save.isPending || reloading;
  const error = save.error ?? preview.error;
  const review = preview.isSuccess && !stale ? renderPreview(preview.data) : null;
  const issues =
    error instanceof ApiError && error.is("validation")
      ? error.issues.map((issue) => {
          const code = HIERARCHY_VALIDATION_CODES.find((code) => code === issue.message);
          const message = t(code ? `reason.hierarchy.${code}` : "reason.connector.unknown");
          return { ...issueField(issue, message), key: `${issue.path}:${issue.message}` };
        })
      : [];
  const firstInvalid = issues[0]?.id;
  useEffect(() => {
    if (firstInvalid) document.getElementById(firstInvalid)?.focus();
  }, [firstInvalid]);

  const change = (next: Draft) => {
    setDraft(next);
    preview.reset();
    if (!stale) save.reset();
  };

  const check = () => {
    if (!dirty || busy || stale) return;
    save.reset();
    preview.mutate(patch);
  };

  const commit = () => {
    if (busy || !review || !preview.isSuccess) return;
    save.mutate(
      { ...preview.variables, revision: baseRevision },
      {
        onSuccess: (updated) => {
          client.setQueryData(hierarchyQueryOptions().queryKey, updated);
          void client.invalidateQueries({ queryKey: catalogKeys.all });
          void client.invalidateQueries({ queryKey: grantKeys.all });
          toast.showSuccess(t("hierarchy.saved"));
          onClose();
        },
        onError: (failure) => {
          if (failure instanceof ApiError && (failure.is("conflict") || failure.is("validation"))) {
            preview.reset();
          }
        },
      },
    );
  };

  const reload = async () => {
    setReloading(true);
    setReloadError(false);
    if (await onReload()) {
      onClose();
    } else {
      setReloading(false);
      setReloadError(true);
    }
  };

  return (
    <form
      noValidate
      className="min-w-0"
      onSubmit={(event) => {
        event.preventDefault();
        check();
      }}
    >
      <PanelBody pad className="col gap-ui-16">
        {stale ? (
          <Banner
            tone="warn"
            action={
              <Button busy={reloading} onClick={() => void reload()}>
                {t("hierarchy.reload")}
              </Button>
            }
          >
            {t("hierarchy.error.conflict")}
          </Banner>
        ) : null}
        {reloadError ? <Banner tone="err">{t("reason.connector.unknown")}</Banner> : null}
        {!stale && error ? (
          <div role="alert" className="col gap-ui-4 err-tx">
            {issues.length > 0
              ? t("hierarchy.error.validation")
              : getErrorDisplay(error, locale).description}
            {issues.length > 0 ? (
              <ul className="m-0 list-disc ps-ui-20">
                {issues.map(({ id, message, key }) => (
                  <li key={key}>
                    <a
                      className="underline"
                      href={`#${id}`}
                      onClick={(event) => {
                        event.preventDefault();
                        document.getElementById(id)?.focus();
                      }}
                    >
                      {message}
                    </a>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        <fieldset disabled={busy} className="m-0 min-w-0 border-0 p-0 col gap-ui-12">
          {renderFields(draft, change, issues)}
        </fieldset>
        {preview.isSuccess && !stale && !review ? (
          <Banner tone="err">{t("reason.connector.unknown")}</Banner>
        ) : null}
        {review}
      </PanelBody>
      <PanelFooter
        actions={
          <>
            <Button variant="tertiary" disabled={busy} onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              variant={review ? "secondary" : "primary"}
              busy={preview.isPending}
              busyLabel={t("hierarchy.preview.checking")}
              disabled={!dirty || stale || busy}
            >
              {t(previewLabel)}
            </Button>
            <Button
              variant="primary"
              busy={save.isPending}
              busyLabel={t("common.sending")}
              disabled={!review || busy}
              onClick={commit}
            >
              {t("common.save")}
            </Button>
          </>
        }
      />
    </form>
  );
}
