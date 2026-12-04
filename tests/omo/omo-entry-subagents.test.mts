import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import vargus, { type OmoApi } from '../../src/hosts/omo/register.ts'
import { collectOmoAgents, collectOmoSubagentSkills } from '../../src/hosts/omo/collect.ts'
import { OmoSubagents, projectStateKey } from '../../src/hosts/omo/subagents.ts'
import { OmoVcs } from '../../src/hosts/omo/vcs.ts'
import type { HistoryReducer, SessionEntry } from '../../src/hosts/omo/contracts.ts'
import { makeTheme } from '../../src/theme/index.ts'
import { host } from './omo-host.mts'
test('OmO includeSubagents defaults on, folds and deduplicates, keeps main metrics untouched, and toggles off', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-entry-sub-'))
  const home = join(dir, 'home')
  const agentDir = join(dir, 'agent')
  const project = join(dir, 'project')
  const savedHome = process.env.HOME
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedNoColor = process.env.NO_COLOR
  const hadHome = 'HOME' in process.env
  const hadAgentDir = 'OMO_CODING_AGENT_DIR' in process.env
  const hadNoColor = 'NO_COLOR' in process.env
  t.after(async () => {
    if (hadHome) process.env.HOME = savedHome
    else delete process.env.HOME
    if (hadAgentDir) process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    else delete process.env.OMO_CODING_AGENT_DIR
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
    await rm(dir, { recursive: true, force: true })
  })

  await mkdir(home, { recursive: true })
  await mkdir(project, { recursive: true })
  process.env.HOME = home
  process.env.OMO_CODING_AGENT_DIR = agentDir
  process.env.NO_COLOR = '1'

  const stateDir = join(agentDir, 'projects', projectStateKey(project), 'senpi-task')
  await mkdir(join(stateDir, 'tasks'), { recursive: true })
  await mkdir(join(stateDir, 'children', 'st_00000001', 'sessions', 'st_00000001'), { recursive: true })
  await mkdir(join(stateDir, 'children', 'st_00000002', 'sessions', 'st_00000002'), { recursive: true })
  await writeFile(join(stateDir, 'tasks', 'st_00000001.json'), JSON.stringify({
    task_id: 'st_00000001',
    parent_session_id: 'sess-main',
    root_session_id: 'sess-main',
    child_session_id: 'sess-child-1',
    status: 'completed',
  }))
  await writeFile(join(stateDir, 'tasks', 'st_00000002.json'), JSON.stringify({
    task_id: 'st_00000002',
    parent_session_id: 'sess-child-1',
    root_session_id: 'sess-main',
    status: 'completed',
  }))
  await writeFile(
    join(stateDir, 'children', 'st_00000001', 'sessions', 'st_00000001', '001.jsonl'),
    JSON.stringify({
      id: 'c1', type: 'message', timestamp: '',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: {} }, { type: 'toolCall', id: 'tc2', name: 'task', arguments: {} }],
        usage: { input: 400, output: 100, cacheRead: 0, cacheWrite: 0 },
      },
    }) + '\n',
  )
  await writeFile(
    join(stateDir, 'children', 'st_00000002', 'sessions', 'st_00000002', '001.jsonl'),
    JSON.stringify({
      id: 'gc1', type: 'message', timestamp: '',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc3', name: 'grep', arguments: {} }],
        usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0 },
      },
    }) + '\n',
  )

  const entries: SessionEntry[] = [
    { id: 'settings', type: 'custom', timestamp: '', customType: 'vargus-settings',
      data: { enabled: true, options: { repo: false, branch: false, status: false } } },
    { id: 'm1', type: 'message', timestamp: '', message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'mt1', name: 'task', arguments: {} }],
      usage: { input: 100, output: 100, cacheRead: 800, cacheWrite: 0 },
    } },
    { id: 'r1', type: 'message', timestamp: '', message: {
      role: 'toolResult', toolCallId: 'mt1', toolName: 'task',
      details: { mode: 'spawn', task_id: 'st_00000001' },
    } },
  ]
  const memo = new Map<object, { state: unknown; through: number }>()
  const handlers = new Map<string, (event: unknown, ctx: Context) => void | Promise<void>>()
  type Context = Parameters<Parameters<OmoApi['on']>[1]>[1]
  let command: Parameters<OmoApi['registerCommand']>[1] | undefined
  let row: { render(width: number): string[]; invalidate(): void } | undefined
  let renderCount = 0
  let onRender: (() => void) | undefined
  let getSessionIdCalls = 0
  const ctx: Context = {
    modelRegistry: { getProviderAuth: async () => undefined },
    mode: 'tui', cwd: project, model: { id: 'gpt-6.1-sol', provider: 'test' }, thinkingLevel: 'high',
    getContextUsage: () => ({ tokens: 250, contextWindow: 1000, percent: 25 }),
    sessionManager: {
      getSessionId: () => { getSessionIdCalls++; return 'sess-main' },
      getEntry: async id => entries.find(entry => entry.id === id),
      getHeader: () => ({ timestamp: '2026-11-14T00:00:00Z' }),
      async reduceHistory<S>(reducer: HistoryReducer<S>): Promise<S> {
        await Promise.resolve()
        const previous = memo.get(reducer)
        let state = previous ? previous.state as S : reducer.initial()
        for (let i = previous?.through ?? 0; i < entries.length; i++) {
          state = reducer.add(state, entries[i]!)
        }
        memo.set(reducer, { state, through: entries.length })
        return state
      },
    },
    ui: {
      setFooter() {},
      setWidget(_key, factory) {
        row = factory?.({
          requestRender() {
            renderCount++
            onRender?.()
          },
        })
      },
      notify() {},
    },
  }
  const api: OmoApi = {
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
    getSubscriptionLimits: () => [],
    onSubscriptionLimits: () => () => {},
    appendEntry(customType, data) {
      entries.push({ id: String(entries.length), type: 'custom', timestamp: '', customType, data })
    },
    registerCommand(_name, value) { command = value },
  }

  const lineText = () => row?.render(200).join('') ?? ''
  const waitForLine = (pattern: RegExp) => new Promise<string>((resolveWait, rejectWait) => {
    const check = () => {
      const current = lineText()
      if (pattern.test(current)) {
        clearTimeout(timeout)
        onRender = undefined
        resolveWait(current)
      }
    }
    const timeout = setTimeout(() => {
      onRender = undefined
      rejectWait(new Error(`Timed out waiting for ${pattern}; got: ${lineText()}`))
    }, 3000)
    onRender = check
    check()
  })

  let now = 100_000
  t.mock.method(Date, 'now', () => now)
  let perf = 1000
  t.mock.method(performance, 'now', () => perf)
  vargus(api, {})
  await handlers.get('session_start')?.({}, ctx)
  try {
    // Default on: folds child (500 tok, 2 tools) + grandchild (300 tok, 1 tool) => 1.0k, 4 tools, 2 agents.
    // Cache hit (88.9%), decode t/s, and ctx (25%) stay strictly main-only; skills remain omitted (no resolved task skills in this fixture).
    const onLine = await waitForLine(/token:1\.0k\(88\.9%\)/)
    assert.match(onLine, /ctx:25%/)
    assert.match(onLine, /🔧4 🤖2|T:4 A:2/)
    assert.doesNotMatch(onLine, /⚡|S:/)
    assert.ok(renderCount > 0)
    assert.ok(getSessionIdCalls > 0)
    // Memoized history.agents must NEVER have been mutated by render-time union.
    assert.deepEqual([...await collectOmoAgents(ctx)], ['st_00000001'])

    // Append to terminal child JSONL and verify forced cadence inside the 5s idle window:
    // non-forced update at +1500ms stays throttled, while message_end and tool_execution_end force a rescan (1s floor).
    const child1Jsonl = join(stateDir, 'children', 'st_00000001', 'sessions', 'st_00000001', '001.jsonl')
    await appendFile(child1Jsonl, JSON.stringify({
      id: 'c1-extra', type: 'message', timestamp: '',
      message: { role: 'assistant', content: [], usage: { input: 200, output: 0, cacheRead: 0, cacheWrite: 0 } },
    }) + '\n')
    now += 1500
    await handlers.get('thinking_level_select')?.({}, ctx)
    await new Promise(resolveTick => setTimeout(resolveTick, 30))
    assert.match(lineText(), /token:1\.0k\(88\.9%\)/)

    // Live main streamed reply via message_end sets t/s strictly from main output AND forces subagent rescan (+200 child + 200 main = 1.4k).
    const streamedMsg = {
      role: 'assistant',
      content: [],
      usage: { input: 100, output: 100, cacheRead: 800, cacheWrite: 0 },
      stopReason: 'stop',
    }
    handlers.get('message_start')?.({ message: { role: 'assistant' } }, ctx)
    perf += 200
    handlers.get('message_update')?.({ message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_start' } }, ctx)
    perf += 1000
    handlers.get('message_update')?.({ message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_end' } }, ctx)
    entries.push({ id: 'm2', type: 'message', timestamp: '', message: streamedMsg })
    await handlers.get('message_end')?.({ message: streamedMsg }, ctx)
    const rateLine = await waitForLine(/token:1\.4k\(88\.9%, 100t\/s\)/)
    assert.match(rateLine, /🔧4 🤖2|T:4 A:2/)

    // tool_execution_end also forces a subagent rescan inside the 5s idle window (+200 child = 1.6k).
    await appendFile(child1Jsonl, JSON.stringify({
      id: 'c1-extra-2', type: 'message', timestamp: '',
      message: { role: 'assistant', content: [], usage: { input: 200, output: 0, cacheRead: 0, cacheWrite: 0 } },
    }) + '\n')
    now += 1500
    await handlers.get('tool_execution_end')?.({}, ctx)
    await waitForLine(/token:1\.6k\(88\.9%, 100t\/s\)/)

    // A throwing getSessionId() during update() must preserve the previous values including t/s cleanly.
    const savedGetSessionId = ctx.sessionManager.getSessionId
    ctx.sessionManager.getSessionId = () => { throw new Error('session id unavailable') }
    await handlers.get('thinking_level_select')?.({}, ctx)
    assert.match(lineText(), /token:1\.6k\(88\.9%, 100t\/s\)/)
    ctx.sessionManager.getSessionId = savedGetSessionId

    // Toggling off immediately reverts to main-only counts (400 tokens, 1 tool, 1 agent) with zero task-store scans.
    await command!.handler('config {"includeSubagents":false}', ctx)
    const reverted = lineText()
    assert.match(reverted, /token:400\(88\.9%\)/)
    assert.match(reverted, /🔧1 🤖1|T:1 A:1/)
    const callsOff = getSessionIdCalls
    await handlers.get('thinking_level_select')?.({}, ctx)
    assert.equal(getSessionIdCalls, callsOff)

    // When both tokens and callCounts are false, includeSubagents: true performs no subagent scans.
    await command!.handler('config {"includeSubagents":true,"tokens":false,"callCounts":false}', ctx)
    assert.equal(getSessionIdCalls, callsOff)
  } finally {
    handlers.get('session_shutdown')?.({}, ctx)
  }
})


test('OmO excludes pre-launch refused tasks across main-only and includeSubagents union while keeping runtime-errored children', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-entry-refusal-'))
  const home = join(dir, 'home')
  const agentDir = join(dir, 'agent')
  const project = join(dir, 'project')
  const savedHome = process.env.HOME
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedNoColor = process.env.NO_COLOR
  const hadHome = 'HOME' in process.env
  const hadAgentDir = 'OMO_CODING_AGENT_DIR' in process.env
  const hadNoColor = 'NO_COLOR' in process.env
  t.after(async () => {
    if (hadHome) process.env.HOME = savedHome
    else delete process.env.HOME
    if (hadAgentDir) process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    else delete process.env.OMO_CODING_AGENT_DIR
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
    await rm(dir, { recursive: true, force: true })
  })

  await mkdir(home, { recursive: true })
  await mkdir(project, { recursive: true })
  process.env.HOME = home
  process.env.OMO_CODING_AGENT_DIR = agentDir
  process.env.NO_COLOR = '1'

  const stateDir = join(agentDir, 'projects', projectStateKey(project), 'senpi-task')
  await mkdir(join(stateDir, 'tasks'), { recursive: true })
  await mkdir(join(stateDir, 'children', 'st_00000002', 'sessions', 'st_00000002'), { recursive: true })
  await writeFile(join(stateDir, 'tasks', 'st_00000001.json'), JSON.stringify({
    task_id: 'st_00000001',
    parent_session_id: 'sess-root',
    root_session_id: 'sess-root',
    status: 'error',
    failure_kind: 'model_unavailable',
    failure_reason: 'model_not_in_child_profile',
  }))
  await writeFile(join(stateDir, 'tasks', 'st_00000002.json'), JSON.stringify({
    task_id: 'st_00000002',
    parent_session_id: 'sess-root',
    root_session_id: 'sess-root',
    child_session_id: 'sess-child-2',
    status: 'completed',
  }))
  await writeFile(
    join(stateDir, 'children', 'st_00000002', 'sessions', 'st_00000002', '001.jsonl'),
    JSON.stringify({
      id: 'c2', type: 'message', timestamp: '',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: {} }],
        usage: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0 },
      },
    }) + '\n',
  )

  const entries: SessionEntry[] = [
    { id: 'settings', type: 'custom', timestamp: '', customType: 'vargus-settings',
      data: { enabled: true, options: { repo: false, branch: false, status: false } } },
    { id: 'm1', type: 'message', timestamp: '', message: {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'mt1', name: 'task', arguments: {} },
        { type: 'toolCall', id: 'mt2', name: 'task', arguments: {} },
      ],
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
    } },
    { id: 'r1', type: 'message', timestamp: '', message: {
      role: 'toolResult', toolCallId: 'mt1', toolName: 'task',
      details: { mode: 'spawn', task_id: 'st_00000001', status: 'error', failure_kind: 'model_unavailable', failure_reason: 'model_not_in_child_profile' },
    } },
    { id: 'r2', type: 'message', timestamp: '', message: {
      role: 'toolResult', toolCallId: 'mt2', toolName: 'task',
      details: { mode: 'spawn', task_id: 'st_00000002', status: 'completed' },
    } },
  ]
  const memo = new Map<object, { state: unknown; through: number }>()
  const handlers = new Map<string, (event: unknown, ctx: Context) => void | Promise<void>>()
  type Context = Parameters<Parameters<OmoApi['on']>[1]>[1]
  let command: Parameters<OmoApi['registerCommand']>[1] | undefined
  let row: { render(width: number): string[]; invalidate(): void } | undefined
  let onRender: (() => void) | undefined
  const ctx: Context = {
    modelRegistry: { getProviderAuth: async () => undefined },
    mode: 'tui', cwd: project, model: { id: 'gpt-6.1-sol', provider: 'test' }, thinkingLevel: 'high',
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    sessionManager: {
      getSessionId: () => 'sess-root',
      getEntry: async id => entries.find(entry => entry.id === id),
      getHeader: () => ({ timestamp: '2026-11-14T00:00:00Z' }),
      async reduceHistory<S>(reducer: HistoryReducer<S>): Promise<S> {
        await Promise.resolve()
        const previous = memo.get(reducer)
        let state = previous ? previous.state as S : reducer.initial()
        for (let i = previous?.through ?? 0; i < entries.length; i++) {
          state = reducer.add(state, entries[i]!)
        }
        memo.set(reducer, { state, through: entries.length })
        return state
      },
    },
    ui: {
      setFooter() {},
      setWidget(_key, factory) { row = factory?.({ requestRender() { onRender?.() } }) },
      notify() {},
    },
  }
  const api: OmoApi = {
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
    getSubscriptionLimits: () => [],
    onSubscriptionLimits: () => () => {},
    appendEntry(customType, data) {
      entries.push({ id: String(entries.length), type: 'custom', timestamp: '', customType, data })
    },
    registerCommand(_name, value) { command = value },
  }
  const lineText = () => row?.render(200).join('') ?? ''
  const waitForLine = (pattern: RegExp) => new Promise<string>((resolveWait, rejectWait) => {
    const check = () => {
      const current = lineText()
      if (pattern.test(current)) {
        clearTimeout(timeout)
        onRender = undefined
        resolveWait(current)
      }
    }
    const timeout = setTimeout(() => {
      onRender = undefined
      rejectWait(new Error(`Timed out waiting for ${pattern}; got: ${lineText()}`))
    }, 3000)
    onRender = check
    check()
  })

  let now = 200_000
  t.mock.method(Date, 'now', () => now)
  vargus(api, {})
  await handlers.get('session_start')?.({}, ctx)
  try {
    // Default on: union of main and store reports 1 agent, plus st_00000002's 400 tokens & 1 tool.
    const onLine = await waitForLine(/token:550\(0%\)/)
    assert.match(onLine, /🔧3 🤖1|T:3 A:1/)

    // Toggle includeSubagents off: only st_00000002 counts in main-only -> 1 agent, 150 tokens, 2 outer tool calls.
    await command!.handler('config {"includeSubagents":false}', ctx)
    const offLine = lineText()
    assert.match(offLine, /token:150\(0%\)/)
    assert.match(offLine, /🔧2 🤖1|T:2 A:1/)

    // Toggle includeSubagents back on before adding runtime-errored st_00000003.
    await command!.handler('config {"includeSubagents":true}', ctx)
    await waitForLine(/token:550\(0%\)/)

    // Add a control child that actually ran and later errored: counts as 2nd agent and adds its 250 tokens & 1 tool.
    await mkdir(join(stateDir, 'children', 'st_00000003', 'sessions', 'st_00000003'), { recursive: true })
    await writeFile(join(stateDir, 'tasks', 'st_00000003.json'), JSON.stringify({
      task_id: 'st_00000003',
      parent_session_id: 'sess-root',
      root_session_id: 'sess-root',
      child_session_id: 'sess-child-3',
      status: 'error',
      error_message: 'tool execution failed',
    }))
    await writeFile(
      join(stateDir, 'children', 'st_00000003', 'sessions', 'st_00000003', '001.jsonl'),
      JSON.stringify({
        id: 'c3', type: 'message', timestamp: '',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'tc3', name: 'bash', arguments: {} }],
          usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0 },
        },
      }) + '\n',
    )
    entries.push({
      id: 'r3', type: 'message', timestamp: '',
      message: { role: 'toolResult', toolCallId: 'mt3', toolName: 'task', details: { mode: 'spawn', task_id: 'st_00000003', status: 'error' } },
    })
    now += 2000
    await handlers.get('tool_execution_end')?.({}, ctx)
    const withRuntimeError = await waitForLine(/token:800\(0%\)/)
    assert.match(withRuntimeError, /🔧4 🤖2|T:4 A:2/)
  } finally {
    handlers.get('session_shutdown')?.({}, ctx)
  }
})


