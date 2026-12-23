import type {
  CommentaryMessage,
  CommentaryPage,
  Tier,
  TurnFailure,
  TurnOutcome,
  TurnPollResponse,
  TurnStartRequest,
  TurnStartResult,
  TurnState,
} from "./api.ts";
import { commentaryMessage, commentaryPage } from "./commentary.ts";
import {
  AppServer,
  AppServerExit,
  AppServerRpcError,
  rpcObject,
  rpcString,
  type AppServerCommand,
  type Log,
} from "./app-server.ts";
import { withDeadline, type Clock } from "./clock.ts";
import { isObject, messageOf, type JsonObject } from "./json.ts";
import { RUN_RULES } from "./run-rules.ts";
import { normalizeSchema } from "./schema.ts";

type CodexFailure = Pick<TurnFailure, "message"> & {
  kind: "usage_limit" | "policy" | "turn_error";
};
type Terminal = { status: "completed" | "interrupted" | "failed"; failure: CodexFailure | null };
type Attempt = {
  id: string | null;
  ended: boolean;
  end: ReturnType<typeof Promise.withResolvers<Terminal | null>>;
  error: CodexFailure | null;
  finalText: string | null;
  unphasedText: string | null;
  lastText: string | null;
  fragment: { id: string; text: string } | null;
  commentary: CommentaryMessage[];
};
type Opened = { server: AppServer; attempt: Attempt; threadId: string; tier: Tier };
type Archiving = { retries: AbortController; done: Promise<void> };
type Turn = {
  state: TurnState;
  threadId: string | null;
  server: AppServer | null;
  attempt: Attempt | null;
  opening: Promise<Opened> | null;
  stopping: Promise<void> | null;
  previousText: string | null;
  waiters: Set<AbortController>;
};

const TERMINALS = "thread/backgroundTerminals";
const CLEAN_MS = 3_000;
const ARCHIVE_ATTEMPT_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000];

function input(text: string): JsonObject[] {
  return [{ type: "text", text, text_elements: [] }];
}

function textSoFar(turn: Turn): string | null {
  const fragment = turn.attempt?.fragment?.text;
  return fragment?.trim() ? fragment : (turn.attempt?.lastText ?? turn.previousText);
}

function collectItem(attempt: Attempt, item: JsonObject): void {
  if (item.type !== "agentMessage") return;
  const text = rpcString(item.text, "agentMessage.text");
  if (attempt.fragment?.id === item.id) attempt.fragment = null;
  if (item.phase === "final_answer") attempt.finalText = text;
  if (item.phase == null) attempt.unphasedText = text;
  if (text.trim()) attempt.lastText = text;
}

function codexFailure(value: unknown): CodexFailure {
  const { codexErrorInfo, message } = rpcObject(value, "turn error");
  let kind: CodexFailure["kind"] = "turn_error";
  switch (codexErrorInfo) {
    case "usageLimitExceeded":
      kind = "usage_limit";
      break;
    case "cyberPolicy":
    case "bioPolicy":
    case "misalignmentPolicyViolation":
      kind = "policy";
      break;
  }
  return { kind, message: rpcString(message, "turn error message") };
}

function usageTokens(value: unknown): number {
  const { inputTokens, cachedInputTokens, outputTokens } = rpcObject(
    rpcObject(value, "tokenUsage").total,
    "tokenUsage.total",
  );
  if (
    typeof inputTokens !== "number" ||
    !Number.isSafeInteger(inputTokens) ||
    typeof cachedInputTokens !== "number" ||
    !Number.isSafeInteger(cachedInputTokens) ||
    typeof outputTokens !== "number" ||
    !Number.isSafeInteger(outputTokens) ||
    cachedInputTokens < 0 ||
    inputTokens < cachedInputTokens ||
    outputTokens < 0
  ) {
    throw new Error("Invalid app-server tokenUsage totals");
  }
  return inputTokens - cachedInputTokens + outputTokens;
}

