import { formatUnitDays, selectPlural } from "@dopusk/i18n";
import {
  Button,
  EmptyState,
  GroupHeader,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PillGroup,
  ResourceTile,
  ResourceTiles,
  SearchIcon,
} from "@dopusk/ui";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n";
import type { LauncherTile } from "./buildLauncherTiles";
import { readPins, writePins } from "./pinsStorage";

const GROUP_THRESHOLD = 9;
const systemKey = (tile: LauncherTile) => `system:${tile.system.code}`;

export function HomeResources({
  personId,
  isAdmin,
  tiles,
  withoutLink,
}: {
  personId: number;
  isAdmin: boolean;
  tiles: LauncherTile[];
  withoutLink: number;
}) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState("");
  const [systemFilter, setSystemFilter] = useState("all");
  const [pins, setPins] = useState(() => readPins(personId));
  const pinButtons = useRef(new Map<string, HTMLButtonElement>());
  const focusPin = useRef<string | null>(null);

  useEffect(() => {
    if (focusPin.current === null) return;
    pinButtons.current.get(focusPin.current)?.focus();
    focusPin.current = null;
  }, [pins]);

  const collator = new Intl.Collator(locale);
  const bySystem = new Map<string, { name: string; tiles: LauncherTile[] }>();
  const sortedTiles = [...tiles].sort(
    (a, b) => collator.compare(a.name, b.name) || collator.compare(a.url, b.url),
  );
  for (const tile of sortedTiles) {
    const key = systemKey(tile);
    const group = bySystem.get(key) ?? { name: tile.system.name, tiles: [] };
    group.tiles.push(tile);
    bySystem.set(key, group);
  }
  const groups = [...bySystem].sort(([, a], [, b]) => collator.compare(a.name, b.name));
  const selectedSystem = bySystem.has(systemFilter) ? systemFilter : "all";
  const search = query.trim();
  const normalized = search.toLocaleLowerCase(locale);
  const filtered = (bySystem.get(selectedSystem)?.tiles ?? sortedTiles).filter(
    (tile) =>
      !normalized ||
      [tile.name, tile.host, tile.system.name].some((value) =>
        value.toLocaleLowerCase(locale).includes(normalized),
      ),
  );
  const visibleByUrl = new Map(filtered.map((tile) => [tile.url, tile]));
  const pinnedTiles = pins.flatMap((url) => visibleByUrl.get(url) ?? []);
  const pinnedUrls = new Set(pins);
  const unpinnedTiles = filtered.filter((tile) => !pinnedUrls.has(tile.url));
  const showGroups = tiles.length >= GROUP_THRESHOLD && selectedSystem === "all" && !normalized;
  const unpinnedGroups = groups
    .map(([key, group]) => ({
      key,
      name: group.name,
      tiles: group.tiles.filter((tile) => !pinnedUrls.has(tile.url)),
    }))
    .filter((group) => group.tiles.length > 0);

  function togglePin(url: string) {
    const next = pinnedUrls.has(url) ? pins.filter((pin) => pin !== url) : [...pins, url];
    focusPin.current = url;
    setPins(next);
    writePins(personId, next);
  }

  function renderTile(tile: LauncherTile) {
    const pinned = pinnedUrls.has(tile.url);
    const params = { resource: tile.name };
    const days = tile.daysLeft === undefined ? undefined : formatUnitDays(tile.daysLeft, locale);
    const roles =
      tile.roles > 1
        ? selectPlural(tile.roles, locale, {
            one: t("home.tile.rolesOne", { count: tile.roles }),
            few: t("home.tile.rolesFew", { count: tile.roles }),
            other: t("home.tile.rolesOther", { count: tile.roles }),
          })
        : undefined;
    return (
      <ResourceTile
        key={tile.url}
        name={tile.name}
        host={tile.host}
        href={tile.url}
        glyph={tile.glyph}
        openLabel={t("home.tile.open", params)}
        expiringLabel={tile.daysLeft === 0 ? t("home.tile.today") : days}
        expiringTitle={
          tile.daysLeft === 0
            ? t("home.tile.expiresToday")
            : days && t("home.tile.expiresIn", { days })
        }
        rolesLabel={roles}
        pinned={pinned}
        pinLabel={t(pinned ? "home.tile.unpin" : "home.tile.pin", params)}
        onTogglePin={() => togglePin(tile.url)}
        pinButtonRef={(button) => {
          if (button) pinButtons.current.set(tile.url, button);
          else pinButtons.current.delete(tile.url);
        }}
      />
    );
  }

  return (
    <Panel>
      <PanelHeader
        title={t("home.resources")}
        actions={
          tiles.length > 0 ? (
            <Link to="/catalog" className="btn s">
              {t("requests.requestAccess")}
            </Link>
          ) : undefined
        }
      />
      {tiles.length > 0 ? (
        <PanelHeader tools>
          <div className="fld c fld-filter">
            <SearchIcon />
            <input
              type="search"
              aria-label={t("home.search.aria")}
              placeholder={t("home.search.placeholder")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          {groups.length > 1 ? (
            <PillGroup
              label={t("home.groups.aria")}
              value={selectedSystem}
              onValueChange={setSystemFilter}
              options={[
                { value: "all", label: t("home.groups.all") },
                ...groups.map(([value, group]) => ({
                  value,
                  label: t("home.groups.option", { name: group.name, count: group.tiles.length }),
                })),
              ]}
            />
          ) : null}
        </PanelHeader>
      ) : null}
      <PanelBody>
        {tiles.length === 0 ? (
          withoutLink === 0 ? (
            <EmptyState
              title={t("myAccess.emptyTitle")}
              description={t("home.empty.noAccess")}
              action={
                <Link to="/catalog" className="btn p">
                  {t("myAccess.emptyAction")}
                </Link>
              }
            />
          ) : (
            <EmptyState
              title={t("home.empty.noLinksTitle")}
              description={t("home.empty.noLinks")}
              action={
                <div className="row flex-wrap gap-ui-8">
                  <Link to="/access" className="btn p">
                    {t("home.openMyAccess")}
                  </Link>
                  <Link to="/catalog" className="btn s">
                    {t("myAccess.emptyAction")}
                  </Link>
                  {isAdmin ? (
                    <Link to="/catalog" search={{ tab: "manage" }} className="btn t">
                      {t("nav.catalogAdmin")}
                    </Link>
                  ) : null}
                </div>
              }
            />
          )
        ) : filtered.length === 0 ? (
          <EmptyState
            variant="inline"
            title={t("home.search.empty")}
            action={
              <div className="row flex-wrap gap-ui-8">
                <Link to="/catalog" search={{ q: search || undefined }} className="btn p">
                  {t("home.search.catalog")}
                </Link>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setQuery("");
                    setSystemFilter("all");
                  }}
                >
                  {t("common.resetFilters")}
                </Button>
              </div>
            }
          />
        ) : (
          <>
            {pinnedTiles.length > 0 ? (
              <div>
                <GroupHeader
                  title={t("home.pinned")}
                  count={pinnedTiles.length}
                  note={t("home.pinnedNote")}
                  first
                />
                <ResourceTiles>{pinnedTiles.map(renderTile)}</ResourceTiles>
              </div>
            ) : null}
            {showGroups
              ? unpinnedGroups.map((group, index) => (
                  <div key={group.key}>
                    <GroupHeader
                      title={group.name}
                      count={group.tiles.length}
                      first={index === 0 && pinnedTiles.length === 0}
                    />
                    <ResourceTiles>{group.tiles.map(renderTile)}</ResourceTiles>
                  </div>
                ))
              : unpinnedTiles.length > 0 && (
                  <ResourceTiles>{unpinnedTiles.map(renderTile)}</ResourceTiles>
                )}
          </>
        )}
      </PanelBody>
      {withoutLink > 0 && tiles.length > 0 ? (
        <PanelFooter
          count={selectPlural(withoutLink, locale, {
            one: t("home.withoutLink.one", { count: withoutLink }),
            few: t("home.withoutLink.few", { count: withoutLink }),
            other: t("home.withoutLink.other", { count: withoutLink }),
          })}
          actions={
            <Link to="/access" className="link-u b">
              {t("home.openMyAccess")}
            </Link>
          }
        />
      ) : null}
    </Panel>
  );
}
