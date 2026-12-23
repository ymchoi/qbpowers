import type {
  AgentInfo,
  AgentSpawnResult,
  Color,
  CommandRunResult,
  EngineInterface,
  PaneOpenArgs,
  Register,
  RenderInput,
  SessionLoadInput,
  SessionSendResult,
  Timer,
  TurnStepChunk,
  TurnStepInput,
  TurnStepResult,
  TurnStepThinkingChunk,
  UiPressArgument,
} from "claude-code";
import type { TurnState } from "../relay/api";
import type { RelayRunner, Tier } from "../relay/api";
import type {
  HostCapabilities,
  Kind,
  PickerRow,
  PickerState,
  PromptText,
  Runners,
  Selection,
  TurnLease,
  Worker,
} from "../types/index.d.ts";
import { refreshMessages, registerMessages, selectWorker, updateMessages } from "./messages";
import {
  claudeRequestDifferences,
  claudeRise,
  displayModel,
  EFFORT_COLORS,
  ELAPSED_COLUMNS,
  KIND_COLORS,
  MODEL_COLORS,
  RISE_MS,
  RUNNER_COLORS,
  speedText,
  speedWord,
  TOKEN_COLUMNS,
  tokenText,
  workerElapsed,
} from "./appearance";
import { type ApiMessages, hasInterruptNotice, promptTexts, relayInput } from "./conversation";
import {
  createPickerState,
  hasMix,
  isPickerRow,
  PICKER_COLUMNS,
  PICKER_ROWS,
  renderPicker,
  savePickerMix,
  stepPickerValue,
} from "./picker";
import {
  claimCodexStart,
  errorText,
  findRelay,
  leaveTurn,
  readTurn,
  relayAnnounced,
  releaseSlot,
  RelayHttpError,
  RelayUnavailable,
  startTurn,
  steerTurn,
  stopTurn,
  takeSlot,
} from "./relay-client";
import {
  GEMINI_PLATFORM_DENIAL,
  assign,
  COMPUTER_DENIAL,
  DIRECT_COMPUTER_DENIAL,
  hostCapabilities,
  isObject,
  kindOf,
  KINDS,
  NONE_DENIAL,
  normalizeComputerUse,
  OFF_DENIAL,
  parseWorkerPrompt,
  preset,
  resumedAssignment,
  RUNNER_NAMES,
  spawnPrompt,
  TIERS,
  WORKER_COMPUTER_DENIAL,
  WORKER_PROMPT,
} from "./routing";
import {
  defaultSelection,
  fallbackSelection,
  hasAnyCodex,
  headerValue,
  isSelection,
  normalizeSelection,
  parseCommand,
  parseLegacySetting,
  readSavedMix as unguardedReadSavedMix,
  readStoreDefaults as unguardedReadStoreDefaults,
  saveStoreSelection,
  selectedText,
  selectionFromLegacy,
  statusName,
  STORE_SAVED_MIX,
  transitionNote,
  USAGE,
} from "./settings";
import { IDLE_RUN, keepWorker, workerRecord } from "./workers";

const SELECTION = { plugin: "cldex", key: "selection" } as const;
const PICKER = { plugin: "cldex", key: "picker" } as const;
const SETTING_PICK = "cldex-setting";
const SETTING_TITLE = "설정";
const WAS_ENABLED = { plugin: "cldex", key: "wasEnabled" } as const;
const RULES_HASH = { plugin: "cldex", key: "rulesHash" } as const;
const PENDING_ACTIVATION = { plugin: "cldex", key: "pendingActivation" } as const;
const ORIGINAL_LIMIT = { plugin: "cldex", key: "originalLimit" } as const;
const COMPUTER_SPAWN = { plugin: "cldex", key: "computerSpawn" } as const;
const STOPPED_ON_LEAVE = { plugin: "cldex", key: "stoppedOnLeave" } as const;
const VIEW_MESSAGE_TOAST = { place: "bar", key: "cldex-worker-message" } as const;
const STOPPED_WORKER_MESSAGE = "워커가 중지되었거나 종료되어 메시지를 보내지 못했습니다.";
const UNRECOGNIZED_INTERRUPT =
  "cldex가 Claude Code의 중단 알림을 알아보지 못했습니다. 중지된 지시가 워커에 다시 전달되었을 수 있습니다.";
const BAND_REFUSALS: Record<Refused["refused"], string> = {
  runner: "cldex 설정이 다른 러너로 바뀌어 메시지를 보내지 않았습니다.",
  off: "cldex가 꺼져 있어 메시지를 보내지 않았습니다.",
  none: "cldex 설정이 none이라 메시지를 보내지 않았습니다.",
  "computer-use": "다른 Computer Use 워커가 실행 중이라 메시지를 보내지 않았습니다.",
  workroot: "워커의 작업 폴더가 없어 메시지를 보내지 않았습니다.",
  platform: "이 플랫폼에서는 Gemini 워커를 지원하지 않아 메시지를 보내지 않았습니다.",
};
type SpawnAssignment = { result: AgentSpawnResult; worker?: Worker };
type Refused = {
  refused: "none" | "off" | "runner" | "computer-use" | "workroot" | "platform";
  deny: string;
};
type RulesText = { text: string; hash: string; changed: boolean };
type HostInfo = { platform: string | undefined; capabilities: HostCapabilities };

let saveChain: Promise<void> = Promise.resolve();

async function readCapabilities($: EngineInterface): Promise<HostInfo> {
  const [{ platform }, codeMode] = await Promise.all([
    $.session.info(),
    $.env.get("CLAUDE_CODE_EXPERIMENTAL_CODE_MODE"),
  ]);
  return { platform, capabilities: hostCapabilities(platform, codeMode) };
}

function capabilityLoader($: EngineInterface): () => Promise<HostInfo> {
  let loaded: Promise<HostInfo> | undefined;
  return () => (loaded ??= readCapabilities($));
}

async function readSavedMix(
  $: EngineInterface,
  capabilities: HostCapabilities,
): Promise<Runners | null> {
  await saveChain;
  return unguardedReadSavedMix($, capabilities);
}

async function readStoreDefaults(
  $: EngineInterface,
  capabilities: HostCapabilities,
): Promise<Awaited<ReturnType<typeof unguardedReadStoreDefaults>>> {
  await saveChain;
  return unguardedReadStoreDefaults($, capabilities);
}

