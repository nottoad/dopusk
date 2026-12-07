import type { AdminUser } from "@dopusk/contract";
import { formatDate } from "@dopusk/i18n";
import {
  Avatar,
  Button,
  EmptyState,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SkeletonRows,
  useToast,
} from "@dopusk/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminSettingsQueryOptions,
  adminSystemsQueryOptions,
  adminUsersQueryOptions,
  meQueryOptions,
  setupKeys,
  setupStateQueryOptions,
} from "../../services";
import { BlockErrorState } from "../shell/StateScreens";
import { type AdminRoleChange, ProtectedAccountsNote } from "../users-roles/ProtectedAccountsNote";
import { GrantAdminDialog, RevokeAdminDialog } from "../users-roles/UserRoleDialogs";
import { HelpPanel, StepActions, StepFrame } from "./SetupLayout";
import { SetupOwnerRow } from "./SetupOwnerRow";

const CANDIDATES_SHOWN = 5;

function AdminRow({ user, action }: { user: AdminUser; action?: ReactNode }) {
  const { t, locale } = useI18n();
  const login = user.person?.login ?? user.email;
  return (
    <div className="li setup-row">
      <Avatar seed={login} size={32} />
      <div className="setup-facts col gap-ui-4">
        <span className="b cut" title={user.name}>
          {user.name}
        </span>
        <span className="sm mu mono" title={login}>
          {login}
          {user.role !== "admin" ? (
            <>
              {" · "}
              {user.lastSignInAt
                ? t("setup.people.signedIn", {
                    date: formatDate(user.lastSignInAt, locale, "short"),
                  })
                : t("setup.people.neverSignedIn")}
            </>
          ) : null}
        </span>
      </div>
      {action}
    </div>
  );
}

function AdminsPanel({ onRoleChange }: { onRoleChange: (change: AdminRoleChange) => void }) {
  const { t, locale } = useI18n();
  const meQuery = useQuery(meQueryOptions());
  const settingsQuery = useQuery(adminSettingsQueryOptions());
  const toast = useToast();
  const queryClient = useQueryClient();
  const [queryText, setQueryText] = useState("");
  const [debounced, setDebounced] = useState("");
  const [grantTarget, setGrantTarget] = useState<AdminUser | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<AdminUser | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(queryText.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [queryText]);

  const adminsQuery = useQuery(adminUsersQueryOptions({ role: "admin" }));
  const everyoneQuery = useQuery(adminUsersQueryOptions({}));
  const searching = debounced.length >= 2;
  const searchQuery = useQuery({
    ...adminUsersQueryOptions({ q: debounced }),
    enabled: searching,
  });

  const admins = adminsQuery.data?.items ?? [];
  const others = (everyoneQuery.data?.items ?? []).filter(
    (user) => user.role !== "admin" && !user.banned,
  );
  const nobodyElse =
    everyoneQuery.isSuccess && others.length === 0 && !everyoneQuery.data.nextCursor;
  const candidates = searching
    ? (searchQuery.data?.items ?? []).filter((user) => user.role !== "admin" && !user.banned)
    : others.slice(0, CANDIDATES_SHOWN);

  const settings = settingsQuery.data?.settings.registration;
  const rule = (() => {
    if (!settings || settings.mode === "closed") return t("setup.people.ruleClosed");
    if (settings.mode === "open") return t("setup.people.ruleOpen");
    return t("setup.people.ruleDomain", {
      domains: settings.allowedDomains.map((domain) => `@${domain}`).join(", "),
    });
  })();

  const copyLink = () => {
    void navigator.clipboard
      ?.writeText(window.location.origin)
      .then(() => toast.showSuccess(t("setup.people.linkCopied")));
  };

  const ownPersonId = meQuery.data?.person.id;

  const handleRoleChanged = (change: AdminRoleChange) => {
    void queryClient.invalidateQueries({ queryKey: setupKeys.all });
    onRoleChange(change);
  };

  return (
    <Panel>
      <PanelHeader
        title={t("setup.people.adminsTitle")}
        subtitle={t("setup.people.adminsSubtitle")}
      />
      <PanelBody>
        {adminsQuery.isLoading ? (
          <SkeletonRows rows={2} />
        ) : adminsQuery.isError && !adminsQuery.data ? (
          <BlockErrorState
            description={getErrorDisplay(adminsQuery.error, locale).description}
            onRetry={() => void adminsQuery.refetch()}
          />
        ) : (
          admins.map((user) => (
            <AdminRow
              key={user.id}
              user={user}
              action={
                user.person?.id !== ownPersonId ? (
                  <Button variant="tertiary" size="sm" onClick={() => setRevokeTarget(user)}>
                    {t("users.action.removeRole")}
                  </Button>
                ) : undefined
              }
            />
          ))
        )}
        {nobodyElse ? (
          <div className="li setup-row">
            <div className="setup-facts col gap-ui-8">
              <span>{t("setup.people.inviteText", { rule })}</span>
              <span className="sm mu mono">{window.location.origin}</span>
            </div>
            <Button variant="secondary" size="sm" onClick={copyLink}>
              {t("setup.people.copyLink")}
            </Button>
          </div>
        ) : (
          <>
            <div className="li">
              <div className="fld c w-full">
                <input
                  type="search"
                  value={queryText}
                  aria-label={t("setup.people.searchLabel")}
                  placeholder={t("users.searchPlaceholder")}
                  onChange={(e) => setQueryText(e.target.value)}
                />
              </div>
            </div>
            {everyoneQuery.isLoading || (searching && searchQuery.isLoading) ? (
              <SkeletonRows rows={2} />
            ) : candidates.length === 0 ? (
              <EmptyState
                art="search"
                title={t("kit.state.searchTitle")}
                description={t("kit.state.searchBody")}
              />
            ) : (
              candidates.map((user) => (
                <AdminRow
                  key={user.id}
                  user={user}
                  action={
                    <Button variant="secondary" size="sm" onClick={() => setGrantTarget(user)}>
                      {t("users.action.makeAdmin")}
                    </Button>
                  }
                />
              ))
            )}
          </>
        )}
      </PanelBody>
      <PanelFooter note={t("setup.people.searchHint")} />

      <GrantAdminDialog
        user={grantTarget}
        onOpenChange={(open) => {
          if (!open) setGrantTarget(null);
        }}
        onChanged={(user) => handleRoleChanged({ kind: "granted", name: user.name })}
      />
      <RevokeAdminDialog
        user={revokeTarget}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
        onChanged={(user) => handleRoleChanged({ kind: "revoked", name: user.name })}
      />
    </Panel>
  );
}

