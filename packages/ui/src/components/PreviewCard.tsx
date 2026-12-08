import { PreviewCard as BasePreviewCard } from "@base-ui/react/preview-card";
import type { ReactNode } from "react";

export interface PreviewCardProps {
  trigger: ReactNode;
  children: ReactNode;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom" | "left" | "right";
  sideOffset?: number;
  delay?: number;
  closeDelay?: number;
  className?: string;
}

export function PreviewCard({
  trigger,
  children,
  align = "start",
  side = "bottom",
  sideOffset = 6,
  delay = 150,
  closeDelay = 150,
  className,
}: PreviewCardProps) {
  const popupClass = className ? `preview-card-popup ${className}` : "preview-card-popup";

  return (
    <BasePreviewCard.Root>
      <BasePreviewCard.Trigger
        delay={delay}
        closeDelay={closeDelay}
        render={<span className="preview-card-trigger" />}
      >
        {trigger}
      </BasePreviewCard.Trigger>
      <BasePreviewCard.Portal>
        <BasePreviewCard.Positioner
          className="preview-card-positioner"
          side={side}
          align={align}
          sideOffset={sideOffset}
        >
          <BasePreviewCard.Popup className={popupClass}>{children}</BasePreviewCard.Popup>
        </BasePreviewCard.Positioner>
      </BasePreviewCard.Portal>
    </BasePreviewCard.Root>
  );
}