function exceededWindowReset(response: JsonObject): number | null {
  const { primary, secondary } = rpcObject(response.rateLimits, "account rateLimits");
  let reset: number | null = null;
  for (const window of [primary, secondary]) {
    if (window == null) continue;
    const { usedPercent, resetsAt } = rpcObject(window, "rate limit window");
    if (
      typeof usedPercent === "number" &&
      usedPercent >= 100 &&
      typeof resetsAt === "number" &&
      Number.isSafeInteger(resetsAt) &&
      resetsAt > 0
    ) {
      reset = Math.max(reset ?? 0, resetsAt * 1_000);
    }
  }
  return reset;
}

export class CodexTurns {
  readonly #clock: Clock;
  readonly #command: AppServerCommand;
  readonly #log: Log;
  readonly #byWorker = new Map<string, Turn>();
  readonly #activeThreads = new Map<string, Turn>();
  readonly #archiving = new Map<string, Archiving>();
  #server: AppServer | undefined;
  #closing = false;

  constructor(clock: Clock, command: AppServerCommand, log: Log) {
    this.#clock = clock;
    this.#command = command;
    this.#log = log;
  }

  async start(request: TurnStartRequest): Promise<TurnStartResult> {
    const previous = this.#byWorker.get(request.id);
    if (
      previous?.state.state === "running" ||
      (request.conversationId && this.#activeThreads.has(request.conversationId))
    ) {
      return { status: 409, body: { error: "A turn is already running" } };
    }
    let schema: JsonObject | undefined;
    try {
      schema = normalizeSchema(request.outputSchema);
    } catch (error) {
      return { status: 400, body: { kind: "bad_schema", error: messageOf(error) } };
    }

    const previousUsage =
      request.conversationId && previous?.threadId === request.conversationId
        ? previous.state
        : undefined;
    const turn: Turn = {
      state: {
        state: "running",
        tokens: previousUsage?.tokens ?? 0,
        risenAt: previousUsage?.risenAt ?? null,
      },
      threadId: request.conversationId,
      server: null,
      attempt: null,
      opening: null,
      stopping: null,
      previousText: null,
      waiters: new Set(),
    };
    this.#byWorker.set(request.id, turn);
    if (turn.threadId) this.#activeThreads.set(turn.threadId, turn);

    turn.opening = this.#open(turn, request, schema);
    try {
      const opened = await turn.opening;
      const { threadId, tier } = opened;
      void this.#complete(turn, opened, { ...request, tier }, schema).catch((error) =>
        this.#rpcFailed(turn, error),
      );
      return { status: 200, body: { conversationId: threadId, tier } };
    } catch (error) {
      const stopping = turn.stopping;
      if (stopping) await stopping;
      if (this.#byWorker.get(request.id) === turn) this.#byWorker.delete(request.id);
      this.#clearActiveTurn(turn);
      if (stopping)
        return { status: 409, body: { error: "The turn was stopped before it started" } };
      const kind = error instanceof AppServerExit ? "app_server_exit" : "turn_error";
      const message = messageOf(error);
      this.#log(`${kind}: ${message}`);
      return { status: 502, body: { kind, error: message } };
    }
  }

  async poll(
    id: string,
    holdMs: number,
    request: AbortSignal,
  ): Promise<TurnPollResponse | undefined> {
    const turn = this.#byWorker.get(id);
    if (!turn) return undefined;
    if (turn.state.state === "running" && holdMs > 0) {
      const waiter = new AbortController();
      turn.waiters.add(waiter);
      try {
        await this.#clock.sleep(holdMs, AbortSignal.any([request, waiter.signal]));
      } finally {
        turn.waiters.delete(waiter);
      }
    }
    if (turn.state.state === "done") return turn.state;
    const attempt = turn.attempt;
    return attempt?.id
      ? { ...turn.state, commentary: { id: attempt.id, messages: attempt.commentary } }
      : turn.state;
  }

  async steer(id: string, text: string): Promise<boolean | undefined> {
    const turn = this.#byWorker.get(id);
    if (!turn) return undefined;
    const { threadId, attempt, server } = turn;
    if (!threadId || !attempt?.id || attempt.ended || turn.stopping || !server) return false;
    let sent = false;
    try {
      const response = await server.request(
        "turn/steer",
        {
          threadId,
          expectedTurnId: attempt.id,
          input: input(text),
        },
        {
          sent: () => {
            sent = true;
          },
        },
      );
      if (response.turnId !== attempt.id)
        throw new Error("app-server confirmed an unexpected steer turn");
      return true;
    } catch (error) {
      if (
        !sent ||
        (error instanceof AppServerRpcError &&
          error.code !== null &&
          [-32700, -32600, -32601, -32602].includes(error.code))
      ) {
        this.#log(messageOf(error));
        return false;
      }
      throw error;
    }
  }

  async stop(id: string): Promise<boolean> {
    const turn = this.#byWorker.get(id);
    if (!turn) return false;
    if (turn.state.state === "running") {
      const stopping = (turn.stopping ??= this.#interrupt(turn));
      try {
        await stopping;
      } finally {
        if (turn.stopping === stopping) turn.stopping = null;
      }
    }
    return true;
  }

  async close(): Promise<void> {
    this.#closing = true;
    for (const archiving of this.#archiving.values()) archiving.retries.abort();
    await this.#server?.close();
  }

  #appServer(): AppServer {
    if (this.#closing) throw new AppServerExit("The relay is closing");
    return (this.#server ??= new AppServer(
      this.#command,
      this.#log,
      (app, method, params) => this.#notify(app, method, params),
      (app, error) => this.#exited(app, error),
    ));
  }

  async history(
    threadId: string,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<CommentaryPage> {
    const server = this.#appServer();
    await server.ready;
    return commentaryPage(
      await server.request(
        "thread/turns/list",
        {
          threadId,
          cursor,
          limit: 4,
          sortDirection: "desc",
          itemsView: "full",
        },
        { signal },
      ),
    );
  }

  async #open(
    turn: Turn,
    request: TurnStartRequest,
    schema: JsonObject | undefined,
  ): Promise<Opened> {
    const archiving = request.conversationId && this.#archiving.get(request.conversationId);
    if (archiving) {
      archiving.retries.abort();
      await archiving.done;
    }
    const server = this.#appServer();
    turn.server = server;
    await server.ready;
    if (turn.stopping) throw new Error("Turn stopped before thread setup");

    const offered = await this.#offeredTier(server, request.model, request.tier);
    if (turn.stopping) throw new Error("Turn stopped before thread setup");
    let tier = offered ?? request.tier;
    let threadId = request.conversationId;
    if (threadId === null || !server.loadedThreads.has(threadId)) {
      const config = await server.threadConfig(request.cwd, request.computerUse);
      if (turn.stopping) throw new Error("Turn stopped before thread setup");
      const settings = {
        cwd: request.cwd,
        model: request.model,
        approvalPolicy: "never",
        serviceTier: tier,
        config,
      };
      const method = threadId === null ? "thread/start" : "thread/resume";
      if (threadId !== null) await this.#unarchiveIfArchived(server, threadId);
      const response = await server.request(
        method,
        threadId === null ? settings : { ...settings, threadId, excludeTurns: true },
      );
      const loadedId = rpcString(
        rpcObject(response.thread, `${method} thread`).id,
        `${method} thread id`,
      );
      if (threadId !== null && threadId !== loadedId)
        throw new Error("app-server resumed a different thread");
      if (offered === null && response.serviceTier !== tier) tier = "default";
      threadId = loadedId;
      server.loadedThreads.add(threadId);
      turn.threadId = threadId;
      if (turn.state.state === "running") this.#activeThreads.set(threadId, turn);
      this.#log(`${method} ${threadId}`);
    }
    if (turn.stopping) throw new Error("Turn stopped before turn/start");
    const text = request.conversationId === null ? RUN_RULES + request.input : request.input;
    return this.#sendTurn(turn, server, threadId, { ...request, tier }, text, schema);
  }

  async #unarchiveIfArchived(server: AppServer, threadId: string): Promise<void> {
    const { data } = await server.request("thread/list", {
      includedThreadIds: [threadId],
      archived: true,
    });
    if (!Array.isArray(data))
      throw new Error("Invalid app-server thread/list data: expected an array");
    if (
      data.some(
        (entry) =>
          rpcString(rpcObject(entry, "thread/list thread").id, "thread/list thread id") ===
          threadId,
      )
    ) {
      await server.request("thread/unarchive", { threadId });
      this.#log(`thread/unarchive ${threadId}`);
    }
  }

  async #offeredTier(server: AppServer, model: string, chosen: Tier): Promise<Tier | null> {
    if (chosen === "default") return "default";
    try {
      const tiers = await withDeadline(this.#clock, 5_000, (signal) =>
        server.modelTiers(model, signal),
      );
      if (tiers) {
        if (chosen === "ultrafast" && tiers.includes("ultrafast")) return "ultrafast";
        return tiers.includes("priority") ? "priority" : "default";
      }
      this.#log(`model/list did not include ${model}, sending ${chosen}`);
    } catch (error) {
      this.#log(`Cannot read model/list for ${model}, sending ${chosen}: ${messageOf(error)}`);
    }
    return null;
  }

