import { GITHUB_CONNECTOR_TYPE, githubConnectionSchema } from "@dopusk/connector-github/schema";
import {
  KUBERNETES_CONNECTOR_TYPE,
  kubernetesConnectionSchema,
} from "@dopusk/connector-kubernetes/schema";
import { SSH_CA_CONNECTOR_TYPE, sshCaConnectionSchema } from "@dopusk/connector-ssh-ca/schema";
import type {
  AdminCatalogItem,
  AdminSystemSummary,
  AdminSystemsListResponse,
  ConnectorErrorReason,
  OwnerPerson,
  PersonDirectoryItem,
  ReconcileMode,
} from "@dopusk/contract";
import { selectPlural, type TranslationKey } from "@dopusk/i18n";
import {
  Avatar,
  Button,
  ConfirmDialog,
  EmptyState,
  ExternalLinkIcon,
  OwnerChip,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SearchIcon,
  SkeletonRows,
  StatusBadge,
  SystemMark,
  Tag,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { systemDocsUrl } from "../../lib/docs";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { SpaHrefLink } from "../../lib/SpaHrefLink";
import {
  adminCatalogQueryOptions,
  adminSystemsQueryOptions,
  catalogKeys,
  checkSystemConnectionMutationOptions,
  meQueryOptions,
  peopleListQueryOptions,
  refreshSystemSnapshotMutationOptions,
  setSystemOwnersMutationOptions,
  systemKeys,
} from "../../services";
import { isInheritedOnlyOwner } from "../catalog/owners";
import { PersonLink, ResourceLink } from "../links";
import { supportsPeopleImport } from "../people-import/PeopleImportView";
import {
  BlockErrorState,
  LostConnectionBanner,
  NoAccessState,
  NotFoundState,
} from "../shell/StateScreens";
import {
  type ConnectionCheckOutcome,
  ConnectionCheckStatus,
  connectionCheckPollFailure,
  readConnectionCheckResult,
} from "../snapshot/ConnectionCheckStatus";
import { SnapshotData } from "../snapshot/SnapshotData";
import { getConnectorError } from "../systems/connectionCheck";
import { NamingHierarchyPanel } from "../systems/NamingHierarchyPanel";
import { useJobPoll } from "../tasks/useJobPoll";
import { isPem, PemValue } from "./PemValue";

const SECRET_KEY_RE = /secret|token|password|credential|private|apikey|api_key/i;
const HTTP_URL_RE = /^https?:\/\/\S+$/i;
const WRAP_STYLE = { whiteSpace: "normal", overflowWrap: "anywhere" } as const;
const SSH_CA_FILE = "/etc/ssh/dopusk_user_ca.pub";
const SSHD_DROP_IN = "/etc/ssh/sshd_config.d/40-dopusk.conf";
const SSH_PRINCIPALS_DIRECTORY = "/etc/ssh/auth_principals";
const SSHD_CONFIG = `TrustedUserCAKeys ${SSH_CA_FILE}\nAuthorizedPrincipalsFile ${SSH_PRINCIPALS_DIRECTORY}/%u`;
const SSH_CA_KEY_FIELDS = ["caPublicKey", "additionalTrustedKeys"];

interface ConnectionParam {
  key: string;
  labelKey: TranslationKey | null;
  value: string;
}

const CONNECTOR_LABEL_KEYS: ReadonlyMap<string, TranslationKey> = new Map([
  ["keycloak", "systemDetail.connection.connectorKeycloak"],
  ["gitlab", "systemDetail.connection.connectorGitlab"],
  [GITHUB_CONNECTOR_TYPE, "github.connector"],
  ["google-workspace", "systemDetail.connection.connectorGoogleWorkspace"],
  [KUBERNETES_CONNECTOR_TYPE, "systemDetail.connection.connectorKubernetes"],
  [SSH_CA_CONNECTOR_TYPE, "systemDetail.connection.connectorSshCa"],
]);

const PARAM_LABEL_KEYS: ReadonlyMap<string, TranslationKey> = new Map([
  ["baseUrl", "systemDetail.connection.param.baseUrl"],
  ["realm", "systemDetail.connection.param.realm"],
  ["clientId", "systemDetail.connection.param.clientId"],
  ["oidcProvider", "systemDetail.connection.param.oidcProvider"],
  ["createAccounts", "systemDetail.connection.param.createAccounts"],
  ["scope.groups", "systemDetail.connection.param.scopeGroups"],
  ["domain", "systemDetail.connection.param.domain"],
  ["customerId", "systemDetail.connection.param.customerId"],
  ["delegatedAdmin", "systemDetail.connection.param.delegatedAdmin"],
  ["scope.groupDomain", "systemDetail.connection.param.groupDomain"],
  ["forbiddenGroups", "systemDetail.connection.param.forbiddenGroups"],
  ["scope.projects", "systemDetail.connection.param.scopeProjects"],
  ["scope.usernamePrefix", "systemDetail.connection.param.scopeUsernamePrefix"],
  ["protectedAccounts", "systemDetail.connection.param.protectedAccounts"],
  ["nameFormat", "systemDetail.connection.param.nameFormat"],
  ["actionLifespanSeconds", "systemDetail.connection.param.actionLifespanSeconds"],
  ["personAttributes.title", "systemDetail.connection.param.personTitle"],
  ["personAttributes.team", "systemDetail.connection.param.personTeam"],
  ["forbiddenRoles.realm", "systemDetail.connection.param.forbiddenRealmRoles"],
  ["import.excludeGroups", "systemDetail.connection.param.importExcludeGroups"],
  ["import.excludeAccounts", "systemDetail.connection.param.importExcludeAccounts"],
  ["import.serviceAccounts", "systemDetail.connection.param.importServiceAccounts"],
  ["import.legacyAccounts", "systemDetail.connection.param.importLegacyAccounts"],
  ["import.externalAccounts", "systemDetail.connection.param.importExternalAccounts"],
]);

const KUBERNETES_PARAM_LABEL_KEYS: ReadonlyMap<string, TranslationKey> = new Map([
  ["server", "systemDetail.connection.param.kubernetesServer"],
  ["scope.namespaces", "systemDetail.connection.param.kubernetesNamespaces"],
  ["scope.cluster", "systemDetail.connection.param.kubernetesClusterScope"],
  ["levels", "systemDetail.connection.param.kubernetesLevels"],
  ["clusterLevels", "systemDetail.connection.param.kubernetesClusterLevels"],
  ["subject.claim", "systemDetail.connection.param.kubernetesClaim"],
  ["subject.prefix", "systemDetail.connection.param.kubernetesPrefix"],
  ["denyNamespaces", "systemDetail.connection.param.kubernetesDeniedNamespaces"],
  ["protectedSubjects", "systemDetail.connection.param.kubernetesProtectedUsers"],
  ["caCert", "systemDetail.connection.param.kubernetesCaCert"],
]);

const GITHUB_PARAM_LABEL_KEYS: ReadonlyMap<string, TranslationKey> = new Map([
  ...PARAM_LABEL_KEYS,
  ["org", "github.connection.org"],
  ["appId", "github.connection.appId"],
  ["installationId", "github.connection.installationId"],
  ["scope.teams", "github.connection.teams"],
  ["scope.org", "github.connection.orgScope"],
  ["scope.repos", "github.connection.repos"],
  ["import.excludeTeams", "github.connection.excludeTeams"],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringifyParam(raw: unknown): string | null {
  if (typeof raw === "string") {
    return raw.trim() || null;
  }
  if (typeof raw === "number" || typeof raw === "boolean") {
    return String(raw);
  }
  if (Array.isArray(raw)) {
    const items = raw.filter((item) => typeof item === "string" || typeof item === "number");
    return items.length > 0 ? items.join(", ") : null;
  }
  return null;
}

function listConnectionParams(
  connection: Record<string, unknown>,
  labels: ReadonlyMap<string, TranslationKey>,
  path = "",
): ConnectionParam[] {
  const params: ConnectionParam[] = [];
  for (const [key, raw] of Object.entries(connection)) {
    if (SECRET_KEY_RE.test(key)) continue;
    const fullKey = path ? `${path}.${key}` : key;
    const value = stringifyParam(raw);
    if (value !== null) {
      params.push({ key: fullKey, labelKey: labels.get(fullKey) ?? null, value });
    } else if (isRecord(raw)) {
      params.push(...listConnectionParams(raw, labels, fullKey));
    }
  }
  return params;
}

export interface SystemDetailViewProps {
  code: string;
}

export function SystemDetailView({ code }: SystemDetailViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const searchInputId = useId();
  const searchListboxId = useId();

  const meQuery = useQuery(meQueryOptions());
  const isAdmin = meQuery.data?.role === "admin";
  const viewer = { me: meQuery.data };

  const systemsQuery = useQuery({
    ...adminSystemsQueryOptions(),
    enabled: isAdmin,
  });

  const catalogQuery = useQuery({
    ...adminCatalogQueryOptions({ system: code }),
    enabled: isAdmin,
  });

  const setOwnersMutation = useMutation(setSystemOwnersMutationOptions());
  const checkMutation = useMutation(checkSystemConnectionMutationOptions());
  const refreshMutation = useMutation(refreshSystemSnapshotMutationOptions());

  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [ownersError, setOwnersError] = useState<string | null>(null);
  const [pendingLastOwner, setPendingLastOwner] = useState<OwnerPerson | null>(null);

  const [checkTaskId, setCheckTaskId] = useState<number | null>(null);
  const [refreshTaskId, setRefreshTaskId] = useState<number | null>(null);
  const [checkOutcome, setCheckOutcome] = useState<ConnectionCheckOutcome>();
  const [refreshError, setRefreshError] = useState<ConnectorErrorReason | null>(null);

  const searchWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (trimmed.length < 2) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const peopleQuery = useQuery({
    ...peopleListQueryOptions({ q: debouncedQuery, status: "active", limit: 8 }),
    enabled: isAdmin && debouncedQuery.length >= 2,
  });

  const system: AdminSystemSummary | undefined = useMemo(
    () => systemsQuery.data?.items.find((item) => item.code === code),
    [systemsQuery.data, code],
  );

  const currentOwners: OwnerPerson[] = system?.owners ?? [];
  const ownerIds = useMemo(() => new Set(currentOwners.map((o) => o.id)), [currentOwners]);

  const entitlements: AdminCatalogItem[] = catalogQuery.data?.items ?? [];
  const unownedWithoutSystemCount = useMemo(
    () => entitlements.filter((item) => item.owners.every(isInheritedOnlyOwner)).length,
    [entitlements],
  );

  const checkPoll = useJobPoll({
    taskId: checkTaskId,
    onSuccess: (task) => {
      setCheckTaskId(null);
      const outcome = readConnectionCheckResult(task.result);
      setCheckOutcome(outcome);
      void queryClient.invalidateQueries({ queryKey: systemKeys.adminList });
      if (system && outcome.kind === "result" && outcome.result.ok) {
        toast.showSuccess(t("systems.toastConnected", { system: system.name }));
      }
    },
    onError: (task, _error, info) => {
      setCheckTaskId(null);
      setCheckOutcome(connectionCheckPollFailure(task, info));
      void queryClient.invalidateQueries({ queryKey: systemKeys.adminList });
    },
  });

  const refreshPoll = useJobPoll({
    taskId: refreshTaskId,
    invalidateQueryKeys: [systemKeys.adminList],
    onSuccess: () => {
      setRefreshTaskId(null);
      if (system) {
        toast.showSuccess(t("systems.toastRefreshed", { system: system.name }));
      }
    },
    onError: (task) => {
      setRefreshTaskId(null);
      setRefreshError(task?.error ?? "unknown");
    },
  });

  const modeLabel = (mode: ReconcileMode): string => {
    switch (mode) {
      case "off":
        return t("systems.mode.off");
      case "observe":
        return t("systems.mode.observe");
      case "enforce":
        return t("systems.mode.enforce");
    }
  };

  const applyOwnersUpdate = (
    nextOwners: OwnerPerson[],
    previousOwners: OwnerPerson[],
    onSuccessToast: () => void,
  ) => {
    setOwnersError(null);
    queryClient.setQueryData<AdminSystemsListResponse>(systemKeys.adminList, (prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        items: prev.items.map((item) =>
          item.code === code ? { ...item, owners: nextOwners } : item,
        ),
      };
    });

    setOwnersMutation.mutate(
      { code, body: { personIds: nextOwners.map((o) => o.id) } },
      {
        onSuccess: (res) => {
          queryClient.setQueryData<AdminSystemsListResponse>(systemKeys.adminList, (prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              items: prev.items.map((item) =>
                item.code === code ? { ...item, owners: res.owners } : item,
              ),
            };
          });
          void queryClient.invalidateQueries({ queryKey: catalogKeys.adminList({ system: code }) });
          onSuccessToast();
        },
        onError: (err) => {
          queryClient.setQueryData<AdminSystemsListResponse>(systemKeys.adminList, (prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              items: prev.items.map((item) =>
                item.code === code ? { ...item, owners: previousOwners } : item,
              ),
            };
          });
          setOwnersError(
            err instanceof ApiError
              ? getErrorDisplay(err, locale).description
              : t("systemDetail.owners.saveError"),
          );
        },
      },
    );
  };

  const handleAddOwner = (person: PersonDirectoryItem) => {
    if (!system || ownerIds.has(person.id)) return;
    const previousOwners = currentOwners;
    const nextOwner: OwnerPerson = {
      id: person.id,
      login: person.login,
      fullName: person.fullName,
      inherited: false,
    };
    const nextOwners = [...previousOwners, nextOwner];
    setSearchQuery("");
    setDebouncedQuery("");
    setSearchOpen(false);

    applyOwnersUpdate(nextOwners, previousOwners, () => {
      toast.showSuccess(
        t("systemDetail.owners.toastAdded", { person: person.fullName, system: system.name }),
        {
          label: t("systemDetail.owners.undo"),
          onClick: () => {
            applyOwnersUpdate(previousOwners, nextOwners, () => {});
          },
        },
      );
    });
  };

  const executeRemoveOwner = (owner: OwnerPerson) => {
    if (!system) return;
    const previousOwners = currentOwners;
    const nextOwners = previousOwners.filter((o) => o.id !== owner.id);
    applyOwnersUpdate(nextOwners, previousOwners, () => {
      toast.showSuccess(
        t("systemDetail.owners.toastRemoved", { person: owner.fullName, system: system.name }),
        {
          label: t("systemDetail.owners.undo"),
          onClick: () => {
            applyOwnersUpdate(previousOwners, nextOwners, () => {});
          },
        },
      );
    });
  };

  const handleRemoveOwnerClick = (owner: OwnerPerson) => {
    if (currentOwners.length <= 1) {
      setPendingLastOwner(owner);
      return;
    }
    executeRemoveOwner(owner);
  };

  const handleTestConnection = () => {
    if (!system) return;
    setCheckOutcome(undefined);
    checkMutation.mutate(system.code, {
      onSuccess: (accepted) => {
        setCheckTaskId(accepted.taskId);
      },
      onError: (err) => {
        setCheckOutcome({ kind: "failed", failure: { code: getConnectorError(err) } });
      },
    });
  };

  const handleRefreshSnapshot = () => {
    if (!system) return;
    setRefreshError(null);
    refreshMutation.mutate(system.code, {
      onSuccess: (accepted) => {
        setRefreshTaskId(accepted.taskId);
      },
      onError: () => {
        setRefreshError("unknown");
      },
    });
  };

  const searchResults = peopleQuery.data?.items ?? [];
  const selectableResults = useMemo(
    () => searchResults.filter((p) => !ownerIds.has(p.id)),
    [searchResults, ownerIds],
  );

  useEffect(() => {
    setHighlightedIdx(0);
  }, [debouncedQuery, searchResults.length]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!searchOpen || debouncedQuery.length < 2) {
      if (event.key === "Escape") {
        setSearchOpen(false);
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (selectableResults.length > 0) {
        setHighlightedIdx((prev) => (prev + 1) % selectableResults.length);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (selectableResults.length > 0) {
        setHighlightedIdx(
          (prev) => (prev - 1 + selectableResults.length) % selectableResults.length,
        );
      }
    } else if (event.key === "Enter") {
      const target = selectableResults[highlightedIdx];
      if (target) {
        event.preventDefault();
        handleAddOwner(target);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      setSearchOpen(false);
    }
  };

  if (meQuery.data && !isAdmin) {
    return <NoAccessState requiredAccess="admin" />;
  }

  if (systemsQuery.error instanceof ApiError && systemsQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="admin"
        description={getErrorDisplay(systemsQuery.error, locale).description}
      />
    );
  }

  if (systemsQuery.isLoading) {
    return (
      <div className="stack">
        <PageHead
          crumbs={
            <>
              <Link to="/admin/systems">{t("nav.systems")}</Link>
              <span aria-hidden="true">/</span>
              <span>{code}</span>
            </>
          }
          title={code}
          lead={t("systemDetail.lead")}
        />
        <Panel>
          <PanelBody>
            <SkeletonRows rows={3} />
          </PanelBody>
        </Panel>
      </div>
    );
  }

  if (systemsQuery.isError && !systemsQuery.data) {
    return (
      <div className="stack">
        <PageHead
          crumbs={
            <>
              <Link to="/admin/systems">{t("nav.systems")}</Link>
              <span aria-hidden="true">/</span>
              <span>{code}</span>
            </>
          }
          title={code}
          lead={t("systemDetail.lead")}
        />
        <Panel>
          <BlockErrorState
            description={getErrorDisplay(systemsQuery.error, locale).description}
            onRetry={() => void systemsQuery.refetch()}
          />
        </Panel>
      </div>
    );
  }

  if (!system) {
    return <NotFoundState />;
  }

  const isChecking = Boolean(checkTaskId) || checkMutation.isPending || checkPoll.isPolling;
  const isRefreshing = Boolean(refreshTaskId) || refreshMutation.isPending || refreshPoll.isPolling;
  const connectorLabelKey = CONNECTOR_LABEL_KEYS.get(system.type) ?? null;
  const isSshCa = system.type === SSH_CA_CONNECTOR_TYPE;
  const sshCa = isSshCa ? sshCaConnectionSchema.safeParse(system.connection) : undefined;
  const isKubernetes = system.type === KUBERNETES_CONNECTOR_TYPE;
  const kubernetes = isKubernetes
    ? kubernetesConnectionSchema.safeParse(system.connection)
    : undefined;
  const isGitHub = system.type === GITHUB_CONNECTOR_TYPE;
  const github = isGitHub ? githubConnectionSchema.safeParse(system.connection) : undefined;
  const connectionParams = listConnectionParams(
    github?.success ? github.data : kubernetes?.success ? kubernetes.data : system.connection,
    isGitHub
      ? GITHUB_PARAM_LABEL_KEYS
      : isKubernetes
        ? KUBERNETES_PARAM_LABEL_KEYS
        : PARAM_LABEL_KEYS,
  ).filter(({ key }) => !isSshCa || !SSH_CA_KEY_FIELDS.includes(key));

  const copyValue = (value: string) => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => toast.showSuccess(t("systemDetail.connection.copied")));
  };

  const renderCheckStatus = () => {
    if (isChecking) {
      return <StatusBadge label={t("systems.checking")} tone="now" shape="progress" />;
    }
    return <ConnectionCheckStatus lastCheck={system.lastCheck} outcome={checkOutcome} />;
  };

  return (
    <div className="stack">
      <PageHead
        crumbs={
          <>
            <Link to="/admin/systems">{t("nav.systems")}</Link>
            <span aria-hidden="true">/</span>
            <span>{system.name}</span>
          </>
        }
        title={
          <span className="ph-ttl">
            <SystemMark
              name={system.name}
              code={system.code}
              mark={system.mark}
              iconAt={system.iconAt}
              size={40}
            />
            <span>{system.name}</span>
          </span>
        }
        lead={t("systemDetail.lead")}
        who={
          <span className="meta sm mu">
            <span>
              {t("systemDetail.metaCeiling", { mode: modeLabel(system.effectiveCeiling) })}
            </span>
          </span>
        }
        actions={
          <>
            {supportsPeopleImport(system.type) ? (
              <SpaHrefLink
                href={`/people/import?system=${encodeURIComponent(system.code)}`}
                className="btn t"
              >
                {t("peopleImport.title")}
              </SpaHrefLink>
            ) : null}
            <a
              href={systemDocsUrl(locale, system.type)}
              target="_blank"
              rel="noopener noreferrer"
              className="btn t"
              aria-label={t("systems.guideLinkAria", { system: system.name })}
            >
              <span>{t("systems.guideLink")}</span>
              <ExternalLinkIcon size={14} />
            </a>
            <Link
              to={"/audit" as "/"}
              search={{ objectType: "target_system" } as never}
              className="btn t"
            >
              {t("settings.historyLink")}
            </Link>
            <Button
              variant="secondary"
              size="sm"
              busy={isChecking || isRefreshing}
              onClick={handleTestConnection}
            >
              {t("systems.testConnection")}
            </Button>
          </>
        }
      />

      {systemsQuery.isError ? (
        <LostConnectionBanner
          lastDataAt={systemsQuery.dataUpdatedAt}
          onRetry={() => void systemsQuery.refetch()}
        />
      ) : null}

      <div className="cols">
        <div className="stack">
          <Panel>
            <PanelHeader
              title={t("systemDetail.owners.title")}
              subtitle={t("systemDetail.owners.subtitle", { system: system.name })}
            />
            <PanelBody pad>
              <div className="col gap-ui-16">
                {currentOwners.length > 0 ? (
                  <div className="acts">
                    {currentOwners.map((owner) => (
                      <OwnerChip
                        key={owner.id}
                        label={
                          <PersonLink
                            person={owner}
                            viewer={viewer}
                            avatarSize={24}
                            className="b"
                          />
                        }
                        removeLabel={t("systemDetail.owners.removeAria", {
                          person: owner.fullName,
                        })}
                        disabled={setOwnersMutation.isPending}
                        onRemove={() => handleRemoveOwnerClick(owner)}
                      />
                    ))}
                  </div>
                ) : (
                  <EmptyState
                    variant="inline"
                    title={t("systemDetail.owners.emptyTitle")}
                    description={t("systemDetail.owners.emptyBody", { system: system.name })}
                  />
                )}

                {ownersError ? <p className="hint err-tx">{ownersError}</p> : null}

                <div ref={searchWrapRef} className="col relative gap-ui-4">
                  <label htmlFor={searchInputId} className="lab">
                    {t("systemDetail.owners.addLabel")}
                  </label>
                  <div className="fld c">
                    <SearchIcon />
                    <input
                      id={searchInputId}
                      type="text"
                      role="combobox"
                      aria-autocomplete="list"
                      aria-controls={searchListboxId}
                      value={searchQuery}
                      placeholder={t("systemDetail.owners.searchPlaceholder")}
                      aria-label={t("systemDetail.owners.addLabel")}
                      aria-expanded={searchOpen && debouncedQuery.length >= 2}
                      onFocus={() => setSearchOpen(true)}
                      onBlur={() => {
                        window.setTimeout(() => setSearchOpen(false), 150);
                      }}
                      onKeyDown={handleSearchKeyDown}
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        setSearchOpen(true);
                      }}
                    />
                  </div>
                  <span className="hint">{t("systemDetail.owners.searchHint")}</span>

                  {searchOpen && debouncedQuery.length >= 2 ? (
                    <div
                      id={searchListboxId}
                      className="tb-search-pop"
                      role="listbox"
                      aria-label={t("systemDetail.owners.addLabel")}
                    >
                      {peopleQuery.isLoading ? (
                        <SkeletonRows rows={2} />
                      ) : searchResults.length === 0 ? (
                        <p className="sm mu">{t("systemDetail.owners.noSearchResults")}</p>
                      ) : (
                        searchResults.map((person) => {
                          const already = ownerIds.has(person.id);
                          const selectableIdx = selectableResults.findIndex(
                            (p) => p.id === person.id,
                          );
                          const highlighted = !already && selectableIdx === highlightedIdx;
                          return (
                            <button
                              key={person.id}
                              type="button"
                              role="option"
                              aria-selected={highlighted}
                              data-highlighted={highlighted ? "" : undefined}
                              disabled={already}
                              className="menu-item justify-between"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => handleAddOwner(person)}
                            >
                              <span className="row min-w-0 flex-1 gap-ui-8">
                                <Avatar seed={person.login} size={24} />
                                <span className="cut" title={person.fullName}>
                                  {person.fullName}
                                </span>
                                <span className="sm mu mono cut" title={person.login}>
                                  {person.login}
                                </span>
                              </span>
                              {already ? (
                                <span className="sm mu">
                                  {t("systemDetail.owners.alreadyOwner")}
                                </span>
                              ) : null}
                            </button>
                          );
                        })
                      )}
                    </div>
                  ) : null}
                </div>
              </div>
            </PanelBody>
            <PanelFooter note={t("systemDetail.owners.footerNote")} />
          </Panel>

          <Panel>
            <PanelHeader
              title={t("systemDetail.access.title")}
              subtitle={t("systemDetail.access.subtitle", { count: entitlements.length })}
            />
            <PanelBody>
              {catalogQuery.isLoading ? (
                <SkeletonRows rows={3} />
              ) : catalogQuery.isError ? (
                <BlockErrorState
                  description={getErrorDisplay(catalogQuery.error, locale).description}
                  onRetry={() => void catalogQuery.refetch()}
                />
              ) : entitlements.length === 0 ? (
                <EmptyState
                  variant="inline"
                  title={t("systemDetail.access.emptyTitle")}
                  description={t("systemDetail.access.emptyBody")}
                />
              ) : (
                entitlements.map((item) => (
                  <div key={item.id} className="li flex-wrap sm:flex-nowrap justify-between">
                    <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
                      <div className="row gap-ui-8">
                        <ResourceLink resource={item} viewer={viewer} className="b" />
                        {item.approvalClass === "privileged" ? (
                          <Tag>{t("common.privileged")}</Tag>
                        ) : null}
                      </div>
                      <span className="sm mu mono cut" title={item.externalObject}>
                        {item.externalObject}
                      </span>
                    </div>
                    <div className="row w-full sm:w-auto sm:max-w-xs gap-ui-8">
                      {item.owners.length > 0 ? (
                        <span className="sm mu">
                          {item.owners.map((owner, index) => (
                            <Fragment key={owner.id}>
                              {index > 0 ? ", " : null}
                              <PersonLink person={owner} viewer={viewer} variant="inline" />
                            </Fragment>
                          ))}
                          {item.owners.every(isInheritedOnlyOwner)
                            ? ` (${t("systemDetail.access.inheritedNote")})`
                            : ""}
                        </span>
                      ) : (
                        <span className="sm mu">{t("systemDetail.owners.emptyTitle")}</span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </PanelBody>
          </Panel>
          {isAdmin ? <NamingHierarchyPanel code={code} /> : null}
          {sshCa?.success ? (
            <Panel>
              <PanelHeader
                title={t("systemDetail.ssh.title")}
                subtitle={t("systemDetail.ssh.description")}
              />
              <PanelBody pad>
                <div className="col gap-ui-16">
                  {[
                    {
                      path: SSH_CA_FILE,
                      contents: [
                        ...new Set([sshCa.data.caPublicKey, ...sshCa.data.additionalTrustedKeys]),
                      ].join("\n"),
                    },
                    { path: SSHD_DROP_IN, contents: SSHD_CONFIG },
                  ].map(({ path, contents }) => (
                    <div className="col gap-ui-4 min-w-0" key={path}>
                      <div className="row justify-between gap-ui-8">
                        <code className="sm mu wrap-anywhere">{path}</code>
                        <Button
                          variant="tertiary"
                          size="sm"
                          aria-label={t("systemDetail.connection.copyAria", { label: path })}
                          onClick={() => copyValue(`${contents}\n`)}
                        >
                          {t("systemDetail.connection.copy")}
                        </Button>
                      </div>
                      <pre className="mono13 m-0 whitespace-pre-wrap wrap-anywhere">{contents}</pre>
                    </div>
                  ))}
                  <p className="hint m-0">
                    {t("systemDetail.ssh.principals", { directory: SSH_PRINCIPALS_DIRECTORY })}
                  </p>
                </div>
              </PanelBody>
            </Panel>
          ) : null}
        </div>

        <aside className="stack">
          <Panel>
            <PanelHeader title={t("systemDetail.connection.title")} />
            <dl className="panel-b pad col gap-ui-16 m-0">
              <div className="col gap-ui-4">
                <dt className="sm mu">{t("systemDetail.connection.type")}</dt>
                <dd className="m-0">
                  <span className="row gap-ui-8">
                    <SystemMark
                      name={system.name}
                      code={system.code}
                      mark={system.mark}
                      iconAt={system.iconAt}
                      size={24}
                    />
                    {connectorLabelKey ? (
                      <span>{t(connectorLabelKey)}</span>
                    ) : (
                      <span className="mono13" style={WRAP_STYLE}>
                        {system.type}
                      </span>
                    )}
                  </span>
                </dd>
              </div>
              {connectionParams.map((param) => {
                const label = param.labelKey ? t(param.labelKey) : param.key;
                return (
                  <div key={param.key} className="col gap-ui-4">
                    <dt
                      className={param.labelKey ? "sm mu" : "mono mu"}
                      style={param.labelKey ? undefined : WRAP_STYLE}
                    >
                      {label}
                    </dt>
                    <dd className="m-0">
                      {isPem(param.value) ? (
                        <PemValue
                          value={param.value}
                          label={label}
                          downloadName={`${system.code}-${param.key}.pem`.replace(
                            /[^A-Za-z0-9._-]/g,
                            "-",
                          )}
                          onCopy={copyValue}
                        />
                      ) : (
                        <span className="row gap-ui-8">
                          <span className="mono13 min-w-0 flex-1" style={WRAP_STYLE}>
                            {HTTP_URL_RE.test(param.value) ? (
                              <a
                                className="underline"
                                href={param.value}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {param.value}
                              </a>
                            ) : (
                              param.value
                            )}
                          </span>
                          <Button
                            variant="tertiary"
                            size="sm"
                            aria-label={t("systemDetail.connection.copyAria", { label })}
                            onClick={() => copyValue(param.value)}
                          >
                            {t("systemDetail.connection.copy")}
                          </Button>
                        </span>
                      )}
                    </dd>
                  </div>
                );
              })}
              <div className="col gap-ui-4">
                <dt className="sm mu">{t("systemDetail.connection.ceiling")}</dt>
                <dd className="m-0">
                  {modeLabel(system.reconcileCeiling)}
                  {system.effectiveCeiling !== system.reconcileCeiling
                    ? ` · ${t("systems.effectiveCeiling", {
                        mode: modeLabel(system.effectiveCeiling),
                      })}`
                    : ""}
                </dd>
              </div>
              <div className="col gap-ui-4">
                <dt className="sm mu">{t("systemDetail.connection.snapshot")}</dt>
                <dd className="m-0">
                  <SnapshotData
                    snapshotAt={system.snapshotAt}
                    snapshotMissing={system.snapshotMissing}
                    isRefreshing={isRefreshing}
                    errorCode={refreshError}
                    refreshAriaLabel={`${t("systems.refreshSnapshot")}: ${system.name}`}
                    onRefresh={handleRefreshSnapshot}
                  />
                </dd>
              </div>
              <div className="col gap-ui-4">
                <dt className="sm mu">{t("systemDetail.connection.check")}</dt>
                <dd className="m-0">{renderCheckStatus()}</dd>
              </div>
            </dl>
            <PanelFooter note={t("systemDetail.connection.footerNote")} />
          </Panel>
        </aside>
      </div>

      <ConfirmDialog
        open={Boolean(pendingLastOwner)}
        onOpenChange={(open) => {
          if (!open) setPendingLastOwner(null);
        }}
        intent="destructive"
        title={t("systemDetail.owners.lastDialogTitle", { system: system.name })}
        description={
          unownedWithoutSystemCount > 0
            ? selectPlural(unownedWithoutSystemCount, locale, {
                one: t("systemDetail.owners.lastDialogBodyOne", {
                  count: unownedWithoutSystemCount,
                }),
                few: t("systemDetail.owners.lastDialogBodyFew", {
                  count: unownedWithoutSystemCount,
                }),
                other: t("systemDetail.owners.lastDialogBodyOther", {
                  count: unownedWithoutSystemCount,
                }),
              })
            : t("systemDetail.owners.lastDialogBodyZero")
        }
        confirmLabel={
          pendingLastOwner
            ? t("systemDetail.owners.lastDialogConfirm", { person: pendingLastOwner.fullName })
            : t("common.remove")
        }
        cancelLabel={t("common.keep")}
        onConfirm={() => {
          if (pendingLastOwner) {
            executeRemoveOwner(pendingLastOwner);
            setPendingLastOwner(null);
          }
        }}
      />
    </div>
  );
}