export const register: Register = (on) => {
  registerMessages(on);
  const registrations: (() => Promise<void>)[] = [];
  const assigning = new Set<Promise<SpawnAssignment>>();
  const leftWorkers = new Set<string>();
  let isLeaving = false;
  let rulesPrompts = 0;
  let activePicker: PickerState | null = null;
  let pendingFocusSync: PickerRow | null = null;
  let focusSyncTimer: Timer | null = null;
  const cancelFocusTimer = () => {
    focusSyncTimer?.cancel();
    focusSyncTimer = null;
  };
  const clearFocusSync = () => {
    pendingFocusSync = null;
    cancelFocusTimer();
  };
  saveChain = Promise.resolve();

  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "cldex",
      description: "Set how cldex routes workers",
      argumentHint: "[name[-level]] [speed]",
      immediate: true,
    });
    const selection = await readSessionSelection($);
    await configure($, selection, registrations);
    return next(e);
  });

  on("session.load", async ($, e, next) => {
    isLeaving = leavesConversation(e, await $.session.id());
    try {
      return await next(e);
    } finally {
      isLeaving = false;
    }
  });

  on("session.end", async ($, e, next) => {
    activePicker = null;
    clearFocusSync();
    if (isLeaving) await stopLeftWorkers($, leftWorkers);
    if (e.reason === "clear" || e.reason === "resume" || e.reason === "unload") {
      await configure($, fallbackSelection(hostCapabilities(undefined)), registrations);
    }
    return next(e);
  });

  on("state.set", { plugin: "cldex", key: "selection" }, async ($, e, next) => {
    const raw = e.value;
    const normalized = await coerceSelection($, raw);
    const value = normalized ?? raw;
    const result = await next(value === raw ? e : { ...e, value });
    if (result.value?.isSet && isSelection(value)) await configure($, value, registrations);
    return result;
  });

  on("state.set", { plugin: "cldex", key: "stoppedOnLeave" }, async ($, e, next) => {
    const result = await next(e);
    if (result.value?.isSet && next.origin.plugin === "engine" && e.value) {
      $.ui.toast(
        `이 대화를 떠날 때 cldex 워커 ${e.value}개를 중지했습니다. 메시지를 보내면 이어서 진행합니다.`,
      );
      await $.state.set(STOPPED_ON_LEAVE, null, { lasts: "transcript" });
    }
    return result;
  });

  on("agent.report", async (_, e, next) =>
    e.status === "stopped" && leftWorkers.delete(e.agentId)
      ? { consumed: "cldex stopped this worker when its conversation was left" }
      : next(e),
  );

  on("state.set", { plugin: "cldex", key: "relay" }, async (_, e, next) => {
    const result = await next(e);
    if (result.value?.isSet) relayAnnounced(e.value);
    return result;
  });

  on("command.run", { command: "cldex" }, async ($, e) => {
    const loadHost = capabilityLoader($);
    const { capabilities } = await loadHost();
    const defaults = await readStoreDefaults($, capabilities);
    if (e.args.trim()) {
      const parsed = parseCommand(e.args);
      if (!parsed) return { text: USAGE, isTextDisplayOnly: true };
      if (parsed.kind === "mode") {
        const current = await readSelectionForCommand($, defaults, capabilities);
        return applySelection($, { ...current, mode: parsed.mode }, defaults.slot, loadHost);
      }
      if (parsed.name === "gemini" && !capabilities.gemini) {
        return { text: GEMINI_PLATFORM_DENIAL, isTextDisplayOnly: true };
      }
      if (parsed.name === "saved" && !defaults.slot) {
        return { text: USAGE, isTextDisplayOnly: true };
      }
      const runners =
        parsed.name === "saved" ? { ...defaults.slot! } : preset(parsed.name, capabilities);
      const selection: Selection = {
        mode: "on",
        level: parsed.level,
        speed: parsed.speed,
        runners,
      };
      await saveStoreSelection($, selection, defaults.slot, capabilities);
      return applySelection($, selection, defaults.slot, loadHost);
    }

    const session = await readSelectionForCommand($, defaults, capabilities);
    const initial = createPickerState(session, defaults.slot, capabilities);
    activePicker = initial;
    await $.state.set(PICKER, initial);
    let picked: unknown;
    try {
      picked = await pick($, {
        id: SETTING_PICK,
        title: SETTING_TITLE,
        rows: PICKER_ROWS,
        columns: PICKER_COLUMNS,
      });
    } finally {
      activePicker = null;
      clearFocusSync();
      await $.state.set(PICKER, null);
      $.ui.invalidate("ui.render");
    }
    if (!isSelection(picked)) return {};
    const slot = await readSavedMix($, capabilities);
    await saveStoreSelection($, picked, slot, capabilities);
    return applySelection($, picked, slot, loadHost);
  });

  on("prompt.submit", async ($, e, next) => {
    if (e.command || e.isMeta || !["composer", "bridge", "sdk"].includes(e.origin.kind))
      return next(e);
    const selection = await readSessionSelection($);
    if (selection.mode !== "on" || (await $.state.get(PENDING_ACTIVATION)).value) return next(e);
    const rules = await readRules($);
    if (!rules) return next(e);
    rulesPrompts++;
    try {
      const result = await next({ ...e, context: [...(e.context ?? []), rules.text] });
      if (result.context?.includes(rules.text)) {
        await $.state.set(RULES_HASH, rules.hash, { lasts: "transcript" });
        if (rules.changed) $.ui.toast("cldex 규칙 글을 갱신했습니다.");
      }
      return result;
    } finally {
      rulesPrompts--;
    }
  });

  on(
    "session.append",
    { door: ["prompt", "command"], message: { type: "user", role: "user" } },
    async ($, e, next) => {
      if (!e.agentId) {
        await appendPendingActivation($);
      } else if (e.door === "prompt") {
        const prompts = promptTexts(e.message.content);
        const { value: worker } = await $.state.get({
          plugin: "cldex",
          key: "worker",
          id: e.agentId,
        });
        if (prompts.length && worker && worker.assignment.runner !== "claude") {
          const ref = { plugin: "cldex", key: "pendingPrompts", id: e.agentId } as const;
          for (;;) {
            const { value: pending = [], version } = await $.state.get(ref);
            if (
              (await $.state.set(ref, [...pending, ...prompts].slice(-64), { ifVersion: version }))
                .isSet
            )
              break;
          }
        }
      }
      return next(e);
    },
  );

  on("session.compact", async ($, e, next) => {
    const result = await next(e);
    if (!e.agentId && e.trigger !== "precompute" && result.skip === undefined) {
      await $.state.set(RULES_HASH, null, { lasts: "transcript" });
    }
    return result;
  });

  on("tool.check", { tool: /^mcp__(?:computer-use|claude-in-chrome)__/ }, async ($, e, next) => {
    if ((await selectionMode($)) !== "on") return next(e);
    const worker = e.agentId
      ? (await $.state.get({ plugin: "cldex", key: "worker", id: e.agentId })).value
      : null;
    if (worker?.kind === "computer-use" && worker.assignment.runner === "claude") return next(e);
    return {
      decision: "deny",
      reason: e.agentId ? WORKER_COMPUTER_DENIAL : DIRECT_COMPUTER_DENIAL,
    };
  }).catch((_, e, next) =>
    next.called
      ? next(e)
      : {
          decision: "deny",
          reason: e.agentId ? WORKER_COMPUTER_DENIAL : DIRECT_COMPUTER_DENIAL,
        },
  );

  on("agent.spawn", async ($, e, next) => {
    const loadHost = capabilityLoader($);
    const selection = await readSessionSelection($, loadHost);
    if (selection.mode === "none") return { deny: NONE_DENIAL };
    if (e.fork || e.workflow) return next(e);
    const kind = kindOf(e.subagentType);
    const resumeId = e.resume?.agentId;
    if (resumeId) {
      return spawnResult(await resumeGate($, resumeId, kind, selection, () => next(e), loadHost));
    }
    if (!kind || selection.mode !== "on") return next(e);
    if (e.name !== undefined || e.isTeammate) {
      return {
        deny: "Do not pass name when spawning a cldex worker: naming one can launch a teammate instead of a plain worker. Spawn the worker again without name.",
      };
    }

    return spawnResult(
      await oneComputerUse($, kind, undefined, () => {
        const pending = (async (): Promise<SpawnAssignment> => {
          const { platform, capabilities } = await loadHost();
          const assignment = assign(selection, kind, capabilities);
          if (assignment.runner === "gemini" && !capabilities.gemini)
            return { result: { deny: GEMINI_PLATFORM_DENIAL } };
          const options = parseWorkerPrompt(e.prompt, platform);
          if ("deny" in options) return { result: options };
          if (options.cwd !== null) {
            const deny = await workrootDenial($, options.cwd, false);
            if (deny !== undefined) return { result: { deny } };
          }
          const result = await next({
            ...e,
            prompt: spawnPrompt(assignment, options),
            model: assignment.runner === "claude" ? assignment.model : "haiku",
            ...(assignment.runner === "claude" && options.cwd !== null ? { cwd: options.cwd } : {}),
          });
          const id = result.agentId;
          if (!id) return { result };
          const cwd =
            options.cwd ??
            (await $.agent.list()).find((agent) => agent.id === id)?.cwd ??
            e.cwd ??
            (await $.session.cwd());
          const worker: Worker = {
            assignment,
            kind,
            title: e.description,
            cwd,
            outputSchema: options.outputSchema,
            conversationId: null,
          };
          return (await keepWorker($, id, worker)) ? { result, worker } : { result };
        })();
        return trackAssignment(assigning, pending);
      }),
    );
  }).catch(async ($, e, next) => {
    if (next.called) return next(e);
    const selection = await readSessionSelection($);
    if (selection.mode === "none") return { deny: NONE_DENIAL };
    return kindOf(e.subagentType)
      ? { deny: `cldex could not assign this worker: ${next.error.message ?? next.error.kind}` }
      : next(e);
  });

  on("turn.start", async ($, e, next) => {
    const id = e.agentId;
    if (id) {
      const { value: worker } = await $.state.get({ plugin: "cldex", key: "worker", id });
      if (worker?.assignment.runner === "claude") {
        await markClaudeTurnStarting($, id);
      } else if (worker && e.text.trim()) {
        await $.state.set(
          { plugin: "cldex", key: "wakeText", id },
          { turnId: e.turnId, text: e.text, prompts: [] },
        );
      }
    }
    return next(e);
  });

  on("turn.step", async function* ($, e, next) {
    const id = e.agentId;
    if (!id) {
      if (rulesPrompts === 0) await appendRulesIfNeeded($);
      return yield* next(e);
    }
    const ref = { plugin: "cldex", key: "worker", id } as const;
    let { value: kept } = await $.state.get(ref);
    if (!kept) {
      if (!(await isCldexAgent($, id))) return yield* next(e);
      if (assigning.size) {
        for (const pending of await Promise.allSettled(assigning)) {
          if (pending.status === "fulfilled" && pending.value.result.agentId === id) {
            kept = pending.value.worker;
            break;
          }
        }
      }
      if (!kept)
        return yield* answer(
          e,
          failureText("the worker record is no longer kept. Start a new worker for this work"),
        );
    }
    const worker = workerRecord(kept);
    const { assignment } = worker;
    const runRef = { plugin: "cldex", key: "workerRun", id } as const;
    let { value: run = IDLE_RUN } = await $.state.get(runRef);
    const keptTokens = worker.geminiTokens ?? 0;
    if (keptTokens > run.tokens) run = { ...run, tokens: keptTokens };
    async function* showWaiting(text: string): AsyncGenerator<TurnStepThinkingChunk, void> {
      if (next.signal.aborted) return;
      if (run.progress !== text) {
        run = { ...run, progress: text };
        await $.state.set(runRef, run);
      }
      yield progressChunk(text);
    }
    let lease: TurnLease | undefined;
    try {
      if (e.index === 0) {
        const relay = await findRelay($, next.signal);
        if (next.signal.aborted) return yield* answer(e, "");
        lease = { turnId: e.turnId, relay, phase: "slot" };
        await $.state.set({ plugin: "cldex", key: "lease", id }, lease);
        run = { ...run, waiting: true, progress: null };
        await $.state.set(runRef, run);
        yield* takeSlot($, relay, id, next.signal, showWaiting);
        if (next.signal.aborted) return yield* answer(e, "");
      } else {
        lease = (await $.state.get({ plugin: "cldex", key: "lease", id })).value ?? undefined;
      }
      if (assignment.runner === "claude") {
        if (e.index === 0) {
          await $.state.set(runRef, {
            ...run,
            waiting: false,
            progress: null,
            startedAt: await $.clock.now(),
          });
        }
        return yield* next({ ...e, model: assignment.model, effort: assignment.effort });
      }
      if (!lease) throw new Error("the worker has no relay turn");
      if (run.progress !== null) {
        run = { ...run, progress: null };
        await $.state.set(runRef, run);
      }
      const messages = await $.session.messages({ as: "api", agentId: id });
      if (!Array.isArray(messages)) throw new Error(messages.deny);
      const wakeRef = { plugin: "cldex", key: "wakeText", id } as const;
      const { value: wake, version } = await $.state.get(wakeRef);
      const current = wake?.turnId === e.turnId ? wake : undefined;
      const pending = await takePendingPrompts($, id);
      const prompts = [...(current?.prompts ?? []), ...pending];
      if (current && pending.length)
        await $.state.set(wakeRef, { ...current, prompts }, { ifVersion: version });
      let { conversationId } = worker;
      const input = relayInput(messages, conversationId, current?.text, prompts);
      if (!input.trim()) throw new Error("the worker has no new task text");
      if (e.index === 0) await warnUnrecognizedInterrupt($, id, messages);
      const startedAt =
        assignment.runner === "codex" && conversationId === null
          ? yield* claimCodexStart($, lease.relay, next.signal, showWaiting)
          : await $.clock.now();
      run = { ...run, waiting: false, progress: null, startedAt };
      await $.state.set(runRef, run);
      lease = { ...lease, phase: assignment.runner };
      await $.state.set({ plugin: "cldex", key: "lease", id }, lease);
      const selection = await readSessionSelection($);
      const tier = turnTier(selection, worker);
      if (next.signal.aborted) return yield* answer(e, "");
      const started = await startTurn($, lease.relay, {
        id,
        input,
        cwd: worker.cwd,
        conversationId,
        outputSchema: worker.outputSchema,
        runner: assignment.runner,
        ...(assignment.runner === "gemini" &&
          conversationId !== null &&
          worker.outputSchema == null && { priorTokens: run.tokens }),
        model: assignment.model,
        effort: assignment.effort,
        tier,
        computerUse: worker.kind === "computer-use",
      });
      if ("kind" in started)
        return yield* answer(e, failureText(started.error, started.kind === "app_server_exit"));
      const chosenTier = started.tier === tier ? undefined : tier;
      if (
        assignment.runner === "codex" &&
        (conversationId !== started.conversationId ||
          assignment.tier !== started.tier ||
          assignment.chosenTier !== chosenTier)
      ) {
        await $.state.set(
          ref,
          {
            ...worker,
            assignment: { ...assignment, tier: started.tier, chosenTier },
            conversationId: started.conversationId,
          },
          { lasts: "transcript" },
        );
      }
      if (next.signal.aborted) {
        const stopped = await stopTurn($, lease.relay, id);
        await rememberGeminiConversation($, id, stopped.conversationId);
        refreshMessages($, id);
        return yield* answer(e, "");
      }
      while (!next.signal.aborted) {
        const result = await readTurn($, lease.relay, id);
        const done = result.state === "done";
        const tokens = Math.max(run.tokens, result.tokens);
        const sampledId = result.conversationId ?? conversationId;
        if (
          assignment.runner === "gemini" &&
          (sampledId !== conversationId || tokens > run.tokens)
        ) {
          await rememberGeminiConversation($, id, sampledId, tokens);
        }
        conversationId = sampledId;
        const risenAt = result.risenAt ?? run.risenAt;
        const sampled = assignment.runner === "gemini" ? tokens : result.tokens;
        const progress =
          done || next.signal.aborted
            ? null
            : `${RUNNER_NAMES[assignment.runner]} is running (${sampled} tokens so far).`;
        updateMessages($, id, lease.relay, result);
        if (tokens !== run.tokens || risenAt !== run.risenAt || progress !== run.progress) {
          run = { ...run, tokens, risenAt, progress };
          await $.state.set(runRef, run);
        }
        if (result.state === "done") return yield* answer(e, turnAnswer(result));
        if (progress !== null && !next.signal.aborted) yield progressChunk(progress);
      }
      return yield* answer(e, "");
    } catch (error) {
      if (next.signal.aborted) return yield* answer(e, "");
      if (lease)
        await finishLease(
          $,
          id,
          e.turnId,
          !(error instanceof RelayHttpError && error.status === 409),
        );
      return yield* answer(e, failureText(errorText(error), error instanceof RelayUnavailable));
    }
  }).catch(async function* ($, e, next) {
    const id = e.agentId;
    if (!id || !(await isCldexAgent($, id))) return yield* next(e);
    return yield* answer(e, failureText(next.error.message ?? next.error.kind));
  });

  on("turn.complete", async ($, e, next) => {
    const id = e.agentId;
    if (!id) return next(e);
    await recordRelayTurnEnd($, id, e.isAborted);
    const wake = { plugin: "cldex", key: "wakeText", id } as const;
    const { value, version } = await $.state.get(wake);
    if (value?.turnId === e.turnId) await $.state.set(wake, null, { ifVersion: version });
    await finishLease($, id, e.turnId, e.isAborted);
    if (e.isAborted) refreshMessages($, id);
    await recordClaudeTokens($, id);
    return next(e);
  });

  on("session.send", async ($, e, next) => {
    if (!e.agentId && e.origin.kind === "plugin" && e.origin.name === "cldex") return next(e);
    const agents = await $.agent.list();
    const named = agents.filter((agent) => agent.name === e.to || agent.teammateId === e.to);
    const target =
      agents.find((agent) => agent.id === e.to) ?? (named.length === 1 ? named[0] : undefined);
    if (!target) return next(e);
    const result = await routeWorkerMessage($, target.id, e.text, () => next(e));
    return result.isDelivered ? { isDelivered: true } : result;
  }).catch((_, e, next) => next(e));

  on("ui.render", { component: "AbovePrompt", surface: "terminal" }, async ($, e, next) => {
    const agentId = e.props.view.agentId;
    const worker = await selectWorker($, agentId);
    const runner = worker?.assignment.runner;
    if (!agentId || e.props.hasSurvey) return next(e);
    if ((runner !== "codex" && runner !== "gemini") || !(await listedAgent($, agentId)))
      return next(e);
    const { Input } = $.ui.resolve(e);
    return (
      <Input
        key={agentId}
        label={RUNNER_NAMES[runner]}
        placeholder="워커에게 메시지 보내기"
        submitLabel="보내기"
        onSubmit={(text) => sendFromWorkerView($, agentId, runner, text)}
      />
    );
  });

  on("ui.focus", { component: "Pane", requestId: SETTING_PICK }, async ($, e, next) => {
    const result = await next(e);
    if (result.deny) return result;
    const nextFocus: PickerRow | null = isPickerRow(e.element) ? e.element : null;
    if (e.origin.kind === "person") {
      cancelFocusTimer();
      if (pendingFocusSync !== null) pendingFocusSync = nextFocus;
    }
    const base = activePicker ?? (await $.state.get(PICKER)).value;
    if (base && base.focus !== nextFocus) {
      const updated: PickerState = { ...base, focus: nextFocus };
      if (activePicker) activePicker = updated;
      await $.state.set(PICKER, updated);
      $.ui.invalidate("ui.render");
    }
    return result;
  });

  on(
    "ui.key",
    { component: "Pane", requestId: SETTING_PICK, key: ["left", "right", "return", "s", "S"] },
    async ($, e, next) => {
      if (e.ctrl || e.meta) return next(e);
      const current = activePicker ?? (await $.state.get(PICKER)).value;
      if (!current || current.focus === null) return next(e);
      if (e.key === "s" || e.key === "S") {
        if (e.key === "s" && !e.shift) {
          const { next: updated, saved } = savePickerMix(current);
          if (saved) {
            activePicker = updated;
            saveChain = saveChain
              .then(() => $.store.set(STORE_SAVED_MIX, saved).then(() => undefined))
              .catch(() => {
                $.ui.toast("조합을 저장하지 못했습니다.");
              })
              .finally(() => {
                $.ui.invalidate("ui.render");
              });
            await $.state.set(PICKER, updated);
            $.ui.invalidate("ui.render");
          }
        }
        return {};
      }
      if (e.shift) return next(e);
      if (e.key === "left" || e.key === "right") {
        const { next: updated, changed } = stepPickerValue(current, e.key === "right" ? 1 : -1);
        if (changed) {
          if (!hasMix(current) && hasMix(updated)) pendingFocusSync = updated.focus;
          activePicker = updated;
          await $.state.set(PICKER, updated);
          $.ui.invalidate("ui.render");
        }
        return {};
      }
      if (e.key === "return") {
        clearFocusSync();
        await $.ui.close({ id: SETTING_PICK, value: current.draft });
        return {};
      }
      return next(e);
    },
  );

  on("ui.render", { component: "Pane", requestId: SETTING_PICK }, async ($, e, next) => {
    const state = activePicker ?? (await $.state.get(PICKER)).value;
    if (!state) return next(e);
    const onPress = async (arg: UiPressArgument): Promise<void> => {
      if (!isPickerRow(arg.element)) return;
      cancelFocusTimer();
      if (pendingFocusSync !== null) pendingFocusSync = arg.element;
      const res = await $.ui.focus({ requestId: arg.requestId, key: arg.element });
      if (res.deny) return;
      const nextFocus: PickerRow = arg.element;
      const base = activePicker ?? (await $.state.get(PICKER)).value;
      if (!base || base.focus === nextFocus) return;
      const updated: PickerState = { ...base, focus: nextFocus };
      if (activePicker) activePicker = updated;
      await $.state.set(PICKER, updated);
      $.ui.invalidate("ui.render");
    };
    const element = renderPicker(
      $.ui.resolve(e),
      state,
      e.props.bodyColumns,
      e.props.scroll.bodyRows,
      onPress,
    );
    if (pendingFocusSync !== null) {
      const target = pendingFocusSync;
      clearFocusSync();
      // Defer $.ui.focus past the host's React commit so the new Button index is in the ring.
      focusSyncTimer = $.clock.after(0, () => {
        focusSyncTimer = null;
        if (activePicker?.focus !== target) return;
        void $.ui.focus({ requestId: SETTING_PICK, key: target }).catch(() => {});
      });
    }
    return element;
  });

  on("ui.render", { component: "SessionMode" }, async ($, e, next) => {
    const loadHost = capabilityLoader($);
    const selection = await readSessionSelection($, loadHost);
    if (selection.mode === "off") return next(e);
    const { mode, speed, runners } = selection;
    const { capabilities } = await loadHost();
    const slot = mode === "on" ? await readSavedMix($, capabilities) : null;
    const hv = mode === "on" ? headerValue(runners, slot, capabilities) : undefined;
    const label = statusName(selection, slot, capabilities);
    const color: Color =
      mode === "none"
        ? "#808080"
        : hv === "saved" || hv === "custom"
          ? "#b5cd9e"
          : RUNNER_COLORS[hv!];
    const showSpeed = mode === "on" && speed !== "normal" && hasAnyCodex(runners, capabilities);
    const { Box, Text, Client } = $.ui.resolve(
      e as RenderInput<"SessionMode", "terminal" | "desktop">,
    );
    return (
      <Box flexDirection="row" flexWrap="nowrap" justifyContent="flex-end" flexShrink={1}>
        <Box flexShrink={0}>{await next(e)}</Box>
        <Box
          flexDirection="row"
          flexWrap="nowrap"
          flexShrink={1}
          minWidth={0}
          height={1}
          overflow="hidden"
        >
          <Box flexShrink={0}>
            <Text wrap="clip" maxLines={1}>
              {e.props.modes.length > 0 && <Text dimColor>{" · "}</Text>}
              {"cldex: "}
              <Text color={color}>{label}</Text>
            </Text>
          </Box>
          {showSpeed && (
            <Box flexShrink={0} marginLeft={1}>
              <Client
                key={speed}
                module="./rainbow.tsx"
                props={speed}
                width={speed.length}
                height={1}
              />
            </Box>
          )}
        </Box>
      </Box>
    );
  });

  on("ui.render", { component: "Spinner" }, async ($, e, next) => {
    const { value: run } = await $.state.get({
      plugin: "cldex",
      key: "workerRun",
      id: e.requestId,
    });
    if (!run?.progress) return next(e);
    const { Text } = $.ui.resolve(e);
    return <Text dimColor>{run.progress}</Text>;
  });

  on("ui.render", { component: "AgentRow" }, async ($, e, next) => {
    const { id, rowIds, tokenCount, tokenSamples, lastRequest, columns } = e.props;
    const { value: worker } = await $.state.get({ plugin: "cldex", key: "worker", id });
    if (!worker) return next(e);
    const workerReads = [];
    for (const rowId of rowIds) {
      workerReads.push(
        rowId === id
          ? { value: worker }
          : $.state.get({ plugin: "cldex", key: "worker", id: rowId }),
      );
    }
    const [listedWorkers, { value: run = IDLE_RUN }, now] = await Promise.all([
      Promise.all(workerReads),
      $.state.get({ plugin: "cldex", key: "workerRun", id }),
      $.clock.now(),
    ]);
    const { kind, assignment } = worker;
    const { effort, tier } = assignment;
    const model = displayModel(assignment.model);
    const actual = await claudeRequestDifferences($, assignment, run, lastRequest);
    const speed = speedWord(tier);
    const speedLabel = speedText(assignment);
    const speedChange = speed === null ? speedLabel : speedLabel.slice(0, -speed.length);
    const hasClaudeUsage = assignment.runner === "claude" && !run.waiting;
    const tokens = tokenText(
      hasClaudeUsage ? tokenCount : Math.max(run.tokens, workerRecord(worker).geminiTokens ?? 0),
    );
    const risenAt = hasClaudeUsage
      ? claudeRise(tokenSamples, now, run.startedAt, run.risenAt)
      : run.risenAt;
    const elapsed = workerElapsed(run, now);
    const widths = { model: 0, effort: 0, speed: 0, kind: 0 };
    for (const { value: listed } of listedWorkers) {
      if (!listed) continue;
      const { model, effort } = listed.assignment;
      widths.model = Math.max(widths.model, displayModel(model).length);
      widths.effort = Math.max(widths.effort, effort.length);
      widths.speed = Math.max(widths.speed, speedText(listed.assignment).length);
      widths.kind = Math.max(widths.kind, KINDS[listed.kind].title.length);
    }
    const elements = $.ui.resolve(e);
    const { Box, Text } = elements;
    const Client = "Client" in elements ? elements.Client : undefined;
    const effortGap = widths.speed ? 1 : 2;
    const speedColumns = widths.speed ? widths.speed + 2 : 0;
    const titleStart =
      ELAPSED_COLUMNS +
      2 +
      widths.model +
      1 +
      widths.effort +
      effortGap +
      speedColumns +
      TOKEN_COLUMNS +
      2 +
      widths.kind +
      2;
    const titleColumns = (columns ?? Infinity) - titleStart;
    const onNextLine = actual.length > titleColumns && actual.length > 0;
    const inline = actual.length > 0 && !onNextLine;
    const indicator = actual && <Text weight="bold">{actual}</Text>;
    const row = (
      <Box
        mono
        flexDirection="row"
        flexWrap="nowrap"
        flexGrow={1}
        flexShrink={1}
        minWidth={0}
        overflow="hidden"
      >
        <Box width={ELAPSED_COLUMNS} justifyContent="flex-end" flexShrink={0} marginRight={2}>
          <Text wrap="clip" maxLines={1}>
            {elapsed}
          </Text>
        </Box>
        <Box width={widths.model} flexShrink={0} marginRight={1}>
          <Text color={MODEL_COLORS.get(model)}>{model}</Text>
        </Box>
        <Box width={widths.effort} flexShrink={0} marginRight={effortGap}>
          <Text color={EFFORT_COLORS[effort]} weight={effort === "max" ? "bold" : undefined}>
            {effort}
          </Text>
        </Box>
        {widths.speed > 0 && (
          <Box width={widths.speed} flexDirection="row" flexShrink={0} marginRight={2}>
            {speedChange && <Text>{speedChange}</Text>}
            {speed !== null &&
              (Client === undefined ? (
                <Text weight="bold">{speed}</Text>
              ) : (
                <Client
                  key={id}
                  module="./rainbow.tsx"
                  props={speed}
                  width={speed.length}
                  height={1}
                />
              ))}
          </Box>
        )}
        <Box width={TOKEN_COLUMNS} justifyContent="flex-end" flexShrink={0} marginRight={2}>
          <Text wrap="clip" maxLines={1}>
            {tokens}
            {risenAt !== null && now - risenAt <= RISE_MS ? <Text color="#ff4646">↑</Text> : " "}
          </Text>
        </Box>
        <Box width={widths.kind} flexShrink={0} marginRight={2}>
          <Text color={KIND_COLORS[kind]}>{KINDS[kind].title}</Text>
        </Box>
        <Box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
          {inline && (
            <Box width={actual.length} flexShrink={0}>
              {indicator}
            </Box>
          )}
          {(!inline || titleColumns > actual.length + 1) && (
            <Box flexShrink={1} minWidth={0}>
              <Text wrap="truncate-end" maxLines={1}>
                {inline ? " " : ""}
                {worker.title}
              </Text>
            </Box>
          )}
        </Box>
      </Box>
    );
    return onNextLine ? (
      <Box mono flexDirection="column" flexShrink={1} minWidth={0}>
        {row}
        {indicator}
      </Box>
    ) : (
      row
    );
  });
};

