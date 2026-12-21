---
title: "UI guide"
description: "Color tokens, surfaces, typography, shared components, page templates and graphics for the web panel."
---

Contributor guide for the web panel (`apps/web`), shared component kit (`packages/ui`), and graphics generator (`dopusk-art`).

- **Tokens and base CSS:** `packages/ui/src/styles/tokens.css` (Tailwind CSS 4 `@theme` and `.dk` / `.dk.dark` variables).
- **Components and art generator:** `packages/ui/src/index.ts` and `packages/ui/src/art/dopusk-art.ts`.
- **Live component showcase:** `/__kit` in `apps/web` dev mode (`apps/web/src/routes/[__kit].tsx`).
- **Copy, templates, terms, and reason catalog:** [WRITING.md](./WRITING.md).
- **System architecture, visibility controls, and API:** [ARCHITECTURE.md](./ARCHITECTURE.md) and [API.md](./API.md).

The token lint (`apps/web/scripts/lint-tokens.ts`) runs under `bun run check`. It rejects raw CSS lengths (including `px`) and color literals in component and app styles, arbitrary Tailwind `[...]` values, and size properties in JSX inline styles. The standalone SVG generator carries its own palette for graphics rendered without the stylesheet.

---

## 1. Color and Tokens

The palette is ink and grey on warm paper; terracotta is reserved as the sole accent. Dark mode (`.dk.dark`) swaps token values only while keeping all token names identical.

- **Terracotta (`--accent`, `--acctext`, `--accsoft`):** only for focus rings, active/in-progress states and `"Needs your decision"` (tags, current stepper node/segment, navigation approval badge), and checked checkboxes/radios/switches.
- **Terracotta fill (`--btn`):** only on the primary button, at most one per screen. Never use other colored buttons.
- **Status colors (`--warn`, `--err`, `--ok`):** use status color only when action is required or on failure. Active/completed states stay in ink (`--ink`). `--ok` is used only for the icon inside success toasts.
- **Selected states** (tabs, pills, active navigation items): indicated by ink color, weight, and underline — never terracotta.

| Token | Light (`.dk`) | Dark (`.dk.dark`) | Role |
|---|---|---|---|
| `--bg` | `#F4F1EA` | `#1E1D1C` | Page background |
| `--card` | `#FBF9F4` | `#292827` | Panel, page-head, sidebar, top bar |
| `--sunken` | `#ECE8DF` | `#323130` | Recessed zone inside a panel or shell |
| `--raise` | `#FFFFFF` | `#363432` | Floating overlay layer |
| `--input` | `#FFFFFF` | `#232221` | Input, checkbox, and radio background |
| `--ink` | `#111113` | `#F0EDE8` | Primary text, titles, icons |
| `--ink2` | `#2F2D2A` | `#D8D3CC` | Descriptions, secondary button icons |
| `--muted` | `#5B5853` | `#B7B2AA` | Captions, table headers, metadata |
| `--faint` | `#6B675F` | `#A8A39B` | Placeholders, row numbers |
| `--field` | `#8A857C` | `#8C8780` | Input, checkbox, and secondary button borders (3:1) |
| `--line` | `#E2DDD3` | `#45423F` | Panel borders, row dividers |
| `--btn` / `--onbtn` | `#AE5434` / `#FBFAF6` | `#EB9572` / `#0A0A0B` | Primary button |
| `--accent` / `--onaccent` | `#AE5434` / `#FBFAF6` | `#EB9572` / `#0A0A0B` | Focus ring, in-progress, checked control |
| `--acctext` / `--accsoft` | `#9D4524` / `#F2E5DD` | `#EB9572` / `#443732` | `"Needs your decision"` tag text and fill |
| `--warn` / `--warnbg` | `#7A5C00` / `#EFE7D2` | `#F0C750` / `#3F3A2C` | Warning text and banner fill |
| `--err` / `--errbg` / `--onerr` | `#A3123F` / `#F3DFE2` / `#FBFAF6` | `#F4749F` / `#3B2C30` / `#0A0A0B` | Error, rejection, expiry, destructive fill |
| `--ok` | `#1B6A43` | `#62D29B` | Success toast icon |
| `--scrim` | `rgba(17, 17, 19, 0.42)` | `rgba(0, 0, 0, 0.6)` | Modal backdrop |
| `--sh-pop` | `0 6px 20px rgba(17, 17, 19, 0.12)` | `0 6px 20px rgba(0, 0, 0, 0.45)` | Menus, popovers, toasts |
| `--sh-modal` | `0 24px 64px rgba(17, 17, 19, 0.24)` | `0 24px 64px rgba(0, 0, 0, 0.6)` | Dialogs, side panels, drawers |
| `--art-tint` | `#D9D2C5` | `#55514D` | Absent/ghost parts in `dopusk-art` |

Contrast targets: at least `4.5:1` for text on page, panel, sunken, and raised surfaces; at least `3:1` for control borders.

