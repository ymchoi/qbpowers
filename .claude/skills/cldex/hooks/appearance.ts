import type { Color } from 'claude-code'
import type { Assignment, Effort, Kind, WorkerRun } from '../types/index.d.ts'

export const MODEL_COLORS = new Map<string, Color>([
  ['astra', '#af87ff'], ['sol', '#5fafff'], ['terra', '#5fc86e'],
  ['fable', '#ff87af'], ['opus', '#d77758'], ['sonnet', 'claude'], ['haiku', '#f0b270'],
  ['hydro', '#5fd7d7'], ['neon', '#af87ff'], ['carbon', '#c8d2dc'],
])

export const RUNNER_COLORS: Record<Assignment['runner'], Color> = {
  codex: '#5fafff', claude: 'claude', gemini: '#5fd7d7',
}

export const EFFORT_COLORS: Partial<Record<Effort, Color>> = {
  low: '#808080', high: '#ebcd50', xhigh: '#ffa53c', max: '#ff4b4b',
}

export const KIND_COLORS: Record<Kind, Color> = {
  hard: '#ff5555', 'deep-review': '#be78ff', 'light-review': '#cdafff', 'slop-review': '#a591d2',
  writing: '#5a8cff', general: '#28c8c8', research: '#ebcd50', simple: '#969696', 'computer-use': '#78d278',
}

export const RISE_MS = 60_000
export const ELAPSED_COLUMNS = 7
export const TOKEN_COLUMNS = 5
const SAMPLE_MS = 5000

export function displayModel(model: Assignment['model']): string {
  if (model.startsWith('gemini-4-hydrogen-')) return 'hydro'
  if (model.startsWith('gemini-4-neon-')) return 'neon'
  if (model.startsWith('gemini-4-carbon-')) return 'carbon'
  return model.replace(/^gpt-[\d.]+-/, '')
}

export function speedWord(tier: Assignment['tier']): 'fast' | 'ultrafast' | null {
  return tier === 'priority' ? 'fast' : tier === 'ultrafast' ? 'ultrafast' : null
}

export function workerElapsed(run: WorkerRun, now: number): string {
  return run.waiting || run.startedAt === null ? '대기' : elapsedText(now - run.startedAt)
}

function elapsedText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours >= 100) return `${hours}h`
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
}

export function tokenText(count: number): string {
  if (count < 1000) return String(count)
  const [value, unit] = Math.round(count / 1e3) < 1000 ? [count / 1e3, 'K'] : [count / 1e6, 'M']
  return value < 9.95 ? `${value.toFixed(1)}${unit}` : `${Math.round(value)}${unit}`
}

export function claudeRise(
  samples: readonly number[], now: number, startedAt: number | null, recorded: number | null,
): number | null {
  const latest = samples.findLastIndex((count, i) => i > 0 && count > (samples[i - 1] ?? 0))
  if (latest !== -1) return Math.max(now - (samples.length - 1 - latest) * SAMPLE_MS, recorded ?? 0)
  if (startedAt !== null && now - startedAt <= RISE_MS && (samples[0] ?? 0) > 0) return recorded ?? startedAt
  return recorded
}