test('OmO attributes explicitly resolved child task skills only under includeSubagents and deduplicates across sources', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-entry-skills-'))
  const home = join(dir, 'home')
  const agentDir = join(dir, 'agent')
  const project = join(dir, 'project')
  const savedHome = process.env.HOME
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedNoColor = process.env.NO_COLOR
  const hadHome = 'HOME' in process.env
  const hadAgentDir = 'OMO_CODING_AGENT_DIR' in process.env
  const hadNoColor = 'NO_COLOR' in process.env
  t.after(async () => {
    if (hadHome) process.env.HOME = savedHome
    else delete process.env.HOME
    if (hadAgentDir) process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    else delete process.env.OMO_CODING_AGENT_DIR
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
    await rm(dir, { recursive: true, force: true })
  })

  await mkdir(home, { recursive: true })
  await mkdir(project, { recursive: true })
  process.env.HOME = home
  process.env.OMO_CODING_AGENT_DIR = agentDir
  process.env.NO_COLOR = '1'

  const stateDir = join(agentDir, 'projects', projectStateKey(project), 'senpi-task')
  const entries: SessionEntry[] = [
    { id: 'settings', type: 'custom', timestamp: '', customType: 'vargus-settings',
      data: { enabled: true, options: { repo: false, branch: false, status: false } } },
    { id: 'm1', type: 'message', timestamp: '', message: {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'mt1', name: 'task', arguments: { load_skills: ['audit', 'missing'] } },
        { type: 'toolCall', id: 'mt2', name: 'task', arguments: { load_skills: ['blocked'] } },
      ],
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
    } },
    // Upstream OmO 5.1.61 accepted spawn receipt with 1 resolved + 1 missing skill.
    { id: 'r1', type: 'message', timestamp: '', message: {
      role: 'toolResult', toolCallId: 'mt1', toolName: 'task',
      details: {
        mode: 'spawn', task_id: 'st_00000001', status: 'completed',
        skills: { requested: ['audit', 'missing'], resolved: ['audit'], missing: ['missing'] },
      },
    } },
    // Confirmed pre-launch refusal carrying skills must contribute 0 agents and 0 skills.
    { id: 'r2', type: 'message', timestamp: '', message: {
      role: 'toolResult', toolCallId: 'mt2', toolName: 'task',
      details: {
        mode: 'spawn', task_id: 'st_00000009', status: 'error',
        failure_kind: 'model_unavailable', failure_reason: 'model_not_in_child_profile',
        skills: { requested: ['blocked'], resolved: ['blocked'], missing: [] },
      },
    } },
  ]
  const memo = new Map<object, { state: unknown; through: number }>()
  const handlers = new Map<string, (event: unknown, ctx: Context) => void | Promise<void>>()
  type Context = Parameters<Parameters<OmoApi['on']>[1]>[1]
  let command: Parameters<OmoApi['registerCommand']>[1] | undefined
  let row: { render(width: number): string[]; invalidate(): void } | undefined
  let onRender: (() => void) | undefined
  let getSessionIdCalls = 0
  const ctx: Context = {
    modelRegistry: { getProviderAuth: async () => undefined },
    mode: 'tui', cwd: project, model: { id: 'gpt-6.1-sol', provider: 'test' }, thinkingLevel: 'high',
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    sessionManager: {
      getSessionId: () => { getSessionIdCalls++; return 'sess-root' },
      getEntry: async id => entries.find(entry => entry.id === id),
      getHeader: () => ({ timestamp: '2026-11-14T00:00:00Z' }),
      async reduceHistory<S>(reducer: HistoryReducer<S>): Promise<S> {
        await Promise.resolve()
        const previous = memo.get(reducer)
        let state = previous ? previous.state as S : reducer.initial()
        for (let i = previous?.through ?? 0; i < entries.length; i++) {
          state = reducer.add(state, entries[i]!)
        }
        memo.set(reducer, { state, through: entries.length })
        return state
      },
    },
    ui: {
      setFooter() {},
      setWidget(_key, factory) { row = factory?.({ requestRender() { onRender?.() } }) },
      notify() {},
    },
  }
  const api: OmoApi = {
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
    getSubscriptionLimits: () => [],
    onSubscriptionLimits: () => () => {},
    appendEntry(customType, data) {
      entries.push({ id: String(entries.length), type: 'custom', timestamp: '', customType, data })
    },
    registerCommand(_name, value) { command = value },
  }
  const lineText = () => row?.render(200).join('') ?? ''
  const waitForLine = (pattern: RegExp) => new Promise<string>((resolveWait, rejectWait) => {
    const check = () => {
      const current = lineText()
      if (pattern.test(current)) {
        clearTimeout(timeout)
        onRender = undefined
        resolveWait(current)
      }
    }
    const timeout = setTimeout(() => {
      onRender = undefined
      rejectWait(new Error(`Timed out waiting for ${pattern}; got: ${lineText()}`))
    }, 3000)
    onRender = check
    check()
  })

  let now = 300_000
  t.mock.method(Date, 'now', () => now)
  vargus(api, {})
  await handlers.get('session_start')?.({}, ctx)
  try {
    // 1. Default on even before any task store exists on disk: immediately renders 1 skill (`audit`).
    const onImmediate = lineText()
    assert.match(onImmediate, /🔧2 🤖1 ⚡1|T:2 A:1 S:1/)
    assert.ok(getSessionIdCalls > 0)

    // 2. Populate on-disk child JSONL that spawns grandchild st_00000002 with `review` AND under
    //    already-seen st_00000001 duplicates `audit` while adding `lint` -> union must show 2 agents and 3 skills.
    await mkdir(join(stateDir, 'tasks'), { recursive: true })
    await mkdir(join(stateDir, 'children', 'st_00000001', 'sessions', 'st_00000001'), { recursive: true })
    await writeFile(join(stateDir, 'tasks', 'st_00000001.json'), JSON.stringify({
      task_id: 'st_00000001',
      parent_session_id: 'sess-root',
      root_session_id: 'sess-root',
      child_session_id: 'sess-child-1',
      status: 'completed',
    }))
    await writeFile(
      join(stateDir, 'children', 'st_00000001', 'sessions', 'st_00000001', '001.jsonl'),
      [
        JSON.stringify({
          id: 'c1-a1', type: 'message', timestamp: '',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'tc1', name: 'task', arguments: {} }],
            usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0 },
          },
        }),
        JSON.stringify({
          id: 'c1-r1', type: 'message', timestamp: '',
          message: {
            role: 'toolResult', toolCallId: 'tc1', toolName: 'task',
            details: {
              mode: 'spawn',
              items: [
                { task_id: 'st_00000001', status: 'completed', skills: { requested: ['audit', 'lint'], resolved: ['audit', 'lint'], missing: [] } },
                { task_id: 'st_00000002', status: 'completed', skills: { requested: ['review', 'missing'], resolved: ['review'], missing: ['missing'] } },
              ],
            },
          },
        }),
      ].join('\n') + '\n',
    )
    now += 6000
    await handlers.get('tool_execution_end')?.({}, ctx)
    const foldedLine = await waitForLine(/🔧3 🤖2 ⚡3|T:3 A:2 S:3/)
    assert.match(foldedLine, /token:400\(0%\)/)
    // Memoized main subagentSkills map (and its inner Set) must never be mutated by render-time union.
    assert.deepEqual([...(await collectOmoSubagentSkills(ctx)).keys()], ['st_00000001'])
    assert.deepEqual([...(await collectOmoSubagentSkills(ctx)).get('st_00000001')!], ['audit'])

    // 4. Failed updates after appending new spawns — both a new task_id and a new skill on an already-seen
    //    task_id (guarding inner-Set deep cloning) — must preserve committed tokens, tools, agents and skills
    //    atomically across getContextUsage/getSessionId throws and stale ticks.
    entries.push(
      { id: 'm-new', type: 'message', timestamp: '', message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'mt-new', name: 'task', arguments: {} }],
        usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0 },
      } },
      { id: 'r-new', type: 'message', timestamp: '', message: {
        role: 'toolResult', toolCallId: 'mt-new', toolName: 'task',
        details: {
          mode: 'spawn', task_id: 'st_00000003', status: 'completed',
          skills: { requested: ['deploy'], resolved: ['deploy'], missing: [] },
        },
      } },
      { id: 'r-same-task', type: 'message', timestamp: '', message: {
        role: 'toolResult', toolCallId: 'mt-same', toolName: 'task',
        details: {
          mode: 'spawn', task_id: 'st_00000001', status: 'completed',
          skills: { requested: ['extra'], resolved: ['extra'], missing: [] },
        },
      } },
    )
    const savedGetContextUsage = ctx.getContextUsage
    ctx.getContextUsage = () => { throw new Error('context unavailable') }
    await handlers.get('thinking_level_select')?.({}, ctx)
    assert.match(lineText(), /token:400\(0%\)/)
    assert.match(lineText(), /🔧3 🤖2 ⚡3|T:3 A:2 S:3/)
    ctx.getContextUsage = savedGetContextUsage

    const savedGetSessionId = ctx.sessionManager.getSessionId
    ctx.sessionManager.getSessionId = () => { throw new Error('session id unavailable') }
    await handlers.get('thinking_level_select')?.({}, ctx)
    assert.match(lineText(), /token:400\(0%\)/)
    assert.match(lineText(), /🔧3 🤖2 ⚡3|T:3 A:2 S:3/)
    now += 6000
    assert.match(lineText(), /token:400\(0%\).*?(?:🔧3 🤖2 ⚡3|T:3 A:2 S:3).*?(?:⌛stale|!:stale)/)
    ctx.sessionManager.getSessionId = savedGetSessionId

    // Recovery commits tokens, tools, agents and skills atomically together (+600 tok, +1 tool, +1 agent, +2 skills).
    await handlers.get('thinking_level_select')?.({}, ctx)
    assert.match(lineText(), /token:1\.0k\(0%\)/)
    assert.match(lineText(), /🔧4 🤖3 ⚡5|T:4 A:3 S:5/)

    // 5. tokens: false with callCounts: true + includeSubagents: true still folds resolved skills;
    //    tokens: true with callCounts: false still folds subagent tokens.
    await command!.handler('config {"includeSubagents":true,"tokens":false,"callCounts":true}', ctx)
    const callsOnly = await waitForLine(/🔧4 🤖3 ⚡5|T:4 A:3 S:5/)
    assert.doesNotMatch(callsOnly, /token:/)
    await command!.handler('config {"includeSubagents":true,"tokens":true,"callCounts":false}', ctx)
    const tokensOnly = await waitForLine(/token:1\.0k\(0%\)/)
    assert.doesNotMatch(tokensOnly, /🔧|🤖|⚡|T:|A:|S:/)

    // 6. Toggling includeSubagents off immediately drops skills back to 0 with no extra store scans.
    await command!.handler('config {"includeSubagents":false,"tokens":true,"callCounts":true}', ctx)
    const backOff = lineText()
    assert.match(backOff, /🔧3 🤖2|T:3 A:2/)
    assert.doesNotMatch(backOff, /⚡|S:/)
    const callsOff = getSessionIdCalls
    await handlers.get('thinking_level_select')?.({}, ctx)
    assert.equal(getSessionIdCalls, callsOff)

    // 7. Both tokens and callCounts false skips disk scans cleanly.
    await command!.handler('config {"includeSubagents":true,"tokens":false,"callCounts":false}', ctx)
    assert.equal(getSessionIdCalls, callsOff)
  } finally {
    handlers.get('session_shutdown')?.({}, ctx)
  }
})


