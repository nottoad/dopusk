import type { CSSProperties, ReactNode } from "react";
import { Skeleton } from "./Skeleton";

export interface SummarySegment {
  tone: "ink" | "now" | "now-o" | "warn" | "err" | "neutral";
  value: number;
  label: string;
}

interface SummaryFigure {
  figure: string | number;
  unit: string;
  tone?: "default" | "now" | "warn" | "err";
}

type SummaryFoot =
  { segments?: readonly SummarySegment[]; note?: never } | { note: ReactNode; segments?: never };

export type SummaryProps = { label: string } & (
  | { state: "loading" }
  | { state: "unavailable" }
  | ({ state: "ready" } & SummaryFigure & SummaryFoot)
);

export function Summary(props: SummaryProps) {
  const { state, label } = props;
  const loading = state === "loading";
  const unavailable = state === "unavailable";
  const ready = state === "ready" ? props : undefined;
  const tone = ready?.tone;
  const numClass = tone && tone !== "default" ? `sum-n ${tone}` : "sum-n";
  const segments = ready?.segments?.filter((segment) => segment.value > 0);
  const note = ready?.note;

  return (
    <section
      className="summary"
      aria-label={unavailable ? undefined : label}
      aria-hidden={unavailable || undefined}
      aria-busy={loading || undefined}
    >
      {loading ? (
        <div className="sum-top sum-loading">
          <Skeleton className="w-(--size-56) h-ui-24 max-w-full" />
        </div>
      ) : ready ? (
        <div className="sum-top">
          <span className={numClass}>{ready.figure}</span>
          <span className="sum-u" title={ready.unit}>
            {ready.unit}
          </span>
        </div>
      ) : null}
      <div className="sum-foot">
        {loading ? (
          <>
            <Skeleton className="h-(--size-6)" />
            <Skeleton className="h-ui-16 w-3/5" />
          </>
        ) : segments?.length ? (
          <>
            <div className="sbar" aria-hidden="true">
              {segments.map((segment, idx) => (
                <i
                  key={idx}
                  className={segment.tone === "neutral" ? undefined : segment.tone}
                  style={{ "--summary-segment": segment.value } as CSSProperties}
                />
              ))}
            </div>
            <div
              className="sleg"
              title={segments.map(({ value, label }) => `${value} ${label}`).join(", ")}
            >
              {segments.map((segment, idx) => (
                <span key={idx}>
                  <i
                    className={segment.tone === "neutral" ? "sdot" : `sdot ${segment.tone}`}
                    aria-hidden="true"
                  />
                  <b>{segment.value}</b> {segment.label}{" "}
                </span>
              ))}
            </div>
          </>
        ) : note != null ? (
          <div className="sum-note" title={typeof note === "string" ? note : undefined}>
            {note}
          </div>
        ) : null}
      </div>
    </section>
  );
}
