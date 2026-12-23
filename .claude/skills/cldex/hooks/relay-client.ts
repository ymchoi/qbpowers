import type { EngineInterface, TurnStepThinkingChunk } from "claude-code";
import { API_VERSION, isTier, isTimestamp, TOKEN_ENV } from "../relay/api";
import type {
  CommentaryPage,
  CommentaryTurn,
  RelayReady,
  RelayRunner,
  SleepRequest,
  SlotAcquireRequest,
  SlotReleaseRequest,
  SteerRequest,
  TurnPollResponse,
  TurnStartError,
  TurnStartRequest,
  TurnStartResponse,
  TurnState,
  TurnStopResponse,
} from "../relay/api";
import type { RelayAddress, TurnLease } from "../types/index.d.ts";
import { isObject, RUNNER_NAMES } from "./routing";

const RELAY = { plugin: "cldex", key: "relay" } as const;
const HOLD_MS = 3000;
const CALL_TIMEOUT_MS = 10_000;
const TURN_START_TIMEOUT_MS = 30_000;
const TURN_STOP_TIMEOUT_MS = TURN_START_TIMEOUT_MS + CALL_TIMEOUT_MS;
const CODEX_START_GAP_MS = 5000;
const CODEX_START = "last-codex-start";
const LEAVE_CALL_MS = 300;
let discovery: Promise<RelayAddress> | undefined;
let announcedRelay: RelayAddress | null | undefined;
let lastRelay: RelayAddress | undefined;

type ShowProgress = (text: string) => AsyncGenerator<TurnStepThinkingChunk, void>;

export class RelayUnavailable extends Error {}

type SteerOutcome =
  { status: "accepted" | "undelivered" } | { status: "uncertain"; reason: string };

function connectionRefused(error: unknown): boolean {
  return error instanceof RelayUnavailable && error.message.includes("ECONNREFUSED");
}

export class RelayHttpError extends Error {
  constructor(
    readonly status: number,
    path: string,
    readonly body: unknown,
  ) {
    const detail = isObject(body) && typeof body.error === "string" ? body.error : String(status);
    super(`relay ${path}: ${detail}`);
  }
}

export async function findRelay($: EngineInterface, signal?: AbortSignal): Promise<RelayAddress> {
  if (signal?.aborted) throw signal.reason;
  if (discovery) return discovery;
  const pending = discoverRelay($, signal);
  discovery = pending;
  try {
    return (lastRelay = await pending);
  } finally {
    discovery = undefined;
  }
}

export function relayAnnounced(value: RelayAddress | "launching" | null): void {
  announcedRelay = value === "launching" ? undefined : value;
}

async function discoverRelay($: EngineInterface, signal?: AbortSignal): Promise<RelayAddress> {
  const { value, version } = await $.state.get(RELAY);
  if (value && value !== "launching" && (await healthy($, value))) return value;
  if (
    !value &&
    lastRelay &&
    (await healthy($, lastRelay)) &&
    (await $.state.set(RELAY, lastRelay, { ifVersion: version })).isSet
  )
    return lastRelay;
  if (
    value === "launching" ||
    !(await $.state.set(RELAY, "launching", { ifVersion: version })).isSet
  ) {
    while (announcedRelay === undefined) await $.clock.sleep(75, { signal });
    if (announcedRelay === null) throw new Error("the relay launcher failed");
    return announcedRelay;
  }
  try {
    const address = await startRelay($);
    await $.state.set(RELAY, address);
    return address;
  } catch (error) {
    await $.state.set(RELAY, null);
    throw error;
  }
}

async function healthy($: EngineInterface, relay: RelayAddress): Promise<boolean> {
  try {
    const result = await relayCall($, relay, "/health", undefined, 1000);
    return (
      isObject(result) &&
      result.ok === true &&
      result.version === API_VERSION &&
      result.pid === relay.pid
    );
  } catch {
    return false;
  }
}

async function startRelay($: EngineInterface): Promise<RelayAddress> {
  const token = crypto.randomUUID();
  const result = await $.process.run(["node", `${$.plugin.root}/relay/launch.ts`], {
    env: { [TOKEN_ENV]: token },
    timeoutMs: 12_000,
  });
  if (result.exitCode !== 0)
    throw new Error(`relay launcher exited ${result.exitCode}: ${result.stderr.trim()}`);
  const output: unknown = JSON.parse(result.stdout);
  if (!isRelayReady(output)) throw new Error("relay launcher returned an invalid address");
  return { ...output, token };
}

