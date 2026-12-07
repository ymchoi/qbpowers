import type {
  AgentInfo, AgentSpawnResult, Color, CommandRunResult, Elements, EngineInterface, PaneOpenArgs, Register, RenderElement, RenderInput, SessionSendResult,
  TurnStepChunk, TurnStepInput, TurnStepResult, TurnStepThinkingChunk,
} from 'claude-code'
import type { TurnState } from '../relay/api'
import type { Column, Kind, PromptText, Selection, Setting, TurnLease, Worker } from '../types/index.d.ts'
import { refreshMessages, registerMessages, selectWorker, updateMessages } from './messages'
import {
  claudeRise, displayModel, EFFORT_COLORS, ELAPSED_COLUMNS, KIND_COLORS, MODEL_COLORS, RISE_MS, RUNNER_COLORS, speedWord, TOKEN_COLUMNS,
  tokenText, workerElapsed,
} from './appearance'
import { promptTexts, relayInput } from './conversation'
import { rainbowLetters } from './rainbow'
import {
  claimCodexStart, errorText, findRelay, readTurn, relayAnnounced, releaseSlot, RelayHttpError,
  RelayUnavailable, startTurn, steerTurn, stopTurn, takeSlot,
} from './relay-client'
import {
  GEMINI_PLATFORM_DENIAL, assign, COMPUTER_DENIAL, kindOf, KINDS, NONE_DENIAL, OFF_DENIAL, parseWorkerPrompt, resumedAssignment,
  ROUTE_KINDS, RUNNER_NAMES, spawnPrompt, supportsGemini, TIERS, WORKER_PROMPT,
} from './routing'
import {
  isActive, isCodexColumn, isOn, isSetting, isSpeed, OFF, parseSelection, selectedText, settingRunner, SETTING_GROUPS,
  SETTINGS, SPEEDS, transitionNote, USAGE,
} from './settings'
import { IDLE_RUN, keepWorker, workerRecord } from './workers'

const SELECTION = { plugin: 'cldex', key: 'selection' } as const
const WAS_ENABLED = { plugin: 'cldex', key: 'wasEnabled' } as const
const RULES_HASH = { plugin: 'cldex', key: 'rulesHash' } as const
const PENDING_ACTIVATION = { plugin: 'cldex', key: 'pendingActivation' } as const
const ORIGINAL_LIMIT = { plugin: 'cldex', key: 'originalLimit' } as const
const COMPUTER_SPAWN = { plugin: 'cldex', key: 'computerSpawn' } as const
const FOCUSED_SETTING = { plugin: 'cldex', key: 'focusedSetting' } as const
const LAST_SETTING = 'last-setting'
const LAST_SPEED = 'last-speed'
const SETTING_PICK = 'cldex-setting'
const SPEED_PICK = 'cldex-speed'
const SETTING_TITLE = '설정'
const SPEED_TITLE = '속도'
const VIEW_MESSAGE_TOAST = { place: 'bar', key: 'cldex-worker-message' } as const
const STOPPED_WORKER_MESSAGE = '워커가 중지되었거나 종료되어 메시지를 보내지 못했습니다.'
const BAND_REFUSALS: Record<Refused['refused'], string> = {
  runner: 'cldex 설정이 다른 러너로 바뀌어 메시지를 보내지 않았습니다.',
  off: 'cldex가 꺼져 있어 메시지를 보내지 않았습니다.',
  none: 'cldex 설정이 none이라 메시지를 보내지 않았습니다.',
  'computer-use': '다른 Computer Use 워커가 실행 중이라 메시지를 보내지 않았습니다.',
}
const DEFAULT_SETTING = SETTING_GROUPS[0][0]
const CURRENT_MARK = '● 현재'
const SETTING_MESSAGES = {
  none: '워커와 서브에이전트를 띄우지 않고 직접 합니다.',
  off: 'cldex를 끕니다.',
}
const FRAME_COLOR = '#756b60'
const FRAME_PADDING = 1
const FRAME_COLUMNS = 2 * (1 + FRAME_PADDING)
const FRAME_ROWS = 2
const TITLE_ROWS = 2
const SETTING_GROUP_GAPS = SETTING_GROUPS.length - 1
const SETTING_PANE_ROWS = TITLE_ROWS + SETTINGS.length + SETTING_GROUP_GAPS + 1 + ROUTE_KINDS.length + FRAME_ROWS
const SETTING_LIST_COLUMNS = Math.max(...SETTINGS.map(setting => setting.length)) + 1 + pickerColumns(CURRENT_MARK)
const ASSIGNMENT_COLUMNS = FRAME_COLUMNS + Math.max(...['macos', 'windows'].flatMap(platform =>
  SETTINGS.filter(isOn).flatMap(setting => assignmentRows(setting, platform).map(previewLineColumns)),
))
const SETTING_COLUMN_GAP = 3
const SETTING_PANE_COLUMNS = SETTING_LIST_COLUMNS + SETTING_COLUMN_GAP + ASSIGNMENT_COLUMNS
type SpawnAssignment = { result: AgentSpawnResult; worker?: Worker }
type Refused = { refused: 'none' | 'off' | 'runner' | 'computer-use'; deny: string }
type RulesText = { text: string; hash: string; changed: boolean }
type PreviewWord = { text: string; gap: number; color?: Color; weight?: 'bold' }

