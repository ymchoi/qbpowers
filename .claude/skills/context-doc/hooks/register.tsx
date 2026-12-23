import { atom, read, update } from "claude-code";
import type {
  CommandRunResult,
  EngineInterface,
  Register,
  RenderElement,
  TurnCompleteReason,
  UiKeyResult,
} from "claude-code";
import type { Interval, Job, LightenJob, Subproject } from "../types";
import { decideCycle, isLightenDue, isOrdinaryCompactionRefusal } from "./decide";
import {
  AUTO_START_HINT,
  contextFigures,
  docsValue,
  fill,
  hasImportLine,
  importLineFor,
  lightenCountLine,
  markerOf,
  newMarker,
  normalizePath,
  repositoryRoot,
  splitProjectPath,
  subprojectFrom,
} from "./text";

const subprojectAtom = atom({ plugin: "context-doc", key: "subproject" } as const, null);
const intervalAtom = atom({ plugin: "context-doc", key: "interval" } as const, "10");
const compactionsAtom = atom({ plugin: "context-doc", key: "compactions" } as const, 0);
const lastLightenAtom = atom({ plugin: "context-doc", key: "lastLightenCompaction" } as const, 0);
const isRestoreOwedAtom = atom({ plugin: "context-doc", key: "isRestoreOwed" } as const, false);
const ownTurnAtom = atom({ plugin: "context-doc", key: "ownTurnId" } as const, "");
const JOB = { plugin: "context-doc", key: "job" } as const;

const PANE = "context-doc-menu";
const PANE_OPEN = {
  id: PANE,
  title: "context-doc",
  columns: 50,
  rows: 17,
  focus: true,
  closeOnEscape: true,
  holdToasts: true,
} as const;
const PANE_ACCENT = "#d77758";
const INTERVALS: readonly Interval[] = ["off", "5", "10", "20"];
const CHECK_TIMEOUT_MS = 60_000;

type Action = "compact" | "lighten" | "ultralighten";
type PaneRow = "interval" | Action | "off";
type Choice = { kind: PaneRow; interval: Interval };
type PaneKey = { key: "left" | "right" | "return"; ctrl?: true; meta?: true; shift?: true };
type Pane = {
  interval: Interval;
  focus: PaneRow | undefined;
  docs?: { dir: string; totals: ReturnType<typeof measureDocs> };
};
type RequestName =
  | "setup"
  | "update"
  | "resume"
  | "resume-agents"
  | "lighten"
  | "lighten-auto"
  | "ultralighten"
  | "fix";
type RestoreSource = "cycle" | "manual" | "plugin" | "auto" | "lighten" | "owed";

const ACTION_NOTICE: Readonly<Record<Action, string>> = {
  compact: "압축 전에 문서를 최신화합니다.",
  lighten: "문서 경량화를 요청합니다.",
  ultralighten: "문서 초경량화 상담을 요청합니다.",
};

const PANE_ACTIONS = [
  {
    kind: "compact",
    label: "지금 압축",
    description: "문서를 최신화한 뒤 컨텍스트를 압축하고, 이어서 작업을 계속하게 합니다.",
  },
  {
    kind: "lighten",
    label: "문서 경량화",
    description:
      "문서를 끝까지 읽고 규칙에 맞지 않는 내용을 지우게 합니다. 끝나면 검사를 돌립니다.",
  },
  {
    kind: "ultralighten",
    label: "문서 초경량화 상담",
    description: "문서 경량화를 한 뒤, 사용자만 정할 수 있는 것을 하나씩 물어 더 줄입니다.",
  },
  {
    kind: "off",
    label: "끄기",
    description: "이 세션에서 context-doc을 끕니다. 다시 켜려면 /context-doc <경로>.",
  },
] as const;

const INTERVAL_DESCRIPTION =
  "압축이 이 횟수만큼 쌓이면, 압축 직후 문서 경량화를 자동으로 요청합니다.";

export function paneKeyAction(
  { focus, interval }: Pick<Pane, "focus" | "interval">,
  { key, ctrl, meta, shift }: PaneKey,
): Choice | { kind: "step"; interval: Interval } | undefined {
  if (focus === undefined || ctrl || meta || shift) return undefined;
  if (key === "return") return { kind: focus, interval };
  const step = key === "left" ? -1 : 1;
  return {
    kind: "step",
    interval:
      focus === "interval" ? (INTERVALS[INTERVALS.indexOf(interval) + step] ?? interval) : interval,
  };
}

