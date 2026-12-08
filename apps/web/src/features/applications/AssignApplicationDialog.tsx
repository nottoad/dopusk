import { ConfirmDialog, SelectField, useToast } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  applicationKeys,
  assignApplicationMutationOptions,
  catalogApplicationsQueryOptions,
  catalogKeys,
  setEntitlementApplicationMutationOptions,
} from "../../services";
import { applicationOptions } from "./applicationOptions";

export interface AssignApplicationDialogProps {
  // An empty list keeps the dialog closed.
  entitlementIds: readonly number[];
  currentApplicationId?: string;
  onClose: () => void;
}

export function AssignApplicationDialog({
  entitlementIds,
  currentApplicationId,
  onClose,
}: AssignApplicationDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const applicationsQuery = catalogApplicationsQueryOptions();
  const { data: applications } = useQuery(applicationsQuery);
  const assignMutation = useMutation(assignApplicationMutationOptions());
  const setApplicationMutation = useMutation(setEntitlementApplicationMutationOptions());
  const [applicationId, setApplicationId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const open = entitlementIds.length > 0;

  useEffect(() => {
    if (open) {
      setApplicationId(currentApplicationId ?? "");
      setError(null);
    }
  }, [open, currentApplicationId]);

  // One access item takes its own route; several take the bulk assignment.
  const [only] = entitlementIds;
  const request = () =>
    entitlementIds.length === 1 && only !== undefined
      ? setApplicationMutation.mutateAsync({
          id: only,
          body: { applicationId: applicationId || null },
        })
      : assignMutation.mutateAsync({
          entitlementIds: [...entitlementIds],
          applicationId: applicationId || null,
        });

  const confirm = () => {
    setError(null);
    request()
      .then(async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: catalogKeys.all }),
          queryClient.invalidateQueries({ queryKey: applicationKeys.all }),
        ]);
        onClose();
        toast.showSuccess(t("applications.toast.assigned"));
      })
      .catch((cause: unknown) => setError(getErrorDisplay(cause, locale).description));
  };

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !assignMutation.isPending && !setApplicationMutation.isPending) onClose();
      }}
      title={t("applications.assign.title")}
      description={t(
        entitlementIds.length === 1 ? "applications.assign.bodyOne" : "applications.assign.body",
      )}
      confirmLabel={t("applications.assign.confirm")}
      cancelLabel={t("common.back")}
      busy={assignMutation.isPending || setApplicationMutation.isPending}
      busyLabel={t("common.sending")}
      error={error ?? undefined}
      onConfirm={confirm}
    >
      <SelectField
        id="assign-application-select"
        label={t("applications.label")}
        options={applicationOptions(applications?.items, t("applications.assign.none"))}
        value={applicationId}
        onValueChange={setApplicationId}
      />
    </ConfirmDialog>
  );
}
