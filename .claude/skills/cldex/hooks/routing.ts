export const KINDS = {
  hard: {
    title: 'Hard',
    description: 'Hard: what to do is not yet known, as with a bug of unknown cause or a design or architecture decision; or the effect, once it runs, is costly to undo; and work of that kind.',
  },
  'deep-review': {
    title: 'Deep Review',
    description: 'Deep Review: review that looks for defects, reading callers and tests. For the result of a Hard task, and for a change where a mistake is costly to undo, such as deleting or overwriting files or data, handling secrets or permissions, spending money, and changes of that kind.',
  },
  writing: {
    title: 'Writing',
    description: 'Writing: writing or changing code, tests or documents, including carrying out a decided design, however many modules it touches.',
  },
  general: {
    title: 'General',
    description: 'General: the scope is set and judgment stays inside it, as with reproduction, simple diagnosis, measurement, routine checks, and work of that kind.',
  },
  'light-review': {
    title: 'Light Review',
    description: 'Light Review: a light review (comments, tests, documents) of a code change.',
  },
  'slop-review': {
    title: 'Slop Review',
    description: 'Slop Review: a review of a code change for code that should not be there.',
  },
  research: {
    title: 'Research',
    description: 'Research: web search; research in external documents or open source.',
  },
  simple: {
    title: 'Simple',
    description: 'Simple: nothing to interpret, as with finding, reading and listing, running tests and reporting the result, a spelled-out edit in one or two files, mechanical repetition, and work of that kind.',
  },
  'computer-use': {
    title: 'Computer Use',
    description: 'Computer Use: work that operates the desktop or a browser by screen, mouse and keyboard. One such worker at a time.',
  },
} as const satisfies Record<Kind, { title: string; description: string }>

export const WORKER_PROMPT = 'You cannot reach the user, but the agent that launched you can answer you. If you cannot go on without a decision or a fact only it can give, end your turn with the question; it will answer and you will continue from where you stopped. Otherwise decide yourself and state the assumption. End your final message with what the task asked for, the evidence for it, and anything left undone or unverified.'
import type { ActiveSelection, Assignment, ClaudeColumn, CodexColumn, Effort, GeminiColumn, GeminiEffort, Kind } from '../types/index.d.ts'
import { isCodexColumn, isGeminiColumn } from './settings'


export const RUNNER_NAMES = { codex: 'Codex', claude: 'Claude', gemini: 'Gemini' } as const
export const RELAY_PREFIXES = {
  codex: relayPrefix('Codex'),
  gemini: relayPrefix('Gemini'),
}
export const NONE_DENIAL = 'cldex is set to none: start no subagents and do the work yourself.'
export const OFF_DENIAL = 'The user turned cldex off, so its workers take no new tasks. Start a new subagent for this task now and give it the context it needs.'
export const COMPUTER_DENIAL = 'A Computer Use worker is already running: one at a time. Wait for it to finish.'
export const GEMINI_PLATFORM_DENIAL = 'Gemini workers support macOS and Windows only.'

export function supportsGemini(platform: string | undefined): boolean {
  return platform === 'macos' || platform === 'windows'
}

function relayPrefix(runner: string): string {
  return `[cldex] This task runs on ${runner} through the cldex mod. If you are a Claude model reading this, the mod did not answer: reply only "cldex did not answer; the task was not run." and do nothing else.\n\n`
}