function log($: EngineInterface, text: string): void {
  $.ui.log(text, { to: "debug" });
}

function line(text: string): CommandRunResult {
  return { text, isTextDisplayOnly: true };
}

async function appendNotice($: EngineInterface, text: string): Promise<void> {
  await $.session.append({
    message: { type: "system", name: "context-doc.action", content: [{ type: "text", text }] },
  });
}

function refuse($: EngineInterface, text: string): CommandRunResult {
  log($, text);
  return line(text);
}

function whenMissing(error: unknown): undefined {
  const message = String(error);
  if (message.includes("ENOENT") || message.includes("ENOTDIR")) return undefined;
  throw error;
}

async function isCurrentSubproject(
  $: EngineInterface,
  subproject: Subproject,
  sessionId: string,
): Promise<boolean> {
  return (
    (await $.session.id()) === sessionId && (await read($, subprojectAtom))?.dir === subproject.dir
  );
}

async function loadRequest(
  $: EngineInterface,
  name: RequestName,
  subproject: Subproject,
  marker: string,
  problems?: string,
): Promise<string> {
  const pluginRoot = normalizePath($.plugin.root);
  const rules = `${pluginRoot}/rules.md`;
  const template = await $.fs.read(`${pluginRoot}/requests/${name}.md`);
  const body = fill(template, {
    subproject: subproject.dir,
    rules,
    "import line": importLineFor(subproject.dir, rules),
    problems,
  });
  return `[context-doc ${marker}] ${body}`;
}

async function endJob($: EngineInterface, id: string): Promise<boolean> {
  const { value, version } = await $.state.get(JOB);
  return value?.id === id && (await $.state.set(JOB, null, { ifVersion: version })).isSet;
}

async function transitionJob(
  $: EngineInterface,
  id: string,
  phase: Job["phase"],
  next: Job,
): Promise<boolean> {
  const { value, version } = await $.state.get(JOB);
  return (
    value?.id === id &&
    value.phase === phase &&
    (await $.state.set(JOB, next, { ifVersion: version })).isSet
  );
}

async function hasNestedGit($: EngineInterface, root: string, dir: string): Promise<boolean> {
  for (let current = dir; current !== root; current = current.slice(0, current.lastIndexOf("/"))) {
    if ((await $.fs.stat(`${current}/.git`).catch(whenMissing)) !== undefined) return true;
  }
  return false;
}

async function measureDocs(
  $: EngineInterface,
  dir: string,
): Promise<{ count: number; bytes: number }> {
  let count = 0;
  let bytes = 0;
  const add = (size: number) => {
    count += 1;
    bytes += size;
  };
  const agents = await $.fs.stat(`${dir}/AGENTS.md`).catch(whenMissing);
  if (agents?.kind === "file") add(agents.size);
  const walk = async (folder: string): Promise<void> => {
    for (const entry of (await $.fs.list(folder).catch(whenMissing)) ?? []) {
      if (entry.kind === "dir") await walk(`${folder}/${entry.name}`);
      else if (entry.kind === "file" && entry.name.endsWith(".md")) add(entry.size);
    }
  };
  await walk(`${dir}/docs`);
  return { count, bytes };
}

async function submitSetup(
  $: EngineInterface,
  subproject: Subproject,
  sessionId: string,
): Promise<void> {
  if (!(await isCurrentSubproject($, subproject, sessionId))) return;
  const marker = newMarker();
  const text = await loadRequest($, "setup", subproject, marker);
  try {
    log($, `setup ${marker}: submitting setup.md subproject=${subproject.label}`);
    const result = await $.prompt.submit({ text });
    log(
      $,
      `setup ${marker}: ${result.drop === undefined ? "submitted" : `dropped (${result.drop})`}`,
    );
  } catch (error) {
    log($, `setup ${marker}: refused (${String(error)})`);
  }
}

