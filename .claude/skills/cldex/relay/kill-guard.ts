import { execFileSync, spawnSync } from 'node:child_process'
import { constants } from 'node:os'

import { messageOf } from './json.ts'

type Tool = 'pkill' | 'killall'

// Darwin sys_signame[1..NSIG-1] is indexed by signal number; Node's aliases differ.
const darwinSignalNames = [
  'HUP', 'INT', 'QUIT', 'ILL', 'TRAP', 'ABRT', 'EMT', 'FPE', 'KILL', 'BUS', 'SEGV', 'SYS', 'PIPE',
  'ALRM', 'TERM', 'URG', 'STOP', 'TSTP', 'CONT', 'CHLD', 'TTIN', 'TTOU', 'IO', 'XCPU', 'XFSZ',
  'VTALRM', 'PROF', 'WINCH', 'INFO', 'USR1', 'USR2',
]

export function splitSignal(args: string[]) {
  const option = args[0] ?? ''
  if (option.startsWith('-')) {
    const value = option.slice(1)
    if (/^\d+$/.test(value)) {
      const signal = Number(value)
      if (signal > darwinSignalNames.length) throw new Error('invalid signal')
      return { signal, operands: args.slice(1) }
    }
    const upper = value.toUpperCase()
    const signal = darwinSignalNames.indexOf(upper.replace(/^SIG/, '')) + 1
    if (signal) return { signal, operands: args.slice(1) }
    if (upper.startsWith('SIG') || upper === 'IOT') throw new Error('invalid signal')
  }
  return { signal: constants.signals.SIGTERM, operands: args }
}

export function selectors(args: string[]): string[] {
  let i = 0
  for (; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-' || arg === '--' || !arg.startsWith('-')) break
    // macOS pgrep(1): -d changes the delimiter, so two PIDs can look like one.
    for (let j = 1; j < arg.length; j++) {
      const option = arg[j]
      if ('FGgPtuU'.includes(option)) {
        if (j === arg.length - 1) i++
        break
      }
      if (!'afiLnovx'.includes(option)) throw new Error(`unsupported pkill option -${option}`)
    }
  }
  if (args.slice(i).includes('-')) throw new Error('unsupported pkill argument -')
  return args
}

function listMatches(file: string, args: string[], linePattern: RegExp): number[] {
  const result = spawnSync(file, args, { encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status === 1 && !result.stdout && !result.stderr) return []
  if (result.status !== 0) throw new Error(result.stderr.trim() || `${file} exited with ${result.status ?? result.signal}`)
  return result.stdout.trimEnd().split('\n').map(line => {
    const match = linePattern.exec(line)
    if (!match) throw new Error(`unexpected PID list from ${file}`)
    return Number(match[1])
  })
}

export function matches(tool: Tool, operands: string[]): number[] {
  if (tool === 'pkill') return listMatches('/usr/bin/pgrep', selectors(operands), /^([1-9]\d*)$/)
  if (!operands.length || operands.some(arg => !arg || arg.startsWith('-') || arg.includes('/'))) {
    throw new Error('killall accepts a leading signal and literal process names only')
  }
  // macOS killall(1): -s lists targets without signalling them before the ownership check.
  return listMatches('/usr/bin/killall', ['-s', '-q', ...operands], /^kill -term ([1-9]\d*)$/)
}

function ancestry(pid: number, parents: Map<number, number>): Set<number> {
  const chain = new Set<number>()
  while (pid > 0 && !chain.has(pid)) {
    chain.add(pid)
    pid = parents.get(pid) ?? 0
  }
  return chain
}

function processParents(): Map<number, number> {
  const parents = new Map<number, number>()
  const table = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,ppid='], { encoding: 'utf8' })
  for (const row of table.trim().split('\n')) {
    const [pid, parent] = row.trim().split(/\s+/).map(Number)
    parents.set(pid, parent)
  }
  return parents
}

export type ProcessSnapshot = ReadonlyMap<number, { parent: number; startedAt: string; running: boolean }>

export function processSnapshot(): ProcessSnapshot {
  const processes = new Map<number, { parent: number; startedAt: string; running: boolean }>()
  const table = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,ppid=,stat=,lstart='], { encoding: 'utf8' })
  for (const row of table.trim().split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(row)
    if (!match) throw new Error('unexpected process table row')
    const [, pid, parent, status, startedAt] = match
    processes.set(Number(pid), { parent: Number(parent), startedAt: startedAt.trim(), running: !status.startsWith('Z') })
  }
  return processes
}

export function descendantStarts(root: number, processes: ProcessSnapshot): [number, string][] {
  const parents = new Map([...processes].map(([pid, info]) => [pid, info.parent]))
  return [...processes].flatMap(([pid, info]) =>
    pid !== root && ancestry(pid, parents).has(root) ? [[pid, info.startedAt]] : [])
}

export function runningPids(known: ReadonlyMap<number, string>, processes: ProcessSnapshot): number[] {
  return [...known].flatMap(([pid, startedAt]) => {
    const current = processes.get(pid)
    return current?.running && current.startedAt === startedAt ? [pid] : []
  })
}

export function deliver(
  matches: number[], parents: Map<number, number>, root: number, self: number,
  describe: (pid: number) => string, signal: (pid: number) => void,
): number {
  const protectedPids = ancestry(self, parents)
  if (!(root > 1 && root !== self && protectedPids.has(root))) throw new Error('cannot verify session root')
  const targets = matches.filter(pid => !protectedPids.has(pid))
  const outside = targets.filter(pid => !ancestry(pid, parents).has(root))
  if (outside.length) {
    const lines = outside.map(pid => `${pid} ${describe(pid)}`)
    throw new Error(['outside session; no signals sent', ...lines, 'Narrow the match or use kill <PID>.'].join('\n'))
  }
  let sent = false
  for (const pid of targets) {
    try {
      signal(pid)
      sent = true
    } catch (error) {
      console.error(messageOf(error))
    }
  }
  return sent ? 0 : 1
}

export function run(
  tool: Tool, args: string[], platform: NodeJS.Platform = process.platform,
  send: (pid: number, signal: number) => void = process.kill,
): number {
  try {
    if (platform !== 'darwin') throw new Error('cldex guard supports macOS only')
    const { signal, operands } = splitSignal(args)
    const pids = matches(tool, operands)
    const parents = processParents()
    const root = Number(process.env.CLDEX_KILL_ROOT ?? process.env.CLAUDE_PID)
    return deliver(pids, parents, root, process.pid, pid => {
      const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'ucomm='], { encoding: 'utf8' })
      return result.stdout?.trim() || '(name unavailable)'
    }, pid => { send(pid, signal) })
  } catch (error) {
    console.error(`${tool}: ${messageOf(error)}`)
    return 2
  }
}
