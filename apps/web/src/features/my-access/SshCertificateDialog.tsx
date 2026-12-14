import type { MyGrant, SshCertificateResult } from "@dopusk/contract";
import { formatDateTime, type TranslationKey } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { Button, Checkbox, FormDialog, TextAreaField } from "@dopusk/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  getSshCertificateResult,
  requestSshCertificateMutationOptions,
  sshCertificateKeys,
} from "../../services/ssh";
import { taskKeys } from "../../services/tasks";
import { BlockErrorState } from "../shell/StateScreens";
import { useJobPoll } from "../tasks/useJobPoll";

const MAX_GRANTS = 256;
const MAX_PUBLIC_KEY_BYTES = 16 * 1024;
const PUBLIC_KEY_LINE = /^(?:ssh-|ecdsa-|sk-)\S+[ \t]+[A-Za-z0-9+/]+={0,2}(?:[ \t]+[^\r\n]*)?$/;
const CERTIFICATE_FILENAME = "dopusk-cert.pub";
const CERTIFICATE_PATH = `~/.ssh/${CERTIFICATE_FILENAME}`;
const CONNECT_COMMAND = `ssh -i ~/.ssh/id_ed25519 -o CertificateFile=${CERTIFICATE_PATH} deploy@host`;

function publicKeyError(value: string): TranslationKey | undefined {
  const key = value.trim();
  if (!key) return "ssh.publicKeyRequired";
  if (
    !PUBLIC_KEY_LINE.test(key) ||
    /-----BEGIN|PuTTY-User-Key-File/i.test(key) ||
    key.includes("\0") ||
    new TextEncoder().encode(key).length > MAX_PUBLIC_KEY_BYTES
  ) {
    return "reason.connector.ssh_key_unsupported";
  }
}