---

## 2. Surfaces and Region Rules

There are exactly four surface levels:

| Level | Token | Border, radius, shadow | Usage |
|---|---|---|---|
| `0` Page background | `--bg` | None | Spacing between regions only |
| `1` Panel | `--card` | `1px` `--line`, radius `12px`, no shadow | `PageHead`, section `Panel`, shell sidebar and top bar |
| `2` Sunken | `--sunken` | No border, radius `8px` | Inside a panel or shell only: hover rows, selected nav item, read-only fields, skeletons, avatars/marks, resource tiles |
| `3` Overlay | `--raise` | `1px` `--line`; `--sh-pop` (radius `12px`) or `--sh-modal` (radius `16px`) + `--scrim` | Dialogs, side panels, drawers, menus, popovers, toasts, sticky action bars |

### Region Rules

Every element on a page must belong to a region (`PageHead`, `Panel`, `Banner`, or an overlay). Check every text node and button against these invariants:

1. **Empty page background.** Never place headings, text, buttons, or footnotes directly on `--bg`. In Approvals, the whole queue sits inside one `Panel` with request subheaders inside its table.
2. **Page header (`PageHead` / `.page-head`).** First block in `.page`: optional breadcrumbs (`.crumbs`), `h1.h1`, optional one-sentence `lead` (`max-width: 720px`), optional `who` / metadata line, right-aligned `Summary` (`.summary`) and `actions` (`.ph-acts`, 36 px buttons), and bottom `tabs` (`.ph-tabs`).
3. **Section (`Panel` / `.panel`).** Header (`PanelHeader`, 44 px with bottom divider, `h2.h2` 15/20, muted subtitle, spacer `.sp`, right actions or view tabs), optional filter toolbar (`tools`, 52px, one row — see **Filter toolbar**), body (`PanelBody`), and optional single footer (`PanelFooter`). Wrap card copy, actions, forms, and key-value blocks in `<PanelBody pad>`. This matches the header and footer inset and keeps free-form content inside the card body. See **Padded card body** in `/__kit`. Tables and other rows with their own insets use a flush `PanelBody`.
4. **No nested panels or cards.** Never put a panel inside a panel. Nested blocks use `--sunken` without a border. Only overlays carry shadows. Colored backgrounds appear only on `Banner` (`--warnbg`, `--errbg`) and `Tag`.
5. **Single panel footer.** Combine pagination/row counts and the section footnote in one `PanelFooter` (`count` + `note` stacked in `.pf-txt`, pagination controls on the right). Never stack two footers.
6. **Form action buttons.** Never sit on `--bg`. Forms place `44px` buttons in a dedicated action `Panel` (`24px` below the last field group, left-aligned with fields, primary button first) using `.panel-b.btns`.
7. **Summary (`Summary` / `.summary`).** Pass summary data to `PageHead` in every state of pages whose template includes a summary. For lists with filters, compute the summary from the unfiltered list in the current scope. It is `360px` wide beside the title and full width when stacked. All states share a `40px` figure row and a `28px` footer separated by `6px`. Ready shows a figure (`32/40` `.sum-n`) and unit (`13/20` `.sum-u`), with a proportional bar and legend, system marks, a short note, or an empty footer. List the most important segments first. The legend and unit each use one line with an ellipsis. Keep the full text in the DOM and in `title`, and make counts available in the corresponding tabs or filters for touch users. Reserve the same box with a skeleton during initial loading. For an empty list, an error, or a hidden summary, leave the slot blank and hide it from assistive technology. Color the figure only when action is required (`now`, `warn`, `err`). Keep `lead` and `"Now"` free of duplicated summary figures.
8. **Sidebars and columns.** Equal-rank sidebar sections use `Panel` inside a `320px` right column (`.cols` / `.fcols`, `32px` gap; stacks below `1360px` of the `app` container).
9. **Demo strip (approved exception).** The static demo build (`vite build --mode demo`, published at `/demo/`) shows a persistent strip `.demo-bar` (`--ink` fill, `--card` text, `13/20`) above the top bar of the main column and above the sign-in and "demo can’t start" screens: a two-sentence notice that the data is fictional and resets on reload, plus a `"Run it yourself"` link. It is not a `Banner`, cannot be dismissed, and never renders in regular builds; classes live in `packages/ui/src/styles/components/demo.css`. In the demo the sign-in screen offers persona buttons (`"Employee"`, `"Resource owner"`, `"Admin"`) instead of `"Sign in with SSO"`. The demo keeps its storage in page memory, so a reload drops drafts, setup marks and preferences and asks for a persona again (a deep link returns after the choice), and other demo tabs keep their own state.

---

## 3. Typography, Grid, and Spacing

