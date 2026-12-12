import type { ApprovalQueueItem } from "@dopusk/contract";
import { selectPlural } from "@dopusk/i18n";
import { ConfirmDialog, Tag, TextField } from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import { useEffect, useRef } from "react";
import { useI18n } from "../../lib/i18n";
import { accessLevelLabel } from "../request-form/accessLevel";
import { createRejectCommentSchema, extractFormFieldError, formatRequestNumber } from "./utils";

export interface RejectItemDialogProps {
  item: ApprovalQueueItem | null;
  requestItemCount: number;
  busy: boolean;
  error?: string;
  onOpenChange: (open: boolean) => void;
  onSubmit: (item: ApprovalQueueItem, comment: string) => void;
}

export function RejectItemDialog({
  item,
  requestItemCount,
  busy,
  error,
  onOpenChange,
  onSubmit,
}: RejectItemDialogProps) {
  const { t } = useI18n();
  const formContainerRef = useRef<HTMLFormElement | null>(null);
  const schema = createRejectCommentSchema(t("approvals.commentError"));

  const form = useForm({
    defaultValues: { comment: "" },
    validators: {
      onSubmit: schema,
    },
    onSubmit: ({ value }) => {
      if (!item) return;
      onSubmit(item, value.comment.trim());
    },
  });

  useEffect(() => {
    if (!item) {
      form.reset();
    }
  }, [item, form]);

  const description = item
    ? item.bundle
      ? t("approvals.bundleRejectDesc", {
          person: item.beneficiary.fullName,
          request: formatRequestNumber(item.requestId),
        })
      : requestItemCount > 1
        ? t("approvals.rejectDescMultiple", {
            person: item.beneficiary.fullName,
            request: formatRequestNumber(item.requestId),
          })
        : t("approvals.rejectDescSingle", {
            person: item.beneficiary.fullName,
            request: formatRequestNumber(item.requestId),
          })
    : undefined;

  const handleConfirm = () => {
    void form.handleSubmit().then(() => {
      const hasErrors = form.state.fieldMeta.comment?.errors?.length;
      if (hasErrors) {
        formContainerRef.current?.querySelector("input")?.focus();
      }
    });
  };

  return (
    <ConfirmDialog
      open={Boolean(item)}
      onOpenChange={(open) => {
        if (!open && busy) return;
        onOpenChange(open);
      }}
      title={
        item
          ? item.bundle
            ? t("approvals.bundleRejectTitle", { name: item.bundle.name })
            : t("approvals.rejectTitle", { resource: item.entitlement.name })
          : ""
      }
      description={description}
      confirmLabel={t("approvals.rejectConfirm")}
      cancelLabel={t("common.back")}
      intent="destructive"
      busy={busy}
      busyLabel={t("approvals.rejecting")}
      error={error}
      onConfirm={handleConfirm}
    >
      <form
        ref={formContainerRef}
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          handleConfirm();
        }}
      >
        <form.Field name="comment">
          {(field) => {
            const fieldError = extractFormFieldError(field.state.meta.errors);
            return (
              <TextField
                id="reject-item-comment"
                label={t("approvals.commentLabel")}
                placeholder={t("approvals.commentPlaceholder")}
                hint={t("approvals.commentHint")}
                error={fieldError}
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(e) => field.handleChange(e.target.value)}
                disabled={busy}
              />
            );
          }}
        </form.Field>
      </form>
    </ConfirmDialog>
  );
}

export interface BulkItemFailure {
  item: ApprovalQueueItem;
  reason: string;
}

export interface BulkDecisionDialogProps {
  mode: "approve" | "reject" | null;
  items: readonly ApprovalQueueItem[];
  sending: boolean;
  sentCount: number;
  result: {
    total: number;
    succeededCount: number;
    failures: readonly BulkItemFailure[];
  } | null;
  onClose: () => void;
  onConfirmApprove: () => void;
  onConfirmReject: (comment: string) => void;
}

