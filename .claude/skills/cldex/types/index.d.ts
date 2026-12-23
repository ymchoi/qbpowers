export type Runner = "codex" | "claude" | "gemini";
export type Level = "lighter" | "light" | "normal" | "max";
export type Speed = "normal" | "fast" | "ultrafast";
export type Mode = "on" | "none" | "off";
export type Kind =
  | "hard"
  | "deep-review"
  | "writing"
  | "general"
  | "light-review"
  | "slop-review"
  | "research"
  | "simple"
  | "computer-use";
export type Runners = Record<Kind, Runner>;
export type Selection = {
  mode: Mode;
  level: Level;
  speed: Speed;
  runners: Runners;
};
export type LegacySelection = { setting: string; speed: string };
export type StoredSelection = Selection | LegacySelection;
export type HostCapabilities = {
  gemini: boolean;
  claudeComputerUse: boolean;
};
export type PickerRow = "mode" | "speed" | "level" | "mix" | "runner" | Kind;
export type PickerState = {
  session: Selection;
  draft: Selection;
  slot: Runners | null;
  custom: Runners | null;
  focus: PickerRow | null;
  capabilities: HostCapabilities;
};
export type ClaudeModel = "fable" | "opus" | "sonnet" | "haiku";
export type CodexModel = "gpt-6.3-astra" | "gpt-6.2-sol" | "gpt-6.1-terra";
export type CodexTier = "default" | "priority" | "ultrafast";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type GeminiEffort = Exclude<Effort, "max">;
export type GeminiModel =
  `gemini-4-${"hydrogen" | "neon" | "carbon"}-${GeminiEffort}` | `gemini-helium-${GeminiEffort}`;
export type Assignment =
  | { runner: "claude"; model: ClaudeModel; effort: Effort; tier: "default" }
  | { runner: "codex"; model: CodexModel; effort: Effort; tier: CodexTier; chosenTier?: CodexTier }
  | { runner: "gemini"; model: GeminiModel; effort: GeminiEffort; tier: "default" };

export type WorkerDetails = {
  assignment: Assignment;
  kind: Kind;
  title: string;
  cwd: string;
  outputSchema: Record<string, unknown> | null;
};

export type Worker = WorkerDetails & { conversationId: string | null; geminiTokens?: number };
export type KeptWorker = Worker | (WorkerDetails & { threadId: string | null });

export type WorkerRun = {
  waiting: boolean;
  progress: string | null;
  startedAt: number | null;
  requestStartedAt?: number;
  tokens: number;
  risenAt: number | null;
};

export type RelayAddress = { port: number; pid: number; token: string };
export type TurnLease = {
  turnId: string;
  relay: RelayAddress;
  phase: "slot" | Exclude<Assignment["runner"], "claude">;
};
export type WorkerRecord = { id: string; size: number };
export type PromptText = { source: "task" | "composer" | "coordinator"; text: string };

declare module "claude-code" {
  interface PluginState {
    cldex: {
      selection: StoredSelection;
      picker: PickerState | null;
      wasEnabled: boolean;
      rulesHash: string | null;
      pendingActivation: { before: "none" | "off"; wasEnabled: boolean } | null;
      originalLimit: { value: string | null } | null;
      worker: { readonly byId: KeptWorker | null };
      workerOrder: WorkerRecord[];
      workerRun: { readonly byId: WorkerRun };
      computerSpawn: boolean;
      relay: RelayAddress | "launching" | null;
      lease: { readonly byId: TurnLease | null };
      wakeText: { readonly byId: { turnId: string; text: string; prompts: PromptText[] } | null };
      pendingPrompts: { readonly byId: PromptText[] };
      lastTurnAborted: { readonly byId: boolean };
      stoppedOnLeave: number | null;
    };
  }
}
