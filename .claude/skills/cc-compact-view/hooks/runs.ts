import type { Args, EngineInterface } from "claude-code";
import { atom, memberOf, read, update } from "claude-code";

import type { FileChange } from "../types";
import { isFoldable, isScriptedCall, isUndrawn } from "./kinds";
import type { Call, Flat } from "./transcript";
import { follow, transcript } from "./transcript";

// Which run of calls a call belongs to. A run: foldable calls of the main conversation's scripts
// with nothing drawn between them. Only a run of two or more folds.

// One open state per run, under its first call's id.
// The plugin validator reads and writes state only in the file that defines it: this one.
const isOpen = atom({ plugin: "cc-compact-view", key: "isOpen" } as const, false);
const joined = atom({ plugin: "cc-compact-view", key: "joined" } as const, 0);
let joins = 0;

// What each edit seen made changed; undefined for a failed one and one held for review.
const edits = new Map<string, FileChange | undefined>();

export const recordEdit = (id: string, change: FileChange | undefined) => edits.set(id, change);

export const fileOf = ({ id, file }: Call) => (edits.has(id) ? edits.get(id) : file);

export function toggleRun($: EngineInterface, firstId: string) {
  return update($, memberOf(isOpen, { requestId: firstId }), (was) => !was);
}

// Calls this mod lets draw the usual way, an engine group's or an edit held for review: they never
// join a run, so a run's line can't sit inside such a group while its other rows hide.
const stockDrawn = new Set<string>();
// Moves with every change of it: the runs found before are stale.
let exclusions = 0;

// Has calls leave every run, or join them again; answers whether that changed any.
export function keepOut(ids: string[], isKeptOut: boolean) {
  const changed = ids.filter((id) => stockDrawn.has(id) !== isKeptOut);
  for (const id of changed) {
    if (isKeptOut) stockDrawn.add(id);
    else stockDrawn.delete(id);
  }
  if (changed.length > 0) exclusions++;
  return changed.length > 0;
}

export type RunState = { run: string[]; flat: Flat; isOpenNow: boolean };

type Runs = { of: Map<string, string[]>; last: string[]; walked: number; exclusions: number };
const found = new WeakMap<Flat, Runs>();

// The ids of the run holding each call, in order; none for a call that folds into none.
// Calls in `own` are judged as if no engine group had kept them out (that group deciding afresh).
// One walk serves every row, and goes on where it stopped once calls have joined.
function runsOf(flat: Flat, own: ReadonlySet<string>) {
  const isShared = ![...own].some((id) => stockDrawn.has(id));
  const before = isShared ? found.get(flat) : undefined;
  const runs: Runs =
    before?.exclusions === exclusions ? before : { of: new Map(), last: [], walked: 0, exclusions };
  if (isShared) found.set(flat, runs);
  for (const { id, tool, isAfterBreak } of flat.list.slice(runs.walked)) {
    const isKeptOut = stockDrawn.has(id) && !own.has(id);
    const folds = isFoldable(tool) && isScriptedCall(id) && !isKeptOut;
    const isIn = folds || isUndrawn(tool);
    if (isAfterBreak || !isIn) runs.last = [];
    if (folds) runs.last.push(id);
    if (isIn) runs.of.set(id, runs.last);
  }
  runs.walked = flat.list.length;
  return runs.of;
}

// The run of two or more holding `id` and whether a click opened it; undefined when it folds into none.
// Errors are not swallowed here: a row that drew the stock way while the rest of its run
// stayed hidden would lose those rows, so a failure trips the whole mod off instead.
export async function foldState(
  $: EngineInterface,
  id: string,
  own: ReadonlySet<string> = new Set(),
): Promise<RunState | undefined> {
  // Read ahead of the list, so that a call joining from here on has this row draw again.
  await read($, memberOf(joined, { requestId: id }));
  const flat = await transcript($);
  const run = runsOf(flat, own).get(id) ?? [];
  const first = { requestId: run[0] ?? id };
  const isOpenNow = await read($, memberOf(isOpen, first));
  if (run.length < 2 || isOpenNow) await read($, memberOf(joined, first));
  return run.length < 2 ? undefined : { run, flat, isOpenNow };
}

// Takes in a row that joined the session, and has the rows that drew without its calls draw again:
// the call's own, its run's, and the error of a failed script just above, which hides in a closed run.
export async function noteRow($: EngineInterface, row: Args<"session.append">) {
  const news = await follow($, row);
  if (!news) return;
  const { list } = news.flat;
  let { from } = news;
  while (!list[from]!.isAfterBreak && isUndrawn(list[from - 1]!.tool)) from--;
  const runs = runsOf(news.flat, new Set());
  const changed = new Set(
    list.slice(from, news.to + 1).flatMap(({ id }) => [id, runs.get(id)?.[0] ?? id]),
  );
  joins++;
  await Promise.all(
    [...changed].map((id) => $.state.set({ plugin: "cc-compact-view", key: "joined", id }, joins)),
  );
}

// Whether a call's result line sits in a closed run, and so draws nothing: the run's line says it all.
export async function isHidden($: EngineInterface, id: string) {
  const state = await foldState($, id);
  return Boolean(state && !state.isOpenNow);
}
