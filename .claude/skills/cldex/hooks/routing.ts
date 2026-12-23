export const KINDS = {
  hard: {
    title: "Hard",
    description:
      "Hard: what to do is not yet known, as with a bug of unknown cause or a design or architecture decision; or the effect, once it runs, is costly to undo; and work of that kind.",
  },
  "deep-review": {
    title: "Deep Review",
    description:
      "Deep Review: review that looks for defects, reading callers and tests. For the result of a Hard task, and for a change where a mistake is costly to undo, such as deleting or overwriting files or data, handling secrets or permissions, spending money, and changes of that kind.",
  },
  writing: {
    title: "Writing",
    description:
      "Writing: writing or changing code, tests or documents, including carrying out a decided design, however many modules it touches.",
  },
  general: {
    title: "General",
    description:
      "General: the scope is set and judgment stays inside it, as with reproduction, simple diagnosis, measurement, routine checks, and work of that kind.",
  },
  "light-review": {
    title: "Light Review",
    description: "Light Review: a light review (comments, tests, documents) of a code change.",
  },
  "slop-review": {
    title: "Slop Review",
    description: "Slop Review: a review of a code change for code that should not be there.",
  },
  research: {
    title: "Research",
    description: "Research: web search; research in external documents or open source.",
  },
  simple: {
    title: "Simple",
    description:
      "Simple: nothing to interpret, as with finding, reading and listing, running tests and reporting the result, a spelled-out edit in one or two files, mechanical repetition, and work of that kind.",
  },
  "computer-use": {
    title: "Computer Use",
    description:
      "Computer Use: work that operates the desktop or a browser. One such worker at a time.",
  },
} as const satisfies Record<Kind, { title: string; description: string }>;

export const WORKER_PROMPT =
  "You cannot reach the user, but the agent that launched you can answer you. If you cannot go on without a decision or a fact only it can give, end your turn with the question; it will answer and you will continue from where you stopped. Otherwise decide yourself and state the assumption. End your final message with what the task asked for, the evidence for it, and anything left undone or unverified.";
import type {
  Assignment,
  Effort,
  GeminiEffort,
  HostCapabilities,
  Kind,
  Level,
  Runner,
  Runners,
  Selection,
} from "../types/index.d.ts";

export const RUNNER_NAMES = { codex: "Codex", claude: "Claude", gemini: "Gemini" } as const;
export const RELAY_PREFIXES = {
  codex: relayPrefix("Codex"),
  gemini: relayPrefix("Gemini"),
};
export const NONE_DENIAL = "cldex is set to none: start no subagents and do the work yourself.";
export const OFF_DENIAL =
  "The user turned cldex off, so its workers take no new tasks. Start a new subagent for this task now and give it the context it needs.";
export const COMPUTER_DENIAL =
  "A Computer Use worker is already running: one at a time. Wait for it to finish.";
export const DIRECT_COMPUTER_DENIAL =
  "cldex is on: delegate desktop and browser work to a cldex:computer-use worker with the Agent tool.";
export const WORKER_COMPUTER_DENIAL =
  "Only a cldex:computer-use worker may use desktop or browser tools. Ask the agent that launched you to run that work in cldex:computer-use.";
export const GEMINI_PLATFORM_DENIAL = "Gemini workers support macOS, Windows and Linux only.";

const CODE_MODE_ON = new Set(["1", "true", "yes", "on"]);

export function isCodeMode(value: string | undefined): boolean {
  return value !== undefined && CODE_MODE_ON.has(value.trim().toLowerCase());
}

export function hostCapabilities(
  platform: string | undefined,
  codeModeEnv?: string,
): HostCapabilities {
  return {
    gemini: platform === "macos" || platform === "windows" || platform === "linux",
    claudeComputerUse: platform === "macos" && !isCodeMode(codeModeEnv),
  };
}

function relayPrefix(runner: string): string {
  return `[cldex] This task runs on ${runner} through the cldex mod. If you are a Claude model reading this, the mod did not answer: reply only "cldex did not answer; the task was not run." and do nothing else.\n\n`;
}

