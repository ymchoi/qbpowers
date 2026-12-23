import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isGuardedPlatform } from "./guard-environment.ts";
import { isObject, messageOf } from "./json.ts";

export type Tool = "pkill" | "killall";
export type LinuxProcessEntry = { pid: number; comm: Buffer };
export type SpawnResult = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
};
export type MatchDeps = {
  spawn?: (file: string, args: readonly string[]) => SpawnResult;
  readLinuxProcesses?: () => readonly LinuxProcessEntry[];
  env?: NodeJS.ProcessEnv;
};

const SIGTERM = 15;
const LINUX_MAX_SIGNAL = 64;
const LINUX_RTMIN = 34;

// Darwin sys_signame[1..NSIG-1] is indexed by signal number; Node's aliases differ.
const darwinSignalNames = [
  "HUP",
  "INT",
  "QUIT",
  "ILL",
  "TRAP",
  "ABRT",
  "EMT",
  "FPE",
  "KILL",
  "BUS",
  "SEGV",
  "SYS",
  "PIPE",
  "ALRM",
  "TERM",
  "URG",
  "STOP",
  "TSTP",
  "CONT",
  "CHLD",
  "TTIN",
  "TTOU",
  "IO",
  "XCPU",
  "XFSZ",
  "VTALRM",
  "PROF",
  "WINCH",
  "INFO",
  "USR1",
  "USR2",
];

// Linux x86_64 psmisc killall -l order (1..31); killall matches these uppercase names only.
const linuxKillallSignalNames = [
  "HUP",
  "INT",
  "QUIT",
  "ILL",
  "TRAP",
  "ABRT",
  "BUS",
  "FPE",
  "KILL",
  "USR1",
  "SEGV",
  "USR2",
  "PIPE",
  "ALRM",
  "TERM",
  "STKFLT",
  "CHLD",
  "CONT",
  "STOP",
  "TSTP",
  "TTIN",
  "TTOU",
  "URG",
  "XCPU",
  "XFSZ",
  "VTALRM",
  "PROF",
  "WINCH",
  "POLL",
  "PWR",
  "SYS",
];

const linuxPkillSignals: ReadonlyMap<string, number> = new Map([
  ...linuxKillallSignalNames.map((name, index): [string, number] => [name, index + 1]),
  ["IOT", 6],
  ["CLD", 17],
  ["IO", 29],
]);

const LINUX_PKILL_SHORT_FLAGS = "AfiLnox";
const LINUX_PKILL_SHORT_ARGS = "FgGOPrstuU";
const LINUX_PKILL_LONG_FLAGS = new Set([
  "--ignore-ancestors",
  "--full",
  "--ignore-case",
  "--logpidfile",
  "--newest",
  "--oldest",
  "--exact",
]);
const LINUX_PKILL_LONG_ARGS = new Set([
  "--pidfile",
  "--pgroup",
  "--group",
  "--older",
  "--parent",
  "--runstates",
  "--session",
  "--terminal",
  "--euid",
  "--uid",
  "--cgroup",
  "--ns",
  "--nslist",
]);

// Port of procps-ng 4.0.4 local/signals.c signal_name_to_number() on Linux x86_64 (SIGRTMIN = 34); ASCII only like C strcasecmp.
function procpsSignalNameToNumber(name: string): number {
  if (!/^\p{ASCII}*$/u.test(name)) return -1;
  let rest = /^SIG/i.test(name) ? name.slice(3) : name;
  const upper = rest.toUpperCase();
  const named = linuxPkillSignals.get(upper);
  if (named !== undefined) return named;
  if (upper === "RTMIN") return LINUX_RTMIN;
  if (upper === "EXIT" || upper === "NULL") return 0;
  let offset = 0;
  if (/^RTMIN\+/i.test(rest)) {
    rest = rest.slice(6);
    offset = LINUX_RTMIN;
  }
  const match = /^[\t\n\v\f\r ]*([+-]?\d+)$/.exec(rest);
  if (!match) return -1;
  const val = Number(match[1]);
  if (val < 0 || val + LINUX_RTMIN > 127) return -1;
  return (val === 0 ? 0 : val) + offset;
}

function parseLinuxKillallSignal(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) {
    const signal = Number(raw);
    if (signal > LINUX_MAX_SIGNAL) throw new Error("invalid signal");
    return signal;
  }
  const stripped = raw.startsWith("SIG") ? raw.slice(3) : raw;
  const index = linuxKillallSignalNames.indexOf(stripped);
  return index === -1 ? undefined : index + 1;
}

