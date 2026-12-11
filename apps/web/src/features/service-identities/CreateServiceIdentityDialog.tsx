import {
  MAX_SERVICE_IDENTITY_LOGIN_LENGTH,
  MAX_SERVICE_IDENTITY_NAME_LENGTH,
  MAX_SERVICE_IDENTITY_PURPOSE_LENGTH,
} from "@dopusk/contract";
import { Button, FormDialog, TextAreaField, TextField, useToast } from "@dopusk/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  createServiceIdentityMutationOptions,
  peopleKeys,
  serviceIdentitiesKeys,
} from "../../services";

const LOGIN_PATTERN = /^[a-zA-Z0-9._-]+$/;

export interface CreateServiceIdentityDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CreateServiceIdentityDialog({
  open,
  onOpenChange,
}: CreateServiceIdentityDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const createMutation = useMutation(createServiceIdentityMutationOptions());

  const [fullName, setFullName] = useState("");
  const [login, setLogin] = useState("");
  const [purpose, setPurpose] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{
    fullName?: string;
    login?: string;
    purpose?: string;
  }>({});
  const [submitError, setSubmitError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setFullName("");
    setLogin("");
    setPurpose("");
    setFieldErrors({});
    setSubmitError(undefined);
  }, [open]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = fullName.trim();
    const trimmedLogin = login.trim();
    const trimmedPurpose = purpose.trim();
    const nextErrors: { fullName?: string; login?: string; purpose?: string } = {};

    if (!trimmedName) {
      nextErrors.fullName = t("serviceIdentities.create.nameRequired");
    }
    if (!trimmedLogin) {
      nextErrors.login = t("serviceIdentities.create.loginRequired");
    } else if (!LOGIN_PATTERN.test(trimmedLogin)) {
      nextErrors.login = t("serviceIdentities.create.loginInvalid");
    }
    if (!trimmedPurpose) {
      nextErrors.purpose = t("serviceIdentities.create.purposeRequired");
    }

    setFieldErrors(nextErrors);
    setSubmitError(undefined);
    if (Object.keys(nextErrors).length > 0) return;

    createMutation.mutate(
      {
        fullName: trimmedName,
        login: trimmedLogin,
        purpose: trimmedPurpose,
      },
      {
        onSuccess: (created) => {
          void queryClient.invalidateQueries({ queryKey: serviceIdentitiesKeys.all });
          void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
          toast.showSuccess(t("serviceIdentities.create.toast", { name: created.fullName }));
          onOpenChange(false);
        },
        onError: (err) => {
          const display = getErrorDisplay(err, locale);
          if (Object.keys(display.fieldErrors).length > 0) {
            setFieldErrors({
              fullName: display.fieldErrors.fullName,
              login: display.fieldErrors.login,
              purpose: display.fieldErrors.purpose,
            });
          }
          setSubmitError(display.description);
        },
      },
    );
  };

  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!createMutation.isPending) onOpenChange(next);
      }}
      title={t("serviceIdentities.create.title")}
      description={t("serviceIdentities.create.description")}
    >
      <form className="col gap-ui-16" noValidate onSubmit={handleSubmit}>
        <TextField
          id="si-create-name"
          label={t("serviceIdentities.create.nameLabel")}
          placeholder={t("serviceIdentities.create.namePlaceholder")}
          maxLength={MAX_SERVICE_IDENTITY_NAME_LENGTH}
          value={fullName}
          error={fieldErrors.fullName}
          disabled={createMutation.isPending}
          onChange={(e) => {
            setFullName(e.target.value);
            if (fieldErrors.fullName) setFieldErrors((prev) => ({ ...prev, fullName: undefined }));
          }}
        />
        <TextField
          id="si-create-login"
          label={t("serviceIdentities.create.loginLabel")}
          placeholder={t("serviceIdentities.create.loginPlaceholder")}
          hint={t("serviceIdentities.create.loginHint")}
          maxLength={MAX_SERVICE_IDENTITY_LOGIN_LENGTH}
          value={login}
          error={fieldErrors.login}
          disabled={createMutation.isPending}
          onChange={(e) => {
            setLogin(e.target.value);
            if (fieldErrors.login) setFieldErrors((prev) => ({ ...prev, login: undefined }));
          }}
        />
        <TextAreaField
          id="si-create-purpose"
          label={t("serviceIdentities.create.purposeLabel")}
          placeholder={t("serviceIdentities.create.purposePlaceholder")}
          hint={t("serviceIdentities.create.purposeHint")}
          maxLength={MAX_SERVICE_IDENTITY_PURPOSE_LENGTH}
          rows={3}
          value={purpose}
          error={fieldErrors.purpose}
          disabled={createMutation.isPending}
          onChange={(e) => {
            setPurpose(e.target.value);
            if (fieldErrors.purpose) setFieldErrors((prev) => ({ ...prev, purpose: undefined }));
          }}
        />
        {submitError ? (
          <p className="hint err-tx" role="alert">
            {submitError}
          </p>
        ) : null}
        <div className="dialog-actions">
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={createMutation.isPending}
            onClick={() => onOpenChange(false)}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="md"
            busy={createMutation.isPending}
            busyLabel={t("serviceIdentities.create.busy")}
          >
            {t("serviceIdentities.create.confirm")}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