function OwnersPanel() {
  const { t, locale } = useI18n();
  const systemsQuery = useQuery(adminSystemsQueryOptions());
  const setupQuery = useQuery(setupStateQueryOptions());
  const systems = systemsQuery.data?.items ?? [];
  const withoutOwners = setupQuery.data?.catalog.withoutOwners;

  return (
    <Panel>
      <PanelHeader
        title={t("setup.people.ownersTitle")}
        subtitle={t("setup.people.ownersSubtitle")}
      />
      <PanelBody>
        {systemsQuery.isLoading ? (
          <SkeletonRows rows={2} />
        ) : systemsQuery.isError && !systemsQuery.data ? (
          <BlockErrorState
            description={getErrorDisplay(systemsQuery.error, locale).description}
            onRetry={() => void systemsQuery.refetch()}
          />
        ) : systems.length === 0 ? (
          <EmptyState
            art="empty"
            title={t("setup.import.emptyTitle")}
            description={t("setup.import.emptyBody")}
          />
        ) : (
          systems.map((system) => <SetupOwnerRow key={system.code} system={system} />)
        )}
      </PanelBody>
      {withoutOwners !== undefined ? (
        <PanelFooter
          note={
            <>
              {t("setup.people.withoutOwners", { count: withoutOwners })} ·{" "}
              <Link to="/catalog" search={{ tab: "manage", noOwners: true }}>
                {t("nav.catalogAdmin")}
              </Link>
            </>
          }
        />
      ) : null}
    </Panel>
  );
}

export interface SetupPeopleStepProps {
  onNext: () => void;
  onBack: () => void;
  open: boolean;
}

export function SetupPeopleStep({ onNext, onBack, open }: SetupPeopleStepProps) {
  const { t } = useI18n();
  const [roleChange, setRoleChange] = useState<AdminRoleChange | null>(null);

  return (
    <StepFrame
      help={
        <HelpPanel title={t("setup.people.helpTitle")}>
          <p>{t("setup.people.helpApprove")}</p>
          <p>{t("setup.people.helpRole")}</p>
        </HelpPanel>
      }
      actions={
        <StepActions
          primary={{ label: t("setup.continue"), onClick: onNext }}
          onBack={onBack}
          hint={open ? t("setup.notDoneHint") : undefined}
        />
      }
    >
      <AdminsPanel onRoleChange={setRoleChange} />
      <ProtectedAccountsNote change={roleChange} />
      <OwnersPanel />
    </StepFrame>
  );
}
