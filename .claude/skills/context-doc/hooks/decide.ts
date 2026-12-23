import type { Interval } from "../types";

export const CYCLE_SHARE = 0.85;

export type CycleDecision = { isStart: true } | { isStart: false; why: string };

export function decideCycle(
  used: number | undefined,
  threshold: number | undefined,
): CycleDecision {
  if (used === undefined) return { isStart: false, why: "no context reading yet" };
  if (threshold === undefined) return { isStart: false, why: "no auto-compaction threshold" };
  if (used >= CYCLE_SHARE * threshold) return { isStart: true };
  return { isStart: false, why: "below the cycle threshold" };
}

export function isLightenDue(
  interval: Interval,
  compactions: number,
  lastLighten: number,
): boolean {
  return interval !== "off" && compactions - lastLighten >= Number(interval);
}

export function isOrdinaryCompactionRefusal(error: unknown): boolean {
  return String(error).includes("a turn is in flight");
}