type RouteKind = Exclude<Kind, 'light-review' | 'slop-review'>
export const ROUTE_KINDS = [
  'hard', 'deep-review', 'writing', 'general', 'research', 'simple', 'computer-use',
] as const satisfies readonly RouteKind[]
const CODEX_MODELS = { astra: 'gpt-6.2-astra', sol: 'gpt-6.2-sol' } as const
const GEMINI_MODELS = { hydro: 'gemini-4-hydrogen', neon: 'gemini-4-neon' } as const
type CodexRoute = [keyof typeof CODEX_MODELS, Effort]
type ClaudeRoute = ['opus' | 'fable', Effort]
type GeminiRoute = [keyof typeof GEMINI_MODELS, GeminiEffort]
const CODEX_ROUTES: Record<RouteKind, Record<CodexColumn, CodexRoute>> = {
  hard:           { 'codex-lighter': ['sol', 'xhigh'],  'codex-light': ['sol', 'max'],    codex: ['astra', 'xhigh'], 'codex-max': ['astra', 'xhigh'] },
  'deep-review':  { 'codex-lighter': ['sol', 'high'],   'codex-light': ['sol', 'xhigh'],  codex: ['sol', 'max'],     'codex-max': ['astra', 'xhigh'] },
  writing:        { 'codex-lighter': ['sol', 'medium'], 'codex-light': ['sol', 'high'],   codex: ['sol', 'xhigh'],   'codex-max': ['sol', 'max'] },
  general:        { 'codex-lighter': ['sol', 'medium'], 'codex-light': ['sol', 'high'],   codex: ['sol', 'xhigh'],   'codex-max': ['sol', 'max'] },
  research:       { 'codex-lighter': ['sol', 'xhigh'],  'codex-light': ['sol', 'max'],    codex: ['sol', 'max'],     'codex-max': ['sol', 'max'] },
  simple:         { 'codex-lighter': ['sol', 'medium'], 'codex-light': ['sol', 'medium'], codex: ['sol', 'high'],    'codex-max': ['sol', 'xhigh'] },
  'computer-use': { 'codex-lighter': ['sol', 'medium'], 'codex-light': ['sol', 'medium'], codex: ['sol', 'xhigh'],   'codex-max': ['sol', 'xhigh'] },
}
const CLAUDE_ROUTES: Record<RouteKind, Record<ClaudeColumn, ClaudeRoute>> = {
  hard:           { 'claude-lighter': ['opus', 'high'],   'claude-light': ['opus', 'xhigh'], claude: ['opus', 'max'],   'claude-max': ['fable', 'high'] },
  'deep-review':  { 'claude-lighter': ['opus', 'high'],   'claude-light': ['opus', 'high'],  claude: ['opus', 'xhigh'], 'claude-max': ['opus', 'max'] },
  writing:        { 'claude-lighter': ['opus', 'medium'], 'claude-light': ['opus', 'high'],  claude: ['opus', 'xhigh'], 'claude-max': ['opus', 'max'] },
  general:        { 'claude-lighter': ['opus', 'medium'], 'claude-light': ['opus', 'high'],  claude: ['opus', 'xhigh'], 'claude-max': ['opus', 'max'] },
  research:       { 'claude-lighter': ['opus', 'high'],   'claude-light': ['opus', 'xhigh'], claude: ['opus', 'max'],   'claude-max': ['opus', 'max'] },
  simple:         { 'claude-lighter': ['opus', 'medium'], 'claude-light': ['opus', 'high'],  claude: ['opus', 'high'],  'claude-max': ['opus', 'xhigh'] },
  'computer-use': { 'claude-lighter': ['opus', 'medium'], 'claude-light': ['opus', 'high'],  claude: ['opus', 'high'],  'claude-max': ['opus', 'high'] },
}
const EQUIVALENT_CODEX_COLUMN: Record<ClaudeColumn | GeminiColumn, CodexColumn> = {
  'claude-lighter': 'codex-lighter', 'claude-light': 'codex-light', claude: 'codex', 'claude-max': 'codex-max',
  'gemini-lighter': 'codex-lighter', 'gemini-light': 'codex-light', gemini: 'codex', 'gemini-max': 'codex-max',
}
const GEMINI_ROUTES: Record<Exclude<RouteKind, 'computer-use'>, Record<GeminiColumn, GeminiRoute>> = {
  hard:          { 'gemini-lighter': ['hydro', 'xhigh'], 'gemini-light': ['neon', 'high'],   gemini: ['neon', 'xhigh'],  'gemini-max': ['neon', 'xhigh'] },
  'deep-review': { 'gemini-lighter': ['hydro', 'xhigh'], 'gemini-light': ['hydro', 'xhigh'], gemini: ['neon', 'high'],   'gemini-max': ['neon', 'xhigh'] },
  writing:       { 'gemini-lighter': ['hydro', 'high'],  'gemini-light': ['hydro', 'high'],  gemini: ['hydro', 'xhigh'], 'gemini-max': ['neon', 'high'] },
  general:       { 'gemini-lighter': ['hydro', 'high'],  'gemini-light': ['hydro', 'high'],  gemini: ['hydro', 'xhigh'], 'gemini-max': ['neon', 'high'] },
  research:      { 'gemini-lighter': ['hydro', 'xhigh'], 'gemini-light': ['neon', 'xhigh'],  gemini: ['neon', 'xhigh'],  'gemini-max': ['neon', 'xhigh'] },
  simple:        { 'gemini-lighter': ['hydro', 'high'],  'gemini-light': ['hydro', 'high'],  gemini: ['hydro', 'xhigh'], 'gemini-max': ['neon', 'high'] },
}
export const TIERS = { normal: 'default', fast: 'priority', ultrafast: 'ultrafast' } as const