async function coerceSelection(
  $: EngineInterface,
  raw: unknown,
  loadHost: () => Promise<HostInfo> = () => readCapabilities($),
): Promise<Selection | undefined> {
  if (isSelection(raw)) {
    if (raw.runners["computer-use"] === "codex") return raw;
    const capabilities =
      raw.runners["computer-use"] === "claude"
        ? (await loadHost()).capabilities
        : hostCapabilities(undefined);
    const runners = normalizeComputerUse(raw.runners, capabilities);
    return runners["computer-use"] === raw.runners["computer-use"] ? raw : { ...raw, runners };
  }
  if (!isObject(raw)) return undefined;
  const parsed = parseLegacySetting(raw.setting);
  if (!parsed) return undefined;
  const { capabilities } = await loadHost();
  const fallback =
    parsed.mode === "on"
      ? fallbackSelection(capabilities)
      : defaultSelection(await readStoreDefaults($, capabilities), capabilities, parsed.mode);
  return selectionFromLegacy(parsed, raw.speed, fallback, capabilities);
}

async function selectionMode($: EngineInterface): Promise<Selection["mode"]> {
  const { value: raw } = await $.state.get(SELECTION);
  if (isSelection(raw)) return raw.mode;
  return (isObject(raw) ? parseLegacySetting(raw.setting)?.mode : undefined) ?? "off";
}

