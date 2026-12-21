import type { EntitlementHolder } from "@dopusk/contract";
import { ConfirmDialog, TextField, useToast } from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import { type InfiniteData, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { adminKeys, catalogKeys, grantKeys, revokeGrantMutationOptions } from "../../services";

type HoldersPage = { items: EntitlementHolder[]; nextCursor: string | null };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHoldersPage(value: unknown): value is HoldersPage {
  return isObject(value) && Array.isArray(value.items);
}

function isInfiniteHoldersData(value: unknown): value is InfiniteData<HoldersPage> {
  return isObject(value) && Array.isArray(value.pages);
}

function markPageRevoking(page: HoldersPage, grantId: number): HoldersPage {
  return {
    ...page,
    items: page.items.map((item) =>
      item.grantId === grantId ? { ...item, status: "revoking" } : item,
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
}

export function RevokeHolderDialog({
  entitlementId,
  resourceName,
  systemName,
  holder,
  onOpenChange,
}: RevokeHolderDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const revokeMutation = useMutation(revokeGrantMutationOptions());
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
      if (!holder) return;
      setServerError(null);
      try {
        await revokeMutation.mutateAsync({
          id: holder.grantId,
          body: { comment: value.comment.trim() },
        });
      } catch (err) {
        setServerError(getErrorDisplay(err, locale).description);
        return;
      }
      try {
        queryClient.setQueriesData<unknown>(
          { queryKey: ["catalog", "holders", entitlementId] },
          (prev: unknown) => markHoldersRevoking(prev, holder.grantId),
        );
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["catalog", "holders", entitlementId] }),
          queryClient.invalidateQueries({ queryKey: catalogKeys.detail(entitlementId) }),
          queryClient.invalidateQueries({ queryKey: grantKeys.all }),
          queryClient.invalidateQueries({
            queryKey: adminKeys.audit({ objectType: "entitlement", objectId: entitlementId }),
          }),
        ]);
      } catch {
        // The server already accepted the revocation; a local cache sync failure must not report it as failed.
      }
      onOpenChange(false);
      toast.showSuccess(t("resourceCard.revoke.toast", { person: holder.person.fullName }));
    },
  });

  useEffect(() => {
    if (holder) {
      form.reset({ comment: "" });
      setServerError(null);
    }
  }, [holder, form]);

  return (
    <ConfirmDialog
      open={Boolean(holder)}
      onOpenChange={(next) => {
        if (!revokeMutation.isPending) {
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
      busy={revokeMutation.isPending}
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
