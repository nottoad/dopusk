import { positiveIdSchema, type TaskResponse } from "@dopusk/contract";
import { getReasonText } from "@dopusk/i18n/client";
import { Banner, Button, FormDialog, useToast } from "@dopusk/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  createRecipientKeyPair,
  openSealedServiceCredential,
  type RecipientKeyPair,
  supportsSealedPickup,
} from "../../lib/recipientKeys";
import {
  issueServiceCredentialMutationOptions,
  pickupServiceCredential,
  serviceIdentitiesKeys,
} from "../../services/serviceIdentities";
import { useJobPoll } from "../tasks/useJobPoll";

export interface IssueServiceCredentialTarget {
  grantId: number;
  entitlementName: string;
  systemName: string;
}

export interface IssueServiceCredentialDialogProps {
  open: boolean;
  target: IssueServiceCredentialTarget | null;
  ownerPersonId: number;
  onOpenChange: (open: boolean) => void;
}

interface CredentialOrder {
  controller: AbortController;
  keys?: RecipientKeyPair;
}

export function IssueServiceCredentialDialog({
  open,
  target,
  ownerPersonId,
  onOpenChange,
}: IssueServiceCredentialDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const issueMutation = useMutation(issueServiceCredentialMutationOptions());
  const orderRef = useRef<CredentialOrder | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const [capable, setCapable] = useState(false);
  const [pending, setPending] = useState(false);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clearOrder = useCallback(() => {
    const current = orderRef.current;
    orderRef.current = null;
    if (current) {
      current.keys?.dispose();
      current.keys = undefined;
      current.controller.abort();
    }
  }, []);

  const resetDialogState = useCallback(() => {
    clearOrder();
    setPending(false);
    setRevealedToken(null);
    setCopied(false);
    setError(null);
  }, [clearOrder]);

  const close = useCallback(() => {
    resetDialogState();
    onOpenChangeRef.current(false);
  }, [resetDialogState]);

  useEffect(() => {
    if (!open) {
      resetDialogState();
    }
  }, [open, resetDialogState]);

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

  const grantId = target?.grantId;

  async function completeOrder(task: TaskResponse) {
    const current = orderRef.current;
    if (!current?.keys || grantId === undefined) return;
    if (task.operation !== "issue_credential") {
      clearOrder();
      poll.reset();
      setPending(false);
      setError(t("serviceIdentities.credentials.issue.error"));
      return;
    }

    const { signal } = current.controller;
    try {
      const rawId = task.result?.credentialId;
      const credentialId = positiveIdSchema.parse(Number(rawId));
      const { sealed } = await pickupServiceCredential(credentialId, signal);
      signal.throwIfAborted();
      if (!current.keys) return;
      const secret = await openSealedServiceCredential(
        sealed,
        current.keys.recipient,
        {
          credentialId: String(credentialId),
          grantId: String(grantId),
          taskId: String(task.id),
          ownerPersonId: String(ownerPersonId),
        },
        signal,
      );
      signal.throwIfAborted();
      setRevealedToken(secret);
      setCopied(false);
      void queryClient.invalidateQueries({
        queryKey: serviceIdentitiesKeys.grantCredentials(grantId),
        refetchType: "active",
      });
      clearOrder();
      poll.reset();
      setPending(false);
    } catch {
      if (signal.aborted) return;
      clearOrder();
      poll.reset();
      setPending(false);
      setError(t("serviceIdentities.credentials.issue.pickupError"));
    }
  }

  const poll = useJobPoll({
    onSuccess: (task) => void completeOrder(task),
    onError: (task, cause) => {
      if (!orderRef.current) return;
      clearOrder();
      poll.reset();
      setPending(false);
      if (task?.error) {
        setError(getReasonText(locale, "connector", task.error));
      } else if (cause instanceof ApiError) {
        setError(getErrorDisplay(cause, locale).description);
      } else {
        setError(t("serviceIdentities.credentials.issue.error"));
      }
    },
  });

  async function handleIssue() {
    if (!target || orderRef.current || !capable) return;
    setError(null);
    const current: CredentialOrder = { controller: new AbortController() };
    orderRef.current = current;
    const { signal } = current.controller;
    setPending(true);
    try {
      const keys = await createRecipientKeyPair();
      if (signal.aborted) keys.dispose();
      signal.throwIfAborted();
      current.keys = keys;
      const { taskId } = await issueMutation.mutateAsync({
        grantId: target.grantId,
        body: { recipientKey: keys.recipientKey },
        signal,
      });
      if (!signal.aborted) {
        poll.start(taskId);
      }
    } catch (cause) {
      if (signal.aborted) return;
      clearOrder();
      poll.reset();
      setPending(false);
      setError(
        cause instanceof ApiError
          ? getErrorDisplay(cause, locale).description
          : t("serviceIdentities.credentials.issue.error"),
      );
    }
  }

  async function handleCopy() {
    if (!revealedToken) return;
    try {
      await navigator.clipboard.writeText(revealedToken);
      setCopied(true);
      toast.showSuccess(t("serviceIdentities.credentials.reveal.copiedToast"));
    } catch {
      setCopied(false);
    }
  }

  if (!open || !target) {
    return null;
  }

  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          poll.reset();
          close();
        }
      }}
      title={
        revealedToken !== null
          ? t("serviceIdentities.credentials.reveal.title")
          : t("serviceIdentities.credentials.issue.title")
      }
      description={
        revealedToken !== null
          ? t("serviceIdentities.credentials.reveal.warning")
          : t("serviceIdentities.credentials.issue.description", {
              resource: target.entitlementName,
              system: target.systemName,
            })
      }
    >
      {revealedToken !== null ? (
        <div className="col gap-ui-16">
          <div className="agent-token-box">
            <code className="agent-token-value">{revealedToken}</code>
          </div>
          <div className="dialog-actions">
            <Button type="button" variant="secondary" size="md" onClick={() => void handleCopy()}>
              {copied
                ? t("serviceIdentities.credentials.reveal.copied")
                : t("serviceIdentities.credentials.reveal.copy")}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="md"
              onClick={() => {
                poll.reset();
                close();
              }}
            >
              {t("serviceIdentities.credentials.reveal.done")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="col gap-ui-16">
          <Banner tone="warn">{t("serviceIdentities.credentials.issue.rotationWarning")}</Banner>
          {!capable ? (
            <p className="hint err-tx" role="alert">
              {t("serviceIdentities.credentials.issue.unsupportedBrowser")}
            </p>
          ) : null}
          {error ? (
            <p className="hint err-tx" role="alert">
              {error}
            </p>
          ) : null}
          <div className="dialog-actions">
            <Button
              type="button"
              variant="secondary"
              size="md"
              disabled={pending}
              onClick={() => {
                poll.reset();
                close();
              }}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="md"
              disabled={!capable}
              busy={pending}
              busyLabel={t("serviceIdentities.credentials.issue.busy")}
              onClick={() => void handleIssue()}
            >
              {t("serviceIdentities.credentials.issue.confirm")}
            </Button>
          </div>
        </div>
      )}
    </FormDialog>
  );
}
