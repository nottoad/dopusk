import { YANDEX_CLUSTER_ID_RE, YANDEX_DATABASE_NAME_RE } from "@dopusk/connector-postgres/schema";
import type { MyGrant } from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import { Button, RadioGroup } from "@dopusk/ui";
import { useState } from "react";
import { useI18n } from "../../lib/i18n";
import type { DatabaseConnectionUi } from "./connectionUi";
import { DatabasePasswordDialog } from "./DatabasePasswordDialog";

type DatabaseConnection = NonNullable<MyGrant["databaseConnection"]>;

export interface CopyResult {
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
      <div className="row items-start gap-ui-8">
        <code className="mono13 min-w-0 flex-1 whitespace-pre-wrap break-words">{command}</code>
        <Button
          variant="secondary"
          size="sm"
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

// The open state and the chosen database live with the caller, keyed by grant: the row can move to
// another group when the list refreshes, which remounts this section.
export function DatabaseConnectionSection({
  connection,
  ui,
  onUiChange,
  copy,
  onCopy,
  grantId,
  personId,
}: {
  connection: DatabaseConnection;
  ui: DatabaseConnectionUi | undefined;
  onUiChange: (patch: DatabaseConnectionUi) => void;
  copy: CopyResult | undefined;
  onCopy: (text: string) => Promise<void>;
  grantId: number;
  personId: number | undefined;
}) {
  const { t, locale } = useI18n();
  const [passwordOpen, setPasswordOpen] = useState(false);

  const { clusterId, host, port, directTls, databases, role, auth } = connection;
  const selectedIndex = databases?.indexOf(ui?.database ?? "") ?? -1;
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
  const commandUnavailable = (
    <p className="mu m-0">{t("myAccess.connection.commandUnavailable")}</p>
  );

  return (
    <details
      open={ui?.open ?? false}
      onToggle={(event) => {
        if (event.currentTarget.open !== (ui?.open ?? false)) {
          onUiChange({ open: event.currentTarget.open });
        }
      }}
      className="sunk mt-ui-8 p-ui-12 min-w-0"
    >
      <summary className="b cursor-pointer app-mobile:-my-ui-12 app-mobile:py-ui-12">
        {t("myAccess.connection.title")}
      </summary>
      <div className="col gap-ui-16 min-w-0 pt-ui-12">
        <dl className="dl">
          <div>
            <dt>{t("myAccess.connection.host")}</dt>
            <dd className="mono whitespace-normal wrap-anywhere">{host}</dd>
          </div>
          <div>
            <dt>{t("myAccess.connection.port")}</dt>
            <dd className="mono">{port}</dd>
          </div>
          <div>
            <dt>{t("myAccess.connection.tls")}</dt>
            <dd className="row flex-wrap gap-x-ui-8 gap-y-ui-4">
              <code className="mono">{directTls.mode}</code>
              <a
                className="underline"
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
            <dd className="col gap-ui-4">
              {databases ? (
                databases.map((name) => (
                  <code key={name} className="mono whitespace-normal wrap-anywhere">
                    {name}
                  </code>
                ))
              ) : (
                <span className="mu">{t("myAccess.connection.databasesMissing")}</span>
              )}
            </dd>
          </div>
          <div>
            <dt>{t("myAccess.connection.role")}</dt>
            <dd className="mono whitespace-normal wrap-anywhere">{role}</dd>
          </div>
          <div>
            <dt>{t("myAccess.connection.login")}</dt>
            <dd className={auth.login ? "mono whitespace-normal wrap-anywhere" : "mu"}>
              {auth.login ?? t("myAccess.connection.loginMissing")}
            </dd>
          </div>
        </dl>

        {auth.method === "password" ? (
          <div className="col gap-ui-8 min-w-0">
            <p className="m-0">
              {auth.lastDeliveredAt
                ? t("myAccess.databasePassword.lastDelivered", {
                    date: formatDateTime(auth.lastDeliveredAt, locale),
                  })
                : t("myAccess.databasePassword.neverDelivered")}
            </p>
            <div>
              <Button
                variant="secondary"
                disabled={!auth.canOrder || personId === undefined}
                onClick={() => setPasswordOpen(true)}
              >
                {t("myAccess.databasePassword.title")}
              </Button>
            </div>
            {!auth.canOrder ? (
              <p className="hint m-0">{t("myAccess.databasePassword.unavailable")}</p>
            ) : null}
            {passwordOpen && personId !== undefined ? (
              <DatabasePasswordDialog
                grantId={grantId}
                personId={personId}
                onClose={() => setPasswordOpen(false)}
              />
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
                    copy={copy}
                    onCopy={onCopy}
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
                  <div className="min-w-0 [&_.opt>span:last-child]:wrap-anywhere">
                    <RadioGroup
                      label={t("myAccess.connection.databaseChoice")}
                      value={String(databaseIndex)}
                      onValueChange={(next) => onUiChange({ database: databases[Number(next)] })}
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
                    copy={copy}
                    onCopy={onCopy}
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
      </div>
    </details>
  );
}
