import type { Locale, MeResponse, Theme } from "@dopusk/contract";
import { SUPPORTED_LOCALES } from "@dopusk/i18n";
import { loadLocale } from "@dopusk/i18n/client";
import {
  Avatar,
  Button,
  CheckIcon,
  CheckSquareIcon,
  CountBadge,
  FileTextIcon,
  GitCompareIcon,
  GlobeIcon,
  GridIcon,
  InboxIcon,
  KeyIcon,
  LogOutIcon,
  MenuIcon,
  MoonIcon,
  PillGroup,
  PopoverMenu,
  type PopoverMenuItem,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  SignMark,
  Skeleton,
  SkeletonRows,
  SunIcon,
  UserCogIcon,
  UserPlusIcon,
  UsersIcon,
  useTheme,
  useToast,
  Wordmark,
  XIcon,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouter, useRouterState } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { LANGUAGE_NAME_KEY } from "../../lib/language";
import { createProfilePreference, type ProfilePreference } from "../../lib/profilePreference";
import { catalogListQueryOptions } from "../../services/catalog";
import {
  meKeys,
  meQueryOptions,
  signOutMutationOptions,
  updateLocaleMutationOptions,
} from "../../services/me";
import { peopleListQueryOptions } from "../../services/people";
import { recertificationTasksQueryOptions } from "../../services/recertification";
import { approvalsListQueryOptions } from "../../services/requests";
import { myServiceIdentitiesQueryOptions } from "../../services/serviceIdentities";
import { adminSettingsQueryOptions, useEffectiveSettings } from "../../services/settings";
import { setupStateQueryOptions } from "../../services/setup";
import { useRequestDraftCount } from "../catalog/draftStore";
import { DemoBanner } from "../demo/DemoBanner";
import { canLinkToEntity } from "../links";
import {
  canAccessRoute,
  getNavGroups,
  getRequiredRouteAccess,
  getRoleLabelKey,
  isNavItemActive,
  isOwnerOrAdmin,
  type NavIconName,
} from "./navigation";
import { AdminCountBanner, BlockErrorState, NoAccessState } from "./StateScreens";

// A plain import, not a lazy component: a failed load stays out of rendering and can be retried.
// The overlays show texts past the core catalog, so they arrive together with the full one.
const loadOverlays = async (locale: Locale) => {
  const [module] = await Promise.all([import("./AppShellOverlays"), loadLocale(locale, "all")]);
  return module;
};

function renderNavIcon(name: NavIconName) {
  switch (name) {
    case "home":
      return <SignMark size={16} />;
    case "key":
      return <KeyIcon />;
    case "catalog":
      return <GridIcon />;
    case "requests":
      return <InboxIcon />;
    case "people":
      return <UsersIcon />;
    case "approvals":
      return <CheckSquareIcon />;
    case "recertification":
      return <CheckSquareIcon />;
    case "onboarding":
      return <UserPlusIcon />;
    case "reconciliation":
      return <GitCompareIcon />;
    case "audit":
      return <FileTextIcon />;
    case "users":
      return <UserCogIcon />;
    case "systems":
      return <ServerIcon />;
    case "settings":
      return <SettingsIcon />;
    case "setup":
      return <CheckIcon />;
  }
}

function BrandWordmark({ productName }: { productName: string }) {
  const { t } = useI18n();
  const isDefault = productName.toLowerCase() === "dopusk";

  return (
    <Link to="/" className={isDefault ? "brand" : "brand custom"} aria-label={t("app.nav.home")}>
      {isDefault ? (
        <Wordmark height={24} decorative />
      ) : (
        <>
          <SignMark size={20} />
          <span>{productName}</span>
        </>
      )}
    </Link>
  );
}

interface SearchResultsProps {
  query: string;
  me?: MeResponse;
  currentPathname: string;
  onSelect: () => void;
}