function splitDarwinSignal(args: string[]) {
  const option = args[0] ?? "";
  if (option.startsWith("-")) {
    const value = option.slice(1);
    if (/^\d+$/.test(value)) {
      const signal = Number(value);
      if (signal > darwinSignalNames.length) throw new Error("invalid signal");
      return { signal, operands: args.slice(1) };
    }
    const upper = value.toUpperCase();
    const signal = darwinSignalNames.indexOf(upper.replace(/^SIG/, "")) + 1;
    if (signal) return { signal, operands: args.slice(1) };
    if (upper.startsWith("SIG") || upper === "IOT") throw new Error("invalid signal");
  }
  return { signal: SIGTERM, operands: args };
}

function splitLinuxKillallSignal(args: string[]) {
  const option = args[0] ?? "";
  if (option.startsWith("-") && option.length > 1) {
    const value = option.slice(1);
    const parsed = parseLinuxKillallSignal(value);
    if (parsed !== undefined) return { signal: parsed, operands: args.slice(1) };
    const upper = value.toUpperCase();
    if (
      upper.startsWith("SIG") ||
      procpsSignalNameToNumber(value) !== -1 ||
      darwinSignalNames.includes(upper) ||
      /^RT(?:MIN|MAX)/.test(upper)
    ) {
      throw new Error("invalid signal");
    }
  }
  return { signal: SIGTERM, operands: args };
}

function isLinuxPkillOptionArgSlot(args: readonly string[], targetIndex: number): boolean {
  for (let i = 0; i < targetIndex; i++) {
    const arg = args[i]!;
    if (arg === "-" || !arg.startsWith("-")) continue;
    if (arg.startsWith("--")) {
      if (LINUX_PKILL_LONG_ARGS.has(arg)) {
        if (i + 1 === targetIndex) return true;
        i++;
      }
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const option = arg[j]!;
      if (LINUX_PKILL_SHORT_ARGS.includes(option)) {
        if (j === arg.length - 1) {
          if (i + 1 === targetIndex) return true;
          i++;
        }
        break;
      }
      if (!LINUX_PKILL_SHORT_FLAGS.includes(option)) break;
    }
  }
  return false;
}

// procps-ng 4.0.4 pkill strips the first -<sig> anywhere in argv before getopt_long, even after -- or in option values.
function splitLinuxPkillSignal(args: string[], env: NodeJS.ProcessEnv) {
  if (env.POSIXLY_CORRECT !== undefined) {
    throw new Error(
      "POSIXLY_CORRECT is not supported because it changes GNU getopt option parsing",
    );
  }
  let signal: number | undefined;
  let remaining = args;
  const sigIndex = args.findIndex(
    (arg) => arg.startsWith("-") && procpsSignalNameToNumber(arg.slice(1)) !== -1,
  );
  if (sigIndex !== -1) {
    const sigArg = args[sigIndex]!;
    const parsed = procpsSignalNameToNumber(sigArg.slice(1));
    if (parsed > LINUX_MAX_SIGNAL) throw new Error("invalid signal");
    const doubleDash = args.indexOf("--");
    if (doubleDash !== -1 && sigIndex > doubleDash) {
      throw new Error(`unsupported pkill signal after --: ${sigArg}`);
    }
    if (isLinuxPkillOptionArgSlot(args, sigIndex)) {
      throw new Error(`unsupported pkill signal in option argument: ${sigArg}`);
    }
    signal = parsed;
    remaining = [...args.slice(0, sigIndex), ...args.slice(sigIndex + 1)];
  }

  const operands: string[] = [];
  for (let i = 0; i < remaining.length; i++) {
    const arg = remaining[i]!;
    if (arg === "--") {
      operands.push(...remaining.slice(i));
      break;
    }
    if (arg === "--signal" || arg.startsWith("--signal=")) {
      if (signal !== undefined) throw new Error("multiple pkill signals");
      let raw: string;
      if (arg === "--signal") {
        if (i + 1 >= remaining.length) throw new Error("invalid signal");
        raw = remaining[++i]!;
        if (raw.startsWith("-")) throw new Error("invalid signal");
      } else {
        raw = arg.slice("--signal=".length);
      }
      const parsed = procpsSignalNameToNumber(raw);
      if (parsed === -1 || parsed > LINUX_MAX_SIGNAL) throw new Error("invalid signal");
      signal = parsed;
      continue;
    }
    operands.push(arg);
    if (arg.startsWith("--")) {
      if (LINUX_PKILL_LONG_ARGS.has(arg) && i + 1 < remaining.length) {
        operands.push(remaining[++i]!);
      }
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const option = arg[j]!;
        if (LINUX_PKILL_SHORT_ARGS.includes(option)) {
          if (j === arg.length - 1 && i + 1 < remaining.length) operands.push(remaining[++i]!);
          break;
        }
        if (!LINUX_PKILL_SHORT_FLAGS.includes(option)) break;
      }
    }
  }
  return { signal: signal ?? SIGTERM, operands };
}