function isRelayReady(value: unknown): value is RelayReady {
  return (
    isObject(value) &&
    typeof value.port === "number" &&
    Number.isInteger(value.port) &&
    value.port > 0 &&
    value.port <= 65_535 &&
    typeof value.pid === "number" &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0
  );
}

export async function relayCall(
  $: EngineInterface,
  address: RelayAddress,
  path: string,
  data?: object,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<unknown> {
  const headers = { Authorization: `Bearer ${address.token}`, "Content-Type": "application/json" };
  const http = await $.http
    .fetch(`http://127.0.0.1:${address.port}${path}`, {
      headers,
      timeoutMs,
      redirect: "manual",
      ...(data === undefined ? {} : { method: "POST", body: JSON.stringify(data) }),
    })
    .catch((error: unknown) => {
      throw new RelayUnavailable(`the relay connection ended (${errorText(error)})`);
    });
  if (!http.ok) {
    let result: unknown;
    try {
      result = JSON.parse(http.text);
    } catch {
      throw new RelayHttpError(http.status, path, undefined);
    }
    throw new RelayHttpError(http.status, path, result);
  }
  return JSON.parse(http.text);
}

export async function* takeSlot(
  $: EngineInterface,
  relay: RelayAddress,
  id: string,
  signal: AbortSignal,
  showProgress: ShowProgress,
): AsyncGenerator<TurnStepThinkingChunk, void> {
  while (!signal.aborted) {
    const request: SlotAcquireRequest = { id, holdMs: HOLD_MS };
    const result = await relayCall($, relay, "/slots/acquire", request);
    if (!isObject(result) || typeof result.granted !== "boolean")
      throw new Error("invalid slot reply from the relay");
    if (result.granted) return;
    yield* showProgress("Waiting for a cldex slot.");
  }
  throw signal.reason;
}

export async function releaseSlot(
  $: EngineInterface,
  relay: RelayAddress,
  id: string,
): Promise<TurnStopResponse> {
  const request: SlotReleaseRequest = { id };
  return stoppedTurn(await relayCall($, relay, "/slots/release", request));
}

export async function leaveTurn($: EngineInterface, lease: TurnLease, id: string): Promise<void> {
  const request: SlotReleaseRequest = { id };
  // Do not wait for the stop: session.end gives all hooks 1.5 s together, and the relay finishes it after the caller gives up.
  await Promise.allSettled([
    relayCall($, lease.relay, "/slots/release", request, LEAVE_CALL_MS),
    ...(lease.phase === "codex"
      ? [relayCall($, lease.relay, `/turns/${encodeURIComponent(id)}/stop`, {}, LEAVE_CALL_MS)]
      : []),
  ]);
}

export async function startTurn(
  $: EngineInterface,
  relay: RelayAddress,
  request: TurnStartRequest,
): Promise<TurnStartResponse | TurnStartError> {
  try {
    const reply = await relayCall($, relay, "/turns", request, TURN_START_TIMEOUT_MS);
    if (
      !isObject(reply) ||
      !isTier(reply.tier) ||
      (!isConversationId(reply.conversationId) &&
        !(request.runner === "gemini" && reply.conversationId === null))
    ) {
      throw new Error("invalid turn start reply from the relay");
    }
    return { conversationId: reply.conversationId, tier: reply.tier };
  } catch (error) {
    if (
      error instanceof RelayHttpError &&
      isObject(error.body) &&
      typeof error.body.error === "string"
    ) {
      const { kind } = error.body;
      if (
        (error.status === 400 && kind === "bad_schema") ||
        (error.status === 502 && (kind === "turn_error" || kind === "app_server_exit"))
      ) {
        return { kind, error: error.body.error };
      }
    }
    throw error;
  }
}

export async function* claimCodexStart(
  $: EngineInterface,
  relay: RelayAddress,
  signal: AbortSignal,
  showProgress: ShowProgress,
): AsyncGenerator<TurnStepThinkingChunk, number> {
  while (!signal.aborted) {
    const { value, version } = await $.store.get(CODEX_START, { isVersioned: true });
    const lastStartedAt =
      isObject(value) && typeof value.lastStartedAt === "number" ? value.lastStartedAt : null;
    const now = await $.clock.now();
    const remaining = lastStartedAt === null ? 0 : lastStartedAt + CODEX_START_GAP_MS - now;
    if (remaining > 0) {
      const request: SleepRequest = { ms: remaining };
      await relayCall($, relay, "/sleep", request);
      yield* showProgress("Waiting for the next Codex start.");
      continue;
    }
    if (signal.aborted) break;
    const claim = await $.store.set(CODEX_START, { lastStartedAt: now }, { ifVersion: version });
    if (claim.isSet) return now;
  }
  throw signal.reason;
}

export async function readTurn(
  $: EngineInterface,
  relay: RelayAddress,
  id: string,
): Promise<TurnPollResponse> {
  const reply = await relayCall($, relay, `/turns/${encodeURIComponent(id)}?holdMs=${HOLD_MS}`);
  if (!isTurnState(reply)) throw new Error("invalid turn status from the relay");
  const { commentary, conversationId, ...state } = reply;
  return {
    ...state,
    ...(isConversationId(conversationId) && { conversationId }),
    ...(isCommentaryTurn(commentary) && { commentary }),
  };
}

export async function readHistory(
  $: EngineInterface,
  runner: RelayRunner,
  id: string,
  relay?: RelayAddress,
  cursor?: string,
): Promise<CommentaryPage> {
  const query = cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  const path = `/conversations/${runner}/${encodeURIComponent(id)}/commentary${query}`;
  const reply = await relayCall($, relay ?? (await findRelay($)), path);
  if (
    !isObject(reply) ||
    !Array.isArray(reply.turns) ||
    !reply.turns.every(isCommentaryTurn) ||
    (reply.nextCursor !== undefined && typeof reply.nextCursor !== "string")
  ) {
    throw new Error("invalid commentary history from the relay");
  }
  return { turns: reply.turns, nextCursor: reply.nextCursor };
}

export async function steerTurn(
  $: EngineInterface,
  relay: RelayAddress,
  runner: RelayRunner,
  id: string,
  text: string,
): Promise<SteerOutcome> {
  const request: SteerRequest = { text };
  try {
    const reply = await relayCall($, relay, `/turns/${encodeURIComponent(id)}/steer`, request);
    if (!isObject(reply) || typeof reply.accepted !== "boolean")
      throw new Error("invalid steer reply from the relay");
    return { status: reply.accepted ? "accepted" : "undelivered" };
  } catch (error) {
    if (
      connectionRefused(error) ||
      (error instanceof RelayHttpError && [400, 401, 404].includes(error.status))
    ) {
      return { status: "undelivered" };
    }
    return {
      status: "uncertain",
      reason: `${RUNNER_NAMES[runner]} 스티어 결과를 확인하지 못했습니다. ${errorText(error)}`,
    };
  }
}

export async function stopTurn(
  $: EngineInterface,
  relay: RelayAddress,
  id: string,
): Promise<TurnStopResponse> {
  for (;;) {
    try {
      return stoppedTurn(
        await relayCall(
          $,
          relay,
          `/turns/${encodeURIComponent(id)}/stop`,
          {},
          TURN_STOP_TIMEOUT_MS,
        ),
      );
    } catch (error) {
      if (error instanceof RelayHttpError && (error.status === 401 || error.status === 404))
        return {};
      if (connectionRefused(error)) return {};
      $.ui.log(`turn stop failed: ${errorText(error)}`, { to: "debug" });
    }
    await relayCall($, relay, "/sleep", { ms: 200 }).catch(() => undefined);
  }
}

function isConversationId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function stoppedTurn(value: unknown): TurnStopResponse {
  return isObject(value) && isConversationId(value.conversationId)
    ? { conversationId: value.conversationId }
    : {};
}

function isCommentaryTurn(value: unknown): value is CommentaryTurn {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    Array.isArray(value.messages) &&
    value.messages.every(
      (message) =>
        isObject(message) &&
        typeof message.id === "string" &&
        typeof message.text === "string" &&
        isTimestamp(message.time),
    )
  );
}

function isTurnState(value: unknown): value is TurnState & Record<string, unknown> {
  if (
    !isObject(value) ||
    typeof value.tokens !== "number" ||
    !Number.isSafeInteger(value.tokens) ||
    value.tokens < 0 ||
    !isTimestamp(value.risenAt)
  )
    return false;
  if (value.state === "running") return true;
  if (value.state !== "done") return false;
  if (value.status === "completed") return typeof value.text === "string";
  if (typeof value.text !== "string" && value.text !== null) return false;
  if (value.status === "interrupted") return true;
  const failure = value.failure;
  return (
    value.status === "failed" &&
    isObject(failure) &&
    ["usage_limit", "policy", "app_server_exit", "no_answer", "bad_output", "turn_error"].some(
      (kind) => kind === failure.kind,
    ) &&
    typeof failure.message === "string" &&
    isTimestamp(failure.resetsAt)
  );
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