  async #sendTurn(
    turn: Turn,
    server: AppServer,
    threadId: string,
    request: TurnStartRequest,
    text: string,
    schema: JsonObject | undefined,
  ): Promise<Opened> {
    const attempt: Attempt = {
      id: null,
      ended: false,
      end: Promise.withResolvers<Terminal | null>(),
      error: null,
      finalText: null,
      unphasedText: null,
      lastText: null,
      fragment: null,
      commentary: [],
    };
    turn.attempt = attempt;
    await server.request(
      "turn/start",
      {
        threadId,
        input: input(text),
        model: request.model,
        effort: request.effort,
        serviceTier: request.tier,
        ...(schema && { outputSchema: schema }),
      },
      {
        received: (result) => {
          attempt.id = rpcString(
            rpcObject(result.turn, "turn/start turn").id,
            "turn/start turn id",
          );
        },
      },
    );
    return { server, threadId, tier: request.tier, attempt };
  }

  async #complete(
    turn: Turn,
    first: Opened,
    request: TurnStartRequest,
    schema: JsonObject | undefined,
  ): Promise<void> {
    let opened = first;
    for (let count = 0; count < 2; count++) {
      const terminal = await opened.attempt.end.promise;
      if (turn.stopping) await turn.stopping.catch(() => undefined);
      if (!terminal || turn.state.state === "done") return;
      const text = opened.attempt.finalText ?? opened.attempt.unphasedText;
      if (terminal.failure || terminal.status === "failed") {
        const { kind, message } = terminal.failure ?? {
          kind: "turn_error",
          message: "Codex reported a failed turn",
        };
        const resetsAt = kind === "usage_limit" ? await this.#rateLimitReset(opened.server) : null;
        if (turn.stopping) await turn.stopping.catch(() => undefined);
        this.#fail(turn, kind, message, resetsAt);
        return;
      }
      if (terminal.status === "interrupted") {
        this.#finish(turn, { state: "done", status: "interrupted", text: textSoFar(turn) });
        return;
      }
      if (text?.trim()) {
        if (schema && !this.#isOutputObject(text)) {
          this.#fail(turn, "bad_output", "Codex final answer is not a JSON object");
        } else {
          this.#finish(turn, { state: "done", status: "completed", text });
        }
        return;
      }
      if (count === 1) {
        this.#fail(turn, "no_answer", "Codex completed twice without an answer");
        return;
      }
      turn.previousText = textSoFar(turn);
      this.#log(`Continuing empty answer in ${opened.threadId}`);
      turn.opening = this.#sendTurn(
        turn,
        opened.server,
        opened.threadId,
        request,
        "Continue and finish the task.",
        schema,
      );
      opened = await turn.opening;
    }
  }

  #isOutputObject(text: string): boolean {
    try {
      return isObject(JSON.parse(text));
    } catch {
      return false;
    }
  }

  async #rateLimitReset(server: AppServer): Promise<number | null> {
    try {
      return await withDeadline(this.#clock, 5_000, async (signal) =>
        exceededWindowReset(await server.request("account/rateLimits/read", undefined, { signal })),
      );
    } catch (error) {
      this.#log(messageOf(error));
      return null;
    }
  }

  async #interrupt(turn: Turn): Promise<void> {
    const opened = await turn.opening?.catch(() => undefined);
    if (opened && turn.state.state === "running") {
      const { server, threadId, attempt } = opened;
      if (!attempt.ended) {
        try {
          await withDeadline(this.#clock, 5_000, (signal) =>
            server.request("turn/interrupt", { threadId, turnId: attempt.id }, { signal }),
          );
        } catch (error) {
          if (!attempt.ended && !(error instanceof AppServerExit)) throw error;
        }
      }
      await this.#cleanTerminals(server, threadId);
    }
    this.#finish(turn, { state: "done", status: "interrupted", text: textSoFar(turn) });
  }

  async #cleanTerminals(server: AppServer, threadId: string): Promise<void> {
    try {
      await withDeadline(this.#clock, CLEAN_MS, async (signal) => {
        const params = { threadId };
        await server.request(`${TERMINALS}/clean`, params, { signal });
        while (!signal.aborted) {
          await this.#clock.sleep(100, signal);
          if (signal.aborted) return;
          const { data } = await server.request(`${TERMINALS}/list`, params, { signal });
          if (!Array.isArray(data)) throw new Error("Invalid app-server background terminal list");
          if (data.length > 0) await server.request(`${TERMINALS}/clean`, params, { signal });
        }
      });
      this.#log(`Cleaned background terminals for ${threadId}`);
    } catch (error) {
      this.#log(messageOf(error));
    }
  }

  #notify(server: AppServer, method: string, params: JsonObject): void {
    if (method === "thread/closed" || method === "thread/archived") {
      server.loadedThreads.delete(rpcString(params.threadId, `${method} threadId`));
      return;
    }
    if (typeof params.threadId !== "string") return;
    const turn = this.#activeThreads.get(params.threadId);
    const attempt = turn?.attempt;
    if (!turn || turn.server !== server || !attempt?.id || attempt.ended) return;
    try {
      this.#turnNotice(turn, attempt, method, params);
    } catch (error) {
      if (method === "turn/completed") this.#fail(turn, "turn_error", messageOf(error));
      else this.#log(messageOf(error));
    }
  }

  #turnNotice(turn: Turn, attempt: Attempt, method: string, params: JsonObject): void {
    if (method === "turn/completed") {
      const completed = rpcObject(params.turn, "turn/completed turn");
      if (rpcString(completed.id, "turn/completed turn id") !== attempt.id) return;
      const { items, status, error } = completed;
      if (status !== "completed" && status !== "interrupted" && status !== "failed") {
        throw new Error("Invalid app-server terminal turn status");
      }
      if (!Array.isArray(items)) throw new Error("Invalid app-server terminal turn items");
      for (const item of items) collectItem(attempt, rpcObject(item, "turn/completed item"));
      const finalError = error == null ? null : codexFailure(error);
      const failure =
        attempt.error && attempt.error.kind !== "turn_error"
          ? attempt.error
          : (finalError ?? attempt.error);
      attempt.ended = true;
      attempt.end.resolve({ status, failure });
      return;
    }
    switch (method) {
      case "item/completed": {
        const id = rpcString(params.turnId, `${method} turnId`);
        if (id !== attempt.id) return;
        const item = rpcObject(params.item, `${method} item`);
        collectItem(attempt, item);
        const message = commentaryMessage(item, params.completedAtMs);
        if (message) {
          attempt.commentary.push(message);
          for (const waiter of turn.waiters) waiter.abort();
        }
        break;
      }
      case "item/agentMessage/delta": {
        const turnId = rpcString(params.turnId, `${method} turnId`);
        if (turnId !== attempt.id) return;
        const id = rpcString(params.itemId, "agentMessage delta itemId");
        const delta = rpcString(params.delta, "agentMessage delta");
        const text = attempt.fragment?.id === id ? attempt.fragment.text + delta : delta;
        attempt.fragment = { id, text };
        break;
      }
      case "thread/tokenUsage/updated": {
        if (rpcString(params.turnId, `${method} turnId`) !== attempt.id) return;
        const tokens = usageTokens(params.tokenUsage);
        const risenAt = tokens > turn.state.tokens ? this.#clock.now() : turn.state.risenAt;
        turn.state = { state: "running", tokens, risenAt };
        break;
      }
      case "error":
        if (rpcString(params.turnId, `${method} turnId`) !== attempt.id) return;
        if (typeof params.willRetry !== "boolean")
          throw new Error("Invalid app-server error.willRetry");
        if (!params.willRetry) attempt.error = codexFailure(params.error);
        break;
    }
  }

  #exited(server: AppServer, error: AppServerExit): void {
    if (this.#server === server) {
      this.#server = undefined;
      for (const archiving of this.#archiving.values()) archiving.retries.abort();
    }
    for (const turn of this.#byWorker.values()) {
      if (turn.server === server && turn.attempt?.id)
        this.#fail(turn, "app_server_exit", error.message);
    }
  }

  #rpcFailed(turn: Turn, error: unknown): void {
    if (!turn.stopping)
      this.#fail(
        turn,
        error instanceof AppServerExit ? "app_server_exit" : "turn_error",
        messageOf(error),
      );
  }

  #fail(
    turn: Turn,
    kind: TurnFailure["kind"],
    message: string,
    resetsAt: number | null = null,
  ): void {
    if (turn.state.state === "done") return;
    this.#log(`${kind}: ${message}`);
    this.#finish(turn, {
      state: "done",
      status: "failed",
      failure: { kind, message, resetsAt },
      text: textSoFar(turn),
    });
  }

  #finish(turn: Turn, state: TurnOutcome): void {
    if (turn.state.state === "done") return;
    const { server, threadId } = turn;
    turn.state = { ...state, tokens: turn.state.tokens, risenAt: turn.state.risenAt };
    this.#clearActiveTurn(turn);
    if (
      !this.#closing &&
      server &&
      threadId &&
      (state.status !== "failed" || state.failure.kind !== "app_server_exit")
    ) {
      const retries = new AbortController();
      this.#archiving.set(threadId, {
        retries,
        done: this.#archive(server, threadId, retries.signal),
      });
    }
  }

  async #archive(server: AppServer, threadId: string, retries: AbortSignal): Promise<void> {
    server.loadedThreads.delete(threadId);
    try {
      for (const delay of ARCHIVE_ATTEMPT_DELAYS_MS) {
        if (delay > 0) await this.#clock.sleep(delay, retries);
        if (retries.aborted) return;
        try {
          await server.request("thread/archive", { threadId });
          this.#log(`thread/archive ${threadId}`);
          return;
        } catch (error) {
          this.#log(`Cannot archive ${threadId}: ${messageOf(error)}`);
          if (error instanceof AppServerExit) return;
        }
      }
      this.#log(
        `Giving up archiving ${threadId} after ${ARCHIVE_ATTEMPT_DELAYS_MS.length} attempts`,
      );
    } finally {
      this.#archiving.delete(threadId);
    }
  }

  #clearActiveTurn(turn: Turn): void {
    if (turn.threadId && this.#activeThreads.get(turn.threadId) === turn)
      this.#activeThreads.delete(turn.threadId);
    turn.attempt?.end.resolve(null);
    turn.attempt = null;
    turn.opening = null;
    turn.server = null;
    turn.previousText = null;
    for (const waiter of turn.waiters) waiter.abort();
    turn.waiters.clear();
  }
}