test('OmO reconciles queued pending receipts against store refusals, excludes admission-exhausted chains, and keeps launched runs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-entry-queued-refusal-'))
  const home = join(dir, 'home')
  const agentDir = join(dir, 'agent')
  const project = join(dir, 'project')
  const savedHome = process.env.HOME
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedNoColor = process.env.NO_COLOR
  const hadHome = 'HOME' in process.env
  const hadAgentDir = 'OMO_CODING_AGENT_DIR' in process.env
  const hadNoColor = 'NO_COLOR' in process.env
  t.after(async () => {
    if (hadHome) process.env.HOME = savedHome
    else delete process.env.HOME
    if (hadAgentDir) process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    else delete process.env.OMO_CODING_AGENT_DIR
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
    await rm(dir, { recursive: true, force: true })
  })

  await mkdir(home, { recursive: true })
  await mkdir(project, { recursive: true })
  process.env.HOME = home
  process.env.OMO_CODING_AGENT_DIR = agentDir
  process.env.NO_COLOR = '1'

  const stateDir = join(agentDir, 'projects', projectStateKey(project), 'senpi-task')
  await mkdir(join(stateDir, 'tasks'), { recursive: true })

  // 1. Two-task queued admission refusal (OmO 5.1.61 concurrency=1 fixture):
  //    st_00000001 launched and completed; st_00000002 received a pending background receipt
  //    (status:'pending', run_epoch:0, queue_position:1, skills.resolved:['audit']) and then
  //    failed at model admission in the store. Also add a synchronous two-model admission
  //    exhaustion (st_00000003) that must be omitted in BOTH default and folded modes.
  await writeFile(join(stateDir, 'tasks', 'st_00000001.json'), JSON.stringify({
    task_id: 'st_00000001',
    parent_session_id: 'sess-queue',
    root_session_id: 'sess-queue',
    child_session_id: 'child-1',
    status: 'completed',
    notification: { run_epoch: 0, notified_epoch: 0 },
    run_start_epoch: 0,
  }))
  await writeFile(join(stateDir, 'tasks', 'st_00000002.json'), JSON.stringify({
    task_id: 'st_00000002',
    parent_session_id: 'sess-queue',
    root_session_id: 'sess-queue',
    status: 'error',
    failure_kind: 'model_unavailable',
    failure_reason: 'model_not_in_child_profile',
    notification: { run_epoch: 0, notified_epoch: -1 },
    run_start_epoch: 0,
  }))
  await writeFile(join(stateDir, 'tasks', 'st_00000003.json'), JSON.stringify({
    task_id: 'st_00000003',
    parent_session_id: 'sess-queue',
    root_session_id: 'sess-queue',
    status: 'error',
    failure_kind: 'model_chain_exhausted',
    failure_reason: 'model_not_in_child_profile',
    notification: { run_epoch: 1, notified_epoch: -1 },
    run_start_epoch: 0,
  }))

  const entries: SessionEntry[] = [
    { id: 'settings', type: 'custom', timestamp: '', customType: 'vargus-settings',
      data: { enabled: true, options: { repo: false, branch: false, status: false } } },
    { id: 'r1', type: 'message', timestamp: '', message: {
      role: 'toolResult', toolCallId: 'c1', toolName: 'task',
      details: { mode: 'spawn', task_id: 'st_00000001', run_epoch: 0, status: 'running', run_in_background: true },
    } },
    { id: 'r2', type: 'message', timestamp: '', message: {
      role: 'toolResult', toolCallId: 'c2', toolName: 'task',
      details: {
        mode: 'spawn',
        task_id: 'st_00000002',
        run_epoch: 0,
        status: 'pending',
        queue_position: 1,
        run_in_background: true,
        skills: { requested: ['audit'], resolved: ['audit'], missing: [] },
      },
    } },
    // Synchronous two-model fallback exhaustion from failedStartDetail() carrying skills.resolved.
    { id: 'r3', type: 'message', timestamp: '', message: {
      role: 'toolResult', toolCallId: 'c3', toolName: 'task',
      details: {
        mode: 'spawn',
        status: 'error',
        items: [{
          task_id: 'st_00000003',
          status: 'error',
          failure_kind: 'model_chain_exhausted',
          failure_reason: 'model_not_in_child_profile',
          skills: { requested: ['audit'], resolved: ['audit'], missing: [] },
        }],
      },
    } },
  ]
  const memo = new Map<object, { state: unknown; through: number }>()
  const handlers = new Map<string, (event: unknown, ctx: Context) => void | Promise<void>>()
  type Context = Parameters<Parameters<OmoApi['on']>[1]>[1]
  let command: Parameters<OmoApi['registerCommand']>[1] | undefined
  let row: { render(width: number): string[]; invalidate(): void } | undefined
  let onRender: (() => void) | undefined
  let getSessionIdCalls = 0
  const ctx: Context = {
    modelRegistry: { getProviderAuth: async () => undefined },
    mode: 'tui', cwd: project, model: { id: 'gpt-6.1-sol', provider: 'test' }, thinkingLevel: 'high',
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    sessionManager: {
      getSessionId: () => { getSessionIdCalls++; return 'sess-queue' },
      getEntry: async id => entries.find(entry => entry.id === id),
      getHeader: () => ({ timestamp: '2026-11-14T00:00:00Z' }),
      async reduceHistory<S>(reducer: HistoryReducer<S>): Promise<S> {
        await Promise.resolve()
        const previous = memo.get(reducer)
        let state = previous ? previous.state as S : reducer.initial()
        for (let i = previous?.through ?? 0; i < entries.length; i++) {
          state = reducer.add(state, entries[i]!)
        }
        memo.set(reducer, { state, through: entries.length })
        return state
      },
    },
    ui: {
      setFooter() {},
      setWidget(_key, factory) { row = factory?.({ requestRender() { onRender?.() } }) },
      notify() {},
    },
  }
  const api: OmoApi = {
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
    getSubscriptionLimits: () => [],
    onSubscriptionLimits: () => () => {},
    appendEntry(customType, data) {
      entries.push({ id: String(entries.length), type: 'custom', timestamp: '', customType, data })
    },
    registerCommand(_name, value) { command = value },
  }
  const lineText = () => row?.render(200).join('') ?? ''
  const waitForLine = (pattern: RegExp) => new Promise<string>((resolveWait, rejectWait) => {
    const check = () => {
      const current = lineText()
      if (pattern.test(current)) {
        clearTimeout(timeout)
        onRender = undefined
        resolveWait(current)
      }
    }
    const timeout = setTimeout(() => {
      onRender = undefined
      rejectWait(new Error(`Timed out waiting for ${pattern}; got: ${lineText()}`))
    }, 3000)
    onRender = check
    check()
  })

  let now = 400_000
  t.mock.method(Date, 'now', () => now)
  vargus(api, {})
  await handlers.get('session_start')?.({}, ctx)
  try {
    // Default on: store scan confirms st_00000002's run-0 refusal and reconciles it and `audit` away -> 🤖1, no skill.
    const reconciledLine = await waitForLine(/(?:🤖1|A:1)(?!.*(?:⚡|S:))/)
    assert.doesNotMatch(reconciledLine, /⚡|S:/)

    // Toggle includeSubagents off: zero task-store reads; st_00000003 is excluded by receipt,
    // while queued st_00000002 remains pending in main-only view (🤖2, no skills).
    await command!.handler('config {"includeSubagents":false}', ctx)
    const offLine = lineText()
    assert.match(offLine, /🤖2|A:2/)
    assert.doesNotMatch(offLine, /⚡|S:/)
    const callsOff = getSessionIdCalls
    await handlers.get('thinking_level_select')?.({}, ctx)
    assert.equal(getSessionIdCalls, callsOff)

    // Re-enable includeSubagents: re-scans and reconciles st_00000002 before expiry.
    await command!.handler('config {"includeSubagents":true}', ctx)
    await waitForLine(/(?:🤖1|A:1)(?!.*(?:⚡|S:))/)

    // Expiry removes the store record while the parent's queued receipt survives.
    await rm(join(stateDir, 'tasks', 'st_00000002.json'))
    now += 24 * 60 * 60 * 1000
    const refresh = t.mock.method(OmoSubagents.prototype, 'refresh')
    await handlers.get('tool_execution_end')?.({}, ctx)
    await refresh.mock.calls[0]!.result
    refresh.mock.restore()
    const afterExpiry = lineText()
    assert.match(afterExpiry, /(?:🤖1|A:1)\b/)
    assert.doesNotMatch(afterExpiry, /⚡|S:/)

    // 2. Other OmO 5.1.61 provisional receipt shapes reconciled against store refusals:
    //    - queued task whose fallback chain exhausted at admission (run_epoch 0 -> 1, run_start_epoch 0)
    //    - foreground batch recordOutput() (`status:'error'` without `failure_kind`)
    //    - slow background launch >250ms (`status:'running'` without `effective_model`)
    //    - held admission (`status:'paused'` without `run_epoch`)
    for (const [taskId, record] of [
      ['st_00000004', {
        task_id: 'st_00000004', parent_session_id: 'sess-queue', root_session_id: 'sess-queue',
        status: 'error', failure_kind: 'model_chain_exhausted', failure_reason: 'model_not_in_child_profile',
        notification: { run_epoch: 1, notified_epoch: -1 }, run_start_epoch: 0,
      }],
      ['st_00000007', {
        task_id: 'st_00000007', parent_session_id: 'sess-queue', root_session_id: 'sess-queue',
        status: 'error', failure_kind: 'model_unavailable', failure_reason: 'model_not_in_child_profile',
        notification: { run_epoch: 0, notified_epoch: -1 }, run_start_epoch: 0,
      }],
      ['st_00000008', {
        task_id: 'st_00000008', parent_session_id: 'sess-queue', root_session_id: 'sess-queue',
        status: 'error', failure_kind: 'model_unavailable', failure_reason: 'catalog_probe_failed',
        notification: { run_epoch: 0, notified_epoch: -1 }, run_start_epoch: 0,
      }],
      ['st_00000009', {
        task_id: 'st_00000009', parent_session_id: 'sess-queue', root_session_id: 'sess-queue',
        status: 'error', failure_kind: 'session_unavailable',
        notification: { run_epoch: 0, notified_epoch: -1 }, run_start_epoch: 0,
      }],
    ] as const) {
      await writeFile(join(stateDir, 'tasks', `${taskId}.json`), JSON.stringify(record))
    }
    entries.push(
      {
        id: 'r4', type: 'message', timestamp: '', message: {
          role: 'toolResult', toolCallId: 'c4', toolName: 'task',
          details: {
            mode: 'spawn', task_id: 'st_00000004', run_epoch: 0, status: 'pending', queue_position: 1,
            skills: { requested: ['audit'], resolved: ['audit'], missing: [] },
          },
        },
      },
      {
        id: 'r4-batch-and-slow', type: 'message', timestamp: '', message: {
          role: 'toolResult', toolCallId: 'c4b', toolName: 'task',
          details: {
            mode: 'spawn', status: 'error',
            items: [
              {
                task_id: 'st_00000007', run_epoch: 0, status: 'error', error_message: 'model unavailable',
                skills: { requested: ['batch-audit'], resolved: ['batch-audit'], missing: [] },
              },
              {
                task_id: 'st_00000008', run_epoch: 0, status: 'running',
                skills: { requested: ['slow-audit'], resolved: ['slow-audit'], missing: [] },
              },
              { task_id: 'st_00000009', status: 'paused' },
            ],
          },
        },
      },
    )
    now += 2000
    await handlers.get('tool_execution_end')?.({}, ctx)
    await waitForLine(/(?:🤖1|A:1)(?!.*(?:⚡|S:))/)

    // 3. Control: mid-turn chain exhaustion (child started, child_session_id stored, failure_kind:'model_chain_exhausted',
    //    no failure_reason) keeps BOTH the agent and its resolved skill (`audit`) -> 🤖2 ⚡1.
    await writeFile(join(stateDir, 'tasks', 'st_00000005.json'), JSON.stringify({
      task_id: 'st_00000005',
      parent_session_id: 'sess-queue',
      root_session_id: 'sess-queue',
      child_session_id: 'child-5',
      status: 'error',
      failure_kind: 'model_chain_exhausted',
      notification: { run_epoch: 1, notified_epoch: 1 },
      run_start_epoch: 0,
    }))
    entries.push({
      id: 'r5', type: 'message', timestamp: '', message: {
        role: 'toolResult', toolCallId: 'c5', toolName: 'task',
        details: {
          mode: 'spawn', task_id: 'st_00000005', run_epoch: 1, status: 'error',
          failure_kind: 'model_chain_exhausted',
          skills: { requested: ['audit'], resolved: ['audit'], missing: [] },
        },
      },
    })
    now += 2000
    await handlers.get('tool_execution_end')?.({}, ctx)
    await waitForLine(/🤖2 ⚡1|A:2 S:1/)

    // 4. Reused task_id: previously launched run 0 (completed or run_epoch 0) MUST stay counted even when
    //    a later run 1 on the same task_id is refused in the store -> 🤖3 ⚡2 (retaining `kept`, dropping `refused`).
    await writeFile(join(stateDir, 'tasks', 'st_00000006.json'), JSON.stringify({
      task_id: 'st_00000006',
      parent_session_id: 'sess-queue',
      root_session_id: 'sess-queue',
      status: 'error',
      failure_kind: 'model_unavailable',
      failure_reason: 'model_not_in_child_profile',
      notification: { run_epoch: 1, notified_epoch: -1 },
      run_start_epoch: 1,
    }))
    entries.push(
      {
        id: 'r6-run0', type: 'message', timestamp: '', message: {
          role: 'toolResult', toolCallId: 'c6a', toolName: 'task',
          details: {
            mode: 'spawn', task_id: 'st_00000006', run_epoch: 0, status: 'pending', queue_position: 1,
            skills: { requested: ['kept'], resolved: ['kept'], missing: [] },
          },
        },
      },
      {
        id: 'r6-run1', type: 'message', timestamp: '', message: {
          role: 'toolResult', toolCallId: 'c6b', toolName: 'task',
          details: {
            mode: 'spawn', task_id: 'st_00000006', run_epoch: 1, status: 'pending', queue_position: 1,
            skills: { requested: ['refused'], resolved: ['refused'], missing: [] },
          },
        },
      },
    )
    now += 2000
    await handlers.get('tool_execution_end')?.({}, ctx)
    await waitForLine(/🤖3 ⚡2|A:3 S:2/)

    // 5. Failed update after appending a new provisional skill onto existing st_00000006 must keep committed snapshot atomic.
    entries.push({
      id: 'r6-extra', type: 'message', timestamp: '', message: {
        role: 'toolResult', toolCallId: 'c6c', toolName: 'task',
        details: {
          mode: 'spawn', task_id: 'st_00000006', run_epoch: 0, status: 'pending', queue_position: 1,
          skills: { requested: ['extra'], resolved: ['extra'], missing: [] },
        },
      },
    })
    const savedGetSessionId = ctx.sessionManager.getSessionId
    ctx.sessionManager.getSessionId = () => { throw new Error('session id unavailable') }
    await handlers.get('thinking_level_select')?.({}, ctx)
    assert.match(lineText(), /🤖3 ⚡2|A:3 S:2/)
    ctx.sessionManager.getSessionId = savedGetSessionId
    await handlers.get('thinking_level_select')?.({}, ctx)
    assert.match(lineText(), /🤖3 ⚡3|A:3 S:3/)
  } finally {
    handlers.get('session_shutdown')?.({}, ctx)
  }

  // 6. Single-task session whose ONLY task was queued and then refused in the store (0 sub tokens, 0 tools, 0 taskIds):
  //    reconciliation MUST still apply and drop the row from 🤖1 ⚡1 down to zero agents and zero skills.
  const soleProject = join(dir, 'sole-project')
  await mkdir(soleProject, { recursive: true })
  const soleStateDir = join(agentDir, 'projects', projectStateKey(soleProject), 'senpi-task')
  await mkdir(join(soleStateDir, 'tasks'), { recursive: true })
  await writeFile(join(soleStateDir, 'tasks', 'st_0000000a.json'), JSON.stringify({
    task_id: 'st_0000000a',
    parent_session_id: 'sess-sole',
    root_session_id: 'sess-sole',
    status: 'error',
    failure_kind: 'model_unavailable',
    failure_reason: 'model_not_in_child_profile',
    notification: { run_epoch: 0, notified_epoch: -1 },
    run_start_epoch: 0,
  }))
  const soleEntries: SessionEntry[] = [
    { id: 's', type: 'custom', timestamp: '', customType: 'vargus-settings',
      data: { enabled: true, options: { repo: false, branch: false, status: false } } },
    { id: 'r1', type: 'message', timestamp: '', message: {
      role: 'toolResult', toolCallId: 'c1', toolName: 'task',
      details: {
        mode: 'spawn', task_id: 'st_0000000a', run_epoch: 0, status: 'pending', queue_position: 1,
        skills: { requested: ['audit'], resolved: ['audit'], missing: [] },
      },
    } },
  ]
  const soleHandlers = new Map<string, (event: unknown, ctx: Context) => void | Promise<void>>()
  let soleRow: { render(width: number): string[]; invalidate(): void } | undefined
  let soleOnRender: (() => void) | undefined
  const soleCtx: Context = {
    modelRegistry: { getProviderAuth: async () => undefined },
    mode: 'tui', cwd: soleProject, model: { id: 'gpt-6.1-sol', provider: 'test' }, thinkingLevel: 'high',
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    sessionManager: {
      getSessionId: () => 'sess-sole',
      getEntry: async id => soleEntries.find(entry => entry.id === id),
      getHeader: () => ({ timestamp: '2026-11-14T00:00:00Z' }),
      reduceHistory: async reducer => soleEntries.reduce((state, entry) => reducer.add(state, entry), reducer.initial()),
    },
    ui: {
      setFooter() {},
      setWidget(_key, factory) { soleRow = factory?.({ requestRender() { soleOnRender?.() } }) },
      notify() {},
    },
  }
  const soleApi: OmoApi = {
    on(name, handler) { soleHandlers.set(name, handler); return () => soleHandlers.delete(name) },
    getSubscriptionLimits: () => [],
    onSubscriptionLimits: () => () => {},
    appendEntry() {},
    registerCommand() {},
  }
  vargus(soleApi, {})
  await soleHandlers.get('session_start')?.({}, soleCtx)
  try {
    await new Promise<void>((resolveWait, rejectWait) => {
      const check = () => {
        const current = soleRow?.render(200).join('') ?? ''
        if (!/(?:🤖|⚡|A:|S:)/.test(current)) {
          clearTimeout(timeout)
          soleOnRender = undefined
          resolveWait()
        }
      }
      const timeout = setTimeout(() => {
        soleOnRender = undefined
        rejectWait(new Error(`Timed out waiting for sole refused task to clear; got: ${soleRow?.render(200).join('')}`))
      }, 3000)
      soleOnRender = check
      check()
    })
    assert.doesNotMatch(soleRow?.render(200).join('') ?? '', /🤖|⚡|A:|S:/)
  } finally {
    soleHandlers.get('session_shutdown')?.({}, soleCtx)
  }
})