export const register: Register = on => {
  registerMessages(on)
  const registrations: (() => Promise<void>)[] = []
  const assigning = new Set<Promise<SpawnAssignment>>()
  let rulesPrompts = 0

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'cldex', description: 'Set how cldex routes workers', argumentHint: '[setting] [speed]', immediate: true,
    })
    const { value: selection = OFF } = await $.state.get(SELECTION)
    await configure($, selection, registrations)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume' || e.reason === 'unload') await configure($, OFF, registrations)
    return next(e)
  })

  on('state.set', { plugin: 'cldex', key: 'selection' }, async ($, e, next) => {
    const result = await next(e)
    if (result.value?.isSet) await configure($, e.value, registrations)
    return result
  })

  on('state.set', { plugin: 'cldex', key: 'relay' }, async (_, e, next) => {
    const result = await next(e)
    if (result.value?.isSet) relayAnnounced(e.value)
    return result
  })

  on('command.run', { command: 'cldex' }, async ($, e) => {
    if (e.args.trim()) {
      const selection = parseSelection(e.args)
      if (!selection) return { text: USAGE, isTextDisplayOnly: true }
      await $.store.set(LAST_SETTING, selection.setting)
      if (isCodexColumn(selection.setting)) await $.store.set(LAST_SPEED, selection.speed)
      return applySelection($, selection)
    }
    const last = await $.store.get(LAST_SETTING)
    await $.state.set(FOCUSED_SETTING, isSetting(last) ? last : DEFAULT_SETTING)
    const setting = await pick($, {
      id: SETTING_PICK, title: SETTING_TITLE, rows: SETTING_PANE_ROWS, columns: SETTING_PANE_COLUMNS,
      placement: e.presentation.isFullscreen ? undefined : 'full',
    })
    if (!isSetting(setting)) return {}
    await $.store.set(LAST_SETTING, setting)
    if (!isCodexColumn(setting)) return applySelection($, { setting, speed: 'normal' })

    const speed = await pick($, { id: SPEED_PICK, title: SPEED_TITLE, rows: TITLE_ROWS + SPEEDS.length })
    if (!isSpeed(speed)) return {}
    await $.store.set(LAST_SPEED, speed)
    return applySelection($, { setting, speed })
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || !['composer', 'bridge', 'sdk'].includes(e.origin.kind)) return next(e)
    const { value: selection = OFF } = await $.state.get(SELECTION)
    if (!isOn(selection.setting) || (await $.state.get(PENDING_ACTIVATION)).value) return next(e)
    const rules = await readRules($)
    if (!rules) return next(e)
    rulesPrompts++
    try {
      const result = await next({ ...e, context: [...(e.context ?? []), rules.text] })
      if (result.context?.includes(rules.text)) {
        await $.state.set(RULES_HASH, rules.hash, { lasts: 'transcript' })
        if (rules.changed) $.ui.toast('cldex 규칙 글을 갱신했습니다.')
      }
      return result
    } finally {
      rulesPrompts--
    }
  })

  on('session.append', { door: ['prompt', 'command'], message: { type: 'user', role: 'user' } }, async ($, e, next) => {
    if (!e.agentId) {
      await appendPendingActivation($)
    } else if (e.door === 'prompt') {
      const prompts = promptTexts(e.message.content)
      const { value: worker } = await $.state.get({ plugin: 'cldex', key: 'worker', id: e.agentId })
      if (prompts.length && worker && worker.assignment.runner !== 'claude') {
        const ref = { plugin: 'cldex', key: 'pendingPrompts', id: e.agentId } as const
        for (;;) {
          const { value: pending = [], version } = await $.state.get(ref)
          if ((await $.state.set(ref, [...pending, ...prompts].slice(-64), { ifVersion: version })).isSet) break
        }
      }
    }
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (!e.agentId && e.trigger !== 'precompute' && result.skip === undefined) {
      await $.state.set(RULES_HASH, null, { lasts: 'transcript' })
    }
    return result
  })

  on('agent.spawn', async ($, e, next) => {
    const { value: selection = OFF } = await $.state.get(SELECTION)
    if (selection.setting === 'none') return { deny: NONE_DENIAL }
    if (e.fork || e.workflow) return next(e)
    const kind = kindOf(e.subagentType)
    const resumeId = e.resume?.agentId
    if (resumeId) {
      return spawnResult(await resumeGate($, resumeId, kind, selection, () => next(e), { deny: GEMINI_PLATFORM_DENIAL }))
    }
    if (!kind || !isActive(selection)) return next(e)

    return spawnResult(await oneComputerUse($, kind, undefined, () => {
      const pending = (async (): Promise<SpawnAssignment> => {
        const { platform } = await $.session.info()
        const assignment = assign(selection, kind, platform)
        if (assignment.runner === 'gemini' && !supportsGemini(platform)) return { result: { deny: GEMINI_PLATFORM_DENIAL } }
        const options = parseWorkerPrompt(e.prompt, platform)
        if ('deny' in options) return { result: options }
        const result = await next({
          ...e, prompt: spawnPrompt(assignment, options),
          model: assignment.runner === 'claude' ? assignment.model : 'haiku',
          ...(assignment.runner === 'claude' && options.cwd !== null ? { cwd: options.cwd } : {}),
        })
        const id = result.agentId
        if (!id) return { result }
        const cwd = options.cwd ?? (await $.agent.list()).find(agent => agent.id === id)?.cwd ?? e.cwd ?? await $.session.cwd()
        const worker: Worker = {
          assignment, kind, title: e.description, cwd, outputSchema: options.outputSchema,
          conversationId: null,
        }
        return await keepWorker($, id, worker) ? { result, worker } : { result }
      })()
      return trackAssignment(assigning, pending)
    }))
  }).catch(async ($, e, next) => {
    if (next.called) return next(e)
    const { value } = await $.state.get(SELECTION)
    if (value?.setting === 'none') return { deny: NONE_DENIAL }
    return kindOf(e.subagentType) ? { deny: `cldex could not assign this worker: ${next.error.message ?? next.error.kind}` } : next(e)
  })

  on('turn.start', async ($, e, next) => {
    const id = e.agentId
    if (id && e.text.trim()) {
      const { value: worker } = await $.state.get({ plugin: 'cldex', key: 'worker', id })
      if (worker && worker.assignment.runner !== 'claude') {
        await $.state.set({ plugin: 'cldex', key: 'wakeText', id }, { turnId: e.turnId, text: e.text, prompts: [] })
      }
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const id = e.agentId
    if (!id) {
      if (rulesPrompts === 0) await appendRulesIfNeeded($)
      return yield* next(e)
    }
    const ref = { plugin: 'cldex', key: 'worker', id } as const
    let { value: kept } = await $.state.get(ref)
    if (!kept) {
      if (!await isCldexAgent($, id)) return yield* next(e)
      if (assigning.size) {
        for (const pending of await Promise.allSettled(assigning)) {
          if (pending.status === 'fulfilled' && pending.value.result.agentId === id) {
            kept = pending.value.worker
            break
          }
        }
      }
      if (!kept) return yield* answer(e, failureText('the worker record is no longer kept. Start a new worker for this work'))
    }
    const worker = workerRecord(kept)
    const { assignment } = worker
    const runRef = { plugin: 'cldex', key: 'workerRun', id } as const
    let { value: run = IDLE_RUN } = await $.state.get(runRef)
    async function* showWaiting(text: string): AsyncGenerator<TurnStepThinkingChunk, void> {
      if (next.signal.aborted) return
      if (run.progress !== text) {
        run = { ...run, progress: text }
        await $.state.set(runRef, run)
      }
      yield progressChunk(text)
    }
    let lease: TurnLease | undefined
    try {
      if (e.index === 0) {
        const relay = await findRelay($, next.signal)
        if (next.signal.aborted) return yield* answer(e, '')
        lease = { turnId: e.turnId, relay, phase: 'slot' }
        await $.state.set({ plugin: 'cldex', key: 'lease', id }, lease)
        run = { ...run, waiting: true, progress: null }
        await $.state.set(runRef, run)
        yield* takeSlot($, relay, id, next.signal, showWaiting)
        if (next.signal.aborted) return yield* answer(e, '')
      } else {
        lease = (await $.state.get({ plugin: 'cldex', key: 'lease', id })).value ?? undefined
      }
      if (assignment.runner === 'claude') {
        if (e.index === 0) {
          await $.state.set(runRef, { ...run, waiting: false, progress: null, startedAt: await $.clock.now() })
        }
        return yield* next({ ...e, model: assignment.model, effort: assignment.effort })
      }
      if (!lease) throw new Error('the worker has no relay turn')
      if (run.progress !== null) {
        run = { ...run, progress: null }
        await $.state.set(runRef, run)
      }
      const messages = await $.session.messages({ as: 'api', agentId: id })
      const wakeRef = { plugin: 'cldex', key: 'wakeText', id } as const
      const { value: wake, version } = await $.state.get(wakeRef)
      const current = wake?.turnId === e.turnId ? wake : undefined
      const pending = await takePendingPrompts($, id)
      const prompts = [...(current?.prompts ?? []), ...pending]
      if (current && pending.length) await $.state.set(wakeRef, { ...current, prompts }, { ifVersion: version })
      let { conversationId } = worker
      const input = relayInput(messages, conversationId, current?.text, prompts)
      if (!input.trim()) throw new Error('the worker has no new task text')
      const startedAt = assignment.runner === 'codex' && conversationId === null
        ? yield* claimCodexStart($, lease.relay, next.signal, showWaiting)
        : await $.clock.now()
      run = { ...run, waiting: false, progress: null, startedAt }
      await $.state.set(runRef, run)
      lease = { ...lease, phase: assignment.runner }
      await $.state.set({ plugin: 'cldex', key: 'lease', id }, lease)
      const selection: Selection = (await $.state.get(SELECTION)).value ?? OFF
      const tier = assignment.runner === 'codex' && isCodexColumn(selection.setting) ? TIERS[selection.speed] : assignment.tier
      if (next.signal.aborted) return yield* answer(e, '')
      const started = await startTurn($, lease.relay, {
        id, input, cwd: worker.cwd, conversationId, outputSchema: worker.outputSchema, runner: assignment.runner,
        model: assignment.model, effort: assignment.effort, tier,
        computerUse: worker.kind === 'computer-use',
      })
      if ('kind' in started) return yield* answer(e, failureText(started.error, started.kind === 'app_server_exit'))
      if (assignment.runner === 'codex' && (conversationId !== started.conversationId || assignment.tier !== started.tier)) {
        await $.state.set(ref, {
          ...worker, assignment: { ...assignment, tier: started.tier }, conversationId: started.conversationId,
        }, { lasts: 'transcript' })
      }
      if (next.signal.aborted) {
        const stopped = await stopTurn($, lease.relay, id)
        await rememberGeminiConversation($, id, stopped.conversationId)
        refreshMessages($, id)
        return yield* answer(e, '')
      }
      while (!next.signal.aborted) {
        const result = await readTurn($, lease.relay, id)
        if (result.conversationId && conversationId !== result.conversationId) {
          conversationId = result.conversationId
          await rememberGeminiConversation($, id, conversationId)
        }
        const done = result.state === 'done'
        const tokens = Math.max(run.tokens, result.tokens)
        const risenAt = result.risenAt ?? run.risenAt
        const sampled = assignment.runner === 'gemini' ? tokens : result.tokens
        const progress = done || next.signal.aborted ? null : `${RUNNER_NAMES[assignment.runner]} is running (${sampled} tokens so far).`
        updateMessages($, id, lease.relay, result)
        if (tokens !== run.tokens || risenAt !== run.risenAt || progress !== run.progress) {
          run = { ...run, tokens, risenAt, progress }
          await $.state.set(runRef, run)
        }
        if (result.state === 'done') return yield* answer(e, turnAnswer(result))
        if (progress !== null && !next.signal.aborted) yield progressChunk(progress)
      }
      return yield* answer(e, '')
    } catch (error) {
      if (next.signal.aborted) return yield* answer(e, '')
      if (lease) await finishLease($, id, e.turnId, !(error instanceof RelayHttpError && error.status === 409))
      return yield* answer(e, failureText(errorText(error), error instanceof RelayUnavailable))
    }
  }).catch(async function* ($, e, next) {
    const id = e.agentId
    if (!id || !await isCldexAgent($, id)) return yield* next(e)
    return yield* answer(e, failureText(next.error.message ?? next.error.kind))
  })

  on('turn.complete', async ($, e, next) => {
    const id = e.agentId
    if (!id) return next(e)
    const wake = { plugin: 'cldex', key: 'wakeText', id } as const
    const { value, version } = await $.state.get(wake)
    if (value?.turnId === e.turnId) await $.state.set(wake, null, { ifVersion: version })
    await finishLease($, id, e.turnId, e.isAborted)
    if (e.isAborted) refreshMessages($, id)
    await recordClaudeTokens($, id)
    return next(e)
  })

  on('session.send', async ($, e, next) => {
    if (!e.agentId && e.origin.kind === 'plugin' && e.origin.name === 'cldex') return next(e)
    const agents = await $.agent.list()
    const named = agents.filter(agent => agent.name === e.to || agent.teammateId === e.to)
    const target = agents.find(agent => agent.id === e.to) ?? (named.length === 1 ? named[0] : undefined)
    if (!target) return next(e)
    const result = await routeWorkerMessage($, target.id, e.text, () => next(e))
    return result.isDelivered ? { isDelivered: true } : result
  }).catch((_, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt', surface: 'terminal' }, async ($, e, next) => {
    const agentId = e.props.view.agentId
    const worker = await selectWorker($, agentId)
    if (!agentId || e.props.hasSurvey) return next(e)
    if (worker?.assignment.runner !== 'codex' || !await messageableAgent($, agentId)) return next(e)
    const { Input } = $.ui.resolve(e)
    return <Input key={agentId} label="Codex" placeholder="워커에게 메시지 보내기" submitLabel="보내기"
      onSubmit={text => sendFromWorkerView($, agentId, text)} />
  })

  on('ui.focus', { component: 'Pane', requestId: SETTING_PICK }, async ($, e, next) => {
    const result = await next(e)
    if (!result.deny && isSetting(e.element)) await $.state.set(FOCUSED_SETTING, e.element)
    return result
  })

  on('ui.render', { component: 'Pane', requestId: SETTING_PICK }, async ($, e) => {
    const { value: setting = DEFAULT_SETTING } = await $.state.get(FOCUSED_SETTING)
    const { value: selection = OFF } = await $.state.get(SELECTION)
    const { Box, Button, Text } = $.ui.resolve(e)
    const { bodyColumns, placement, scroll: { bodyRows } } = e.props
    const previewColumns = Math.min(bodyColumns, ASSIGNMENT_COLUMNS)
    const sideBySide = SETTING_LIST_COLUMNS + SETTING_COLUMN_GAP + previewColumns <= bodyColumns
    const showTitle = placement !== 'full'
    const platform = isOn(setting) && settingRunner(setting) === 'claude' ? (await $.session.info()).platform : undefined
    const lines = previewLines(setting, platform, previewColumns - FRAME_COLUMNS)
    const listRows = SETTINGS.length + SETTING_GROUP_GAPS + (showTitle ? TITLE_ROWS : 0)
    const preferredRows = sideBySide ? listRows : listRows + 1 + lines.length + FRAME_ROWS
    const gapsToDrop = Math.max(0, preferredRows - bodyRows)
    const titleGapRows = Number(showTitle)
    const stackGap = Number(gapsToDrop <= titleGapRows + SETTING_GROUP_GAPS)
    return (
      <Box flexDirection={sideBySide ? 'row' : 'column'} gap={sideBySide ? SETTING_COLUMN_GAP : stackGap}>
        <Box flexDirection="column" flexShrink={0} width={sideBySide ? SETTING_LIST_COLUMNS : undefined}>
          {showTitle && <Box marginBottom={Number(gapsToDrop === 0)}>{pickerTitle(Text, SETTING_TITLE)}</Box>}
          {SETTING_GROUPS.map((group, index) => (
            <Box flexDirection="column" marginTop={Number(index > 0 && index + titleGapRows > gapsToDrop)}>
              {group.map(value => {
                const prefix = isOn(value) ? settingRunner(value) : undefined
                return (
                  <Box flexDirection="row" gap={1}>
                    <Button key={value} label={value} plain dimColor={prefix === undefined}
                      autoFocus={setting === value ? true : undefined}
                      onPress={() => $.ui.close({ id: SETTING_PICK, value })}
                    >
                      {prefix === undefined ? value : (
                        <Text>
                          <Text color={prefix === 'claude' ? '#d77758' : RUNNER_COLORS[prefix]}>{prefix}</Text>
                          {value.slice(prefix.length)}
                        </Text>
                      )}
                    </Button>
                    {selection.setting === value && <Text color="#b5cd9e">{CURRENT_MARK}</Text>}
                  </Box>
                )
              })}
            </Box>
          ))}
        </Box>
        <Box width={previewColumns} alignSelf="flex-start" flexDirection="column" mono>
          <Box flexDirection="column" borderStyle="round" borderColor={FRAME_COLOR} paddingX={FRAME_PADDING}>
            {lines.map(line => (
              <Text wrap="clip" maxLines={1}>
                {line.map(({ text, gap, color, weight }) => [
                  ' '.repeat(gap),
                  color ? <Text color={color} weight={weight}>{text}</Text> : text,
                ])}
              </Text>
            ))}
          </Box>
          <Box position="absolute" top={0} left={1} right={1}>
            <Text wrap="clip" maxLines={1}>{` ${setting} `}</Text>
          </Box>
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: SPEED_PICK }, async ($, e) => {
    const last = await $.store.get(LAST_SPEED)
    const focused = isSpeed(last) ? last : SPEEDS[0]
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {e.props.placement !== 'full' && <Box marginBottom={1}>{pickerTitle(Text, SPEED_TITLE)}</Box>}
        {SPEEDS.map(value => (
          <Button key={value} label={value} plain autoFocus={focused === value ? true : undefined}
            onPress={() => $.ui.close({ id: SPEED_PICK, value })}
          >
            {value === 'normal' ? value : rainbowLetters(value, 0).map(({ letter, color }) => (
              <Text color={color} weight="bold">{letter}</Text>
            ))}
          </Button>
        ))}
      </Box>
    )
  })

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const { value: selection = OFF } = await $.state.get(SELECTION)
    if (selection.setting === 'off') return next(e)
    const { setting, speed } = selection
    const color = setting === 'none' ? '#808080' : RUNNER_COLORS[settingRunner(setting)]
    const { Box, Text, Client } = $.ui.resolve(e as RenderInput<'SessionMode', 'terminal' | 'desktop'>)
    return (
      <Box flexDirection="row" flexWrap="nowrap" justifyContent="flex-end" flexShrink={1}>
        <Box flexShrink={0}>{await next(e)}</Box>
        <Box flexDirection="row" flexWrap="nowrap" flexShrink={1} minWidth={0} height={1} overflow="hidden">
          <Box flexShrink={0}>
            <Text wrap="clip" maxLines={1}>
              {e.props.modes.length > 0 && <Text dimColor>{' · '}</Text>}
              {'cldex: '}
              <Text color={color}>{setting}</Text>
            </Text>
          </Box>
          {speed !== 'normal' && (
            <Box flexShrink={0} marginLeft={1}>
              <Client key={speed} module="./rainbow.tsx" props={speed} width={speed.length} height={1} />
            </Box>
          )}
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    const { value: run } = await $.state.get({ plugin: 'cldex', key: 'workerRun', id: e.requestId })
    if (!run?.progress) return next(e)
    const { Text } = $.ui.resolve(e)
    return <Text dimColor>{run.progress}</Text>
  })

  on('ui.render', { component: 'AgentRow' }, async ($, e, next) => {
    const { id, rowIds, tokenCount, tokenSamples } = e.props
    const { value: worker } = await $.state.get({ plugin: 'cldex', key: 'worker', id })
    if (!worker) return next(e)
    const workerReads = []
    for (const rowId of rowIds) {
      workerReads.push(rowId === id ? { value: worker } : $.state.get({ plugin: 'cldex', key: 'worker', id: rowId }))
    }
    const [listedWorkers, { value: run = IDLE_RUN }, now] = await Promise.all([
      Promise.all(workerReads),
      $.state.get({ plugin: 'cldex', key: 'workerRun', id }),
      $.clock.now(),
    ])
    const { kind, assignment } = worker
    const { effort, tier } = assignment
    const model = displayModel(assignment.model)
    const speed = speedWord(tier)
    const hasClaudeUsage = assignment.runner === 'claude' && !run.waiting
    const tokens = tokenText(hasClaudeUsage ? tokenCount : run.tokens)
    const risenAt = hasClaudeUsage ? claudeRise(tokenSamples, now, run.startedAt, run.risenAt) : run.risenAt
    const elapsed = workerElapsed(run, now)
    const widths = { model: 0, effort: 0, speed: 0, kind: 0 }
    for (const { value: listed } of listedWorkers) {
      if (!listed) continue
      const { model, effort, tier } = listed.assignment
      widths.model = Math.max(widths.model, displayModel(model).length)
      widths.effort = Math.max(widths.effort, effort.length)
      widths.speed = Math.max(widths.speed, speedWord(tier)?.length ?? 0)
      widths.kind = Math.max(widths.kind, KINDS[listed.kind].title.length)
    }
    const elements = $.ui.resolve(e)
    const { Box, Text } = elements
    const Client = 'Client' in elements ? elements.Client : undefined
    return (
      <Box mono flexDirection="row" flexWrap="nowrap" flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
        <Box width={ELAPSED_COLUMNS} justifyContent="flex-end" flexShrink={0} marginRight={2}>
          <Text wrap="clip" maxLines={1}>{elapsed}</Text>
        </Box>
        <Box width={widths.model} flexShrink={0} marginRight={1}>
          <Text color={MODEL_COLORS.get(model)}>{model}</Text>
        </Box>
        <Box width={widths.effort} flexShrink={0} marginRight={widths.speed ? 1 : 2}>
          <Text color={EFFORT_COLORS[effort]} weight={effort === 'max' ? 'bold' : undefined}>{effort}</Text>
        </Box>
        {widths.speed > 0 && (
          <Box width={widths.speed} flexShrink={0} marginRight={2}>
            {speed !== null && (Client === undefined ? <Text weight="bold">{speed}</Text> : (
              <Client key={id} module="./rainbow.tsx" props={speed} width={speed.length} height={1} />
            ))}
          </Box>
        )}
        <Box width={TOKEN_COLUMNS} justifyContent="flex-end" flexShrink={0} marginRight={2}>
          <Text wrap="clip" maxLines={1}>
            {tokens}
            {risenAt !== null && now - risenAt <= RISE_MS ? <Text color="#ff4646">↑</Text> : ' '}
          </Text>
        </Box>
        <Box width={widths.kind} flexShrink={0} marginRight={2}>
          <Text color={KIND_COLORS[kind]}>{KINDS[kind].title}</Text>
        </Box>
        <Box flexGrow={1} flexShrink={1} minWidth={0}>
          <Text wrap="truncate-end" maxLines={1}>{worker.title}</Text>
        </Box>
      </Box>
    )
  })
}

