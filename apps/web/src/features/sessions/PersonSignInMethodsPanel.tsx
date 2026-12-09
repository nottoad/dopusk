import type { SignInMethod } from "@dopusk/contract";
import { ConfirmDialog, SkeletonRows, useToast } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminKeys,
  adminUnlinkSignInMethodMutationOptions,
  personSignInMethodsQueryOptions,
} from "../../services";
import { BlockErrorState } from "../shell/StateScreens";
import { SignInMethodsList } from "./SignInMethodsList";

// The sign-in methods of a person, for an administrator: listed and unlinked, never linked.
export function PersonSignInMethodsPanel({ personId }: { personId: number }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const query = useQuery(personSignInMethodsQueryOptions(personId));
  const unlink = useMutation(adminUnlinkSignInMethodMutationOptions());
  const [target, setTarget] = useState<SignInMethod>();
  const [error, setError] = useState<string>();

  const refresh = () => {
    void client.invalidateQueries({ queryKey: adminKeys.personSignInMethods(personId) });
  };

  return (
    <div className="col gap-ui-4">
      <span className="b">{t("shell.sessions.methodsTitle")}</span>
      {query.isError ? (
        <BlockErrorState
          description={getErrorDisplay(query.error, locale).description}
          onRetry={() => void query.refetch()}
        />
      ) : !query.data ? (
        <SkeletonRows rows={2} />
      ) : query.data.items.length === 0 ? null : (
        <SignInMethodsList
          methods={query.data.items}
          unlinking={unlink.isPending ? unlink.variables?.accountId : undefined}
          onUnlink={(method) => {
            setError(undefined);
            setTarget(method);
          }}
        />
      )}
      <ConfirmDialog
        open={target !== undefined}
        onOpenChange={(open) => {
          if (!open && !unlink.isPending) setTarget(undefined);
        }}
        title={t("shell.sessions.unlinkConfirmTitle")}
        description={
          target
            ? t("shell.sessions.unlinkConfirmBody", { provider: target.providerName })
            : undefined
        }
        confirmLabel={t("shell.sessions.unlink")}
        cancelLabel={t("common.keep")}
        intent="destructive"
        busy={unlink.isPending}
        busyLabel={t("common.sending")}
        error={error}
        onConfirm={() => {
          if (!target) return;
          setError(undefined);
          unlink.mutate(
            { personId, accountId: target.id },
            {
              onSuccess: () => {
                setTarget(undefined);
                refresh();
                toast.showSuccess(t("shell.sessions.unlinked"));
              },
              onError: (err) => setError(getErrorDisplay(err, locale).description),
            },
          );
        }}
      />
    </div>
  );
}
