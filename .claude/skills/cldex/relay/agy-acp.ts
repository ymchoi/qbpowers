import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

import { isAgyId } from './agy-archive.ts'
import type { TurnStartRequest } from './api.ts'
import { isObject, type JsonObject } from './json.ts'

const minimumVersion = [1, 5, 31]
export const MINIMUM_AGY_VERSION = minimumVersion.join('.')
export const MALFORMED_AGY_EVENT = 'agy stream: malformed event'

export function agyVersion(stdout: string): { version: string; supported: boolean } | undefined {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(stdout)
  if (!match) return
  const parts = match.slice(1).map(Number)
  const firstDifference = parts.findIndex((part, i) => part !== minimumVersion[i])
  return { version: match[0], supported: firstDifference === -1 || parts[firstDifference] > minimumVersion[firstDifference] }
}

function usageTokens(value: unknown): number | undefined {
  if (!isObject(value)) return
  const { inputTokens: input, outputTokens: output } = value
  if (typeof input !== 'number' || typeof output !== 'number' ||
      ![input, output, input + output].every(count => Number.isSafeInteger(count) && count >= 0)) return
  return input + output
}

function promptBlocks(text: string): JsonObject[] {
  // agy parses slash commands only in the first nonempty block (#1898).
  const task = { type: 'text', text }
  return text.includes('/') ? [{ type: 'text', text: '\u200b' }, task] : [task]
}

export class AcpExit extends Error {}
class AcpRpcError extends Error {}
type Reply = JsonObject | Error
type PromptReply = { stopReason: string } | Error
type Prompt = { done: Promise<void>; utterances: Utterance[]; tokens: number; reply?: PromptReply }
type Handoff = { next: Prompt; decision: PromiseWithResolvers<boolean> }
type Utterance = { index: number; text: string }
type Step = { owner: Prompt; index: number; id: string; chunks: string[] }
type Events = {
  malformed: () => void
  envelope: () => void
  archive: (id: string) => void
  started: (id: string) => void
  stopping: () => boolean
  usage: (tokens: number) => void
  message: (utterance: Utterance) => void
}

export class AcpSession {
  readonly #child: ChildProcessWithoutNullStreams
  readonly #on: Events
  readonly #pending = new Map<number, (reply: Reply) => void>()
  readonly #inFlight = new Set<Prompt>()
  readonly #thoughtSteps = new Set<string>()
  #id = 0
  #sessionId: string | undefined
  #owner: Prompt | undefined
  #handoff: Handoff | undefined
  #sawUpdate = false
  #exit: AcpExit | undefined
  #seq = 0
  #lastTool = -1
  #maxStep = -1
  #supersededThrough = -1
  #active: Step | undefined

