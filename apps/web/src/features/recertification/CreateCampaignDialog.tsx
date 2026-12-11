import {
  type AdminCatalogItem,
  type CreateRecertificationCampaignBody,
  MAX_RECERTIFICATION_TITLE_LENGTH,
  type RecertificationScopeKind,
} from "@dopusk/contract";
import { formatUnitDays } from "@dopusk/i18n";
import {
  Button,
  DateField,
  FormDialog,
  PillGroup,
  SelectField,
  TextField,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminCatalogQueryOptions,
  adminSystemsQueryOptions,
  createRecertificationCampaignMutationOptions,
  recertificationKeys,
} from "../../services";
import { useInfiniteList } from "../lists/useInfiniteList";

export interface CreateCampaignDialogProps {
  defaultDueDays: number;
  onClose: () => void;
}

type FieldKey = "title" | "systemId" | "entitlementId" | "dueAt";
type FieldErrors = Partial<Record<FieldKey, string>>;

const FIELD_ORDER: readonly FieldKey[] = ["title", "systemId", "entitlementId", "dueAt"];

function toEndOfDayIso(dateStr: string): string {
  return `${dateStr}T23:59:59.000Z`;
}

function todayUtcDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

export function CreateCampaignDialog({ defaultDueDays, onClose }: CreateCampaignDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const createMutation = useMutation(createRecertificationCampaignMutationOptions());

  const [title, setTitle] = useState("");
  const [scopeKind, setScopeKind] = useState<RecertificationScopeKind>("all");
  const [systemId, setSystemId] = useState("");
  const [entitlementId, setEntitlementId] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  const systemsQuery = useQuery({
    ...adminSystemsQueryOptions(),
    enabled: scopeKind === "system",
  });

  const { items: catalogItems } = useInfiniteList({
    getOptions: (cursor) => adminCatalogQueryOptions({ retired: false, cursor }),
    getItemKey: (item: AdminCatalogItem) => item.id,
    enabled: scopeKind === "entitlement",
    loadAll: true,
  });

  const systemOptions = [
    { value: "", label: t("recertification.admin.form.systemPlaceholder") },
    ...(systemsQuery.data?.items ?? [])
      .filter((sys): sys is typeof sys & { id: number } => typeof sys.id === "number")
      .map((sys) => ({ value: String(sys.id), label: sys.name })),
  ];

  const entitlementOptions = [
    { value: "", label: t("recertification.admin.form.entitlementPlaceholder") },
    ...catalogItems.map((item) => ({
      value: String(item.id),
      label: `${item.name} · ${item.system.name}`,
    })),
  ];

  const clearError = (field: FieldKey) => {
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev));
    setFormError(null);
  };

  const showErrors = (errors: FieldErrors, summary: string) => {
    setFieldErrors(errors);
    setFormError(summary);
    const first = FIELD_ORDER.find((key) => errors[key]);
    if (first) {
      document.getElementById(`recert-create-${first}`)?.focus();
    }
  };

  const handleSubmit = () => {
    const errors: FieldErrors = {};
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      errors.title = t("recertification.admin.form.errorTitleRequired");
    } else if (trimmedTitle.length > MAX_RECERTIFICATION_TITLE_LENGTH) {
      errors.title = t("recertification.admin.form.errorTitleMax");
    }

    if (scopeKind === "system" && !systemId) {
      errors.systemId = t("recertification.admin.form.errorSystemRequired");
    }
    if (scopeKind === "entitlement" && !entitlementId) {
      errors.entitlementId = t("recertification.admin.form.errorEntitlementRequired");
    }

    let dueAt: string | undefined;
    if (dueDate) {
      const iso = toEndOfDayIso(dueDate);
      const parsedMs = Date.parse(iso);
      if (!Number.isFinite(parsedMs) || parsedMs <= Date.now()) {
        errors.dueAt = t("recertification.admin.form.errorDuePast");
      } else {
        dueAt = iso;
      }
    }

    if (Object.keys(errors).length > 0) {
      showErrors(errors, t("recertification.admin.form.errorSummary"));
      return;
    }

    const scope: CreateRecertificationCampaignBody["scope"] =
      scopeKind === "system"
        ? { kind: "system", systemId: Number(systemId) }
        : scopeKind === "entitlement"
          ? { kind: "entitlement", entitlementId: Number(entitlementId) }
          : { kind: "all" };

    const body: CreateRecertificationCampaignBody = {
      title: trimmedTitle,
      scope,
      ...(dueAt ? { dueAt } : {}),
    };

    createMutation.mutate(body, {
      onSuccess: (created) => {
        void queryClient.invalidateQueries({ queryKey: recertificationKeys.all });
        onClose();
        toast.showSuccess(t("recertification.admin.toastCreated", { title: created.title }));
      },
      onError: (error) => {
        const display = getErrorDisplay(error, locale);
        const mapped: FieldErrors = {};
        for (const field of FIELD_ORDER) {
          const message = display.fieldErrors[field];
          if (message) mapped[field] = message;
        }
        showErrors(
          mapped,
          Object.keys(mapped).length > 0
            ? t("recertification.admin.form.errorSummary")
            : display.description,
        );
      },
    });
  };

  const busy = createMutation.isPending;

  return (
    <FormDialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={t("recertification.admin.form.title")}
    >
      <form
        noValidate
        className="col gap-ui-16"
        onSubmit={(event) => {
          event.preventDefault();
          handleSubmit();
        }}
      >
        <TextField
          id="recert-create-title"
          label={t("recertification.admin.form.campaignTitle")}
          placeholder={t("recertification.admin.form.campaignTitlePlaceholder")}
          hint={t("recertification.admin.form.campaignTitleHint")}
          error={fieldErrors.title}
          maxLength={MAX_RECERTIFICATION_TITLE_LENGTH}
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
            clearError("title");
          }}
        />

        <div className="col gap-ui-4">
          <span className="lab">{t("recertification.admin.form.scope")}</span>
          <PillGroup<RecertificationScopeKind>
            label={t("recertification.admin.form.scope")}
            value={scopeKind}
            onValueChange={(next) => {
              setScopeKind(next);
              clearError("systemId");
              clearError("entitlementId");
            }}
            options={[
              { value: "all", label: t("recertification.admin.scopeAll") },
              { value: "system", label: t("recertification.admin.scopeSystem") },
              { value: "entitlement", label: t("recertification.admin.scopeEntitlement") },
            ]}
          />
        </div>

        {scopeKind === "system" ? (
          <SelectField
            id="recert-create-systemId"
            label={t("recertification.admin.form.system")}
            error={fieldErrors.systemId}
            options={systemOptions}
            value={systemId}
            onValueChange={(value) => {
              setSystemId(value);
              clearError("systemId");
            }}
          />
        ) : null}

        {scopeKind === "entitlement" ? (
          <SelectField
            id="recert-create-entitlementId"
            label={t("recertification.admin.form.entitlement")}
            error={fieldErrors.entitlementId}
            options={entitlementOptions}
            value={entitlementId}
            onValueChange={(value) => {
              setEntitlementId(value);
              clearError("entitlementId");
            }}
          />
        ) : null}

        <DateField
          id="recert-create-dueAt"
          label={t("recertification.admin.form.dueAt")}
          hint={t("recertification.admin.form.dueAtHint", {
            days: formatUnitDays(defaultDueDays, locale),
          })}
          min={todayUtcDateStr()}
          error={fieldErrors.dueAt}
          value={dueDate}
          onChange={(event) => {
            setDueDate(event.target.value);
            clearError("dueAt");
          }}
        />

        {formError ? (
          <p className="hint err-tx" role="alert">
            {formError}
          </p>
        ) : null}

        <div className="dialog-actions">
          <Button type="button" variant="secondary" size="md" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="md"
            busy={busy}
            busyLabel={t("common.sending")}
          >
            {t("recertification.admin.form.submit")}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