export function splitSignal(
  args: string[],
  platform: NodeJS.Platform = "darwin",
  tool: Tool = "pkill",
  env: NodeJS.ProcessEnv = process.env,
) {
  if (platform === "linux") {
    return tool === "killall" ? splitLinuxKillallSignal(args) : splitLinuxPkillSignal(args, env);
  }
  return splitDarwinSignal(args);
}

function darwinSelectors(args: string[]): string[] {
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-" || arg === "--" || !arg.startsWith("-")) break;
    // macOS pgrep(1): -d changes the delimiter, so two PIDs can look like one.
    for (let j = 1; j < arg.length; j++) {
      const option = arg[j]!;
      if ("FGgPtuU".includes(option)) {
        if (j === arg.length - 1) i++;
        break;
      }
      if (!"afiLnovx".includes(option)) throw new Error(`unsupported pkill option -${option}`);
    }
  }
  if (args.slice(i).includes("-")) throw new Error("unsupported pkill argument -");
  return args;
}

// procps-ng pgrep permutes options after the pattern; allow only options that keep one-PID-per-line non-inverted output.
function linuxSelectors(args: string[]): string[] {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      if (args.slice(i + 1).includes("-")) throw new Error("unsupported pkill argument -");
      break;
    }
    if (arg === "-") throw new Error("unsupported pkill argument -");
    if (!arg.startsWith("-")) continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (eq === -1 && LINUX_PKILL_LONG_FLAGS.has(name)) continue;
      if (LINUX_PKILL_LONG_ARGS.has(name)) {
        if (eq === -1) {
          if (i + 1 >= args.length) throw new Error(`missing argument for pkill option ${name}`);
          i++;
        }
        continue;
      }
      throw new Error(`unsupported pkill option ${name}`);
    }
    for (let j = 1; j < arg.length; j++) {
      const option = arg[j]!;
      if (LINUX_PKILL_SHORT_ARGS.includes(option)) {
        if (j === arg.length - 1) {
          if (i + 1 >= args.length) throw new Error(`missing argument for pkill option -${option}`);
          i++;
        }
        break;
      }
      if (!LINUX_PKILL_SHORT_FLAGS.includes(option))
        throw new Error(`unsupported pkill option -${option}`);
    }
  }
  return args;
}

export function selectors(args: string[], platform: NodeJS.Platform = "darwin"): string[] {
  return platform === "linux" ? linuxSelectors(args) : darwinSelectors(args);
}