function SearchResults({ query, me, currentPathname, onSelect }: SearchResultsProps) {
  const { t } = useI18n();
  const { data: settings } = useEffectiveSettings();
  const trimmed = query.trim();
  const enabled = trimmed.length >= 2;

  const peopleQuery = useQuery({
    ...peopleListQueryOptions({ q: trimmed, limit: 5 }),
    enabled,
  });
  const catalogQuery = useQuery({
    ...catalogListQueryOptions({ q: trimmed, limit: 5 }),
    enabled,
  });

  if (!enabled) {
    return null;
  }

  const people = peopleQuery.data?.items ?? [];
  const catalog = catalogQuery.data?.items ?? [];
  const isLoading = peopleQuery.isLoading || catalogQuery.isLoading;

  if (isLoading) {
    return <SkeletonRows rows={2} />;
  }

  if (people.length === 0 && catalog.length === 0) {
    return <p className="sm mu">{t("shell.searchNoResults")}</p>;
  }

  return (
    <>
      {people.length > 0 ? (
        <>
          <div className="tb-search-grp">{t("shell.searchPeople")}</div>
          {people.map((person) => {
            const href = canLinkToEntity(
              { kind: "person", id: person.id },
              { me, settings, currentPathname },
            );
            const content = (
              <>
                <Avatar seed={person.login} size={24} />
                <span className="cut" title={person.fullName}>
                  {person.fullName}
                </span>
                <span className="sm mu mono cut" title={person.login}>
                  {person.login}
                </span>
              </>
            );
            return href ? (
              <Link
                key={person.id}
                to="/people/$id"
                params={{ id: String(person.id) }}
                className="menu-item"
                onClick={onSelect}
              >
                {content}
              </Link>
            ) : (
              <span key={person.id} className="menu-item off">
                {content}
              </span>
            );
          })}
        </>
      ) : null}
      {catalog.length > 0 ? (
        <>
          <div className="tb-search-grp">{t("shell.searchCatalog")}</div>
          {catalog.map((item) => (
            <Link
              key={`c-${item.id}`}
              to="/catalog/$id"
              params={{ id: String(item.id) }}
              className="menu-item"
              onClick={onSelect}
            >
              <span className="cut" title={item.name}>
                {item.name}
              </span>
              <span className="sm mu mono cut" title={item.system.name}>
                {item.system.name}
              </span>
            </Link>
          ))}
        </>
      ) : null}
    </>
  );
}

interface LocaleSave {
  userId: number;
  locale: Locale;
  isCurrent: () => boolean;
}

export interface AppShellProps {
  productName: string;
  children: ReactNode;
}