- **Fonts:** `IBM Plex Sans` (`--fs`) and `IBM Plex Mono` (`--fm`), tabular numbers (`font-variant-numeric: tabular-nums`), `hyphens: none`.
- **CJK and `<html lang>`:** `--fs` falls back through `system-ui, sans-serif` to the OS system CJK font without bundling a separate CJK webfont. Set `<html lang="...">` accurately per locale (for example `<html lang="zh-Hans">` on `/zh/`) so browsers select the right Simplified Chinese glyph variants and line-breaking rules.
- **Type scale:** **11, 12, 13, 15, 18, 24, 32** px (line-heights are multiples of 4). Weights: `400` body, `500` control labels/table headers, `600` headings/titles/buttons. No uppercase styling anywhere.
- **Mono usage:** only machine values — logins, group/role names, request numbers, dates, and times. In Russian copy, render the `№` sign in `--fs` and digits in `.mono` inside `.nom` (`№\u00a0<span class="mono">0142</span>`).
- **Spacing scale:** **0, 4, 8, 12, 16, 24, 32, 48** at the default browser text size. Use `0` for reset values, `var(--size-8)` in CSS, or a token utility such as `gap-ui-8` or `p-ui-16` in JSX.
  - `4` — label to field, field to hint, breadcrumbs to `h1`, between nav items
  - `8` — between buttons, icon to label, title to lead
  - `12` — row columns, table cell padding, panel footer vertical padding
  - `16` — panel and page-head padding, between form fields, mobile screen padding and panel gap
  - `24` — top page padding, `PageHead` to first `Panel`, between panels, dialog/side-panel padding, form to action panel
  - `32` — desktop horizontal page padding, main column to `320px` sidebar
  - `48` — bottom page padding
- **Radii:** `--radius-xs` (4) for checkboxes, tags, count badges and stepper nodes; `--radius-sm` (8) for buttons, fields, nav items, avatars and sunken zones; `--radius-md` (12) for panels, menus and toasts; `--radius-lg` (16) for dialogs, side panels and drawers.
- **Line widths:** `--line-thin` (1) for borders and dividers, `--line-strong` (2) for focus rings, and `--line-half` (½) for the inset tab outline.
- **Widths and icon sizes:** Use the shared `--size-*` tokens for fixed lengths, such as `--size-320` for a sidebar and `--size-16` for an icon. Token names reflect the equivalent size at the default browser text size and the values scale in `rem`.
- **Heights:** `36px` compact buttons/filters/nav items/table headers/group headers, `44px` panel headers/footers, form inputs/buttons, table rows, mobile touch targets, and page tabs, `48px` mobile sticky primary button, and `52px` top bar and `.panel-h.tools` (`60px` on mobile). The summary slot is `106px` in a row, `107px` when stacked with a divider, and `99px` on mobile with reduced vertical padding. Header height also depends on the text, actions, and tabs.
- **Frame:** `240px` sidebar (`220px` at 1024–1279px), `52px` top bar. The top bar stays at the safe-area top while the page scrolls; the viewport-height sidebar stays in place and its navigation scrolls independently. The centered `.page` has a maximum outer width of `1664px` for lists and objects, `1264px` for settings, and `1056px` for forms; content widths are respectively `1600px`, `1200px`, and `992px` with desktop padding. Form columns are at most `640px`; lead text is at most `720px`.
- **Labels and truncation:** Button, select, tab, pill, tag, status, and table-header labels stay on one line. When space is insufficient, controls can truncate with an ellipsis and expose the full text in `title`; data values use `.cut` with `title`. Field focus uses a thin accent ring at the field edge in both themes.

Define new fixed lengths in `tokens.css` when the existing scale has no suitable value. Use the named `@variant` rules from that file for responsive thresholds. Proportional values such as percentages and grid fractions stay in CSS. Pass measured positions and data-dependent progress through CSS custom properties. The **Size tokens** panel on `/__kit` shows the spacing, radius, line, icon and width samples.

---

## 4. Components (`@dopusk/ui`)

The demo layout check (`apps/web/layout-check/`) opens each panel route in the MSW-backed demo at 360 and 1280 px, and also checks Settings at 768 px. It measures visible text against the card content box with 1 px tolerance, checks that action headers align with their buttons, checks for horizontal document overflow, and that every filter toolbar is one row: 52px at 1280px and 60px at 360px, its controls on one centre line, no horizontal overflow. Add each new demo panel route to the route list with a mock record for detail pages. Run `bun run --cwd apps/web build --mode demo` followed by `bun run --cwd apps/web playwright test --config layout-check/playwright.config.ts`. CI runs the same check in the pinned Playwright container.

Use the exported components from `packages/ui/src/index.ts` instead of hand-rolled markup; see `/__kit` for live examples of every state.

