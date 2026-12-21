import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { type ComponentProps, type ReactNode, useRef } from "react";
import { Button } from "./Button";

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children?: ReactNode;
  size?: "default" | "wide";
  confirmLabel: string;
  cancelLabel: string;
  intent?: "destructive" | "default";
  busy?: boolean;
  busyLabel?: string;
  confirmDisabled?: boolean;
  hideCancel?: boolean;
  error?: string;
  onConfirm?: () => void;
  formId?: string;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  size = "default",
  confirmLabel,
  cancelLabel,
  intent = "default",
  busy = false,
  busyLabel,
  confirmDisabled = false,
  hideCancel = false,
  error,
  onConfirm,
  formId,
}: ConfirmDialogProps) {
  const safeCancelRef = useRef<HTMLButtonElement | null>(null);
  const popupClassName = size === "wide" ? "dialog-popup wide" : "dialog-popup";

  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="dialog-backdrop" />
        <AlertDialog.Popup
          className={popupClassName}
          initialFocus={hideCancel ? undefined : safeCancelRef}
        >
          <AlertDialog.Title className="dialog-title">{title}</AlertDialog.Title>
          {description ? (
            <AlertDialog.Description className="dialog-desc">{description}</AlertDialog.Description>
          ) : null}
          {children ?? null}
          {error ? (
            <p className="hint err-tx" role="alert">
              {error}
            </p>
          ) : null}
          <div className="dialog-actions">
            {hideCancel ? null : (
              <AlertDialog.Close
                ref={safeCancelRef}
                render={<Button variant="secondary" size="md" disabled={busy} />}
              >
                {cancelLabel}
              </AlertDialog.Close>
            )}
            <Button
              type={formId ? "submit" : "button"}
              form={formId}
              variant={intent === "destructive" ? "dangerFilled" : "primary"}
              size="md"
              disabled={confirmDisabled}
              busy={busy}
              busyLabel={busyLabel}
              onClick={formId ? undefined : onConfirm}
            >
              {confirmLabel}
            </Button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

export interface FormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  popupClassName?: string;
  initialFocus?: ComponentProps<typeof BaseDialog.Popup>["initialFocus"];
  finalFocus?: ComponentProps<typeof BaseDialog.Popup>["finalFocus"];
}

export function FormDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  popupClassName,
  initialFocus,
  finalFocus,
}: FormDialogProps) {
  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="dialog-backdrop" />
        <BaseDialog.Popup
          className={popupClassName ?? "dialog-popup"}
          initialFocus={initialFocus}
          finalFocus={finalFocus}
        >
          <BaseDialog.Title className="dialog-title">{title}</BaseDialog.Title>
          {description ? (
            <BaseDialog.Description className="dialog-desc">{description}</BaseDialog.Description>
          ) : null}
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