function pickerTitle(Text: Elements['terminal']['Text'], title: string): RenderElement {
  return <Text color="#1e1e1e" backgroundColor="#5fd7d7" weight="bold">{` cldex ${title} `}</Text>
}

function pickerColumns(text: string): number {
  return text.length + (text.match(/[가-힣]/g)?.length ?? 0)
}

function previewLines(setting: Setting, platform: string | undefined, columns: number): PreviewWord[][] {
  if (!isOn(setting)) {
    return wrapPreview(SETTING_MESSAGES[setting].split(' ').map(text => ({ text, gap: 1 })), columns)
  }
  return assignmentRows(setting, platform).flatMap(line => wrapPreview(line, columns))
}

function assignmentRows(setting: Column, platform: string | undefined): PreviewWord[][] {
  return ROUTE_KINDS.map(kind => {
    const { model, effort } = assign({ setting, speed: 'normal' }, kind, platform)
    const title = KINDS[kind].title
    const name = displayModel(model)
    return [
      { text: title, gap: 0, color: KIND_COLORS[kind] },
      { text: name, color: MODEL_COLORS.get(name), gap: 14 - title.length },
      { text: effort, color: EFFORT_COLORS[effort], weight: effort === 'max' ? 'bold' : undefined, gap: 1 },
    ]
  })
}

