import type { EngineInterface } from "claude-code";
import type {
  HostCapabilities,
  Kind,
  Level,
  Mode,
  Runner,
  Runners,
  Selection,
  Speed,
} from "../types/index.d.ts";
import {
  computerUseRunner,
  isObject,
  KIND_IDS,
  LEVELS,
  normalizeComputerUse,
  preset,
  presetRunner,
  RUNNERS,
  runnersEqual,
} from "./routing";

export const MODES = ["on", "none", "off"] as const satisfies readonly Mode[];
export const SPEEDS = ["normal", "fast", "ultrafast"] as const satisfies readonly Speed[];
const DEFAULT_RUNNER: Runner = "codex";
const DEFAULT_LEVEL: Level = "light";
const DEFAULT_SPEED: Speed = "normal";
export const USAGE =
  "Usage: /cldex <codex|claude|gemini|saved>[-lighter|-light|-max] [fast|ultrafast] | none | off";

export const STORE_SAVED_MIX = "saved-mix";
export const STORE_LAST_RUNNER = "last-runner";
export const STORE_LAST_LEVEL = "last-level";
export const STORE_LAST_SPEED = "codex-speed";
const LEGACY_LAST_SETTING = "last-setting";
const LEGACY_LAST_SPEED = "last-speed";

type RunnerChoice = Runner | "saved";
export type HeaderValue = RunnerChoice | "custom";
type CommandParse =
  | { kind: "mode"; mode: "none" | "off" }
  | { kind: "apply"; name: RunnerChoice; level: Level; speed: Speed };
type StoreDefaults = {
  runner: RunnerChoice;
  level: Level;
  speed: Speed;
  slot: Runners | null;
};

function isMode(value: unknown): value is Mode {
  return MODES.some((mode) => mode === value);
}

function isLevel(value: unknown): value is Level {
  return LEVELS.some((level) => level === value);
}

function isSpeed(value: unknown): value is Speed {
  return SPEEDS.some((speed) => speed === value);
}

function isRunner(value: unknown): value is Runner {
  return RUNNERS.some((runner) => runner === value);
}

function isRunnerChoice(value: unknown): value is RunnerChoice {
  return value === "saved" || isRunner(value);
}

function isRunners(value: unknown): value is Runners {
  return isObject(value) && KIND_IDS.every((kind) => isRunner(value[kind]));
}

export function isSelection(value: unknown): value is Selection {
  return (
    isObject(value) &&
    isMode(value.mode) &&
    isLevel(value.level) &&
    isSpeed(value.speed) &&
    isRunners(value.runners)
  );
}

function defaultRunners(
  defaults: Pick<StoreDefaults, "runner" | "slot">,
  capabilities: HostCapabilities,
): Runners {
  if (defaults.runner === "saved" && defaults.slot)
    return normalizeComputerUse(defaults.slot, capabilities);
  return preset(defaults.runner === "saved" ? DEFAULT_RUNNER : defaults.runner, capabilities);
}

export function defaultSelection(
  defaults: StoreDefaults,
  capabilities: HostCapabilities,
  mode: Mode = "off",
): Selection {
  return {
    mode,
    level: defaults.level,
    speed: defaults.speed,
    runners: defaultRunners(defaults, capabilities),
  };
}

export function fallbackSelection(capabilities: HostCapabilities): Selection {
  return {
    mode: "off",
    level: DEFAULT_LEVEL,
    speed: DEFAULT_SPEED,
    runners: preset(DEFAULT_RUNNER, capabilities),
  };
}

export function headerValue(
  runners: Runners,
  slot: Runners | null,
  capabilities: HostCapabilities,
): HeaderValue {
  const matched = presetRunner(runners, capabilities);
  if (matched) return matched;
  if (
    slot &&
    runnersEqual(
      normalizeComputerUse(runners, capabilities),
      normalizeComputerUse(slot, capabilities),
    )
  ) {
    return "saved";
  }
  return "custom";
}

function effectiveRunner(runners: Runners, kind: Kind, capabilities: HostCapabilities): Runner {
  const chosen = runners[kind];
  return kind === "computer-use" ? computerUseRunner(chosen, capabilities) : chosen;
}

