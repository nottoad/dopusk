import { positiveIdSchema, type TaskResponse } from "@dopusk/contract";
import { getReasonText } from "@dopusk/i18n/client";
import { Banner, Button, FormDialog } from "@dopusk/ui";
import { useQueryClient } from "@tanstack/react-query";
import { type ComponentProps, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  createRecipientKeyPair,
  openSealedDatabasePassword,
  type RecipientKeyPair,
  supportsSealedPickup,
} from "../../lib/recipientKeys";
import { grantKeys } from "../../services";
import { orderDatabasePassword, pickupDatabasePassword } from "../../services/databasePassword";
import { useJobPoll } from "../tasks/useJobPoll";

interface PasswordOrder {
  controller: AbortController;
  keys?: RecipientKeyPair;
}

export function DatabasePasswordDialog({
  grantId,
  personId,
  canOrder,
  onClose,
  popupClassName,
  finalFocus,
}: {
  grantId: number;
  personId: number;
  canOrder: boolean;
  onClose: () => void;
  popupClassName?: string;
  finalFocus?: ComponentProps<typeof FormDialog>["finalFocus"];
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const order = useRef<PasswordOrder | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [capable, setCapable] = useState(false);
  const [pending, setPending] = useState(false);
  const [password, setPassword] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clearOrder = useCallback(() => {
    const current = order.current;
    order.current = null;
    if (current) {
      current.keys?.dispose();
      current.keys = undefined;
      current.controller.abort();
    }
  }, []);
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: grantKeys.mine() });
  }, [queryClient]);
  const close = useCallback(() => {
    clearOrder();
    setPassword(null);
    onCloseRef.current();
  }, [clearOrder]);
  useEffect(() => {
    let active = true;
    void supportsSealedPickup().then((supported) => {
      if (active) setCapable(supported);
    });
    window.addEventListener("pagehide", close);
    window.addEventListener("popstate", close);
    return () => {
      active = false;
      window.removeEventListener("pagehide", close);
      window.removeEventListener("popstate", close);
      clearOrder();
    };
  }, [clearOrder, close]);

  function finish() {
    clearOrder();
    poll.reset();
    setPending(false);
    refresh();
  }

  async function complete(task: TaskResponse) {
    const current = order.current;
    if (!current?.keys) return;
    if (task.operation !== "issue_database_password") {
      finish();
      setError(t("myAccess.databasePassword.error"));
      return;
    }
    const { signal } = current.controller;
    try {
      const credentialId = positiveIdSchema.parse(Number(task.result?.credentialId));
      const { sealed } = await pickupDatabasePassword(credentialId, signal);
      signal.throwIfAborted();
      if (!current.keys) return;
      const secret = await openSealedDatabasePassword(
        sealed,
        current.keys.recipient,
        {
          credentialId: String(credentialId),
          grantId: String(grantId),
          taskId: String(task.id),
          personId: String(personId),
        },
        signal,
      );
      signal.throwIfAborted();
      setPassword(secret);
      finish();
    } catch (cause) {
      if (signal.aborted) return;
      finish();
      setError(
        cause instanceof ApiError && cause.status === 404
          ? t("myAccess.databasePassword.expired")
          : t("myAccess.databasePassword.pickupError"),
      );
    }
  }

  const poll = useJobPoll({
    onSuccess: (task) => void complete(task),
    onError: (task, cause) => {
      if (!order.current) return;
      finish();
      setError(
        task?.error
          ? getReasonText(locale, "connector", task.error)
          : cause instanceof ApiError
            ? getErrorDisplay(cause, locale).description
            : t("myAccess.databasePassword.error"),
      );
    },
  });

  async function submit() {
    if (!capable || !canOrder || order.current) return;
    setError(null);
    const current: PasswordOrder = { controller: new AbortController() };
    order.current = current;
    const { signal } = current.controller;
    setPending(true);
    try {
      const keys = await createRecipientKeyPair();
      if (signal.aborted) keys.dispose();
      signal.throwIfAborted();
      current.keys = keys;
      const { taskId } = await orderDatabasePassword(
        grantId,
        { recipientKey: keys.recipientKey },
        signal,
      );
      signal.throwIfAborted();
      refresh();
      poll.start(taskId);
    } catch (cause) {
      if (signal.aborted) return;
      finish();
      setError(
        cause instanceof ApiError
          ? getErrorDisplay(cause, locale).description
          : t("myAccess.databasePassword.error"),
      );
    }
  }

  async function copy() {
    if (password === null) return;
    try {
      await navigator.clipboard.writeText(password);
      setCopied(true);
    } catch {
      setError(t("myAccess.databasePassword.copyError"));
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          poll.reset();
          close();
        }
      }}
      title={t("myAccess.databasePassword.title")}
      popupClassName={popupClassName}
      finalFocus={finalFocus}
    >
      {password !== null ? (
        <div className="col gap-ui-16">
          <p role="status">{t("myAccess.databasePassword.once")}</p>
          <div className="database-password-box">
            <code className="database-password-value">{password}</code>
          </div>
          {error ? (
            <p className="hint err-tx" role="alert">
              {error}
            </p>
          ) : null}
          <div className="dialog-actions">
            <Button variant="secondary" onClick={() => void copy()}>
              {copied ? t("myAccess.databasePassword.copied") : t("myAccess.databasePassword.copy")}
            </Button>
            <Button variant="primary" onClick={close}>
              {t("common.close")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="col gap-ui-16">
          <Banner tone="warn">{t("myAccess.databasePassword.warning")}</Banner>
          {!capable ? (
            <p className="hint err-tx" role="alert">
              {t("myAccess.databasePassword.unsupported")}
            </p>
          ) : null}
          {error ? (
            <p className="hint err-tx" role="alert">
              {error}
            </p>
          ) : null}
          <div className="dialog-actions">
            <Button
              variant="secondary"
              onClick={() => {
                poll.reset();
                close();
              }}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={!capable || !canOrder}
              busy={pending}
              busyLabel={t("myAccess.databasePassword.busy")}
              onClick={() => void submit()}
            >
              {t("myAccess.databasePassword.confirm")}
            </Button>
          </div>
        </div>
      )}
    </FormDialog>
  );
}
