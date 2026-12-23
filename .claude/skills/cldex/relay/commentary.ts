import { isTimestamp, type CommentaryMessage, type CommentaryPage } from "./api.ts";
import { rpcObject, rpcString } from "./app-server.ts";
import type { JsonObject } from "./json.ts";

export function commentaryMessage(item: JsonObject, time?: unknown): CommentaryMessage | undefined {
  if (item.type !== "agentMessage" || item.phase !== "commentary") return;
  const timestamp = item.completedAtMs ?? time ?? item.startedAtMs;
  return {
    id: rpcString(item.id, "commentary item id"),
    time: isTimestamp(timestamp) ? timestamp : null,
    text: rpcString(item.text, "commentary text"),
  };
}

export function commentaryPage(result: JsonObject): CommentaryPage {
  const { data, nextCursor } = result;
  if (!Array.isArray(data)) throw new Error("Invalid thread/turns/list data");
  const turns = data.toReversed().map((value) => {
    const turn = rpcObject(value, "thread/turns/list turn");
    if (!Array.isArray(turn.items)) throw new Error("Invalid thread/turns/list items");
    const messages: CommentaryMessage[] = [];
    for (const value of turn.items) {
      const message = commentaryMessage(rpcObject(value, "thread/turns/list item"));
      if (message) messages.push(message);
    }
    return { id: rpcString(turn.id, "thread/turns/list turn id"), messages };
  });
  return nextCursor === null
    ? { turns }
    : { turns, nextCursor: rpcString(nextCursor, "thread/turns/list nextCursor") };
}
