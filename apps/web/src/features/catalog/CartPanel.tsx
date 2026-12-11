import type { CatalogItem, PersonSummary, ServiceIdentity } from "@dopusk/contract";
import { formatUtcDate, selectPlural } from "@dopusk/i18n";
import {
  Avatar,
  Button,
  EmptyState,
  PillGroup,
  SelectField,
  SystemMark,
  Tag,
  XIcon,
} from "@dopusk/ui";
import { useState } from "react";
import { useI18n } from "../../lib/i18n";
import { ActionHint } from "../lists/ActionHint";
import { mapPersonAvatarKind } from "../people/peopleHelpers";
import { allowedRequestLevels } from "../request-form/accessLevel";
import { formatCatalogLocation } from "./CatalogItemSummary";
import { CatalogSidePanel } from "./CatalogSidePanel";
import { CoverageBadge } from "./CoverageBadge";
import type { DraftCatalogItem, DraftPerson, RequestDraft } from "./draftStore";
import { PersonPicker } from "./PersonPicker";

export type CartItemStatus =
  | { kind: "ok" }
  | { kind: "already_granted"; expiresAt?: string }
  | { kind: "pending" }
  | { kind: "unavailable" }
  | { kind: "inherited" };

export function resolveCartItemStatus(
  item: DraftCatalogItem,
  catalogItemsById: ReadonlyMap<number, CatalogItem>,
  catalogLoaded: boolean,
): CartItemStatus {
  const live = catalogItemsById.get(item.entitlementId);
  if (!live) {
    return catalogLoaded ? { kind: "unavailable" } : { kind: "ok" };
  }
  if (live.mine) {
    return { kind: "already_granted", expiresAt: live.mine.expiresAt };
  }
  if (live.pendingItemId !== undefined) {
    return { kind: "pending" };
  }
  return allowedRequestLevels(live)?.length === 0 ? { kind: "inherited" } : { kind: "ok" };
}

export interface CartPanelProps {
  open: boolean;
  onClose: () => void;
  currentUser: PersonSummary;
  isAdmin: boolean;
  requestForOthersAllowed: boolean;
  requestForOthersClosed: boolean;
  ownServiceIdentities?: readonly ServiceIdentity[];
  recipientResetNotice: boolean;
  draft: RequestDraft;
  requestAgainPending: boolean;
  catalogItemsById: ReadonlyMap<number, CatalogItem>;
  catalogLoaded: boolean;
  catalogError: boolean;
  onRetryCatalog: () => void;
  onChangeRecipientMode: (mode: "me" | "other") => void;
  onSelectRecipient: (person: DraftPerson) => void;
  onClearRecipient: () => void;
  onRemoveItem: (entitlementId: number) => void;
  onProceed: () => void;
}

