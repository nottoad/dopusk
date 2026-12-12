import { ConfirmDialog, TextAreaField, useToast } from "@dopusk/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  peopleKeys,
  retireMyServiceIdentityMutationOptions,
  retireServiceIdentityAsAdminMutationOptions,
  serviceIdentitiesKeys,
} from "../../services";

export interface RetireServiceIdentityTarget {
  id: number;
  fullName: string;
  login: string;
}

export interface RetireServiceIdentityDialogProps {
  open: boolean;
  target: RetireServiceIdentityTarget | null;
  scope: "me" | "admin";
  onOpenChange: (open: boolean) => void;
  onRetired?: () => void;
}

export function RetireServiceIdentityDialog({
  open,
  target,
  scope,
  onOpenChange,
  onRetired,
}: RetireServiceIdentityDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const retireMine = useMutation(retireMyServiceIdentityMutationOptions());
  const retireAdmin = useMutation(retireServiceIdentityAsAdminMutationOptions());
  const mutation = scope === "admin" ? retireAdmin : retireMine;

  const [justification, setJustification] = useState("");
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setJustification("");
    setError(undefined);
  }, [open]);

  if (!target) return null;

  const handleConfirm = () => {
    setError(undefined);
    const trimmed = justification.trim();
    mutation.mutate(
      {
        id: target.id,
        body: trimmed.length > 0 ? { justification: trimmed } : {},
      },
      {
        onSuccess: () => {
          void queryClient.invalidateQueries({ queryKey: serviceIdentitiesKeys.all });
          void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
          toast.showSuccess(t("serviceIdentities.retire.toast", { name: target.fullName }));
          onOpenChange(false);
          onRetired?.();
        },
        onError: (err) => {
          setError(getErrorDisplay(err, locale).description);
        },
      },
    );
  };

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!mutation.isPending) onOpenChange(next);
      }}
      title={t("serviceIdentities.retire.title", { name: target.fullName })}
      description={t("serviceIdentities.retire.description")}
      confirmLabel={t("serviceIdentities.retire.confirm")}
      cancelLabel={t("common.keep")}
      intent="destructive"
      busy={mutation.isPending}
      busyLabel={t("serviceIdentities.retire.busy")}
      error={error}
      onConfirm={handleConfirm}
    >
      <TextAreaField
        id="si-retire-justification"
        label={t("serviceIdentities.retire.justificationLabel")}
        placeholder={t("serviceIdentities.retire.justificationPlaceholder")}
        maxLength={1000}
        rows={2}
        value={justification}
        disabled={mutation.isPending}
        onChange={(e) => setJustification(e.target.value)}
      />
    </ConfirmDialog>
  );
}