async function readSessionSelection(
  $: EngineInterface,
  loadHost?: () => Promise<HostInfo>,
): Promise<Selection> {
  const { value: raw } = await $.state.get(SELECTION);
  return (
    (await coerceSelection($, raw, loadHost)) ?? fallbackSelection(hostCapabilities(undefined))
  );
}

async function readSelectionForCommand(
  $: EngineInterface,
  defaults: Parameters<typeof defaultSelection>[0],
  capabilities: HostCapabilities,
): Promise<Selection> {
  const { value: raw } = await $.state.get(SELECTION);
  const fallback = defaultSelection(defaults, capabilities, "off");
  if (raw === undefined) return fallback;
  return normalizeSelection(raw, fallback, capabilities) ?? fallback;
}

async function recordClaudeTokens($: EngineInterface, id: string): Promise<void> {
  const { value: worker } = await $.state.get({ plugin: "cldex", key: "worker", id });
  if (worker?.assignment.runner !== "claude") return;
  const ref = { plugin: "cldex", key: "workerRun", id } as const;
  const { value: run } = await $.state.get(ref);
  if (!run || run.waiting) return;
  const agent = (await $.agent.list()).find((agent) => agent.id === id);
  if (!agent || agent.tokenCount === run.tokens) return;
  const now = await $.clock.now();
  const risenAt = claudeRise(agent.tokenSamples, now, run.startedAt, run.risenAt);
  await $.state.set(ref, { ...run, tokens: agent.tokenCount, risenAt: risenAt ?? now });
}

