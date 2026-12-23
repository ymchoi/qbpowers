import type { AgentInfo, Color, EngineInterface } from "claude-code";
import type {
  Assignment,
  ClaudeModel,
  CodexTier,
  Effort,
  Kind,
  Speed,
  WorkerRun,
} from "../types/index.d.ts";

export const MODEL_COLORS = new Map<string, Color>([
  ["astra", "#af87ff"],
  ["sol", "#5fafff"],
  ["terra", "#5fc86e"],
  ["fable", "#ff87af"],
  ["opus", "#d77758"],
  ["sonnet", "#ff87af"],
  ["haiku", "#f0b270"],
  ["helium", "#5fd7d7"],
  ["hydro", "#5fd7d7"],
  ["neon", "#af87ff"],
  ["carbon", "#c8d2dc"],
]);

export const RUNNER_COLORS: Record<Assignment["runner"], Color> = {
  codex: "#5fafff",
  claude: "claude",
  gemini: "#5fd7d7",
};

export const EFFORT_COLORS: Partial<Record<Effort, Color>> = {
  low: "#808080",
  high: "#ebcd50",
  xhigh: "#ffa53c",
  max: "#ff4b4b",
};

export const KIND_COLORS: Record<Kind, Color> = {
  hard: "#ff5555",
  "deep-review": "#be78ff",
  "light-review": "#cdafff",
  "slop-review": "#a591d2",
  writing: "#5a8cff",
  general: "#28c8c8",
  research: "#ebcd50",
  simple: "#969696",
  "computer-use": "#78d278",
};

export const RISE_MS = 60_000;
export const ELAPSED_COLUMNS = 7;
export const TOKEN_COLUMNS = 5;
const SAMPLE_MS = 5000;

export function displayModel(model: Assignment["model"]): string {
  if (model.startsWith("gemini-helium-")) return "helium";
  if (model.startsWith("gemini-4-hydrogen-")) return "hydro";
  if (model.startsWith("gemini-4-neon-")) return "neon";
  if (model.startsWith("gemini-4-carbon-")) return "carbon";
  return model.replace(/^gpt-[\d.]+-/, "");
}

async function claudeAliasId($: EngineInterface, model: ClaudeModel): Promise<string> {
  switch (model) {
    case "fable":
      return (await $.env.get("ANTHROPIC_DEFAULT_FABLE_MODEL")) || "claude-fable-5-2";
    case "opus":
      return (await $.env.get("ANTHROPIC_DEFAULT_OPUS_MODEL")) || "claude-opus-5-6";
    case "sonnet":
      return (await $.env.get("ANTHROPIC_DEFAULT_SONNET_MODEL")) || "claude-sonnet-5-6";
    case "haiku":
      return (await $.env.get("ANTHROPIC_DEFAULT_HAIKU_MODEL")) || "claude-haiku-5-5";
  }
}

export async function claudeRequestDifferences(
  $: EngineInterface,
  assignment: Assignment,
  run: WorkerRun,
  request: AgentInfo["lastRequest"],
): Promise<string> {
  const startedAt = run.requestStartedAt ?? run.startedAt;
  if (
    assignment.runner !== "claude" ||
    run.waiting ||
    startedAt === null ||
    !request ||
    request.at < startedAt
  )
    return "";
  const assignedId = (await claudeAliasId($, assignment.model)).replace(/\[1m\]$/, "");
  const differences = [];
  if (request.model !== assignedId) {
    differences.push(request.model.replace(/^claude-/, ""));
  }
  if (request.effort !== assignment.effort) {
    differences.push(request.effort === undefined ? "none" : String(request.effort));
  }
  return differences.length === 0 ? "" : `→ ${differences.join(" ")}`;
}

const SPEED_WORDS = {
  default: "normal",
  priority: "fast",
  ultrafast: "ultrafast",
} as const satisfies Record<CodexTier, Speed>;

export function speedWord(tier: Assignment["tier"]): "fast" | "ultrafast" | null {
  return tier === "default" ? null : SPEED_WORDS[tier];
}

export function speedText(assignment: Assignment): string {
  const used = speedWord(assignment.tier);
  if (assignment.runner !== "codex" || assignment.chosenTier === undefined) return used ?? "";
  return `${SPEED_WORDS[assignment.chosenTier]}→${SPEED_WORDS[assignment.tier]}`;
}

export function workerElapsed(run: WorkerRun, now: number): string {
  return run.waiting || run.startedAt === null ? "대기" : elapsedText(now - run.startedAt);
}

function elapsedText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 100) return `${hours}h`;
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function tokenText(count: number): string {
  if (count < 1000) return String(count);
  const [value, unit] = Math.round(count / 1e3) < 1000 ? [count / 1e3, "K"] : [count / 1e6, "M"];
  return value < 9.95 ? `${value.toFixed(1)}${unit}` : `${Math.round(value)}${unit}`;
}

export function claudeRise(
  samples: readonly number[],
  now: number,
  startedAt: number | null,
  recorded: number | null,
): number | null {
  const latest = samples.findLastIndex((count, i) => i > 0 && count > (samples[i - 1] ?? 0));
  if (latest !== -1)
    return Math.max(now - (samples.length - 1 - latest) * SAMPLE_MS, recorded ?? 0);
  if (startedAt !== null && now - startedAt <= RISE_MS && (samples[0] ?? 0) > 0)
    return recorded ?? startedAt;
  return recorded;
}