function wrapPreview(words: PreviewWord[], columns: number): PreviewWord[][] {
  const lines: PreviewWord[][] = []
  let line: PreviewWord[] = []
  let used = 0
  for (const word of words) {
    const width = pickerColumns(word.text)
    if (used > 0 && used + word.gap + width > columns) {
      lines.push(line)
      line = []
      used = 0
    }
    const gap = used > 0 ? word.gap : 0
    line.push({ ...word, gap })
    used += gap + width
  }
  return [...lines, line]
}

function previewLineColumns(line: PreviewWord[]): number {
  return line.reduce((width, word) => width + word.gap + pickerColumns(word.text), 0)
}

async function recordClaudeTokens($: EngineInterface, id: string): Promise<void> {
  const { value: worker } = await $.state.get({ plugin: 'cldex', key: 'worker', id })
  if (worker?.assignment.runner !== 'claude') return
  const ref = { plugin: 'cldex', key: 'workerRun', id } as const
  const { value: run } = await $.state.get(ref)
  if (!run || run.waiting) return
  const agent = (await $.agent.list()).find(agent => agent.id === id)
  if (!agent || agent.tokenCount === run.tokens) return
  const now = await $.clock.now()
  const risenAt = claudeRise(agent.tokenSamples, now, run.startedAt, run.risenAt)
  await $.state.set(ref, { ...run, tokens: agent.tokenCount, risenAt: risenAt ?? now })
}