| Group | Exports | Key rules |
|---|---|---|
| **Surfaces & layout** | `PageHead`, `PageHeadSkeleton`, `Summary`, `Panel`, `PanelHeader`, `PanelBody`, `PanelFooter`, `GroupHeader`, `Banner`, `Skeleton`, `SkeletonRows`, `TermBar` | `Banner` supports `warn` and `err` only (max one per page). `TermBar` renders expiry progress (`warn` when expiring); perpetual groups leave the duration cell empty. |
| **Actions** | `Button`, `PopoverMenu` | `Button` variants: `primary`, `secondary`, `tertiary`, `danger`, `dangerFilled`; sizes: `sm` (`36`), `md` (`44`), `lg` (`48`); `iconOnly`, `busy` + `busyLabel`. Keep at most three buttons together and never put `primary` inside table rows. |
| **Forms & controls** | `TextField`, `DateField`, `TextAreaField`, `SelectField`, `InlineSelect`, `PillGroup`, `Checkbox`, `RadioGroup`, `Switch`, `FilterSelect`, `SettingRow`, `OwnerChip` | `DateField` uses native `<input type="date">` (no custom calendar). `FilterSelect` (label inside the trigger, optional sections and captions) is the only filter control in a toolbar; `PillGroup` is for 2–4 short options in forms and drawers. `Switch` applies immediately; deferred settings use `Checkbox` or explicit save. `SettingRow` marks unsaved changes with `modified`. |
| **Navigation & status** | `Tabs`, `Tag`, `StatusBadge`, `CountBadge`, `TwoApprovals`, `ProgressSteps`, `MiniProgress` | `StatusBadge` shapes: `check`, `clock`, `progress`, `cross`, `circle`; tones: `default`, `now`, `warn`, `err`, `muted`. `TwoApprovals` renders two `24px` circles with initials for 2-step privileged approvals. `MiniProgress` shows 4 segments (`16×4`); `ProgressSteps` expands only for failed items or step details. |
| **Tables & logs** | `Table`, `TableCheckbox`, `ActivityLog` | `Table` groups rows with `GroupHeader` when total rows `>= groupThreshold` (default `7`), supports `renderAnchor` (`32×32` `SystemMark` or `Avatar`, omitted when identical across all rows), and avoids vertical borders or zebra striping. Table edges use `--tbl-edge` (`16px`) in the regular layout, including the actions header and cells. `ActivityLog` shows newest first with `human` (filled), `system` (hollow), or `error` (red) square markers. |
| **Launcher** | `ResourceTiles`, `ResourceTile` | Responsive grid of `--sunken` borderless tiles inside a `Panel`. Each tile shows a `36px` built-in monochrome `SystemMark` on `--card` (never favicons), resource name, monospace host (`.mono .mu`), optional `warn` expiry mark and role count, `ExternalLinkIcon`, and a hover/focus/pinned `PinIcon` button; opens safe `http(s)` links in a new tab with an explicit `aria-label`. Switches to a 2-column compact grid at `<= 767px` of `app` (`>= 44px` touch target). |
| **Overlays** | `ConfirmDialog`, `FormDialog`, `InfoDialog`, `SidePanel`, `SlideDrawer`, `SearchModal`, `ToastProvider`, `useToast` | `ConfirmDialog` focuses the safe cancel button on open; `"Keep"` vs `"Back"` follows [WRITING.md](./WRITING.md) §3.7. `SidePanel` is `560px` wide on desktop, inset `12px`, with a `--card` surface and a dimming backdrop; on mobile it is a `90%` bottom sheet. It closes on `Esc`. `useToast` provides `showSuccess` (`5s` auto-dismiss) and `showConflict` (persistent). |
| **Graphics & icons** | `StateArt`, `EmptyState`, `Avatar`, `SystemMark`, `SignMark`, `Icons` | `16px` stroke icons (`1.6px` stroke, `square` caps, `12px` status icons, including `HomeIcon`, `ExternalLinkIcon`, `PinIcon`). `ThemeProvider` / `useTheme` toggle `.dk` and `.dk.dark`. |

### Entity links

Use the web app's `PersonLink`, `ResourceLink`, `SystemLink`, and `RequestLink` for entity names. They share one visibility check and render a plain label when the destination is unavailable, has no ID or code, or is the current page. For another person's name, show a link when both visibility settings are public. Admins can follow any person's link, and signed-in people can follow links to their own card. Request detail and approval rows also link to the requester and recipient when their data carries `canOpenCard: true`. This applies to a current assigned approver or someone who decided a step manually. Automatic owner approval leaves the standard link rules in effect. Request links follow request visibility, including the participant and admin exceptions. System detail and admin catalog links require an admin. Use public catalog links for resources in ordinary views.

An avatar and name share one anchor and one tab stop. The avatar is decorative and the name supplies the accessible label. Keep the system focus ring and underline only the text on hover or keyboard focus. Inline links may use a muted underline at rest. In a table, use `rowLink` for the main link only. Keep other entity links independently clickable.

---

### Responsive tables and navigation