async function setSubproject($: EngineInterface, path: string): Promise<CommandRunResult> {
  const pluginRoot = normalizePath($.plugin.root);
  const root = repositoryRoot(pluginRoot);
  const written = subprojectFrom(root, path);
  if (written === null) return refuse($, `저장소 밖의 경로입니다: ${path}`);
  if (written === "root") return refuse($, "저장소 루트는 지정할 수 없습니다.");
  const stat = await $.fs.stat(written.dir, { resolve: true }).catch(whenMissing);
  if (stat?.kind !== "dir" || stat.realPath === undefined)
    return refuse($, `폴더가 없습니다: ${path}`);
  const subproject = subprojectFrom(root, stat.realPath);
  if (subproject === null) return refuse($, `저장소 밖의 경로입니다: ${path}`);
  if (subproject === "root") return refuse($, "저장소 루트는 지정할 수 없습니다.");
  if (await hasNestedGit($, root, subproject.dir))
    return refuse($, `워크트리 안의 경로는 지정할 수 없습니다: ${path}`);

  const changed = (await read($, subprojectAtom))?.dir !== subproject.dir;
  await update($, subprojectAtom, () => subproject, { lasts: "transcript" });
  if (changed) {
    await $.state.set(JOB, null);
    await update($, isRestoreOwedAtom, () => false, { lasts: "transcript" });
  }

  const agents = await $.fs.read(`${subproject.dir}/AGENTS.md`).catch(whenMissing);
  const ready =
    agents !== undefined &&
    hasImportLine(agents, importLineFor(subproject.dir, `${pluginRoot}/rules.md`));
  log($, `subproject set label=${subproject.label} hasImportLine=${ready}`);
  if (!ready) {
    const sessionId = await $.session.id();
    $.clock.after(500, () => void submitSetup($, subproject, sessionId));
  }
  return line(`프로젝트: ${subproject.label}`);
}

function isPaneRow(value: unknown): value is PaneRow {
  return value === "interval" || PANE_ACTIONS.some(({ kind }) => kind === value);
}

async function submitJob(
  $: EngineInterface,
  job: Job,
  text: string,
  restoreOnDrop?: { subproject: Subproject; sessionId: string },
): Promise<void> {
  try {
    log($, `${job.kind} ${job.id}: submitting (${job.phase})`);
    const result = await $.prompt.submit({ text });
    if (result.drop === undefined) return;
    log($, `${job.kind} ${job.id}: dropped (${result.drop})`);
  } catch (error) {
    log($, `${job.kind} ${job.id}: refused (${String(error)})`);
  }
  if ((await endJob($, job.id)) && restoreOnDrop) {
    void submitRestore($, restoreOnDrop.subproject, restoreOnDrop.sessionId, "lighten");
  }
}

async function startJob(
  $: EngineInterface,
  subproject: Subproject,
  job: Job,
  reqName: RequestName,
  sessionId?: string,
): Promise<boolean> {
  const text = await loadRequest($, reqName, subproject, job.id);
  const { value, version } = await $.state.get(JOB);
  if (value || !(await $.state.set(JOB, job, { ifVersion: version })).isSet) return false;
  log($, `${job.kind} ${job.id}: start (auto)`);
  const restoreOnDrop =
    job.kind === "lighten" && job.mode === "auto" && sessionId !== undefined
      ? { subproject, sessionId }
      : undefined;
  void submitJob($, job, text, restoreOnDrop);
  return true;
}

function queuedJobs(
  action: Action,
): [Extract<Job, { phase: "queued" }>, Extract<Job, { phase: "submitted" }>, RequestName] {
  const id = newMarker();
  if (action === "compact") {
    return [
      { kind: "cycle", id, phase: "queued" },
      { kind: "cycle", id, phase: "submitted" },
      "update",
    ];
  }
  if (action === "lighten") {
    return [
      { kind: "lighten", mode: "manual", id, phase: "queued" },
      { kind: "lighten", mode: "manual", id, phase: "submitted" },
      "lighten",
    ];
  }
  return [
    { kind: "ultralighten", id, phase: "queued" },
    { kind: "ultralighten", id, phase: "submitted" },
    "ultralighten",
  ];
}

async function submitQueuedAction(
  $: EngineInterface,
  id: string,
  submitted: Extract<Job, { phase: "submitted" }>,
  reqName: RequestName,
  subproject: Subproject,
  sessionId: string,
): Promise<void> {
  if (!(await isCurrentSubproject($, subproject, sessionId))) {
    await endJob($, id);
    return;
  }
  const text = await loadRequest($, reqName, subproject, id);
  if (!(await transitionJob($, id, "queued", submitted))) return;
  log($, `${submitted.kind} ${id}: start (command)`);
  await submitJob($, submitted, text);
}

