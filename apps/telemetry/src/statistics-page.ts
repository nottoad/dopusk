import { readSiteStatistics, readStatistics, type SiteStatistic } from "./statistics.ts";
import { type Locale, statisticsMessages } from "./statistics-messages.ts";

const styles = `
:root { color-scheme: light dark; --line: color-mix(in srgb, CanvasText 22%, Canvas); }
body { margin: auto; max-inline-size: 64rem; padding: 1.5rem; font: 1rem/1.5 system-ui, sans-serif; }
nav { display: flex; justify-content: space-between; gap: 1rem; padding-block-end: 1rem; border-block-end: thin solid var(--line); }
nav a:first-child { font-weight: 700; }
h1 { margin-block: 0 0.5rem; font-size: clamp(1.75rem, 5vw, 2.75rem); line-height: 1.15; }
h2 { margin-block: 0 0.75rem; font-size: 1.125rem; }
h3 { margin-block: 0 0.75rem; font-size: 1rem; }
header { margin-block: 2rem; }
header p, footer p, section p { margin: 0; }
dl { display: flex; flex-wrap: wrap; gap: 1.5rem; margin-block: 1.25rem 0; }
dd { margin: 0; font-size: 1.5rem; font-weight: 700; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)); gap: 1rem; align-items: start; }
section { padding: 1rem; border: thin solid var(--line); border-radius: 0.75rem; }
.versions, .breakdowns, .site-stats { margin-block-start: 1rem; }
.breakdowns p, .site-stats > p { margin-block: 0 0.75rem; }
.site-stats dl { margin-block: 0 1rem; }
table { inline-size: 100%; border-collapse: collapse; }
th, td { padding-block: 0.375rem; text-align: start; border-block-end: thin solid var(--line); }
tbody th { font-weight: 400; }
tr > :last-child { padding-inline-start: 1rem; text-align: end; font-variant-numeric: tabular-nums; }
.site-stats td, .site-stats thead th:not(:first-child) { padding-inline-start: 1rem; text-align: end; font-variant-numeric: tabular-nums; }
tbody tr:last-child > * { border-block-end: 0; }
`;

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function table(headings: string[], rows: string[][], empty: string) {
  if (rows.length === 0) return `<p>${empty}</p>`;
  const head = headings.map((heading) => `<th scope="col">${heading}</th>`).join("");
  const body = rows.map(([first, ...rest]) => {
    const cells = rest.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("");
    return `<tr><th scope="row">${escapeHtml(first ?? "")}</th>${cells}</tr>`;
  });
  return `<table><thead><tr>${head}</tr></thead><tbody>${body.join("")}</tbody></table>`;
}

function sumSiteWindow(rows: readonly SiteStatistic[]) {
  let day1 = 0;
  let day7 = 0;
  let day30 = 0;
  let allTime = 0;
  for (const row of rows) {
    day1 += Number(row.day1 ?? 0);
    day7 += Number(row.day7 ?? 0);
    day30 += Number(row.day30 ?? 0);
    allTime += Number(row.all_time ?? 0);
  }
  return { day1, day7, day30, allTime };
}

function renderSiteSection(siteRows: readonly SiteStatistic[], locale: Locale) {
  const copy = statisticsMessages[locale];
  const siteCopy = copy.siteDemo;
  const count = new Intl.NumberFormat(locale).format;

  const pageRows = siteRows.filter((row) => row.metric === "page_view");
  const screenRows = siteRows.filter((row) => row.metric === "demo_screen");
  const pageTotals = sumSiteWindow(pageRows);
  const screenTotals = sumSiteWindow(screenRows);

  const summaryItems = [
    [siteCopy.pageTotals.day1, pageTotals.day1],
    [siteCopy.pageTotals.day7, pageTotals.day7],
    [siteCopy.pageTotals.day30, pageTotals.day30],
    [siteCopy.pageTotals.allTime, pageTotals.allTime],
    [siteCopy.demoTotals.day1, screenTotals.day1],
    [siteCopy.demoTotals.day7, screenTotals.day7],
    [siteCopy.demoTotals.day30, screenTotals.day30],
    [siteCopy.demoTotals.allTime, screenTotals.allTime],
  ] as const;

  const summaryHtml = summaryItems
    .map(([label, total]) => `<div><dt>${label}</dt><dd>${count(total)}</dd></div>`)
    .join("");

  const windowHeaders = [
    siteCopy.windows.day1,
    siteCopy.windows.day7,
    siteCopy.windows.day30,
    siteCopy.windows.allTime,
  ];

  const pageTableRows = pageRows.map((row) => [
    Object.hasOwn(siteCopy.pages, row.value) ? (siteCopy.pages[row.value] ?? row.value) : row.value,
    count(Number(row.day1 ?? 0)),
    count(Number(row.day7 ?? 0)),
    count(Number(row.day30 ?? 0)),
    count(Number(row.all_time ?? 0)),
  ]);

  const screenTableRows = screenRows.map((row) => [
    Object.hasOwn(siteCopy.screens, row.value)
      ? (siteCopy.screens[row.value] ?? row.value)
      : row.value,
    count(Number(row.day1 ?? 0)),
    count(Number(row.day7 ?? 0)),
    count(Number(row.day30 ?? 0)),
    count(Number(row.all_time ?? 0)),
  ]);

  return `<div class="site-stats">
      <h2 id="site-demo">${siteCopy.heading}</h2>
      <p>${siteCopy.lead}</p>
      <dl>${summaryHtml}</dl>
      <div class="grid">
        <section aria-labelledby="site-pages">
          <h3 id="site-pages">${siteCopy.pagesHeading}</h3>
          ${table([siteCopy.pageColumn, ...windowHeaders], pageTableRows, copy.noGroups)}
        </section>
        <section aria-labelledby="demo-screens">
          <h3 id="demo-screens">${siteCopy.screensHeading}</h3>
          ${table([siteCopy.screenColumn, ...windowHeaders], screenTableRows, copy.noGroups)}
        </section>
      </div>
    </div>`;
}