Align each column header and its cells on the same edge. Use `.act` on both the action header and its cells so the header starts at the same edge as the first button. Right-align numerical columns with `.num` on both the header and cells.

Use a short, localized `StatusBadge` label with an icon in status cells. Pass the localized explanation as `reason` to show it on a muted line that wraps within the available width. Tables reserve a token-based minimum width for cells with a reason. In mobile cards the status and reason share the available space beside the field label.

Container queries use the `app` width for the shell and the `tbl` width for tables with `.tbl-meta`. Below `1360px` of `app`, `.cols` and `.fcols` stack; below `1024px`, the sidebar is hidden when a navigation drawer is available, and the top bar exposes the drawer. Wrap each table in `.tbl-scroll`: for tables with `.tbl-meta`, low-priority columns hide at `1040px` or less of its width, and medium-priority columns hide at `767px` or less. Put their values in the primary cell as `.tbl-meta-low` and `.tbl-meta-med`; the latter combines medium and low values. The person card's accounts table keeps email visible because its metadata contains only origin. Existing tables without `.tbl-meta` use `app` thresholds of `1279px` and `1023px` for low and medium columns. Mark the primary cell `.col-main`, compact columns `.col-fit`, and action headers `.act`; the primary cell's first child keeps a `13rem` minimum. At `767px` or less of `app`, rows become cards: `td[data-label]` supplies the label, empty cells are hidden, and actions follow the content. Tables with `.tbl-meta` keep priority columns hidden in cards and show the combined metadata; existing tables and the person card show labeled priority cells instead. Primary, status, and actions remain visible. Wrap long values in `.cell-cut`. Row actions are `36px` high on desktop and `44px` on mobile. Tabs scroll with a fade when overflowing.

### Filter toolbar

1. One row that never wraps: search (240px, shrinks to 120px, at most 320px) → filters → Reset (only when a filter is active) → spacer → view controls. Controls are 36px and centred; the row is 52px (60px on mobile).
2. A filter is a `FilterSelect`: a muted label and an ink value inside the trigger, capped at 200px with an ellipsis and the full text in `title`. A filter away from its default uses the selected-pill style (ink border and weight). A boolean filter is a `Checkbox` with a short label, the full sentence in `title`. No labels above controls, no pills.
3. Tiers follow the toolbar's own width (container `tools`, content box): from 942px every filter of the screen's row; from 568px the search, the first filter, Reset and `Filters · N`; below that the search (or the only filter) and `Filters · N`. Filters opens `SlideDrawer` with every filter as a labelled field, Reset filters and Show N; rare filters live only there.
4. Grouping is a view setting: a `FilterSelect` with the group icon instead of a label, at the right end; in the drawer it is a `PillGroup`.
5. System options come in sections by system kind (Sign-in and applications, Code, Databases, Network, Infrastructure, Other). A system shows its type as a muted caption unless the name already says it, and applications are nested under the systems that hold their access items. When there is a single kind, the sections have no headers.

## 5. Page Templates and Frontend Conventions

Every screen starts with `PageHead`, followed `24px` below by `Panel` sections.

| Template | Screens | Composition |
|---|---|---|
| **Launcher** | Home (`/`) | `PageHead` (with `Summary`, no tabs) → optional `"Now"` router `Panel` (shown only when approvals or expiring items exist, linking to `/approvals` and `/access?filter=expiring`) → single `Panel` (`52px` search and System `FilterSelect` toolbar → `ResourceTiles` grid grouped with `GroupHeader` from 9+ items, pinned group first without duplicates → single `PanelFooter` noting resources without links and linking to `/access`). |
| **List** | My access, Catalog, Requests, People, Approvals, Drift, Audit log | `PageHead` (with `Summary` + optional page tabs) → single `Panel` (optional view tabs → `52px` filter toolbar (one row, see **Filter toolbar**) → `36px` table header + rows grouped at 7+ items → single `PanelFooter`). Approvals groups items by request inside one panel using `.grp.req` headers and a select-all checkbox in the table header. |
| **Object + Sidebar** | Request detail, Person card, Resource card, System detail, Offboarding progress | `PageHead` (breadcrumbs, title, `"who and when"`, `Summary`, actions) → `.cols`: main stack (`"Now"` → items/members → `ActivityLog`) + `320px` right sidebar of metadata `Panel`s. |
| **Multi-step Form** | New request (steps 2–3), Onboarding, Catalog import | `PageHead` without `Summary` (breadcrumbs, stable title, step indicator) → `.fcols`: field group `Panel`s (`<= 640px`) + `44px` action `Panel` (`24px` below) + optional `320px` help `Panel`s. |
| **Settings** | Settings | `PageHead` without `Summary` → `.cols` of `SettingRow` panels + read-only `"From configuration"` sidebar panel; sticky bottom `.over.bar` when unsaved. |
| **Mobile (`< 768px`)** | All | `52px` top bar (`SignMark` wordmark, search, drawer menu), `16px` screen padding and panel gaps, `Summary` stacks below title, `Tabs` scroll horizontally with `.tabs.more` fade mask, tables switch to labeled cards, primary CTA moves to sticky `.m-bar` (`48px` button in `72px` bar), `SidePanel` and dialogs open as bottom sheets (offboarding confirmation full-screen). |

