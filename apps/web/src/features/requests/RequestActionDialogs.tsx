import type { RequestItemDetail } from "@dopusk/contract";
import { ConfirmDialog, TextAreaField } from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import { useEffect } from "react";
import { z } from "zod";
import { useI18n } from "../../lib/i18n";
import { formatItemsCountLabel, formatRequestNumber } from "./requestFormatters";

interface CommentDialogFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  fieldId: string;
  label: string;
  placeholder?: string;
  hint: string;
  confirmLabel: string;
  cancelLabel: string;
  busyLabel: string;
  busy: boolean;
  intent?: "default" | "destructive";
  serverError?: string;
  minLength?: number;
  minLengthError?: string;
  onSubmitComment: (comment: string | undefined) => void;
}

function CommentActionDialog({
  open,
  onOpenChange,
  title,
  description,
  fieldId,
  label,
  placeholder,
  hint,
  confirmLabel,
  cancelLabel,
  busyLabel,
  busy,
  intent = "destructive",
  serverError,
  minLength = 0,
  minLengthError,
  onSubmitComment,
}: CommentDialogFormProps) {
  const schema = z.object({
    comment:
      minLength > 0
        ? z
            .string()
            .trim()
            .min(minLength, minLengthError ?? hint)
        : z.string(),
  });

  const form = useForm({
    defaultValues: { comment: "" },
    validators: {
      onSubmit: schema,
    },
    onSubmit: ({ value }) => {
      const trimmed = value.comment.trim();
      onSubmitComment(trimmed.length > 0 ? trimmed : undefined);
    },
  });

  useEffect(() => {
    if (open) {
      form.reset();
    }
  }, [open, form]);

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      cancelLabel={cancelLabel}
      intent={intent}
      busy={busy}
      busyLabel={busyLabel}
      error={serverError}
      onConfirm={() => {
        void form.handleSubmit();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
      >
        <form.Field name="comment">
          {(field) => {
            const firstError = field.state.meta.errors[0];
            const errorMsg =
              typeof firstError === "string"
                ? firstError
                : firstError && typeof firstError === "object" && "message" in firstError
                  ? String(firstError.message)
                  : undefined;
            return (
              <TextAreaField
                id={fieldId}
                label={label}
                placeholder={placeholder}
                hint={hint}
                error={errorMsg}
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(e) => field.handleChange(e.target.value)}
              />
            );
          }}
        </form.Field>
      </form>
    </ConfirmDialog>
  );
}

export function CancelRequestDialog({
  open,
  onOpenChange,
  requestId,
  busy,
  error,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  requestId: number;
  busy: boolean;
  error?: string;
  onConfirm: (comment: string | undefined) => void;
}) {
  const { t } = useI18n();
  return (
    <CommentActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("requests.dialogCancelRequestTitle", { id: formatRequestNumber(requestId) })}
      description={t("requests.dialogCancelRequestBody")}
      fieldId="cancel-request-comment"
      label={t("requests.dialogCancelReasonLabel")}
      hint={t("requests.dialogCancelReasonHint")}
      confirmLabel={t("requests.cancelRequest")}
      cancelLabel={t("common.keep")}
      busyLabel={t("common.sending")}
      busy={busy}
      serverError={error}
      onSubmitComment={onConfirm}
    />
  );
}

export function ArchiveRequestDialog({
  open,
  onOpenChange,
  busy,
  error,
  commentRequired = true,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  error?: string;
  commentRequired?: boolean;
  onConfirm: (comment: string | undefined) => void;
}) {
  const { t } = useI18n();
  return (
    <CommentActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("requests.archiveRequest")}
      description={t("requests.archiveDescription")}
      fieldId="archive-request-comment"
      label={t("requests.archiveComment")}
      hint={t(
        commentRequired ? "requests.archiveCommentRequired" : "requests.archiveCommentOptional",
      )}
      confirmLabel={t("requests.archiveRequest")}
      cancelLabel={t("common.keep")}
      busyLabel={t("common.sending")}
      busy={busy}
      intent="default"
      serverError={error}
      minLength={commentRequired ? 1 : 0}
      onSubmitComment={onConfirm}
    />
  );
}

