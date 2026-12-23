import { WORKER_CAP } from "./api.ts";
import type { Clock } from "./clock.ts";

const QUEUE_EXPIRY_MS = 30_000;

type Waiter = { wake: AbortController; request: AbortSignal };
type Queued = {
  lastAskedAt: number;
  waiters: Set<Waiter>;
  state: "queued" | "granted" | "released";
};

export class Slots {
  readonly #clock: Clock;
  readonly #holders = new Set<string>();
  readonly #queue = new Map<string, Queued>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  holds(id: string): boolean {
    return this.#holders.has(id);
  }

  async acquire(id: string, holdMs: number, request: AbortSignal): Promise<boolean> {
    if (request.aborted) return false;
    if (this.#holders.has(id)) return true;
    this.sweep();
    const entry: Queued = this.#queue.get(id) ?? {
      state: "queued",
      lastAskedAt: this.#clock.now(),
      waiters: new Set(),
    };
    this.#queue.set(id, entry);
    entry.lastAskedAt = this.#clock.now();
    const waiter = { wake: new AbortController(), request };
    entry.waiters.add(waiter);
    this.#grantAvailable();
    try {
      if (entry.state === "queued" && holdMs > 0) {
        await this.#clock.sleep(holdMs, AbortSignal.any([request, waiter.wake.signal]));
      }
      return entry.state === "granted";
    } finally {
      entry.waiters.delete(waiter);
    }
  }

  release(id: string): void {
    this.#holders.delete(id);
    const entry = this.#queue.get(id);
    if (entry) this.#dequeue(id, entry, "released");
    this.sweep();
  }

  sweep(): void {
    const cutoff = this.#clock.now() - QUEUE_EXPIRY_MS;
    for (const [id, entry] of this.#queue) {
      if (entry.lastAskedAt <= cutoff && !this.#hasRequest(entry))
        this.#dequeue(id, entry, "released");
    }
    this.#grantAvailable();
  }

  #hasRequest(entry: Queued): boolean {
    return [...entry.waiters].some((waiter) => !waiter.request.aborted);
  }

  #grantAvailable(): void {
    for (const [id, entry] of this.#queue) {
      if (this.#holders.size === WORKER_CAP || !this.#hasRequest(entry)) return;
      this.#holders.add(id);
      this.#dequeue(id, entry, "granted");
    }
  }

  #dequeue(id: string, entry: Queued, state: Queued["state"]): void {
    this.#queue.delete(id);
    entry.state = state;
    for (const waiter of entry.waiters) waiter.wake.abort();
  }
}
