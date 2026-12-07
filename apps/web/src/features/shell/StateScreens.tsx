import { formatTime } from "@dopusk/i18n";
import { Banner, Button, EmptyState, Panel } from "@dopusk/ui";
import { Link } from "@tanstack/react-router";
import { useI18n } from "../../lib/i18n";
import type { RequiredRouteAccess } from "./navigation";

export interface NoAccessStateProps {
  requiredAccess?: RequiredRouteAccess;
  description?: string;
}

export function NoAccessState({ requiredAccess = "admin", description }: NoAccessStateProps) {
  const { t } = useI18n();
  const body =
    description ??
    (requiredAccess === "owner_or_admin"
      ? t("state.noAccessApprovals")
      : t("state.noAccessSection"));

  return (
    <Panel>
      <EmptyState
        art="forbidden"
        title={t("state.noAccessTitle")}
        description={body}
        action={
          <Link to="/access" className="btn s">
            {t("state.goToMyAccess")}
          </Link>
        }
      />
    </Panel>
  );
}

export function NotFoundState() {
  const { t } = useI18n();

  return (
    <Panel>
      <EmptyState
        art="notfound"
        title={t("state.notFoundTitle")}
        description={t("state.notFoundBody")}
        action={
          <Link to="/access" className="btn s">
            {t("state.goToMyAccess")}
          </Link>
        }
      />
    </Panel>
  );
}

export interface BlockErrorStateProps {
  title?: string;
  description?: string;
  onRetry?: () => void;
}

export function BlockErrorState({ title, description, onRetry }: BlockErrorStateProps) {
  const { t } = useI18n();

  return (
    <EmptyState
      variant="inline"
      title={title ?? t("state.loadErrorTitle")}
      description={description ?? t("state.loadErrorBody")}
      action={
        onRetry ? (
          <Button variant="secondary" size="sm" onClick={onRetry}>
            {t("common.retry")}
          </Button>
        ) : undefined
      }
    />
  );
}

export interface LostConnectionBannerProps {
  lastDataAt: Date | number | string;
  onRetry?: () => void;
}

export function LostConnectionBanner({ lastDataAt, onRetry }: LostConnectionBannerProps) {
  const { t, locale } = useI18n();
  const timeText = formatTime(lastDataAt, locale);

  return (
    <Banner
      tone="err"
      action={
        onRetry ? (
          <Button variant="tertiary" size="sm" onClick={onRetry}>
            {t("common.retry")}
          </Button>
        ) : undefined
      }
    >
      {t("shell.lostConnection", { time: timeText })}
    </Banner>
  );
}

export function AdminCountBanner() {
  const { t } = useI18n();

  return (
    <Banner
      tone="warn"
      action={
        <Link to={"/admin/users" as "/"} className="btn t">
          {t("shell.onlyOneAdminAction")}
        </Link>
      }
    >
      {t("shell.onlyOneAdmin")}
    </Banner>
  );
}