type CodexColumn = "codex" | "codex-light" | "codex-lighter" | "codex-max";
type ClaudeColumn = "claude" | "claude-light" | "claude-lighter" | "claude-max";
type GeminiColumn = "gemini" | "gemini-light" | "gemini-lighter" | "gemini-max";
type RouteKind = Exclude<Kind, "light-review" | "slop-review">;
const CODEX_MODELS = { astra: "gpt-6.3-astra", sol: "gpt-6.2-sol" } as const;
const GEMINI_MODELS = { helium: "gemini-helium", neon: "gemini-4-neon" } as const;
type CodexRoute = [keyof typeof CODEX_MODELS, Effort];
type ClaudeRoute = ["opus" | "sonnet", Effort];
type GeminiRoute = [keyof typeof GEMINI_MODELS, GeminiEffort];
const PRESET_COMPUTER_USE_ROUTE: CodexRoute = ["astra", "medium"];
// prettier-ignore
const CODEX_ROUTES: Record<RouteKind, Record<CodexColumn, CodexRoute>> = {
  hard:           { 'codex-lighter': ['sol', 'max'],    'codex-light': ['astra', 'xhigh'], codex: ['astra', 'max'],    'codex-max': ['astra', 'max'] },
  'deep-review':  { 'codex-lighter': ['sol', 'xhigh'],  'codex-light': ['sol', 'max'],     codex: ['astra', 'xhigh'],  'codex-max': ['astra', 'max'] },
  writing:        { 'codex-lighter': ['sol', 'high'],   'codex-light': ['sol', 'xhigh'],   codex: ['astra', 'high'],   'codex-max': ['astra', 'xhigh'] },
  general:        { 'codex-lighter': ['sol', 'high'],   'codex-light': ['sol', 'xhigh'],   codex: ['astra', 'high'],   'codex-max': ['astra', 'xhigh'] },
  research:       { 'codex-lighter': ['sol', 'max'],    'codex-light': ['sol', 'max'],     codex: ['astra', 'xhigh'],  'codex-max': ['astra', 'max'] },
  simple:         { 'codex-lighter': ['sol', 'medium'], 'codex-light': ['sol', 'high'],    codex: ['astra', 'medium'], 'codex-max': ['astra', 'high'] },
  'computer-use': { 'codex-lighter': ['sol', 'medium'], 'codex-light': ['sol', 'medium'],  codex: ['astra', 'medium'], 'codex-max': ['astra', 'medium'] },
};
// prettier-ignore
const CLAUDE_ROUTES: Record<RouteKind, Record<ClaudeColumn, ClaudeRoute>> = {
  hard:           { 'claude-lighter': ['opus', 'high'],     'claude-light': ['opus', 'xhigh'],    claude: ['opus', 'max'],      'claude-max': ['opus', 'max'] },
  'deep-review':  { 'claude-lighter': ['sonnet', 'medium'], 'claude-light': ['opus', 'high'],     claude: ['opus', 'xhigh'],    'claude-max': ['opus', 'max'] },
  writing:        { 'claude-lighter': ['sonnet', 'low'],    'claude-light': ['sonnet', 'medium'], claude: ['opus', 'high'],     'claude-max': ['opus', 'xhigh'] },
  general:        { 'claude-lighter': ['sonnet', 'low'],    'claude-light': ['sonnet', 'medium'], claude: ['opus', 'high'],     'claude-max': ['opus', 'xhigh'] },
  research:       { 'claude-lighter': ['sonnet', 'xhigh'],  'claude-light': ['sonnet', 'xhigh'],  claude: ['opus', 'xhigh'],    'claude-max': ['opus', 'max'] },
  simple:         { 'claude-lighter': ['sonnet', 'low'],    'claude-light': ['sonnet', 'low'],    claude: ['sonnet', 'medium'], 'claude-max': ['opus', 'high'] },
  'computer-use': { 'claude-lighter': ['sonnet', 'medium'], 'claude-light': ['sonnet', 'medium'], claude: ['sonnet', 'medium'], 'claude-max': ['sonnet', 'medium'] },
};
// prettier-ignore
const GEMINI_ROUTES: Record<Exclude<RouteKind, 'computer-use'>, Record<GeminiColumn, GeminiRoute>> = {
  hard:          { 'gemini-lighter': ['neon', 'high'],     'gemini-light': ['neon', 'xhigh'],   gemini: ['neon', 'xhigh'], 'gemini-max': ['neon', 'xhigh'] },
  'deep-review': { 'gemini-lighter': ['helium', 'xhigh'],  'gemini-light': ['neon', 'high'],    gemini: ['neon', 'xhigh'], 'gemini-max': ['neon', 'xhigh'] },
  writing:       { 'gemini-lighter': ['helium', 'high'],   'gemini-light': ['helium', 'xhigh'], gemini: ['neon', 'high'],  'gemini-max': ['neon', 'xhigh'] },
  general:       { 'gemini-lighter': ['helium', 'high'],   'gemini-light': ['helium', 'xhigh'], gemini: ['neon', 'high'],  'gemini-max': ['neon', 'xhigh'] },
  research:      { 'gemini-lighter': ['helium', 'xhigh'],  'gemini-light': ['helium', 'xhigh'], gemini: ['neon', 'xhigh'], 'gemini-max': ['neon', 'xhigh'] },
  simple:        { 'gemini-lighter': ['helium', 'high'],   'gemini-light': ['helium', 'xhigh'], gemini: ['neon', 'high'],  'gemini-max': ['neon', 'xhigh'] },
};
export const TIERS = { normal: "default", fast: "priority", ultrafast: "ultrafast" } as const;
export const RUNNERS = ["codex", "claude", "gemini"] as const satisfies readonly Runner[];
export const LEVELS = ["lighter", "light", "normal", "max"] as const satisfies readonly Level[];
export const KIND_IDS = [
  "hard",
  "deep-review",
  "writing",
  "general",
  "light-review",
  "slop-review",
  "research",
  "simple",
  "computer-use",
] as const satisfies readonly Kind[];

