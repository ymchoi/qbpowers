import type { ActiveSelection, CodexColumn, Column, GeminiColumn, Selection, Setting, Speed } from '../types/index.d.ts'

export const SETTING_GROUPS = [
  ['codex-light', 'codex', 'codex-max', 'codex-lighter'],
  ['claude-light', 'claude', 'claude-max', 'claude-lighter'],
  ['gemini-light', 'gemini', 'gemini-max', 'gemini-lighter'],
  ['none', 'off'],
] as const
export const SETTINGS = SETTING_GROUPS.flat()
export const SPEEDS = ['normal', 'fast', 'ultrafast'] as const
export const OFF: Selection = { setting: 'off', speed: 'normal' }
export const USAGE = 'Usage: /cldex <setting> [fast|ultrafast]'

export function isSetting(value: unknown): value is Setting {
  return SETTINGS.some(setting => setting === value)
}

export function isCodexColumn(value: unknown): value is CodexColumn {
  return SETTING_GROUPS[0].some(column => column === value)
}

export function isGeminiColumn(value: unknown): value is GeminiColumn {
  return SETTING_GROUPS[2].some(column => column === value)
}

export function isSpeed(value: unknown): value is Speed {
  return SPEEDS.some(speed => speed === value)
}

export function isOn(setting: Setting): setting is Column {
  return setting !== 'none' && setting !== 'off'
}

export function settingRunner(setting: Column): 'codex' | 'claude' | 'gemini' {
  if (isCodexColumn(setting)) return 'codex'
  return isGeminiColumn(setting) ? 'gemini' : 'claude'
}

export function isActive(selection: Selection): selection is ActiveSelection {
  return isOn(selection.setting)
}

export function parseSelection(args: string): Selection | undefined {
  const [setting, speed, ...remaining] = args.trim().split(/\s+/)
  if (!isSetting(setting) || remaining.length) return undefined
  if (speed === undefined) return { setting, speed: 'normal' }
  if (isCodexColumn(setting) && (speed === 'fast' || speed === 'ultrafast')) return { setting, speed }
  return undefined
}

export function selectedText({ setting, speed }: Selection): string {
  return speed === 'normal' ? setting : `${setting} ${speed}`
}

export function transitionNote(before: Setting, setting: Setting, wasEnabled: boolean): string | undefined {
  if (before === setting) return undefined
  if (setting === 'none') {
    return 'The user set cldex to none: start no workers and no other subagents, and do all the work yourself. Workers already running finish; take their results.'
  }
  if (setting === 'off') {
    return 'The user turned cldex off: its rules no longer apply and its worker kinds are gone.'
  }
  if (before === 'none') return `The user set cldex to ${setting}: delegate work to cldex workers again.`
  if (before === 'off' && wasEnabled) return 'The user turned cldex on again: its rules apply as before.'
  return undefined
}