### Adding a New Page

1. Add translations in a dedicated section file under `packages/i18n/src/catalog/{en,ru}/` (no literal UI strings in JSX; checked by `bun run i18n:check`).
2. Register contract-backed mocks as one entry in `apps/web/src/mocks/registry.ts` (in meaning order, see the order note there: a handler returning `undefined` falls through to the next section sharing its route, so a new section goes before the controller, which stays last).
3. Put any page-specific component CSS in its own file under `packages/ui/src/styles/components/` and import it in `packages/ui/src/styles/index.css`.

---

## 6. Screen Behaviour Rules

### Surfaces, URLs, and Focus

- **Pages and overlays.** Give objects with history or notification/audit deep links their own page. Use `SidePanel` (`560px`) for secondary content such as the Catalog request cart and user sessions. Use `ConfirmDialog` or `FormDialog` for confirmations or 1–3 field actions. Keep dialogs to a single layer. Use popovers for field pickers such as person search and duration presets.
- **URL state:** Keep search, filters, tabs, sort, pagination, and open `SidePanel` (`?panel=cart`, `?sessions=<id>`) in URL search params. Typing uses `replace`; tab and `SidePanel` transitions use `push` so browser Back closes the panel. Dialogs never go into the URL (Back closes an open dialog). Returning to a list restores scroll and filters; `"Reset filters"` appears only when filters are active.
- **Confirmation tiers:**
  - *Immediate:* approving a single item, adding/removing cart items, changing filters. Approving a row delays removal by `300ms` (no undo toast) so the next row's button never jumps under the cursor.
  - *Consequence dialog:* reject, revoke, give up access, cancel request/item, enforce drift, accept drift, grant/remove admin role, block/unblock sign-in, stricter settings, batch approval/rejection.
  - *Login confirmation:* offboarding only (requires exact login match; paste allowed).
- **Errors and loading:**
  - Validate on blur/submit; on submit failure, focus the first invalid field and render a linked error summary at the top. Field-level and item-level errors never reset intact fields.
  - Dialog errors render above action buttons without closing the dialog. Block errors render inline with Retry without breaking the rest of the page.
  - `401` (`unauthenticated`) shows a sign-in prompt and returns to the same URL with preserved draft/input; `403`/`409` surface `details.reason` messages via [WRITING.md](./WRITING.md) §4.6.
  - Initial loads show `SkeletonRows`. Object pages with a summary use `PageHeadSkeleton` to reserve the header rows while the object loads. The request and person headers place actions below the text in compact layouts to give metadata room. Refetches and polls keep stale rows with a thin progress bar. Background tasks (`202 { taskId }` → `GET /api/tasks/:id`) poll `2s` → `5s` with non-blocking row status (`◐`) and a completion toast.
  - Optimistic updates are allowed only for the request cart, system/resource owners in settings (with rollback), and notification/read markers — never for approvals, submissions, revocations, offboarding, roles, drift actions, or settings saves.
- **Keyboard:** Only three global shortcuts exist: `/` (header search), `Esc` (close dialog/panel/popover), and `Enter` (select in popover). Never add approval hotkeys.

### Screen-Specific Behaviour

