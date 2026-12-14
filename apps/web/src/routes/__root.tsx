import {
  Button,
  EmptyState,
  PageHead,
  SkeletonRows,
  ThemeProvider,
  ToastProvider,
  type UiTheme,
} from "@dopusk/ui";
import {
  createRootRouteWithContext,
  lazyRouteComponent,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import { type ReactNode, Suspense, useEffect, useState } from "react";
import { reportDemoScreen } from "../features/demo/demoStats";
import { findNavItemByPath } from "../features/shell/navigation";
import { NotFoundState } from "../features/shell/StateScreens";
import { needsFullCatalog, prefetchFullCatalog, useFullCatalog, useI18n } from "../lib/i18n";

export interface RouterContext {
  productName: string;
}

const THEME_STORAGE_KEY = "dopusk.theme";

// The sign-in page has no shell, so it does not load it.
const AppShell = lazyRouteComponent(() => import("../features/shell/AppShell"), "AppShell");

const shellFallback = (
  <div className="app">
    <div className="app-main">
      <main className="page">
        <div className="panel">
          <SkeletonRows rows={4} />
        </div>
      </main>
    </div>
  </div>
);

function readInitialTheme(): UiTheme {
  if (typeof window === "undefined") {
    return "light";
  }
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

export const Route = createRootRouteWithContext<RouterContext>()({
  beforeLoad: ({ location }) => {
    if (needsFullCatalog(location.pathname)) prefetchFullCatalog();
  },
  // Fetched together with the route chunk, so the shell does not add a second round trip.
  loader: ({ location }) => (location.pathname === "/login" ? undefined : AppShell.preload?.()),
  component: RootLayout,
  notFoundComponent: RootNotFound,
});

// A page renders only with its texts: a key would show otherwise.
function FullCatalogGate({
  needed,
  page,
  children,
}: {
  needed: boolean;
  page: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const { ready, failed } = useFullCatalog(needed, page);

  if (ready) return children;

  return (
    <div className="panel">
      {failed ? (
        <EmptyState
          variant="inline"
          title={t("app.boot.errorTitle")}
          description={t("app.boot.errorBody")}
          action={
            <Button variant="secondary" size="sm" onClick={() => window.location.reload()}>
              {t("app.boot.reload")}
            </Button>
          }
        />
      ) : (
        <SkeletonRows rows={4} />
      )}
    </div>
  );
}

function RootNotFound() {
  const { t } = useI18n();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const navItem = findNavItemByPath(pathname);

  if (navItem) {
    const label = t(navItem.labelKey);
    return <PageHead title={label} lead={t("shell.sectionPlaceholder", { section: label })} />;
  }

  return <NotFoundState />;
}

function RootLayout() {
  const { productName } = Route.useRouteContext();
  const { t } = useI18n();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  // The matches, not the location: it moves on while the previous page is still on screen.
  const pageNeedsFullCatalog = useRouterState({
    select: (state) => state.matches.some((match) => needsFullCatalog(match.pathname)),
  });
  const [theme, setTheme] = useState<UiTheme>(readInitialTheme);

  useEffect(() => {
    if (import.meta.env.MODE === "demo") {
      reportDemoScreen(pathname);
    }
  }, [pathname]);

  const handleThemeChange = (next: UiTheme) => {
    setTheme(next);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Ignore storage errors in restricted contexts.
      }
    }
  };

  const isAuthRoute = pathname === "/login";

  return (
    <ThemeProvider theme={theme} onThemeChange={handleThemeChange}>
      <ToastProvider closeLabel={t("common.close")}>
        {isAuthRoute ? (
          <Outlet />
        ) : (
          <Suspense fallback={shellFallback}>
            <AppShell productName={productName}>
              <FullCatalogGate needed={pageNeedsFullCatalog} page={pathname}>
                <Outlet />
              </FullCatalogGate>
            </AppShell>
          </Suspense>
        )}
      </ToastProvider>
    </ThemeProvider>
  );
}