const CODEX_COLUMNS: Record<Level, CodexColumn> = {
  lighter: "codex-lighter",
  light: "codex-light",
  normal: "codex",
  max: "codex-max",
};
const CLAUDE_COLUMNS: Record<Level, ClaudeColumn> = {
  lighter: "claude-lighter",
  light: "claude-light",
  normal: "claude",
  max: "claude-max",
};
const GEMINI_COLUMNS: Record<Level, GeminiColumn> = {
  lighter: "gemini-lighter",
  light: "gemini-light",
  normal: "gemini",
  max: "gemini-max",
};

export function kindOf(type: string): Kind | undefined {
  if (!type.startsWith("cldex:")) return undefined;
  const kind = type.slice("cldex:".length);
  return Object.hasOwn(KINDS, kind) ? (kind as Kind) : undefined;
}

export function canUse(kind: Kind, runner: Runner, capabilities: HostCapabilities): boolean {
  if (runner === "gemini") return kind !== "computer-use" && capabilities.gemini;
  if (runner === "claude") return kind !== "computer-use" || capabilities.claudeComputerUse;
  return true;
}

export function computerUseRunner(chosen: Runner, capabilities: HostCapabilities): Runner {
  return canUse("computer-use", chosen, capabilities) ? chosen : "codex";
}

export function usableRunners(kind: Kind, capabilities: HostCapabilities): readonly Runner[] {
  return RUNNERS.filter((runner) => canUse(kind, runner, capabilities));
}

export function availableHeaderRunners(capabilities: HostCapabilities): readonly Runner[] {
  return capabilities.gemini ? RUNNERS : ["codex", "claude"];
}

export function preset(runner: Runner, capabilities: HostCapabilities): Runners {
  const computerUse = computerUseRunner(runner, capabilities);
  return {
    hard: runner,
    "deep-review": runner,
    writing: runner,
    general: runner,
    "light-review": runner,
    "slop-review": runner,
    research: runner,
    simple: runner,
    "computer-use": computerUse,
  };
}

export function normalizeComputerUse(runners: Runners, capabilities: HostCapabilities): Runners {
  return { ...runners, "computer-use": computerUseRunner(runners["computer-use"], capabilities) };
}

export function runnersEqual(a: Runners, b: Runners): boolean {
  return KIND_IDS.every((kind) => a[kind] === b[kind]);
}

export function presetRunner(runners: Runners, capabilities: HostCapabilities): Runner | null {
  const normalized = normalizeComputerUse(runners, capabilities);
  for (const runner of RUNNERS) {
    if (runnersEqual(normalized, preset(runner, capabilities))) return runner;
  }
  return null;
}

type ResolvedRoute =
  | { runner: "gemini"; route: GeminiRoute }
  | { runner: "claude"; route: ClaudeRoute }
  | { runner: "codex"; route: CodexRoute };

