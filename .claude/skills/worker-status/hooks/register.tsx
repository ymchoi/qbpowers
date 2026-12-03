import { atom, read, update } from 'claude-code'
import type { Color, EngineInterface, Register } from 'claude-code'

import type { WorkerRow } from '../types'

const column = atom({ plugin: 'worker-status', key: 'column' } as const, null)
// Change the tag when WorkerRow's fields change: it declines what an earlier version stored.
const workers = atom(
  { plugin: 'worker-status', key: 'workers' } as const,
  { at: 0, rows: [] },
  { shape: 'workers-2' },
)
const top = atom({ plugin: 'worker-status', key: 'top' } as const, 0)

const REFRESH_MS = 10_000
const RISE_MS = 60_000
const DAY_MS = 86_400_000
const SHOWN_ROWS = 5
const ATTEMPT = /^\d+-(?:fresh|continue|reply)$/
const SESSION_LINE = /^session id:\s*(\S+)/m
const TOKEN_COUNT = '"type":"token_count"'
const TAIL_BYTES = [65_536, 1_048_576, 4_194_304]
const MODEL_COLORS = new Map<string, Color>([
  ['astra', '#af87ff'],
  ['sol', '#5fafff'],
  ['terra', '#5fc86e'],
])
const EFFORT_COLORS = new Map<string, Color>([
  ['low', '#808080'],
  ['high', '#ebcd50'],
  ['xhigh', '#ffa53c'],
  ['max', '#ff4b4b'],
])
const KIND_COLORS = new Map<string, Color>([
  ['Hard', '#ff5555'],
  ['Deep Review', '#be78ff'],
  ['Light Review', '#cdafff'],
  ['Slop Review', '#a591d2'],
  ['Writing', '#5a8cff'],
  ['General', '#28c8c8'],
  ['Research', '#ebcd50'],
  ['Simple', '#969696'],
  ['Computer Use', '#78d278'],
])

type Paths = { sessions: string; rollouts: string; isWindows: boolean }
type Launch = { session: string; model: string; effort: string; serviceTier: string | null }
type Run = { work: string; attempts: string[]; pid: number; startedAt: number; launch: Launch }
type TokenUsage = { tokens: number; risenAt: number | null }

