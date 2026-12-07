import type { RejectionReason } from "@dopusk/contract";
import { getReasonText } from "@dopusk/i18n";
import { Button, Panel, SignMark, Wordmark } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import {
  clearSessionExpired,
  consumeSessionExpired,
  sanitizeReturnTo,
} from "../../lib/authRedirect";
import { ApiError } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { authProvidersQueryOptions, meKeys, signInWithSsoMutationOptions } from "../../services/me";
import { DemoBanner } from "../demo/DemoBanner";
import { DemoSignIn } from "../demo/DemoSignIn";
import { chooseDemoPersona, type DemoPersona } from "../demo/demo";

export type SignInDeniedReason = Extract<
  RejectionReason,
  | "person_disabled"
  | "sign_in_blocked"
  | "registration_closed"
  | "domain_not_allowed"
  | "account_not_linked"
  | "membership_required"
>;

const SIGN_IN_DENIED_REASONS = new Set<string>([
  "person_disabled",
  "sign_in_blocked",
  "registration_closed",
  "domain_not_allowed",
  "account_not_linked",
  "membership_required",
]);

function isSignInDeniedReason(value: string | undefined): value is SignInDeniedReason {
  return typeof value === "string" && SIGN_IN_DENIED_REASONS.has(value);
}

export interface LoginViewProps {
  productName: string;
  returnTo?: string;
  reason?: string;
  expired?: boolean;
}

export function LoginView({ productName, returnTo, reason, expired = false }: LoginViewProps) {
  const { t, locale } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const signInMutation = useMutation(signInWithSsoMutationOptions());
  const providersQuery = useQuery(authProvidersQueryOptions());

  const [sessionExpired] = useState<boolean>(() => expired || consumeSessionExpired());
  const [runtimeDeniedReason, setRuntimeDeniedReason] = useState<SignInDeniedReason | undefined>();
  const [demoPersona, setDemoPersona] = useState<DemoPersona>();

  const safeReturnTo = sanitizeReturnTo(returnTo);
  const deniedReason = runtimeDeniedReason ?? (isSignInDeniedReason(reason) ? reason : undefined);
  const hasSignInError = providersQuery.isError || (signInMutation.isError && !deniedReason);
  const isDefaultProduct = productName.toLowerCase() === "dopusk";

  const handleSignIn = (providerId: string) => {
    setRuntimeDeniedReason(undefined);
    signInMutation.mutate(
      { callbackURL: safeReturnTo, providerId },
      {
        onSuccess: (result) => {
          clearSessionExpired();
          if (result.redirectUrl) {
            window.location.assign(result.redirectUrl);
            return;
          }
          if (import.meta.env.MODE === "demo") {
            queryClient.clear();
          } else {
            void queryClient.invalidateQueries({ queryKey: meKeys.all });
          }
          void router.navigate({ href: safeReturnTo });
        },
        onError: (err) => {
          if (err instanceof ApiError && isSignInDeniedReason(err.reason)) {
            setRuntimeDeniedReason(err.reason);
          }
        },
      },
    );
  };

  const handleDemoPersona = (persona: DemoPersona) => {
    chooseDemoPersona(persona, locale);
    setDemoPersona(persona);
    handleSignIn("mock-oidc");
  };

  return (
    <div className={import.meta.env.MODE === "demo" ? "auth-shell demo-auth" : "auth-shell"}>
      {import.meta.env.MODE === "demo" ? <DemoBanner /> : null}
      <div className="auth-box">
        <Panel>
          <div className="auth-body">
            <h1 className="h1">
              {isDefaultProduct ? (
                <Wordmark height={28} label={productName} />
              ) : (
                <span className="row gap-ui-8">
                  <SignMark size={24} />
                  <span>{productName}</span>
                </span>
              )}
            </h1>

            {deniedReason ? (
              <div className="col gap-ui-4">
                <p className="h2">{t("auth.deniedTitle")}</p>
                <p className="hint err-tx">{getReasonText(locale, "auth", deniedReason)}</p>
              </div>
            ) : sessionExpired ? (
              <div className="col gap-ui-4">
                <p className="h2">{t("auth.sessionExpiredTitle")}</p>
                <p className="mu">{t("auth.sessionExpiredBody")}</p>
              </div>
            ) : (
              <p className="lead mu">{t("auth.tagline")}</p>
            )}

            {hasSignInError ? (
              <div className="col gap-ui-4">
                <p className="b">{t("auth.errorTitle")}</p>
                <p className="hint err-tx">{t("auth.errorBody")}</p>
              </div>
            ) : null}

            {providersQuery.isError ? (
              <Button variant="secondary" size="md" onClick={() => void providersQuery.refetch()}>
                {t("common.retry")}
              </Button>
            ) : null}

            {import.meta.env.MODE === "demo" ? (
              <DemoSignIn
                busyPersona={signInMutation.isPending ? demoPersona : undefined}
                onChoose={handleDemoPersona}
              />
            ) : (
              providersQuery.data?.providers.map((provider) => (
                <Button
                  key={provider.id}
                  variant="primary"
                  size="md"
                  busy={
                    signInMutation.isPending && signInMutation.variables?.providerId === provider.id
                  }
                  disabled={
                    signInMutation.isPending && signInMutation.variables?.providerId !== provider.id
                  }
                  busyLabel={t("common.sending")}
                  onClick={() => handleSignIn(provider.id)}
                >
                  {signInMutation.isError &&
                  !deniedReason &&
                  signInMutation.variables?.providerId === provider.id
                    ? t("auth.retryProvider", { provider: provider.name })
                    : t("auth.signInProvider", { provider: provider.name })}
                </Button>
              ))
            )}
          </div>
        </Panel>
      </div>
    </div>
  );
}
