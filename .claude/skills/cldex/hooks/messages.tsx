import type { EngineInterface, On } from 'claude-code'
import type { CommentaryTurn, TurnPollResponse } from '../relay/api'
import type { Worker } from '../types/index.d.ts'
import { errorText, readHistory } from './relay-client'

const PANE = 'cldex-messages'

type Viewed = {
  worker: string
  firstDraw: boolean
  turns: CommentaryTurn[]
  load?: { loaded?: true; error?: string }
  live?: CommentaryTurn
}

function clockText(time: number | null): string {
  if (time === null) return '시간 미기록'
  const date = new Date(time)
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(part => String(part).padStart(2, '0')).join(':')
}

function withLive(history: CommentaryTurn[], live?: CommentaryTurn): CommentaryTurn[] {
  if (!live) return history
  if (!history.some(turn => turn.id === live.id)) return [...history, live]
  return history.map(turn => {
    if (turn.id !== live.id) return turn
    const messages = new Map(turn.messages.map(message => [message.id, message]))
    for (const message of live.messages) messages.set(message.id, message)
    return { id: turn.id, messages: [...messages.values()] }
  })
}

export function messageText(history: CommentaryTurn[], live?: CommentaryTurn): string {
  return withLive(history, live).flatMap((turn, index) => {
    if (!turn.messages.length) return []
    const messages = turn.messages.map(message => `${clockText(message.time)}  ${message.text}`)
    return [`── 턴 ${index + 1} ──`, ...messages].join('\n\n')
  }).join('\n\n')
}

let viewed: Viewed | undefined
let selected: string | undefined
let dismissed: string | undefined

export async function selectWorker($: EngineInterface, id?: string): Promise<Worker | null | undefined> {
  if (selected !== id) dismissed = undefined
  selected = id
  const worker = id ? (await $.state.get({ plugin: 'cldex', key: 'worker', id })).value : undefined
  if (selected !== id) return
  if (!id || worker?.assignment.runner !== 'codex' || dismissed === id) {
    if (viewed) {
      viewed = undefined
      await $.ui.close({ id: PANE })
    }
    return worker
  }
  if (viewed?.worker === id) return worker
  viewed = { worker: id, firstDraw: true, turns: [] }
  const title = worker.title.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim() || 'Codex'
  await $.ui.open({ id: PANE, title, closeOnEscape: true })
  $.ui.invalidate('ui.render')
  return worker
}

export function registerMessages(on: On): void {
  on('ui.close', { id: PANE }, async (_, e, next) => {
    const result = await next(e)
    if (e.origin.kind === 'person') {
      dismissed = selected
      viewed = undefined
    }
    return result
  })

  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const result = await next(e)
    if (!result.deny && e.origin.kind === 'person' && e.by > 0 && e.offset >= e.contentRows - e.bodyRows) {
      await $.ui.scroll({ in: PANE, to: 'end' })
    }
    return result
  })

  on('ui.render', { component: 'Pane', surface: 'terminal', requestId: PANE }, async ($, e) => {
    const { Text } = $.ui.resolve(e)
    const target = viewed
    if (!target || target.worker !== e.props.view.agentId) return <Text>{''}</Text>
    const { value: worker } = await $.state.get({ plugin: 'cldex', key: 'worker', id: target.worker })
    if (viewed !== target) return <Text>{''}</Text>
    const threadId = worker?.threadId
    if (target.firstDraw) {
      target.firstDraw = false
      await $.ui.scroll({ in: PANE, to: 'end' })
    }
    if (threadId && !target.load) {
      const load: NonNullable<Viewed['load']> = {}
      target.load = load
      $.clock.after(0, async () => {
        if (viewed !== target || target.load !== load) return
        const attempt = target.live?.id
        try {
          const turns = await readHistory($, threadId)
          if (viewed !== target || target.load !== load) return
          target.turns = turns
          load.loaded = true
          if (target.live && target.live.id !== attempt && !turns.some(turn => turn.id === target.live?.id)) {
            target.load = undefined
          }
        } catch (error) {
          load.error = `${errorText(error)}\n워커를 다시 선택하면 기록을 다시 읽습니다.`
        }
        if (viewed === target) $.ui.invalidate('ui.render')
      })
    }
    const content = messageText(target.turns, target.live)
    return <Text wrap="wrap">{[target.load?.error, content].filter(Boolean).join('\n') || 'Codex 메시지를 기다리는 중'}</Text>
  })
}

export function updateMessages($: EngineInterface, id: string, result: TurnPollResponse): void {
  if (!viewed || viewed.worker !== id) return
  if (result.state === 'done') return refreshMessages($, id)
  const live = result.commentary
  if (!live || (viewed.live?.id === live.id && viewed.live.messages.length === live.messages.length)) return
  if (live.id !== viewed.live?.id) {
    if (viewed.load?.loaded && !viewed.turns.some(turn => turn.id === live.id)) viewed.load = undefined
    viewed.turns = withLive(viewed.turns, viewed.live)
  }
  viewed.live = live
  $.ui.invalidate('ui.render')
}

export function refreshMessages($: EngineInterface, id: string): void {
  if (!viewed || viewed.worker !== id) return
  viewed.turns = withLive(viewed.turns, viewed.live)
  viewed.live = undefined
  viewed.load = undefined
  $.ui.invalidate('ui.render')
}