const index = { session: '', lines: 0, finished: new Set<string>() }
const sessionOfLog = new Map<string, string>()
const rolloutOfSession = new Map<string, string>()
const tokensOfRollout = new Map<string, TokenUsage & { size: number }>()

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const paths = await pathsOf($)
    let refreshing = false
    const tick = async (): Promise<void> => {
      if (refreshing) {
        return
      }
      refreshing = true
      try {
        await refresh($, paths)
      } finally {
        refreshing = false
      }
    }
    $.clock.every(REFRESH_MS, tick)
    $.clock.after(1, tick)

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name === 'worker') {
      const chosen = e.command.args.trim().split(/\s+/).join(' ') || 'codex'
      await update($, column, () => chosen, { lasts: 'transcript' })
    }

    return next(e)
  })

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const chosen = await read($, column)
    const [worker = '-', ...words] = (chosen ?? '-').split(' ')
    const color = worker.startsWith('codex')
      ? '#5fafff'
      : worker.startsWith('claude')
        ? 'claude'
        : worker === 'none'
          ? '#808080'
          : undefined
    const elements = $.ui.resolve(e)
    const { Box, Text } = elements
    const Client = 'Client' in elements ? elements.Client : undefined

    return (
      <Box flexDirection="row" flexWrap="nowrap" justifyContent="flex-end" flexShrink={1}>
        <Box flexShrink={0}>{await next(e)}</Box>
        <Box flexDirection="row" flexWrap="nowrap" flexShrink={1} minWidth={0} height={1} overflow="hidden">
          <Box flexShrink={0}>
            <Text wrap="clip" maxLines={1}>
              {e.props.modes.length > 0 && <Text dimColor>{' · '}</Text>}
              {'worker: '}
              <Text color={color}>{worker}</Text>
            </Text>
          </Box>
          {words.map((word, index) => {
            const isTier = word === 'fast' || word === 'ultrafast'

            return (
              <Box key={`worker-word-${index}`} flexShrink={0} marginLeft={1}>
                {isTier && Client !== undefined ? (
                  <Client key={`worker-tier-${index}`} module="./rainbow.tsx" props={word} width={word.length} height={1} />
                ) : (
                  <Text wrap="clip" maxLines={1} weight={isTier ? 'bold' : undefined}>{word}</Text>
                )}
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const { at, rows } = await read($, workers)
    if (rows.length === 0 || e.props.hasSurvey) {
      return next(e)
    }
    const hidden = Math.max(0, rows.length - SHOWN_ROWS)
    const first = Math.min(await read($, top), hidden)
    const modelWidth = widest(rows.map(row => row.model))
    const effortWidth = widest(rows.map(row => row.effort))
    const tierWidth = widest(rows.map(row => row.tier === null ? '' : ` ${row.tier}`))
    const cells = rows.map(row => ({
      row,
      elapsed: elapsedText(at - row.startedAt),
      tokens: tokenText(row.tokens),
    }))
    const elapsedWidth = widest(cells.map(cell => cell.elapsed))
    const tokensWidth = widest(cells.map(cell => cell.tokens))
    const kindWidth = widest(rows.map(row => row.kind))
    const shown = cells.slice(first, first + SHOWN_ROWS)
    const { Box, Button, Text } = $.ui.resolve(e)
    const Client = e.surface === 'terminal' || e.surface === 'desktop' ? $.ui.resolve(e).Client : undefined

    return (
      <Box width={e.props.bodyColumns}>
        <Box flexDirection="column" flexGrow={1} flexShrink={1}>
          {shown.map(({ row, elapsed, tokens }, index) => {
            const mark =
              index === 0 && first > 0
                ? `▲${first}`
                : index === shown.length - 1 && first < hidden
                  ? `▼${hidden - first}`
                  : ''
            const { model, effort, tier, risenAt, kind, title } = row
            const showRainbow = tier !== null && Client !== undefined
            const tierLabel = tier === null ? '' : ` ${tier}`
            const effortPadding = effortWidth - effort.length
            const labelGap = ' '.repeat(tierWidth - tierLabel.length + (tier === null ? effortPadding : 0) + 2)
            const rose = risenAt !== null && at - risenAt <= RISE_MS

            return (
              <Box key={row.work}>
                <Box mono flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
                  <Box flexShrink={0} marginRight={2}>
                    <Text wrap="clip" maxLines={1}>{elapsed.padStart(elapsedWidth)}</Text>
                  </Box>
                  <Box flexShrink={0} marginRight={showRainbow ? effortPadding + 1 : 0}>
                    <Text wrap="clip" maxLines={1}>
                      <Text color={MODEL_COLORS.get(model)}>{model.padEnd(modelWidth)}</Text>
                      {' '}
                      <Text color={EFFORT_COLORS.get(effort)} weight={effort === 'max' ? 'bold' : undefined}>
                        {effort}
                      </Text>
                      {tier !== null && !showRainbow && (
                        <Text weight="bold">{' '.repeat(effortPadding)}{tierLabel}</Text>
                      )}
                    </Text>
                  </Box>
                  {showRainbow && (
                    <Client key={row.work} module="./rainbow.tsx" props={tier} width={tier.length} height={1} />
                  )}
                  <Box flexGrow={1} flexShrink={1} minWidth={0}>
                    <Text wrap="truncate-end" maxLines={1}>
                      {`${labelGap}${tokens.padStart(tokensWidth)}`}
                      {rose ? <Text color="#ff4646">↑</Text> : ' '}
                      {'  '}
                      <Text color={KIND_COLORS.get(kind)}>{kind.padEnd(kindWidth)}</Text>
                      {`  ${title}`}
                    </Text>
                  </Box>
                </Box>
                {mark !== '' && <Text dimColor>{` ${mark}`}</Text>}
              </Box>
            )
          })}
        </Box>
        {hidden > 0 && <Button label="↕" onPress={() => {}} />}
      </Box>
    )
  })

  on('ui.key', { component: 'AbovePrompt', key: 'up' }, async ($, e, next) => {
    return (await scroll($, -1)) ? {} : next(e)
  })

  on('ui.key', { component: 'AbovePrompt', key: 'down' }, async ($, e, next) => {
    return (await scroll($, 1)) ? {} : next(e)
  })
}

async function scroll($: EngineInterface, step: number): Promise<boolean> {
  const { rows } = await read($, workers)
  const hidden = rows.length - SHOWN_ROWS
  if (hidden <= 0) {
    return false
  }
  await update($, top, first => Math.min(Math.max(0, Math.min(first, hidden) + step), hidden))

  return true
}

async function pathsOf($: EngineInterface): Promise<Paths> {
  const isWindows = (await $.session.info()).platform === 'windows'
  const home = (isWindows ? await $.env.get('USERPROFILE') : await $.env.get('HOME')) ?? ''
  const repo = $.plugin.root.replace(/[\\/]\.claude[\\/]skills[\\/][^\\/]+[\\/]?$/, '')

  return { sessions: `${repo}/.temp_files/subcodex/.sessions`, rollouts: `${home}/.codex/sessions`, isWindows }
}

async function refresh($: EngineInterface, paths: Paths): Promise<void> {
  const at = await $.clock.now()
  const session = await $.session.id()
  const text = await readText($, `${paths.sessions}/${session}`)
  // An append may still be in progress when the index is read.
  const lines = text.slice(0, text.lastIndexOf('\n') + 1).split(/\r?\n/).filter(line => line !== '')
  const sameSession = index.session === session
  const finished = sameSession ? new Set(index.finished) : new Set<string>()
  // A finished work runs again only through a launch, and every launch lists it again.
  for (const work of lines.slice(sameSession ? index.lines : 0)) {
    finished.delete(work)
  }
  const works = [...new Set(lines)].filter(work => !finished.has(work))
  const runs = (await Promise.all(works.map(work => runOf($, work, session, finished)))).filter(run => run !== undefined)
  const live = runs.length > 0 ? await livePids($, paths.isWindows) : new Set<number>()
  if (live === undefined) {
    return
  }
  index.session = session
  index.lines = lines.length
  index.finished = finished
  const { rows: before } = await read($, workers)
  const rows: WorkerRow[] = []
  for (const run of runs) {
    if (!live.has(run.pid)) {
      finished.add(run.work)
      continue
    }
    const { tokens, risenAt } = await tokensOf($, paths, run, at)
    const meta = parseJson(await readText($, `${run.work}/meta.json`))
    const { model, effort, serviceTier } = run.launch
    rows.push({
      work: run.work,
      model: model.replace(/^gpt-[\d.]+-/, ''),
      effort,
      tier: serviceTier === 'priority' ? 'fast' : serviceTier === 'ultrafast' ? 'ultrafast' : null,
      startedAt: run.startedAt,
      tokens,
      risenAt,
      kind: textField(meta, 'kind'),
      title: textField(meta, 'title'),
    })
  }
  rows.sort((a, b) => a.startedAt - b.startedAt)
  if (rows.length > 0 || before.length > 0) {
    await update($, workers, () => ({ at, rows }))
  }
}

async function runOf($: EngineInterface, work: string, session: string, finished: Set<string>): Promise<Run | undefined> {
  const attempts = (await $.fs.list(work).catch(() => []))
    .filter(entry => entry.kind === 'dir' && ATTEMPT.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
  const first = attempts[0]
  const latest = attempts.at(-1)
  if (first === undefined || latest === undefined) {
    return undefined
  }
  const files = new Set((await $.fs.list(`${work}/${latest}`).catch(() => [])).map(entry => entry.name))
  if (files.has('exit_code')) {
    finished.add(work)

    return undefined
  }
  if (!files.has('pid')) {
    return undefined
  }
  const launch = parseLaunch(await readText($, `${work}/launch.json`))
  if (launch?.session !== session) {
    return undefined
  }
  const pid = Number.parseInt(await readText($, `${work}/${latest}/pid`), 10)
  const started = await $.fs.stat(`${work}/${first}/pid`).catch(() => undefined)

  return pid > 0 && started !== undefined ? { work, attempts, pid, startedAt: started.mtimeMs, launch } : undefined
}

async function livePids($: EngineInterface, isWindows: boolean): Promise<Set<number> | undefined> {
  const argv = isWindows ? ['tasklist', '/fo', 'csv', '/nh'] : ['ps', '-A', '-o', 'pid=']
  const result = await $.process.run(argv).catch(() => undefined)
  if (result?.exitCode !== 0) {
    return undefined
  }
  const pid = isWindows ? /^"[^"]*","(\d+)"/gm : /^\s*(\d+)\s*$/gm

  return new Set(Array.from(result.stdout.matchAll(pid), match => Number(match[1])))
}

async function tokensOf($: EngineInterface, paths: Paths, run: Run, at: number): Promise<TokenUsage> {
  let tokens = 0
  let risenAt: number | null = null
  for (const id of await sessionsOf($, run)) {
    const rollout = await rolloutOf($, paths.rollouts, id, run.startedAt, at)
    const usage = rollout === undefined ? undefined : await rolloutTokens($, rollout)
    if (usage !== undefined) {
      tokens += usage.tokens
      if (usage.risenAt !== null) {
        risenAt = Math.max(risenAt ?? usage.risenAt, usage.risenAt)
      }
    }
  }

  return { tokens, risenAt }
}

async function sessionsOf($: EngineInterface, run: Run): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const attempt of run.attempts) {
    const log = `${run.work}/${attempt}/stderr.log`
    let id = sessionOfLog.get(log)
    if (id === undefined) {
      id = SESSION_LINE.exec(await $.fs.read(log, { length: 4096 }).catch(() => ''))?.[1]
      if (id !== undefined) {
        sessionOfLog.set(log, id)
      }
    }
    if (id !== undefined) {
      ids.add(id)
    }
  }

  return ids
}

