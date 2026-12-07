import type { ExternalAccount, PersonDirectoryItem } from "@dopusk/contract";
import { Button, ConfirmDialog, FormDialog, SelectField, TextField, useToast } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { getErrorDisplay } from "../../../lib/errors";
import { useI18n } from "../../../lib/i18n";
import {
  adminSystemsQueryOptions,
  driftKeys,
  linkManualExternalAccount,
  lookupExternalAccounts,
  peopleKeys,
  unlinkManualExternalAccount,
} from "../../../services";

export function LinkAccountDialog({
  person,
  onClose,
}: {
  person: PersonDirectoryItem;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const systems = useQuery(adminSystemsQueryOptions());
  const lookup = useMutation({ mutationFn: lookupExternalAccounts });
  const match = lookup.data?.account;
  const link = useMutation({
    mutationFn: (account: { id: number; login: string }) =>
      linkManualExternalAccount(account.id, person.id),
    onSuccess: async (_, account) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: peopleKeys.detail(person.id) }),
        queryClient.invalidateQueries({ queryKey: driftKeys.all }),
      ]);
      onClose();
      toast.showSuccess(
        t("people.accounts.linked", { login: account.login, person: person.fullName }),
      );
    },
  });
  const [system, setSystem] = useState("");
  const [login, setLogin] = useState("");
  const busy = lookup.isPending || link.isPending;
  const error = link.error ?? lookup.error ?? systems.error;

  function submit() {
    if (match) {
      link.mutate(match);
    } else {
      lookup.mutate({ system, login: login.trim() });
    }
  }

  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={t("people.accounts.link")}
      description={t("people.accounts.linkDescription", { person: person.fullName })}
    >
      <form
        className="col gap-ui-16"
        onSubmit={(event) => {
          event.preventDefault();
          if (system && login.trim() && !busy) submit();
        }}
      >
        <SelectField
          id="account-link-system"
          label={t("people.colSystem")}
          options={[
            { value: "", label: t("people.accounts.selectSystem") },
            ...(systems.data?.items ?? []).map(({ code, name }) => ({ value: code, label: name })),
          ]}
          value={system}
          onValueChange={(value) => {
            if (busy) return;
            setSystem(value);
            lookup.reset();
            link.reset();
          }}
        />
        <TextField
          id="account-link-login"
          label={t("people.colLogin")}
          value={login}
          disabled={busy}
          maxLength={255}
          onChange={(event) => {
            setLogin(event.target.value);
            lookup.reset();
            link.reset();
          }}
        />
        {match ? (
          <p className="hint" role="status">
            {t("people.accounts.match", { login: match.login, id: match.externalId })}
          </p>
        ) : lookup.isSuccess ? (
          <p className="hint" role="status">
            {t("people.accounts.noMatch")}
          </p>
        ) : null}
        {error ? (
          <p className="hint err-tx" role="alert">
            {getErrorDisplay(error, locale).description}
          </p>
        ) : null}
        <div className="dialog-actions">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            busy={busy}
            disabled={!system || !login.trim()}
            busyLabel={match ? t("people.accounts.linking") : t("people.accounts.searching")}
          >
            {match ? t("people.accounts.link") : t("people.accounts.find")}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}

export function UnlinkAccountDialog({
  account,
  person,
  onClose,
}: {
  account: ExternalAccount;
  person: PersonDirectoryItem;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const unlink = useMutation({
    mutationFn: () => unlinkManualExternalAccount(account.id, person.id),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: peopleKeys.detail(person.id) }),
        queryClient.invalidateQueries({ queryKey: driftKeys.all }),
      ]);
      onClose();
      toast.showSuccess(t("people.accounts.unlinked"));
    },
  });

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && !unlink.isPending) onClose();
      }}
      title={t("people.accounts.unlink")}
      description={t(
        account.missingInSnapshot
          ? "people.accounts.unlinkMissingDescription"
          : "people.accounts.unlinkDescription",
        {
          login: account.login ?? account.externalId,
          system: account.system.name,
          person: person.fullName,
        },
      )}
      confirmLabel={t("people.accounts.unlinkShort")}
      cancelLabel={t("common.cancel")}
      busy={unlink.isPending}
      busyLabel={t("people.accounts.unlinking")}
      error={unlink.error ? getErrorDisplay(unlink.error, locale).description : undefined}
      onConfirm={() => unlink.mutate()}
      intent="destructive"
    />
  );
}