test('OmO token alert threshold switches from 8M (default) to 2M when toggling includeSubagents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-token-alert-'))
  const savedNoColor = process.env.NO_COLOR
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedHome = process.env.HOME
  const h = host('tui', dir)
  try {
    delete process.env.NO_COLOR
    process.env.HOME = dir
    process.env.OMO_CODING_AGENT_DIR = join(dir, 'agent')
    h.append({
      id: 'm1', type: 'message', timestamp: '2026-11-24T00:00:01Z',
      message: { role: 'assistant', usage: { input: 2_500_000, output: 0, cacheRead: 0, cacheWrite: 0 } },
    })
    h.load()
    await h.event('session_start')
    const colored = makeTheme('omo-violet', false)
    const tokenText = (tone: 'calm' | 'alert', value: string) =>
      colored.paint('label', 'token:') + colored.paint(tone, value)

    assert.ok((h.row?.render(200).join('') ?? '').includes(tokenText('calm', '2.50M')))

    await h.command('config {"includeSubagents":false}')
    assert.ok((h.row?.render(200).join('') ?? '').includes(tokenText('alert', '2.50M')))

    await h.command('config {"includeSubagents":true}')
    assert.ok((h.row?.render(200).join('') ?? '').includes(tokenText('calm', '2.50M')))

    h.append({
      id: 'm2', type: 'message', timestamp: '2026-11-24T00:00:02Z',
      message: { role: 'assistant', usage: { input: 5_494_999, output: 0, cacheRead: 0, cacheWrite: 0 } },
    })
    await h.event('message_end', { message: { role: 'assistant' } })
    assert.ok((h.row?.render(200).join('') ?? '').includes(tokenText('calm', '7.99M')))

    await h.command('config {"includeSubagents":false}')
    assert.ok((h.row?.render(200).join('') ?? '').includes(tokenText('alert', '7.99M')))

    await h.command('config {"includeSubagents":true}')
    assert.ok((h.row?.render(200).join('') ?? '').includes(tokenText('calm', '7.99M')))

    h.append({
      id: 'm3', type: 'message', timestamp: '2026-11-24T00:00:03Z',
      message: { role: 'assistant', usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } },
    })
    await h.event('message_end', { message: { role: 'assistant' } })
    assert.ok((h.row?.render(200).join('') ?? '').includes(tokenText('alert', '8.00M')))
  } finally {
    h.event('session_shutdown')
    if (savedNoColor === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = savedNoColor
    if (savedAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR
    else process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    await rm(dir, { recursive: true, force: true })
  }
})

