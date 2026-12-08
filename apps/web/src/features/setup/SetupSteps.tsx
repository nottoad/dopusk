import { CheckIcon, FileTextIcon } from "@dopusk/ui";
import type { SummaryStepId } from "./setupModel";

interface SetupProgressStep {
  id: SummaryStepId;
  label: string;
  done: boolean;
  current: boolean;
  hint?: string;
}

interface SetupSummaryNode {
  label: string;
  done: boolean;
  current: boolean;
}

export interface SetupStepsProps {
  steps: readonly SetupProgressStep[];
  summary: SetupSummaryNode;
  ariaLabel?: string;
}

function stepNodeClass(done: boolean, current: boolean): string {
  if (done && current) return "nd d n";
  if (done) return "nd d";
  if (current) return "nd n";
  return "nd";
}

export function SetupSteps({ steps, summary, ariaLabel }: SetupStepsProps) {
  return (
    <ol className="stp" aria-label={ariaLabel}>
      {steps.map((step) => (
        <li
          key={step.id}
          data-step={step.id}
          data-done={step.done ? "true" : "false"}
          aria-current={step.current ? "step" : undefined}
        >
          <div className="rail">
            <span className={stepNodeClass(step.done, step.current)} aria-hidden="true">
              {step.done ? <CheckIcon size={10} /> : null}
            </span>
            <span className={step.done ? "ln d" : "ln"} aria-hidden="true" />
          </div>
          <div className="col gap-ui-4">
            <span className={step.current ? "b" : undefined}>{step.label}</span>
            {!step.done && step.hint ? <span className="sm mu">{step.hint}</span> : null}
          </div>
        </li>
      ))}
      <li
        key="summary"
        data-step="summary"
        data-summary="true"
        data-done={summary.done ? "true" : "false"}
        aria-current={summary.current ? "step" : undefined}
      >
        <div className="rail">
          <span
            className={summary.current ? "st now" : summary.done ? "st" : "st mu"}
            aria-hidden="true"
          >
            <FileTextIcon size={16} />
          </span>
        </div>
        <div className="col gap-ui-4">
          <span className={summary.current ? "b" : "mu"}>{summary.label}</span>
        </div>
      </li>
    </ol>
  );
}
