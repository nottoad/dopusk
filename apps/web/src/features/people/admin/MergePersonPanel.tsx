import {
  type EffectiveSettingsResponse,
  type MeResponse,
  type PersonCard,
  type PersonDirectoryItem,
  type PersonMergeBlocker,
  personMergeBlockerSchema,
} from "@dopusk/contract";
import {
  Avatar,
  Banner,
  Button,
  SearchIcon,
  SidePanel,
  SkeletonRows,
  StatusBadge,
  Tag,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, getErrorDisplay } from "../../../lib/errors";
import { useI18n } from "../../../lib/i18n";
import {
  adminSystemsQueryOptions,
  mergePersonMutationOptions,
  peopleKeys,
  peopleListQueryOptions,
  personDetailQueryOptions,
  personMergePreviewQueryOptions,
} from "../../../services";
import {
  type EntityLinkViewer,
  PersonLink,
  RequestLink,
  ResourceLink,
  SystemLink,
} from "../../links";
import { BlockErrorState } from "../../shell/StateScreens";
import { getPersonKindLabelKey, getPersonStatusBadge, mapPersonAvatarKind } from "../peopleHelpers";

export interface MergePersonPanelProps {
  open: boolean;
  card: PersonCard;
  me: MeResponse | undefined;
  settings: EffectiveSettingsResponse | undefined;
  initialSourceId?: number;
  onOpenChange: (open: boolean) => void;
}

const blockersListSchema = z.array(personMergeBlockerSchema);

function getBlockerKey(blocker: PersonMergeBlocker, index: number): string {
  return `${blocker.reason}-${index}`;
}

function BlockerObjectLink({
  blocker,
  card,
  sourceCard,
  sourcePerson,
  me,
  viewer,
  systemNames,
}: {
  blocker: PersonMergeBlocker;
  card: PersonCard;
  sourceCard: PersonCard | undefined;
  sourcePerson: PersonDirectoryItem;
  me: MeResponse | undefined;
  viewer: EntityLinkViewer;
  systemNames: ReadonlyMap<string, string>;
}) {
  const { t } = useI18n();

  switch (blocker.reason) {
    case "merge_same_system_account":
      return (
        <SystemLink
          system={{
            code: blocker.systemCode,
            name: systemNames.get(blocker.systemCode) ?? blocker.systemCode,
          }}
          viewer={viewer}
          variant="inline"
        />
      );
    case "merge_open_grant_conflict": {
      const grant =
        card.grants.find((g) => g.entitlement.id === blocker.entitlementId) ??
        sourceCard?.grants.find((g) => g.entitlement.id === blocker.entitlementId);
      return (
        <ResourceLink
          resource={{
            id: blocker.entitlementId,
            name:
              grant?.entitlement.name ??
              t("people.admin.merge.objectAccess", { id: blocker.entitlementId }),
          }}
          viewer={viewer}
          variant="inline"
        />
      );
    }
    case "merge_source_has_sign_in":
      return <PersonLink person={sourcePerson} viewer={viewer} variant="inline" />;
    case "merge_in_progress": {
      if (blocker.grantId !== undefined) {
        const grant =
          sourceCard?.grants.find((g) => g.id === blocker.grantId) ??
          card.grants.find((g) => g.id === blocker.grantId);
        if (grant) {
          return <ResourceLink resource={grant.entitlement} viewer={viewer} variant="inline" />;
        }
      }
      return <PersonLink person={sourcePerson} viewer={viewer} variant="inline" />;
    }
    case "merge_open_request":
    case "merge_owner_request_conflict":
      return (
        <RequestLink
          id={blocker.requestId}
          label={t("people.admin.merge.objectRequest", {
            id: String(blocker.requestId).padStart(4, "0"),
          })}
          viewer={viewer}
          variant="inline"
        />
      );
    case "merge_same_item_decision":
      return null;
    case "merge_derived_account_grant": {
      const grant = sourceCard?.grants.find((g) => g.id === blocker.grantId);
      if (grant) {
        return <ResourceLink resource={grant.entitlement} viewer={viewer} variant="inline" />;
      }
      return <PersonLink person={sourcePerson} viewer={viewer} variant="inline" />;
    }
    case "merge_derived_account_row": {
      const account = sourceCard?.accounts?.find((a) => a.id === blocker.accountId);
      if (account) {
        return <SystemLink system={account.system} viewer={viewer} variant="inline" />;
      }
      return <PersonLink person={sourcePerson} viewer={viewer} variant="inline" />;
    }
    case "merge_identity_link_untrusted": {
      const allAccounts = [...(card.accounts ?? []), ...(sourceCard?.accounts ?? [])];
      const account = allAccounts.find((a) => a.id === blocker.accountId);
      if (!account) return null;
      return <SystemLink system={account.system} viewer={viewer} variant="inline" />;
    }
    case "merge_person_disabled":
    case "merge_service_identity": {
      const target =
        blocker.personId === card.person.id
          ? card.person
          : blocker.personId === sourcePerson.id
            ? sourcePerson
            : undefined;
      if (!target) return null;
      return <PersonLink person={target} viewer={viewer} variant="inline" />;
    }
    case "own_account": {
      const target =
        blocker.personId === card.person.id
          ? card.person
          : blocker.personId === sourcePerson.id
            ? sourcePerson
            : blocker.personId === me?.person.id
              ? me.person
              : undefined;
      if (!target) return null;
      return <PersonLink person={target} viewer={viewer} variant="inline" />;
    }
  }
}

