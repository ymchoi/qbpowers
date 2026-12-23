import type { EngineInterface, Register, ResolveInput } from "claude-code";

import { fileChange } from "./changes";
import { clickableLine, TEXT_INDENT } from "./draw";
import { isFoldable, isScriptedCall, isUndrawn, summarize } from "./kinds";
import type { RunState } from "./runs";
import { fileOf, foldState, isHidden, keepOut, noteRow, recordEdit, toggleRun } from "./runs";
import { fallBack, isFolding, redrawAll } from "./switch";
import { readAgain, transcript } from "./transcript";

// Folds a run of tool calls that Code Mode's scripts made (consecutive, nothing drawn between them)
// into one row: `Updated 2 files, ran 3 shell commands, read 1 file  +52 −7`. A click opens the
// run into its usual rows under that line, and closes it again. A failed call folds too and
// counts as its tool's kind, as the engine's own group line folds one. A call inside an engine
// group drawn the usual way, and any tool not folded here (a question, a plan prompt, a skill),
// draws as usual and ends the run.

// The run's one line: headline and totals; a click opens or closes the run.
// At the end of an open run (`isEnd`) the same line, led by "Collapse:", closes it from below.
function drawRun($: EngineInterface, e: ResolveInput, { run, flat }: RunState, isEnd = false) {
  const items = run.map((id) => {
    const call = flat.list[flat.ids.get(id)!]!;
    return { tool: call.tool, file: fileOf(call) };
  });
  const { words, hasChanges, added, removed } = summarize(items);
  const elements = $.ui.resolve(e);
  const { Text } = elements;
  const content = [
    isEnd ? `Collapse: ${words}` : words[0]!.toUpperCase() + words.slice(1),
    hasChanges && <Text color="success">{`  +${added}`}</Text>,
    hasChanges && <Text color="error">{` −${removed}`}</Text>,
  ];
  const toggle = () => void toggleRun($, run[0]!).catch(() => undefined);
  // No bullet: indented to the other rows' text.
  const keys = isEnd ? { box: "run-end", button: "fold-end" } : { box: "run", button: "fold" };
  return clickableLine(elements, keys, toggle, content, TEXT_INDENT);
}

// The run's line in place of a row: the row's blank line above it is part of the row's own
// drawing, so the run's line puts one back.
function runLine($: EngineInterface, e: ResolveInput, state: RunState, isEnd = false) {
  const { Box } = $.ui.resolve(e);
  return <Box marginTop={1}>{drawRun($, e, state, isEnd)}</Box>;
}

// The closing line under an open run's last call: undefined for any other result.
// A standalone row's result draws it; inside an engine group the group's drawing does.
export async function collapseLine($: EngineInterface, e: ResolveInput, id: string) {
  if (!(await isFolding($, e))) return undefined;
  const state = await foldState($, id);
  if (!state?.isOpenNow || state.run.at(-1) !== id) return undefined;
  return runLine($, e, state, true);
}