async function rolloutOf(
  $: EngineInterface,
  root: string,
  id: string,
  from: number,
  to: number,
): Promise<string | undefined> {
  const known = rolloutOfSession.get(id)
  if (known !== undefined) {
    return known
  }
  // Codex files a rollout under the local date its session started, a day off the UTC date at most.
  const firstDay = (Math.floor(from / DAY_MS) - 1) * DAY_MS
  const lastDay = (Math.floor(to / DAY_MS) + 1) * DAY_MS
  for (let day = firstDay; day <= lastDay; day += DAY_MS) {
    const date = new Date(day)
    const folder = `${root}/${date.getUTCFullYear()}/${twoDigits(date.getUTCMonth() + 1)}/${twoDigits(date.getUTCDate())}`
    const name = (await $.fs.list(folder).catch(() => [])).find(entry => entry.name.endsWith(`-${id}.jsonl`))?.name
    if (name !== undefined) {
      rolloutOfSession.set(id, `${folder}/${name}`)

      return `${folder}/${name}`
    }
  }

  return undefined
}

async function rolloutTokens($: EngineInterface, rollout: string): Promise<TokenUsage | undefined> {
  const known = tokensOfRollout.get(rollout)
  try {
    const { size } = await $.fs.stat(rollout)
    if (known?.size === size) {
      return known
    }
    for (const length of TAIL_BYTES) {
      const offset = Math.max(0, size - length)
      const usage = lastUsage(await $.fs.read(rollout, { offset, length: size - offset }))
      if (usage !== undefined) {
        tokensOfRollout.set(rollout, { size, ...usage })

        return usage
      }
      if (offset === 0) {
        break
      }
    }
  } catch {
    return undefined
  }

  return known
}

