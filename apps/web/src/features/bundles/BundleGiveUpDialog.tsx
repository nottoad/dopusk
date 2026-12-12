import type { BundleGrant } from "@dopusk/contract";
import { ConfirmDialog, TextField, useToast } from "@dopusk/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  bundleKeys,
  grantKeys,
  peopleKeys,
  revokeBundleGrantMutationOptions,
} from "../../services";

export interface BundleGiveUpDialogProps {
  bundleGrant: BundleGrant | null;
  onClose: () => void;
}

export function BundleGiveUpDialog({ bundleGrant, onClose }: BundleGiveUpDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const revokeMutation = useMutation(revokeBundleGrantMutationOptions());
  const [comment, setComment] = useState("");
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (bundleGrant) {
      setComment("");
      setServerError(null);
    }
  }, [bundleGrant]);

  const handleConfirm = () => {
    if (!bundleGrant) return;
    setServerError(null);
    const trimmed = comment.trim();
    revokeMutation.mutate(
      {
        id: bundleGrant.id,
        body: {
          giveUp: true,
          ...(trimmed ? { comment: trimmed } : {}),
        },
      },
      {
        onSuccess: () => {
          void Promise.all([
            queryClient.invalidateQueries({ queryKey: bundleKeys.all }),
            queryClient.invalidateQueries({ queryKey: grantKeys.all }),
            queryClient.invalidateQueries({ queryKey: peopleKeys.all }),
          ]);
          const name = bundleGrant.bundle.name;
          onClose();
          toast.showSuccess(t("myAccess.bundles.giveUpToast", { name }));
        },
        onError: (err) => {
          setServerError(getErrorDisplay(err, locale).description);
        },
      },
    );
  };

  return (
    <ConfirmDialog
      open={Boolean(bundleGrant)}
      onOpenChange={(next) => {
        if (!next && !revokeMutation.isPending) onClose();
      }}
      title={t("myAccess.bundles.giveUpTitle", { name: bundleGrant?.bundle.name ?? "" })}
      description={t("myAccess.bundles.giveUpDesc")}
      confirmLabel={t("myAccess.bundles.giveUpConfirm")}
      cancelLabel={t("common.keep")}
      intent="destructive"
      busy={revokeMutation.isPending}
      busyLabel={t("myAccess.giveUp.busy")}
      error={serverError ?? undefined}
      onConfirm={handleConfirm}
    >
      <TextField
        id="bundle-give-up-comment"
        label={t("myAccess.giveUp.commentLabel")}
        hint={t("myAccess.giveUp.commentHint")}
        value={comment}
        onChange={(e) => setComment(e.target.value)}
      />
    </ConfirmDialog>
  );
}
