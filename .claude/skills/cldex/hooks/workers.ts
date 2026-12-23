import type { EngineInterface } from "claude-code";
import type { KeptWorker, Worker, WorkerRecord, WorkerRun } from "../types/index.d.ts";

const ORDER = { plugin: "cldex", key: "workerOrder" } as const;
const MAX_WORKERS = 200;
const MAX_RECORD_SIZE = 100_000;
const WORKER_BUDGET = 390_000;
const RECORD_OVERHEAD = 128;
export const IDLE_RUN: WorkerRun = {
  waiting: false,
  progress: null,
  startedAt: null,
  tokens: 0,
  risenAt: null,
};

export function workerRecord(kept: KeptWorker): Worker {
  if ("conversationId" in kept) return kept;
  const { threadId, ...worker } = kept;
  return { ...worker, conversationId: threadId };
}

export async function keepWorker($: EngineInterface, id: string, worker: Worker): Promise<boolean> {
  const size = new TextEncoder().encode(JSON.stringify(worker)).length + RECORD_OVERHEAD;
  if (size > MAX_RECORD_SIZE) return false;
  for (;;) {
    const { value: order = [], version } = await $.state.get(ORDER);
    let total = order.reduce((sum, entry) => sum + entry.size, size);
    let count = order.length + 1;
    const pruned = new Set<WorkerRecord>();
    if (total > WORKER_BUDGET || count > MAX_WORKERS) {
      const running = new Set(
        (await $.agent.list())
          .filter((agent) => agent.taskStatus === "running" || agent.taskStatus === "pending")
          .map((agent) => agent.id),
      );
      for (const entry of order) {
        if (total <= WORKER_BUDGET && count <= MAX_WORKERS) break;
        if (running.has(entry.id)) continue;
        pruned.add(entry);
        total -= entry.size;
        count--;
      }
      if (total > WORKER_BUDGET || count > MAX_WORKERS) return false;
    }
    const kept = [...order.filter((entry) => !pruned.has(entry)), { id, size }];
    if (!(await $.state.set(ORDER, kept, { ifVersion: version, lasts: "transcript" })).isSet)
      continue;
    for (const entry of pruned) {
      await $.state.set({ plugin: "cldex", key: "worker", id: entry.id }, null);
    }
    await $.state.set({ plugin: "cldex", key: "worker", id }, worker, { lasts: "transcript" });
    return true;
  }
}