export function hasAnyCodex(runners: Runners, capabilities: HostCapabilities): boolean {
  return KIND_IDS.some((kind) => effectiveRunner(runners, kind, capabilities) === "codex");
}

export function statusName(
  selection: Selection,
  slot: Runners | null,
  capabilities: HostCapabilities,
): string {
  if (selection.mode !== "on") return selection.mode;
  const hv = headerValue(selection.runners, slot, capabilities);
  return selection.level === "normal" ? hv : `${hv}-${selection.level}`;
}

export function selectedText(
  selection: Selection,
  slot: Runners | null,
  capabilities: HostCapabilities,
): string {
  if (selection.mode !== "on") return selection.mode;
  const name = statusName(selection, slot, capabilities);
  return selection.speed === "normal" ? name : `${name} ${selection.speed}`;
}

export function parseLegacySetting(
  value: unknown,
): { mode: "none" | "off" } | { mode: "on"; runner: Runner; level: Level } | undefined {
  if (value === "none" || value === "off") return { mode: value };
  if (typeof value !== "string") return undefined;
  const match = /^(codex|claude|gemini)(?:-(lighter|light|max))?$/.exec(value);
  if (!match) return undefined;
  return {
    mode: "on",
    runner: match[1] as Runner,
    level: (match[2] ?? "normal") as Level,
  };
}

export function selectionFromLegacy(
  parsed: NonNullable<ReturnType<typeof parseLegacySetting>>,
  rawSpeed: unknown,
  fallback: Pick<Selection, "level" | "speed" | "runners">,
  capabilities: HostCapabilities,
): Selection {
  if (parsed.mode !== "on") {
    return {
      mode: parsed.mode,
      level: fallback.level,
      speed: fallback.speed,
      runners: normalizeComputerUse(fallback.runners, capabilities),
    };
  }
  return {
    mode: "on",
    level: parsed.level,
    speed: isSpeed(rawSpeed) ? rawSpeed : fallback.speed,
    runners: preset(parsed.runner, capabilities),
  };
}

export function normalizeSelection(
  raw: unknown,
  fallback: Pick<Selection, "level" | "speed" | "runners">,
  capabilities: HostCapabilities,
): Selection | undefined {
  if (isSelection(raw)) {
    return { ...raw, runners: normalizeComputerUse(raw.runners, capabilities) };
  }
  if (!isObject(raw)) return undefined;
  const parsed = parseLegacySetting(raw.setting);
  return parsed ? selectionFromLegacy(parsed, raw.speed, fallback, capabilities) : undefined;
}

export function parseCommand(args: string): CommandParse | undefined {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 2) return undefined;
  const [head, tail] = tokens;
  if (head === "none" || head === "off") {
    return tail === undefined ? { kind: "mode", mode: head } : undefined;
  }
  const match = /^(codex|claude|gemini|saved)(?:-(lighter|light|max))?$/.exec(head ?? "");
  if (!match) return undefined;
  if (tail !== undefined && tail !== "fast" && tail !== "ultrafast") return undefined;
  return {
    kind: "apply",
    name: match[1] as RunnerChoice,
    level: (match[2] ?? "normal") as Level,
    speed: tail ?? "normal",
  };
}

export function transitionNote(
  beforeMode: Mode,
  after: Selection,
  afterName: string,
  wasEnabled: boolean,
): string | undefined {
  if (beforeMode === after.mode) return undefined;
  if (after.mode === "none") {
    return "The user set cldex to none: start no workers and no other subagents, and do all the work yourself. Workers already running finish; take their results.";
  }
  if (after.mode === "off") {
    return "The user turned cldex off: its rules no longer apply and its worker kinds are gone.";
  }
  if (beforeMode === "none")
    return `The user set cldex to ${afterName}: delegate work to cldex workers again.`;
  if (beforeMode === "off" && wasEnabled)
    return "The user turned cldex on again: its rules apply as before.";
  return undefined;
}

export async function readSavedMix(
  $: EngineInterface,
  capabilities: HostCapabilities,
): Promise<Runners | null> {
  const raw = await $.store.get(STORE_SAVED_MIX);
  return isRunners(raw) ? normalizeComputerUse(raw, capabilities) : null;
}

