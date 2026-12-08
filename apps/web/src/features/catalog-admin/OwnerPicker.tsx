import type { OwnerPerson, PersonDirectoryItem } from "@dopusk/contract";
import { Avatar, Button, SearchIcon, SkeletonRows, Tag, XIcon } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { peopleListQueryOptions } from "../../services";

export interface OwnerPickerProps {
  inheritedOwners: readonly OwnerPerson[];
  customOwners: readonly OwnerPerson[];
  onAddOwner: (person: PersonDirectoryItem) => void;
  onRemoveOwner: (personId: number) => void;
}

export function OwnerPicker({
  inheritedOwners,
  customOwners,
  onAddOwner,
  onRemoveOwner,
}: OwnerPickerProps) {
  const { t } = useI18n();
  const inputId = useId();
  const [queryText, setQueryText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [focused, setFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(queryText.trim());
    }, 200);
    return () => window.clearTimeout(timer);
  }, [queryText]);

  const searchEnabled = debouncedQuery.length >= 2;

  const peopleQuery = useQuery({
    ...peopleListQueryOptions({ q: debouncedQuery, status: "active", limit: 8 }),
    enabled: searchEnabled,
  });

  const existingIds = useMemo(() => {
    const ids = new Set<number>();
    for (const o of customOwners) ids.add(o.id);
    return ids;
  }, [customOwners]);

  const suggestions = useMemo(
    () => (peopleQuery.data?.items ?? []).filter((p) => !existingIds.has(p.id)),
    [peopleQuery.data?.items, existingIds],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [suggestions.length]);

  const showPopover = focused && queryText.trim().length >= 2;

  const selectPerson = (person: PersonDirectoryItem) => {
    onAddOwner(person);
    setQueryText("");
    setDebouncedQuery("");
  };

  return (
    <div className="col gap-ui-16">
      <div className="col gap-ui-8">
        <span className="lab">{t("catalogAdmin.form.systemOwners")}</span>
        {inheritedOwners.length === 0 ? (
          <p className="hint">{t("catalogAdmin.form.systemOwnersEmpty")}</p>
        ) : (
          <div className="acts">
            {inheritedOwners.map((owner) => (
              <div key={owner.id} className="sunk acts p-ui-8 items-center max-w-full">
                <Avatar seed={owner.login} size={24} />
                <span className="b cut" title={owner.fullName}>
                  {owner.fullName}
                </span>
                <span className="sm mu mono">{owner.login}</span>
                <Tag>{t("catalogAdmin.form.inheritedFromSystem")}</Tag>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="col gap-ui-8">
        <span className="lab">{t("catalogAdmin.form.accessOwners")}</span>
        {customOwners.length > 0 ? (
          <div className="acts">
            {customOwners.map((owner) => (
              <div key={owner.id} className="sunk acts p-ui-8 items-center max-w-full">
                <Avatar seed={owner.login} size={24} />
                <span className="b cut" title={owner.fullName}>
                  {owner.fullName}
                </span>
                <span className="sm mu mono">{owner.login}</span>
                <Button
                  variant="tertiary"
                  size="sm"
                  iconOnly
                  aria-label={t("catalogAdmin.form.removeOwnerAria", { person: owner.fullName })}
                  onClick={() => onRemoveOwner(owner.id)}
                >
                  <XIcon />
                </Button>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <div className="col gap-ui-4">
        <label className="lab" htmlFor={inputId}>
          {t("catalogAdmin.form.addOwner")}
        </label>
        <div className="relative w-full">
          <div className="fld">
            <SearchIcon />
            <input
              id={inputId}
              type="search"
              value={queryText}
              aria-label={t("catalogAdmin.form.addOwner")}
              placeholder={t("catalogAdmin.form.ownerSearchPlaceholder")}
              onFocus={() => setFocused(true)}
              onBlur={() => {
                window.setTimeout(() => setFocused(false), 150);
              }}
              onChange={(e) => setQueryText(e.target.value)}
              onKeyDown={(e) => {
                if (!showPopover || suggestions.length === 0) {
                  if (e.key === "Escape") setFocused(false);
                  return;
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActiveIndex((prev) => (prev + 1) % suggestions.length);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActiveIndex((prev) => (prev - 1 + suggestions.length) % suggestions.length);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  const target = suggestions[activeIndex];
                  if (target) selectPerson(target);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setFocused(false);
                }
              }}
            />
          </div>

          {showPopover ? (
            <div
              className="tb-search-pop"
              role="listbox"
              aria-label={t("catalogAdmin.form.addOwner")}
            >
              {peopleQuery.isLoading ? (
                <SkeletonRows rows={2} />
              ) : suggestions.length === 0 ? (
                <p className="sm mu p-ui-8">{t("shell.searchNoResults")}</p>
              ) : (
                suggestions.map((person, idx) => (
                  <button
                    key={person.id}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    data-highlighted={idx === activeIndex ? "" : undefined}
                    className="menu-item border-0 w-full justify-between"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      selectPerson(person);
                    }}
                  >
                    <span className="row gap-ui-8 min-w-0">
                      <Avatar seed={person.login} size={24} />
                      <span className="cut" title={person.fullName}>
                        {person.fullName}
                      </span>
                    </span>
                    <span className="sm mu mono">{person.login}</span>
                  </button>
                ))
              )}
            </div>
          ) : null}
        </div>
        <span className="hint">{t("catalogAdmin.form.ownerSearchHint")}</span>
      </div>
    </div>
  );
}
