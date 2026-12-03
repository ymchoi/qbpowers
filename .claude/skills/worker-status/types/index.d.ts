export type WorkerRow = {
  work: string
  model: string
  effort: string
  tier: 'fast' | 'ultrafast' | null
  startedAt: number
  tokens: number
  risenAt: number | null
  kind: string
  title: string
}

declare module 'claude-code' {
  interface PluginState {
    'worker-status': {
      column: string | null
      workers: Shaped<{ at: number; rows: WorkerRow[] }>
      top: number
    }
  }
}