async function markClaudeTurnStarting($: EngineInterface, id: string): Promise<void> {
  const ref = { plugin: "cldex", key: "workerRun", id } as const;
  const { value: run = IDLE_RUN } = await $.state.get(ref);
  await $.state.set(ref, { ...run, requestStartedAt: await $.clock.now() });
}

async function workrootDenial(
  $: EngineInterface,
  path: string,
  wake: boolean,
): Promise<string | undefined> {
  let issue: string;
  try {
    if ((await $.fs.stat(path)).kind !== "file") return undefined;
    issue = "The work folder path is not a folder";
  } catch (error) {
    if (!errorText(error).endsWith(" failed: ENOENT")) return undefined;
    issue = "The work folder does not exist";
  }
  return `${issue}: "${path}". Create the folder first and then ${wake ? "send the message" : "start the worker"} again.`;
}

function resumeGate<T>(
  $: EngineInterface,
  id: string,
  kind: Kind | undefined,
  selection: Selection,
  resume: () => Promise<T>,
  loadHost: () => Promise<HostInfo>,
): Promise<T | Refused> {
  return oneComputerUse($, kind, id, () => resumeWorker($, id, selection, resume, loadHost));
}

async function resumeWorker<T>(
  $: EngineInterface,
  id: string,
  selection: Selection,
  resume: () => Promise<T>,
  loadHost: () => Promise<HostInfo>,
): Promise<T | Refused> {
  if (selection.mode === "none") return { refused: "none", deny: NONE_DENIAL };
  const ref = { plugin: "cldex", key: "worker", id } as const;
  const { value: worker, version } = await $.state.get(ref);
  if (!worker) return resume();
  if (selection.mode !== "on") return { refused: "off", deny: OFF_DENIAL };
  const { assignment, kind, cwd } = worker;
  const { capabilities } = await loadHost();
  const resumed = resumedAssignment(kind, assignment, assign(selection, kind, capabilities));
  if ("deny" in resumed) return { refused: "runner", deny: resumed.deny };
  if (resumed.runner === "gemini" && !capabilities.gemini)
    return { refused: "platform", deny: GEMINI_PLATFORM_DENIAL };
  const deny = await workrootDenial($, cwd, true);
  if (deny !== undefined) return { refused: "workroot", deny };
  if (resumed.model !== assignment.model || resumed.effort !== assignment.effort) {
    if (resumed.runner === "claude") await markClaudeTurnStarting($, id);
    await $.state.set(
      ref,
      { ...workerRecord(worker), assignment: resumed },
      { ifVersion: version, lasts: "transcript" },
    );
  }
  return resume();
}

