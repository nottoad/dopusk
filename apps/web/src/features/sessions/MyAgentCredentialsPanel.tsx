import {
  ADMIN_AGENT_SCOPES,
  AGENT_SCOPES,
  type AgentCredential,
  type AgentScope,
  MAX_AGENT_CREDENTIAL_LABEL_LENGTH,
  MAX_AGENT_CREDENTIAL_TTL_DAYS,
} from "@dopusk/contract";
import { formatDateTime, type TranslationKey } from "@dopusk/i18n";
import {
  Banner,
  Button,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  SidePanel,
  SkeletonRows,
  StatusBadge,
  Tag,
  TextField,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { getErrorDisplay, parseApiError } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  createAgentCredentialMutationOptions,
  effectiveSettingsQueryOptions,
  meKeys,
  meQueryOptions,
  myAgentCredentialsQueryOptions,
  revokeMyAgentCredentialMutationOptions,
} from "../../services";
import { BlockErrorState } from "../shell/StateScreens";

const ISSUE_AGENT_CREDENTIAL_MUTATION_KEY = ["me", "agent-credentials", "issue"] as const;

const SCOPE_LABEL_KEY: Record<AgentScope, TranslationKey> = {
  "mcp:read": "serviceIdentities.agents.scope.read",
  "mcp:request": "serviceIdentities.agents.scope.request",
  "mcp:approve": "serviceIdentities.agents.scope.approve",
  "mcp:drift": "serviceIdentities.agents.scope.drift",
  "mcp:offboard": "serviceIdentities.agents.scope.offboard",
};

function getCredentialStatus(cred: AgentCredential): "active" | "expired" | "revoked" {
  if (cred.revokedAt) return "revoked";
  if (Date.parse(cred.expiresAt) <= Date.now()) return "expired";
  return "active";
}

