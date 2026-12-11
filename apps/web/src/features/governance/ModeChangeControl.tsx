import type { ReconcileMode } from "@dopusk/contract";
import { Banner, Button, FormDialog, PillGroup } from "@dopusk/ui";
import { useState } from "react";
import { useI18n } from "../../lib/i18n";
import { getModeLabel } from "../catalog-admin/CatalogAdminShared";
import { governanceErrorDisplay } from "./errors";

export function ModeChangeControl({
  value,
  modes,
  label,
  disabled,
  enforceDescription,
  onSave,
}: {
  value: ReconcileMode;
  modes: readonly ReconcileMode[];
  label: string;
  disabled: boolean;
  enforceDescription?: string;
  onSave: (value: ReconcileMode) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(selected);
      setOpen(false);
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset className="col gap-ui-8 border-0 m-0 p-0">
      <legend className="lab">{label}</legend>
      <span>{getModeLabel(value, t)}</span>
      <div>
        <Button
          type="button"
          variant="secondary"
          disabled={disabled}
          onClick={() => {
            setSelected(value);
            setError(null);
            setOpen(true);
          }}
        >
          {t("governance.mode.change")}
        </Button>
      </div>
      {disabled ? <span className="hint">{t("governance.pending.saveOtherChanges")}</span> : null}
      <FormDialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
        title={t("governance.mode.change")}
      >
        <form
          className="col gap-ui-16"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void save();
          }}
        >
          <fieldset disabled={busy} className="border-0 m-0 p-0">
            <PillGroup
              label={label}
              value={selected}
              options={modes.map((mode) => ({ value: mode, label: getModeLabel(mode, t) }))}
              onValueChange={setSelected}
            />
          </fieldset>
          {selected === "enforce" ? (
            <span className="hint">{enforceDescription ?? t("catalogAdmin.form.enforceHint")}</span>
          ) : null}
          {error ? (
            <Banner tone="err">{governanceErrorDisplay(error, locale).description}</Banner>
          ) : null}
          <div className="dialog-actions">
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" busy={busy} disabled={selected === value}>
              {t("common.save")}
            </Button>
          </div>
        </form>
      </FormDialog>
    </fieldset>
  );
}
