import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, realpathSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import {
  AcpExit,
  AcpSession,
  agyVersion,
  MALFORMED_AGY_EVENT,
  MINIMUM_AGY_VERSION,
} from "./agy-acp.ts";
import { isAgyId, moveAgyConversation } from "./agy-archive.ts";
import {
  TOKEN_ENV,
  type CommentaryTurn,
  type TurnFailure,
  type TurnOutcome,
  type TurnPollResponse,
  type TurnStartRequest,
  type TurnStartResult,
  type TurnState,
  type TurnStopResponse,
} from "./api.ts";
import type { Log } from "./app-server.ts";
import { withDeadline, type Clock } from "./clock.ts";
import { binDir, isGuardedPlatform } from "./guard-environment.ts";
import { isObject, messageOf, type JsonObject } from "./json.ts";
import {
  descendantStarts,
  processSnapshot,
  runningPids,
  type ProcessSnapshot,
} from "./kill-guard.ts";
import { AGY_RUN_RULES } from "./run-rules.ts";

const STOP_GRACE_MS = 3_000;
const DESCENDANT_POLL_MS = 10;
const CLI_START_FAILURE = "The Gemini worker could not start the Antigravity CLI (agy).";
const CLI_NOT_FOUND =
  "The Gemini worker could not start because the Antigravity CLI (agy) was not found on the relay's PATH.";
const AUTH_EXPIRED = "Authentication expired. Please log back in.";
const DISABLE_AUTO_UPDATE_ENV = "AGY_CLI_DISABLE_AUTO_UPDATE";
const execCommand = promisify(execFile);
type AgyVersion = NonNullable<ReturnType<typeof agyVersion>>;

export type SpawnAgy = (
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: "pipe";
    detached?: boolean;
    windowsHide?: boolean;
  },
) => ChildProcessWithoutNullStreams;

export type ExecAgy = (
  file: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    windowsHide?: boolean;
    signal?: AbortSignal;
  },
) => Promise<{ stdout: string }>;

export type AgyOptions = {
  file?: string;
  args?: readonly string[];
  dataDir?: string;
  platform?: NodeJS.Platform;
  spawn?: SpawnAgy;
  exec?: ExecAgy;
};

type AgyTurn = {
  child: ChildProcessWithoutNullStreams;
  conversationId: string | null;
  archiveId?: string;
  acp?: AcpSession;
  acpResult?: Promise<{ text: string } | { error: unknown }>;
  state: TurnState;
  commentary: CommentaryTurn;
  usageStart: number;
  stepUsage: number;
  fragments: Map<number, string>;
  waiters: Set<AbortController>;
  exit: AbortController;
  closed: Promise<void>;
  finished: Promise<void>;
  receivedEvent: boolean;
  stopping?: Promise<void>;
  result?: JsonObject;
  processError?: string;
  spawnErrorCode?: string;
  stderr: string;
};

function usageTokens(value: unknown): number | undefined {
  if (!isObject(value)) return;
  const { input_tokens: input, output_tokens: output } = value;
  if (
    typeof input !== "number" ||
    typeof output !== "number" ||
    ![input, output].every((count) => Number.isSafeInteger(count) && count >= 0)
  )
    return;
  return input + output;
}

