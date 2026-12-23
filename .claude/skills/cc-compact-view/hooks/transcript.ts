import type { Args, EngineInterface } from "claude-code";
import { atom, read, update } from "claude-code";

import type { FileChange } from "../types";
import { fileOfInput } from "./changes";

// The main conversation's calls in order, the scripts' and the model's own: read from the session, then
// followed as rows join, since reading thousands again for each would take seconds.

export type Call = {
  id: string;
  tool: string;
  // The file an edit named; what it changed there is in no form of the transcript.
  file: FileChange | undefined;
  // Whether something is drawn between it and the call before.
  isAfterBreak: boolean;
};
export type Flat = { list: Call[]; ids: Map<string, number>; endsInBreak: boolean };

type Block = { type: string; [field: string]: unknown };

// The calls a prompt sent mid-turn is drawn after: no read of the session places it.
const prompted = atom({ plugin: "cc-compact-view", key: "prompted" } as const, []);

let current: Promise<Flat> | undefined;
let isStale = false;

export function readAgain() {
  isStale = true;
}

const hasWords = (value: unknown) => typeof value === "string" && value.trim() !== "";
const isThought = (block: Block) => block.type === "thinking" && hasWords(block.thinking);
const isWords = (block: Block) =>
  isThought(block) || (block.type === "text" && hasWords(block.text));

function join(flat: Flat, id: string, tool: string, input: Record<string, unknown>) {
  if (flat.ids.has(id)) return;
  flat.ids.set(id, flat.list.length);
  flat.list.push({ id, tool, file: fileOfInput(tool, input), isAfterBreak: flat.endsInBreak });
  flat.endsInBreak = false;
}

async function readSession($: EngineInterface, before?: Promise<Flat>): Promise<Flat> {
  const [api, rows, afterPrompt, old] = await Promise.all([
    $.session.messages({ as: "api" }),
    $.session.messages(),
    read($, prompted),
    before,
  ]);
  // Only the Messages API form keeps thinking blocks, and it holds the scripts but not their calls.
  const afterThought = new Set<string>();
  let isAfterThought = false;
  for (const block of api.flatMap((message) => message.content)) {
    if (isThought(block)) isAfterThought = true;
    else if (block.type === "tool_use") {
      if (isAfterThought) afterThought.add(String(block.id));
      isAfterThought = false;
    }
  }
  const flat: Flat = { list: [], ids: new Map(), endsInBreak: true };
  for (const { text, toolUses } of rows) {
    if (hasWords(text)) flat.endsInBreak = true;
    for (const { tool_use_id: id, tool, input } of toolUses) {
      if (afterThought.has(id)) flat.endsInBreak = true;
      join(flat, id, tool, input);
      if (afterPrompt.includes(id)) flat.endsInBreak = true;
    }
  }
  flat.endsInBreak ||= isAfterThought;
  if (!old) return flat;
  // A read gives the newest 4096 rows since the last compaction. Older ones stay on the screen, and
  // the runs drawn there stay as they are.
  for (const call of flat.list) {
    const known = old.list[old.ids.get(call.id) ?? -1];
    if (known) call.isAfterBreak = known.isAfterBreak;
  }
  const at = old.ids.get(flat.list[0]?.id ?? "");
  const list = [...old.list.slice(0, at), ...flat.list];
  return { ...flat, list, ids: new Map(list.map(({ id }, place) => [id, place])) };
}

export function transcript($: EngineInterface): Promise<Flat> {
  if (!current || isStale) {
    isStale = false;
    // A failed read is not kept: the next row asks again.
    current = readSession($, current).catch((err) => {
      current = undefined;
      throw err;
    });
  }
  return current;
}

// Takes in a row that joined the session. `from` and `to`: the places of the first and last call it brought.
export async function follow(
  $: EngineInterface,
  { agentId, door, message, origin }: Args<"session.append">,
) {
  const isPrompt = origin.kind === "composer" || origin.kind === "bridge";
  if (agentId !== undefined || (door === "delivery" && !isPrompt)) return undefined;
  const flat = await transcript($);
  if (isPrompt || message.content.some(isWords)) flat.endsInBreak = true;
  const last = flat.list.at(-1);
  if (isPrompt && last) {
    await update($, prompted, (ids) => [...ids, last.id], { lasts: "transcript" });
  }
  const places = message.content.flatMap(({ type, id, name, input }) => {
    if (type !== "tool_use") return [];
    join(flat, String(id), String(name), input as Record<string, unknown>);
    return flat.ids.get(String(id)) ?? [];
  });
  if (places.length === 0) return undefined;
  return { flat, from: Math.min(...places), to: Math.max(...places) };
}