export function CancelItemDialog({
  item,
  onOpenChange,
  busy,
  error,
  onConfirm,
}: {
  item: RequestItemDetail | null;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  error?: string;
  onConfirm: (comment: string | undefined) => void;
}) {
  const { t } = useI18n();
  return (
    <CommentActionDialog
      open={item !== null}
      onOpenChange={onOpenChange}
      title={t("requests.dialogCancelItemTitle", { resource: item?.entitlement.name ?? "" })}
      description={t("requests.dialogCancelItemBody")}
      fieldId="cancel-item-comment"
      label={t("requests.dialogCancelReasonLabel")}
      hint={t("requests.dialogCancelReasonHint")}
      confirmLabel={t("requests.cancelItem")}
      cancelLabel={t("common.keep")}
      busyLabel={t("common.sending")}
      busy={busy}
      serverError={error}
      onSubmitComment={onConfirm}
    />
  );
}

export function ApproveItemsDialog({
  items,
  recipientName,
  onOpenChange,
  busy,
  error,
  onConfirm,
}: {
  items: readonly RequestItemDetail[];
  recipientName: string;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  error?: string;
  onConfirm: (comment: string | undefined) => void;
}) {
  const { t, locale } = useI18n();
  const bulk = items.length > 1;
  return (
    <CommentActionDialog
      open={items.length > 0}
      onOpenChange={onOpenChange}
      title={
        bulk
          ? t("requests.dialogApproveAllTitle", {
              items: formatItemsCountLabel(items.length, locale, t),
            })
          : t("requests.dialogApproveTitle", { resource: items[0]?.entitlement.name ?? "" })
      }
      description={t("requests.dialogApproveBody", { person: recipientName })}
      fieldId="approve-items-comment"
      label={t("requests.dialogApproveComment")}
      hint={t("requests.dialogApproveHint")}
      confirmLabel={t(bulk ? "requests.approveAll" : "common.approve")}
      cancelLabel={t("common.back")}
      busyLabel={t("requests.approving")}
      busy={busy}
      intent="default"
      serverError={error}
      onSubmitComment={onConfirm}
    />
  );
}

export function RejectItemDialog({
  item,
  requestId,
  recipientName,
  onOpenChange,
  busy,
  error,
  onConfirm,
}: {
  item: RequestItemDetail | null;
  requestId: number;
  recipientName: string;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  error?: string;
  onConfirm: (comment: string) => void;
}) {
  const { t } = useI18n();
  return (
    <CommentActionDialog
      open={item !== null}
      onOpenChange={onOpenChange}
      title={t("requests.dialogRejectTitle", { resource: item?.entitlement.name ?? "" })}
      description={t("requests.dialogRejectBody", {
        person: recipientName,
        id: formatRequestNumber(requestId),
      })}
      fieldId="reject-item-comment"
      label={t("requests.dialogRejectLabel")}
      placeholder={t("requests.dialogRejectPlaceholder")}
      hint={t("requests.dialogRejectHint")}
      confirmLabel={t("requests.dialogRejectConfirm")}
      cancelLabel={t("common.back")}
      busyLabel={t("requests.rejecting")}
      busy={busy}
      serverError={error}
      minLength={10}
      minLengthError={t("requests.dialogRejectError")}
      onSubmitComment={(comment) => onConfirm(comment ?? "")}
    />
  );
}

export function CloseFailedItemDialog({
  item,
  onOpenChange,
  busy,
  error,
  onConfirm,
}: {
  item: RequestItemDetail | null;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  error?: string;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <ConfirmDialog
      open={item !== null}
      onOpenChange={onOpenChange}
      title={t("requests.dialogCloseTitle", { resource: item?.entitlement.name ?? "" })}
      description={t("requests.dialogCloseBody")}
      confirmLabel={t("requests.closeItem")}
      cancelLabel={t("common.keep")}
      intent="destructive"
      busy={busy}
      busyLabel={t("common.sending")}
      error={error}
      onConfirm={onConfirm}
    />
  );
}
