export const API_VERSION = 17;
export const WORKER_CAP = 32;
export const TOKEN_ENV = "CLDEX_RELAY_TOKEN";

export type Tier = "default" | "priority" | "ultrafast";
export type RelayRunner = "codex" | "gemini";

export function isRelayRunner(value: unknown): value is RelayRunner {
  return value === "codex" || value === "gemini";
}

export function isTier(value: unknown): value is Tier {
  return value === "default" || value === "priority" || value === "ultrafast";
}

export type RelayReady = { port: number; pid: number };

export type Health = { ok: true; pid: number; version: number };

export type ApiError = { error: string };

export type SlotAcquireRequest = { id: string; holdMs: number };
export type SlotAcquireResponse = { granted: boolean };
export type SlotReleaseRequest = { id: string };

export type SleepRequest = { ms: number };

export type TurnStartRequest = {
  id: string;
  runner: RelayRunner;
  conversationId: string | null;
  priorTokens?: number;
  input: string;
  model: string;
  effort: string;
  tier: Tier;
  cwd: string;
  outputSchema: unknown;
  computerUse: boolean;
};
export type TurnStartResponse = { conversationId: string | null; tier: Tier };
export type TurnStartError = ApiError & { kind: "bad_schema" | "app_server_exit" | "turn_error" };
export type TurnStartResult =
  | { status: 200; body: TurnStartResponse }
  | { status: 400 | 502; body: TurnStartError }
  | { status: 409; body: ApiError };

export type FailureKind =
  "usage_limit" | "policy" | "app_server_exit" | "no_answer" | "bad_output" | "turn_error";

export type TurnFailure = { kind: FailureKind; message: string; resetsAt: number | null };

export type TurnUsage = { tokens: number; risenAt: number | null };

export type CommentaryMessage = { id: string; time: number | null; text: string };
export type CommentaryTurn = { id: string; messages: CommentaryMessage[] };
export type CommentaryPage = { turns: CommentaryTurn[]; nextCursor?: string };

export function isTimestamp(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15)
  );
}

export type TurnOutcome =
  | { state: "done"; status: "completed"; text: string }
  | { state: "done"; status: "interrupted"; text: string | null }
  | { state: "done"; status: "failed"; failure: TurnFailure; text: string | null };

export type TurnState = TurnUsage & ({ state: "running" } | TurnOutcome);
export type TurnStopResponse = { conversationId?: string };
export type TurnPollResponse = TurnState & TurnStopResponse & { commentary?: CommentaryTurn };

export type SteerRequest = { text: string };
export type SteerResponse = { accepted: boolean };

export type LogResponse = { lines: string[] };
