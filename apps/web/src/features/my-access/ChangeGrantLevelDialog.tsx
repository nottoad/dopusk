import {
  type CatalogDetail,
  gitlabImportAccessLevelSchema,
  type PersonSummary,
} from "@dopusk/contract";
import { Button, FormDialog, SelectField, TextField, useToast } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  catalogDetailQueryOptions,
  catalogKeys,
  changeGrantLevelMutationOptions,
  grantKeys,
  meQueryOptions,
  peopleKeys,
  requestKeys,
  useEffectiveSettings,
} from "../../services";
import { accessLevelLabel } from "../request-form/accessLevel";

interface ChangeGrantLevelDialogProps {
  grant: {
    id: number;
    level?: string;
    entitlement: { id: number; name: string };
  };
  person?: Pick<PersonSummary, "id" | "fullName">;
  onClose: () => void;
}

export function hasAlternateLevel(detail: CatalogDetail | undefined, current?: string): boolean {
  return Boolean(!detail?.retired && detail?.levels?.some((level) => level !== current));
}

export function ChangeGrantLevelDialog({ grant, person, onClose }: ChangeGrantLevelDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const catalogQuery = useQuery(catalogDetailQueryOptions(grant.entitlement.id));
  const me = useQuery(meQueryOptions()).data;
  const settings = useEffectiveSettings().data;
  const detail = catalogQuery.data;
  const mutation = useMutation(changeGrantLevelMutationOptions());
  const [level, setLevel] = useState(grant.level ?? "");
  const [justification, setJustification] = useState("");

  const allowed = detail?.levels ?? [];
  const current = grant.level ?? "";
  const options = allowed.includes(current) ? allowed : [current, ...allowed];
  const canChooseLevel = hasAlternateLevel(detail, grant.level);
  const canSubmit = canChooseLevel && allowed.includes(level) && level !== grant.level;
  const justificationRequired =
    detail !== undefined &&
    (settings?.justificationRequired[detail.approvalClass] ??
      detail.approvalClass === "privileged");

  const isOwner =
    me?.owns.includes(grant.entitlement.id) ||
    detail?.owners.some((owner) => owner.id === me?.person.id);
  const holderId = person?.id ?? me?.person.id;
  const isPeer =
    holderId !== me?.person.id && detail?.owners.some((owner) => owner.id === holderId);
  const currentIndex = grant.level === undefined ? -1 : allowed.indexOf(grant.level);
  const gitlabLevels: readonly string[] = gitlabImportAccessLevelSchema.options;
  const downgrade =
    currentIndex >= 0
      ? allowed.indexOf(level) < currentIndex
      : grant.level !== undefined &&
        gitlabLevels.includes(level) &&
        gitlabLevels.indexOf(level) < gitlabLevels.indexOf(grant.level);
  const appliesDirectly = downgrade && (me?.role === "admin" || (isOwner && !isPeer));

  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open && !mutation.isPending) onClose();
      }}
      title={t("myAccess.level.title", { resource: grant.entitlement.name })}
      description={person ? t("myAccess.level.forPerson", { name: person.fullName }) : undefined}
    >
      <form
        className="col gap-ui-16"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSubmit || mutation.isPending) return;
          const reason = justification.trim();
          if (justificationRequired && !reason) return;
          mutation.mutate(
            { id: grant.id, body: { level, ...(reason ? { justification: reason } : {}) } },
            {
              onSuccess: (request) => {
                void queryClient.invalidateQueries({ queryKey: grantKeys.all });
                void queryClient.invalidateQueries({ queryKey: requestKeys.all });
                void queryClient.invalidateQueries({
                  queryKey: catalogKeys.holders(grant.entitlement.id).slice(0, 3),
                });
                if (holderId !== undefined) {
                  void queryClient.invalidateQueries({ queryKey: peopleKeys.detail(holderId) });
                }
                toast.showSuccess(
                  t(request.status === "pending" ? "myAccess.level.sent" : "myAccess.level.queued"),
                  {
                    label: t("common.open"),
                    onClick: () =>
                      void navigate({ to: "/requests/$id", params: { id: String(request.id) } }),
                  },
                );
                onClose();
              },
            },
          );
        }}
      >
        {canChooseLevel ? (
          <>
            <SelectField
              id="grant-level"
              label={t("common.accessLevel")}
              value={level}
              options={options.map((value) => ({
                value,
                label:
                  value === ""
                    ? t("myAccess.level.choose")
                    : value === grant.level
                      ? t("myAccess.level.current", { level: accessLevelLabel(value, t) })
                      : accessLevelLabel(value, t),
              }))}
              onValueChange={(value) => {
                if (!mutation.isPending) {
                  mutation.reset();
                  setLevel(value);
                }
              }}
            />
            <TextField
              id="grant-level-justification"
              label={t("myAccess.extend.justificationLabel")}
              hint={t(
                justificationRequired
                  ? "myAccess.level.justificationRequired"
                  : "myAccess.level.justificationOptional",
              )}
              value={justification}
              disabled={mutation.isPending}
              required={justificationRequired}
              onChange={(event) => setJustification(event.target.value)}
            />
            {canSubmit ? (
              <p className="sm mu">
                {t(appliesDirectly ? "myAccess.level.directHint" : "myAccess.level.approvalHint")}
              </p>
            ) : null}
          </>
        ) : catalogQuery.isPending ? (
          <p role="status">{t("common.loadingMore")}</p>
        ) : catalogQuery.isError ? (
          <p className="hint err-tx" role="alert">
            {getErrorDisplay(catalogQuery.error, locale).description}
          </p>
        ) : (
          <p>{t("myAccess.level.unavailable")}</p>
        )}
        {mutation.isError ? (
          <p className="hint err-tx" role="alert">
            {getErrorDisplay(mutation.error, locale).description}
          </p>
        ) : null}
        <div className="dialog-actions">
          <Button variant="secondary" disabled={mutation.isPending} onClick={onClose}>
            {t("common.back")}
          </Button>
          {catalogQuery.isError && !canChooseLevel ? (
            <Button variant="primary" size="md" onClick={() => void catalogQuery.refetch()}>
              {t("common.retry")}
            </Button>
          ) : (
            <Button
              type="submit"
              variant="primary"
              size="md"
              disabled={!canSubmit || (justificationRequired && !justification.trim())}
              busy={mutation.isPending}
              busyLabel={t("common.sending")}
            >
              {t(
                !canSubmit
                  ? "myAccess.level.action"
                  : appliesDirectly
                    ? "myAccess.level.lower"
                    : "myAccess.level.sendForApproval",
              )}
            </Button>
          )}
        </div>
      </form>
    </FormDialog>
  );
}
