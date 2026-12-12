import type { AdminBundle, AdminCatalogItem } from "@dopusk/contract";
import {
  Button,
  Checkbox,
  FormDialog,
  SearchIcon,
  SelectField,
  SystemMark,
  Tag,
  TextAreaField,
  TextField,
  useToast,
  XIcon,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminCatalogQueryOptions,
  bundleKeys,
  catalogDetailQueryOptions,
  catalogKeys,
  createBundleMutationOptions,
  updateBundleMutationOptions,
} from "../../services";
import { CatalogDetailsField } from "../catalog-admin/CatalogDetailsField";
import { accessLevelLabel } from "../request-form/accessLevel";

interface DraftComponent {
  entitlementId: number;
  name: string;
  code: string;
  system: AdminCatalogItem["system"];
  requestable: boolean;
  level?: string;
}

const CODE_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function ComponentLevelRow({
  item,
  onChangeLevel,
  onRemove,
}: {
  item: DraftComponent;
  onChangeLevel: (entitlementId: number, level: string | undefined) => void;
  onRemove: (entitlementId: number) => void;
}) {
  const { t } = useI18n();
  const detailQuery = useQuery(catalogDetailQueryOptions(item.entitlementId));
  const levels = detailQuery.data?.levels;
  const defaultLevel = detailQuery.data?.defaultLevel;

  useEffect(() => {
    if (levels && levels.length > 0 && item.level === undefined) {
      onChangeLevel(item.entitlementId, defaultLevel ?? levels[0]);
    }
  }, [levels, defaultLevel, item.entitlementId, item.level, onChangeLevel]);

  return (
    <div className="bundle-picker-row">
      <div className="bundle-picker-info">
        <SystemMark
          name={item.system.name}
          code={item.system.code}
          mark={item.system.mark}
          iconAt={item.system.iconAt}
          size={24}
        />
        <span className="sm b">{item.name}</span>
        <span className="sm mu">{item.system.name}</span>
        {!item.requestable ? <Tag>{t("bundles.form.hiddenMarker")}</Tag> : null}
      </div>

      <div className="bundle-picker-controls">
        {levels && levels.length > 0 ? (
          <SelectField
            label={t("bundles.form.levelLabel")}
            compact
            value={item.level ?? defaultLevel ?? levels[0] ?? ""}
            onValueChange={(next) => onChangeLevel(item.entitlementId, next)}
            options={levels.map((level) => ({
              value: level,
              label: accessLevelLabel(level, t),
            }))}
          />
        ) : null}

        <Button
          type="button"
          variant="tertiary"
          size="sm"
          iconOnly
          aria-label={t("bundles.form.removeComponentAria", { name: item.name })}
          onClick={() => onRemove(item.entitlementId)}
        >
          <XIcon />
        </Button>
      </div>
    </div>
  );
}

export interface BundleFormDialogProps {
  open: boolean;
  bundle?: AdminBundle;
  onClose: () => void;
}

