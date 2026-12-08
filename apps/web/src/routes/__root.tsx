import { PageHead, ThemeProvider, ToastProvider, type UiTheme } from "@dopusk/ui";
import { createRootRouteWithContext, Outlet, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { reportDemoScreen } from "../features/demo/demoStats";
import { AppShell } from "../features/shell/AppShell";
import { findNavItemByPath } from "../features/shell/navigation";
import { NotFoundState } from "../features/shell/StateScreens";
import { useI18n } from "../lib/i18n";

export interface RouterContext {
  productName: string;
}

const THEME_STORAGE_KEY = "dopusk.theme";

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
  component: RootLayout,
  notFoundComponent: RootNotFound,
});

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
          <AppShell productName={productName}>
            <Outlet />
          </AppShell>
        )}
      </ToastProvider>
    </ThemeProvider>
  );
}
