import type { SessionMessagesApiResult } from 'claude-code'
import { CODEX_PREFIX } from './routing'

const COORDINATOR_MESSAGE = /^The coordinator sent a message while you were working:\r?\n([\s\S]*?)\r?\n\r?\nAddress this before completing your current task\.$/

export function codexInput(messages: SessionMessagesApiResult, threadId: string | null): string {
  if (!Array.isArray(messages)) throw new Error(messages.deny)
  const lastAnswer = threadId === null ? -1 : messages.findLastIndex(message => message.role === 'assistant')
  const blocks = messages.slice(lastAnswer + 1).flatMap(message => message.role === 'user'
    ? message.content.flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text.trimEnd()] : [])
    : [])
  const task: string[] = []
  for (const [index, text] of blocks.entries()) {
    if (!text.trim() || /^\s*(?:<system-reminder>|\[Request interrupted by user)/.test(text)) continue
    const wrapped = COORDINATOR_MESSAGE.exec(text)?.[1]?.trimEnd()
    if (wrapped !== undefined) {
      if (!blocks.slice(index + 1).includes(wrapped)) task.push(wrapped)
    } else {
      task.push(text.startsWith(CODEX_PREFIX) ? text.slice(CODEX_PREFIX.length) : text)
    }
  }
  return task.join('\n\n')
}