async function runAction($: EngineInterface, action: Action): Promise<CommandRunResult> {
  const current = await read($, subprojectAtom);
  if (!current) return refuse($, "먼저 프로젝트를 지정하십시오: /context-doc <경로>");
  const { value, version } = await $.state.get(JOB);
  const [queued, submitted, reqName] = queuedJobs(action);
  if (value || !(await $.state.set(JOB, queued, { ifVersion: version })).isSet) {
    return refuse($, "이미 진행 중입니다.");
  }
  const sessionId = await $.session.id();
  $.clock.after(
    500,
    () => void submitQueuedAction($, queued.id, submitted, reqName, current, sessionId),
  );
  log($, `${queued.kind} ${queued.id}: queued (${action}) subproject=${current.label}`);
  return line(ACTION_NOTICE[action]);
}

async function considerCycle($: EngineInterface, subproject: Subproject): Promise<void> {
  const { context } = await $.session.usage({ breakdown: "summary" });
  const threshold = context.breakdown?.autoCompactThreshold;
  const figures = `fill=${context.tokens} E=${threshold}`;
  const decision = decideCycle(context.tokens, threshold);
  if (!decision.isStart) {
    log($, `no cycle: ${decision.why} (${figures})`);
    return;
  }
  log($, `cycle due (${figures})`);
  const started = await startJob(
    $,
    subproject,
    { kind: "cycle", id: newMarker(), phase: "submitted" },
    "update",
  );
  if (!started) log($, `no cycle: another job started (${figures})`);
}

async function submitRestore(
  $: EngineInterface,
  subproject: Subproject,
  sessionId: string,
  source: RestoreSource,
): Promise<void> {
  if (!(await isCurrentSubproject($, subproject, sessionId))) return;
  const marker = newMarker();
  const status = await $.fs.stat(`${subproject.dir}/docs/status.md`).catch(whenMissing);
  const text = await loadRequest(
    $,
    status?.kind === "file" ? "resume" : "resume-agents",
    subproject,
    marker,
  );
  try {
    log($, `restore ${marker}: submitting source=${source}`);
    const result = await $.prompt.submit({ text, wait: source !== "auto" });
    if (result.drop === undefined) {
      log($, `restore ${marker}: submitted source=${source}`);
      return;
    }
    log($, `restore ${marker}: dropped (${result.drop}) source=${source}`);
  } catch (error) {
    log($, `restore ${marker}: refused (${String(error)}) source=${source}`);
  }
  if (await isCurrentSubproject($, subproject, sessionId)) {
    await update($, isRestoreOwedAtom, () => true, { lasts: "transcript" });
    log($, `restore ${marker}: owed to the next main turn's end`);
  }
}

async function afterCompaction(
  $: EngineInterface,
  subproject: Subproject,
  sessionId: string,
  source: Exclude<RestoreSource, "auto" | "lighten" | "owed">,
): Promise<void> {
  if (!(await isCurrentSubproject($, subproject, sessionId))) return;
  const [interval, compactions, lastLighten, { value: job }] = await Promise.all([
    read($, intervalAtom),
    read($, compactionsAtom),
    read($, lastLightenAtom),
    $.state.get(JOB),
  ]);
  if (!job && isLightenDue(interval, compactions, lastLighten)) {
    const autoJob: LightenJob = {
      kind: "lighten",
      mode: "auto",
      id: newMarker(),
      phase: "submitted",
    };
    if (await startJob($, subproject, autoJob, "lighten-auto", sessionId)) return;
  }
  await submitRestore($, subproject, sessionId, source);
}

type CheckResult = { ok: true; problems?: string } | { ok: false };