function resumeGate<T>(
  $: EngineInterface, id: string, kind: Kind | undefined, selection: Selection, resume: () => Promise<T>,
  unsupportedGemini?: T,
): Promise<T | Refused> {
  return oneComputerUse($, kind, id, () => resumeWorker($, id, selection, resume, unsupportedGemini))
}

async function resumeWorker<T>(
  $: EngineInterface, id: string, selection: Selection, resume: () => Promise<T>,
  unsupportedGemini: T | undefined,
): Promise<T | Refused> {
  if (selection.setting === 'none') return { refused: 'none', deny: NONE_DENIAL }
  const ref = { plugin: 'cldex', key: 'worker', id } as const
  const { value: worker, version } = await $.state.get(ref)
  if (!worker) return resume()
  if (!isActive(selection)) return { refused: 'off', deny: OFF_DENIAL }
  const { assignment, kind } = worker
  const { platform } = await $.session.info()
  const resumed = resumedAssignment(kind, assignment, assign(selection, kind, platform))
  if ('deny' in resumed) return { refused: 'runner', deny: resumed.deny }
  if (unsupportedGemini !== undefined && resumed.runner === 'gemini' && !supportsGemini(platform)) return unsupportedGemini
  if (resumed.model !== assignment.model || resumed.effort !== assignment.effort) {
    await $.state.set(ref, { ...workerRecord(worker), assignment: resumed }, { ifVersion: version, lasts: 'transcript' })
  }
  return resume()
}

