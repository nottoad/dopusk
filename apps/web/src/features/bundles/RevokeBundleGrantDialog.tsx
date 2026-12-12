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

export interface RevokeBundleGrantDialogProps {
  personName: string;
  bundleGrant: BundleGrant | null;
  onClose: () => void;
}

export function RevokeBundleGrantDialog({
  personName,
  bundleGrant,
  onClose,
}: RevokeBundleGrantDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const revokeMutation = useMutation(revokeBundleGrantMutationOptions());
  const [comment, setComment] = useState("");
  const [commentError, setCommentError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (bundleGrant) {
      setComment("");
      setCommentError(null);
      setServerError(null);
    }
  }, [bundleGrant]);

  const handleConfirm = () => {
    if (!bundleGrant) return;
    const trimmed = comment.trim();
    if (!trimmed) {
      setCommentError(t("people.admin.revoke.commentRequired"));
      return;
    }
    setCommentError(null);
    setServerError(null);
    revokeMutation.mutate(
      {
        id: bundleGrant.id,
        body: { comment: trimmed },
      },
      {
        onSuccess: () => {
          void Promise.all([
            queryClient.invalidateQueries({ queryKey: peopleKeys.all }),
            queryClient.invalidateQueries({ queryKey: bundleKeys.all }),
            queryClient.invalidateQueries({ queryKey: grantKeys.all }),
          ]);
          const name = bundleGrant.bundle.name;
          onClose();
          toast.showSuccess(t("people.bundles.revokeToast", { name }));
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
      title={t("people.bundles.revokeTitle", {
        name: bundleGrant?.bundle.name ?? "",
        person: personName,
      })}
      description={t("people.bundles.revokeDesc")}
      confirmLabel={t("people.bundles.revokeAction")}
      cancelLabel={t("common.cancel")}
      intent="destructive"
      busy={revokeMutation.isPending}
      busyLabel={t("people.admin.revoke.busy")}
      error={serverError ?? undefined}
      onConfirm={handleConfirm}
    >
      <TextField
        id="revoke-bundle-comment"
        label={t("people.admin.revoke.commentLabel")}
        placeholder={t("people.admin.revoke.commentPlaceholder")}
        hint={t("people.admin.revoke.commentHint")}
        value={comment}
        error={commentError ?? undefined}
        onChange={(e) => {
          setComment(e.target.value);
          if (commentError) setCommentError(null);
        }}
      />
    </ConfirmDialog>
  );
}
