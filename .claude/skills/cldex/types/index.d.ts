export type CodexColumn = 'codex' | 'codex-light' | 'codex-lighter' | 'codex-max'
export type ClaudeColumn = 'claude' | 'claude-light' | 'claude-lighter' | 'claude-max'
export type Column = CodexColumn | ClaudeColumn
export type Setting = Column | 'none' | 'off'
export type Speed = 'normal' | 'fast' | 'ultrafast'
export type ActiveSelection =
  | { setting: CodexColumn; speed: Speed }
  | { setting: ClaudeColumn; speed: 'normal' }
export type Selection = ActiveSelection | { setting: 'none' | 'off'; speed: 'normal' }

export type Kind =
  | 'hard' | 'deep-review' | 'writing' | 'general' | 'light-review' | 'slop-review'
  | 'research' | 'simple' | 'computer-use'
export type ClaudeModel = 'fable' | 'opus' | 'sonnet' | 'haiku'
export type CodexModel = 'gpt-6.2-astra' | 'gpt-6.2-sol' | 'gpt-6.1-terra'
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type Assignment =
  | { runner: 'claude'; model: ClaudeModel; effort: Effort; tier: 'default' }
  | { runner: 'codex'; model: CodexModel; effort: Effort; tier: 'default' | 'priority' | 'ultrafast' }

export type Worker = {
  assignment: Assignment
  kind: Kind
  title: string
  cwd: string
  outputSchema: Record<string, unknown> | null
  threadId: string | null
}

export type WorkerRun = {
  waiting: boolean
  progress: string | null
  startedAt: number | null
  tokens: number
  risenAt: number | null
}

export type RelayAddress = { port: number; pid: number; token: string }
export type TurnLease = { turnId: string; relay: RelayAddress; phase: 'slot' | 'codex' }
export type WorkerRecord = { id: string; size: number }
export type PromptText = { source: 'task' | 'composer' | 'coordinator'; text: string }

declare module 'claude-code' {
  interface PluginState {
    cldex: {
      selection: Selection
      focusedSetting: Setting
      wasEnabled: boolean
      rulesHash: string | null
      pendingActivation: { before: 'none' | 'off'; wasEnabled: boolean } | null
      originalLimit: { value: string | null } | null
      worker: { readonly byId: Worker | null }
      workerOrder: WorkerRecord[]
      workerRun: { readonly byId: WorkerRun }
      computerSpawn: boolean
      relay: RelayAddress | 'launching' | null
      lease: { readonly byId: TurnLease | null }
      wakeText: { readonly byId: { turnId: string; text: string; prompts: PromptText[] } | null }
      pendingPrompts: { readonly byId: PromptText[] }
    }
  }
}