function lastUsage(text: string): TokenUsage | undefined {
  let end = text.length
  while (end > 0) {
    const at = text.lastIndexOf(TOKEN_COUNT, end - 1)
    if (at < 0) {
      return undefined
    }
    const start = text.lastIndexOf('\n', at) + 1
    const stop = text.indexOf('\n', at)
    const usage = usageOf(parseJson(text.slice(start, stop < 0 ? text.length : stop)))
    if (usage !== undefined) {
      return usage
    }
    end = start
  }

  return undefined
}

function usageOf(entry: unknown): TokenUsage | undefined {
  if (!isRecord(entry) || !isRecord(entry.payload) || entry.payload.type !== 'token_count') {
    return undefined
  }
  const { info } = entry.payload
  const usage = isRecord(info) ? info.total_token_usage : undefined
  if (!isRecord(usage)) {
    return undefined
  }
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = usage
  if (typeof input !== 'number' || typeof cached !== 'number' || typeof output !== 'number') {
    return undefined
  }
  const timestamp = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN

  return { tokens: input - cached + output, risenAt: Number.isNaN(timestamp) ? null : timestamp }
}

function parseLaunch(text: string): Launch | undefined {
  const value = parseJson(text)
  if (!isRecord(value)) {
    return undefined
  }
  const { session, model, effort, service_tier: serviceTier } = value
  if (typeof session !== 'string' || typeof model !== 'string' || typeof effort !== 'string') {
    return undefined
  }

  return { session, model, effort, serviceTier: typeof serviceTier === 'string' ? serviceTier : null }
}

function textField(value: unknown, key: 'kind' | 'title'): string {
  const field = isRecord(value) ? value[key] : undefined
  const text = typeof field === 'string' ? field.replace(/\s+/g, ' ').trim() : ''

  return text === '' ? '-' : text
}

function elapsedText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))

  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2)}m`
}

function tokenText(count: number): string {
  if (count < 1000) {
    return String(count)
  }
  const [value, unit] = Math.round(count / 1e3) < 1000 ? [count / 1e3, 'K'] : [count / 1e6, 'M']

  return value < 9.95 ? `${value.toFixed(1)}${unit}` : `${Math.round(value)}${unit}`
}

function widest(texts: string[]): number {
  return Math.max(...texts.map(text => text.length))
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0')
}

function readText($: EngineInterface, path: string): Promise<string> {
  return $.fs.read(path).catch(() => '')
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