function geminiResetTime(value: unknown): number | null {
  if (!isObject(value) || !isObject(value.command) || !isObject(value.command.data)) return null;
  const { groups } = value.command.data;
  if (!Array.isArray(groups)) return null;
  const buckets = groups.flatMap((group: unknown) =>
    isObject(group) && Array.isArray(group.buckets) ? group.buckets.filter(isObject) : [],
  );
  const resets = buckets
    .filter(
      (bucket) =>
        typeof bucket.id === "string" &&
        bucket.id.startsWith("gemini-") &&
        (bucket.remaining_fraction === 0 || bucket.remaining_amount === 0),
    )
    .flatMap((bucket) =>
      typeof bucket.reset_time === "string" ? [Date.parse(bucket.reset_time)] : [],
    )
    .filter(Number.isFinite);
  return resets.length ? Math.max(...resets) : null;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isPosix(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "linux";
}

export function resolveExecutable(
  file: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform = process.platform,
  stat: (path: string) => Stats = statSync,
): string {
  const windows = platform === "win32";
  const pathKey = windows
    ? (Object.keys(env)
        .sort()
        .find((key) => key.toUpperCase() === "PATH") ?? "PATH")
    : "PATH";
  const entries = (env[pathKey] ?? "").split(windows ? ";" : ":");
  const search = windows ? entries.filter(Boolean) : entries;
  if (
    windows &&
    !Object.keys(env).some((key) => key.toUpperCase() === "NODEFAULTCURRENTDIRECTORYINEXEPATH")
  )
    search.unshift(cwd);
  const searchPath = basename(file) === file;
  const dirs = searchPath ? search : [cwd];
  const names = windows && !extname(file) ? [file + ".com", file + ".exe"] : [file];
  let denied: unknown;
  for (const dir of dirs) {
    const path = windows ? dir.replace(/^(["'])(.*)\1$/, "$2") : dir;
    for (const name of names) {
      const candidate = resolve(cwd, path, name);
      let found = false;
      try {
        if (!stat(candidate).isFile()) continue;
        found = true;
        accessSync(candidate, constants.X_OK);
        return realpathSync(candidate);
      } catch (error) {
        if (windows && searchPath && !found) continue;
        if (!isObject(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR"))
          denied = error;
      }
    }
  }
  throw denied ?? Object.assign(new Error("ENOENT resolving " + file), { code: "ENOENT" });
}

function failure(
  kind: TurnFailure["kind"],
  message: string,
  text: string | null,
  resetsAt: number | null = null,
): TurnOutcome {
  return { state: "done", status: "failed", failure: { kind, message, resetsAt }, text };
}

export class AgyTurns {
  readonly #clock: Clock;
  readonly #log: Log;
  readonly #file: string;
  readonly #args: readonly string[];
  readonly #dataDir: string;
  readonly #platform: NodeJS.Platform;
  readonly #spawn: SpawnAgy;
  readonly #exec: ExecAgy;
  readonly #starting = new Map<string, AbortController>();
  readonly #byWorker = new Map<string, AgyTurn>();
  readonly #history = new Map<string, CommentaryTurn[]>();
  readonly #usage = new Map<string, number>();
  readonly #versions = new Map<string, AgyVersion>();
  readonly #versionProbes = new Map<string, Promise<AgyVersion>>();

  constructor(clock: Clock, log: Log, options: AgyOptions) {
    this.#clock = clock;
    this.#log = log;
    this.#file = options.file ?? "agy";
    this.#args = options.args ?? [];
    this.#dataDir = options.dataDir ?? join(homedir(), ".gemini", "antigravity-cli");
    this.#platform = options.platform ?? process.platform;
    this.#spawn = options.spawn ?? spawn;
    this.#exec = options.exec ?? execCommand;
  }

  async start(request: TurnStartRequest): Promise<TurnStartResult> {
    const previous = this.#byWorker.get(request.id);
    if (this.#starting.has(request.id) || previous?.state.state === "running") {
      return { status: 409, body: { error: "A turn is already running" } };
    }
    const starting = new AbortController();
    this.#starting.set(request.id, starting);
    try {
      return await this.#start(request, previous, starting.signal);
    } finally {
      if (this.#starting.get(request.id) === starting) this.#starting.delete(request.id);
    }
  }

  async #start(
    request: TurnStartRequest,
    previous: AgyTurn | undefined,
    signal: AbortSignal,
  ): Promise<TurnStartResult> {
    if (!isPosix(this.#platform) && this.#platform !== "win32") {
      return {
        status: 502,
        body: {
          kind: "turn_error",
          error: "Gemini workers support macOS, Windows and Linux only.",
        },
      };
    }
    const { conversationId, outputSchema, cwd, model } = request;
    const hasSchema = outputSchema != null;
    if (hasSchema && !isObject(outputSchema)) {
      return {
        status: 400,
        body: { kind: "bad_schema", error: "Output schema must be an object" },
      };
    }
    const env = this.#agyEnv(true);
    let file = this.#file;
    if (!hasSchema) {
      try {
        file = resolveExecutable(file, cwd, env);
        const { supported, version } = await this.#probeVersion(file, cwd, env);
        if (signal.aborted) return { status: 409, body: { error: "Turn start was stopped" } };
        if (!supported) {
          const error = `Gemini workers require Antigravity CLI (agy) ${MINIMUM_AGY_VERSION} or newer (found ${version}). Run "agy update".`;
          return { status: 502, body: { kind: "turn_error", error } };
        }
      } catch (cause) {
        this.#log(`agy launch: ${messageOf(cause)}`);
        const notFound = isObject(cause) && cause.code === "ENOENT" && isDirectory(cwd);
        return {
          status: 502,
          body: { kind: "turn_error", error: notFound ? CLI_NOT_FOUND : CLI_START_FAILURE },
        };
      }
    }
    if (conversationId !== null) {
      try {
        if (!isAgyId(conversationId)) throw new Error("Invalid Gemini conversation ID");
        if (!moveAgyConversation(this.#dataDir, conversationId, false)) {
          throw new Error(`Gemini archived database is missing for ${conversationId}`);
        }
        this.#log(`agy restored ${conversationId}`);
      } catch (error) {
        return { status: 502, body: { kind: "turn_error", error: messageOf(error) } };
      }
    }
    try {
      const input = conversationId === null ? AGY_RUN_RULES + request.input : request.input;
      const args = hasSchema
        ? [
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--model",
            model,
            "--dangerously-skip-permissions",
            "--disable-slash-commands",
            "--json-schema",
            JSON.stringify(outputSchema),
          ]
        : ["acp", "--dangerously-skip-permissions"];
      if (hasSchema && conversationId !== null)
        args.splice(-2, 0, "--conversation", conversationId);
      const child = isPosix(this.#platform)
        ? this.#spawn(
            "/bin/sh",
            ["-c", 'CLDEX_KILL_ROOT=$$ exec "$@"', "cldex-agy", file, ...this.#args, ...args],
            {
              cwd,
              env,
              detached: true,
              stdio: "pipe",
            },
          )
        : this.#spawn(file, [...this.#args, ...args], {
            cwd,
            env,
            stdio: "pipe",
            windowsHide: true,
          });
      const closed = Promise.withResolvers<void>();
      const completion = Promise.withResolvers<void>();
      const usageStart =
        conversationId === null
          ? 0
          : Math.max(this.#usage.get(conversationId) ?? 0, request.priorTokens ?? 0);
      const keptUsage =
        previous && conversationId !== null && previous.conversationId === conversationId
          ? previous.state
          : undefined;
      const turn: AgyTurn = {
        child,
        conversationId,
        state: {
          state: "running",
          tokens: Math.max(usageStart, keptUsage?.tokens ?? 0),
          risenAt: keptUsage?.risenAt ?? null,
        },
        commentary: { id: randomUUID(), messages: [] },
        usageStart,
        stepUsage: 0,
        fragments: new Map(),
        receivedEvent: false,
        waiters: new Set(),
        exit: new AbortController(),
        stderr: "",
        closed: closed.promise,
        finished: completion.promise,
      };
      this.#byWorker.set(request.id, turn);
      child.on("error", (error) => {
        turn.processError = error.message;
        if ("code" in error && typeof error.code === "string") turn.spawnErrorCode = error.code;
      });
      child.once("exit", () => {
        turn.exit.abort();
        void this.#drainPipes(turn);
      });
      child.once("close", (code, signal) => {
        turn.exit.abort();
        closed.resolve();
        void this.#finish(turn, code, signal, model, cwd, file).then(
          completion.resolve,
          completion.reject,
        );
      });
      createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => {
        turn.stderr = (turn.stderr + line + "\n").slice(-8_192);
      });
      child.stdin.on("error", (error) => {
        if (!("code" in error) || error.code !== "EPIPE") turn.processError ??= error.message;
      });
      if (hasSchema) {
        createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
          try {
            this.#event(turn, JSON.parse(line));
          } catch {
            this.#log(MALFORMED_AGY_EVENT);
          }
        });
        child.stdin.end(JSON.stringify({ event: "user", message: { content: input } }) + "\n");
      } else {
        turn.acp = new AcpSession(child, {
          malformed: () => this.#log(MALFORMED_AGY_EVENT),
          envelope: () => {
            turn.receivedEvent = true;
          },
          archive: (id) => {
            turn.archiveId = id;
          },
          started: (id) => this.#started(turn, id),
          stopping: () => turn.stopping !== undefined,
          usage: (tokens) => {
            turn.stepUsage += tokens;
            this.#tokens(turn, turn.usageStart + turn.stepUsage);
          },
          message: ({ index, text }) => this.#message(turn, index, text),
        });
        turn.acpResult = turn.acp.run(request, input).then(
          (text) => ({ text }),
          (error: unknown) => ({ error }),
        );
      }
      this.#log(`agy started ${request.id} (PID ${child.pid ?? "unavailable"})`);
      return { status: 200, body: { conversationId, tier: "default" } };
    } catch (error) {
      if (conversationId !== null) this.#archive(conversationId);
      this.#log(`agy launch: ${messageOf(error)}`);
      return { status: 502, body: { kind: "turn_error", error: CLI_START_FAILURE } };
    }
  }

  async poll(
    id: string,
    holdMs: number,
    signal: AbortSignal,
  ): Promise<TurnPollResponse | undefined> {
    const turn = this.#byWorker.get(id);
    if (!turn) return;
    if (turn.state.state === "running" && holdMs > 0) {
      const waiter = new AbortController();
      turn.waiters.add(waiter);
      try {
        await this.#clock.sleep(holdMs, AbortSignal.any([signal, waiter.signal]));
      } finally {
        turn.waiters.delete(waiter);
      }
    }
    return {
      ...turn.state,
      ...(turn.conversationId && { conversationId: turn.conversationId }),
      commentary: turn.commentary,
    };
  }

  history(id: string): CommentaryTurn[] {
    return this.#history.get(id) ?? [];
  }

  async steer(id: string, text: string): Promise<boolean | undefined> {
    const turn = this.#byWorker.get(id);
    if (!turn) return;
    if (turn.state.state !== "running" || turn.stopping || !turn.acp) return false;
    return turn.acp.steer(text);
  }

  async stop(id: string): Promise<TurnStopResponse | undefined> {
    const starting = this.#starting.get(id);
    if (starting) {
      starting.abort();
      this.#starting.delete(id);
    }
    const turn = this.#byWorker.get(id);
    if (!turn) return starting ? {} : undefined;
    if (turn.state.state === "running") {
      turn.stopping ??= this.#interrupt(turn);
      await turn.finished;
    }
    return turn.conversationId === null ? {} : { conversationId: turn.conversationId };
  }

  async close(): Promise<void> {
    const ids = new Set([...this.#starting.keys(), ...this.#byWorker.keys()]);
    await Promise.all([...ids].map((id) => this.stop(id)));
  }

  #started(turn: AgyTurn, id: string): void {
    turn.conversationId = id;
    const history = this.#history.get(id) ?? [];
    history.push(turn.commentary);
    this.#history.set(id, history);
    this.#wake(turn);
  }

  #event(turn: AgyTurn, value: unknown): void {
    if (!isObject(value)) return this.#log(MALFORMED_AGY_EVENT);
    turn.receivedEvent ||= typeof value.event === "string";
    if (value.event === "init") {
      const id = value.conversation_id;
      if (!isAgyId(id) || (turn.conversationId !== null && id !== turn.conversationId)) {
        turn.processError = "Gemini returned an invalid or unexpected conversation ID";
        return;
      }
      this.#started(turn, id);
    } else if (value.event === "result") {
      if (!isObject(value.result)) return this.#log(MALFORMED_AGY_EVENT);
      turn.result = value.result;
      const tokens = usageTokens(value.result.usage);
      if (tokens !== undefined) {
        if (turn.conversationId !== null) this.#usage.set(turn.conversationId, tokens);
        this.#tokens(turn, tokens);
      }
    } else if (value.event === "step_update" && isObject(value.step_update)) {
      this.#step(turn, value.step_update);
    }
  }

  #step(turn: AgyTurn, step: JsonObject): void {
    const { step_index: index, step_type: type, state, text_delta: delta } = step;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return;
    if (type === "agent_response" && typeof delta === "string") {
      turn.fragments.set(index, (turn.fragments.get(index) ?? "") + delta);
    }
    if (state !== "DONE") return;
    if (type === "agent_response") {
      const text = turn.fragments.get(index) ?? "";
      turn.fragments.delete(index);
      if (text.trim()) this.#message(turn, index, text.trimEnd());
    }
    const tokens = usageTokens(step.usage);
    if (tokens !== undefined) {
      turn.stepUsage += tokens;
      this.#tokens(turn, turn.usageStart + turn.stepUsage);
    }
  }

  #message(turn: AgyTurn, index: number, text: string): void {
    turn.commentary.messages.push({ id: String(index), time: this.#clock.now(), text });
    this.#wake(turn);
  }

  #tokens(turn: AgyTurn, tokens: number): void {
    if (tokens <= turn.state.tokens) return;
    turn.state = { ...turn.state, tokens, risenAt: this.#clock.now() };
    this.#wake(turn);
  }

  #wake(turn: AgyTurn): void {
    for (const waiter of turn.waiters) waiter.abort();
  }

  async #finish(
    turn: AgyTurn,
    code: number | null,
    signal: NodeJS.Signals | null,
    model: string,
    cwd: string,
    file: string,
  ): Promise<void> {
    await turn.stopping;
    const acp = await turn.acpResult;
    const { conversationId, result } = turn;
    const archiveId = turn.archiveId ?? conversationId;
    if (archiveId !== null) this.#archive(archiveId);
    if (acp && conversationId !== null)
      this.#usage.set(conversationId, turn.usageStart + turn.stepUsage);
    const partial = turn.acp ? turn.acp.partial : (turn.commentary.messages.at(-1)?.text ?? null);
    const spawnFailed = turn.child.pid === undefined && turn.processError !== undefined;
    const shellLaunchFailed = isPosix(this.#platform) && (code === 126 || code === 127);
    const acpError =
      acp && "error" in acp && !(acp.error instanceof AcpExit) ? messageOf(acp.error) : "";
    const resultError = typeof result?.error === "string" ? result.error.trim() : "";
    let outcome: TurnOutcome;
    if (turn.stopping) {
      outcome = { state: "done", status: "interrupted", text: partial };
    } else if (!turn.receivedEvent && (shellLaunchFailed || spawnFailed)) {
      const diagnostic = turn.processError || turn.stderr.trim();
      if (diagnostic) this.#log(`agy launch: ${diagnostic}`);
      const notFound =
        (isPosix(this.#platform) && code === 127) ||
        (this.#platform === "win32" &&
          spawnFailed &&
          turn.spawnErrorCode === "ENOENT" &&
          isDirectory(cwd));
      outcome = failure("turn_error", notFound ? CLI_NOT_FOUND : CLI_START_FAILURE, partial);
    } else if (
      acpError === "Authentication required" ||
      acpError === AUTH_EXPIRED ||
      (result?.status === "ERROR" &&
        (resultError === AUTH_EXPIRED || /^Error: authentication required\./m.test(turn.stderr))) ||
      (!acp &&
        turn.stderr.split("\n").includes(`error: ${AUTH_EXPIRED} (response may be truncated)`))
    ) {
      outcome = failure(
        "turn_error",
        "Gemini: agy is not signed in. Run 'agy login' to sign in, or check with 'agy login --status'.",
        partial,
      );
    } else if (
      code !== 0 ||
      (acp ? "error" in acp : result?.status !== "SUCCESS") ||
      turn.processError ||
      conversationId === null
    ) {
      const detail = turn.processError || acpError || resultError || turn.stderr.trim();
      const reason =
        detail ||
        (code !== 0
          ? `exited (${signal ?? `code ${code}`})`
          : conversationId === null && result?.status === "SUCCESS"
            ? "exited without a conversation ID"
            : result
              ? `reported status ${String(result.status)}`
              : "exited without a result");
      const message =
        /\binvalid model selection\b|\bunknown model id:|\bthinking level .* is not (?:offered|available)\b/i.test(
          reason,
        )
          ? `This account cannot use Gemini model ${model}. ${reason}`
          : `Gemini: ${reason}`;
      const accountQuota = /\b(?:you've reached your quota limit|quota_exhausted)\b/i.test(reason);
      const otherLimit =
        /\b(?:model_capacity_exhausted|rate_limit_exceeded|individual quota reached|model-specific (?:quota|(?:rate )?limit)|experiencing high traffic right now|capacity on this model)\b/i.test(
          reason,
        );
      const usageLimit =
        accountQuota || otherLimit || /\b(?:quota|resource_exhausted|429)\b/i.test(reason);
      const resetsAt =
        accountQuota && !otherLimit && model.startsWith("gemini-")
          ? await this.#rateLimitReset(file, cwd)
          : null;
      outcome = turn.stopping
        ? { state: "done", status: "interrupted", text: partial }
        : failure(usageLimit ? "usage_limit" : "turn_error", message, partial, resetsAt);
    } else if (acp && "text" in acp) {
      const { text } = acp;
      outcome = text
        ? { state: "done", status: "completed", text }
        : failure("no_answer", "Gemini completed without an answer", partial);
    } else {
      outcome = isObject(result?.structured_output)
        ? { state: "done", status: "completed", text: JSON.stringify(result.structured_output) }
        : failure("bad_output", "Gemini structured output is not a JSON object", partial);
    }
    if (outcome.status === "failed") this.#log(outcome.failure.message);
    turn.state = { ...outcome, tokens: turn.state.tokens, risenAt: turn.state.risenAt };
    this.#wake(turn);
  }

  #probeVersion(file: string, cwd: string, env: NodeJS.ProcessEnv): Promise<AgyVersion> {
    const cached = this.#versions.get(file);
    if (cached) return Promise.resolve(cached);
    const context = JSON.stringify([file, cwd]);
    const pending = this.#versionProbes.get(context);
    if (pending) return pending;
    const probe = this.#exec(file, [...this.#args, "--version"], {
      cwd,
      env,
      timeout: 5_000,
      windowsHide: true,
    })
      .then(({ stdout }) => {
        const version = agyVersion(stdout);
        if (!version) throw new Error("agy --version did not report a version");
        if (version.supported) this.#versions.set(file, version);
        return version;
      })
      .finally(() => this.#versionProbes.delete(context));
    this.#versionProbes.set(context, probe);
    return probe;
  }

  #archive(id: string): void {
    try {
      this.#log(
        moveAgyConversation(this.#dataDir, id, true)
          ? `agy archived ${id}`
          : `agy archive skipped for ${id}: active database is missing`,
      );
    } catch (error) {
      this.#log(`agy cannot archive ${id}: ${messageOf(error)}`);
    }
  }

  #agyEnv(guardPath = false): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env[TOKEN_ENV];
    if (guardPath && isGuardedPlatform(this.#platform)) {
      env.PATH = [binDir, process.env.PATH].filter(Boolean).join(":");
    }
    if (this.#platform === "win32") {
      env[DISABLE_AUTO_UPDATE_ENV] = "true";
    }
    return env;
  }

  async #rateLimitReset(file: string, cwd: string): Promise<number | null> {
    try {
      const { stdout } = await this.#exec(file, [...this.#args, "usage", "--json"], {
        cwd,
        env: this.#agyEnv(),
        timeout: 5_000,
        windowsHide: true,
      });
      return geminiResetTime(JSON.parse(stdout));
    } catch {
      this.#log("agy usage could not be read");
      return null;
    }
  }

  async #interrupt(turn: AgyTurn): Promise<void> {
    const pid = turn.child.pid;
    const exit = turn.exit.signal;
    if (pid === undefined || exit.aborted) return;
    if (this.#platform === "win32") {
      await this.#interruptWindows(turn, pid, exit);
      return;
    }
    const descendants = new Map<number, string>();
    this.#rememberDescendants(pid, descendants);
    if (turn.acp) turn.child.stdin.end();
    this.#log(`agy SIGINT (PID ${pid})`);
    turn.child.kill("SIGINT");
    const watch = async (signal: AbortSignal) => {
      while (!signal.aborted) {
        this.#rememberDescendants(pid, descendants);
        await this.#clock.sleep(DESCENDANT_POLL_MS, signal);
      }
    };
    await withDeadline(this.#clock, STOP_GRACE_MS, (deadline) =>
      watch(AbortSignal.any([exit, deadline])),
    );
    if (!exit.aborted) {
      this.#log(`agy SIGINT grace expired (PID ${pid})`);
      this.#rememberDescendants(pid, descendants);
      turn.child.kill("SIGKILL");
      await watch(exit);
    }
    if (!descendants.size) return;
    const live = () => runningPids(descendants, this.#processes());
    for (const child of live()) this.#kill(child);
    while (live().length) await this.#clock.sleep(DESCENDANT_POLL_MS);
  }

  async #interruptWindows(turn: AgyTurn, pid: number, exit: AbortSignal): Promise<void> {
    this.#log(`agy taskkill (PID ${pid})`);
    try {
      await this.#exec("taskkill", ["/PID", String(pid), "/T", "/F"], {
        timeout: 5_000,
        windowsHide: true,
        signal: exit,
      });
    } catch (error) {
      if (!exit.aborted) this.#log(`agy taskkill (PID ${pid}): ${messageOf(error)}`);
    }
    if (!exit.aborted) turn.child.kill();
    if (!exit.aborted) {
      await new Promise<void>((resolve) =>
        exit.addEventListener("abort", () => resolve(), { once: true }),
      );
    }
  }

  async #drainPipes(turn: AgyTurn): Promise<void> {
    const timer = new AbortController();
    const closed = await Promise.race([
      turn.closed.then(() => true),
      this.#clock.sleep(STOP_GRACE_MS, timer.signal).then(() => false),
    ]);
    timer.abort();
    if (closed) return;
    turn.child.stdout.destroy();
    turn.child.stderr.destroy();
  }

  #rememberDescendants(pid: number, descendants: Map<number, string>): void {
    for (const [child, startedAt] of descendantStarts(pid, this.#processes())) {
      if (!descendants.has(child)) descendants.set(child, startedAt);
    }
  }

  #processes(): ProcessSnapshot {
    try {
      return processSnapshot();
    } catch (error) {
      this.#log(`agy process tree: ${messageOf(error)}`);
      return new Map();
    }
  }

  #kill(pid: number): void {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (!isObject(error) || error.code !== "ESRCH")
        this.#log(`agy process ${pid}: ${messageOf(error)}`);
    }
  }
}