async function oneComputerUse<T>(
  $: EngineInterface,
  kind: Kind | undefined,
  resumeId: string | undefined,
  start: () => Promise<T>,
): Promise<T | Refused> {
  if (kind !== "computer-use") return start();
  const lock = await $.state.get(COMPUTER_SPAWN);
  if (lock.value || !(await $.state.set(COMPUTER_SPAWN, true, { ifVersion: lock.version })).isSet) {
    return { refused: "computer-use", deny: COMPUTER_DENIAL };
  }
  try {
    const agents = await $.agent.list();
    if (
      agents.some(
        (agent) =>
          kindOf(agent.type) === kind &&
          agent.id !== resumeId &&
          (agent.taskStatus === "running" || agent.taskStatus === "pending"),
      )
    ) {
      return { refused: "computer-use", deny: COMPUTER_DENIAL };
    }
    return await start();
  } finally {
    await $.state.set(COMPUTER_SPAWN, false);
  }
}

function leavesConversation({ id, messages }: SessionLoadInput, current: string): boolean {
  return messages === undefined ? id !== current : messages.length === 0 && id === undefined;
}

async function stopLeftWorkers($: EngineInterface, leftWorkers: Set<string>): Promise<void> {
  const left = (await $.agent.list()).filter(
    (agent) =>
      kindOf(agent.type) !== undefined &&
      (agent.taskStatus === "running" ||
        agent.taskStatus === "pending" ||
        agent.status === "waiting"),
  );
  const workers = await Promise.all(
    left.map(async ({ id, status }) => ({
      id,
      reportsStop: status !== "waiting",
      lease: (await $.state.get({ plugin: "cldex", key: "lease", id })).value,
    })),
  );
  for (const { id, reportsStop } of workers) if (reportsStop) leftWorkers.add(id);
  const outcomes = await Promise.all(
    workers.map(async (worker) => {
      const { deny, isError } = await $.tool.call({ tool: "TaskStop", task_id: worker.id });
      return { ...worker, isStopped: deny === undefined && !isError };
    }),
  );
  for (const { id, isStopped } of outcomes) if (!isStopped) leftWorkers.delete(id);
  const stopped = outcomes.filter((worker) => worker.isStopped);
  if (!stopped.length) return;
  await $.state.set(STOPPED_ON_LEAVE, stopped.length, { lasts: "transcript" });
  await Promise.all(stopped.map(({ id, lease }) => lease && leaveTurn($, lease, id)));
}

