import type { CSSProperties, ReactNode } from "react";
import { Skeleton } from "./Skeleton";
import { Summary, type SummaryProps } from "./Summary";

export interface PageHeadProps {
  className?: string;
  crumbs?: ReactNode;
  title: ReactNode;
  lead?: ReactNode;
  reserveLead?: boolean;
  who?: ReactNode;
  summary?: SummaryProps;
  actions?: ReactNode;
  tabs?: ReactNode;
}

function PageHeadFrame({
  className,
  crumbs,
  title,
  lead,
  who,
  summary,
  actions,
  tabs,
  busy,
}: PageHeadProps & { busy?: boolean }) {
  return (
    <header className={className ? `page-head ${className}` : "page-head"} aria-busy={busy}>
      <div className="ph-main">
        <div className="ph-text">
          {crumbs ? <div className="crumbs">{crumbs}</div> : null}
          {title}
          {lead}
          {who ? <div className="who">{who}</div> : null}
        </div>
        {summary ? <Summary {...summary} /> : null}
        {actions ? <div className="ph-acts">{actions}</div> : null}
      </div>
      {tabs ? <div className="ph-tabs">{tabs}</div> : null}
    </header>
  );
}

export function PageHead({ title, lead, reserveLead, ...props }: PageHeadProps) {
  return (
    <PageHeadFrame
      {...props}
      title={<h1 className="h1">{title}</h1>}
      lead={lead || reserveLead ? <p className="lead">{lead}</p> : null}
    />
  );
}

export interface PageHeadSkeletonProps {
  className?: string;
  summaryLabel: string;
  titleMark?: "person" | "system";
  crumbs?: boolean;
  lead?: boolean;
  who?: boolean;
  actions?: boolean | "desktop";
  tabs?: boolean;
}

export function PageHeadSkeleton({
  className,
  summaryLabel,
  titleMark,
  crumbs,
  lead,
  who,
  actions,
  tabs,
}: PageHeadSkeletonProps) {
  return (
    <PageHeadFrame
      className={className}
      busy
      crumbs={crumbs && <Skeleton className="max-w-(--size-120)" />}
      title={
        <div className="h1">
          <div className={titleMark ? "ph-ttl" : "ph-sk-line"}>
            {titleMark === "person" ? (
              <Skeleton className="size-(--size-56) shrink-0 rounded-full" />
            ) : titleMark === "system" ? (
              <Skeleton className="size-ui-32 shrink-0" />
            ) : null}
            <Skeleton className="h-(--size-20) max-w-(--size-240)" />
          </div>
        </div>
      }
      lead={
        lead && (
          <div className="lead ph-sk-line">
            <Skeleton className="h-ui-12 max-w-(--size-320)" />
          </div>
        )
      }
      who={who && <Skeleton className="max-w-(--size-160)" />}
      summary={{ state: "loading", label: summaryLabel }}
      actions={
        actions && (
          <Skeleton className={actions === "desktop" ? "ph-sk-action d-only" : "ph-sk-action"} />
        )
      }
      tabs={
        tabs && (
          <div className="ph-sk-tabs">
            <Skeleton className="max-w-ui-80" />
            <Skeleton className="max-w-ui-80" />
          </div>
        )
      }
    />
  );
}

export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={className ? `panel ${className}` : "panel"}>{children}</section>;
}

export interface PanelHeaderProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  tools?: boolean;
  children?: ReactNode;
}

export function PanelHeader({
  title,
  subtitle,
  actions,
  tools = false,
  children,
}: PanelHeaderProps) {
  return (
    <div className={tools ? "panel-h tools" : "panel-h"}>
      {children ?? (
        <>
          {title ? <h2 className="h2">{title}</h2> : null}
          {subtitle ? <span className="mu">{subtitle}</span> : null}
          <span className="sp" />
          {actions ?? null}
        </>
      )}
    </div>
  );
}

export function PanelBody({
  children,
  pad = false,
  clip = false,
  className,
}: {
  children: ReactNode;
  pad?: boolean;
  clip?: boolean;
  className?: string;
}) {
  const classes = ["panel-b", pad ? "pad" : "", clip ? "clip" : "", className ?? ""]
    .filter(Boolean)
    .join(" ");
  return <div className={classes}>{children}</div>;
}

export function PanelFooter({
  count,
  note,
  actions,
  children,
}: {
  count?: ReactNode;
  note?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  if (children) {
    return <div className="panel-f">{children}</div>;
  }
  if (count !== undefined || actions !== undefined) {
    const hasText = count !== undefined || Boolean(note);
    return (
      <div className="panel-f ctl">
        {hasText ? (
          <div className="pf-txt">
            {count !== undefined ? <span>{count}</span> : null}
            {note ? <span>{note}</span> : null}
          </div>
        ) : null}
        {actions ? <div className="row gap-ui-8 flex-wrap">{actions}</div> : null}
      </div>
    );
  }
  return <p className="panel-f">{note}</p>;
}

export function GroupHeader({
  title,
  count,
  note,
  first = false,
}: {
  title: string;
  count?: number;
  note?: string;
  first?: boolean;
}) {
  return (
    <div className={first ? "grp first" : "grp"}>
      <b>{title}</b>
      {count !== undefined ? <span className="gc">{count}</span> : null}
      <span className="sp" />
      {note ? <span className="gn">{note}</span> : null}
    </div>
  );
}

export interface TermBarProps {
  dateLabel: string;
  remainingLabel: string;
  ratio: number;
  tone?: "default" | "warn" | "err";
}

export function TermBar({ dateLabel, remainingLabel, ratio, tone = "default" }: TermBarProps) {
  const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  const tbarClass = tone === "default" ? "tbar" : `tbar ${tone}`;

  return (
    <div className="term">
      <div className="term-b">
        <span className="mono">{dateLabel}</span>
        <span className={tbarClass} aria-hidden="true">
          <i style={{ "--term-progress": `${pct}%` } as CSSProperties} />
        </span>
      </div>
      <span className="sm mu">{remainingLabel}</span>
    </div>
  );
}

export function SkeletonRows({ rows = 4 }: { rows?: number }) {
  return (
    <div className="sk-rows" aria-busy="true">
      {Array.from({ length: rows }, (_, idx) => (
        <div key={idx} className="li">
          <Skeleton className="size-ui-32" />
          <div className="col flex-fill gap-ui-4">
            <Skeleton className={idx % 2 === 0 ? "w-9/20" : "w-3/5"} />
            <Skeleton className="w-3/10" />
          </div>
          <Skeleton className="w-ui-80" />
        </div>
      ))}
    </div>
  );
}

export interface BannerProps {
  tone: "warn" | "err";
  children: ReactNode;
  action?: ReactNode;
}

export function Banner({ tone, children, action }: BannerProps) {
  return (
    <div className={`ban ${tone}`} role={tone === "err" ? "alert" : "status"}>
      <span className="ban-tx">{children}</span>
      {action ? <span>{action}</span> : null}
    </div>
  );
}
