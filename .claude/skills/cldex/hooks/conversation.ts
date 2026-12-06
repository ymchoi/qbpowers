import type { SessionMessagesApiResult } from 'claude-code'
import type { PromptText } from '../types/index.d.ts'
import { CODEX_PREFIX } from './routing'

const COORDINATOR_MESSAGE = /^The coordinator sent a message while you were working:\r?\n([\s\S]*?)\r?\n\r?\nAddress this before completing your current task\.$/
const COMPOSER_MESSAGE = /^The user sent a new message while you were working:\r?\n([\s\S]*?)\r?\n\r?\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn\. Address the message above as you continue this turn\.$/
const SYSTEM_REMINDER = /^\s*<system-reminder>/
const INTERRUPT_NOTICE = /^\s*\[Request interrupted by user(?: for tool use)?\]$/

type WorkerText = PromptText & { wrapped: boolean }
type ApiMessages = Extract<SessionMessagesApiResult, readonly unknown[]>
type ApiBlock = ApiMessages[number]['content'][number]

function workerText(text: string): WorkerText {
  const coordinator = COORDINATOR_MESSAGE.exec(text)?.[1]
  if (coordinator !== undefined) return { source: 'coordinator', text: coordinator.trimEnd(), wrapped: true }
  const composer = COMPOSER_MESSAGE.exec(text)?.[1]
  if (composer !== undefined) return { source: 'composer', text: composer.trimEnd(), wrapped: true }
  if (text.startsWith(CODEX_PREFIX)) return { source: 'task', text: text.slice(CODEX_PREFIX.length), wrapped: false }
  return { source: 'composer', text, wrapped: false }
}

function userText(block: ApiBlock): WorkerText | undefined {
  if (block.type !== 'text' || typeof block.text !== 'string') return undefined
  const text = block.text.trimEnd()
  if (SYSTEM_REMINDER.test(text) || INTERRUPT_NOTICE.test(text)) return undefined
  const entry = workerText(text)
  return entry.text.trim() ? entry : undefined
}

export function promptTexts(blocks: readonly ApiBlock[]): PromptText[] {
  return blocks.flatMap(block => {
    const entry = userText(block)
    return entry && entry.source !== 'task' ? [{ source: entry.source, text: entry.text }] : []
  })
}

function coordinatorCopies(messages: ApiMessages, prompts: readonly PromptText[]): Set<ApiBlock> {
  if (!prompts.some(prompt => prompt.source === 'coordinator')) return new Set()
  const projected = messages.flatMap(message => message.role === 'user' ? message.content.flatMap(block => {
    const entry = userText(block)
    return entry?.source === 'composer' && !entry.wrapped ? [{ text: entry.text, block }] : []
  }) : [])
  if (prompts.length !== projected.length || !prompts.every((prompt, index) => prompt.text === projected[index]?.text)) {
    return new Set()
  }
  return new Set(projected.flatMap(({ block }, index) => prompts[index]?.source === 'coordinator' ? [block] : []))
}

export function codexInput(
  messages: SessionMessagesApiResult, threadId: string | null, wakeText = '', prompts: readonly PromptText[] = [],
): string {
  if (!Array.isArray(messages)) throw new Error(messages.deny)
  const lastAnswer = messages.findLastIndex(message => message.role === 'assistant')
  const coordinator = coordinatorCopies(messages.slice(lastAnswer + 1), prompts)
  const task: WorkerText[] = []
  let currentTurn = 0
  const plain = new Map<string, number>()
  const wrapped = new Map<string, number>()
  for (const message of messages.slice(threadId === null ? 0 : lastAnswer + 1)) {
    if (message.role === 'assistant') {
      currentTurn = task.length
      plain.clear()
      wrapped.clear()
      continue
    }
    for (const block of message.content) {
      const entry = userText(block)
      if (!entry) continue
      if (coordinator.has(block)) entry.source = 'coordinator'
      if (entry.source !== 'task') {
        const same = entry.wrapped ? wrapped : plain
        const other = entry.wrapped ? plain : wrapped
        const key = `${entry.source}\0${entry.text}`
        const unmatched = other.get(key) ?? 0
        if (unmatched > 0) {
          other.set(key, unmatched - 1)
          continue
        }
        same.set(key, (same.get(key) ?? 0) + 1)
      }
      task.push(entry)
    }
  }
  const wake = workerText(wakeText.trimEnd())
  if (wake.text.trim() && !task.slice(currentTurn).some(entry => entry.source === wake.source && entry.text === wake.text)) {
    task.splice(threadId === null && lastAnswer < 0 ? task.length : currentTurn, 0, wake)
  }
  return task.map(entry => entry.text).join('\n\n')
}
