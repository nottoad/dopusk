import type { ReactNode } from "react";
import { Button } from "./Button";
import { SlideDrawer } from "./Drawer";

export type FilterToolbarTier = "wide" | "compact" | "mobile";

export interface FiltersButtonProps {
  label: string;
  activeCount?: number;
  tiers?: readonly FilterToolbarTier[];
  onClick: () => void;
  className?: string;
  ariaLabel?: string;
}

const TIER_CLASS: Record<FilterToolbarTier, string> = {
  wide: "at-wide",
  compact: "at-compact",
  mobile: "at-mobile",
};

export function FiltersButton({
  label,
  activeCount = 0,
  tiers = ["compact", "mobile"],
  onClick,
  className,
  ariaLabel,
}: FiltersButtonProps) {
  const classes = ["tb-filters", ...tiers.map((tier) => TIER_CLASS[tier]), className ?? ""]
    .filter(Boolean)
    .join(" ");

  return (
    <Button
      variant="secondary"
      size="sm"
      className={classes}
      onClick={onClick}
      aria-label={ariaLabel}
      title={activeCount > 0 ? `${label} · ${activeCount}` : label}
    >
      <span>
        {label}
        {activeCount > 0 ? (
          <>
            {" · "}
            <span className="mono">{activeCount}</span>
          </>
        ) : null}
      </span>
    </Button>
  );
}

export interface FiltersDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  closeLabel: string;
  applyLabel: string;
  onApply?: () => void;
  resetLabel: string;
  onReset: () => void;
  canReset?: boolean;
  children: ReactNode;
}

export function FiltersDrawer({
  open,
  onOpenChange,
  title,
  closeLabel,
  applyLabel,
  onApply,
  resetLabel,
  onReset,
  canReset = true,
  children,
}: FiltersDrawerProps) {
  return (
    <SlideDrawer
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      closeLabel={closeLabel}
      footer={
        <>
          <Button
            variant="primary"
            size="lg"
            onClick={() => {
              if (onApply) {
                onApply();
              } else {
                onOpenChange(false);
              }
            }}
          >
            {applyLabel}
          </Button>
          <Button variant="tertiary" size="md" disabled={!canReset} onClick={onReset}>
            {resetLabel}
          </Button>
        </>
      }
    >
      <div className="filters-drawer-body">{children}</div>
    </SlideDrawer>
  );
}
