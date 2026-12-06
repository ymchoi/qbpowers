import { isTimestamp, type CommentaryMessage, type CommentaryTurn } from './api.ts'
import { rpcObject, rpcString } from './app-server.ts'
import type { JsonObject } from './json.ts'

export function commentaryMessage(item: JsonObject, time?: unknown): CommentaryMessage | undefined {
  if (item.type !== 'agentMessage' || item.phase !== 'commentary') return
  const timestamp = item.completedAtMs ?? time ?? item.startedAtMs
  return {
    id: rpcString(item.id, 'commentary item id'),
    time: isTimestamp(timestamp) ? timestamp : null,
    text: rpcString(item.text, 'commentary text'),
  }
}

export function commentaryHistory(result: JsonObject): CommentaryTurn[] {
  const { turns } = rpcObject(result.thread, 'thread/read thread')
  if (!Array.isArray(turns)) throw new Error('Invalid thread/read turns')
  return turns.map(value => {
    const turn = rpcObject(value, 'thread/read turn')
    if (!Array.isArray(turn.items)) throw new Error('Invalid thread/read items')
    const messages: CommentaryMessage[] = []
    for (const value of turn.items) {
      const message = commentaryMessage(rpcObject(value, 'thread/read item'))
      if (message) messages.push(message)
    }
    return { id: rpcString(turn.id, 'thread/read turn id'), messages }
  })
}