export async function readStoreDefaults(
  $: EngineInterface,
  capabilities: HostCapabilities,
): Promise<StoreDefaults> {
  const [rawSlot, rawRunner, rawLevel, rawSpeed] = await Promise.all([
    $.store.get(STORE_SAVED_MIX),
    $.store.get(STORE_LAST_RUNNER),
    $.store.get(STORE_LAST_LEVEL),
    $.store.get(STORE_LAST_SPEED),
  ]);
  const slot = isRunners(rawSlot) ? normalizeComputerUse(rawSlot, capabilities) : null;
  let runner = isRunnerChoice(rawRunner) ? rawRunner : undefined;
  let level = isLevel(rawLevel) ? rawLevel : undefined;
  let speed = isSpeed(rawSpeed) ? rawSpeed : undefined;

  if (runner === undefined || level === undefined || speed === undefined) {
    const [legacySetting, legacySpeed] = await Promise.all([
      $.store.get(LEGACY_LAST_SETTING),
      $.store.get(LEGACY_LAST_SPEED),
    ]);
    if (legacySetting !== undefined || legacySpeed !== undefined) {
      const parsed = parseLegacySetting(legacySetting);
      if (runner === undefined) runner = parsed?.mode === "on" ? parsed.runner : DEFAULT_RUNNER;
      if (level === undefined) level = parsed?.mode === "on" ? parsed.level : DEFAULT_LEVEL;
      if (speed === undefined) speed = isSpeed(legacySpeed) ? legacySpeed : DEFAULT_SPEED;
    }
  }

  return {
    runner: runner === "saved" && !slot ? DEFAULT_RUNNER : (runner ?? DEFAULT_RUNNER),
    level: level ?? DEFAULT_LEVEL,
    speed: speed ?? DEFAULT_SPEED,
    slot,
  };
}

async function migrateLegacyStore($: EngineInterface): Promise<void> {
  const [legacySetting, legacySpeed, rawRunner, rawLevel, rawSpeed] = await Promise.all([
    $.store.get(LEGACY_LAST_SETTING),
    $.store.get(LEGACY_LAST_SPEED),
    $.store.get(STORE_LAST_RUNNER),
    $.store.get(STORE_LAST_LEVEL),
    $.store.get(STORE_LAST_SPEED),
  ]);
  if (legacySetting === undefined && legacySpeed === undefined) return;
  const parsed = parseLegacySetting(legacySetting);
  const writes: Promise<unknown>[] = [];
  if (!isRunnerChoice(rawRunner)) {
    const runner = parsed?.mode === "on" ? parsed.runner : DEFAULT_RUNNER;
    writes.push($.store.set(STORE_LAST_RUNNER, runner, { ifVersion: 0 }));
  }
  if (!isLevel(rawLevel)) {
    writes.push(
      $.store.set(STORE_LAST_LEVEL, parsed?.mode === "on" ? parsed.level : DEFAULT_LEVEL, {
        ifVersion: 0,
      }),
    );
  }
  if (!isSpeed(rawSpeed)) {
    writes.push(
      $.store.set(STORE_LAST_SPEED, isSpeed(legacySpeed) ? legacySpeed : DEFAULT_SPEED, {
        ifVersion: 0,
      }),
    );
  }
  await Promise.all(writes);
  await Promise.all([
    legacySetting !== undefined ? $.store.delete(LEGACY_LAST_SETTING) : Promise.resolve(),
    legacySpeed !== undefined ? $.store.delete(LEGACY_LAST_SPEED) : Promise.resolve(),
  ]);
}

export async function saveStoreSelection(
  $: EngineInterface,
  selection: Selection,
  slot: Runners | null,
  capabilities: HostCapabilities,
): Promise<void> {
  if (selection.mode !== "on") return;
  const hv = headerValue(selection.runners, slot, capabilities);
  await Promise.all([
    $.store.set(STORE_LAST_LEVEL, selection.level),
    $.store.set(STORE_LAST_SPEED, selection.speed),
    hv === "custom" ? Promise.resolve() : $.store.set(STORE_LAST_RUNNER, hv),
  ]);
  await migrateLegacyStore($);
}