async function runCheck(
  $: EngineInterface,
  subproject: Subproject,
  jobId: string,
): Promise<CheckResult> {
  try {
    const script = `${normalizePath($.plugin.root)}/scripts/check_docs.ts`;
    const result = await $.process.run(["node", script, subproject.dir], {
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    if (result.exitCode === 0) {
      log($, `lighten ${jobId}: check ok`);
      return { ok: true };
    }
    if (result.exitCode === 1) {
      const problems = result.stdout.trim();
      if (problems !== "") {
        log($, `lighten ${jobId}: check found problems`);
        return { ok: true, problems };
      }
      log($, `lighten ${jobId}: check exited 1 with empty stdout (${result.stderr.trim()})`);
    } else {
      log($, `lighten ${jobId}: check exited ${result.exitCode} (${result.stderr.trim()})`);
    }
  } catch (error) {
    log($, `lighten ${jobId}: check failed (${String(error)})`);
  }
  return { ok: false };
}

async function finishCycle(
  $: EngineInterface,
  subproject: Subproject,
  job: Extract<Job, { kind: "cycle"; phase: "running" | "waiting" }>,
  reason: TurnCompleteReason,
): Promise<void> {
  if (reason !== "answer") {
    if (!(await endJob($, job.id))) return;
    if (job.phase === "waiting") {
      log($, `cycle ${job.id}: deferred compaction cancelled (reason=${reason})`);
      await appendNotice($, "미뤄 둔 압축을 취소했습니다.");
    } else {
      log($, `cycle ${job.id}: ended without compaction (reason=${reason})`);
    }
    return;
  }
  const sessionId = await $.session.id();
  if (
    !(await transitionJob($, job.id, job.phase, { kind: "cycle", id: job.id, phase: "compacting" }))
  )
    return;
  log(
    $,
    `cycle ${job.id}: ${job.phase === "waiting" ? "retrying deferred compaction" : "compacting"}`,
  );
  let compacted = false;
  try {
    const result = await $.session.compact({});
    if (result.skip !== undefined) {
      log($, `cycle ${job.id}: compaction skipped (${result.skip})`);
    } else {
      log($, `cycle ${job.id}: compacted ${result.tokensBefore} -> ${result.tokensAfter}`);
      compacted = true;
    }
  } catch (error) {
    log($, `cycle ${job.id}: compaction refused (${String(error)})`);
    if (isOrdinaryCompactionRefusal(error)) {
      if (
        !(await transitionJob($, job.id, "compacting", {
          kind: "cycle",
          id: job.id,
          phase: "waiting",
        }))
      )
        return;
      log($, `cycle ${job.id}: waiting for the next main turn to end`);
      if (job.phase === "running") {
        await appendNotice($, "다른 턴이 시작되어 압축을 미뤘습니다. 다음 턴이 끝나면 압축합니다.");
      }
      return;
    }
    $.ui.toast("context-doc: 압축이 거부되었습니다. 다음 턴이 끝날 때 다시 판단합니다.");
  }
  if ((await endJob($, job.id)) && compacted)
    await afterCompaction($, subproject, sessionId, "cycle");
}

async function finishLighten(
  $: EngineInterface,
  subproject: Subproject,
  job: Extract<LightenJob, { phase: "running" | "fix-running" }>,
  reason: TurnCompleteReason,
): Promise<void> {
  const sessionId = await $.session.id();
  const close = async () => {
    if ((await endJob($, job.id)) && job.mode === "auto")
      void submitRestore($, subproject, sessionId, "lighten");
  };
  if (job.phase === "fix-running" || reason !== "answer") {
    log(
      $,
      `lighten ${job.id}: ${job.phase === "fix-running" ? "fix ended" : "ended without check"} (mode=${job.mode} reason=${reason})`,
    );
    await close();
    return;
  }
  if (
    !(await transitionJob($, job.id, "running", {
      kind: "lighten",
      mode: job.mode,
      id: job.id,
      phase: "checking",
    }))
  )
    return;
  const compactions = await read($, compactionsAtom);
  await update($, lastLightenAtom, () => compactions, { lasts: "transcript" });
  log($, `lighten ${job.id}: lastLightenCompaction=${compactions}`);

  const check = await runCheck($, subproject, job.id);
  if (!(await isCurrentSubproject($, subproject, sessionId))) return;
  if ((await $.state.get(JOB)).value?.id !== job.id) return;
  if (!check.ok) $.ui.toast("context-doc: 문서 검사를 실행하지 못했습니다.");
  if (!check.ok || check.problems === undefined) {
    await close();
    return;
  }
  const fixMarker = newMarker();
  const text = await loadRequest($, "fix", subproject, fixMarker, check.problems);
  const fixJob: LightenJob = {
    kind: "lighten",
    mode: job.mode,
    id: job.id,
    phase: "fix-submitted",
  };
  if (!(await transitionJob($, job.id, "checking", fixJob))) return;
  log($, `lighten ${job.id}: fix marker=${fixMarker}`);
  void submitJob($, fixJob, text, job.mode === "auto" ? { subproject, sessionId } : undefined);
}

async function finishUltralighten(
  $: EngineInterface,
  job: Extract<Job, { kind: "ultralighten"; phase: "running" }>,
  reason: TurnCompleteReason,
): Promise<void> {
  if (!(await endJob($, job.id))) return;
  if (reason === "answer") {
    const compactions = await read($, compactionsAtom);
    await update($, lastLightenAtom, () => compactions, { lasts: "transcript" });
    log($, `ultralighten ${job.id}: lastLightenCompaction=${compactions}`);
  } else {
    log($, `ultralighten ${job.id}: ended abnormally (reason=${reason})`);
  }
}

type PaneState = { menu: Pane | undefined };

async function confirmPane(
  $: EngineInterface,
  state: PaneState,
  menu: Pane,
  { kind, interval }: Choice,
): Promise<void> {
  if (state.menu !== menu) return;
  await $.ui.close({ id: PANE });
  if (state.menu !== menu) return;
  state.menu = undefined;
  $.ui.invalidate("ui.render");
  await update($, intervalAtom, () => interval, { lasts: "transcript" });
  log($, `interval set value=${interval}`);
  if (kind === "interval") return;
  let text: string | undefined;
  if (kind === "off") {
    await update($, subprojectAtom, () => null, { lasts: "transcript" });
    await $.state.set(JOB, null);
    await update($, isRestoreOwedAtom, () => false, { lasts: "transcript" });
    log($, "subproject unset");
    text = "프로젝트: 없음";
  } else {
    text = (await runAction($, kind)).text;
  }
  if (text) await appendNotice($, text);
}

function handlePaneKey(
  $: EngineInterface,
  state: PaneState,
  event: PaneKey,
): UiKeyResult | undefined {
  const menu = state.menu;
  if (!menu) return undefined;
  const action = paneKeyAction(menu, event);
  if (action === undefined) return undefined;
  if (action.kind !== "step") {
    $.clock.after(0, () => {
      void confirmPane($, state, menu, action).catch((error) => {
        log($, `pane confirmation failed (${action.kind}): ${String(error)}`);
      });
    });
  } else if (action.interval !== menu.interval) {
    menu.interval = action.interval;
    $.ui.invalidate("ui.render");
  }
  return {};
}

export const register: Register = (on) => {
  const state: PaneState = { menu: undefined };

  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "context-doc",
      description: "프로젝트를 지정하거나 설정 창을 엽니다",
      argumentHint: "[프로젝트 경로]",
      immediate: true,
    });
    await $.command.register({
      name: "context-doc-compact",
      description: "문서를 최신화하고 컨텍스트를 압축합니다",
      immediate: true,
    });
    await $.command.register({
      name: "context-doc-lighten",
      description: "문서를 경량화합니다",
      immediate: true,
    });
    await $.command.register({
      name: "context-doc-ultralighten",
      description: "상담하며 문서를 초경량화합니다",
      immediate: true,
    });
    log($, "session.start: registered context-doc commands");
    return next(e);
  });

  on("session.end", async ($, e, next) => {
    if (e.reason === "clear" || e.reason === "resume") {
      if (state.menu) {
        state.menu = undefined;
        await $.ui.close({ id: PANE });
        $.ui.invalidate("ui.render");
      }
      await $.state.set(JOB, null);
      log($, `session.end (${e.reason}): cleared job`);
    }
    return next(e);
  });

  on("command.run", { command: "context-doc" }, async ($, e) => {
    log($, `command context-doc args=${JSON.stringify(e.args)}`);
    const path = e.args.trim();
    if (path !== "") return setSubproject($, path);
    const interval = await read($, intervalAtom);
    const menu: Pane = state.menu ?? { interval, focus: "interval" };
    state.menu = menu;
    let isPlaced = false;
    try {
      ({ isPlaced } = await $.ui.open(PANE_OPEN));
      if (!isPlaced) await $.ui.close({ id: PANE });
    } finally {
      if (!isPlaced && state.menu === menu) state.menu = undefined;
      $.ui.invalidate("ui.render");
    }
    return {};
  });

  on("command.run", { command: "context-doc-compact" }, ($) => runAction($, "compact"));
  on("command.run", { command: "context-doc-lighten" }, ($) => runAction($, "lighten"));
  on("command.run", { command: "context-doc-ultralighten" }, ($) => runAction($, "ultralighten"));

  on("ui.close", { id: PANE, origin: { kind: "person" } }, async ($, e, next) => {
    const menu = state.menu;
    const result = await next(e);
    if (!result.deny && state.menu === menu) {
      state.menu = undefined;
      $.ui.invalidate("ui.render");
    }
    return result;
  });

  on("ui.focus", { component: "Pane", requestId: PANE }, async ($, e, next) => {
    const current = state.menu;
    const result = await next(e);
    const focus = isPaneRow(e.element) ? e.element : undefined;
    if (!result.deny && current && current === state.menu && focus !== current.focus) {
      current.focus = focus;
      $.ui.invalidate("ui.render");
    }
    return result;
  });

  on(
    "ui.key",
    { component: "Pane", requestId: PANE, key: ["left", "right", "return"] },
    ($, e, next) => handlePaneKey($, state, e) ?? next(e),
  );

  on("ui.render", { component: "Pane", requestId: PANE }, async ($, e, next) => {
    const menu = state.menu;
    if (!menu) return next(e);
    const [current, compactions, lastLighten, { context }] = await Promise.all([
      read($, subprojectAtom),
      read($, compactionsAtom),
      read($, lastLightenAtom),
      $.session.usage({ breakdown: "summary" }),
    ]);
    if (current?.dir !== menu.docs?.dir) {
      menu.docs = current ? { dir: current.dir, totals: measureDocs($, current.dir) } : undefined;
    }
    const docs = await menu.docs?.totals;
    const { interval, focus } = menu;
    const [prefix, suffix] = splitProjectPath(current?.label ?? "없음");
    const description =
      focus === "interval"
        ? INTERVAL_DESCRIPTION
        : PANE_ACTIONS.find((action) => action.kind === focus)?.description;
    const { Box, Button, Text } = $.ui.resolve(e);
    const statusRow = (label: string, value: RenderElement) => (
      <Box flexDirection="row" gap={1}>
        <Box width={8} flexShrink={0}>
          <Text dimColor>{label}</Text>
        </Box>
        <Box flexShrink={1} minWidth={0}>
          {value}
        </Box>
      </Box>
    );
    return (
      <Box flexDirection="column" paddingLeft={1}>
        <Text dimColor>프로젝트</Text>
        <Box flexDirection="row">
          {prefix !== "" && (
            <Box flexShrink={1} minWidth={0}>
              <Text wrap="truncate-end">{prefix}</Text>
            </Box>
          )}
          <Box flexShrink={0}>
            <Text>{suffix}</Text>
          </Box>
        </Box>
        {docs && statusRow("문서", <Text>{docsValue(docs.count, docs.bytes)}</Text>)}
        {statusRow(
          "컨텍스트",
          <Text>
            {contextFigures(context.tokens, context.breakdown?.autoCompactThreshold)}
            <Text dimColor>{AUTO_START_HINT}</Text>
          </Text>,
        )}
        <Text color="#4f4a45" wrap="clip" maxLines={1}>
          {"─".repeat(e.props.bodyColumns - 1)}
        </Text>
        <Button
          key="interval"
          plain
          autoFocus
          onPress={async ({ requestId }) => {
            if (state.menu !== menu) return;
            menu.interval = INTERVALS[(INTERVALS.indexOf(menu.interval) + 1) % INTERVALS.length]!;
            $.ui.invalidate("ui.render");
            if (menu.focus === "interval") return;
            const result = await $.ui.focus({ requestId, key: "interval" });
            if (!result.deny && state.menu === menu) {
              menu.focus = "interval";
              $.ui.invalidate("ui.render");
            }
          }}
        >
          <Text>
            <Text color={PANE_ACCENT}>자동 경량화</Text>
            {INTERVALS.flatMap((value) => {
              const label = value === "off" ? "끔" : value;
              return [
                " ",
                interval === value ? (
                  <Text
                    color="#111111"
                    backgroundColor="#b5cd9e"
                    weight="bold"
                  >{`[${label}]`}</Text>
                ) : (
                  <Text dimColor>{label}</Text>
                ),
              ];
            })}
          </Text>
        </Button>
        {interval !== "off" && (
          <Box paddingLeft={2}>
            <Text dimColor>{lightenCountLine(interval, compactions, lastLighten)}</Text>
          </Box>
        )}
        <Box height={1} />
        {PANE_ACTIONS.map(({ kind, label }) => (
          <Button
            key={kind}
            plain
            onPress={() => confirmPane($, state, menu, { kind, interval: menu.interval })}
          >
            <Text color={PANE_ACCENT}>{label}</Text>
          </Button>
        ))}
        <Box height={1} />
        <Box height={2}>
          {e.props.isFocused && description && <Text maxLines={2}>{description}</Text>}
        </Box>
        <Box height={1} />
        <Text dimColor>←→ 변경 · Tab 이동 · Enter 선택 · Esc 닫기</Text>
      </Box>
    );
  });

  on("ui.render", { component: "SessionMode" }, async ($, e, next) => {
    const current = await read($, subprojectAtom);
    if (!current) return next(e);
    return next({ ...e, props: { ...e.props, modes: [...e.props.modes, "context-doc"] } });
  });

  on("turn.start", async ($, e, next) => {
    const marker = markerOf(e.text);
    if (e.agentId !== undefined || !marker || !(await read($, subprojectAtom))) return next(e);
    await update($, ownTurnAtom, () => e.turnId);
    log($, `marked turn started id=${e.turnId} marker=${marker}`);
    const { value: job, version } = await $.state.get(JOB);
    if (job?.phase === "submitted") {
      await $.state.set(
        JOB,
        { ...job, phase: "running", turnId: e.turnId },
        { ifVersion: version },
      );
      log($, `${job.kind} ${job.id}: turn=${e.turnId}`);
    } else if (job?.kind === "lighten" && job.phase === "fix-submitted") {
      await $.state.set(
        JOB,
        { ...job, phase: "fix-running", turnId: e.turnId },
        { ifVersion: version },
      );
      log($, `lighten ${job.id}: fix turn=${e.turnId}`);
    }
    return next(e);
  });

  on("turn.complete", async ($, e, next) => {
    const done = await next(e);
    if (e.agentId !== undefined) return done;
    const current = await read($, subprojectAtom);
    if (!current) return done;
    const { value: job } = await $.state.get(JOB);
    if (job) {
      if (
        job.kind === "cycle" &&
        (job.phase === "waiting" || (job.phase === "running" && job.turnId === e.turnId))
      ) {
        await finishCycle($, current, job, e.reason);
      } else if (
        job.kind === "lighten" &&
        (job.phase === "running" || job.phase === "fix-running") &&
        job.turnId === e.turnId
      ) {
        await finishLighten($, current, job, e.reason);
      } else if (
        job.kind === "ultralighten" &&
        job.phase === "running" &&
        job.turnId === e.turnId
      ) {
        await finishUltralighten($, job, e.reason);
      } else {
        log(
          $,
          `no decision at turn=${e.turnId}: job ${job.id} (${job.kind}/${job.phase}) is active`,
        );
      }
      return done;
    }
    if ((await read($, ownTurnAtom)) === e.turnId || e.reason !== "answer") return done;
    if (await read($, isRestoreOwedAtom)) {
      await update($, isRestoreOwedAtom, () => false, { lasts: "transcript" });
      void submitRestore($, current, await $.session.id(), "owed");
      return done;
    }
    await considerCycle($, current);
    return done;
  });

  on("session.compact", async ($, e, next) => {
    if (e.trigger === "precompute" || e.agentId !== undefined) return next(e);
    const sessionId = await $.session.id();
    const done = await next(e);
    const current = await read($, subprojectAtom);
    if (!current || (await $.session.id()) !== sessionId) return done;
    if (done.skip !== undefined) {
      log($, `session.compact (${e.trigger}): skipped (${done.skip})`);
      return done;
    }
    const compactions = await update($, compactionsAtom, (n) => n + 1, { lasts: "transcript" });
    await update($, isRestoreOwedAtom, () => false, { lasts: "transcript" });
    log($, `session.compact (${e.trigger}): count=${compactions}`);
    const { value: job } = await $.state.get(JOB);
    if (job?.kind === "cycle" && job.phase === "compacting" && e.trigger === "plugin") {
      return done;
    }
    if (job?.kind === "cycle") {
      await endJob($, job.id);
      log($, `cycle ${job.id}: ended by ${e.trigger} compaction`);
    }
    if (e.trigger === "auto") {
      void submitRestore($, current, sessionId, "auto");
    } else {
      const trigger = e.trigger;
      $.clock.after(1500, () => void afterCompaction($, current, sessionId, trigger));
    }
    return done;
  });
};
