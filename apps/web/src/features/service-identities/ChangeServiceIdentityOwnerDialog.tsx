import type { PersonDirectoryItem, PersonSummary } from "@dopusk/contract";
import { Avatar, Button, FormDialog, SearchIcon, SkeletonRows, useToast, XIcon } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  peopleKeys,
  peopleListQueryOptions,
  serviceIdentitiesKeys,
  setServiceIdentityOwnerMutationOptions,
} from "../../services";
import { getPersonKindLabelKey, mapPersonAvatarKind } from "../people/peopleHelpers";

export interface ChangeServiceIdentityOwnerDialogProps {
  open: boolean;
  serviceIdentity: {
    id: number;
    fullName: string;
    owner?: PersonSummary;
  };
  onOpenChange: (open: boolean) => void;
}

export function ChangeServiceIdentityOwnerDialog({
  open,
  serviceIdentity,
  onOpenChange,
}: ChangeServiceIdentityOwnerDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const setOwnerMutation = useMutation(setServiceIdentityOwnerMutationOptions());

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [selected, setSelected] = useState<PersonDirectoryItem | null>(null);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setDebouncedQuery("");
    setSelected(null);
    setError(undefined);
  }, [open]);

  useEffect(() => {
    const trimmed = query.trim();
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const canSearch = open && selected === null && debouncedQuery.length >= 2;
  const searchQuery = useQuery({
    ...peopleListQueryOptions({ q: debouncedQuery, status: "active", limit: 12 }),
    enabled: canSearch,
  });

  const eligiblePeople = (searchQuery.data?.items ?? []).filter(
    (person) =>
      (person.kind === "employee" || person.kind === "guest") &&
      person.status === "active" &&
      !person.mergedInto &&
      person.id !== serviceIdentity.id,
  );

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!selected) {
      setError(t("serviceIdentities.owner.required"));
      return;
    }
    setError(undefined);
    setOwnerMutation.mutate(
      { id: serviceIdentity.id, body: { ownerId: selected.id } },
      {
        onSuccess: () => {
          void queryClient.invalidateQueries({ queryKey: serviceIdentitiesKeys.all });
          void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
          toast.showSuccess(t("serviceIdentities.owner.toast", { name: serviceIdentity.fullName }));
          onOpenChange(false);
        },
        onError: (err) => {
          setError(getErrorDisplay(err, locale).description);
        },
      },
    );
  };

  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!setOwnerMutation.isPending) onOpenChange(next);
      }}
      title={
        serviceIdentity.owner
          ? t("serviceIdentities.owner.title", { name: serviceIdentity.fullName })
          : t("serviceIdentities.owner.assignTitle", { name: serviceIdentity.fullName })
      }
      description={t("serviceIdentities.owner.description")}
    >
      <form className="col gap-ui-16" noValidate onSubmit={handleSubmit}>
        {selected ? (
          <div className="col gap-ui-4">
            <span className="lab">{t("serviceIdentities.owner.selected")}</span>
            <div className="sunk row justify-between gap-ui-8 p-ui-12">
              <div className="row min-w-0 flex-1 gap-ui-8">
                <Avatar seed={selected.login} kind={mapPersonAvatarKind(selected.kind)} size={24} />
                <div className="col min-w-0 flex-1">
                  <span className="b cut" title={selected.fullName}>
                    {selected.fullName}
                  </span>
                  <span className="sm mu mono cut" title={selected.login}>
                    {selected.login}
                  </span>
                </div>
              </div>
              <Button
                type="button"
                variant="tertiary"
                size="sm"
                iconOnly
                disabled={setOwnerMutation.isPending}
                aria-label={t("common.remove")}
                onClick={() => {
                  setSelected(null);
                  setError(undefined);
                }}
              >
                <XIcon />
              </Button>
            </div>
          </div>
        ) : (
          <div className="col gap-ui-8">
            <label className="lab" htmlFor="si-owner-search">
              {t("serviceIdentities.owner.searchLabel")}
            </label>
            <div className="fld">
              <SearchIcon />
              <input
                id="si-owner-search"
                type="search"
                value={query}
                placeholder={t("serviceIdentities.owner.searchPlaceholder")}
                disabled={setOwnerMutation.isPending}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setError(undefined);
                }}
              />
            </div>
            <span className="hint">{t("serviceIdentities.owner.searchHint")}</span>

            {canSearch ? (
              searchQuery.isLoading ? (
                <SkeletonRows rows={2} />
              ) : eligiblePeople.length === 0 ? (
                <span className="sm mu">{t("serviceIdentities.owner.searchEmpty")}</span>
              ) : (
                <div className="col gap-ui-4" role="listbox">
                  {eligiblePeople.map((person) => (
                    <button
                      key={person.id}
                      type="button"
                      role="option"
                      aria-selected={false}
                      className="picker-opt"
                      onClick={() => {
                        setSelected(person);
                        setError(undefined);
                      }}
                    >
                      <Avatar
                        seed={person.login}
                        kind={mapPersonAvatarKind(person.kind)}
                        size={24}
                      />
                      <div className="col min-w-0 flex-1">
                        <div className="row gap-ui-8">
                          <span className="b cut" title={person.fullName}>
                            {person.fullName}
                          </span>
                          <span className="sm mu mono cut" title={person.login}>
                            {person.login}
                          </span>
                        </div>
                        <span className="sm mu cut">{t(getPersonKindLabelKey(person.kind))}</span>
                      </div>
                    </button>
                  ))}
                </div>
              )
            ) : null}
          </div>
        )}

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
            disabled={setOwnerMutation.isPending}
            onClick={() => onOpenChange(false)}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="md"
            disabled={!selected}
            busy={setOwnerMutation.isPending}
            busyLabel={t("serviceIdentities.owner.busy")}
          >
            {t("serviceIdentities.owner.confirm")}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