function spawnResult(result: AgentSpawnResult | Refused): AgentSpawnResult {
  return "refused" in result ? { deny: result.deny } : result;
}

async function trackAssignment(
  pending: Set<Promise<SpawnAssignment>>,
  promise: Promise<SpawnAssignment>,
): Promise<AgentSpawnResult> {
  pending.add(promise);
  try {
    return (await promise).result;
  } finally {
    pending.delete(promise);
  }
}

async function sendFromWorkerView(
  $: EngineInterface,
  agentId: string,
  runner: RelayRunner,
  text: string,
): Promise<void> {
  if (!text.trim()) return;
  try {
    const isStopped = (await listedAgent($, agentId))?.taskStatus === "killed";
    const result = await routeWorkerMessage(
      $,
      agentId,
      text,
      () => sendFromBand($, agentId, text),
      !isStopped,
    );
    if (!result.isDelivered) return $.ui.toast(result.reason, VIEW_MESSAGE_TOAST);
    $.ui.toast(
      result.channel === "steer"
        ? `실행 중인 ${RUNNER_NAMES[runner]} 턴에 메시지를 전달했습니다.`
        : "Claude Code로 보냈습니다. 유휴 워커를 깨우거나 다음 턴까지 대기합니다.",
      VIEW_MESSAGE_TOAST,
    );
  } catch (error) {
    $.ui.toast(errorText(error), VIEW_MESSAGE_TOAST);
  }
}

async function sendFromBand(
  $: EngineInterface,
  agentId: string,
  text: string,
): Promise<SessionSendResult> {
  const agent = await listedAgent($, agentId);
  if (!agent) return { isDelivered: false, reason: STOPPED_WORKER_MESSAGE };
  const send = () => $.session.send({ to: { agentId }, text });
  if (agent.taskStatus === "running" || agent.taskStatus === "pending") return send();
  const loadHost = capabilityLoader($);
  const selection = await readSessionSelection($, loadHost);
  const woken = await resumeGate($, agentId, kindOf(agent.type), selection, send, loadHost);
  return "refused" in woken ? { isDelivered: false, reason: BAND_REFUSALS[woken.refused] } : woken;
}

type RoutedMessage =
  | { isDelivered: true; channel: "steer" | "native" }
  | Extract<SessionSendResult, { isDelivered: false }>;

async function routeWorkerMessage(
  $: EngineInterface,
  id: string,
  text: string,
  deliver: () => Promise<SessionSendResult>,
  canSteer = true,
): Promise<RoutedMessage> {
  const lease = (await $.state.get({ plugin: "cldex", key: "lease", id }).catch(() => undefined))
    ?.value;
  const worker =
    lease?.phase === "gemini"
      ? (await $.state.get({ plugin: "cldex", key: "worker", id }).catch(() => undefined))?.value
      : undefined;
  if (canSteer && lease && lease.phase !== "slot" && worker?.outputSchema == null) {
    const steer = await steerTurn($, lease.relay, lease.phase, id, text);
    if (steer.status === "accepted") return { isDelivered: true, channel: "steer" };
    if (steer.status === "uncertain") return { isDelivered: false, reason: steer.reason };
  }
  const result = await deliver();
  return result.isDelivered ? { isDelivered: true, channel: "native" } : result;
}

async function listedAgent($: EngineInterface, id: string): Promise<AgentInfo | undefined> {
  return (await $.agent.list()).find((agent) => agent.id === id);
}

async function isCldexAgent($: EngineInterface, id: string): Promise<boolean> {
  return (await $.agent.list()).some(
    (agent) => agent.id === id && kindOf(agent.type) !== undefined,
  );
}

async function takePendingPrompts($: EngineInterface, id: string): Promise<PromptText[]> {
  const ref = { plugin: "cldex", key: "pendingPrompts", id } as const;
  for (;;) {
    const { value: prompts = [], version } = await $.state.get(ref);
    if (!prompts.length || (await $.state.set(ref, [], { ifVersion: version })).isSet)
      return prompts;
  }
}

async function rememberGeminiConversation(
  $: EngineInterface,
  id: string,
  conversationId: string | null | undefined,
  tokens = 0,
): Promise<void> {
  if (!conversationId) return;
  const ref = { plugin: "cldex", key: "worker", id } as const;
  for (;;) {
    const { value: kept, version } = await $.state.get(ref);
    if (kept?.assignment.runner !== "gemini") return;
    const worker = workerRecord(kept);
    if (worker.conversationId !== null && worker.conversationId !== conversationId) return;
    const higher = tokens > (worker.geminiTokens ?? 0);
    if (worker.conversationId === conversationId && !higher) return;
    if (
      (
        await $.state.set(
          ref,
          {
            ...worker,
            conversationId,
            ...(higher && { geminiTokens: tokens }),
          },
          { ifVersion: version, lasts: "transcript" },
        )
      ).isSet
    )
      return;
  }
}

async function recordRelayTurnEnd(
  $: EngineInterface,
  id: string,
  isAborted: boolean,
): Promise<void> {
  const { value: worker } = await $.state.get({ plugin: "cldex", key: "worker", id });
  if (worker && worker.assignment.runner !== "claude") {
    await $.state.set({ plugin: "cldex", key: "lastTurnAborted", id }, isAborted);
  }
}

async function warnUnrecognizedInterrupt(
  $: EngineInterface,
  id: string,
  messages: ApiMessages,
): Promise<void> {
  if (
    !(await $.state.get({ plugin: "cldex", key: "lastTurnAborted", id })).value ||
    hasInterruptNotice(messages)
  )
    return;
  $.ui.toast(UNRECOGNIZED_INTERRUPT);
  $.ui.log(`${UNRECOGNIZED_INTERRUPT} (${id})`, { to: "debug" });
}

