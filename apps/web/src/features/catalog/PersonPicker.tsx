import type { PersonDirectoryItem } from "@dopusk/contract";
import { Avatar, Button, SearchIcon, SkeletonRows, XIcon } from "@dopusk/ui";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FocusEvent, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { catalogListQueryOptions, peopleListQueryOptions } from "../../services";
import { mapPersonAvatarKind } from "../people/peopleHelpers";
import type { DraftPerson } from "./draftStore";

export interface PersonPickerProps {
  currentUserId: number;
  isAdmin: boolean;
  cartEntitlementIds: readonly number[];
  autoFocus?: boolean;
  onSelectPerson: (person: DraftPerson) => void;
  onSwitchToMe: () => void;
}

export function PersonPicker({
  currentUserId,
  isAdmin,
  cartEntitlementIds,
  autoFocus = false,
  onSelectPerson,
  onSwitchToMe,
}: PersonPickerProps) {
  const { t } = useI18n();
  const [inputValue, setInputValue] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (autoFocus) {
      inputRef.current?.focus();
    }
  }, [autoFocus]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useEffect(() => {
    const trimmed = inputValue.trim();
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [inputValue]);

  const canSearch = debouncedQuery.length >= 2;

  const peopleQuery = useQuery({
    ...peopleListQueryOptions({
      q: debouncedQuery,
      status: "active",
      limit: 8,
    }),
    enabled: canSearch,
  });

  const results = peopleQuery.data?.items ?? [];

  const overlapQueries = useQueries({
    queries: results.map((person) => ({
      ...catalogListQueryOptions({ for: person.id }),
      enabled: canSearch && open && cartEntitlementIds.length > 0 && person.id !== currentUserId,
    })),
  });

  const overlapByPersonId = useMemo(() => {
    const map = new Map<number, { granted: number; pending: number }>();
    if (cartEntitlementIds.length === 0) return map;
    const cartSet = new Set(cartEntitlementIds);
    results.forEach((person, idx) => {
      const data = overlapQueries[idx]?.data;
      if (!data) return;
      let granted = 0;
      let pending = 0;
      for (const item of data.items) {
        if (!cartSet.has(item.id)) continue;
        if (item.mine) granted += 1;
        else if (item.pendingItemId) pending += 1;
      }
      map.set(person.id, { granted, pending });
    });
    return map;
  }, [cartEntitlementIds, overlapQueries, results]);

  useEffect(() => {
    setActiveIndex(0);
  }, [results.length, debouncedQuery]);

  const handleChoose = (person: PersonDirectoryItem) => {
    if (person.id === currentUserId) {
      setInputValue("");
      setOpen(false);
      onSwitchToMe();
      return;
    }
    setInputValue("");
    setOpen(false);
    onSelectPerson({
      id: person.id,
      login: person.login,
      fullName: person.fullName,
      kind: person.kind,
      status: person.status,
      title: person.title,
      team: person.team,
    });
  };

  const kindLabel = (kind: PersonDirectoryItem["kind"]): string => {
    switch (kind) {
      case "employee":
        return t("cart.personKindEmployee");
      case "guest":
        return t("cart.personKindGuest");
      case "service":
        return t("cart.personKindService");
      case "legacy":
        return t("cart.personKindLegacy");
    }
  };

  const showPopover = open && canSearch;

  const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!showPopover) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((prev) => (results.length > 0 ? (prev + 1) % results.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((prev) =>
        results.length > 0 ? (prev - 1 + results.length) % results.length : 0,
      );
    } else if (e.key === "Enter") {
      const target = results[activeIndex];
      if (target) {
        e.preventDefault();
        handleChoose(target);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  };

  const handleInputBlur = (e: FocusEvent<HTMLInputElement>) => {
    if (e.relatedTarget && containerRef.current?.contains(e.relatedTarget as Node)) {
      return;
    }
    if (!e.relatedTarget) {
      return;
    }
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="picker-wrap">
      <label className="lab" htmlFor="cart-person-search">
        {t("cart.personSearchLabel")}
      </label>
      <div className="fld">
        <SearchIcon />
        <input
          ref={inputRef}
          id="cart-person-search"
          type="search"
          role="combobox"
          aria-expanded={showPopover}
          aria-controls="cart-person-listbox"
          aria-autocomplete="list"
          value={inputValue}
          placeholder={t("cart.personSearchPlaceholder")}
          onFocus={() => setOpen(true)}
          onBlur={handleInputBlur}
          onChange={(e) => {
            setInputValue(e.target.value);
            setOpen(true);
          }}
          onKeyDown={handleInputKeyDown}
        />
      </div>
      <span className="hint">{t("cart.personSearchHint")}</span>

      {showPopover ? (
        <div id="cart-person-listbox" role="listbox" aria-live="polite" className="over picker-pop">
          <div className="picker-m-head">
            <span className="b">{t("cart.personSearchLabel")}</span>
            <Button
              variant="tertiary"
              size="sm"
              iconOnly
              aria-label={t("common.close")}
              onClick={() => setOpen(false)}
            >
              <XIcon />
            </Button>
          </div>
          <div className="picker-m-search">
            <div className="fld">
              <SearchIcon />
              <input
                type="search"
                value={inputValue}
                aria-label={t("cart.personSearchLabel")}
                placeholder={t("cart.personSearchPlaceholder")}
                onBlur={handleInputBlur}
                onChange={(e) => setInputValue(e.target.value)}
                onKeyDown={handleInputKeyDown}
              />
            </div>
          </div>

          {peopleQuery.isLoading ? (
            <SkeletonRows rows={2} />
          ) : peopleQuery.isError ? (
            <div className="col gap-ui-8 p-ui-8">
              <span className="sm mu">{t("state.loadErrorTitle")}</span>
              <Button variant="secondary" size="sm" onClick={() => void peopleQuery.refetch()}>
                {t("common.retry")}
              </Button>
            </div>
          ) : results.length === 0 ? (
            <div className="col gap-ui-8 p-ui-8">
              <span className="sm mu">{t("cart.personSearchEmpty")}</span>
              {isAdmin ? (
                <Link to={"/onboarding" as "/"} className="sm">
                  {t("cart.personSearchOnboarding")}
                </Link>
              ) : null}
            </div>
          ) : (
            <>
              {results.map((person, index) => {
                const isSelf = person.id === currentUserId;
                const isActive = index === activeIndex;
                const overlap = overlapByPersonId.get(person.id);
                const metaParts = [kindLabel(person.kind)];
                if (person.title) metaParts.push(person.title);
                if (person.team) metaParts.push(person.team);

                const overlapParts: string[] = [];
                if (!isSelf && overlap && cartEntitlementIds.length > 0) {
                  if (overlap.granted > 0) {
                    overlapParts.push(
                      t("cart.personOverlapGranted", {
                        granted: overlap.granted,
                        total: cartEntitlementIds.length,
                      }),
                    );
                  }
                  if (overlap.pending > 0) {
                    overlapParts.push(t("cart.personOverlapPending", { pending: overlap.pending }));
                  }
                }

                return (
                  <button
                    key={person.id}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={isActive ? "picker-opt on" : "picker-opt"}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handleChoose(person);
                    }}
                    onMouseEnter={() => setActiveIndex(index)}
                  >
                    <Avatar seed={person.login} kind={mapPersonAvatarKind(person.kind)} size={24} />
                    <div className="col min-w-0 flex-1">
                      <div className="row gap-ui-8">
                        <span className="b cut" title={person.fullName}>
                          {person.fullName}
                        </span>
                        <span className="sm mu mono cut" title={person.login}>
                          {person.login}
                        </span>
                      </div>
                      <span
                        className="sm mu cut"
                        title={isSelf ? t("cart.personSelfNote") : metaParts.join(" · ")}
                      >
                        {isSelf ? t("cart.personSelfNote") : metaParts.join(" · ")}
                      </span>
                    </div>
                    {overlapParts.length > 0 ? (
                      <span className="picker-overlap sm text-warn">
                        {overlapParts.map((part, partIdx) => (
                          <span key={partIdx}>{part}</span>
                        ))}
                      </span>
                    ) : null}
                  </button>
                );
              })}
              <span className="sm mu picker-hint">{t("cart.personSearchNavHint")}</span>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
