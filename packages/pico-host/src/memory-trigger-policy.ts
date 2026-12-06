import { isMemoryContinuationQuery, isShortMemoryQuery } from "./memory-recall-query.js";

export const DEFAULT_RECALL_TRIGGER_NO_HITS = 5;
export const DEFAULT_RECALL_TRIGGER_MAX_SKIPS = 3;

export type AdaptiveTriggerReason =
  | "skip"
  | "selector_history"
  | "skip_cap"
  | "insufficient_misses"
  | "not_predictable";

export interface AdaptiveTriggerDecision {
  readonly skip: boolean;
  readonly reason: AdaptiveTriggerReason;
}

/** Consecutive misses count no_hits and prior adaptive skips; skips count only the tail. */
export function consecutiveTriggerStats(outcomes: readonly string[]): {
  readonly misses: number;
  readonly skips: number;
} {
  let misses = 0;
  let skips = 0;
  for (let index = outcomes.length - 1; index >= 0; index -= 1) {
    const outcome = outcomes[index];
    if (outcome === "no_hits" || outcome === "skipped_trigger" || outcome === "skipped_frequency")
      misses += 1;
    else break;
  }
  for (let index = outcomes.length - 1; index >= 0; index -= 1) {
    if (outcomes[index] !== "skipped_trigger") break;
    skips += 1;
  }
  return { misses, skips };
}

/**
 * Conservative predictor: only skip when the session already missed repeatedly and
 * this turn is continuation/short. A selector topic match or the skip cap forces recall.
 */
export function evaluateAdaptiveTrigger(input: {
  readonly rawPrompt: string;
  readonly outcomes: readonly string[];
  readonly selectorTopicMatch: boolean;
  readonly noHitThreshold?: number;
  readonly maxSkips?: number;
}): AdaptiveTriggerDecision {
  if (input.selectorTopicMatch) return { skip: false, reason: "selector_history" };
  const { misses, skips } = consecutiveTriggerStats(input.outcomes);
  if (misses < (input.noHitThreshold ?? DEFAULT_RECALL_TRIGGER_NO_HITS))
    return { skip: false, reason: "insufficient_misses" };
  if (skips >= (input.maxSkips ?? DEFAULT_RECALL_TRIGGER_MAX_SKIPS))
    return { skip: false, reason: "skip_cap" };
  if (!isMemoryContinuationQuery(input.rawPrompt) && !isShortMemoryQuery(input.rawPrompt))
    return { skip: false, reason: "not_predictable" };
  return { skip: true, reason: "skip" };
}
