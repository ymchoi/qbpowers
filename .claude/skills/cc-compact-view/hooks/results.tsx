import type { Register } from "claude-code";
import { atom, memberOf, read, update } from "claude-code";

import { FILE_TOOLS, fileChange, relative } from "./changes";
import { clickableLine, drawLine, GUTTER } from "./draw";
import { collapseLine } from "./fold";
import { isFoldable } from "./kinds";
import { isHidden } from "./runs";
import { fallBack, isFolding, isShortening } from "./switch";

// Draws one summary line in place of the diff under file-editing tool results; a click shows
// the full diff under it. Render-only: the stored result and what the model sees are untouched.

// Whether a click on a one-line result showed its full diff under it.
const isDiffOpen = atom({ plugin: "cc-compact-view", key: "isDiffOpen" } as const, false);

export const registerResults: Register = (on) => {
  on("ui.render", { component: "ToolResult" }, async ($, e, next) => {
    const { tool_use_id: id, tool, output, isErrored, isExpanded } = e.props;
    // The ctrl+o transcript and --verbose keep the stock drawing, with no line of the mod's.
    if (isExpanded) return next(e);
    // Under the last call of an open run, the line that closes it from below.
    const end = isFoldable(tool) ? await collapseLine($, e, id) : undefined;
    const drawn = await drawResult();
    if (!end) return drawn;
    const { Box } = $.ui.resolve(e);
    return (
      <Box flexDirection="column">
        {drawn}
        {end}
      </Box>
    );

    async function drawResult() {
      // A call folded into a closed run draws no result line, a failed one's error included.
      if (isFoldable(tool) && (await isFolding($, e)) && (await isHidden($, id))) {
        const { Box } = $.ui.resolve(e);
        return <Box />;
      }
      // Errors and other tools keep the stock drawing.
      if (isErrored || !FILE_TOOLS.has(tool) || !(await isShortening($))) return next(e);
      const change = fileChange(tool, output);
      if (!change) return next(e);

      const root = await $.session.root().catch(() => undefined);
      const elements = $.ui.resolve(e);
      const { Box } = elements;
      const lead = e.surface === "terminal" ? GUTTER : "";
      const isOpenNow = await read($, memberOf(isDiffOpen, e));
      const toggle = () =>
        void update($, memberOf(isDiffOpen, e), (was) => !was).catch(() => undefined);
      const summary = clickableLine(
        elements,
        { box: "line-file", button: "diff-file" },
        toggle,
        drawLine(elements, lead, { ...change, path: relative(change.path, root) }),
      );
      if (!isOpenNow) return summary;
      return (
        <Box flexDirection="column">
          {summary}
          {await next(e)}
        </Box>
      );
    }
  }).catch(($, e, next) => fallBack($, "drawing a tool result", e, next));
};
