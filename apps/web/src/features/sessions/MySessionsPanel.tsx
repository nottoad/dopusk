import type { SignInMethod } from "@dopusk/contract";
import { formatDateTime, type Locale } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { Button, ConfirmDialog, SidePanel, SkeletonRows, useToast } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { getErrorDisplay, parseApiError } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  authProvidersQueryOptions,
  connectSignInMethodMutationOptions,
  meKeys,
  mySessionsQueryOptions,
  mySignInMethodsQueryOptions,
  revokeMySessionMutationOptions,
  revokeOtherSessionsMutationOptions,
  unlinkSignInMethodMutationOptions,
} from "../../services/me";
import { BlockErrorState } from "../shell/StateScreens";
import { SignInMethodsList } from "./SignInMethodsList";

function device(userAgent: string | undefined, unknown: string): string {
  if (!userAgent) return unknown;
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : unknown;
  const os = /Android/.test(userAgent)
    ? "Android"
    : /iPhone|iPad/.test(userAgent)
      ? "iOS"
      : /Windows/.test(userAgent)
        ? "Windows"
        : /Mac OS/.test(userAgent)
          ? "macOS"
          : /Linux/.test(userAgent)
            ? "Linux"
            : unknown;
  return `${browser} · ${os}`;
}

export type SignInLinkOutcome = { kind: "linked" } | { kind: "failed"; reason: string | null };

// The address the provider round trip returns to carries the outcome of the link.
export function parseLinkOutcome(search: string): SignInLinkOutcome | undefined {
  const params = new URLSearchParams(search);
  if (params.get("signInMethod") === "linked") return { kind: "linked" };
  if (params.has("error")) return { kind: "failed", reason: params.get("error") };
  return undefined;
}

const LINK_ERROR_REASONS = new Set([
  "domain_not_allowed",
  "sign_in_method_in_use",
  "membership_required",
  "person_disabled",
  "sign_in_blocked",
]);

// Reasons of dopusk read from the reason catalog; anything else is the provider's own failure.
export function signInLinkErrorText(
  locale: Locale,
  reason: string | null,
  unknown: string,
): string {
  return reason && LINK_ERROR_REASONS.has(reason) ? getReasonText(locale, "auth", reason) : unknown;
}