function renderStatistics(
  rows: Awaited<ReturnType<typeof readStatistics>>,
  siteRows: readonly SiteStatistic[],
  locale: Locale,
) {
  const copy = statisticsMessages[locale];
  const count = new Intl.NumberFormat(locale).format;
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  const date = (day: string) => dates.format(new Date(day));
  const countryNames = new Intl.DisplayNames(locale, { type: "region", fallback: "none" });
  const totals = ([1, 7, 30] as const).map((days) => {
    const row = rows.find(({ metric, value }) => metric === "total" && value === String(days));
    return `<div><dt>${copy.reporting[days]}</dt><dd>${count(row?.installations ?? 0)}</dd></div>`;
  });
  const daily = rows.filter(({ metric }) => metric === "daily");
  const weekly = rows.filter(({ metric }) => metric === "new");
  const versions = rows.filter(({ metric }) => metric === "version");
  const breakdowns = Object.entries(copy.sections).map(([metric, section]) => {
    const cells = rows
      .filter((row) => row.metric === metric)
      .map(({ value, installations }) => {
        let label = value;
        if (value === "other") label = copy.other;
        else if (value === "unknown") label = copy.unknown;
        else if (metric === "country" && /^[A-Z]{2}$/.test(value)) {
          label = countryNames.of(value) ?? value;
        } else if (Object.hasOwn(copy.productNames, value)) {
          label = copy.productNames[value] ?? value;
        }
        return [label, count(installations)];
      });
    return `<section aria-labelledby="${metric}">
      <h2 id="${metric}">${section.heading}</h2>
      ${table([section.label, copy.count], cells, copy.noGroups)}
    </section>`;
  });

  return `<dl>${totals.join("")}</dl>
    <div class="grid">
      <section aria-labelledby="daily">
        <h2 id="daily">${copy.daily}</h2>
        ${table(
          [copy.day, copy.count],
          daily.map((row) => [date(row.day), count(row.installations)]),
          copy.noGroups,
        )}
      </section>
      <section aria-labelledby="weekly">
        <h2 id="weekly">${copy.weekly}</h2>
        <p>${copy.firstSeen}</p>
        ${table(
          [copy.week, copy.count],
          weekly.map((row) => [date(row.day), count(row.installations)]),
          copy.noGroups,
        )}
      </section>
    </div>
    <section class="versions" aria-labelledby="versions">
      <h2 id="versions">${copy.versionHistory}</h2>
      ${table(
        [copy.day, copy.version, copy.count, copy.share],
        versions.map((row) => [
          date(row.day),
          row.value === "unknown" ? copy.unknown : row.value,
          count(row.installations),
          percent.format(row.installations / row.total),
        ]),
        copy.noGroups,
      )}
    </section>
    <div class="breakdowns">
      <p>${copy.latest}</p>
      <div class="grid">${breakdowns.join("")}</div>
    </div>
    ${renderSiteSection(siteRows, locale)}`;
}

export async function statisticsPage(db: D1Database, locale: Locale): Promise<Response> {
  const loaded = await Promise.all([readStatistics(db), readSiteStatistics(db)]).catch(() => null);
  const copy = statisticsMessages[locale];
  const alternate = locale === "en" ? { lang: "ru", path: "/ru/" } : { lang: "en", path: "/" };
  const site = locale === "en" ? "https://dopusk.dev/" : "https://dopusk.dev/ru/";
  const styleHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(styles));
  const styleSource = btoa(String.fromCharCode(...new Uint8Array(styleHash)));

  const html = `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${copy.title} · ${copy.brand}</title>
  <style>${styles}</style>
</head>
<body>
  <nav><a href="${site}">${copy.brand}</a><a href="${alternate.path}" lang="${alternate.lang}" hreflang="${alternate.lang}">${copy.language}</a></nav>
  <main>
    <header>
      <h1>${copy.title}</h1>
      <p>${loaded ? copy.period : copy.unavailable}</p>
    </header>
    ${loaded ? renderStatistics(loaded[0], loaded[1], locale) : ""}
  </main>
</body>
</html>`;

  return new Response(html, {
    status: loaded ? 200 : 503,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Language": locale,
      "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${styleSource}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    },
  });
}
