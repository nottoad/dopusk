import {
  Children,
  Fragment,
  isValidElement,
  type MouseEventHandler,
  type ReactNode,
  type Ref,
} from "react";
import { SystemMark } from "./Art";
import { ExternalLinkIcon, PinIcon, StatusIcon } from "./Icons";
import { Skeleton } from "./Skeleton";

const HTTP_AUTHORITY_RE = /^https?:\/\//i;

function safeTileHref(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!HTTP_AUTHORITY_RE.test(trimmed)) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password || url.hostname.length === 0) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function hasVisibleChildren(node: ReactNode): boolean {
  for (const child of Children.toArray(node)) {
    if (isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment) {
      if (hasVisibleChildren(child.props.children)) return true;
      continue;
    }
    return true;
  }
  return false;
}

interface ResourceTileBaseProps {
  name: string;
  host: string;
  href: string;
  openLabel: string;
  glyph?: number;
  glyphSeed?: string;
  expiringLabel?: string;
  expiringTitle?: string;
  rolesLabel?: string;
  onOpen?: MouseEventHandler<HTMLAnchorElement>;
  className?: string;
  pinButtonRef?: Ref<HTMLButtonElement>;
}

type ResourceTilePinProps =
  | {
      onTogglePin: () => void;
      pinLabel: string;
      pinTitle?: string;
      pinned?: boolean;
    }
  | {
      onTogglePin?: undefined;
      pinLabel?: undefined;
      pinTitle?: undefined;
      pinned?: undefined;
    };

export type ResourceTileProps = ResourceTileBaseProps & ResourceTilePinProps;

export function ResourceTile({
  name,
  host,
  href,
  openLabel,
  glyph,
  glyphSeed,
  expiringLabel,
  expiringTitle,
  rolesLabel,
  pinned = false,
  pinLabel,
  pinTitle,
  onTogglePin,
  onOpen,
  className,
  pinButtonRef,
}: ResourceTileProps) {
  const tileClass = className ? `lt ${className}` : "lt";
  const safeHref = safeTileHref(href);
  const hasMeta = Boolean(expiringLabel || rolesLabel);
  const trimmedPinLabel = pinLabel?.trim();
  const showPin = Boolean(onTogglePin && trimmedPinLabel);

  return (
    <div className={tileClass}>
      <a
        className="lt-a"
        href={safeHref}
        target={safeHref ? "_blank" : undefined}
        rel={safeHref ? "noopener noreferrer" : undefined}
        aria-label={openLabel}
        onClick={onOpen}
      >
        <SystemMark name={glyphSeed ?? name} mark={glyph} size={32} />
        <div className="lt-body">
          <span className="lt-name" title={name}>
            {name}
          </span>
          <span className="lt-host mono mu" title={host}>
            {host}
          </span>
          {hasMeta ? (
            <div className="lt-meta">
              {expiringLabel ? (
                <span className="lt-warn" title={expiringTitle ?? expiringLabel}>
                  <StatusIcon kind="clock" size={12} />
                  <span>{expiringLabel}</span>
                </span>
              ) : null}
              {rolesLabel ? <span className="sm mu cut">{rolesLabel}</span> : null}
            </div>
          ) : null}
        </div>
      </a>
      {showPin && onTogglePin && trimmedPinLabel ? (
        <button
          ref={pinButtonRef}
          type="button"
          className={pinned ? "lt-pin pinned" : "lt-pin"}
          aria-pressed={pinned}
          aria-label={trimmedPinLabel}
          title={pinTitle?.trim() || trimmedPinLabel}
          onClick={onTogglePin}
        >
          <PinIcon size={12} filled={pinned} />
        </button>
      ) : null}
      <span className="lt-ext" aria-hidden="true">
        <ExternalLinkIcon size={12} />
      </span>
    </div>
  );
}

export interface ResourceTilesProps {
  children?: ReactNode;
  loading?: boolean;
  skeletonCount?: number;
  empty?: ReactNode;
  className?: string;
}

export function ResourceTiles({
  children,
  loading = false,
  skeletonCount = 6,
  empty,
  className,
}: ResourceTilesProps) {
  const gridClass = className ? `ltiles ${className}` : "ltiles";

  if (loading) {
    return (
      <div className={gridClass} aria-busy="true">
        {Array.from({ length: skeletonCount }, (_, idx) => (
          <div key={idx} className="lt lt-sk" aria-hidden="true">
            <Skeleton className="lt-sk-mark" />
            <div className="lt-body">
              <Skeleton className="lt-sk-name" />
              <Skeleton className="lt-sk-host" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (!hasVisibleChildren(children) && empty) {
    return <>{empty}</>;
  }

  return <div className={gridClass}>{children}</div>;
}