test('OmO idle 1s timer triggers one requestRender per tick without redundant async redraws', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-idle-render-'))
  const home = join(dir, 'home')
  const agentDir = join(dir, 'agent')
  const project = join(dir, 'project')
  const savedHome = process.env.HOME
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedNoColor = process.env.NO_COLOR
  const hadHome = 'HOME' in process.env
  const hadAgentDir = 'OMO_CODING_AGENT_DIR' in process.env
  const hadNoColor = 'NO_COLOR' in process.env
  t.after(async () => {
    if (hadHome) process.env.HOME = savedHome
    else delete process.env.HOME
    if (hadAgentDir) process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    else delete process.env.OMO_CODING_AGENT_DIR
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
    await rm(dir, { recursive: true, force: true })
  })

  await mkdir(home, { recursive: true })
  await mkdir(project, { recursive: true })
  process.env.HOME = home
  process.env.OMO_CODING_AGENT_DIR = agentDir
  process.env.NO_COLOR = '1'

  let renderCount = 0
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void | Promise<void>>()
  const entries: SessionEntry[] = [
    { id: 'settings', type: 'custom', timestamp: '', customType: 'vargus-settings',
      data: { enabled: true, options: { repo: false, branch: false, status: false, rateLimits: false } } },
  ]
  const memo = new Map<object, { state: unknown; through: number }>()
  const ctx = {
    modelRegistry: { getProviderAuth: async () => undefined },
    mode: 'tui', cwd: project, model: { id: 'gpt-6.1-sol', provider: 'test' }, thinkingLevel: 'high',
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    sessionManager: {
      getSessionId: () => 'sess-idle',
      getEntry: async (id: string) => entries.find(e => e.id === id),
      getHeader: () => ({ timestamp: '2026-11-14T00:00:00Z' }),
      async reduceHistory<S>(reducer: HistoryReducer<S>): Promise<S> {
        await Promise.resolve()
        const previous = memo.get(reducer)
        let state = previous ? previous.state as S : reducer.initial()
        for (let i = previous?.through ?? 0; i < entries.length; i++) state = reducer.add(state, entries[i]!)
        memo.set(reducer, { state, through: entries.length })
        return state
      },
    },
    ui: {
      setFooter() {},
      setWidget(_key: string, factory: ((tui: { requestRender(): void }) => unknown) | undefined) {
        factory?.({ requestRender() { renderCount++ } })
      },
      notify() {},
    },
  }
  const api: OmoApi = {
    on(name, handler) { handlers.set(name, handler as (event: unknown, ctx: unknown) => void); return () => handlers.delete(name) },
    getSubscriptionLimits: () => [],
    onSubscriptionLimits: () => () => {},
    appendEntry() {},
    registerCommand() {},
  }

  t.mock.timers.enable({ apis: ['setInterval'] })
  vargus(api, {})
  await handlers.get('session_start')?.({}, ctx)
  try {
    await new Promise(resolveTick => setTimeout(resolveTick, 30))
    const afterStart = renderCount
    t.mock.timers.tick(1000)
    await new Promise(resolveTick => setTimeout(resolveTick, 30))
    assert.equal(renderCount, afterStart + 1, 'throttled idle subagent scan must not add an extra requestRender')
  } finally {
    handlers.get('session_shutdown')?.({}, ctx)
  }
})