async function oneComputerUse<T>(
  $: EngineInterface, kind: Kind | undefined, resumeId: string | undefined, start: () => Promise<T>,
): Promise<T | Refused> {
  if (kind !== 'computer-use') return start()
  const lock = await $.state.get(COMPUTER_SPAWN)
  if (lock.value || !(await $.state.set(COMPUTER_SPAWN, true, { ifVersion: lock.version })).isSet) {
    return { refused: 'computer-use', deny: COMPUTER_DENIAL }
  }
  try {
    const agents = await $.agent.list()
    if (agents.some(agent => kindOf(agent.type) === kind && agent.id !== resumeId &&
      (agent.taskStatus === 'running' || agent.taskStatus === 'pending'))) {
      return { refused: 'computer-use', deny: COMPUTER_DENIAL }
    }
    return await start()
  } finally {
    await $.state.set(COMPUTER_SPAWN, false)
  }
}

function spawnResult(result: AgentSpawnResult | Refused): AgentSpawnResult {
  return 'refused' in result ? { deny: result.deny } : result
}

async function trackAssignment(
  pending: Set<Promise<SpawnAssignment>>, promise: Promise<SpawnAssignment>,
): Promise<AgentSpawnResult> {
  pending.add(promise)
  try {
    return (await promise).result
  } finally {
    pending.delete(promise)
  }
}

