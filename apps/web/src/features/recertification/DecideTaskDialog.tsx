import { MAX_RECERTIFICATION_NOTE_LENGTH, type RecertificationItem } from "@dopusk/contract";
import { ConfirmDialog, TextField } from "@dopusk/ui";
import { useEffect, useState } from "react";
import { useI18n } from "../../lib/i18n";

export interface DecideTaskDialogProps {
  task: RecertificationItem | null;
  action: "confirm" | "revoke";
  busy: boolean;
  error?: string;
  onOpenChange: (open: boolean) => void;
  onSubmit: (task: RecertificationItem, action: "confirm" | "revoke", note?: string) => void;
}

export function DecideTaskDialog({
  task,
  action,
  busy,
  error,
  onOpenChange,
  onSubmit,
}: DecideTaskDialogProps) {
  const { t } = useI18n();
  const [note, setNote] = useState("");
  const [noteError, setNoteError] = useState<string | undefined>();

  useEffect(() => {
    if (!task) {
      setNote("");
      setNoteError(undefined);
    }
  }, [task]);

  const handleConfirm = () => {
    if (!task) return;
    const trimmed = note.trim();
    if (trimmed.length > MAX_RECERTIFICATION_NOTE_LENGTH) {
      setNoteError(t("recertification.tasks.noteErrorMax"));
      return;
    }
    setNoteError(undefined);
    onSubmit(task, action, trimmed.length > 0 ? trimmed : undefined);
  };

  const title = task
    ? t(
        action === "revoke"
          ? "recertification.tasks.revokeTitle"
          : "recertification.tasks.confirmTitle",
        { resource: task.entitlement.name },
      )
    : "";

  const description = task
    ? action === "revoke"
      ? t("recertification.tasks.revokeBody", {
          person: task.person.fullName,
          system: task.system.name,
        })
      : t("recertification.tasks.confirmBody", {
          person: task.person.fullName,
        })
    : undefined;

  return (
    <ConfirmDialog
      open={task !== null}
      onOpenChange={(open) => {
        if (!open && busy) return;
        onOpenChange(open);
      }}
      title={title}
      description={description}
      confirmLabel={t(
        action === "revoke"
          ? "recertification.tasks.revokeButton"
          : "recertification.tasks.confirmButton",
      )}
      cancelLabel={t(action === "revoke" ? "common.keep" : "common.back")}
      intent={action === "revoke" ? "destructive" : "default"}
      busy={busy}
      busyLabel={t("common.sending")}
      error={error}
      onConfirm={handleConfirm}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          handleConfirm();
        }}
      >
        <TextField
          id="recert-decide-note"
          label={t("recertification.tasks.noteLabel")}
          placeholder={t("recertification.tasks.notePlaceholder")}
          hint={t("recertification.tasks.noteHint")}
          error={noteError}
          maxLength={MAX_RECERTIFICATION_NOTE_LENGTH}
          value={note}
          disabled={busy}
          onChange={(event) => {
            setNote(event.target.value);
            if (noteError) setNoteError(undefined);
          }}
        />
      </form>
    </ConfirmDialog>
  );
}