export const registerFold: Register = (on) => {
  // Only the tools that change files: hearing a tool's calls turns off, for that tool, a web fetch's
  // move to the background, live output and Code Mode's wait for a stopped result.
  on("tool.call", { tool: ["Edit", "Write", "NotebookEdit"] }, async ($, e, next) => {
    const ran = await next(e);
    const isFailed = "deny" in ran || ran.isError === true;
    const change = isFailed ? undefined : fileChange(e.tool, ran.result);
    recordEdit(e.tool_use_id, change);
    const isHeldForReview = !isFailed && !change;
    keepOut([e.tool_use_id], isHeldForReview);
    return ran;
  }).catch(($, e, next) => {
    // An interrupted call is no fault of the mod's: pass it on without turning the mod off.
    if (next.signal.aborted) return next(e);
    return fallBack($, "recording an edit", e, next);
  });

  on("session.append", { door: ["delivery", "response"] }, async ($, e, next) => {
    const kept = await next(e);
    await noteRow($, e);
    return kept;
  }).catch(($, e, next) => fallBack($, "following the transcript", e, next));

  // The prompt that starts a turn is in the session by now: the calls to come fold below it.
  on("turn.start", async ($, e, next) => {
    if (e.agentId === undefined) readAgain();
    return next(e);
  }).catch(($, e, next) => fallBack($, "starting a turn", e, next));

  on("session.compact", async ($, e, next) => {
    const compacted = await next(e);
    readAgain();
    redrawAll($);
    return compacted;
  }).catch(($, e, next) => fallBack($, "after a compaction", e, next));

  on("session.load", async ($, e, next) => {
    const loaded = await next(e);
    readAgain();
    redrawAll($);
    return loaded;
  }).catch(($, e, next) => fallBack($, "loading a conversation", e, next));

  // A standalone row. Closed: the run's first draws the run's line, the others nothing
  // (not even their blank line). Open: the line, then every row as usual.
  on("ui.render", { component: "ToolUse" }, async ($, e, next) => {
    const { tool_use_id: id, tool, isExpanded } = e.props;
    if (!isFoldable(tool) || isExpanded || !(await isFolding($, e))) return next(e);
    const state = await foldState($, id);
    if (!state) return next(e);
    const { Box } = $.ui.resolve(e);
    const isHead = state.run[0] === id;
    if (!state.isOpenNow) return isHead ? runLine($, e, state) : <Box />;
    if (!isHead) return next(e);
    return (
      <Box flexDirection="column" marginTop={1}>
        {drawRun($, e, state)}
        {await next(e)}
      </Box>
    );
  }).catch(($, e, next) => fallBack($, "drawing a tool row", e, next));

  // The engine's own group line (`Ran 2 shell commands`), when the whole group sits in one run.
  // As a standalone row's, its blank line is inside its drawing. Any other group draws the usual
  // way and its calls leave every run: one holding a call or a row that doesn't fold (recalled
  // memory, hook timing), one the transcript splits differently from the engine, and one expanded
  // while its run is closed (--verbose, or a click on its rows left it expanded), whose rows all show.
  on("ui.render", { component: "ToolGroup" }, async ($, e, next) => {
    const { calls: all, isExpanded, isCallsOnly } = e.props;
    const isFailed = all.some((c) => c.isErrored || c.isInterrupted);
    const grouped = all.filter((c) => !isUndrawn(c.tool));
    if (!(await isFolding($, e))) return next(e);
    const { Box } = $.ui.resolve(e);
    // Scripts alone draw nothing but the error of a failed one.
    if (grouped.length === 0) {
      if (!isFailed || isExpanded || all.some((c) => c.isRunning)) return next(e);
      const hidden = await Promise.all(all.map((c) => isHidden($, String(c.tool_use_id))));
      return hidden.includes(false) ? next(e) : <Box />;
    }
    const ids = grouped.flatMap((c) => (typeof c.tool_use_id === "string" ? [c.tool_use_id] : []));
    if (!ids.some(isScriptedCall)) return next(e);
    const own = new Set(ids);
    // A live group draws as usual and keeps nothing out: the engine may move a finished call out of
    // it, never drawing this group again to undo an exclusion. The line of a run that starts in it
    // and goes on below it stands above it.
    if (all.some((c) => c.isRunning)) {
      if (keepOut(ids, false)) redrawAll($);
      const live = await foldState($, ids[0]!);
      const holdsLine = live && live.run[0] === ids[0] && !own.has(live.run.at(-1)!);
      if (!holdsLine) return next(e);
      return (
        <Box flexDirection="column">
          {runLine($, e, live)}
          {await next(e)}
        </Box>
      );
    }
    // isCallsOnly is also false for an errored or interrupted call, which folds as failed.
    const hasOtherRows = isCallsOnly === false && !isFailed;
    const isCandidate =
      ids.length === grouped.length && !hasOtherRows && grouped.every((c) => isFoldable(c.tool));
    // Decided as if this group had kept nothing out, while other rows still read the set as it was.
    const [state, end] = isCandidate
      ? await Promise.all([foldState($, ids[0]!, own), foldState($, ids.at(-1)!, own)])
      : [];
    const folds =
      state !== undefined && state.run[0] === end?.run[0] && (state.isOpenNow || !isExpanded);
    // A lone call may yet start a run, and a group is judged once all its calls have joined.
    const isWaiting =
      isCandidate && ((ids.length === 1 && !state) || !(await transcript($)).ids.has(ids.at(-1)!));
    // One step, after the wait: a row that drew meanwhile read a set that holds, or is redrawn.
    if (keepOut(ids, !folds && !isWaiting)) redrawAll($);
    if (!folds) return next(e);

    const isHead = state.run[0] === ids[0];
    if (!state.isOpenNow) return isHead ? runLine($, e, state) : <Box />;
    // Open: the group unfolded into its own rows. A click on those rows flips the
    // engine's own isExpanded; the run's state wins, so the group stays open under its line.
    const rows = await next({ ...e, props: { ...e.props, isExpanded: true } });
    const last = ids.includes(state.run.at(-1)!) && runLine($, e, state, true);
    if (!isHead && !last) return rows;
    return (
      <Box flexDirection="column" marginTop={isHead ? 1 : 0}>
        {isHead && drawRun($, e, state)}
        {rows}
        {last}
      </Box>
    );
  }).catch(($, e, next) => fallBack($, "drawing a tool group", e, next));
};