export function MergePersonPanel({
  open,
  card,
  me,
  settings,
  initialSourceId,
  onOpenChange,
}: MergePersonPanelProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const searchInputId = useId();
  const viewer: EntityLinkViewer = { me, settings };

  const validInitialSourceId =
    initialSourceId !== undefined && initialSourceId !== card.person.id ? initialSourceId : null;

  const [searchText, setSearchText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sourcePerson, setSourcePerson] = useState<PersonDirectoryItem | null>(null);
  const [prefilledSourceId, setPrefilledSourceId] = useState<number | null>(
    open ? validInitialSourceId : null,
  );
  const [raceBlockers, setRaceBlockers] = useState<readonly PersonMergeBlocker[] | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);

  const mergeMutation = useMutation(mergePersonMutationOptions());
  const { reset: resetMergeMutation } = mergeMutation;

  const openSessionKey = open ? `${card.person.id}:${validInitialSourceId ?? ""}` : null;
  const lastOpenSessionRef = useRef<string | null>(openSessionKey);
  useEffect(() => {
    const previousKey = lastOpenSessionRef.current;
    lastOpenSessionRef.current = openSessionKey;
    if (openSessionKey !== null && openSessionKey !== previousKey) {
      setSearchText("");
      setDebouncedQuery("");
      setSourcePerson(null);
      setPrefilledSourceId(validInitialSourceId);
      setRaceBlockers(null);
      setSubmitError(null);
      setCompleted(false);
      resetMergeMutation();
    }
  }, [openSessionKey, validInitialSourceId, resetMergeMutation]);

  useEffect(() => {
    const trimmed = searchText.trim();
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [searchText]);

  const activeSourceId = sourcePerson?.id ?? prefilledSourceId;
  const trimmedSearch = searchText.trim();
  const searchEnabled = open && !completed && activeSourceId === null && debouncedQuery.length >= 2;

  const searchQuery = useQuery({
    ...peopleListQueryOptions({ q: debouncedQuery, limit: 20 }),
    enabled: searchEnabled,
  });

  const candidates = useMemo(
    () =>
      (searchQuery.data?.items ?? []).filter(
        (item) =>
          item.id !== card.person.id && item.id !== me?.person.id && item.mergedInto === undefined,
      ),
    [searchQuery.data?.items, card.person.id, me?.person.id],
  );
  const hasMoreSearchResults = Boolean(searchQuery.data?.nextCursor);

  const previewQuery = useQuery({
    ...personMergePreviewQueryOptions(card.person.id, activeSourceId ?? 1),
    enabled: open && !completed && activeSourceId !== null,
  });

  const sourceDetailQuery = useQuery({
    ...personDetailQueryOptions(activeSourceId ?? 1),
    enabled: open && !completed && activeSourceId !== null,
  });

  const selectedSource: PersonDirectoryItem | null =
    sourcePerson ?? sourceDetailQuery.data?.person ?? null;

  const systemsQuery = useQuery({
    ...adminSystemsQueryOptions(),
    enabled: open,
  });

  const systemNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const grant of card.grants) {
      map.set(grant.entitlement.system.code, grant.entitlement.system.name);
    }
    for (const owned of card.owns) {
      map.set(owned.system.code, owned.system.name);
    }
    for (const acc of card.accounts ?? []) {
      map.set(acc.system.code, acc.system.name);
    }
    for (const acc of sourceDetailQuery.data?.accounts ?? []) {
      map.set(acc.system.code, acc.system.name);
    }
    for (const sys of systemsQuery.data?.items ?? []) {
      map.set(sys.code, sys.name);
    }
    return map;
  }, [card.grants, card.owns, card.accounts, sourceDetailQuery.data?.accounts, systemsQuery.data]);

  const handleSelectSource = (candidate: PersonDirectoryItem) => {
    setSourcePerson(candidate);
    setPrefilledSourceId(null);
    setRaceBlockers(null);
    setSubmitError(null);
    mergeMutation.reset();
  };

  const handleClearSource = () => {
    if (activeSourceId !== null) {
      queryClient.removeQueries({
        queryKey: peopleKeys.mergePreview(card.person.id, activeSourceId),
      });
    }
    setSourcePerson(null);
    setPrefilledSourceId(null);
    setRaceBlockers(null);
    setSubmitError(null);
    mergeMutation.reset();
  };

  const previewBlockers = previewQuery.data?.blockers ?? [];
  const activeBlockers = raceBlockers ?? previewBlockers;
  const isBlocked =
    activeBlockers.length > 0 || (previewQuery.data !== undefined && !previewQuery.data.canMerge);

  const canConfirm =
    selectedSource !== null &&
    !completed &&
    previewQuery.isSuccess &&
    previewQuery.data.canMerge &&
    activeBlockers.length === 0 &&
    !mergeMutation.isPending;

  const handleConfirm = async () => {
    if (!selectedSource || !canConfirm) return;
    setSubmitError(null);
    setRaceBlockers(null);

    try {
      const result = await mergeMutation.mutateAsync({
        targetId: card.person.id,
        body: { sourceId: selectedSource.id },
      });
      setCompleted(true);
      queryClient.removeQueries({
        queryKey: peopleKeys.mergePreview(card.person.id, selectedSource.id),
      });
      onOpenChange(false);
      const movedCount =
        result.moves.accounts +
        result.moves.grants +
        result.moves.requests +
        result.moves.approvals +
        result.moves.owners;
      toast.showSuccess(
        t("people.admin.merge.toast", { person: card.person.fullName, count: movedCount }),
      );
      void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
    } catch (err) {
      if (err instanceof ApiError && err.is("conflict") && err.reason === "merge_blocked") {
        const parsed = blockersListSchema.safeParse(err.details?.blockers);
        if (parsed.success && parsed.data.length > 0) {
          setRaceBlockers(parsed.data);
          void queryClient.invalidateQueries({
            queryKey: peopleKeys.mergePreview(card.person.id, selectedSource.id),
          });
          return;
        }
      }
      setSubmitError(getErrorDisplay(err, locale).description);
    }
  };

  const keptBadge = getPersonStatusBadge(card.person.status);
  const sourceBadge = selectedSource ? getPersonStatusBadge(selectedSource.status) : null;

  const isBusy = mergeMutation.isPending || completed;

  return (
    <SidePanel
      open={open}
      onOpenChange={(next) => {
        if (!isBusy) {
          if (!next && activeSourceId !== null) {
            queryClient.removeQueries({
              queryKey: peopleKeys.mergePreview(card.person.id, activeSourceId),
            });
          }
          onOpenChange(next);
        }
      }}
      title={t("people.admin.merge.title")}
      subtitle={t("people.admin.merge.subtitle", { person: card.person.fullName })}
      closeLabel={t("common.close")}
      footer={
        <div className="col gap-ui-12">
          {submitError ? (
            <p className="hint err-tx" role="alert">
              {submitError}
            </p>
          ) : null}
          <div className="row justify-end gap-ui-8 flex-wrap">
            <Button
              variant="secondary"
              size="md"
              disabled={isBusy}
              onClick={() => onOpenChange(false)}
            >
              {t("common.back")}
            </Button>
            <Button
              variant="primary"
              size="md"
              disabled={!canConfirm}
              busy={isBusy}
              busyLabel={t("people.admin.merge.busy")}
              onClick={() => {
                void handleConfirm();
              }}
            >
              {t("people.admin.merge.confirm")}
            </Button>
          </div>
        </div>
      }
    >
      <div className="col gap-ui-16">
        <div className="sunk col gap-ui-8 p-ui-12">
          <div className="row justify-between gap-ui-8">
            <Tag>{t("people.admin.merge.keepTag")}</Tag>
            <StatusBadge
              label={t(keptBadge.labelKey)}
              tone={keptBadge.tone}
              shape={keptBadge.shape}
            />
          </div>
          <div className="row gap-ui-12 min-w-0">
            <Avatar
              seed={card.person.login}
              kind={mapPersonAvatarKind(card.person.kind)}
              size={32}
            />
            <div className="col min-w-0 flex-1">
              <span className="b cut" title={card.person.fullName}>
                {card.person.fullName}
              </span>
              <span className="sm mu mono cut" title={card.person.login}>
                {card.person.login}
              </span>
            </div>
          </div>
          <span className="hint">{t("people.admin.merge.keepNote")}</span>
        </div>

        {activeSourceId === null ? (
          <div className="col gap-ui-8">
            <label className="lab" htmlFor={searchInputId}>
              {t("people.admin.merge.sourceLabel")}
            </label>
            <div className="fld">
              <SearchIcon />
              <input
                id={searchInputId}
                type="search"
                value={searchText}
                placeholder={t("people.searchPlaceholder")}
                onChange={(e) => setSearchText(e.target.value)}
              />
            </div>
            {trimmedSearch.length < 2 ? (
              <p className="hint">{t("people.admin.merge.searchHint")}</p>
            ) : searchQuery.isLoading || debouncedQuery !== trimmedSearch ? (
              <SkeletonRows rows={3} />
            ) : searchQuery.isError ? (
              <BlockErrorState
                description={getErrorDisplay(searchQuery.error, locale).description}
                onRetry={() => void searchQuery.refetch()}
              />
            ) : candidates.length === 0 ? (
              <p className="hint">
                {hasMoreSearchResults
                  ? t("people.admin.merge.searchMoreHint")
                  : t("people.admin.merge.searchEmpty")}
              </p>
            ) : (
              <div className="col gap-ui-8">
                <div className="sunk col p-ui-8 gap-ui-4">
                  {candidates.map((candidate) => {
                    const candidateBadge = getPersonStatusBadge(candidate.status);
                    return (
                      <button
                        key={candidate.id}
                        type="button"
                        className="picker-opt"
                        onClick={() => handleSelectSource(candidate)}
                      >
                        <Avatar
                          seed={candidate.login}
                          kind={mapPersonAvatarKind(candidate.kind)}
                          size={24}
                        />
                        <div className="col min-w-0 flex-1">
                          <span className="b cut" title={candidate.fullName}>
                            {candidate.fullName}
                          </span>
                          <span className="sm mu mono cut" title={candidate.login}>
                            {candidate.login} · {t(getPersonKindLabelKey(candidate.kind))}
                          </span>
                        </div>
                        {candidate.status !== "active" ? (
                          <StatusBadge
                            label={t(candidateBadge.labelKey)}
                            tone={candidateBadge.tone}
                            shape={candidateBadge.shape}
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
                {hasMoreSearchResults ? (
                  <p className="hint">{t("people.admin.merge.searchMoreHint")}</p>
                ) : null}
              </div>
            )}
          </div>
        ) : selectedSource === null ? (
          sourceDetailQuery.isError ? (
            <div className="col gap-ui-8">
              <BlockErrorState
                description={getErrorDisplay(sourceDetailQuery.error, locale).description}
                onRetry={() => void sourceDetailQuery.refetch()}
              />
              <div className="row justify-end">
                <Button variant="tertiary" size="sm" onClick={handleClearSource}>
                  {t("people.admin.merge.changeSource")}
                </Button>
              </div>
            </div>
          ) : (
            <SkeletonRows rows={3} />
          )
        ) : (
          <div className="sunk col gap-ui-8 p-ui-12">
            <div className="row justify-between gap-ui-8">
              <div className="row gap-ui-8">
                <Tag>{t("people.admin.merge.mergeTag")}</Tag>
                {sourceBadge && selectedSource.status !== "active" ? (
                  <StatusBadge
                    label={t(sourceBadge.labelKey)}
                    tone={sourceBadge.tone}
                    shape={sourceBadge.shape}
                  />
                ) : null}
              </div>
              <Button
                variant="tertiary"
                size="sm"
                disabled={mergeMutation.isPending}
                onClick={handleClearSource}
              >
                {t("people.admin.merge.changeSource")}
              </Button>
            </div>
            <div className="row gap-ui-12 min-w-0">
              <Avatar
                seed={selectedSource.login}
                kind={mapPersonAvatarKind(selectedSource.kind)}
                size={32}
              />
              <div className="col min-w-0 flex-1">
                <span className="b cut" title={selectedSource.fullName}>
                  {selectedSource.fullName}
                </span>
                <span className="sm mu mono cut" title={selectedSource.login}>
                  {selectedSource.login}
                </span>
              </div>
            </div>
            <span className="hint">{t("people.admin.merge.sourceNote")}</span>
          </div>
        )}

        {selectedSource !== null ? (
          previewQuery.isLoading ? (
            <SkeletonRows rows={4} />
          ) : previewQuery.isError ? (
            <BlockErrorState
              description={getErrorDisplay(previewQuery.error, locale).description}
              onRetry={() => void previewQuery.refetch()}
            />
          ) : previewQuery.data ? (
            <div className="col gap-ui-16">
              <div className="sunk col gap-ui-8 p-ui-12">
                <span className="b">
                  {t("people.admin.merge.previewHeading", {
                    source: selectedSource.fullName,
                    target: card.person.fullName,
                  })}
                </span>
                <dl className="col gap-ui-8 m-0">
                  <div className="row justify-between gap-ui-12">
                    <dt className="sm mu">{t("people.admin.merge.countAccounts")}</dt>
                    <dd className="m-0 mono b">{previewQuery.data.moves.accounts}</dd>
                  </div>
                  <div className="row justify-between gap-ui-12">
                    <dt className="sm mu">{t("people.admin.merge.countGrants")}</dt>
                    <dd className="m-0 mono b">{previewQuery.data.moves.grants}</dd>
                  </div>
                  <div className="row justify-between gap-ui-12">
                    <dt className="sm mu">{t("people.admin.merge.countRequests")}</dt>
                    <dd className="m-0 mono b">{previewQuery.data.moves.requests}</dd>
                  </div>
                  <div className="row justify-between gap-ui-12">
                    <dt className="sm mu">{t("people.admin.merge.countApprovals")}</dt>
                    <dd className="m-0 mono b">{previewQuery.data.moves.approvals}</dd>
                  </div>
                  <div className="row justify-between gap-ui-12">
                    <dt className="sm mu">{t("people.admin.merge.countOwners")}</dt>
                    <dd className="m-0 mono b">{previewQuery.data.moves.owners}</dd>
                  </div>
                </dl>
              </div>

              {isBlocked ? (
                <div className="col gap-ui-8">
                  <Banner tone="err">{t("reason.auth.merge_blocked")}</Banner>
                  {activeBlockers.length > 0 ? (
                    <ul className="col gap-ui-8 m-0 p-0 list-none">
                      {activeBlockers.map((blocker, index) => (
                        <li
                          key={getBlockerKey(blocker, index)}
                          className="sunk col gap-ui-4 p-ui-12"
                        >
                          <span>{t(`reason.auth.${blocker.reason}`)}</span>
                          <BlockerObjectLink
                            blocker={blocker}
                            card={card}
                            sourceCard={sourceDetailQuery.data}
                            sourcePerson={selectedSource}
                            me={me}
                            viewer={viewer}
                            systemNames={systemNames}
                          />
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null
        ) : null}
      </div>
    </SidePanel>
  );
}
