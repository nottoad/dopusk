import type { MeResponse, PersonCard } from "@dopusk/contract";
import { Button } from "@dopusk/ui";
import { useI18n } from "../../../lib/i18n";
import { isLastAdminTarget } from "../../offboarding";

export interface PersonAdminActionsProps {
  card: PersonCard;
  me: MeResponse | undefined;
  isOwnPage: boolean;
  onEditClick: () => void;
  onMergeClick: () => void;
  onReactivateClick: () => void;
  onOffboardClick: () => void;
  onOpenOffboardingTab: () => void;
  showProgressShortcut: boolean;
}

export function PersonAdminActions({
  card,
  me,
  isOwnPage,
  onEditClick,
  onMergeClick,
  onReactivateClick,
  onOffboardClick,
  onOpenOffboardingTab,
  showProgressShortcut,
}: PersonAdminActionsProps) {
  const { t } = useI18n();
  const isAdmin = me?.role === "admin";
  if (!isAdmin || card.person.mergedInto) return null;

  const editButton = (
    <Button variant="secondary" size="sm" onClick={onEditClick}>
      {t("people.admin.edit.action")}
    </Button>
  );

  if (card.person.status === "disabled") {
    return (
      <>
        {editButton}
        {!isOwnPage ? (
          <Button variant="secondary" size="sm" onClick={onReactivateClick}>
            {t("people.admin.reactivate.action")}
          </Button>
        ) : null}
        {card.offboarding && showProgressShortcut ? (
          <Button variant="secondary" size="sm" onClick={onOpenOffboardingTab}>
            {t("offboarding.action.openProgress")}
          </Button>
        ) : null}
      </>
    );
  }

  if (card.offboarding) {
    return (
      <>
        {editButton}
        {showProgressShortcut ? (
          <Button variant="secondary" size="sm" onClick={onOpenOffboardingTab}>
            {t("offboarding.action.openProgress")}
          </Button>
        ) : null}
      </>
    );
  }

  if (isOwnPage) {
    return editButton;
  }

  if (card.offboardingPlan) {
    return editButton;
  }

  if (isLastAdminTarget(card, me)) {
    return (
      <>
        {editButton}
        <span className="sm mu">{t("reason.auth.last_admin")}</span>
      </>
    );
  }

  if (card.person.kind === "service") {
    return (
      <>
        {editButton}
        {!card.person.owner ? (
          <Button variant="secondary" size="sm" onClick={onMergeClick}>
            {t("people.admin.merge.action")}
          </Button>
        ) : null}
      </>
    );
  }

  return (
    <>
      {editButton}
      <Button variant="secondary" size="sm" onClick={onMergeClick}>
        {t("people.admin.merge.action")}
      </Button>
      <Button variant="danger" size="sm" onClick={onOffboardClick}>
        {t("offboarding.action.start")}
      </Button>
    </>
  );
}
