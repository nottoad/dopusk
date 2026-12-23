import { YANDEX_CLUSTER_ID_RE, YANDEX_DATABASE_NAME_RE } from "@dopusk/connector-postgres/schema";
import type { MyGrant } from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { Button, FormDialog, RadioGroup } from "@dopusk/ui";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n";

type DatabaseConnection = NonNullable<MyGrant["databaseConnection"]>;

export const DATABASE_DIALOG_POPUP_CLASS = "dialog-popup database-connection-popup";

type CommandBlockKind = "signIn" | "connect";

interface CopyResult {
  attempt: number;
  text: string;
  kind: "copied" | "copyFailed";
}

function CommandBlock({
  command,
  copyLabel,
  copy,
  onCopy,
}: {
  command: string;
  copyLabel: string;
  copy: CopyResult | undefined;
  onCopy: (text: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const status = copy?.text === command ? copy.kind : undefined;

  return (
    <div className="min-w-0">
      <div className="database-command row items-start gap-ui-8 min-w-0">
        <code className="database-command-code mono13 min-w-0 flex-1 whitespace-pre-wrap">
          {command}
        </code>
        <Button
          variant="secondary"
          size="md"
          aria-label={copyLabel}
          onClick={() => void onCopy(command)}
        >
          {t("myAccess.connection.copy")}
        </Button>
      </div>
      <p role="status" className={status ? "hint m-0 mt-ui-4" : "hint m-0"}>
        {status
          ? t(status === "copied" ? "myAccess.connection.copied" : "myAccess.connection.copyFailed")
          : null}
      </p>
    </div>
  );
}

export function DatabaseConnectionDialog({
  connection,
  resourceName,
  selectedDatabase,
  onDatabaseChange,
  onGetPassword,
  onClose,
}: {
  connection: DatabaseConnection;
  resourceName: string;
  selectedDatabase: string | undefined;
  onDatabaseChange: (database: string) => void;
  onGetPassword: (() => void) | undefined;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const { clusterId, host, port, directTls, databases, role, auth } = connection;
  const selectedIndex = databases?.indexOf(selectedDatabase ?? "") ?? -1;
  const databaseIndex = selectedIndex === -1 ? 0 : selectedIndex;
  const database = databases?.[databaseIndex];
  const signInCommand =
    auth.method === "iam" && auth.federationId && YANDEX_CLUSTER_ID_RE.test(auth.federationId)
      ? `yc init --federation-id=${auth.federationId}`
      : undefined;
  const connectCommand =
    database !== undefined &&
    YANDEX_CLUSTER_ID_RE.test(clusterId) &&
    YANDEX_DATABASE_NAME_RE.test(database)
      ? `yc managed-postgresql connect --id ${clusterId} --db=${database}`
      : undefined;
  const topRef = useRef<HTMLDivElement | null>(null);
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const close = useCallback(() => onCloseRef.current(), []);
  const copyAttempt = useRef<Record<CommandBlockKind, number>>({ signIn: 0, connect: 0 });
  const previousCommands = useRef<Record<CommandBlockKind, string | undefined>>({
    signIn: signInCommand,
    connect: connectCommand,
  });
  const [copies, setCopies] = useState<Partial<Record<CommandBlockKind, CopyResult>>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    window.addEventListener("pagehide", close);
    window.addEventListener("popstate", close);
    return () => {
      window.removeEventListener("pagehide", close);
      window.removeEventListener("popstate", close);
    };
  }, [close]);

  if (
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement &&
    topRef.current?.contains(document.activeElement)
  ) {
    lastFocusedRef.current = document.activeElement;
  }

  useLayoutEffect(() => {
    const last = lastFocusedRef.current;
    const top = topRef.current;
    if (!last || !top) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && top.contains(active) && !active.matches(":disabled")) {
      return;
    }
    top.focus({ preventScroll: true });
    lastFocusedRef.current = top;
  });

  useLayoutEffect(() => {
    for (const block of ["signIn", "connect"] as const) {
      const current = block === "signIn" ? signInCommand : connectCommand;
      if (previousCommands.current[block] === current) continue;
      previousCommands.current[block] = current;
      copyAttempt.current[block] += 1;
      setCopies((previous) => {
        if (previous[block] === undefined) return previous;
        const next = { ...previous };
        delete next[block];
        return next;
      });
    }
  }, [signInCommand, connectCommand]);

  async function copyCommand(block: CommandBlockKind, text: string) {
    const attempt = ++copyAttempt.current[block];
    setCopies((previous) => {
      if (previous[block] === undefined) return previous;
      const next = { ...previous };
      delete next[block];
      return next;
    });
    let kind: CopyResult["kind"] = "copied";
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      kind = "copyFailed";
    }
    const result = { attempt, text, kind };
    if (result.attempt === copyAttempt.current[block] && mountedRef.current) {
      setCopies((previous) => ({ ...previous, [block]: result }));
    }
  }

  const commandUnavailable = (
    <p className="mu m-0 wrap-anywhere">{t("myAccess.connection.commandUnavailable")}</p>
  );

  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={t("myAccess.connection.title")}
      description={resourceName}
      popupClassName={DATABASE_DIALOG_POPUP_CLASS}
      initialFocus={topRef}
      finalFocus={false}
    >
      <div ref={topRef} tabIndex={-1} className="database-connection-body col gap-ui-16 min-w-0">
        <dl className="dl min-w-0">
          <div>
            <dt>{t("myAccess.connection.host")}</dt>
            <dd className="mono whitespace-normal wrap-anywhere min-w-0">{host}</dd>
          </div>
          <div>
            <dt>{t("myAccess.connection.port")}</dt>
            <dd className="mono">{port}</dd>
          </div>
          <div>
            <dt>{t("myAccess.connection.tls")}</dt>
            <dd className="row flex-wrap gap-x-ui-8 gap-y-ui-4 min-w-0">
              <code className="mono">{directTls.mode}</code>
              <a
                className="underline wrap-anywhere"
                href={directTls.caUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("myAccess.connection.caLink")}
              </a>
            </dd>
          </div>
          <div>
            <dt>{t("myAccess.connection.databases")}</dt>
            <dd className="col gap-ui-4 min-w-0">
              {databases ? (
                databases.map((name) => (
                  <code key={name} className="mono whitespace-normal wrap-anywhere min-w-0">
                    {name}
                  </code>
                ))
              ) : (
                <span className="mu wrap-anywhere">
                  {t("myAccess.connection.databasesMissing")}
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>{t("myAccess.connection.role")}</dt>
            <dd className="mono whitespace-normal wrap-anywhere min-w-0">{role}</dd>
          </div>
          <div>
            <dt>{t("myAccess.connection.login")}</dt>
            <dd
              className={
                auth.login
                  ? "mono whitespace-normal wrap-anywhere min-w-0"
                  : "mu wrap-anywhere min-w-0"
              }
            >
              {auth.login ?? t("myAccess.connection.loginMissing")}
            </dd>
          </div>
        </dl>

        {auth.method === "password" ? (
          <div className="col gap-ui-8 min-w-0">
            <p className="m-0 wrap-anywhere">
              {auth.lastDeliveredAt
                ? t("myAccess.databasePassword.lastDelivered", {
                    date: formatDateTime(auth.lastDeliveredAt, locale),
                  })
                : t("myAccess.databasePassword.neverDelivered")}
            </p>
            <div>
              <Button
                variant="secondary"
                size="md"
                disabled={!auth.canOrder || !onGetPassword}
                onClick={onGetPassword}
              >
                {t("myAccess.databasePassword.title")}
              </Button>
            </div>
            {!auth.canOrder ? (
              <p className="hint m-0 wrap-anywhere">
                {getReasonText(
                  locale,
                  // A missing account is worded only in the connector group (docs/WRITING.md §4.6).
                  auth.cannotOrderReason === "account_missing" ? "connector" : "auth",
                  auth.cannotOrderReason,
                )}
              </p>
            ) : null}
          </div>
        ) : (
          <div className="col gap-ui-8 min-w-0">
            <p className="b m-0">{t("myAccess.connection.cliTitle")}</p>
            {auth.method === "iam" && auth.federationId ? (
              <>
                <p className="m-0">{t("myAccess.connection.signIn")}</p>
                {signInCommand ? (
                  <CommandBlock
                    command={signInCommand}
                    copyLabel={t("myAccess.connection.copySignInAria")}
                    copy={copies.signIn}
                    onCopy={(text) => copyCommand("signIn", text)}
                  />
                ) : (
                  commandUnavailable
                )}
              </>
            ) : (
              <p className="m-0">{t("myAccess.connection.signInOwnProfile")}</p>
            )}
            {database !== undefined && databases ? (
              <>
                <p className="m-0">{t("myAccess.connection.connectStep")}</p>
                {databases.length > 1 ? (
                  <div className="min-w-0">
                    <RadioGroup
                      label={t("myAccess.connection.databaseChoice")}
                      value={String(databaseIndex)}
                      onValueChange={(next) =>
                        onDatabaseChange(databases[Number(next)] ?? database)
                      }
                      options={databases.map((name, index) => ({
                        value: String(index),
                        label: name,
                      }))}
                    />
                  </div>
                ) : null}
                {connectCommand ? (
                  <CommandBlock
                    command={connectCommand}
                    copyLabel={t("myAccess.connection.copyConnectAria")}
                    copy={copies.connect}
                    onCopy={(text) => copyCommand("connect", text)}
                  />
                ) : (
                  commandUnavailable
                )}
              </>
            ) : null}
          </div>
        )}
        <div className="col gap-ui-8 min-w-0">
          <p className="b m-0">{t("myAccess.connection.guiTitle")}</p>
          <p className="m-0">{t("myAccess.connection.guiDbeaver")}</p>
          <p className="m-0">{t("myAccess.connection.guiDatagrip")}</p>
          {auth.method === "iam" ? (
            <p className="hint m-0">{t("myAccess.connection.guiCaveat")}</p>
          ) : null}
        </div>
        <div className="dialog-actions">
          <Button variant="secondary" size="md" onClick={close}>
            {t("common.close")}
          </Button>
        </div>
      </div>
    </FormDialog>
  );
}