export function BundleFormDialog({ open, bundle, onClose }: BundleFormDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const createMutation = useMutation(createBundleMutationOptions());
  const updateMutation = useMutation(updateBundleMutationOptions());
  const busy = createMutation.isPending || updateMutation.isPending;

  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [details, setDetails] = useState("");
  const [isRequestable, setIsRequestable] = useState(true);
  const [components, setComponents] = useState<DraftComponent[]>([]);
  const [componentQuery, setComponentQuery] = useState("");

  const [codeError, setCodeError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [componentsError, setComponentsError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setCode(bundle?.code ?? "");
    setName(bundle?.name ?? "");
    setDescription(bundle?.description ?? "");
    setDetails(bundle?.details ?? "");
    setIsRequestable(bundle?.isRequestable ?? true);
    setComponents(
      (bundle?.components ?? []).map((component) => ({
        entitlementId: component.entitlement.id,
        name: component.entitlement.name,
        code: component.entitlement.code,
        system: component.entitlement.system,
        requestable: true,
        level: component.level,
      })),
    );
    setComponentQuery("");
    setCodeError(null);
    setNameError(null);
    setDetailsError(null);
    setComponentsError(null);
    setFormError(null);
  }, [open, bundle]);

  const catalogQuery = useQuery({
    ...adminCatalogQueryOptions({
      q: componentQuery.trim() || undefined,
      retired: false,
    }),
    enabled: open,
  });

  const selectedIds = useMemo(
    () => new Set(components.map((item) => item.entitlementId)),
    [components],
  );

  const availableOptions = useMemo(
    () => (catalogQuery.data?.items ?? []).filter((item) => !selectedIds.has(item.id)),
    [catalogQuery.data, selectedIds],
  );

  if (!open) return null;

  const addComponent = (item: AdminCatalogItem) => {
    setComponents((prev) => [
      ...prev,
      {
        entitlementId: item.id,
        name: item.name,
        code: item.code,
        system: item.system,
        requestable: item.isRequestable,
      },
    ]);
    setComponentsError(null);
    setFormError(null);
  };

  const changeLevel = (entitlementId: number, level: string | undefined) => {
    setComponents((prev) =>
      prev.map((item) => (item.entitlementId === entitlementId ? { ...item, level } : item)),
    );
  };

  const removeComponent = (entitlementId: number) => {
    setComponents((prev) => prev.filter((item) => item.entitlementId !== entitlementId));
  };

  const handleSubmit = () => {
    setFormError(null);
    const trimmedCode = code.trim();
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    const trimmedDetails = details.trim();

    let invalid = false;
    if (trimmedCode.length < 2 || trimmedCode.length > 64 || !CODE_RE.test(trimmedCode)) {
      setCodeError(t("bundles.form.errCode"));
      invalid = true;
    } else {
      setCodeError(null);
    }

    if (!trimmedName) {
      setNameError(t("bundles.form.errName"));
      invalid = true;
    } else {
      setNameError(null);
    }

    if (details.length > 4000) {
      setDetailsError(t("catalogAdmin.err.detailsLength"));
      invalid = true;
    } else {
      setDetailsError(null);
    }

    if (components.length === 0) {
      setComponentsError(t("bundles.form.errComponents"));
      invalid = true;
    } else {
      setComponentsError(null);
    }

    if (invalid) return;

    const payloadItems = components.map((item) => ({
      entitlementId: item.entitlementId,
      ...(item.level ? { level: item.level } : {}),
    }));

    const onSuccess = (
      saved: AdminBundle,
      key: "bundles.admin.toastCreated" | "bundles.admin.toastSaved",
    ) => {
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: bundleKeys.all }),
        queryClient.invalidateQueries({ queryKey: catalogKeys.all }),
      ]);
      onClose();
      toast.showSuccess(t(key, { name: saved.name }));
    };

    const onError = (err: unknown) => {
      if (
        err instanceof ApiError &&
        err.is("conflict") &&
        err.details?.reason === "stale_revision"
      ) {
        setFormError(t("bundles.form.conflictNote"));
        return;
      }
      setFormError(getErrorDisplay(err, locale).description);
    };

    if (bundle) {
      updateMutation.mutate(
        {
          id: bundle.id,
          body: {
            code: trimmedCode,
            name: trimmedName,
            description: trimmedDescription || null,
            details: trimmedDetails || null,
            isRequestable,
            items: payloadItems,
            revision: bundle.revision,
          },
        },
        {
          onSuccess: (saved) => onSuccess(saved, "bundles.admin.toastSaved"),
          onError,
        },
      );
    } else {
      createMutation.mutate(
        {
          code: trimmedCode,
          name: trimmedName,
          description: trimmedDescription || undefined,
          details: trimmedDetails || undefined,
          isRequestable,
          items: payloadItems,
        },
        {
          onSuccess: (saved) => onSuccess(saved, "bundles.admin.toastCreated"),
          onError,
        },
      );
    }
  };

  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={
        bundle ? t("bundles.form.editTitle", { name: bundle.name }) : t("bundles.form.createTitle")
      }
    >
      <form
        className="col gap-ui-16"
        onSubmit={(e) => {
          e.preventDefault();
          handleSubmit();
        }}
      >
        {formError ? (
          <p className="hint err-tx" role="alert">
            {formError}
          </p>
        ) : null}

        <TextField
          id="bundle-form-code"
          label={t("bundles.form.code")}
          hint={t("bundles.form.codeHint")}
          value={code}
          error={codeError ?? undefined}
          onChange={(e) => {
            setCode(e.target.value);
            if (codeError) setCodeError(null);
          }}
        />

        <TextField
          id="bundle-form-name"
          label={t("bundles.form.name")}
          value={name}
          error={nameError ?? undefined}
          onChange={(e) => {
            setName(e.target.value);
            if (nameError) setNameError(null);
          }}
        />

        <TextAreaField
          id="bundle-form-description"
          label={t("bundles.form.description")}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
        />

        <CatalogDetailsField
          id="bundle-form-details"
          value={details}
          error={detailsError ?? undefined}
          onChange={(next) => {
            setDetails(next);
            if (detailsError) setDetailsError(null);
          }}
          onBlur={() => {}}
        />

        <Checkbox
          id="bundle-form-requestable"
          label={t("bundles.form.requestable")}
          checked={isRequestable}
          onCheckedChange={setIsRequestable}
        />

        <div className="col gap-ui-8">
          <span className="lab">{t("bundles.form.componentsLabel")}</span>
          <p className="hint">{t("bundles.form.componentsHint")}</p>

          <div className="fld c fld-filter">
            <SearchIcon />
            <input
              type="search"
              value={componentQuery}
              aria-label={t("bundles.form.addComponentPlaceholder")}
              placeholder={t("bundles.form.addComponentPlaceholder")}
              onChange={(e) => setComponentQuery(e.target.value)}
            />
          </div>

          {availableOptions.length > 0 ? (
            <div className="bundle-picker-results" role="listbox">
              {availableOptions.slice(0, 12).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="bundle-picker-option"
                  onClick={() => addComponent(item)}
                >
                  <span className="row gap-ui-8 min-w-0">
                    <SystemMark
                      name={item.system.name}
                      code={item.system.code}
                      mark={item.system.mark}
                      iconAt={item.system.iconAt}
                      size={24}
                    />
                    <span className="cut">{item.name}</span>
                    <span className="sm mu">{item.system.name}</span>
                  </span>
                  {!item.isRequestable ? <Tag>{t("bundles.form.hiddenMarker")}</Tag> : null}
                </button>
              ))}
            </div>
          ) : componentQuery.trim() ? (
            <p className="hint">{t("bundles.form.noMatches")}</p>
          ) : null}

          {components.length > 0 ? (
            <div className="bundle-picker-list">
              {components.map((item) => (
                <ComponentLevelRow
                  key={item.entitlementId}
                  item={item}
                  onChangeLevel={changeLevel}
                  onRemove={removeComponent}
                />
              ))}
            </div>
          ) : null}

          {componentsError ? (
            <p className="hint err-tx" role="alert">
              {componentsError}
            </p>
          ) : null}
        </div>

        <div className="dialog-actions">
          <Button type="button" variant="secondary" size="md" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="md"
            busy={busy}
            busyLabel={t("bundles.form.saving")}
          >
            {bundle ? t("bundles.form.save") : t("bundles.form.create")}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
