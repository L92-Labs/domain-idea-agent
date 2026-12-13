import { isFreeBudgetExhausted, isFreeDailyLimit } from "@/lib/classify-error";
import type { LogoStyle } from "@/lib/api";
import { classifyError } from "@/lib/classify-error";

/**
 * Shared brand-panel types + the style/count control option tables. Kept in
 * one place so the orchestrator, the StyleCountControls, and the various step
 * components import the same `ConceptCount` and `SlotStatus` definitions.
 */

/** Concept-count selector values exposed by the Phase 2 controls (binding). */
export type ConceptCount = 3 | 4 | 6;

export const STYLE_OPTIONS: ReadonlyArray<{ value: LogoStyle; label: string }> = [
  { value: "minimal", label: "Minimal" },
  { value: "playful", label: "Playful" },
  { value: "techy", label: "Techy" },
  { value: "editorial", label: "Editorial" },
  { value: "organic", label: "Organic" },
  { value: "architectural", label: "Architectural" },
];

export const COUNT_OPTIONS: ReadonlyArray<ConceptCount> = [3, 4, 6];

/** Per-slot lifecycle status tracked for the aggregate-failure detector. */
export type SlotStatus = "pending" | "success" | "error";

export type LogoAggregate =
  | { kind: "idle" }
  | { kind: "partial" }
  | { kind: "all-loading" }
  | { kind: "all-failed" };

export type KitStepState = "idle" | "loading" | "success" | "error" | "rate-limit";

/**
 * Roll up the per-slot statuses into a panel-level aggregate. `all-failed` is
 * the terminal state that swaps the grid for a single friendly error block.
 * `partial` (some success, some failure) keeps the grid with inline per-card
 * retries on the failures.
 */
export function computeLogoAggregate(
  count: number,
  statusByIndex: Record<number, SlotStatus>,
): LogoAggregate {
  const slots = Array.from({ length: count }, (_, i) => statusByIndex[i] ?? "pending");
  const hasSuccess = slots.some((s) => s === "success");
  const allSettled = slots.every((s) => s !== "pending");
  const allError = slots.every((s) => s === "error");
  if (allSettled && !hasSuccess && allError) return { kind: "all-failed" };
  if (allSettled && hasSuccess) return { kind: "partial" };
  if (!hasSuccess && slots.every((s) => s === "pending")) return { kind: "all-loading" };
  return { kind: "partial" };
}

/** Pick one representative error from the per-slot error map for classification. */
export function pickAggregateError(errorsByIndex: Record<number, unknown>): unknown {
  // A used-up free budget — the shared pool OR this caller's own fair-share —
  // explains every failure until the UTC reset, so it wins over transient
  // errors (e.g. a racing per-IP 429) when choosing the single message for an
  // all-failed grid.
  const budget = Object.values(errorsByIndex).find(
    (e) => isFreeBudgetExhausted(e) || isFreeDailyLimit(e),
  );
  if (budget) return budget;
  const keys = Object.keys(errorsByIndex).sort((a, b) => Number(a) - Number(b));
  for (const k of keys) {
    const err = errorsByIndex[Number(k)];
    if (err) return err;
  }
  return undefined;
}

/** Map the kit mutation state to the KitStep lifecycle. */
export function kitStateFor(
  data: { kit: unknown } | undefined,
  isPending: boolean,
  error: unknown,
): KitStepState {
  if (isPending) return "loading";
  if (error) {
    const cls = classifyError(error);
    if (cls.kind === "rate-limit") return "rate-limit";
    return "error";
  }
  if (data) return "success";
  return "idle";
}
