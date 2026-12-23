import type { SessionMessagesApiResult } from "claude-code";
import type { PromptText } from "../types/index.d.ts";
import { RELAY_PREFIXES } from "./routing";

const COORDINATOR_MESSAGE =
  /^The coordinator sent a message while you were working:\r?\n([\s\S]*?)\r?\n\r?\nAddress this before completing your current task\.$/;
const COMPOSER_MESSAGE =
  /^The user sent a new message while you were working:\r?\n([\s\S]*?)\r?\n\r?\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn\. Address the message above as you continue this turn\.$/;
const SYSTEM_REMINDER = /^\s*<system-reminder>/;
const INTERRUPT_NOTICE =
  /^\s*\[(?:Request interrupted by user(?: for tool use)?|This turn ended before it finished\.)\]$/;

type WorkerText = PromptText & { wrapped: boolean };
export type ApiMessages = Extract<SessionMessagesApiResult, readonly unknown[]>;
type ApiBlock = ApiMessages[number]["content"][number];

function workerText(text: string): WorkerText {
  const coordinator = COORDINATOR_MESSAGE.exec(text)?.[1];
  if (coordinator !== undefined)
    return { source: "coordinator", text: coordinator.trimEnd(), wrapped: true };
  const composer = COMPOSER_MESSAGE.exec(text)?.[1];
  if (composer !== undefined)
    return { source: "composer", text: composer.trimEnd(), wrapped: true };
  for (const prefix of Object.values(RELAY_PREFIXES)) {
    if (text.startsWith(prefix))
      return { source: "task", text: text.slice(prefix.length), wrapped: false };
  }
  return { source: "composer", text, wrapped: false };
}

function userText(block: ApiBlock): WorkerText | undefined {
  if (block.type !== "text" || typeof block.text !== "string") return undefined;
  const text = block.text.trimEnd();
  if (SYSTEM_REMINDER.test(text) || INTERRUPT_NOTICE.test(text)) return undefined;
  const entry = workerText(text);
  return entry.text.trim() ? entry : undefined;
}

export function promptTexts(blocks: readonly ApiBlock[]): PromptText[] {
  return blocks.flatMap((block) => {
    const entry = userText(block);
    return entry && entry.source !== "task" ? [{ source: entry.source, text: entry.text }] : [];
  });
}

function userBlocks(messages: ApiMessages): ApiBlock[] {
  return messages.flatMap((message) => (message.role === "user" ? message.content : []));
}

function plainCopies(blocks: readonly ApiBlock[]): { text: string; block: ApiBlock }[] {
  return blocks.flatMap((block) => {
    const entry = userText(block);
    return entry?.source === "composer" && !entry.wrapped ? [{ text: entry.text, block }] : [];
  });
}

function coordinatorCopies(messages: ApiMessages, prompts: readonly PromptText[]): Set<ApiBlock> {
  if (!prompts.some((prompt) => prompt.source === "coordinator")) return new Set();
  const projected = plainCopies(userBlocks(messages));
  if (
    prompts.length !== projected.length ||
    !prompts.every((prompt, index) => prompt.text === projected[index]?.text)
  ) {
    return new Set();
  }
  return new Set(
    projected.flatMap(({ block }, index) =>
      prompts[index]?.source === "coordinator" ? [block] : [],
    ),
  );
}

function isInterruptNotice(block: ApiBlock): boolean {
  return (
    block.type === "text" &&
    typeof block.text === "string" &&
    INTERRUPT_NOTICE.test(block.text.trimEnd())
  );
}

function afterInterrupt(messages: ApiMessages, prompts: readonly PromptText[]): ApiMessages {
  const blocks = userBlocks(messages);
  const cut = blocks.findLastIndex(isInterruptNotice);
  if (cut < 0) return messages;
  const current = blocks.slice(cut + 1);
  const projected = plainCopies(current);
  const firstCurrent = projected.length - prompts.length;
  if (
    firstCurrent <= 0 ||
    !prompts.every((prompt, index) => prompt.text === projected[firstCurrent + index]?.text)
  ) {
    return [{ role: "user", content: current }];
  }
  const canceled = new Set(
    blocks.slice(0, cut).flatMap((block) => {
      const entry = userText(block);
      return entry?.wrapped ? [entry.text] : [];
    }),
  );
  const copies = new Set(
    projected
      .slice(0, firstCurrent)
      .flatMap(({ text, block }) => (canceled.has(text) ? [block] : [])),
  );
  return [{ role: "user", content: current.filter((block) => !copies.has(block)) }];
}

export function hasInterruptNotice(messages: ApiMessages): boolean {
  const lastAnswer = messages.findLastIndex((message) => message.role === "assistant");
  return userBlocks(messages.slice(lastAnswer + 1)).some(isInterruptNotice);
}

export function relayInput(
  messages: ApiMessages,
  conversationId: string | null,
  wakeText = "",
  prompts: readonly PromptText[] = [],
): string {
  const lastAnswer = messages.findLastIndex((message) => message.role === "assistant");
  const recent = messages.slice(lastAnswer + 1);
  const continuing = conversationId === null ? recent : afterInterrupt(recent, prompts);
  const coordinator = coordinatorCopies(continuing, prompts);
  const task: WorkerText[] = [];
  let currentTurn = 0;
  const plain = new Map<string, number>();
  const wrapped = new Map<string, number>();
  for (const message of conversationId === null ? messages : continuing) {
    if (message.role === "assistant") {
      currentTurn = task.length;
      plain.clear();
      wrapped.clear();
      continue;
    }
    for (const block of message.content) {
      const entry = userText(block);
      if (!entry) continue;
      if (coordinator.has(block)) entry.source = "coordinator";
      if (entry.source !== "task") {
        const same = entry.wrapped ? wrapped : plain;
        const other = entry.wrapped ? plain : wrapped;
        const key = `${entry.source}\0${entry.text}`;
        const unmatched = other.get(key) ?? 0;
        if (unmatched > 0) {
          other.set(key, unmatched - 1);
          continue;
        }
        same.set(key, (same.get(key) ?? 0) + 1);
      }
      task.push(entry);
    }
  }
  const wake = workerText(wakeText.trimEnd());
  if (
    wake.text.trim() &&
    !task
      .slice(currentTurn)
      .some((entry) => entry.source === wake.source && entry.text === wake.text)
  ) {
    task.splice(conversationId === null && lastAnswer < 0 ? task.length : currentTurn, 0, wake);
  }
  const unsent = conversationId === null ? task : task.filter((entry) => entry.source !== "task");
  return unsent.map((entry) => entry.text).join("\n\n");
}