export function AppShell({ productName, children }: AppShellProps) {
  const { locale, setLocale, t } = useI18n();
  const { setTheme } = useTheme();
  const router = useRouter();
  const toast = useToast();
  const queryClient = useQueryClient();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const activePanel = useRouterState({
    select: (state) => new URLSearchParams(state.location.searchStr).get("panel"),
  });
  const sessionsOpen = activePanel === "sessions";
  const agentCredentialsOpen = activePanel === "agent-credentials";

  const meQuery = useQuery(meQueryOptions());
  const me: MeResponse | undefined = meQuery.data;
  const effectiveSettingsQuery = useEffectiveSettings();
  const myServiceIdentitiesQuery = useQuery({
    ...myServiceIdentitiesQueryOptions(),
    enabled: Boolean(me),
  });
  const showServiceIdentities =
    effectiveSettingsQuery.data?.serviceIdentitiesEnabled === true ||
    (myServiceIdentitiesQuery.data?.items.length ?? 0) > 0;

  const canSeeApprovals = me ? isOwnerOrAdmin(me) : false;
  const approvalsQuery = useQuery({
    ...approvalsListQueryOptions(),
    enabled: canSeeApprovals,
  });

  const setupQuery = useQuery({
    ...setupStateQueryOptions(),
    enabled: me?.role === "admin",
  });
  const adminSettingsQuery = useQuery({
    ...adminSettingsQueryOptions(),
    enabled: me?.role === "admin",
  });
  const recertTasksQuery = useQuery({
    ...recertificationTasksQueryOptions({ limit: 100 }),
    enabled: canSeeApprovals,
  });
  const setupOpenSteps =
    setupQuery.data && setupQuery.data.completedAt === undefined
      ? setupQuery.data.openSteps
      : undefined;
  const recertificationEnabled = adminSettingsQuery.data?.settings.recertificationEnabled ?? false;
  const hasRecertificationTasks = Boolean(
    recertTasksQuery.data && recertTasksQuery.data.items.length > 0,
  );
  const recertificationPendingCount = useMemo(() => {
    if (!recertTasksQuery.data) return 0;
    return recertTasksQuery.data.items.filter((item) => item.status === "pending").length;
  }, [recertTasksQuery.data]);

  const approvalsCount = useMemo(() => {
    if (!approvalsQuery.data) return 0;
    return approvalsQuery.data.items.filter((item) => !item.isOwn).length;
  }, [approvalsQuery.data]);
  const cartCount = useRequestDraftCount(me?.person.id);

  const signOutMutation = useMutation(signOutMutationOptions());

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [searchValue, setSearchValue] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const { mutationFn: patchMe } = updateLocaleMutationOptions();
  const saveLocaleMutation = useMutation({
    mutationFn: async ({ userId, locale: nextLocale, isCurrent }: LocaleSave, context) => {
      // A mutation paused offline runs later, possibly after its session has ended.
      if (!isCurrent()) return undefined;
      if (!patchMe) throw new Error("Missing locale mutation function");
      try {
        const profile = await patchMe({ locale: nextLocale, expectedPersonId: userId }, context);
        if (import.meta.env.MODE === "demo" && isCurrent()) {
          queryClient.removeQueries({ type: "inactive" });
          await queryClient.invalidateQueries({ type: "active" });
        }
        return profile;
      } catch (error) {
        // The cookies now belong to another user: the choice is not theirs to save.
        if (error instanceof ApiError && error.reason === "session_user_changed") return undefined;
        throw error;
      }
    },
    meta: { isSessionCurrent: ({ isCurrent }: LocaleSave) => isCurrent() },
  });
  const saveLocale = saveLocaleMutation.mutateAsync;
  const saveThemeMutation = useMutation({
    mutationFn: async (
      { userId, value, isCurrent }: { userId: number; value: Theme; isCurrent: () => boolean },
      context,
    ) => {
      if (!isCurrent() || !patchMe) return;
      try {
        await patchMe({ theme: value, expectedPersonId: userId }, context);
      } catch (error) {
        if (!(error instanceof ApiError && error.reason === "session_user_changed")) throw error;
      }
    },
    meta: { isSessionCurrent: ({ isCurrent }: { isCurrent: () => boolean }) => isCurrent() },
  });
  const saveTheme = saveThemeMutation.mutateAsync;
  const [localeSaveFailed, setLocaleSaveFailed] = useState(false);
  const [localePreference, setLocalePreference] = useState<ProfilePreference>();
  const [themePreference, setThemePreference] = useState<ProfilePreference<Theme>>();
  const [themeMode, setThemeMode] = useState<Theme>("light");
  const [themeSaveFailed, setThemeSaveFailed] = useState(false);
  const setThemeRef = useRef(setTheme);
  setThemeRef.current = setTheme;

  useEffect(() => {
    const preference = createProfilePreference<Theme>({
      apply: (next) => {
        setThemeMode(next);
        try {
          window.localStorage.setItem("dopusk.themePreference", next);
        } catch {
          /* Storage is optional. */
        }
        setThemeRef.current(
          next === "system"
            ? window.matchMedia?.("(prefers-color-scheme: dark)").matches
              ? "dark"
              : "light"
            : next,
        );
      },
      remember: (userId, next) =>
        queryClient.setQueryData<MeResponse>(meKeys.all, (cached) =>
          cached?.person.id === userId ? { ...cached, theme: next } : cached,
        ),
      save: (userId, value, isCurrent) => saveTheme({ userId, value, isCurrent }),
      setFailed: setThemeSaveFailed,
    });
    setThemePreference(preference);
    return () => preference.end();
  }, [saveTheme, queryClient]);

  useEffect(() => {
    if (me) themePreference?.profileLoaded(me.person.id, me.theme);
  }, [me, themePreference]);
  useEffect(() => {
    if (themeMode !== "system" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const change = () => setThemeRef.current(media.matches ? "dark" : "light");
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, [themeMode]);

  // Opening again is not always enough: a deploy removes the old chunk, and WebKit remembers a
  // failed dependency until the page reloads.
  const showLoadFailure = () => {
    toast.showConflict(t("state.loadErrorTitle"), {
      label: t("app.boot.reload"),
      onClick: () => window.location.reload(),
    });
  };
  const switchLocale = (next: Locale) =>
    setLocale(next).then((change) => {
      if (change === "failed") showLoadFailure();
      return change;
    });
  const switchLocaleRef = useRef(switchLocale);
  switchLocaleRef.current = switchLocale;
  // A language the user picked and that is still loading: the profile does not override it.
  const pendingLocaleChoiceRef = useRef<Locale | undefined>(undefined);

  useEffect(() => {
    const preference = createProfilePreference({
      apply: (next) => {
        if (pendingLocaleChoiceRef.current === undefined) void switchLocaleRef.current(next);
      },
      remember: (userId, nextLocale) =>
        queryClient.setQueryData<MeResponse>(meKeys.all, (cached) =>
          cached?.person.id === userId ? { ...cached, locale: nextLocale } : cached,
        ),
      save: (userId, nextLocale, isCurrent) =>
        saveLocale({ userId, locale: nextLocale, isCurrent }),
      setFailed: setLocaleSaveFailed,
    });
    setLocalePreference(preference);
    return () => preference.end();
  }, [queryClient, saveLocale]);

  useEffect(() => {
    if (me) localePreference?.profileLoaded(me.person.id, me.locale);
  }, [localePreference, me]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(min-width: 1024px)");
    const onChange = (matches: boolean) => {
      if (matches) {
        setDrawerOpen(false);
      }
    };
    onChange(mql.matches);
    const handler = (event: MediaQueryListEvent) => onChange(event.matches);
    mql.addEventListener("change", handler);
    return () => mql.removeEventListener("change", handler);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const target = event.target as HTMLElement | null;
        const tag = target?.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target?.isContentEditable
        ) {
          return;
        }
        event.preventDefault();
        searchInputRef.current?.focus();
      } else if (event.key === "Escape") {
        setSearchFocused(false);
        searchInputRef.current?.blur();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const chooseLocale = (next: Locale) => {
    pendingLocaleChoiceRef.current = next;
    void switchLocale(next).then((change) => {
      if (change === "superseded") return;
      pendingLocaleChoiceRef.current = undefined;
      // Picking the shown language again only cancels a switch that is still loading.
      if (change === "applied" && next !== locale) localePreference?.choose(next);
    });
  };
  const languageOptions = SUPPORTED_LOCALES.map((value) => ({
    value,
    label: t(LANGUAGE_NAME_KEY[value]),
  }));

  const handleSignOut = () => {
    localePreference?.end();
    themePreference?.end();
    setDrawerOpen(false);
    signOutMutation.mutate(undefined, {
      onSettled: () => {
        queryClient.clear();
        void router.navigate({ to: "/login" });
      },
    });
  };

  const languageItems: readonly PopoverMenuItem[] = languageOptions.map((option) => ({
    id: option.value,
    label: option.label,
    onSelect: () => chooseLocale(option.value),
  }));
  // The drawer sits above the menu layer, so its footer lists the languages in place.
  const drawerLanguageControl = (
    <PillGroup<Locale>
      label={t("app.language.aria")}
      value={locale}
      onValueChange={chooseLocale}
      options={languageOptions}
    />
  );

  const navGroups = useMemo(
    () =>
      me
        ? getNavGroups(me, approvalsCount, setupOpenSteps, {
            recertificationEnabled,
            hasRecertificationTasks,
            recertificationPendingCount,
            showServiceIdentities,
          })
        : [],
    [
      me,
      approvalsCount,
      setupOpenSteps,
      recertificationEnabled,
      hasRecertificationTasks,
      recertificationPendingCount,
      showServiceIdentities,
    ],
  );

  const renderNavItems = (onNavigate?: () => void) =>
    navGroups.map((group) => (
      <div key={group.id} className="col gap-ui-4">
        {group.labelKey ? <div className="nav-grp">{t(group.labelKey)}</div> : null}
        {group.items.map((item) => {
          const active = isNavItemActive(pathname, item.to);
          return (
            <Link
              key={item.id}
              to={item.to as "/"}
              activeOptions={{ exact: item.to === "/" }}
              className={active ? "mi on" : "mi"}
              aria-current={active ? "page" : undefined}
              onClick={onNavigate}
            >
              {renderNavIcon(item.icon)}
              <span className="mi-label">{t(item.labelKey)}</span>
              {item.badgeCount !== undefined ? (
                <CountBadge count={item.badgeCount} tone={item.badgeTone ?? "me"} />
              ) : item.id === "catalog" && cartCount > 0 ? (
                <span className="mono mu">{cartCount}</span>
              ) : null}
            </Link>
          );
        })}
      </div>
    ));

  const roleLabel = me ? t(getRoleLabelKey(me)) : "";
  const showDesktopSearchPopover = searchFocused && searchValue.trim().length >= 2;
  const showSingleAdminBanner =
    me?.role === "admin" &&
    typeof me.adminCount === "number" &&
    me.adminCount < 2 &&
    pathname !== "/admin/setup";
  const routeAllowed = me ? canAccessRoute(me, pathname) : true;
  const showUsageNotice =
    me?.role === "admin" && pathname !== "/admin/setup" && pathname !== "/admin/settings";

  // What the overlays are wanted for. The chunk is fetched when first needed, and a new request
  // retries a load that failed.
  const overlayRequest = drawerOpen
    ? "drawer"
    : mobileSearchOpen
      ? "search"
      : sessionsOpen
        ? "sessions"
        : agentCredentialsOpen
          ? "agent-credentials"
          : showUsageNotice
            ? "usage-notice"
            : undefined;
  const [overlays, setOverlays] = useState<Awaited<ReturnType<typeof loadOverlays>>>();
  const overlaysFailedRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (overlays || !overlayRequest) return;
    let superseded = false;
    loadOverlays(locale).then(
      (loaded) => {
        if (!superseded) setOverlays(loaded);
      },
      () => {
        // Nobody asked for the usage notice, so it is skipped without a message.
        if (!superseded && overlayRequest !== "usage-notice") overlaysFailedRef.current();
      },
    );
    return () => {
      superseded = true;
    };
  }, [overlays, overlayRequest, locale]);
  const profileHref = canLinkToEntity(
    { kind: "person", id: me?.person.id },
    { me, currentPathname: pathname },
  );
  const openProfile = () => {
    if (profileHref) {
      setDrawerOpen(false);
      void router.navigate({ to: profileHref });
    }
  };

  const setSidePanel = (panel: "sessions" | "agent-credentials" | null) => {
    setDrawerOpen(false);
    const location = router.state.location;
    const search = new URLSearchParams(location.searchStr);
    if (panel) search.set("panel", panel);
    else search.delete("panel");
    const query = search.toString();
    router.history.push(
      `${location.pathname}${query ? `?${query}` : ""}${location.hash ? `#${location.hash}` : ""}`,
    );
  };

  overlaysFailedRef.current = () => {
    setDrawerOpen(false);
    setMobileSearchOpen(false);
    if (sessionsOpen || agentCredentialsOpen) setSidePanel(null);
    showLoadFailure();
  };

  const userMenuItems = [
    ...(profileHref ? [{ id: "profile", label: t("shell.myProfile"), onSelect: openProfile }] : []),
    {
      id: "sessions",
      label: t("shell.sessions.title"),
      onSelect: () => setSidePanel("sessions"),
    },
    {
      id: "agent-credentials",
      label: t("shell.agentKeys.title"),
      onSelect: () => setSidePanel("agent-credentials"),
    },
    {
      id: "sign-out",
      label: t("shell.signOut"),
      icon: <LogOutIcon />,
      onSelect: handleSignOut,
    },
  ];

  const renderSideFoot = (languageControl: ReactNode) => (
    <>
      {localeSaveFailed ? (
        <div className="row sm mu gap-ui-8 px-ui-12 flex-wrap" role="status">
          <span>{t("shell.localeSaveFailed")}</span>
          <Button variant="tertiary" size="sm" onClick={() => localePreference?.retry()}>
            {t("shell.localeSaveRetry")}
          </Button>
        </div>
      ) : null}
      {themeSaveFailed ? (
        <div className="row sm mu" role="status">
          <span>{t("shell.localeSaveFailed")}</span>
          <Button variant="tertiary" size="sm" onClick={() => themePreference?.retry()}>
            {t("shell.localeSaveRetry")}
          </Button>
        </div>
      ) : null}
      <div className="side-foot">
        {languageControl}
        <Button
          className="side-foot-btn"
          variant="secondary"
          size="sm"
          aria-label={t("shell.themeSwitch", { mode: t(`shell.themeShort.${themeMode}`) })}
          onClick={() =>
            themePreference?.choose(
              themeMode === "light" ? "dark" : themeMode === "dark" ? "system" : "light",
            )
          }
        >
          {themeMode === "light" ? (
            <SunIcon />
          ) : themeMode === "dark" ? (
            <MoonIcon />
          ) : (
            <GlobeIcon />
          )}
          <span>{t(`shell.themeShort.${themeMode}`)}</span>
        </Button>
      </div>
      {me?.role === "admin" && productName === "dopusk" ? (
        <div className="side-foot-project sm mu">
          <a
            href="https://github.com/nottoad/dopusk"
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t("shell.projectLinkAria")}
          >
            {t("shell.projectLink")}
          </a>
        </div>
      ) : null}
    </>
  );

  return (
    <div className="app">
      <aside className="app-side">
        <div className="side-head">
          <BrandWordmark productName={productName} />
        </div>
        <nav className="side-nav" aria-label={t("nav.primaryAria")}>
          {me ? (
            renderNavItems()
          ) : (
            <div className="col gap-ui-12">
              <Skeleton className="w-4/5" />
              <Skeleton className="w-13/20" />
              <Skeleton className="w-3/4" />
              <Skeleton className="w-3/5" />
            </div>
          )}
        </nav>
        {renderSideFoot(
          <PopoverMenu
            triggerLabel={t("app.language.aria")}
            triggerClassName="btn s side-foot-btn"
            align="start"
            trigger={
              <>
                <GlobeIcon />
                <span>{t(LANGUAGE_NAME_KEY[locale])}</span>
              </>
            }
            items={languageItems}
          />,
        )}
      </aside>

      <div className="app-main">
        {import.meta.env.MODE === "demo" ? <DemoBanner /> : null}
        <header className="app-top">
          <div className="tb-m">
            <BrandWordmark productName={productName} />
          </div>

          <div className="tb-search-wrap">
            <div className="fld c">
              <SearchIcon />
              <input
                ref={searchInputRef}
                type="search"
                value={searchValue}
                aria-label={t("shell.searchAria")}
                placeholder={t("shell.searchPlaceholder")}
                onFocus={() => setSearchFocused(true)}
                onBlur={() => {
                  // Delay closing slightly so link clicks inside popover register before unmount
                  window.setTimeout(() => setSearchFocused(false), 150);
                }}
                onChange={(e) => setSearchValue(e.target.value)}
              />
              <span className="tb-kbd" aria-hidden="true">
                /
              </span>
            </div>
            {showDesktopSearchPopover ? (
              <div className="tb-search-pop">
                <SearchResults
                  query={searchValue}
                  me={me}
                  currentPathname={pathname}
                  onSelect={() => {
                    setSearchValue("");
                    setSearchFocused(false);
                  }}
                />
              </div>
            ) : null}
          </div>

          <div className="row gap-ui-8">
            <div className="tb-d">
              {me ? (
                <PopoverMenu
                  triggerLabel={t("shell.userMenuAria")}
                  trigger={
                    <>
                      <Avatar seed={me.person.login} size={24} />
                      <span className="b">{me.person.fullName}</span>
                    </>
                  }
                  header={
                    <>
                      <span className="b">{me.person.fullName}</span>
                      <span className="sm mu mono">{me.person.login}</span>
                      <span className="sm mu">{me.email}</span>
                      <span className="sm mu">{roleLabel}</span>
                    </>
                  }
                  items={userMenuItems}
                />
              ) : null}
            </div>

            <div className="tb-m">
              <Button
                variant="tertiary"
                size="md"
                iconOnly
                aria-label={t("shell.searchOpenAria")}
                onClick={() => setMobileSearchOpen(true)}
              >
                <SearchIcon />
              </Button>
            </div>

            <Button
              className="app-menu-btn"
              variant="tertiary"
              size="md"
              iconOnly
              aria-label={t("shell.menuAria", { person: me?.person.fullName ?? productName })}
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(true)}
            >
              <MenuIcon />
            </Button>
          </div>
        </header>

        <main className="page">
          {showSingleAdminBanner ? <AdminCountBanner /> : null}
          {overlays && showUsageNotice ? <overlays.UsageStatisticsNotice /> : null}
          {meQuery.isPending ? (
            <div className="panel">
              <SkeletonRows rows={4} />
            </div>
          ) : meQuery.isError ? (
            <div className="panel">
              <BlockErrorState onRetry={() => void meQuery.refetch()} />
            </div>
          ) : !routeAllowed ? (
            <NoAccessState requiredAccess={getRequiredRouteAccess(pathname)} />
          ) : (
            children
          )}
        </main>
      </div>

      {overlays ? (
        <>
          <overlays.SlideDrawer
            open={drawerOpen}
            onOpenChange={setDrawerOpen}
            title={<BrandWordmark productName={productName} />}
            closeLabel={t("common.close")}
            footer={
              me ? (
                <>
                  <div className="row gap-ui-12">
                    <Avatar seed={me.person.login} size={32} />
                    <div className="col min-w-0">
                      <span className="b cut" title={me.person.fullName}>
                        {me.person.fullName}
                      </span>
                      <span className="sm mu">{roleLabel}</span>
                      <span className="sm mu mono">{me.person.login}</span>
                      <span className="sm mu">{me.email}</span>
                    </div>
                  </div>
                  {renderSideFoot(drawerLanguageControl)}
                  {profileHref ? (
                    <Button variant="secondary" size="md" onClick={openProfile}>
                      {t("shell.myProfile")}
                    </Button>
                  ) : null}
                  <Button variant="secondary" size="md" onClick={() => setSidePanel("sessions")}>
                    {t("shell.sessions.title")}
                  </Button>
                  <Button
                    variant="secondary"
                    size="md"
                    onClick={() => setSidePanel("agent-credentials")}
                  >
                    {t("shell.agentKeys.title")}
                  </Button>
                  <Button variant="secondary" size="md" onClick={handleSignOut}>
                    <LogOutIcon />
                    <span>{t("shell.signOut")}</span>
                  </Button>
                </>
              ) : (
                renderSideFoot(drawerLanguageControl)
              )
            }
          >
            <nav className="col gap-ui-4" aria-label={t("nav.primaryAria")}>
              {renderNavItems(() => setDrawerOpen(false))}
            </nav>
          </overlays.SlideDrawer>

          <overlays.MySessionsPanel open={sessionsOpen} onClose={() => setSidePanel(null)} />
          <overlays.MyAgentCredentialsPanel
            open={agentCredentialsOpen}
            onClose={() => setSidePanel(null)}
          />

          <overlays.SearchModal
            open={mobileSearchOpen}
            onOpenChange={setMobileSearchOpen}
            title={t("shell.searchAria")}
          >
            <div className="row gap-ui-8">
              <div className="fld">
                <SearchIcon />
                <input
                  type="search"
                  value={searchValue}
                  aria-label={t("shell.searchAria")}
                  placeholder={t("shell.searchPlaceholder")}
                  onChange={(e) => setSearchValue(e.target.value)}
                />
              </div>
              <Button
                variant="tertiary"
                size="md"
                iconOnly
                aria-label={t("common.close")}
                onClick={() => setMobileSearchOpen(false)}
              >
                <XIcon />
              </Button>
            </div>
            <SearchResults
              query={searchValue}
              me={me}
              currentPathname={pathname}
              onSelect={() => {
                setSearchValue("");
                setMobileSearchOpen(false);
              }}
            />
          </overlays.SearchModal>
        </>
      ) : null}
    </div>
  );
}