export function MySessionsPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const search = useRouterState({ select: (state) => state.location.searchStr });
  const query = useQuery({ ...mySessionsQueryOptions(), enabled: open });
  const methodsQuery = useQuery({ ...mySignInMethodsQueryOptions(), enabled: open });
  const providersQuery = useQuery({ ...authProvidersQueryOptions(), enabled: open });
  const single = useMutation(revokeMySessionMutationOptions());
  const others = useMutation(revokeOtherSessionsMutationOptions());
  const unlink = useMutation(unlinkSignInMethodMutationOptions());
  const connectMutation = useMutation(connectSignInMethodMutationOptions());
  const [confirm, setConfirm] = useState(false);
  const [unlinkTarget, setUnlinkTarget] = useState<SignInMethod>();
  const [error, setError] = useState<string>();
  const sessions = [...(query.data?.items ?? [])].sort(
    (a, b) => Number(b.current) - Number(a.current),
  );
  const count = sessions.filter((session) => !session.current).length;
  const refresh = () => {
    void client.invalidateQueries({ queryKey: meKeys.sessions });
    void client.invalidateQueries({ queryKey: meKeys.signInMethods });
  };
  const fail = (err: unknown) => {
    const display = getErrorDisplay(err, locale);
    setError(display.description);
    if (parseApiError(err).code === "not_found") refresh();
  };

  // One notice per outcome: a success as a toast, a refusal as a line in the panel.
  const outcome = useMemo(() => parseLinkOutcome(search), [search]);
  const noticedFor = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!open || !outcome || noticedFor.current === search) return;
    noticedFor.current = search;
    if (outcome.kind === "linked") toast.showSuccess(t("shell.sessions.linked"));
    // The outcome is spent: a reload of the address must not show it again.
    if (typeof window !== "undefined" && /[?&](signInMethod|error)=/.test(window.location.search)) {
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}?panel=sessions`,
      );
    }
  }, [open, outcome, search, t, toast]);

  const available = providersQuery.data?.providers.filter(
    (provider) => !methodsQuery.data?.items.some((method) => method.providerId === provider.id),
  );

  return (
    <>
      <SidePanel
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        title={t("shell.sessions.title")}
        closeLabel={t("common.close")}
        pad={false}
        footer={
          query.isSuccess ? (
            count > 0 ? (
              <Button
                variant="danger"
                size="md"
                onClick={() => {
                  setError(undefined);
                  setConfirm(true);
                }}
              >
                {t("shell.sessions.endOthers", { count })}
              </Button>
            ) : (
              <span className="sm mu">{t("shell.sessions.noOthers")}</span>
            )
          ) : undefined
        }
      >
        {query.isLoading ? (
          <SkeletonRows rows={3} />
        ) : query.isError ? (
          <BlockErrorState
            description={getErrorDisplay(query.error, locale).description}
            onRetry={() => void query.refetch()}
          />
        ) : (
          sessions.map((session) => (
            <div key={session.id} className="li">
              <div className="col flex-fill min-w-0">
                <span className="b" title={session.userAgent}>
                  {device(session.userAgent, t("shell.sessions.unknownDevice"))}
                </span>
                <span className="sm mu">{session.ipAddress ?? t("shell.sessions.unknownIp")}</span>
                <span className="sm mu">
                  {t("shell.sessions.signedIn", {
                    date: formatDateTime(session.createdAt, locale),
                  })}
                </span>
                <span className="sm mu">
                  {t("shell.sessions.expires", {
                    date: formatDateTime(session.expiresAt, locale),
                  })}
                </span>
              </div>
              {session.current ? (
                <span className="sm">{t("shell.sessions.current")}</span>
              ) : (
                <Button
                  variant="danger"
                  size="sm"
                  disabled={single.isPending}
                  onClick={() => {
                    setError(undefined);
                    single.mutate(session.id, {
                      onSuccess: () => {
                        refresh();
                        toast.showSuccess(t("shell.sessions.ended"));
                      },
                      onError: fail,
                    });
                  }}
                >
                  {t("shell.sessions.end")}
                </Button>
              )}
            </div>
          ))
        )}

        {error && !confirm && unlinkTarget === undefined ? (
          <div className="li">
            <p role="alert">{error}</p>
          </div>
        ) : null}
        <div className="li">
          <span className="sm mu">{t("shell.sessions.methodsTitle")}</span>
        </div>
        {outcome?.kind === "failed" ? (
          <div className="li">
            <p role="alert">
              {t("shell.sessions.linkFailed", {
                reason: signInLinkErrorText(
                  locale,
                  outcome.reason,
                  t("shell.sessions.linkFailedGeneric"),
                ),
              })}
            </p>
          </div>
        ) : null}
        {methodsQuery.isError ? (
          <BlockErrorState
            description={getErrorDisplay(methodsQuery.error, locale).description}
            onRetry={() => void methodsQuery.refetch()}
          />
        ) : methodsQuery.data ? (
          <SignInMethodsList
            methods={methodsQuery.data.items}
            available={providersQuery.isSuccess ? (available ?? []) : undefined}
            onConnect={(providerId) => {
              setError(undefined);
              connectMutation.mutate(providerId, {
                // The provider confirms the account and returns the browser to this panel.
                onSuccess: (url) => window.location.assign(url),
                onError: fail,
              });
            }}
            connecting={connectMutation.isPending ? connectMutation.variables : undefined}
            onUnlink={(method) => {
              setError(undefined);
              setUnlinkTarget(method);
            }}
            unlinking={unlink.isPending ? unlink.variables : undefined}
          />
        ) : (
          <SkeletonRows rows={2} />
        )}
      </SidePanel>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t("shell.sessions.confirmTitle", { count })}
        description={t("shell.sessions.confirmBody")}
        confirmLabel={t("shell.sessions.endOthers", { count })}
        cancelLabel={t("common.keep")}
        intent="destructive"
        busy={others.isPending}
        busyLabel={t("common.sending")}
        error={error}
        onConfirm={() => {
          setError(undefined);
          others.mutate(undefined, {
            onSuccess: () => {
              setConfirm(false);
              refresh();
            },
            onError: fail,
          });
        }}
      />
      <ConfirmDialog
        open={unlinkTarget !== undefined}
        onOpenChange={(next) => {
          if (!next && !unlink.isPending) setUnlinkTarget(undefined);
        }}
        title={t("shell.sessions.unlinkConfirmTitle")}
        description={
          unlinkTarget
            ? t("shell.sessions.unlinkConfirmBody", { provider: unlinkTarget.providerName })
            : undefined
        }
        confirmLabel={t("shell.sessions.unlink")}
        cancelLabel={t("common.keep")}
        intent="destructive"
        busy={unlink.isPending}
        busyLabel={t("common.sending")}
        error={error}
        onConfirm={() => {
          if (!unlinkTarget) return;
          setError(undefined);
          unlink.mutate(unlinkTarget.id, {
            onSuccess: () => {
              setUnlinkTarget(undefined);
              refresh();
              toast.showSuccess(t("shell.sessions.unlinked"));
            },
            onError: fail,
          });
        }}
      />
    </>
  );
}