test('OmO updates mainSpawns when a post-start task spawn arrives with malformed run_epoch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-bad-epoch-'))
  const home = join(dir, 'home')
  const agentDir = join(dir, 'agent')
  const project = join(dir, 'project')
  const savedHome = process.env.HOME
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedNoColor = process.env.NO_COLOR
  const hadHome = 'HOME' in process.env
  const hadAgentDir = 'OMO_CODING_AGENT_DIR' in process.env
  const hadNoColor = 'NO_COLOR' in process.env
  t.after(async () => {
    if (hadHome) process.env.HOME = savedHome
    else delete process.env.HOME
    if (hadAgentDir) process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    else delete process.env.OMO_CODING_AGENT_DIR
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
    await rm(dir, { recursive: true, force: true })
  })

  await mkdir(home, { recursive: true })
  await mkdir(project, { recursive: true })
  process.env.HOME = home
  process.env.OMO_CODING_AGENT_DIR = agentDir
  process.env.NO_COLOR = '1'

  let widget: { render(width: number): string[] } | undefined
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void | Promise<void>>()
  const entries: SessionEntry[] = [
    { id: 'settings', type: 'custom', timestamp: '', customType: 'vargus-settings',
      data: { enabled: true, options: { repo: false, branch: false, status: false, rateLimits: false } } },
  ]
  const memo = new Map<object, { state: unknown; through: number }>()
  const ctx = {
    modelRegistry: { getProviderAuth: async () => undefined },
    mode: 'tui', cwd: project, model: { id: 'gpt-6.1-sol', provider: 'test' }, thinkingLevel: 'high',
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    sessionManager: {
      getSessionId: () => 'sess-bad-epoch',
      getEntry: async (id: string) => entries.find(e => e.id === id),
      getHeader: () => ({ timestamp: '2026-11-14T00:00:00Z' }),
      async reduceHistory<S>(reducer: HistoryReducer<S>): Promise<S> {
        await Promise.resolve()
        const previous = memo.get(reducer)
        let state = previous ? previous.state as S : reducer.initial()
        for (let i = previous?.through ?? 0; i < entries.length; i++) state = reducer.add(state, entries[i]!)
        memo.set(reducer, { state, through: entries.length })
        return state
      },
    },
    ui: {
      setFooter() {},
      setWidget(_key: string, factory: ((tui: { requestRender(): void }) => { render(width: number): string[] }) | undefined) {
        widget = factory?.({ requestRender() {} })
      },
      notify() {},
    },
  }
  const api: OmoApi = {
    on(name, handler) { handlers.set(name, handler as (event: unknown, ctx: unknown) => void); return () => handlers.delete(name) },
    getSubscriptionLimits: () => [],
    onSubscriptionLimits: () => () => {},
    appendEntry() {},
    registerCommand() {},
  }

  vargus(api, {})
  await handlers.get('session_start')?.({}, ctx)
  try {
    entries.push({
      id: 'bad-epoch-spawn', type: 'message', timestamp: '', message: {
        role: 'toolResult', toolCallId: 'c1', toolName: 'task',
        details: {
          mode: 'spawn', task_id: 'st_bad_epoch', run_epoch: -1, status: 'pending', queue_position: 1,
          skills: { requested: ['audit'], resolved: ['audit'], missing: [] },
        },
      },
    })
    await handlers.get('tool_execution_end')?.({}, ctx)
    const rendered = widget?.render(200).join('\n') ?? ''
    assert.match(rendered, /🤖1 ⚡1|A:1 S:1/)
  } finally {
    handlers.get('session_shutdown')?.({}, ctx)
  }
})

