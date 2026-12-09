import type { AdminUser } from "@dopusk/contract";
import { formatDateTime, selectPlural } from "@dopusk/i18n";
import { Button, ConfirmDialog, EmptyState, SidePanel, SkeletonRows, useToast } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminKeys,
  adminUserSessionsQueryOptions,
  meQueryOptions,
  revokeUserSessionsMutationOptions,
} from "../../services";
import { PersonLink } from "../links";
import { PersonSignInMethodsPanel } from "../sessions/PersonSignInMethodsPanel";
import { BlockErrorState } from "../shell/StateScreens";

export interface UserSessionsPanelProps {
  userId?: string;
  user?: AdminUser;
  onClose: () => void;
}

export function UserSessionsPanel({ userId, user, onClose }: UserSessionsPanelProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQueryOptions());

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);

  const sessionsQuery = useQuery({
    ...adminUserSessionsQueryOptions(userId ?? ""),
    enabled: Boolean(userId),
  });

  const revokeMutation = useMutation(revokeUserSessionsMutationOptions());

  const sessions = useMemo(() => {
    const items = sessionsQuery.data?.items ?? [];
    return [...items].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }, [sessionsQuery.data]);

  const count = sessions.length;
  const userName = user?.name ?? userId ?? "";

  const subtitleCount = selectPlural(count, locale, {
    one: t("users.sessions.subtitleOne", { count }),
    few: t("users.sessions.subtitleFew", { count }),
    many: t("users.sessions.subtitleOther", { count }),
    other: t("users.sessions.subtitleOther", { count }),
  });

  const endAllLabel = selectPlural(count, locale, {
    one: t("users.sessions.endAllOne", { count }),
    few: t("users.sessions.endAllFew", { count }),
    many: t("users.sessions.endAllOther", { count }),
    other: t("users.sessions.endAllOther", { count }),
  });

  const confirmTitle = selectPlural(count, locale, {
    one: t("users.sessions.confirmTitleOne", { count, name: userName }),
    few: t("users.sessions.confirmTitleFew", { count, name: userName }),
    many: t("users.sessions.confirmTitleOther", { count, name: userName }),
    other: t("users.sessions.confirmTitleOther", { count, name: userName }),
  });

  const confirmEndLabel = selectPlural(count, locale, {
    one: t("users.sessions.confirmEndOne", { count }),
    few: t("users.sessions.confirmEndFew", { count }),
    many: t("users.sessions.confirmEndOther", { count }),
    other: t("users.sessions.confirmEndOther", { count }),
  });

  const handleConfirmEndAll = () => {
    if (!userId) return;
    setConfirmError(undefined);
    revokeMutation.mutate(userId, {
      onSuccess: (result) => {
        setConfirmOpen(false);
        void queryClient.invalidateQueries({ queryKey: adminKeys.userSessions(userId) });
        toast.showSuccess(t("users.toast.sessionsEnded", { count: result.revoked }));
      },
      onError: (err) => {
        setConfirmError(getErrorDisplay(err, locale).description);
      },
    });
  };

  return (
    <>
      <SidePanel
        open={Boolean(userId)}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmOpen(false);
            setConfirmError(undefined);
            onClose();
          }
        }}
        title={t("users.sessions.title")}
        subtitle={
          <div className="col gap-ui-4">
            {user ? (
              <div className="col items-start min-w-0">
                {user.person ? (
                  <PersonLink person={user.person} viewer={{ me }} className="b" />
                ) : (
                  <span className="b cut" title={user.name}>
                    {user.name}
                  </span>
                )}
                <span className="sm mu cut" title={user.email}>
                  {user.email}
                </span>
              </div>
            ) : null}
            {sessionsQuery.isSuccess && count > 0 ? (
              <span className="sm mu">{subtitleCount}</span>
            ) : null}
          </div>
        }
        closeLabel={t("common.close")}
        pad={false}
        footer={
          count > 0 ? (
            <Button
              variant="danger"
              size="md"
              onClick={() => {
                setConfirmError(undefined);
                setConfirmOpen(true);
              }}
            >
              {endAllLabel}
            </Button>
          ) : undefined
        }
      >
        {sessionsQuery.isLoading ? (
          <SkeletonRows rows={3} />
        ) : sessionsQuery.isError ? (
          <BlockErrorState
            description={getErrorDisplay(sessionsQuery.error, locale).description}
            onRetry={() => void sessionsQuery.refetch()}
          />
        ) : count === 0 ? (
          <EmptyState
            variant="inline"
            title={t("users.sessions.emptyTitle")}
            description={t("users.sessions.emptyBody")}
          />
        ) : (
          <div>
            {sessions.map((session) => {
              const whereText = [
                session.ipAddress ?? t("users.sessions.unknownIp"),
                session.userAgent ?? t("users.sessions.unknownDevice"),
              ].join("\u00a0· ");

              return (
                <div key={session.id} className="li">
                  <div className="col min-w-0 flex-fill gap-ui-4">
                    <div className="row gap-ui-8 flex-wrap">
                      <span className="mono b">{formatDateTime(session.createdAt, locale)}</span>
                      <span className="sm mu mono">
                        {t("users.sessions.expires", {
                          date: formatDateTime(session.expiresAt, locale),
                        })}
                      </span>
                    </div>
                    <span className="sm mu cut" title={whereText}>
                      {whereText}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {user?.person ? (
          <div className="li">
            <PersonSignInMethodsPanel personId={user.person.id} />
          </div>
        ) : null}
      </SidePanel>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open && !revokeMutation.isPending) {
            setConfirmOpen(false);
          }
        }}
        title={confirmTitle}
        description={t("users.sessions.confirmBody", { name: userName })}
        confirmLabel={confirmEndLabel}
        cancelLabel={t("common.keep")}
        intent="destructive"
        busy={revokeMutation.isPending}
        busyLabel={t("common.sending")}
        error={confirmError}
        onConfirm={handleConfirmEndAll}
      />
    </>
  );
}
