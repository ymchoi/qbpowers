const RUN_RULE_LINES = [
  "[Run rules, set by the orchestrator that launched you. Where they conflict with AGENTS.md, these win.]",
  "- You are a delegated worker, not an orchestrator: do the task below yourself, one step after another.",
  "  Never spawn sub-agents or parallel workers (spawn_agent or any other delegation tool), and never start",
  "  another codex process from the shell to hand it work, even where an AGENTS.md file or the task asks for",
  "  parallel work. Running codex or agy because your task is to test or inspect it is not handing it work.",
  "- Never kill a process you did not start; the node and codex processes that run you are expected.",
  "- You cannot reach the user, but the orchestrator can answer you. If you cannot go on without a",
  "  decision or a fact only it can give, end with the question; it will resume this session with the",
  "  answer. Otherwise decide yourself and state the assumption.",
  "- Search narrowly: give rg a target path and -j2, give find a -maxdepth, never search .temp_files/ or the",
  "  whole repository, and open known paths directly instead of searching for them.",
  "- Put scratch and output files under .temp_files/.",
];
const TASK = ["", "[Task]", ""];

export const RUN_RULES = [...RUN_RULE_LINES, ...TASK].join("\n");
export const AGY_RUN_RULES = [
  ...RUN_RULE_LINES,
  "- Never use invoke_subagent, run_workflow or any other delegation tool, and never start agy from the shell",
  "  to hand it work.",
  ...TASK,
].join("\n");