export function MyAgentCredentialsPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const toast = useToast();

  const meQuery = useQuery(meQueryOptions());
  const settingsQuery = useQuery({ ...effectiveSettingsQueryOptions(), enabled: open });
  const listQuery = useQuery({ ...myAgentCredentialsQueryOptions(), enabled: open });

  const issueMutation = useMutation({
    ...createAgentCredentialMutationOptions(),
    mutationKey: ISSUE_AGENT_CREDENTIAL_MUTATION_KEY,
    gcTime: 0,
  });
  const revokeMutation = useMutation(revokeMyAgentCredentialMutationOptions());

  const [issueOpen, setIssueOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [scopes, setScopes] = useState<AgentScope[]>(["mcp:read"]);
  const [ttlDays, setTtlDays] = useState("30");
  const [formError, setFormError] = useState<string>();
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [revokeTarget, setRevokeTarget] = useState<AgentCredential | null>(null);
  const [revokeError, setRevokeError] = useState<string>();

  const isAdmin = meQuery.data?.role === "admin";
  const agentsEnabled = settingsQuery.data?.agentsEnabled === true;
  const availableScopes: readonly AgentScope[] = isAdmin
    ? AGENT_SCOPES
    : AGENT_SCOPES.filter((scope) => !ADMIN_AGENT_SCOPES.some((admin) => admin === scope));

  const { reset: resetIssueMutation } = issueMutation;

  const clearIssueMutation = useCallback(() => {
    resetIssueMutation();
    const cache = client.getMutationCache();
    for (const mutation of cache.findAll({
      mutationKey: ISSUE_AGENT_CREDENTIAL_MUTATION_KEY,
      exact: true,
    })) {
      if (mutation.state.status !== "pending") {
        cache.remove(mutation);
      }
    }
  }, [client, resetIssueMutation]);

  // Always drop the one-time token from memory, React Query state, and DOM when either the dialog or side panel closes.
  useEffect(() => {
    if (!open) {
      setIssueOpen(false);
      setIssuedToken(null);
      setCopied(false);
      setRevokeTarget(null);
      clearIssueMutation();
    }
  }, [open, clearIssueMutation]);

  useEffect(() => () => clearIssueMutation(), [clearIssueMutation]);

  const closeIssueDialog = () => {
    if (issueMutation.isPending) return;
    setIssueOpen(false);
    setIssuedToken(null);
    setCopied(false);
    setFormError(undefined);
    clearIssueMutation();
  };

  const openIssueDialog = () => {
    setLabel("");
    setScopes(["mcp:read"]);
    setTtlDays("30");
    setFormError(undefined);
    setIssuedToken(null);
    setCopied(false);
    clearIssueMutation();
    setIssueOpen(true);
  };

  const toggleScope = (scope: AgentScope, checked: boolean) => {
    setFormError(undefined);
    setScopes((prev) => {
      if (checked) return prev.includes(scope) ? prev : [...prev, scope];
      return prev.filter((item) => item !== scope);
    });
  };

  const handleIssueSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (scopes.length === 0) {
      setFormError(t("serviceIdentities.agents.issue.scopesRequired"));
      return;
    }
    const parsedTtl = Number(ttlDays.trim());
    if (
      !Number.isInteger(parsedTtl) ||
      parsedTtl < 1 ||
      parsedTtl > MAX_AGENT_CREDENTIAL_TTL_DAYS
    ) {
      setFormError(t("serviceIdentities.agents.issue.ttlInvalid"));
      return;
    }

    const trimmedLabel = label.trim();
    setFormError(undefined);
    issueMutation.mutate(
      {
        ...(trimmedLabel.length > 0 ? { label: trimmedLabel } : {}),
        scopes,
        ttlDays: parsedTtl,
      },
      {
        onSuccess: (created) => {
          setIssuedToken(created.token);
          setCopied(false);
          void client.invalidateQueries({ queryKey: meKeys.agentCredentials });
        },
        onError: (err) => {
          setFormError(getErrorDisplay(err, locale).description);
        },
      },
    );
  };

  const handleCopyToken = async () => {
    if (!issuedToken || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(issuedToken);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const items = listQuery.data?.items ?? [];

  return (
    <>
      <SidePanel
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        title={t("serviceIdentities.agents.title")}
        subtitle={t("serviceIdentities.agents.subtitle")}
        closeLabel={t("common.close")}
        pad={false}
        footer={
          agentsEnabled ? (
            <Button variant="primary" size="md" onClick={openIssueDialog}>
              {t("serviceIdentities.agents.issueAction")}
            </Button>
          ) : settingsQuery.isSuccess ? (
            <span className="sm mu">{t("serviceIdentities.agents.disabledNote")}</span>
          ) : undefined
        }
      >
        {settingsQuery.isSuccess && !agentsEnabled && items.length > 0 ? (
          <div className="li">
            <Banner tone="warn">{t("serviceIdentities.agents.disabledNote")}</Banner>
          </div>
        ) : null}

        {listQuery.isLoading ? (
          <SkeletonRows rows={3} />
        ) : listQuery.isError ? (
          <BlockErrorState
            description={getErrorDisplay(listQuery.error, locale).description}
            onRetry={() => void listQuery.refetch()}
          />
        ) : items.length === 0 ? (
          <EmptyState
            variant="inline"
            title={t("serviceIdentities.agents.emptyTitle")}
            description={t("serviceIdentities.agents.emptyBody")}
          />
        ) : (
          items.map((cred) => {
            const status = getCredentialStatus(cred);
            const displayLabel = cred.label ?? t("serviceIdentities.agents.unlabeled");
            return (
              <div key={cred.id} className="li items-start">
                <div className="col flex-fill min-w-0 gap-ui-4">
                  <div className="row gap-ui-8 flex-wrap">
                    <span className="b cut" title={displayLabel}>
                      {displayLabel}
                    </span>
                    <StatusBadge
                      label={
                        status === "active"
                          ? t("serviceIdentities.agents.statusActive")
                          : status === "expired"
                            ? t("serviceIdentities.agents.statusExpired")
                            : t("serviceIdentities.agents.statusRevoked")
                      }
                      tone={status === "active" ? "default" : "muted"}
                      shape={status === "active" ? "check" : "cross"}
                    />
                  </div>
                  <div className="agent-scopes">
                    {cred.scopes.map((scope) => (
                      <Tag key={scope}>{scope}</Tag>
                    ))}
                  </div>
                  <span className="sm mu">
                    {t("serviceIdentities.agents.created", {
                      date: formatDateTime(cred.createdAt, locale),
                    })}
                  </span>
                  <span className="sm mu">
                    {cred.revokedAt
                      ? t("serviceIdentities.agents.revokedAt", {
                          date: formatDateTime(cred.revokedAt, locale),
                        })
                      : t("serviceIdentities.agents.expires", {
                          date: formatDateTime(cred.expiresAt, locale),
                        })}
                  </span>
                </div>
                {status === "active" ? (
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={revokeMutation.isPending}
                    onClick={() => {
                      setRevokeError(undefined);
                      setRevokeTarget(cred);
                    }}
                  >
                    {t("serviceIdentities.agents.revokeAction")}
                  </Button>
                ) : null}
              </div>
            );
          })
        )}
      </SidePanel>

      {issueOpen ? (
        <FormDialog
          open={issueOpen}
          onOpenChange={(next) => {
            if (!next) closeIssueDialog();
          }}
          title={
            issuedToken !== null
              ? t("serviceIdentities.agents.reveal.title")
              : t("serviceIdentities.agents.issue.title")
          }
          description={
            issuedToken !== null
              ? t("serviceIdentities.agents.reveal.warning")
              : t("serviceIdentities.agents.issue.description")
          }
        >
          {issuedToken !== null ? (
            <div className="col gap-ui-16">
              <div className="agent-token-box">
                <code className="agent-token-value">{issuedToken}</code>
              </div>
              <div className="dialog-actions">
                <Button variant="secondary" size="md" onClick={() => void handleCopyToken()}>
                  {copied
                    ? t("serviceIdentities.agents.reveal.copied")
                    : t("serviceIdentities.agents.reveal.copy")}
                </Button>
                <Button variant="primary" size="md" onClick={closeIssueDialog}>
                  {t("serviceIdentities.agents.reveal.done")}
                </Button>
              </div>
            </div>
          ) : (
            <form className="col gap-ui-16" noValidate onSubmit={handleIssueSubmit}>
              <TextField
                id="agent-key-label"
                label={t("serviceIdentities.agents.issue.labelField")}
                placeholder={t("serviceIdentities.agents.issue.labelPlaceholder")}
                hint={t("serviceIdentities.agents.issue.labelHint")}
                maxLength={MAX_AGENT_CREDENTIAL_LABEL_LENGTH}
                value={label}
                disabled={issueMutation.isPending}
                onChange={(e) => setLabel(e.target.value)}
              />

              <div className="col gap-ui-8">
                <span className="lab">{t("serviceIdentities.agents.issue.scopesLabel")}</span>
                {availableScopes.map((scope) => (
                  <Checkbox
                    key={scope}
                    id={`agent-scope-${scope}`}
                    label={t(SCOPE_LABEL_KEY[scope])}
                    checked={scopes.includes(scope)}
                    disabled={issueMutation.isPending}
                    onCheckedChange={(checked) => toggleScope(scope, checked)}
                  />
                ))}
              </div>

              <TextField
                id="agent-key-ttl"
                label={t("serviceIdentities.agents.issue.ttlLabel")}
                hint={t("serviceIdentities.agents.issue.ttlHint")}
                inputMode="numeric"
                value={ttlDays}
                disabled={issueMutation.isPending}
                onChange={(e) => {
                  setTtlDays(e.target.value);
                  setFormError(undefined);
                }}
              />

              {formError ? (
                <p className="hint err-tx" role="alert">
                  {formError}
                </p>
              ) : null}

              <div className="dialog-actions">
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  disabled={issueMutation.isPending}
                  onClick={closeIssueDialog}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  busy={issueMutation.isPending}
                  busyLabel={t("serviceIdentities.agents.issue.busy")}
                >
                  {t("serviceIdentities.agents.issue.confirm")}
                </Button>
              </div>
            </form>
          )}
        </FormDialog>
      ) : null}

      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(next) => {
          if (!next && !revokeMutation.isPending) setRevokeTarget(null);
        }}
        title={t("serviceIdentities.agents.revokeConfirmTitle")}
        description={
          revokeTarget
            ? t("serviceIdentities.agents.revokeConfirmBody", {
                label: revokeTarget.label ?? t("serviceIdentities.agents.unlabeled"),
              })
            : undefined
        }
        confirmLabel={t("serviceIdentities.agents.revokeAction")}
        cancelLabel={t("common.keep")}
        intent="destructive"
        busy={revokeMutation.isPending}
        busyLabel={t("serviceIdentities.agents.revokeBusy")}
        error={revokeError}
        onConfirm={() => {
          if (!revokeTarget) return;
          setRevokeError(undefined);
          revokeMutation.mutate(revokeTarget.id, {
            onSuccess: () => {
              setRevokeTarget(null);
              void client.invalidateQueries({ queryKey: meKeys.agentCredentials });
              toast.showSuccess(t("serviceIdentities.agents.revokedToast"));
            },
            onError: (err) => {
              setRevokeError(getErrorDisplay(err, locale).description);
              if (parseApiError(err).code === "not_found") {
                void client.invalidateQueries({ queryKey: meKeys.agentCredentials });
              }
            },
          });
        }}
      />
    </>
  );
}