- **Catalog tabs (`/catalog`):** Admins see the page tabs **Request access**, **Management** and **Applications**, resource owners **Request access** and **My resources**, everyone else no tabs. The second tab lives in `?tab=manage` and brings its own title, summary, actions and filters; without the right to manage, that URL shows the request catalog. The application directory lives in `?tab=applications`. Switching tabs keeps `q`, `system`, `tag` and `applicationId`, drops the other filters, and keeps focus on the selected tab. `/admin/catalog` redirects to `?tab=manage` with its filters (replacing the history entry); item forms stay at `/admin/catalog/new` and `/admin/catalog/:id` under the **Catalog** menu item. Neither admins nor owners have a separate menu item for management.
- **Applications (`/catalog?tab=applications`, admins only):** a searchable list of the application directory — mark, name, description, slug, and the number of access items linking to the management tab filtered by that application. Create and edit in a four-field dialog (name, slug, one of twelve built-in marks or the automatic one, description); delete in a consequence dialog that names how many access items lose the application.
- **Application of an access item:** Both catalog lists filter by application inside the System filter: applications are listed under each system that holds their access items; picking one sets `system` and `applicationId`. Grouping by application names a group after the directory application and leaves the application out of the rows under that header; elsewhere the metadata line names it. The access card lists the application with a **Change** action for administrators. Assigning is a one-field dialog: one access item from its card or its row menu, several from the selection bar of the management tab. In the management tab an administrator selects any current access item; **Open for requests** applies to the selected items closed to requests.
- **Catalog (`/catalog`) and its management tab** share the item summary block (title link, level tag hidden when it matches the title case-insensitively, metadata line, description, and tags) and note-free group headers (title and count only). The metadata line omits the system name under a system group header and hides the item code when the item has a distinct title, nonblank description, and level tag, or when every word of the code already appears in the title, level tag, or application group header; if both parts are omitted, the line is hidden. Catalog lists do not show a Holders column — holders live on the resource card (`/catalog/:id`).
- **Request flow (Steps 1–3):**
  - *Step 1 (`/catalog` + Cart `SidePanel`):* **Add** selects an item in place and keeps focus on its row action. A sticky bar below the table shows the selection count and recipient, offers **Clear selection**, and opens the cart with **Continue to request**. Recipient selection (`"For me"` vs `"For someone else"`) lives in the cart header because catalog duplicate/pending markers depend on the recipient (`GET /api/catalog?for=<id>`). Cart state persists per user in `localStorage` for 30 days, including across sign-out. Unavailable or retired items remain visible as struck-through rows with a Remove button.
  - *Person picker:* Searches at `>= 2` characters (`250ms` debounce, up to 8 results via `GET /api/people?q=&status=active`). Disabled/offboarding people are excluded; selecting `"For someone else"` is hidden when `requestVisibility` restricts it for the user's role ([ARCHITECTURE.md](./ARCHITECTURE.md) §1).
  - *Step 2 (`/requests/new`):* Perpetual items show text only; fixed/class items show duration chips + native `DateField` with max hint. `"Apply to all with duration"` appears on the first timed item when `>= 2` exist. One shared justification field (hint reflects `requestVisibility`). `"Review request"` stays enabled and validates on click.
  - *Step 3 (`/requests/new/review`):* Key-value check-answers summary with Edit links and `"What happens next"`. Submitting clears the cart and navigates to `/requests/:id` with a toast (Back goes to Catalog).
  - *Cancellation:* Author can cancel the whole request or individual pending items before any decision; recipients cannot cancel requests submitted for them (they surrender granted access via `"Give up access"` in My access).
- **Request detail (`/requests/:id`):** Polls every `5s` while items are pending/in progress (pauses in background tabs). Only `failed` items auto-expand their `ProgressSteps` and failure cause; `"Retry"` / `"Close item"` appear for admins in `"Now"`. Approvers opening another person's request see Approve/Reject inline on eligible items.
- **Approvals:** Single approve is immediate; reject opens a dialog requiring a comment (`>= 10` chars). Batch checkboxes support mixed requests inside one panel; selecting rows disables row buttons until batch selection clears; partial batch failures leave failed items visible with per-item reasons. Two-step privileged items use `TwoApprovals`; own/beneficiary items and already-decided step-1 items stay non-selectable with an explanation. Queue polls every `30s` and surfaces a `"Show N new"` bar instead of shifting rows under the pointer.
- **Home (`/`)** shows active, unexpired access with one tile per valid URL. A label shared by the links supplies the tile name. The catalog item supplies the fallback name, and the URL supplies the host. Search and system filters run locally, and an empty search can continue in the catalog with the same query. Pins stay at the top in pin order and are saved per account in this browser. The **Now** section links to approvals awaiting the owner or admin and to expiring access. Active access without a link remains available in **My access**.
- **My access (`/access`)** groups perpetual grants under `"No expiry"` with an empty duration cell. The `"Extend"` dialog uses native `DateField` (or batch `"Extend both"` from the expiring banner). Reminder links open the dialog at `/access?extend=<grantId>`, including legacy links that redirect from `/?extend=<grantId>`. `"Give up access"` lives in `⋯` and records `given_up` (`"You gave it up"` to the holder). Active database grants with connection data show **How to connect** in the row actions beside **Extend** or **Request again** (wrap between buttons on mobile); it opens a modal dialog that keeps the table row still. The dialog resolves the grant live by ID, closes when the grant disappears, is revoked or the active tab is left, and uses a bottom sheet at `<= 767px`. **Get password** replaces it with the password dialog in one state update — never two dialogs — and focus returns to the row button, or to the search input when the row is gone.
- **People & Person card (`/people`, `/people/:id`):** Offboarded people are hidden by default behind a toggle chip. Card tabs (`Access`, `Requests & activity`, `Owns`, plus `Accounts` and `Sign-in` for admins) respect `accessVisibility` and `requestVisibility` ([ARCHITECTURE.md](./ARCHITECTURE.md) §1).
- **Offboarding:** Triggered from a person card via consequence + login-match dialog; redirects to `/people/:id?tab=offboarding`, polling account disablement and grant revocations, with per-row and batch `"Retry"` for failed steps and a CLI break-glass note once completed.
- **Reconciliation (`/drift`):** Displays the system mode (`observe`, `enforce`, `off`) and any `DOPUSK_RECONCILE_CEILING` override banner (never auto-disables `enforce` via circuit breaker). *Extra access:* `"Accept"` (creates `import` grant), `"Enforce"` (revokes externally), or `"Link to person"` (email-matched picker). *Missing access:* `"Grant again"` / `"Retry"` (no `"Accept"` or `"Revoke"` on missing drift; own account is disabled for the acting admin).
- **Systems & Owners (`/systems/:code`):** System owners save optimistically with a warning dialog when removing the last owner; resource views show inherited system owners as read-only chips alongside item-level owners. Certificate values (PEM) on the Connection card are shown as a compact summary — subject, SHA-256 fingerprint and validity — with Copy and Download; the full text sits in a collapsed block. A PEM value that does not parse as a certificate stays collapsed with Copy.
- **Settings (`/settings`):** Explicit save only (never auto-save): dirty rows show a dot and trigger a sticky bottom bar, navigating away prompts to stay/discard, Save shows a `before → after` diff summary dialog with tightening impact notes, and `stale_revision` conflicts display remote vs unsaved local values with Reload.
- **Name-based hierarchy:** On supported system cards, the editor accepts up to three ordered naming patterns with built-in choices and a custom field. The preview shows recognized groups and skipped items with reasons, link changes, and affected people. The Role levels panel in Settings edits the shared dictionary and previews link changes per system. Both panels require a successful preview for the exact draft before saving. Field errors keep the draft. A hierarchy revision conflict offers a reload of the saved settings before restarting the edit.
- **Users & Roles, Onboarding, Catalog management, Audit:** Admins cannot change their own role, block themselves, or remove/block the last admin; user sessions open in a `SidePanel` (`?sessions=<id>`). Onboarding provisions the external account only after the first item passes all approval steps. Retiring a catalog item cancels pending grant/extension items with fixed `retired` copy. Audit log shows a filterable table globally and vertical `ActivityLog` on object cards.
- **Catalog import (`/admin/import`):** The GitLab preview keeps parents before descendants across catalog states. Indent each name and path by depth, with a cap to preserve reading space. Search and state filters retain each matching row's depth. Show direct members and the three coverage counts in labeled columns, with the same labels on mobile cards. Mark and preselect recommended new objects. Require an explicit level for each selected object without a suggestion.

