import type { ApplicationDetail, UpdateApplicationBody } from "@dopusk/contract";
import { Button, FormDialog, SelectField, TextAreaField, TextField, useToast } from "@dopusk/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  applicationKeys,
  catalogKeys,
  createApplicationMutationOptions,
  updateApplicationMutationOptions,
} from "../../services";
import { APPLICATION_MARK_COUNT } from "./ApplicationMark";

export interface ApplicationFormDialogProps {
  // Without a detail the dialog creates an application; with one it edits it.
  application?: ApplicationDetail;
  onClose: () => void;
}

type ApplicationField = "description" | "mark" | "name" | "slug";

interface ApplicationFormValues {
  name: string;
  slug: string;
  mark: string;
  description: string;
}

type ApplicationFieldErrors = Partial<Record<ApplicationField, string>>;

const SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const FIELD_ORDER: readonly ApplicationField[] = ["name", "slug", "mark", "description"];
// An application without a mark shows the mark derived from its name.
const AUTOMATIC_MARK = "auto";

function initialValues(application: ApplicationDetail | undefined): ApplicationFormValues {
  return {
    name: application?.name ?? "",
    slug: application?.slug ?? "",
    mark: application?.mark ?? AUTOMATIC_MARK,
    description: application?.description ?? "",
  };
}

export function ApplicationFormDialog({ application, onClose }: ApplicationFormDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const createMutation = useMutation(createApplicationMutationOptions());
  const updateMutation = useMutation(updateApplicationMutationOptions());
  const [values, setValues] = useState<ApplicationFormValues>(() => initialValues(application));
  const [fieldErrors, setFieldErrors] = useState<ApplicationFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const busy = createMutation.isPending || updateMutation.isPending;

  useEffect(() => {
    setValues(initialValues(application));
    setFieldErrors({});
    setFormError(null);
  }, [application]);

  const change = (field: ApplicationField, value: string) => {
    setValues((prev) => ({ ...prev, [field]: value }));
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev));
    setFormError(null);
  };

  const showErrors = (errors: ApplicationFieldErrors, summary: string) => {
    setFieldErrors(errors);
    setFormError(summary);
    const first = FIELD_ORDER.find((field) => errors[field]);
    if (first) document.getElementById(`application-form-${first}`)?.focus();
  };

  const submit = () => {
    const invalid: ApplicationFieldErrors = {};
    if (values.name.trim().length === 0) invalid.name = t("reason.auth.invalid_application_name");
    if (values.slug.length === 0 || values.slug.length > 64 || !SLUG.test(values.slug)) {
      invalid.slug = t("reason.auth.invalid_application_slug");
    }
    if (Object.keys(invalid).length > 0) {
      showErrors(invalid, t("catalogAdmin.form.errorSummary"));
      return;
    }
    setFieldErrors({});
    setFormError(null);
    const name = values.name.trim();
    const mark = values.mark === AUTOMATIC_MARK ? null : values.mark;
    const description = values.description.trim() || null;
    const saved = (
      detail: ApplicationDetail,
      message: "applications.toast.created" | "applications.toast.updated",
    ) => {
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: applicationKeys.all }),
        queryClient.invalidateQueries({ queryKey: catalogKeys.all }),
      ]);
      onClose();
      toast.showSuccess(t(message, { name: detail.name }));
    };
    const failed = (error: unknown) => {
      const display = getErrorDisplay(error, locale);
      const mapped: ApplicationFieldErrors = {};
      for (const field of FIELD_ORDER) {
        const message = display.fieldErrors[field];
        if (message) mapped[field] = message;
      }
      showErrors(
        mapped,
        Object.keys(mapped).length > 0 ? t("catalogAdmin.form.errorSummary") : display.description,
      );
    };

    if (application === undefined) {
      createMutation.mutate(
        { slug: values.slug, name, mark, description },
        {
          onSuccess: (created) => saved(created, "applications.toast.created"),
          onError: failed,
        },
      );
      return;
    }
    const body: UpdateApplicationBody = {};
    if (name !== application.name) body.name = name;
    if (values.slug !== application.slug) body.slug = values.slug;
    if (mark !== application.mark) body.mark = mark;
    if (description !== (application.description ?? null)) body.description = description;
    if (Object.keys(body).length === 0) {
      onClose();
      return;
    }
    updateMutation.mutate(
      { id: application.id, body },
      {
        onSuccess: (updated) => saved(updated, "applications.toast.updated"),
        onError: failed,
      },
    );
  };

  return (
    <FormDialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={t(
        application === undefined ? "applications.form.createTitle" : "applications.form.editTitle",
      )}
    >
      <form
        noValidate
        className="col gap-ui-16"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextField
          id="application-form-name"
          label={t("applications.form.name")}
          placeholder={t("applications.form.namePlaceholder")}
          hint={t("applications.form.nameHint")}
          error={fieldErrors.name}
          maxLength={120}
          value={values.name}
          onChange={(event) => change("name", event.target.value)}
        />
        <TextField
          id="application-form-slug"
          label={t("applications.form.slug")}
          hint={t("applications.form.slugHint")}
          error={fieldErrors.slug}
          maxLength={64}
          value={values.slug}
          onChange={(event) => change("slug", event.target.value)}
        />
        <SelectField
          id="application-form-mark"
          label={t("applications.form.mark")}
          hint={t("applications.form.markHint")}
          error={fieldErrors.mark}
          options={[
            { value: AUTOMATIC_MARK, label: t("applications.form.markAuto") },
            ...Array.from({ length: APPLICATION_MARK_COUNT }, (_, index) => ({
              value: String(index),
              label: t("applications.form.markOption", { number: index + 1 }),
            })),
          ]}
          value={values.mark}
          onValueChange={(value) => change("mark", value)}
        />
        <TextAreaField
          id="application-form-description"
          label={t("applications.form.description")}
          hint={t("applications.form.descriptionHint")}
          error={fieldErrors.description}
          maxLength={1000}
          value={values.description}
          onChange={(event) => change("description", event.target.value)}
        />
        {formError ? (
          <p className="hint err-tx" role="alert">
            {formError}
          </p>
        ) : null}
        <div className="dialog-actions">
          <Button variant="secondary" size="md" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="md"
            busy={busy}
            busyLabel={t("common.sending")}
          >
            {t("common.save")}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