function defaultSpawn(file: string, args: readonly string[]): SpawnResult {
  const result = spawnSync(file, args, { encoding: "utf8" });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function listMatches(
  file: string,
  args: string[],
  linePattern: RegExp,
  spawn: (file: string, args: readonly string[]) => SpawnResult = defaultSpawn,
): number[] {
  const result = spawn(file, args);
  if (result.error) throw result.error;
  if (result.status === 1 && !result.stdout && !result.stderr) return [];
  if (result.status !== 0)
    throw new Error(
      result.stderr.trim() || `${file} exited with ${result.status ?? result.signal}`,
    );
  return result.stdout
    .trimEnd()
    .split("\n")
    .map((line) => {
      const match = linePattern.exec(line);
      if (!match) throw new Error(`unexpected PID list from ${file}`);
      return Number(match[1]);
    });
}

export function readLinuxProcesses(procDir = "/proc"): LinuxProcessEntry[] {
  const entries: LinuxProcessEntry[] = [];
  for (const name of readdirSync(procDir)) {
    if (!/^[1-9]\d*$/.test(name)) continue;
    let rawComm: Buffer;
    try {
      rawComm = readFileSync(join(procDir, name, "comm"));
    } catch (error) {
      if (isObject(error) && (error.code === "ENOENT" || error.code === "ESRCH")) continue;
      throw new Error(`cannot read process name for PID ${name}: ${messageOf(error)}`, {
        cause: error,
      });
    }
    const comm =
      rawComm.length > 0 && rawComm[rawComm.length - 1] === 0x0a
        ? rawComm.subarray(0, -1)
        : rawComm;
    entries.push({ pid: Number(name), comm });
  }
  entries.sort((a, b) => a.pid - b.pid);
  return entries;
}

export function matchLinuxKillall(
  names: readonly string[],
  processes: readonly LinuxProcessEntry[],
): number[] {
  const wanted = names.map((name) => Buffer.from(name, "utf8"));
  const matched: number[] = [];
  for (const proc of processes) {
    if (wanted.some((name) => name.equals(proc.comm))) matched.push(proc.pid);
  }
  return matched;
}

export function matches(
  tool: Tool,
  operands: string[],
  platform: NodeJS.Platform = process.platform,
  deps: MatchDeps = {},
): number[] {
  if (tool === "pkill")
    return listMatches("/usr/bin/pgrep", selectors(operands, platform), /^([1-9]\d*)$/, deps.spawn);
  if (
    !operands.length ||
    operands.some((arg) => !arg || arg.startsWith("-") || arg.includes("/"))
  ) {
    throw new Error("killall accepts a leading signal and literal process names only");
  }
  if (platform === "linux") {
    if (operands.some((arg) => Buffer.byteLength(arg, "utf8") >= 15)) {
      throw new Error(
        "killall refuses process names of 15 bytes or more on Linux; use pkill -f <pattern> or kill <PID>",
      );
    }
    const read = deps.readLinuxProcesses ?? (() => readLinuxProcesses());
    return matchLinuxKillall(operands, read());
  }
  // macOS killall(1): -s lists targets without signalling them before the ownership check.
  return listMatches(
    "/usr/bin/killall",
    ["-s", "-q", ...operands],
    /^kill -term ([1-9]\d*)$/,
    deps.spawn,
  );
}

function ancestry(pid: number, parents: Map<number, number>): Set<number> {
  const chain = new Set<number>();
  while (pid > 0 && !chain.has(pid)) {
    chain.add(pid);
    pid = parents.get(pid) ?? 0;
  }
  return chain;
}

function processParents(): Map<number, number> {
  const parents = new Map<number, number>();
  const table = execFileSync("/bin/ps", ["-ax", "-o", "pid=,ppid="], { encoding: "utf8" });
  for (const row of table.trim().split("\n")) {
    const [pid, parent] = row.trim().split(/\s+/).map(Number);
    if (pid === undefined || parent === undefined) throw new Error("unexpected process table row");
    parents.set(pid, parent);
  }
  return parents;
}

export type ProcessSnapshot = ReadonlyMap<
  number,
  { parent: number; startedAt: string; running: boolean }
>;

export function processSnapshot(): ProcessSnapshot {
  const processes = new Map<number, { parent: number; startedAt: string; running: boolean }>();
  const table = execFileSync("/bin/ps", ["-ax", "-o", "pid=,ppid=,stat=,lstart="], {
    encoding: "utf8",
  });
  for (const row of table.trim().split("\n")) {
    const [, pid, parent, status, startedAt] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(row) ?? [];
    if (status === undefined || startedAt === undefined)
      throw new Error("unexpected process table row");
    processes.set(Number(pid), {
      parent: Number(parent),
      startedAt: startedAt.trim(),
      running: !status.startsWith("Z"),
    });
  }
  return processes;
}

export function descendantStarts(root: number, processes: ProcessSnapshot): [number, string][] {
  const parents = new Map([...processes].map(([pid, info]) => [pid, info.parent]));
  return [...processes].flatMap(([pid, info]) =>
    pid !== root && ancestry(pid, parents).has(root) ? [[pid, info.startedAt]] : [],
  );
}

export function runningPids(
  known: ReadonlyMap<number, string>,
  processes: ProcessSnapshot,
): number[] {
  return [...known].flatMap(([pid, startedAt]) => {
    const current = processes.get(pid);
    return current?.running && current.startedAt === startedAt ? [pid] : [];
  });
}

export function deliver(
  matches: number[],
  parents: Map<number, number>,
  root: number,
  self: number,
  describe: (pid: number) => string,
  signal: (pid: number) => void,
): number {
  const protectedPids = ancestry(self, parents);
  if (!(root > 1 && root !== self && protectedPids.has(root)))
    throw new Error("cannot verify session root");
  const targets = matches.filter((pid) => !protectedPids.has(pid));
  const outside = targets.filter((pid) => !ancestry(pid, parents).has(root));
  if (outside.length) {
    const lines = outside.map((pid) => `${pid} ${describe(pid)}`);
    throw new Error(
      ["outside session; no signals sent", ...lines, "Narrow the match or use kill <PID>."].join(
        "\n",
      ),
    );
  }
  let sent = false;
  for (const pid of targets) {
    try {
      signal(pid);
      sent = true;
    } catch (error) {
      console.error(messageOf(error));
    }
  }
  return sent ? 0 : 1;
}

export function run(
  tool: Tool,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  send: (pid: number, signal: number) => void = process.kill,
  deps?: MatchDeps,
): number {
  try {
    if (!isGuardedPlatform(platform)) throw new Error("cldex guard supports macOS and Linux only");
    const { signal, operands } = splitSignal(args, platform, tool, deps?.env);
    const pids = matches(tool, operands, platform, deps);
    const parents = processParents();
    const root = Number(process.env.CLDEX_KILL_ROOT ?? process.env.CLAUDE_PID);
    return deliver(
      pids,
      parents,
      root,
      process.pid,
      (pid) => {
        const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "ucomm="], {
          encoding: "utf8",
        });
        return result.stdout?.trim() || "(name unavailable)";
      },
      (pid) => {
        send(pid, signal);
      },
    );
  } catch (error) {
    console.error(`${tool}: ${messageOf(error)}`);
    return 2;
  }
}