async function finishLease(
  $: EngineInterface,
  id: string,
  turnId: string,
  shouldStop: boolean,
): Promise<void> {
  const ref = { plugin: "cldex", key: "lease", id } as const;
  const { value: lease, version } = await $.state.get(ref);
  if (lease?.turnId !== turnId) return;
  if (shouldStop && lease.phase !== "slot") {
    const stopped = await stopTurn($, lease.relay, id);
    await rememberGeminiConversation($, id, stopped.conversationId);
  }
  if (!(await $.state.set(ref, null, { ifVersion: version })).isSet) return;
  const released = await releaseSlot($, lease.relay, id).catch((error: unknown) => {
    $.ui.log(`slot release failed: ${errorText(error)}`, { to: "debug" });
  });
  await rememberGeminiConversation($, id, released?.conversationId);
  const runRef = { plugin: "cldex", key: "workerRun", id } as const;
  const { value: run } = await $.state.get(runRef);
  if (run && (run.waiting || run.progress)) {
    await $.state.set(runRef, { ...run, waiting: false, progress: null });
  }
}

function failureText(message: string, canContinue = false, partial?: string | null): string {
  return [
    `[cldex] This worker failed and did not finish its task: ${message.replace(/[.]+$/, "")}.`,
    canContinue ? "Send a message to this worker to continue it." : "",
    partial ?? "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function turnAnswer(result: Extract<TurnState, { state: "done" }>): string {
  if (result.status !== "failed") return result.text ?? "";
  const { kind, message, resetsAt } = result.failure;
  const reset =
    kind === "usage_limit" && resetsAt !== null
      ? ` (resets at ${new Date(resetsAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" })})`
      : "";
  return failureText(message + reset, kind === "app_server_exit", result.text);
}

function progressChunk(text: string): TurnStepThinkingChunk {
  return { kind: "thinking", index: 0, text: text + "\n" };
}

function* answer(e: TurnStepInput, text: string): Generator<TurnStepChunk, TurnStepResult> {
  // Claude Code keeps the first chunk kind for an index. Index zero is reserved for progress.
  if (text !== "") yield { kind: "text", index: 1, text };
  yield { kind: "stop", stopReason: "end_turn", usage: null };
  return {
    turnId: e.turnId,
    index: e.index,
    answer: text,
    toolUses: [],
    stopReason: "end_turn",
    usage: null,
  };
}

async function pick(
  $: EngineInterface,
  pane: Pick<PaneOpenArgs, "id" | "title" | "rows" | "columns">,
): Promise<unknown> {
  const opening = $.ui.open({
    ...pane,
    focus: true,
    closeOnEscape: true,
    holdToasts: true,
    wait: true,
  });
  $.ui.invalidate("ui.render");
  const result = await opening;
  return result.isPlaced ? result.value : undefined;
}

async function applySelection(
  $: EngineInterface,
  selection: Selection,
  slot: Runners | null,
  loadHost: () => Promise<HostInfo>,
): Promise<CommandRunResult> {
  const { capabilities } = await loadHost();
  const before = await readSessionSelection($, loadHost);
  const { value: wasEnabled = false } = await $.state.get(WAS_ENABLED);
  const enabling = before.mode !== "on" && selection.mode === "on";
  const defer = enabling && (await $.session.info()).state?.status === "busy";
  const rules = enabling && !defer ? await readRules($) : undefined;
  if (defer) {
    const beforeMode = before.mode === "none" ? "none" : "off";
    await $.state.set(
      PENDING_ACTIVATION,
      { before: beforeMode, wasEnabled },
      { lasts: "transcript" },
    );
  }
  if (enabling && !wasEnabled) await $.state.set(WAS_ENABLED, true, { lasts: "transcript" });
  await $.state.set(SELECTION, selection, { lasts: "transcript" });
  if (selection.mode !== "on" && (await $.state.get(PENDING_ACTIVATION)).value) {
    await $.state.set(PENDING_ACTIVATION, null);
  }
  if (!defer) {
    const note = transitionNote(
      before.mode,
      selection,
      statusName(selection, slot, capabilities),
      wasEnabled,
    );
    if (note || rules) await appendNotes($, note ? [note] : [], rules);
  }
  return { text: selectedText(selection, slot, capabilities), isTextDisplayOnly: true };
}

async function configure(
  $: EngineInterface,
  { mode }: Selection,
  registrations: (() => Promise<void>)[],
): Promise<void> {
  const { value: original } = await $.state.get(ORIGINAL_LIMIT);
  if (mode === "on") {
    if (!original) {
      const value = await $.env.get("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS");
      const result = await $.env.set("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", "1000");
      if (result.deny) throw new Error(result.deny);
      await $.state.set(ORIGINAL_LIMIT, { value: value ?? null });
    }
    if (registrations.length === 0) {
      for (const [name, { description }] of Object.entries(KINDS)) {
        const { dispose } = await $.agent.register({
          name,
          description,
          prompt: WORKER_PROMPT,
          disallowedTools: ["Agent"],
          background: true,
          model: "haiku",
        });
        registrations.push(dispose);
      }
    }
  } else {
    for (const dispose of registrations.splice(0)) await dispose();
    if (original) {
      const result = await $.env.set(
        "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS",
        original.value ?? undefined,
      );
      if (result.deny) throw new Error(result.deny);
      await $.state.set(ORIGINAL_LIMIT, null);
    }
  }
}

function turnTier(selection: Selection, worker: Worker): Tier {
  const { assignment } = worker;
  if (assignment.runner !== "codex" || selection.mode !== "on") return assignment.tier;
  return selection.runners[worker.kind] === "codex" ? TIERS[selection.speed] : assignment.tier;
}

async function appendPendingActivation($: EngineInterface): Promise<void> {
  const { value: pending, version } = await $.state.get(PENDING_ACTIVATION);
  if (!pending) return;
  const loadHost = capabilityLoader($);
  const selection = await readSessionSelection($, loadHost);
  if (selection.mode !== "on") return;
  let name = statusName(selection, null, hostCapabilities(undefined));
  if (pending.before === "none") {
    const { capabilities } = await loadHost();
    const slot = await readSavedMix($, capabilities);
    name = statusName(selection, slot, capabilities);
  }
  const note = transitionNote(pending.before, selection, name, pending.wasEnabled);
  const rules = await readRules($);
  if ((note || rules) && !(await appendNotes($, note ? [note] : [], rules))) return;
  await $.state.set(PENDING_ACTIVATION, null, { ifVersion: version });
}

async function appendRulesIfNeeded($: EngineInterface): Promise<void> {
  const selection = await readSessionSelection($);
  if (selection.mode !== "on" || (await $.state.get(RULES_HASH)).value) return;
  if ((await $.state.get(PENDING_ACTIVATION)).value) return;
  const rules = await readRules($);
  if (rules) await appendNotes($, [], rules);
}

async function appendNotes(
  $: EngineInterface,
  notes: string[],
  rules?: RulesText,
): Promise<boolean> {
  const texts = rules ? [...notes, rules.text] : notes;
  const { message } = await $.session.append({
    message: { type: "user", content: texts.map((text) => ({ type: "text", text })) },
  });
  if (
    rules &&
    message?.content.some((block) => block.type === "text" && block.text === rules.text)
  ) {
    await $.state.set(RULES_HASH, rules.hash, { lasts: "transcript" });
  }
  return message !== undefined;
}

async function readRules($: EngineInterface): Promise<RulesText | undefined> {
  const source = await $.fs.read(`${$.plugin.root}/rules.md`);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const { value } = await $.state.get(RULES_HASH);
  if (value === hash) return undefined;
  return {
    text: source.replaceAll("{{root}}", $.plugin.root),
    hash,
    changed: typeof value === "string",
  };
}