export function BulkDecisionDialog({
  mode,
  items,
  sending,
  sentCount,
  result,
  onClose,
  onConfirmApprove,
  onConfirmReject,
}: BulkDecisionDialogProps) {
  const { t, locale } = useI18n();
  const formContainerRef = useRef<HTMLFormElement | null>(null);
  const schema = createRejectCommentSchema(t("approvals.commentError"));

  const form = useForm({
    defaultValues: { comment: "" },
    validators: {
      onSubmit: schema,
    },
    onSubmit: ({ value }) => {
      onConfirmReject(value.comment.trim());
    },
  });

  useEffect(() => {
    if (!mode) {
      form.reset();
    }
  }, [mode, form]);

  const standardItems = items.filter((item) => item.entitlement.approvalClass === "standard");
  const privilegedItems = items.filter((item) => item.entitlement.approvalClass === "privileged");
  const privilegedStep1Items = privilegedItems.filter(
    (item) => item.stepsTotal === 2 && item.step === 1,
  );
  const privilegedFinalItems = privilegedItems.filter(
    (item) => !(item.stepsTotal === 2 && item.step === 1),
  );
  const count = items.length;

  const isResultStage = result !== null;

  const title = (() => {
    if (isResultStage) {
      return mode === "reject"
        ? t("approvals.bulkResultRejected", { ok: result.succeededCount, total: result.total })
        : t("approvals.bulkResultApproved", { ok: result.succeededCount, total: result.total });
    }
    if (mode === "reject") {
      return selectPlural(count, locale, {
        one: t("approvals.bulkRejectTitleOne", { count }),
        few: t("approvals.bulkRejectTitleFew", { count }),
        many: t("approvals.bulkRejectTitleOther", { count }),
        other: t("approvals.bulkRejectTitleOther", { count }),
      });
    }
    return selectPlural(count, locale, {
      one: t("approvals.bulkApproveTitleOne", { count }),
      few: t("approvals.bulkApproveTitleFew", { count }),
      many: t("approvals.bulkApproveTitleOther", { count }),
      other: t("approvals.bulkApproveTitleOther", { count }),
    });
  })();

  const description = (() => {
    if (isResultStage) {
      return t("approvals.bulkResultDesc");
    }
    if (mode === "reject") {
      return t("approvals.bulkRejectDesc");
    }
    return t("approvals.bulkApproveDesc");
  })();

  const confirmLabel = (() => {
    if (isResultStage) {
      return t("approvals.backToQueue");
    }
    if (mode === "reject") {
      return selectPlural(count, locale, {
        one: t("approvals.bulkRejectConfirmOne", { count }),
        few: t("approvals.bulkRejectConfirmFew", { count }),
        many: t("approvals.bulkRejectConfirmOther", { count }),
        other: t("approvals.bulkRejectConfirmOther", { count }),
      });
    }
    return selectPlural(count, locale, {
      one: t("approvals.bulkApproveConfirmOne", { count }),
      few: t("approvals.bulkApproveConfirmFew", { count }),
      many: t("approvals.bulkApproveConfirmOther", { count }),
      other: t("approvals.bulkApproveConfirmOther", { count }),
    });
  })();

  const handleConfirm = () => {
    if (isResultStage) {
      onClose();
      return;
    }
    if (mode === "approve") {
      onConfirmApprove();
      return;
    }
    if (mode === "reject") {
      void form.handleSubmit().then(() => {
        const hasErrors = form.state.fieldMeta.comment?.errors?.length;
        if (hasErrors) {
          formContainerRef.current?.querySelector("input")?.focus();
        }
      });
    }
  };

  const renderGroupList = (groupItems: readonly ApprovalQueueItem[], showStep = false) => (
    <div className="sunk col p-ui-12 gap-ui-8">
      {groupItems.map((entry) => (
        <div key={entry.itemId} className="row justify-between gap-ui-8">
          <span className="b cut" title={entry.entitlement.name}>
            {entry.entitlement.name}
          </span>
          <span className="row sm mu gap-ui-8 shrink-0">
            {entry.level !== undefined ? (
              <span>
                {t("common.accessLevelValue", { level: accessLevelLabel(entry.level, t) })}
              </span>
            ) : null}
            {showStep && entry.stepsTotal === 2 ? (
              <span>{t("status.approvalStep", { step: entry.step, total: entry.stepsTotal })}</span>
            ) : null}
            <span className="cut" title={entry.beneficiary.fullName}>
              {entry.beneficiary.fullName}
            </span>
          </span>
        </div>
      ))}
    </div>
  );

  return (
    <ConfirmDialog
      open={Boolean(mode)}
      onOpenChange={(open) => {
        if (!open && sending) return;
        if (!open) onClose();
      }}
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      cancelLabel={t("common.back")}
      intent={mode === "reject" && !isResultStage ? "destructive" : "default"}
      busy={sending}
      busyLabel={t("approvals.bulkSending", { done: sentCount, total: count })}
      hideCancel={isResultStage}
      onConfirm={handleConfirm}
    >
      {isResultStage ? (
        <div className="col gap-ui-8">
          {result.failures.map(({ item, reason }) => (
            <div key={item.itemId} className="sunk col p-ui-12 gap-ui-4">
              <div className="row justify-between gap-ui-8">
                <span className="b cut" title={item.entitlement.name}>
                  {item.entitlement.name}
                </span>
                <span className="sm mu cut" title={item.beneficiary.fullName}>
                  {item.beneficiary.fullName}
                </span>
              </div>
              <span className="hint err-tx">{reason}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="col gap-ui-12">
          {standardItems.length > 0 ? (
            <div className="col gap-ui-8">
              {privilegedItems.length > 0 ? (
                <span className="lab">
                  {t("approvals.bulkStandardGroup", { count: standardItems.length })}
                </span>
              ) : null}
              {renderGroupList(standardItems)}
            </div>
          ) : null}

          {privilegedItems.length > 0 ? (
            <div className="col gap-ui-8">
              <div className="row gap-ui-8">
                <span className="lab">
                  {t("approvals.bulkPrivilegedGroup", { count: privilegedItems.length })}
                </span>
                <Tag>{t("common.privileged")}</Tag>
              </div>
              {mode === "approve" ? (
                <>
                  {privilegedStep1Items.length > 0 ? (
                    <>
                      <p className="hint">{t("approvals.bulkPrivilegedHint")}</p>
                      {renderGroupList(privilegedStep1Items, true)}
                    </>
                  ) : null}
                  {privilegedFinalItems.length > 0 ? (
                    <>
                      <p className="hint">{t("approvals.bulkPrivilegedFinalHint")}</p>
                      {renderGroupList(privilegedFinalItems, true)}
                    </>
                  ) : null}
                </>
              ) : (
                renderGroupList(privilegedItems, true)
              )}
            </div>
          ) : null}

          {mode === "reject" ? (
            <form
              ref={formContainerRef}
              onSubmit={(e) => {
                e.preventDefault();
                e.stopPropagation();
                handleConfirm();
              }}
            >
              <form.Field name="comment">
                {(field) => {
                  const fieldError = extractFormFieldError(field.state.meta.errors);
                  return (
                    <TextField
                      id="bulk-reject-comment"
                      label={selectPlural(count, locale, {
                        one: t("approvals.bulkCommentLabelOne", { count }),
                        few: t("approvals.bulkCommentLabelFew", { count }),
                        other: t("approvals.bulkCommentLabelOther", { count }),
                      })}
                      placeholder={t("approvals.commentPlaceholder")}
                      hint={t("approvals.commentHint")}
                      error={fieldError}
                      value={field.state.value}
                      onBlur={field.handleBlur}
                      onChange={(e) => field.handleChange(e.target.value)}
                      disabled={sending}
                    />
                  );
                }}
              </form.Field>
            </form>
          ) : null}

          {sending ? <p className="hint">{t("approvals.bulkKeepOpen")}</p> : null}
        </div>
      )}
    </ConfirmDialog>
  );
}
