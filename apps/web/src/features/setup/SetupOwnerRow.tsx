import type {
  AdminSystemSummary,
  AdminSystemsListResponse,
  OwnerPerson,
  PersonDirectoryItem,
} from "@dopusk/contract";
import { selectPlural } from "@dopusk/i18n";
import { ConfirmDialog, OwnerChip, SystemMark, useToast } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminCatalogQueryOptions,
  catalogKeys,
  meQueryOptions,
  setSystemOwnersMutationOptions,
  setupKeys,
  systemKeys,
} from "../../services";
import { isInheritedOnlyOwner } from "../catalog/owners";
import { PersonLink } from "../links";
import { PersonSearch } from "./PersonSearch";

export function SetupOwnerRow({ system }: { system: AdminSystemSummary }) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQueryOptions());
  const mutation = useMutation(setSystemOwnersMutationOptions());
  const [error, setError] = useState<string | null>(null);
  const [pendingLast, setPendingLast] = useState<{ owner: OwnerPerson; unowned: number } | null>(
    null,
  );

  const owners: OwnerPerson[] = system.owners ?? [];
  const ownerIds = useMemo(() => new Set(owners.map((owner) => owner.id)), [owners]);

  const writeOwners = (next: OwnerPerson[]) => {
    queryClient.setQueryData<AdminSystemsListResponse>(systemKeys.adminList, (prev) =>
      prev
        ? {
            ...prev,
            items: prev.items.map((item) =>
              item.code === system.code ? { ...item, owners: next } : item,
            ),
          }
        : prev,
    );
  };

  const apply = (next: OwnerPerson[], previous: OwnerPerson[], onSaved: () => void) => {
    setError(null);
    writeOwners(next);
    mutation.mutate(
      { code: system.code, body: { personIds: next.map((owner) => owner.id) } },
      {
        onSuccess: (res) => {
          writeOwners(res.owners);
          void queryClient.invalidateQueries({
            queryKey: catalogKeys.adminList({ system: system.code }),
          });
          void queryClient.invalidateQueries({ queryKey: setupKeys.all });
          onSaved();
        },
        onError: (err) => {
          writeOwners(previous);
          setError(
            err instanceof ApiError
              ? getErrorDisplay(err, locale).description
              : t("systemDetail.owners.saveError"),
          );
        },
      },
    );
  };

  const add = (person: PersonDirectoryItem) => {
    if (ownerIds.has(person.id)) return;
    const previous = owners;
    const next = [
      ...previous,
      { id: person.id, login: person.login, fullName: person.fullName, inherited: false },
    ];
    apply(next, previous, () =>
      toast.showSuccess(
        t("systemDetail.owners.toastAdded", { person: person.fullName, system: system.name }),
        {
          label: t("systemDetail.owners.undo"),
          onClick: () => apply(previous, next, () => {}),
        },
      ),
    );
  };

  const remove = (owner: OwnerPerson) => {
    const previous = owners;
    const next = previous.filter((item) => item.id !== owner.id);
    apply(next, previous, () =>
      toast.showSuccess(
        t("systemDetail.owners.toastRemoved", { person: owner.fullName, system: system.name }),
        {
          label: t("systemDetail.owners.undo"),
          onClick: () => apply(previous, next, () => {}),
        },
      ),
    );
  };

  const requestRemove = async (owner: OwnerPerson) => {
    if (owners.length > 1) {
      remove(owner);
      return;
    }
    // Removing the last owner leaves items without their own owner on the system's requests.
    setError(null);
    try {
      const catalog = await queryClient.fetchQuery(
        adminCatalogQueryOptions({ system: system.code }),
      );
      const unowned = catalog.items.filter((item) =>
        item.owners.every(isInheritedOnlyOwner),
      ).length;
      setPendingLast({ owner, unowned });
    } catch (error) {
      setError(getErrorDisplay(error, locale).description);
    }
  };

  return (
    <div className="li setup-sys">
      <SystemMark
        name={system.name}
        code={system.code}
        mark={system.mark}
        iconAt={system.iconAt}
        size={32}
      />
      <div className="setup-sys-main">
        <span className="b cut" title={system.name}>
          {system.name}
        </span>
        {owners.length > 0 ? (
          <div className="acts">
            {owners.map((owner) => (
              <OwnerChip
                key={owner.id}
                label={<PersonLink person={owner} viewer={{ me }} avatarSize={24} className="b" />}
                removeLabel={t("systemDetail.owners.removeAria", { person: owner.fullName })}
                disabled={mutation.isPending}
                onRemove={() => void requestRemove(owner)}
              />
            ))}
          </div>
        ) : (
          <span className="sm mu">{t("setup.people.noOwner")}</span>
        )}
        <PersonSearch
          label={t("setup.people.addOwner")}
          placeholder={t("setup.people.addOwnerPlaceholder")}
          excludeIds={ownerIds}
          onSelect={add}
        />
        {error ? (
          <p className="hint err-tx" role="alert">
            {error}
          </p>
        ) : null}
      </div>

      <ConfirmDialog
        open={pendingLast !== null}
        onOpenChange={(open) => {
          if (!open) setPendingLast(null);
        }}
        title={t("systemDetail.owners.lastDialogTitle", { system: system.name })}
        description={
          pendingLast && pendingLast.unowned > 0
            ? selectPlural(pendingLast.unowned, locale, {
                one: t("systemDetail.owners.lastDialogBodyOne", { count: pendingLast.unowned }),
                few: t("systemDetail.owners.lastDialogBodyFew", { count: pendingLast.unowned }),
                other: t("systemDetail.owners.lastDialogBodyOther", { count: pendingLast.unowned }),
              })
            : t("systemDetail.owners.lastDialogBodyZero")
        }
        confirmLabel={
          pendingLast
            ? t("systemDetail.owners.lastDialogConfirm", { person: pendingLast.owner.fullName })
            : ""
        }
        cancelLabel={t("common.keep")}
        intent="destructive"
        onConfirm={() => {
          if (pendingLast) remove(pendingLast.owner);
          setPendingLast(null);
        }}
      />
    </div>
  );
}