async function sendFromWorkerView($: EngineInterface, agentId: string, text: string): Promise<void> {
  if (!text.trim()) return
  try {
    if (!await messageableAgent($, agentId)) return $.ui.toast(STOPPED_WORKER_MESSAGE, VIEW_MESSAGE_TOAST)
    const result = await routeWorkerMessage($, agentId, text, () => sendFromBand($, agentId, text))
    if (!result.isDelivered) return $.ui.toast(result.reason, VIEW_MESSAGE_TOAST)
    $.ui.toast(result.channel === 'steer' ? '실행 중인 Codex 턴에 메시지를 전달했습니다.'
      : 'Claude Code로 보냈습니다. 유휴 워커를 깨우거나 다음 턴까지 대기합니다.', VIEW_MESSAGE_TOAST)
  } catch (error) {
    $.ui.toast(errorText(error), VIEW_MESSAGE_TOAST)
  }
}

async function sendFromBand($: EngineInterface, agentId: string, text: string): Promise<SessionSendResult> {
  const agent = await messageableAgent($, agentId)
  if (!agent) return { isDelivered: false, reason: STOPPED_WORKER_MESSAGE }
  const send = () => $.session.send({ to: { agentId }, text })
  if (agent.taskStatus === 'running' || agent.taskStatus === 'pending') return send()
  const { value: selection = OFF } = await $.state.get(SELECTION)
  const woken = await resumeGate($, agentId, kindOf(agent.type), selection, send)
  return 'refused' in woken ? { isDelivered: false, reason: BAND_REFUSALS[woken.refused] } : woken
}

type RoutedMessage = { isDelivered: true; channel: 'steer' | 'native' } | Extract<SessionSendResult, { isDelivered: false }>

async function routeWorkerMessage(
  $: EngineInterface, id: string, text: string, deliver: () => Promise<SessionSendResult>,
): Promise<RoutedMessage> {
  const lease = (await $.state.get({ plugin: 'cldex', key: 'lease', id }).catch(() => undefined))?.value
  if (lease?.phase === 'codex') {
    const steer = await steerTurn($, lease.relay, id, text)
    if (steer.status === 'accepted') return { isDelivered: true, channel: 'steer' }
    if (steer.status === 'uncertain') return { isDelivered: false, reason: steer.reason }
  }
  const result = await deliver()
  return result.isDelivered ? { isDelivered: true, channel: 'native' } : result
}

async function messageableAgent($: EngineInterface, id: string): Promise<AgentInfo | undefined> {
  return (await $.agent.list()).find(agent => agent.id === id && agent.taskStatus !== 'killed')
}

async function isCldexAgent($: EngineInterface, id: string): Promise<boolean> {
  return (await $.agent.list()).some(agent => agent.id === id && kindOf(agent.type) !== undefined)
}

async function takePendingPrompts($: EngineInterface, id: string): Promise<PromptText[]> {
  const ref = { plugin: 'cldex', key: 'pendingPrompts', id } as const
  for (;;) {
    const { value: prompts = [], version } = await $.state.get(ref)
    if (!prompts.length || (await $.state.set(ref, [], { ifVersion: version })).isSet) return prompts
  }
}

async function rememberGeminiConversation($: EngineInterface, id: string, conversationId: string | undefined): Promise<void> {
  if (!conversationId) return
  const ref = { plugin: 'cldex', key: 'worker', id } as const
  for (;;) {
    const { value: kept, version } = await $.state.get(ref)
    if (kept?.assignment.runner !== 'gemini') return
    const worker = workerRecord(kept)
    if (worker.conversationId !== null) return
    if ((await $.state.set(ref, { ...worker, conversationId }, { ifVersion: version, lasts: 'transcript' })).isSet) return
  }
}

async function finishLease($: EngineInterface, id: string, turnId: string, shouldStop: boolean): Promise<void> {
  const ref = { plugin: 'cldex', key: 'lease', id } as const
  const { value: lease, version } = await $.state.get(ref)
  if (lease?.turnId !== turnId) return
  if (shouldStop && lease.phase !== 'slot') {
    const stopped = await stopTurn($, lease.relay, id)
    await rememberGeminiConversation($, id, stopped.conversationId)
  }
  if (!(await $.state.set(ref, null, { ifVersion: version })).isSet) return
  const released = await releaseSlot($, lease.relay, id).catch((error: unknown) => {
    $.ui.log(`slot release failed: ${errorText(error)}`, { to: 'debug' })
  })
  await rememberGeminiConversation($, id, released?.conversationId)
  const runRef = { plugin: 'cldex', key: 'workerRun', id } as const
  const { value: run } = await $.state.get(runRef)
  if (run && (run.waiting || run.progress)) {
    await $.state.set(runRef, { ...run, waiting: false, progress: null })
  }
}