---

## 7. Graphics (`dopusk-art`)

All state illustrations, avatars, and system marks are generated deterministically as inline SVG by `packages/ui/src/art/dopusk-art.ts` and rendered as React elements by `packages/ui/src/components/Art.tsx` (no raw HTML injection). Every motif derives from the `"d-key"` sign (`32`-unit grid, `4`-unit stroke, `butt` caps, `miter` joins, `--art-tint` for absent parts, terracotta `--accent` only on one key-bit pair).

- **State illustrations (`StateArt` / `EmptyState`):** Use Direction B (`dir: "B"`) and only these six names: `empty`, `search`, `forbidden`, `notfound`, `done`, `clear` (`failed`, `stale`, `expired`, `waiting` and Direction A are unused in the UI). Sizes: `128×96` (`.art-l`) in wide blocks, `64×48` (`.art-s`) on mobile or `320px` columns; never below `48px`. Show at most one illustration per screen and only in large empty/full-page blocks (`EmptyState` `variant="block"`). Block errors, toasts, banners, dialogs, stale snapshots, loading skeletons, and narrow cards use icons or `EmptyState variant="inline"`. Decorative (`aria-hidden="true"`).
- **Avatars (`Avatar`):** Seeded by `login` (falling back to `id`) at `24`, `32`, `40`, or `56px` (`24` in tables/metadata, `32` in list rows, `40` in card headers, `56` in profile headers). Kinds: `person` (6 deterministic palette triplets `--av0..5-{bg,pt,fg}` with `>= 7:1` label contrast), `service` (neutral `--sunken`, lowercase mono initials), `external` (unfilled `--field` border). Never colored by status or terracotta.
- **System marks & favicons (`SystemMark`):** `12` monochrome glyphs (`0..11`, `--ink` on `--sunken`) selected once via `pickSystemGlyph` and stored in `target_system.mark` (overridable via `systems[].mark` in config). If a cached favicon exists (`/api/systems/:code/icon`, PNG/ICO `<= 64 KiB`), `SystemMark` displays it on a `--card` tile with `--line` border and falls back to the glyph on load failure. Always shown next to the system name.
- **Logo assets:** Brand wordmarks, sign SVGs, app icons, and PNG exports live in [`docs/design/logo/`](./design/logo/index.md).
- **Prohibited in graphics:** rounded line caps/dots, green/red inside state art, gradients, shadows, third-party logos in code, human faces/characters, decorative sparkles/confetti, raster images (other than cached system favicons), and text inside SVG (except `404`).