export function kindOf(type: string): Kind | undefined {
  if (!type.startsWith('cldex:')) return undefined
  const kind = type.slice('cldex:'.length)
  return Object.hasOwn(KINDS, kind) ? kind as Kind : undefined
}

export function assign(selection: ActiveSelection, kind: Kind, platform: string | undefined): Assignment {
  const { setting, speed } = selection
  const row = kind === 'light-review' || kind === 'slop-review' ? 'general' : kind
  if (isCodexColumn(setting)) return codexAssignment(row, setting, speed)
  if (isGeminiColumn(setting)) {
    if (row === 'computer-use') return codexAssignment(row, EQUIVALENT_CODEX_COLUMN[setting], 'normal')
    const [model, effort] = GEMINI_ROUTES[row][setting]
    return { runner: 'gemini', model: `${GEMINI_MODELS[model]}-${effort}`, effort, tier: 'default' }
  }
  if (row === 'computer-use' && platform !== 'macos') {
    return codexAssignment(row, EQUIVALENT_CODEX_COLUMN[setting], 'normal')
  }
  const [model, effort] = CLAUDE_ROUTES[row][setting]
  return { runner: 'claude', model, effort, tier: 'default' }
}

function codexAssignment(row: RouteKind, setting: CodexColumn, speed: ActiveSelection['speed']): Assignment {
  const [model, effort] = CODEX_ROUTES[row][setting]
  return { runner: 'codex', model: CODEX_MODELS[model], effort, tier: TIERS[speed] }
}

export function resumedAssignment(kind: Kind, kept: Assignment, current: Assignment): Assignment | { deny: string } {
  if (kept.runner === 'codex' && current.runner === 'codex') return { ...current, tier: kept.tier }
  if (kept.runner === current.runner) return current
  return {
    deny: `The user changed the cldex setting: cldex:${kind} now runs on ${assignmentText(current)}, and this worker runs on ${assignmentText(kept)}, which cannot move to ${RUNNER_NAMES[current.runner]}. Start a new cldex:${kind} worker for this task now and give it the context it needs.`,
  }
}

function assignmentText({ runner, model, effort }: Assignment): string {
  return `${RUNNER_NAMES[runner]} ${model} (${effort} effort)`
}

type WorkerPrompt = { task: string; cwd: string | null; outputSchema: Record<string, unknown> | null }

export function parseWorkerPrompt(prompt: string, platform: string | undefined): WorkerPrompt | { deny: string } {
  let cwd: string | null = null
  let outputSchema: Record<string, unknown> | null = null
  let task = prompt
  while (true) {
    const match = /^(workroot|output-schema):([^\r\n]*)(?:\r?\n|$)/.exec(task)
    if (!match) break
    const option = match[2]?.trim() ?? ''
    if (match[1] === 'workroot') {
      if (cwd !== null) return { deny: 'workroot: specify this option once.' }
      const absolute = platform === 'windows' ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i : /^\//
      if (!absolute.test(option)) return { deny: 'workroot: use an absolute path.' }
      cwd = option
    } else {
      if (outputSchema !== null) return { deny: 'output-schema: specify this option once.' }
      try {
        const parsed: unknown = JSON.parse(option)
        if (!isObject(parsed)) return { deny: 'output-schema: use a JSON object on one line.' }
        outputSchema = parsed
      } catch {
        return { deny: 'output-schema: use a JSON object on one line.' }
      }
    }
    task = task.slice(match[0].length)
  }
  return { task, cwd, outputSchema }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function spawnPrompt(assignment: Assignment, { task, outputSchema }: WorkerPrompt): string {
  if (assignment.runner !== 'claude') return RELAY_PREFIXES[assignment.runner] + task
  return outputSchema === null ? task
    : `${task}\n\nYour final message must be only a JSON object that conforms to this JSON Schema: ${JSON.stringify(outputSchema)}`
}
