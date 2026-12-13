/**
 * Two-step progress indicator for the direction-first brand panel. Step 1
 * authors the complete identity; step 2 refines the mark, previews applications,
 * and exports. Logo generation is optional and never gates the free kit.
 */
export function StepIndicator({
  step,
  kitReady,
}: {
  step: 1 | 2;
  kitReady: boolean;
}) {
  return (
    <ol className="brand-steps" aria-label="Brand panel progress">
      <li
        className={step >= 1 ? "active" : ""}
        aria-current={step === 1 ? "step" : undefined}
      >
        <span className="brand-step-num tabular">1</span>
        <span>Define the direction</span>
      </li>
      <li
        className={step >= 2 ? "active" : ""}
        aria-current={step === 2 ? "step" : undefined}
        aria-disabled={step < 2 ? "true" : undefined}
      >
        <span className="brand-step-num tabular">2</span>
        <span>{kitReady ? "Refine & export" : "Refine the identity"}</span>
      </li>
    </ol>
  );
}
