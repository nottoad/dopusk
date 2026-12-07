import { TextField } from "@dopusk/ui";
import { useId } from "react";
import { useI18n } from "../../lib/i18n";
import { buildSshPrincipal, getSshCatalogError, type SshCatalogDraft } from "./sshCatalogModel";

interface SshCatalogFieldsProps {
  value: SshCatalogDraft;
  connection: unknown;
  error?: string;
  readOnly: boolean;
  onBlur: () => void;
  onChange: (value: SshCatalogDraft) => void;
}

export function SshCatalogFields({
  value,
  connection,
  error,
  readOnly,
  onBlur,
  onChange,
}: SshCatalogFieldsProps) {
  const { t } = useI18n();
  const id = useId();
  const issue = getSshCatalogError(value, connection);
  const forbiddenLogin = issue === "catalogAdmin.err.sshLoginForbidden";
  return (
    <div className="col gap-ui-16">
      <TextField
        id={`${id}-host-group`}
        label={t("catalogAdmin.form.sshHostGroup")}
        value={value.hostGroup}
        error={forbiddenLogin ? undefined : error}
        readOnly={readOnly}
        hint={readOnly ? t("catalogAdmin.form.sshPrincipalLocked") : undefined}
        autoCapitalize="none"
        spellCheck={false}
        onBlur={onBlur}
        onChange={(event) => onChange({ ...value, hostGroup: event.target.value })}
      />
      <TextField
        id={`${id}-local-login`}
        label={t("catalogAdmin.form.sshLocalLogin")}
        value={value.login}
        error={forbiddenLogin ? error : undefined}
        readOnly={readOnly}
        autoCapitalize="none"
        spellCheck={false}
        onBlur={onBlur}
        onChange={(event) => onChange({ ...value, login: event.target.value })}
      />
      {issue === undefined ? (
        <div className="col gap-ui-4">
          <span className="hint">
            {t("catalogAdmin.form.sshPrincipalFile", {
              path: `/etc/ssh/auth_principals/${value.login}`,
            })}
          </span>
          <code className="mono13 wrap-anywhere">{buildSshPrincipal(value)}</code>
        </div>
      ) : null}
    </div>
  );
}
