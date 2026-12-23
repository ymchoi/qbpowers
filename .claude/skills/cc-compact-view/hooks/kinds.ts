import type { FileChange } from "../types";
import { FILE_TOOLS, pathKey, SHELL_TOOLS } from "./changes";
import { plural } from "./draw";

// Which calls a run folds, and how the run's line counts them, in the order the line names them.

const MCP_RESOURCE_TOOLS = new Set([
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "ReadMcpResourceDirTool",
]);
// Their row is the result, drawn for the person to look at.
const SHOWN_MCP_TOOLS = new Set(["mcp__easel__chart"]);

// The tools of Code Mode that Claude Code draws no row for: they neither end a run nor count in it.
const UNDRAWN = new Set(["REPL", "Poll", "searchTools", "describeTool", "ListAgents"]);
export const isUndrawn = (tool: string) => UNDRAWN.has(tool);
// The ids of a script's calls: https://code.claude.com/docs/en/code-mode names both prefixes.
export const isScriptedCall = (id: string) => id.startsWith("repl_") || id.startsWith("toolu_cc_");

// How the line names a kind: `ran 2 shell commands`; `nouns` where the plural isn't noun + s.
type Wording = { verb: string; noun: string; nouns?: string };

const CALL_KINDS: (Wording & { is: (tool: string) => boolean })[] = [
  { verb: "ran", noun: "shell command", is: (tool) => SHELL_TOOLS.has(tool) },
  { verb: "read", noun: "file", is: (tool) => tool === "Read" },
  { verb: "searched", noun: "pattern", is: (tool) => tool === "Grep" || tool === "Glob" },
  { verb: "made", noun: "code lookup", is: (tool) => tool === "LSP" },
  { verb: "made", noun: "web lookup", is: (tool) => tool === "WebFetch" || tool === "WebSearch" },
  { verb: "ran", noun: "tool search", nouns: "tool searches", is: (tool) => tool === "ToolSearch" },
  // `Task`: the subagent tool's name in sessions from older versions.
  { verb: "launched", noun: "agent", is: (tool) => tool === "Agent" || tool === "Task" },
  {
    verb: "called",
    noun: "MCP tool",
    is: (tool) =>
      (tool.startsWith("mcp__") && !SHOWN_MCP_TOOLS.has(tool)) || MCP_RESOURCE_TOOLS.has(tool),
  },
];

// File changes come first, each file once, whichever calls changed it.
const FILE_KINDS: (Wording & { kind: FileChange["kind"] })[] = [
  { verb: "updated", noun: "file", kind: "updated" },
  { verb: "created", noun: "file", kind: "created" },
  { verb: "edited", noun: "notebook", kind: "notebook" },
];

// The tools a run folds: file edits and every kind above. Any other tool with a row (a question, a
// plan prompt, a skill, a to-do list) keeps it and ends the run.
export function isFoldable(tool: string) {
  return FILE_TOOLS.has(tool) || CALL_KINDS.some((k) => k.is(tool));
}

// The run's words (`updated 2 files, ran 3 shell commands`) and its total line counts. The counts
// show when any file's are known (an edit made before the mod loaded has none).
export function summarize(items: { tool: string; file: FileChange | undefined }[]) {
  const files = new Map<
    string,
    { kind: FileChange["kind"]; added: number; removed: number; isCounted: boolean }
  >();
  for (const { file: c } of items) {
    if (!c) continue;
    const key = pathKey(c.path);
    const was = files.get(key);
    files.set(key, {
      kind: was?.kind ?? c.kind,
      added: (was?.added ?? 0) + (c.added ?? c.lines ?? 0),
      removed: (was?.removed ?? 0) + (c.removed ?? 0),
      isCounted: (was?.isCounted ?? false) || c.added !== undefined || c.lines !== undefined,
    });
  }
  const changed = [...files.values()];
  const counted: (Wording & { n: number })[] = [
    ...FILE_KINDS.map((k) => ({ ...k, n: changed.filter((f) => f.kind === k.kind).length })),
    ...CALL_KINDS.map((k) => ({ ...k, n: items.filter((item) => k.is(item.tool)).length })),
  ];
  const words = counted
    .filter((k) => k.n > 0)
    .map((k) => `${k.verb} ${plural(k.n, k.noun, k.nouns)}`)
    .join(", ");
  return {
    words: words || "working",
    hasChanges: changed.some((f) => f.kind !== "notebook" && f.isCounted),
    added: changed.reduce((n, f) => n + f.added, 0),
    removed: changed.reduce((n, f) => n + f.removed, 0),
  };
}