function IssuedCertificate({
  result,
  onClose,
}: {
  result: SshCertificateResult;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const fieldId = useId();
  const [copyStatus, setCopyStatus] = useState<"ssh.copied" | "ssh.copyFailed">();

  async function copyCertificate() {
    try {
      await navigator.clipboard.writeText(result.certificate);
      setCopyStatus("ssh.copied");
    } catch {
      setCopyStatus("ssh.copyFailed");
    }
  }

  function downloadCertificate() {
    const url = URL.createObjectURL(
      new Blob([`${result.certificate.trimEnd()}\n`], { type: "text/plain" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = CERTIFICATE_FILENAME;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <>
      <dl className="dl col gap-ui-8 m-0">
        <div>
          <dt className="sm mu">{t("ssh.principals")}</dt>
          <dd className="m-0 mono break-all">{result.principals.join(", ")}</dd>
        </div>
        <div>
          <dt className="sm mu">{t("ssh.validBefore")}</dt>
          <dd className="m-0">{formatDateTime(result.validBefore, locale)}</dd>
        </div>
      </dl>
      <TextAreaField
        id={fieldId}
        label={t("ssh.certificate")}
        value={result.certificate}
        textareaClassName="mono"
        readOnly
      />
      <div className="col gap-ui-8">
        <p className="hint">{t("ssh.saveCertificate", { path: CERTIFICATE_PATH })}</p>
        <code className="mono break-words">{CONNECT_COMMAND}</code>
        <p className="hint">{t("ssh.connectCommand")}</p>
      </div>
      {copyStatus ? (
        <p role="status" className="hint">
          {t(copyStatus)}
        </p>
      ) : null}
      <div className="dialog-actions">
        <Button size="md" variant="tertiary" onClick={onClose}>
          {t("common.close")}
        </Button>
        <Button size="md" onClick={() => void copyCertificate()}>
          {t("ssh.copyCertificate")}
        </Button>
        <Button size="md" variant="primary" onClick={downloadCertificate}>
          {t("ssh.downloadCertificate")}
        </Button>
      </div>
    </>
  );
}

interface SshCertificateDialogProps {
  system: MyGrant["system"];
  grants: readonly MyGrant[];
  loadingGrants: boolean;
  grantsError: unknown;
  onRetryGrants: () => void;
  onClose: () => void;
}

export function SshCertificateDialog({
  system,
  grants,
  loadingGrants,
  grantsError,
  onRetryGrants,
  onClose,
}: SshCertificateDialogProps) {
  const { t, locale } = useI18n();
  const keyId = useId();
  const grantsErrorId = useId();
  const [publicKey, setPublicKey] = useState("");
  const [keyError, setKeyError] = useState<TranslationKey>();
  const [unselected, setUnselected] = useState<ReadonlySet<number>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const queryClient = useQueryClient();
  const request = useMutation(requestSshCertificateMutationOptions());
  const poll = useJobPoll({ invalidateQueryKeys: [sshCertificateKeys.all] });
  const selectedIds = grants.filter((grant) => !unselected.has(grant.id)).map((grant) => grant.id);
  const busy = request.isPending || poll.isPolling;
  const canCheckStatus = poll.taskId !== null && (poll.isTimedOut || Boolean(poll.error));
  const result = poll.isDone ? getSshCertificateResult(poll.task) : undefined;
  const selectionError =
    selectedIds.length === 0
      ? t("ssh.grantSelectionRequired")
      : selectedIds.length > MAX_GRANTS
        ? t("ssh.grantSelectionLimit", { count: MAX_GRANTS })
        : undefined;
  const requestError = request.isError ? getErrorDisplay(request.error, locale) : undefined;
  const requestKeyError = requestError?.fieldErrors.publicKey;
  const requestNotice =
    requestError?.description === requestKeyError ? undefined : requestError?.description;
  const error = poll.isTimedOut
    ? t("ssh.waitTimedOut")
    : poll.error
      ? getErrorDisplay(poll.error, locale).description
      : poll.errorCode
        ? getReasonText(locale, "connector", poll.errorCode)
        : poll.isDone && !result
          ? t("ssh.resultUnavailable")
          : requestNotice;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || loadingGrants || grantsError || canCheckStatus || result) return;
    setSubmitted(true);
    const invalidKey = publicKeyError(publicKey);
    setKeyError(invalidKey);
    if (invalidKey) {
      document.getElementById(keyId)?.focus();
      return;
    }
    if (selectionError) return;
    poll.reset();
    request.mutate(
      { system: system.code, publicKey: publicKey.trim(), grantIds: selectedIds },
      { onSuccess: ({ taskId }) => poll.start(taskId) },
    );
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open && !request.isPending) onClose();
      }}
      title={t("ssh.getCertificate")}
      description={system.name}
    >
      {result ? (
        <IssuedCertificate result={result} onClose={onClose} />
      ) : (
        <form className="col gap-ui-16" onSubmit={submit}>
          <TextAreaField
            id={keyId}
            label={t("ssh.publicKey")}
            hint={t("ssh.publicKeyHint")}
            error={keyError ? t(keyError) : requestKeyError}
            textareaClassName="mono"
            autoComplete="off"
            spellCheck={false}
            disabled={busy || canCheckStatus}
            value={publicKey}
            onBlur={() => {
              if (publicKey) setKeyError(publicKeyError(publicKey));
            }}
            onChange={(event) => {
              setPublicKey(event.target.value);
              setKeyError(undefined);
              if (request.isError) request.reset();
            }}
          />
          {grantsError ? (
            <BlockErrorState
              description={getErrorDisplay(grantsError, locale).description}
              onRetry={onRetryGrants}
            />
          ) : loadingGrants ? (
            <p className="hint" role="status">
              {t("common.loadingMore")}
            </p>
          ) : (
            <fieldset
              className="col gap-ui-8 m-0 p-0 border-0"
              aria-describedby={submitted && selectionError ? grantsErrorId : undefined}
            >
              <legend className="lab">{t("ssh.grantSelection")}</legend>
              {grants.map((grant) => (
                <Checkbox
                  key={grant.id}
                  label={grant.entitlement.name}
                  checked={!unselected.has(grant.id)}
                  disabled={busy || canCheckStatus}
                  onCheckedChange={(checked) => {
                    setUnselected((current) => {
                      const next = new Set(current);
                      if (checked) next.delete(grant.id);
                      else next.add(grant.id);
                      return next;
                    });
                  }}
                />
              ))}
              {submitted && selectionError ? (
                <p id={grantsErrorId} className="hint err-tx" role="alert">
                  {selectionError}
                </p>
              ) : null}
            </fieldset>
          )}
          {error ? (
            <p className="hint err-tx" role="alert">
              {error}
            </p>
          ) : null}
          <div className="dialog-actions">
            <Button size="md" disabled={request.isPending} onClick={onClose}>
              {t(poll.taskId !== null ? "common.close" : "common.back")}
            </Button>
            {canCheckStatus ? (
              <Button
                size="md"
                variant="primary"
                onClick={() => {
                  if (poll.taskId === null) return;
                  poll.start(poll.taskId);
                  void queryClient.invalidateQueries({ queryKey: taskKeys.detail(poll.taskId) });
                }}
              >
                {t("ssh.checkStatus")}
              </Button>
            ) : (
              <Button
                type="submit"
                size="md"
                variant="primary"
                disabled={loadingGrants || Boolean(grantsError)}
                busy={busy}
                busyLabel={t("ssh.issuing")}
              >
                {t("ssh.getCertificate")}
              </Button>
            )}
          </div>
        </form>
      )}
    </FormDialog>
  );
}