function failureText(message: string, canContinue = false, partial?: string | null): string {
  return [
    `[cldex] This worker failed and did not finish its task: ${message.replace(/[.]+$/, '')}.`,
    canContinue ? 'Send a message to this worker to continue it.' : '',
    partial ?? '',
  ].filter(Boolean).join('\n\n')
}

function turnAnswer(result: Extract<TurnState, { state: 'done' }>): string {
  if (result.status !== 'failed') return result.text ?? ''
  const { kind, message, resetsAt } = result.failure
  const reset = kind === 'usage_limit' && resetsAt !== null
    ? ` (resets at ${new Date(resetsAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' })})`
    : ''
  return failureText(message + reset, kind === 'app_server_exit', result.text)
}

function progressChunk(text: string): TurnStepThinkingChunk {
  return { kind: 'thinking', index: 0, text: text + '\n' }
}

function* answer(e: TurnStepInput, text: string): Generator<TurnStepChunk, TurnStepResult> {
  // Claude Code keeps the first chunk kind for an index. Index zero is reserved for progress.
  if (text !== '') yield { kind: 'text', index: 1, text }
  yield { kind: 'stop', stopReason: 'end_turn', usage: null }
  return { turnId: e.turnId, index: e.index, answer: text, toolUses: [], stopReason: 'end_turn', usage: null }
}

async function pick($: EngineInterface, pane: Pick<PaneOpenArgs, 'id' | 'title' | 'rows' | 'columns' | 'placement'>): Promise<unknown> {
  const result = await $.ui.open({ ...pane, focus: true, closeOnEscape: true, holdToasts: true, wait: true })
  return result.isPlaced ? result.value : undefined
}

async function applySelection($: EngineInterface, selection: Selection): Promise<CommandRunResult> {
  const { value: before = OFF } = await $.state.get(SELECTION)
  const { value: wasEnabled = false } = await $.state.get(WAS_ENABLED)
  const enabling = !isOn(before.setting) && isOn(selection.setting)
  const defer = enabling && (await $.session.info()).state?.status === 'busy'
  const rules = enabling && !defer ? await readRules($) : undefined
  if (defer) {
    await $.state.set(PENDING_ACTIVATION, { before: before.setting, wasEnabled }, { lasts: 'transcript' })
  }
  if (enabling && !wasEnabled) await $.state.set(WAS_ENABLED, true, { lasts: 'transcript' })
  await $.state.set(SELECTION, selection, { lasts: 'transcript' })
  if (!isOn(selection.setting) && (await $.state.get(PENDING_ACTIVATION)).value) {
    await $.state.set(PENDING_ACTIVATION, null)
  }
  if (!defer) {
    const note = transitionNote(before.setting, selection.setting, wasEnabled)
    if (note || rules) await appendNotes($, note ? [note] : [], rules)
  }
  return { text: selectedText(selection), isTextDisplayOnly: true }
}

async function configure(
  $: EngineInterface, { setting }: Selection, registrations: (() => Promise<void>)[],
): Promise<void> {
  const { value: original } = await $.state.get(ORIGINAL_LIMIT)
  if (isOn(setting)) {
    if (!original) {
      const value = await $.env.get('CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS')
      const result = await $.env.set('CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS', '1000')
      if (result.deny) throw new Error(result.deny)
      await $.state.set(ORIGINAL_LIMIT, { value: value ?? null })
    }
    if (registrations.length === 0) {
      for (const [name, { description }] of Object.entries(KINDS)) {
        const { dispose } = await $.agent.register({
          name, description, prompt: WORKER_PROMPT, disallowedTools: ['Agent'], background: true, model: 'haiku',
        })
        registrations.push(dispose)
      }
    }
  } else {
    for (const dispose of registrations.splice(0)) await dispose()
    if (original) {
      const result = await $.env.set('CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS', original.value ?? undefined)
      if (result.deny) throw new Error(result.deny)
      await $.state.set(ORIGINAL_LIMIT, null)
    }
  }
}

async function appendPendingActivation($: EngineInterface): Promise<void> {
  const { value: pending, version } = await $.state.get(PENDING_ACTIVATION)
  if (!pending) return
  const { value: selection = OFF } = await $.state.get(SELECTION)
  if (!isOn(selection.setting)) return
  const note = transitionNote(pending.before, selection.setting, pending.wasEnabled)
  const rules = await readRules($)
  if ((note || rules) && !await appendNotes($, note ? [note] : [], rules)) return
  await $.state.set(PENDING_ACTIVATION, null, { ifVersion: version })
}

async function appendRulesIfNeeded($: EngineInterface): Promise<void> {
  const { value: selection = OFF } = await $.state.get(SELECTION)
  if (!isOn(selection.setting) || (await $.state.get(RULES_HASH)).value) return
  if ((await $.state.get(PENDING_ACTIVATION)).value) return
  const rules = await readRules($)
  if (rules) await appendNotes($, [], rules)
}

async function appendNotes($: EngineInterface, notes: string[], rules?: RulesText): Promise<boolean> {
  const texts = rules ? [...notes, rules.text] : notes
  const { message } = await $.session.append({ message: { type: 'user', content: texts.map(text => ({ type: 'text', text })) } })
  if (rules && message?.content.some(block => block.type === 'text' && block.text === rules.text)) {
    await $.state.set(RULES_HASH, rules.hash, { lasts: 'transcript' })
  }
  return message !== undefined
}

async function readRules($: EngineInterface): Promise<RulesText | undefined> {
  const source = await $.fs.read(`${$.plugin.root}/rules.md`)
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  const { value } = await $.state.get(RULES_HASH)
  if (value === hash) return undefined
  return { text: source.replaceAll('{{root}}', $.plugin.root), hash, changed: typeof value === 'string' }
}