  constructor(child: ChildProcessWithoutNullStreams, on: Events) {
    this.#child = child
    this.#on = on
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        return on.malformed()
      }
      if (!isObject(value)) return on.malformed()
      on.envelope()
      this.#receive(value)
    })
    child.stdin.on('error', () => this.#disconnect())
    child.once('close', () => this.#disconnect())
  }

  async run({ conversationId, cwd, model }: TurnStartRequest, input: string): Promise<string> {
    try {
      const hello = await this.#call('initialize', {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'cldex', title: 'cldex', version: '1' },
      })
      if (hello.protocolVersion !== 1) throw new Error('agy did not negotiate ACP protocol version 1')
      const workspace = { cwd, mcpServers: [] }
      if (conversationId === null) {
        const { sessionId } = await this.#call('session/new', workspace)
        if (!isAgyId(sessionId)) throw new Error('Gemini returned an invalid conversation ID')
        this.#sessionId = sessionId
        this.#on.archive(sessionId)
      } else {
        await this.#call('session/resume', { ...workspace, sessionId: conversationId })
        this.#sessionId = conversationId
      }
      await this.#call('session/set_model', { sessionId: this.#sessionId, modelId: model })
      if (this.#on.stopping()) return ''
      this.#owner = this.#sendPrompt(input)
      this.#on.started(this.#sessionId)
      while (this.#inFlight.size) await Promise.all([...this.#inFlight].map(prompt => prompt.done))

      const reply = this.#owner.reply!
      const { utterances } = this.#owner
      if (this.#active && !(reply instanceof Error) && reply.stopReason === 'end_turn') {
        const terminalError = this.#terminalError(this.#active)
        if (terminalError !== undefined) {
          this.#active = undefined
          throw new Error(terminalError)
        }
      }
      this.#flush()
      if (reply instanceof Error) throw reply
      if (reply.stopReason !== 'end_turn') throw new Error('stopped with ' + reply.stopReason)
      const afterTool = utterances.filter(({ index }) => index > this.#lastTool)
      return (afterTool.length ? afterTool : utterances).map(({ text }) => text).join('\n\n')
    } finally {
      if (!this.#on.stopping()) this.#child.stdin.end()
    }
  }

  async steer(text: string): Promise<boolean> {
    if (!text.trim()) return false
    while (this.#handoff) await this.#handoff.decision.promise.catch(() => undefined)
    if (!this.#sawUpdate || this.#on.stopping() || !this.#owner || this.#owner.reply || !this.#child.stdin.writable) return false
    const decision = Promise.withResolvers<boolean>()
    try {
      this.#handoff = { next: this.#sendPrompt(text), decision }
    } catch {
      return false
    }
    return decision.promise
  }

  get partial(): string | null {
    return this.#owner?.utterances.at(-1)?.text ?? null
  }

  #sendPrompt(text: string): Prompt {
    const { promise: done, resolve } = Promise.withResolvers<void>()
    const prompt: Prompt = { done, utterances: [], tokens: 0 }
    this.#send('session/prompt', { sessionId: this.#sessionId, prompt: promptBlocks(text) }, response => {
      let reply: PromptReply
      if (response instanceof Error) {
        reply = response
      } else if (typeof response.stopReason === 'string') {
        reply = { stopReason: response.stopReason }
        this.#recordUsage(prompt, response.usage)
      } else {
        reply = new Error('ACP prompt returned no stop reason')
      }
      prompt.reply = reply
      const handoff = this.#handoff
      if (handoff && (prompt === this.#owner || prompt === handoff.next)) this.#settleHandoff(handoff, prompt, reply)
      this.#inFlight.delete(prompt)
      resolve()
    })
    this.#inFlight.add(prompt)
    return prompt
  }

  #settleHandoff({ next, decision }: Handoff, prompt: Prompt, reply: PromptReply): void {
    if (prompt === this.#owner) {
      this.#supersedeOwner()
      if (reply instanceof Error || reply.stopReason !== 'end_turn') return
    } else if (reply instanceof Error) {
      this.#handoff = undefined
      if (reply instanceof AcpRpcError) decision.resolve(false)
      else decision.reject(reply)
      return
    } else if (!this.#owner!.reply) {
      this.#supersedeOwner()
    }
    this.#owner = next
    this.#handoff = undefined
    decision.resolve(true)
  }

  #supersedeOwner(): void {
    this.#flush()
    this.#supersededThrough = this.#maxStep
  }

  #call(method: string, params: JsonObject): Promise<JsonObject> {
    return new Promise((resolve, reject) => {
      this.#send(method, params, reply => reply instanceof Error ? reject(reply) : resolve(reply))
    })
  }

  #send(method: string, params: JsonObject, receive: (reply: Reply) => void): void {
    const id = ++this.#id
    this.#pending.set(id, receive)
    try {
      this.#write({ id, method, params })
    } catch (error) {
      this.#pending.delete(id)
      throw error
    }
  }

  #write(value: JsonObject): void {
    if (this.#exit || !this.#child.stdin.writable) throw this.#exit ?? new AcpExit('agy stdin is closed')
    this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
  }

  #disconnect(): void {
    this.#exit ??= new AcpExit('exited without a result')
    for (const receive of this.#pending.values()) receive(this.#exit)
    this.#pending.clear()
  }

  #receive({ id, method, params, result, error }: JsonObject): void {
    if (typeof method === 'string') {
      if (typeof id === 'string' || typeof id === 'number') {
        if (this.#child.stdin.writable && !this.#exit) this.#answerRequest(id, method, params)
      } else if (method === 'session/update' && isObject(params) && params.sessionId === this.#sessionId && isObject(params.update)) {
        const owner = this.#owner?.reply ? this.#handoff?.next : this.#owner
        if (owner) this.#update(owner, params.update)
      }
    } else if (typeof id === 'number') {
      const receive = this.#pending.get(id)
      this.#pending.delete(id)
      if (!receive) return
      if (isObject(error) && Number.isInteger(error.code) && typeof error.message === 'string') {
        receive(new AcpRpcError(error.message))
      } else {
        receive(error === undefined && isObject(result) ? result : new Error('Invalid ACP response'))
      }
    }
  }

  #answerRequest(id: string | number, method: string, params: unknown): void {
    if (method !== 'session/request_permission') {
      this.#write({ id, error: { code: -32601, message: 'Method not found' } })
      return
    }
    const options = isObject(params) && Array.isArray(params.options) ? params.options : []
    const reject = options.find(option => isObject(option) && option.kind === 'reject_once')
    const optionId = isObject(reject) && typeof reject.optionId === 'string' ? reject.optionId : 'deny'
    const outcome = this.#on.stopping() ? { outcome: 'cancelled' } : { outcome: 'selected', optionId }
    this.#write({ id, result: { outcome } })
  }

  #recordUsage(prompt: Prompt, value: unknown): void {
    const tokens = usageTokens(value)
    if (tokens === undefined || tokens <= prompt.tokens) return
    this.#on.usage(tokens - prompt.tokens)
    prompt.tokens = tokens
  }

  #update(owner: Prompt, { sessionUpdate, messageId, toolCallId, content, _meta }: JsonObject): void {
    const id = typeof messageId === 'string' ? messageId : ''
    const tool = sessionUpdate === 'tool_call' && typeof toolCallId === 'string'
    const text = isObject(content) && content.type === 'text' && typeof content.text === 'string' ? content.text : undefined
    const stepId = tool ? toolCallId : id
    const step = /^step-(\d+)$/.exec(stepId)
    const stepNumber = step ? Number(step[1]) : undefined
    if (stepNumber !== undefined && stepNumber <= this.#supersededThrough) {
      if (sessionUpdate === 'agent_message_chunk' && text !== undefined) this.#message(++this.#seq, text)
      return
    }
    this.#sawUpdate = true
    if (stepNumber !== undefined) this.#maxStep = Math.max(this.#maxStep, stepNumber)
    if (sessionUpdate === 'usage_update' && isObject(_meta) && isObject(_meta.antigravity)) {
      this.#recordUsage(owner, _meta.antigravity.turnUsage)
    } else if (tool) {
      this.#flush()
      this.#lastTool = ++this.#seq
    } else if (sessionUpdate === 'agent_thought_chunk') {
      this.#thoughtSteps.add(id)
      if (this.#active?.id !== id) this.#flush()
    } else if (sessionUpdate === 'agent_message_chunk' && text !== undefined) {
      if (this.#active?.id !== id) {
        this.#flush()
        this.#active = { owner, index: ++this.#seq, id, chunks: [] }
      }
      this.#active.chunks.push(text)
    }
  }

  #terminalError(step: Step): string | undefined {
    if (step.id !== 'step-' + this.#maxStep || this.#thoughtSteps.has(step.id) || step.chunks.length !== 1) return
    return /^\n⚠ ([\s\S]+)\n$/.exec(step.chunks[0])?.[1].trim()
  }

  #flush(): void {
    const step = this.#active
    if (!step) return
    this.#active = undefined
    this.#message(step.index, step.chunks.join(''), step.owner)
  }

  #message(index: number, raw: string, owner?: Prompt): void {
    const text = raw.replace(/^\n\n/, '').trimEnd()
    if (!text.trim()) return
    const utterance = { index, text }
    owner?.utterances.push(utterance)
    this.#on.message(utterance)
  }
}
