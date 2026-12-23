export type Subproject = {
  dir: string;
  label: string;
};

export type Interval = "off" | "5" | "10" | "20";

export type LightenMode = "manual" | "auto";

export type CycleJob = { kind: "cycle"; id: string } & (
  | { phase: "queued" }
  | { phase: "submitted" }
  | { phase: "running"; turnId: string }
  | { phase: "compacting" }
  | { phase: "waiting" }
);

export type LightenJob = { kind: "lighten"; mode: LightenMode; id: string } & (
  | { phase: "queued" }
  | { phase: "submitted" }
  | { phase: "running"; turnId: string }
  | { phase: "checking" }
  | { phase: "fix-submitted" }
  | { phase: "fix-running"; turnId: string }
);

export type UltralightenJob = { kind: "ultralighten"; id: string } & (
  { phase: "queued" } | { phase: "submitted" } | { phase: "running"; turnId: string }
);

export type Job = CycleJob | LightenJob | UltralightenJob;

declare module "claude-code" {
  interface PluginState {
    "context-doc": {
      subproject: Subproject | null;
      interval: Interval;
      compactions: number;
      lastLightenCompaction: number;
      isRestoreOwed: boolean;
      job: Job | null;
      ownTurnId: string;
    };
  }
}