test('OmO tool_execution_end defers read and grep VCS refreshes to the regular poll while forcing other tools and subagents', async t => {
  const vcsForces: boolean[] = []
  const subForces: boolean[] = []
  t.mock.method(OmoVcs.prototype, 'refresh', async function (this: OmoVcs, _cwd: string, _now?: number, force = false) {
    vcsForces.push(force)
    return this.values
  })
  t.mock.method(OmoSubagents.prototype, 'refresh', async function (this: OmoSubagents, _cwd: string, _sessionId: string, _now?: number, force = false) {
    subForces.push(force)
    return this.snapshot
  })

  const h = host('tui', '/repo', {
    options: { repo: true, branch: true, status: true, includeSubagents: true },
  })
  h.load()
  await h.event('session_start')
  try {
    vcsForces.length = 0
    subForces.length = 0
    await h.event('tool_execution_end', { toolName: 'read' })
    await h.event('tool_execution_end', { toolName: 'grep' })
    await h.event('tool_execution_end', { toolName: 'edit' })
    await h.event('tool_execution_end', { toolName: 'custom_unknown_tool' })
    await h.event('tool_execution_end', {})
    await h.event('tool_execution_end', undefined)
    assert.deepEqual(vcsForces, [false, false, true, true, true, true])
    assert.deepEqual(subForces, [true, true, true, true, true, true])
  } finally {
    h.event('session_shutdown')
  }
})