export function CartPanel({
  open,
  onClose,
  currentUser,
  isAdmin,
  requestForOthersAllowed,
  requestForOthersClosed,
  ownServiceIdentities = [],
  recipientResetNotice,
  draft,
  requestAgainPending,
  catalogItemsById,
  catalogLoaded,
  catalogError,
  onRetryCatalog,
  onChangeRecipientMode,
  onSelectRecipient,
  onClearRecipient,
  onRemoveItem,
  onProceed,
}: CartPanelProps) {
  const { t, locale } = useI18n();
  const [proceedError, setProceedError] = useState<string | null>(null);
  const restrictedHint = t(
    requestForOthersClosed
      ? "reason.auth.request_for_others_closed"
      : "cart.requestForRestrictedHint",
  );

  const activeRecipientName =
    draft.recipientMode === "other" && draft.recipient
      ? draft.recipient.fullName
      : currentUser.fullName;

  const itemStatuses = draft.items.map((item) => ({
    item,
    status: resolveCartItemStatus(item, catalogItemsById, catalogLoaded),
  }));

  const sendableCount = itemStatuses.filter((entry) => entry.status.kind === "ok").length;
  const excludedCount = draft.items.length - sendableCount;
  const needsRecipientSelection = draft.recipientMode === "other" && draft.recipient === null;
  const availabilityPending = !catalogLoaded && (requestAgainPending || draft.items.length > 0);

  const itemsCountLabel = selectPlural(draft.items.length, locale, {
    one: `${draft.items.length}\u00a0${t("catalog.summaryUnitOne")}`,
    few: `${draft.items.length}\u00a0${t("catalog.summaryUnitFew")}`,
    other: `${draft.items.length}\u00a0${t("catalog.summaryUnitOther")}`,
  });

  const handleProceedClick = () => {
    if (draft.items.length === 0) {
      setProceedError(t("cart.emptyTitle"));
      return;
    }
    if (needsRecipientSelection) {
      setProceedError(t("cart.personSearchHint"));
      return;
    }
    if (sendableCount === 0) {
      setProceedError(t("cart.noSendableItems"));
      return;
    }
    setProceedError(null);
    onProceed();
  };

  return (
    <CatalogSidePanel
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setProceedError(null);
          onClose();
        }
      }}
      title={t("cart.title")}
      subtitle={t("cart.subtitle")}
      closeLabel={t("common.close")}
      headerExtra={
        <div className="col gap-ui-12">
          {recipientResetNotice ? (
            <p className="hint err-tx">{t("cart.recipientResetNotice")}</p>
          ) : null}

          {requestForOthersAllowed || ownServiceIdentities.length > 0 ? (
            <>
              <div className="col gap-ui-4">
                <span className="lab">{t("cart.requestForLabel")}</span>
                <PillGroup
                  label={t("cart.requestForLabel")}
                  value={draft.recipientMode}
                  onValueChange={(nextMode) => {
                    setProceedError(null);
                    onChangeRecipientMode(nextMode);
                  }}
                  options={[
                    { value: "me", label: t("common.forMe") },
                    {
                      value: "other",
                      label: requestForOthersAllowed
                        ? t("common.forSomeoneElse")
                        : t("requestForm.forMyServiceIdentity"),
                    },
                  ]}
                />
              </div>

              {draft.recipientMode === "other" ? (
                draft.recipient ? (
                  <div className="col gap-ui-4">
                    <div className="sunk row justify-between gap-ui-8 p-ui-12">
                      <div className="row min-w-0 flex-1 gap-ui-8">
                        <Avatar
                          seed={draft.recipient.login}
                          kind={mapPersonAvatarKind(draft.recipient.kind)}
                          size={24}
                        />
                        <div className="col min-w-0 flex-1">
                          <span className="b cut" title={draft.recipient.fullName}>
                            {draft.recipient.fullName}
                          </span>
                          <span className="sm mu mono cut" title={draft.recipient.login}>
                            {draft.recipient.login}
                          </span>
                        </div>
                      </div>
                      <Button
                        variant="tertiary"
                        size="sm"
                        iconOnly
                        aria-label={t("common.remove")}
                        onClick={onClearRecipient}
                      >
                        <XIcon />
                      </Button>
                    </div>
                    <span className="hint">
                      {t("cart.recipientHint", { person: draft.recipient.fullName })}
                    </span>
                  </div>
                ) : requestForOthersAllowed ? (
                  <div className="col gap-ui-12">
                    <PersonPicker
                      currentUserId={currentUser.id}
                      isAdmin={isAdmin}
                      cartEntitlementIds={draft.items.map((i) => i.entitlementId)}
                      autoFocus
                      onSelectPerson={(person) => {
                        setProceedError(null);
                        onSelectRecipient(person);
                      }}
                      onSwitchToMe={() => {
                        setProceedError(null);
                        onChangeRecipientMode("me");
                      }}
                    />
                    {ownServiceIdentities.length > 0 ? (
                      <SelectField
                        id="cart-own-service-identity"
                        label={t("requestForm.forMyServiceIdentity")}
                        value=""
                        options={[
                          { value: "", label: t("requestForm.chooseServiceIdentity") },
                          ...ownServiceIdentities.map((si) => ({
                            value: String(si.id),
                            label: `${si.fullName} (${si.login})`,
                          })),
                        ]}
                        onValueChange={(nextId) => {
                          const match = ownServiceIdentities.find((si) => String(si.id) === nextId);
                          if (!match) return;
                          setProceedError(null);
                          onSelectRecipient({
                            id: match.id,
                            login: match.login,
                            fullName: match.fullName,
                            kind: "service",
                            status: match.status,
                          });
                        }}
                      />
                    ) : null}
                  </div>
                ) : (
                  <SelectField
                    id="cart-own-service-identity"
                    label={t("requestForm.chooseServiceIdentity")}
                    value=""
                    options={[
                      { value: "", label: t("requestForm.chooseServiceIdentity") },
                      ...ownServiceIdentities.map((si) => ({
                        value: String(si.id),
                        label: `${si.fullName} (${si.login})`,
                      })),
                    ]}
                    onValueChange={(nextId) => {
                      const match = ownServiceIdentities.find((si) => String(si.id) === nextId);
                      if (!match) return;
                      setProceedError(null);
                      onSelectRecipient({
                        id: match.id,
                        login: match.login,
                        fullName: match.fullName,
                        kind: "service",
                        status: match.status,
                      });
                    }}
                  />
                )
              ) : null}
            </>
          ) : (
            <div className="row gap-ui-4">
              <span className="b">
                {t("cart.requestForMeLine", { person: currentUser.fullName })}
              </span>
              <ActionHint text={restrictedHint} />
            </div>
          )}
        </div>
      }
      footer={
        <div className="col gap-ui-12">
          {draft.items.length > 0 ? (
            <div className="row justify-between gap-ui-8">
              <span className="sm b">
                {catalogLoaded && excludedCount > 0
                  ? t("cart.summaryWillSend", {
                      sendable: sendableCount,
                      total: draft.items.length,
                    })
                  : itemsCountLabel}
              </span>
            </div>
          ) : null}
          {availabilityPending ? (
            catalogError ? (
              <div className="row gap-ui-8">
                <span className="hint err-tx">{t("common.availabilityCheckFailed")}</span>
                <Button variant="tertiary" size="sm" onClick={onRetryCatalog}>
                  {t("common.retry")}
                </Button>
              </div>
            ) : (
              <span className="hint">{t("common.checkingAvailability")}</span>
            )
          ) : null}
          {proceedError ? <p className="hint err-tx">{proceedError}</p> : null}
          <Button
            variant="primary"
            size="md"
            className="w-full"
            onClick={handleProceedClick}
            disabled={availabilityPending}
          >
            {t("cart.nextStep")}
          </Button>
          <p className="foot">
            {t(import.meta.env.MODE === "demo" ? "demo.draftFootnote" : "cart.draftFootnote")}
          </p>
        </div>
      }
    >
      {draft.items.length === 0 ? (
        !requestAgainPending && (
          <EmptyState
            variant="inline"
            title={t("cart.emptyTitle")}
            description={t("cart.emptyBody")}
          />
        )
      ) : (
        <div className="pnl-rows">
          {itemStatuses.map(({ item, status }) => {
            const isExcluded = status.kind !== "ok";
            const liveItem = catalogItemsById.get(item.entitlementId);
            const covered = liveItem?.covered;
            const locationText = formatCatalogLocation(liveItem?.location ?? item.location, t);
            const cartSubtitle = `${item.system.name} · ${locationText ?? item.code}`;
            const cartTitle =
              locationText && item.code !== locationText
                ? `${cartSubtitle} · ${item.code}`
                : cartSubtitle;
            return (
              <div key={item.entitlementId} className="pnl-row">
                <SystemMark
                  name={item.system.name}
                  code={item.system.code}
                  mark={item.system.mark}
                  iconAt={item.system.iconAt}
                  size={32}
                />
                <div className="col min-w-0 flex-1 gap-ui-4">
                  <div className="row flex-wrap gap-ui-8">
                    <span
                      className={isExcluded ? "b cut line-through text-muted" : "b cut"}
                      title={item.name}
                    >
                      {item.name}
                    </span>
                    {!isExcluded && item.approvalClass === "privileged" ? (
                      <Tag>{t("common.privileged")}</Tag>
                    ) : null}
                  </div>
                  <span className="sm mu mono cut" title={cartTitle}>
                    {cartSubtitle}
                  </span>
                  {covered && (status.kind === "ok" || status.kind === "inherited") ? (
                    <CoverageBadge covered={covered} />
                  ) : null}
                  {status.kind === "inherited" ? (
                    <span className="sm text-warn">{t("reason.auth.level_below_inherited")}</span>
                  ) : null}
                  {status.kind === "already_granted" ? (
                    <span className="sm text-warn">
                      {status.expiresAt
                        ? t("cart.excludedAlreadyGranted", {
                            person: activeRecipientName,
                            date: formatUtcDate(status.expiresAt, locale),
                          })
                        : t("cart.excludedAlreadyGrantedNoDate", {
                            person: activeRecipientName,
                          })}
                    </span>
                  ) : status.kind === "pending" ? (
                    <span className="sm text-warn">{t("cart.excludedPending")}</span>
                  ) : status.kind === "unavailable" ? (
                    <span className="sm err-tx">{t("cart.excludedUnavailable")}</span>
                  ) : item.approvalClass === "privileged" ? (
                    <span className="sm mu">{t("cart.privilegedNote")}</span>
                  ) : null}
                </div>
                <Button
                  variant="tertiary"
                  size="sm"
                  onClick={() => onRemoveItem(item.entitlementId)}
                  aria-label={t("catalog.removeFromRequestAria", { resource: item.name })}
                >
                  {t("common.remove")}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </CatalogSidePanel>
  );
}
