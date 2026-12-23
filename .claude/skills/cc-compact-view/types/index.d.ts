export type FileChange = {
  kind: "created" | "updated" | "notebook";
  verb: string;
  path: string;
  added?: number;
  removed?: number;
  lines?: number;
};

declare module "claude-code" {
  interface PluginState {
    "cc-compact-view": {
      prompted: string[];
      // Written under a call's id when it joins the session, and under its run's first: the rows
      // that read it draw again.
      joined: StateFamily<number>;
      // One per folded run, by its first row's requestId.
      isOpen: StateFamily<boolean>;
      // One per one-line result, by its tool_use_id: whether a click showed the full diff.
      isDiffOpen: StateFamily<boolean>;
    };
  }
}
