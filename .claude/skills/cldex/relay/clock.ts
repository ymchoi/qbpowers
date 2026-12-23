import { setTimeout } from "node:timers/promises";

export type Clock = {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export const systemClock: Clock = {
  now: Date.now,
  async sleep(ms, signal) {
    try {
      await setTimeout(ms, undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  },
};

export async function withDeadline<T>(
  clock: Clock,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const timer = new AbortController();
  const elapsed = clock.sleep(ms, timer.signal).then(() => {
    if (!timer.signal.aborted) deadline.abort(new Error(`Timed out after ${ms} ms`));
  });
  try {
    return await run(deadline.signal);
  } finally {
    timer.abort();
    await elapsed;
  }
}
