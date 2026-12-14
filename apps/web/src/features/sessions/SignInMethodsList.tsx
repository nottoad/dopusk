import type { AuthProvidersResponse, SignInMethod } from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { Button, GitCompareIcon, GlobeIcon } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";

export interface SignInMethodsListProps {
  methods: SignInMethod[];
  // Providers the caller may still link; leave out where only an admin unlinks.
  available?: AuthProvidersResponse["providers"];
  onConnect?: (providerId: string) => void;
  connecting?: string;
  onUnlink: (method: SignInMethod) => void;
  unlinking?: string;
}

export function SignInMethodsList({
  methods,
  available,
  onConnect,
  connecting,
  onUnlink,
  unlinking,
}: SignInMethodsListProps) {
  const { t, locale } = useI18n();
  // Without the only method the person could never sign in again.
  const lastMethodReason = getReasonText(locale, "auth", "last_sign_in_method");
  const busy = connecting !== undefined || unlinking !== undefined;

  return (
    <div>
      {methods.map((method) => (
        <div key={method.id} className="li">
          <div className="row gap-ui-8 flex-fill min-w-0">
            {method.type === "github" ? <GitCompareIcon /> : <GlobeIcon />}
            <div className="col flex-fill min-w-0">
              <span className="b cut">{method.providerName}</span>
              <span className="sm mu">
                {t("shell.sessions.methodsLinked", {
                  date: formatDateTime(method.linkedAt, locale),
                })}
              </span>
              {method.canUnlink ? null : <span className="sm mu">{lastMethodReason}</span>}
            </div>
          </div>
          <Button
            variant="danger"
            size="sm"
            disabled={!method.canUnlink || busy}
            onClick={() => onUnlink(method)}
          >
            {t("shell.sessions.unlink")}
          </Button>
        </div>
      ))}
      {onConnect
        ? available?.map((provider) => (
            <div key={provider.id} className="li">
              <div className="row gap-ui-8 flex-fill min-w-0">
                {provider.type === "github" ? <GitCompareIcon /> : <GlobeIcon />}
                <span className="b cut flex-fill">{provider.name}</span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                busy={connecting === provider.id}
                busyLabel={t("common.sending")}
                disabled={busy && connecting !== provider.id}
                onClick={() => onConnect(provider.id)}
              >
                {t("shell.sessions.methodsConnect", { provider: provider.name })}
              </Button>
            </div>
          ))
        : null}
      {onConnect && available?.length === 0 ? (
        <div className="li">
          <span className="sm mu">{t("shell.sessions.methodsNothingToConnect")}</span>
        </div>
      ) : null}
    </div>
  );
}