test('OmO real Git integration skips forced VCS scans on read/grep, refreshes on edit, and picks up external changes on regular poll', async t => {
  const exec = promisify(execFile)
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-entry-vcs-'))
  const home = join(dir, 'home')
  const agentDir = join(dir, 'agent')
  const repoDir = join(dir, 'repo')
  const savedHome = process.env.HOME
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedNoColor = process.env.NO_COLOR
  const hadHome = 'HOME' in process.env
  const hadAgentDir = 'OMO_CODING_AGENT_DIR' in process.env
  const hadNoColor = 'NO_COLOR' in process.env
  t.after(async () => {
    if (hadHome) process.env.HOME = savedHome
    else delete process.env.HOME
    if (hadAgentDir) process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    else delete process.env.OMO_CODING_AGENT_DIR
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
    await rm(dir, { recursive: true, force: true })
  })

  await mkdir(home, { recursive: true })
  await mkdir(repoDir, { recursive: true })
  process.env.HOME = home
  process.env.OMO_CODING_AGENT_DIR = agentDir
  process.env.NO_COLOR = '1'

  const git = (args: string[]) => exec('git', args, {
    cwd: repoDir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  await git(['init', '-b', 'main'])
  await git(['remote', 'add', 'origin', 'https://example.com/demo.git'])
  await writeFile(join(repoDir, 'tracked.txt'), 'one\n')
  await git(['add', '.'])
  await git(['commit', '-m', 'init'])

  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  let onRender: (() => void) | undefined
  const h = host('tui', repoDir, {
    options: { repo: true, branch: true, status: true, includeSubagents: false },
    onRender: () => onRender?.(),
  })
  const lineText = () => h.row?.render(200).join('') ?? ''
  const waitForLine = (pattern: RegExp) => new Promise<string>((resolveWait, rejectWait) => {
    const check = () => {
      const current = lineText()
      if (pattern.test(current)) {
        clearTimeout(timeout)
        onRender = undefined
        resolveWait(current)
      }
    }
    const timeout = setTimeout(() => {
      onRender = undefined
      rejectWait(new Error(`Timed out waiting for ${pattern}; got: ${lineText()}`))
    }, 3000)
    onRender = check
    check()
  })

  h.load()
  await h.event('session_start')
  try {
    await waitForLine(/repo:demo.*branch:main/)
    await writeFile(join(repoDir, 'tracked.txt'), 'two\n')

    now += 450
    await h.event('tool_execution_end', { toolName: 'read' })
    await new Promise(resolveTick => setTimeout(resolveTick, 40))
    assert.doesNotMatch(lineText(), /!1/)

    now += 450
    await h.event('tool_execution_end', { toolName: 'grep' })
    await new Promise(resolveTick => setTimeout(resolveTick, 40))
    assert.doesNotMatch(lineText(), /!1/)

    now += 450
    await h.event('tool_execution_end', { toolName: 'edit' })
    await waitForLine(/!1/)

    await writeFile(join(repoDir, 'external.txt'), 'new\n')
    now += 5000
    await h.event('thinking_level_select')
    await waitForLine(/!1 \?1/)
  } finally {
    h.event('session_shutdown')
  }
})

test('OmO includes cacheWrite across main session and subagent JSONLs while keeping cacheRead excluded', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-entry-cache-write-'))
  const home = join(dir, 'home')
  const agentDir = join(dir, 'agent')
  const project = join(dir, 'project')
  const savedHome = process.env.HOME
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedNoColor = process.env.NO_COLOR
  const hadHome = 'HOME' in process.env
  const hadAgentDir = 'OMO_CODING_AGENT_DIR' in process.env
  const hadNoColor = 'NO_COLOR' in process.env
  t.after(async () => {
    if (hadHome) process.env.HOME = savedHome
    else delete process.env.HOME
    if (hadAgentDir) process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    else delete process.env.OMO_CODING_AGENT_DIR
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
    await rm(dir, { recursive: true, force: true })
  })

  await mkdir(home, { recursive: true })
  await mkdir(project, { recursive: true })
  process.env.HOME = home
  process.env.OMO_CODING_AGENT_DIR = agentDir
  process.env.NO_COLOR = '1'

  const stateDir = join(agentDir, 'projects', projectStateKey(project), 'senpi-task')
  await mkdir(join(stateDir, 'tasks'), { recursive: true })
  await mkdir(join(stateDir, 'children', 'st_00000001', 'sessions', 'st_00000001'), { recursive: true })
  await writeFile(join(stateDir, 'tasks', 'st_00000001.json'), JSON.stringify({
    task_id: 'st_00000001',
    parent_session_id: 'sess-cw',
    root_session_id: 'sess-cw',
    child_session_id: 'sess-child-cw',
    status: 'completed',
  }))
  await writeFile(
    join(stateDir, 'children', 'st_00000001', 'sessions', 'st_00000001', '001.jsonl'),
    JSON.stringify({
      id: 'c1', type: 'message', timestamp: '',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: {} }],
        usage: { input: 42, output: 8_086, cacheRead: 10_000, cacheWrite: 54_136 },
      },
    }) + '\n',
  )

  const entries: SessionEntry[] = [
    { id: 'settings', type: 'custom', timestamp: '', customType: 'vargus-settings',
      data: { enabled: true, options: { repo: false, branch: false, status: false, rateLimits: false } } },
    { id: 'm1', type: 'message', timestamp: '', message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'mt1', name: 'task', arguments: {} }],
      usage: { input: 4, output: 137, cacheRead: 100, cacheWrite: 31_995 },
    } },
    { id: 'r1', type: 'message', timestamp: '', message: {
      role: 'toolResult', toolCallId: 'mt1', toolName: 'task',
      details: { mode: 'spawn', task_id: 'st_00000001', status: 'completed' },
    } },
  ]
  const memo = new Map<object, { state: unknown; through: number }>()
  const handlers = new Map<string, (event: unknown, ctx: Context) => void | Promise<void>>()
  type Context = Parameters<Parameters<OmoApi['on']>[1]>[1]
  let command: Parameters<OmoApi['registerCommand']>[1] | undefined
  let row: { render(width: number): string[]; invalidate(): void } | undefined
  let onRender: (() => void) | undefined
  const ctx: Context = {
    modelRegistry: { getProviderAuth: async () => undefined },
    mode: 'tui', cwd: project, model: { id: 'claude-opus-5-5', provider: 'anthropic' }, thinkingLevel: 'high',
    getContextUsage: () => ({ tokens: 32_099, contextWindow: 200_000, percent: 16 }),
    sessionManager: {
      getSessionId: () => 'sess-cw',
      getEntry: async id => entries.find(entry => entry.id === id),
      getHeader: () => ({ timestamp: '2026-11-14T00:00:00Z' }),
      async reduceHistory<S>(reducer: HistoryReducer<S>): Promise<S> {
        await Promise.resolve()
        const previous = memo.get(reducer)
        let state = previous ? previous.state as S : reducer.initial()
        for (let i = previous?.through ?? 0; i < entries.length; i++) {
          state = reducer.add(state, entries[i]!)
        }
        memo.set(reducer, { state, through: entries.length })
        return state
      },
    },
    ui: {
      setFooter() {},
      setWidget(_key, factory) { row = factory?.({ requestRender() { onRender?.() } }) },
      notify() {},
    },
  }
  const api: OmoApi = {
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
    getSubscriptionLimits: () => [],
    onSubscriptionLimits: () => () => {},
    appendEntry(customType, data) {
      entries.push({ id: String(entries.length), type: 'custom', timestamp: '', customType, data })
    },
    registerCommand(_name, value) { command = value },
  }

  const lineText = () => row?.render(200).join('') ?? ''
  const waitForLine = (pattern: RegExp) => new Promise<string>((resolveWait, rejectWait) => {
    const check = () => {
      const current = lineText()
      if (pattern.test(current)) {
        clearTimeout(timeout)
        onRender = undefined
        resolveWait(current)
      }
    }
    const timeout = setTimeout(() => {
      onRender = undefined
      rejectWait(new Error(`Timed out waiting for ${pattern}; got: ${lineText()}`))
    }, 3000)
    onRender = check
    check()
  })

  vargus(api, {})
  await handlers.get('session_start')?.({}, ctx)
  try {
    // Main (4 + 31,995 + 137 = 32,136) + child (42 + 54,136 + 8,086 = 62,264) = 94,400 -> 94.4k(0.3%).
    await waitForLine(/token:94\.4k\(0\.3%\)/)

    // Toggling includeSubagents off shows main-only tokens (32,136 -> 32.1k(0.3%)).
    await command!.handler('config {"includeSubagents":false}', ctx)
    assert.match(lineText(), /token:32\.1k\(0\.3%\)/)
  } finally {
    handlers.get('session_shutdown')?.({}, ctx)
  }
})
