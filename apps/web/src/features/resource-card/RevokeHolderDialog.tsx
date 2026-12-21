import type { EntitlementHolder, RevokeGrantResponse } from "@dopusk/contract";
import { ConfirmDialog, TextField, useToast } from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminKeys,
  catalogKeys,
  grantKeys,
  requestKeys,
  revokeGrantMutationOptions,
} from "../../services";

type HoldersPage = { items: unknown[] };
type InfiniteHoldersData = { pages: unknown[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHoldersPage(value: unknown): value is HoldersPage {
  return isObject(value) && Array.isArray(value.items);
}

function isInfiniteHoldersData(value: unknown): value is InfiniteHoldersData {
  return isObject(value) && Array.isArray(value.pages);
}

function markPageRevoking(page: HoldersPage, grantId: number): HoldersPage {
  return {
    ...page,
    items: page.items.map((item) =>
      isObject(item) && item.grantId === grantId ? { ...item, status: "revoking" } : item,
    ),
  };
}

function markHoldersRevoking(prev: unknown, grantId: number): unknown {
  if (isInfiniteHoldersData(prev)) {
    return {
      ...prev,
      pages: prev.pages.map((page) =>
        isHoldersPage(page) ? markPageRevoking(page, grantId) : page,
      ),
    };
  }
  if (isHoldersPage(prev)) {
    return markPageRevoking(prev, grantId);
  }
  return prev;
}

export interface RevokeHolderDialogProps {
  entitlementId: number;
  resourceName: string;
  systemName: string;
  holder: EntitlementHolder | null;
  onOpenChange: (open: boolean) => void;
  onRevokeAccepted?: (grantId: number, refetchDone: Promise<unknown>) => void;
}

export function RevokeHolderDialog({
  entitlementId,
  resourceName,
  systemName,
  holder,
  onOpenChange,
  onRevokeAccepted,
}: RevokeHolderDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const revokeMutation = useMutation(revokeGrantMutationOptions());
  const submittingRef = useRef(false);
  const pendingGrantIdsRef = useRef<Set<number>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const schema = useMemo(
    () =>
      z.object({
        comment: z.string().trim().min(1, t("resourceCard.revoke.commentError")),
      }),
    [t],
  );

  const form = useForm({
    defaultValues: { comment: "" },
    validators: {
      onSubmit: ({ value }) => {
        const parsed = schema.safeParse(value);
        if (parsed.success) return undefined;
        return {
          fields: {
            comment: parsed.error.issues[0]?.message ?? t("resourceCard.revoke.commentError"),
          },
        };
      },
    },
    onSubmit: async ({ value }) => {
      if (!holder || submittingRef.current || pendingGrantIdsRef.current.has(holder.grantId)) {
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      setServerError(null);
      let result: RevokeGrantResponse;
      try {
        result = await revokeMutation.mutateAsync({
          id: holder.grantId,
          body: { comment: value.comment.trim() },
        });
      } catch (err) {
        submittingRef.current = false;
        setSubmitting(false);
        setServerError(getErrorDisplay(err, locale).description);
        return;
      }
      const acceptedGrantId = holder.grantId;
      pendingGrantIdsRef.current.add(acceptedGrantId);
      const requestId = result.requestId;
      if (requestId === undefined && result.status === "revoking") {
        try {
          queryClient.setQueriesData<unknown>(
            { queryKey: ["catalog", "holders", entitlementId] },
            (prev: unknown) => markHoldersRevoking(prev, acceptedGrantId),
          );
        } catch {
          // The server already accepted the revocation; a local cache sync failure must not report it as failed.
        }
      }
      const invalidationKeys: Array<readonly unknown[]> = [
        ["catalog", "holders", entitlementId],
        catalogKeys.detail(entitlementId),
        grantKeys.all,
        adminKeys.audit({ objectType: "entitlement", objectId: entitlementId }),
      ];
      if (requestId !== undefined) {
        invalidationKeys.push(requestKeys.all);
      }
      const refetchDone = Promise.allSettled(
        invalidationKeys.map((queryKey) => {
          try {
            return queryClient.invalidateQueries({ queryKey });
          } catch {
            return Promise.resolve();
          }
        }),
      ).finally(() => {
        pendingGrantIdsRef.current.delete(acceptedGrantId);
      });
      onRevokeAccepted?.(acceptedGrantId, refetchDone);
      onOpenChange(false);
      if (requestId !== undefined) {
        toast.showSuccess(
          t("resourceCard.revoke.toastRequested", {
            id: requestId,
            person: holder.person.fullName,
          }),
        );
      } else if (result.status === "revoking") {
        toast.showSuccess(t("resourceCard.revoke.toast", { person: holder.person.fullName }));
      }
    },
  });

  useEffect(() => {
    submittingRef.current = false;
    setSubmitting(false);
    if (holder) {
      form.reset({ comment: "" });
      setServerError(null);
    }
  }, [holder, form]);

  return (
    <ConfirmDialog
      open={Boolean(holder)}
      onOpenChange={(next) => {
        if (!revokeMutation.isPending && !submitting) {
          onOpenChange(next);
        }
      }}
      title={t("resourceCard.revoke.title", {
        resource: resourceName,
        person: holder?.person.fullName ?? "",
      })}
      description={t("resourceCard.revoke.description", { system: systemName })}
      confirmLabel={t("resourceCard.revoke.confirm")}
      cancelLabel={t("common.keep")}
      intent="destructive"
      busy={revokeMutation.isPending || submitting}
      busyLabel={t("resourceCard.revoke.busy")}
      error={serverError ?? undefined}
      onConfirm={() => {
        void form.handleSubmit();
      }}
    >
      <form.Field name="comment">
        {(field) => {
          const err = field.state.meta.errors[0] ? String(field.state.meta.errors[0]) : undefined;
          return (
            <TextField
              id="revoke-holder-comment"
              label={t("resourceCard.revoke.commentLabel")}
              placeholder={t("resourceCard.revoke.commentPlaceholder")}
              hint={t("resourceCard.revoke.commentHint")}
              value={field.state.value}
              error={err}
              onBlur={field.handleBlur}
              onChange={(e) => field.handleChange(e.target.value)}
            />
          );
        }}
      </form.Field>
    </ConfirmDialog>
  );
}