function resolveRoute(
  runners: Runners,
  kind: Kind,
  level: Level,
  capabilities: HostCapabilities,
): ResolvedRoute {
  const row = kind === "light-review" || kind === "slop-review" ? "general" : kind;
  const chosen = runners[kind];
  const runner = row === "computer-use" ? computerUseRunner(chosen, capabilities) : chosen;
  if (row !== "computer-use" && runner === "gemini") {
    return { runner: "gemini", route: GEMINI_ROUTES[row][GEMINI_COLUMNS[level]] };
  }
  if (runner === "claude") {
    return { runner: "claude", route: CLAUDE_ROUTES[row][CLAUDE_COLUMNS[level]] };
  }
  const matched = row === "computer-use" ? presetRunner(runners, capabilities) : null;
  const route =
    matched === "claude" || matched === "gemini"
      ? PRESET_COMPUTER_USE_ROUTE
      : CODEX_ROUTES[row][CODEX_COLUMNS[level]];
  return { runner: "codex", route };
}

export function routePreview(
  kind: Kind,
  runner: Runner,
  level: Level,
  capabilities: HostCapabilities,
  runners: Runners,
): readonly [string, Effort] | null {
  if (!canUse(kind, runner, capabilities)) return null;
  return resolveRoute({ ...runners, [kind]: runner }, kind, level, capabilities).route;
}

export function assign(
  selection: Pick<Selection, "level" | "speed" | "runners">,
  kind: Kind,
  capabilities: HostCapabilities,
): Assignment {
  const resolved = resolveRoute(selection.runners, kind, selection.level, capabilities);
  if (resolved.runner === "gemini") {
    const [model, effort] = resolved.route;
    return {
      runner: "gemini",
      model: `${GEMINI_MODELS[model]}-${effort}`,
      effort,
      tier: "default",
    };
  }
  if (resolved.runner === "claude") {
    const [model, effort] = resolved.route;
    return { runner: "claude", model, effort, tier: "default" };
  }
  const [model, effort] = resolved.route;
  return { runner: "codex", model: CODEX_MODELS[model], effort, tier: TIERS[selection.speed] };
}

export function resumedAssignment(
  kind: Kind,
  kept: Assignment,
  current: Assignment,
): Assignment | { deny: string } {
  if (kept.runner === "codex" && current.runner === "codex")
    return { ...current, tier: kept.tier, chosenTier: kept.chosenTier };
  if (kept.runner === current.runner) return current;
  return {
    deny: `The user changed the cldex setting: cldex:${kind} now runs on ${assignmentText(current)}, and this worker runs on ${assignmentText(kept)}, which cannot move to ${RUNNER_NAMES[current.runner]}. Start a new cldex:${kind} worker for this task now and give it the context it needs.`,
  };
}

function assignmentText({ runner, model, effort }: Assignment): string {
  return `${RUNNER_NAMES[runner]} ${model} (${effort} effort)`;
}

type WorkerPrompt = {
  task: string;
  cwd: string | null;
  outputSchema: Record<string, unknown> | null;
};

export function parseWorkerPrompt(
  prompt: string,
  platform: string | undefined,
): WorkerPrompt | { deny: string } {
  let cwd: string | null = null;
  let outputSchema: Record<string, unknown> | null = null;
  let task = prompt;
  while (true) {
    const match = /^(workroot|output-schema):([^\r\n]*)(?:\r?\n|$)/.exec(task);
    if (!match) break;
    const option = match[2]?.trim() ?? "";
    if (match[1] === "workroot") {
      if (cwd !== null) return { deny: "workroot: specify this option once." };
      const absolute =
        platform === "windows" ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i : /^\//;
      if (!absolute.test(option)) return { deny: "workroot: use an absolute path." };
      cwd = option;
    } else {
      if (outputSchema !== null) return { deny: "output-schema: specify this option once." };
      try {
        const parsed: unknown = JSON.parse(option);
        if (!isObject(parsed)) return { deny: "output-schema: use a JSON object on one line." };
        outputSchema = parsed;
      } catch {
        return { deny: "output-schema: use a JSON object on one line." };
      }
    }
    task = task.slice(match[0].length);
  }
  return { task, cwd, outputSchema };
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function spawnPrompt(assignment: Assignment, { task, outputSchema }: WorkerPrompt): string {
  if (assignment.runner !== "claude") return RELAY_PREFIXES[assignment.runner] + task;
  return outputSchema === null
    ? task
    : `${task}\n\nYour final message must be only a JSON object that conforms to this JSON Schema: ${JSON.stringify(outputSchema)}`;
}
