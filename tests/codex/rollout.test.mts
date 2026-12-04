import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, appendFile, rm, mkdir, readFile, readdir, utimes, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import zlib from 'node:zlib'
import { syncBuiltinESMExports } from 'node:module'
import { RolloutReader, findRollout, readFirstRolloutLine, savedTranscript } from '../../src/hosts/codex/rollout.ts'
import { codexRead } from '../../src/hosts/codex/read.ts'
import { cachedModelDefault } from '../../src/hosts/codex/model-defaults.ts'
import { FooterSettings } from '../../src/hosts/codex/footer.ts'
import { codexLine } from '../../src/cli/codex/line.ts'
import { resolveCodexOptions } from '../../src/hosts/codex/options.ts'
import { processIsRunning } from '../../src/node/process.ts'
import { makeTheme } from '../../src/theme/index.ts'

async function withoutCodexOnPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const empty = join(dir, 'no-codex-bin')
  await mkdir(empty, { recursive: true })
  const priorPath = process.env.PATH
  process.env.PATH = empty
  try { return await fn() }
  finally {
    if (priorPath === undefined) delete process.env.PATH
    else process.env.PATH = priorPath
  }
}

const meta = { type: 'session_meta', payload: { id: 'thread-a', cwd: '/repo', timestamp: '2026-11-08T05:41:17Z' } }
const amount = { input_tokens: 42424, cached_input_tokens: 40000, output_tokens: 777, total_tokens: 43201 }
const count = { type: 'event_msg', payload: { type: 'token_count', info: {
  total_token_usage: amount, last_token_usage: amount, model_context_window: 190000,
}, rate_limits: { limit_id: 'codex', primary: { used_percent: 27.5, window_minutes: 300, resets_at: null } } } }
const settings = { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: 'thread-a',
  thread_settings: { model: 'gpt-6.1-sol', reasoning_effort: 'low', cwd: '/repo' } } }

test('official rollout readings replay cumulative usage, settings and limits without counting user-shell controls', () => {
  const r = new RolloutReader('/unused', 'thread-a', '/repo', '/home/user')
  r.observe(meta); r.observe(settings); r.observe(count); r.observe(count)
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'CommandExecution', id: 'user', source: 'user_shell' } } })
  assert.equal(r.collector.snapshot()!.session.counts.tools, 0)
  const tool = { type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'CommandExecution', id: 'tool', source: 'agent' } } }
  r.observe(tool); r.observe(tool)
  const v = r.collector.snapshot()!
  assert.equal(v.session.model, 'gpt-6.1-sol'); assert.equal(v.session.effort, 'low')
  assert.equal(v.session.counts.tokens, 3201); assert.equal(v.session.counts.tools, 1)
  assert.equal(v.session.contextPercent, 18); assert.partialDeepStrictEqual(v.limits[0], { percent: 27.5 })
  r.observe({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: 'other',
    thread_settings: { model: 'wrong', cwd: '/wrong' } } })
  assert.equal(v.session.model, 'gpt-6.1-sol')
  r.observe({ type: 'compacted', payload: {} }); assert.equal(v.session.contextPercent, undefined)
  r.observe(count); assert.equal(v.session.contextPercent, 18)
})

test('a tool request without fresh usage clears the cache suffix while a duplicate quota update keeps it', () => {
  const r = new RolloutReader('/unused', 'thread-a', '/repo', '/home/user')
  r.observe(meta)
  r.observe(count)
  const session = r.collector.snapshot()!.session
  const hit = session.cacheHitPercent
  assert.equal(Math.round(hit!), 94)
  r.observe(count)
  assert.equal(session.cacheHitPercent, hit)
  r.observe({ type: 'response_item', payload: { type: 'function_call', name: 'tool', call_id: 'c' } })
  r.observe(count)
  r.observe(count)
  assert.equal(session.cacheHitPercent, undefined)
})

test('rollout polling waits for complete UTF-8 JSONL records and selects the exact thread filename', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-rollout-'))
  try {
    await mkdir(join(dir, 'sessions'))
    const file = join(dir, 'sessions', 'rollout-date-thread-a.jsonl')
    await writeFile(file, JSON.stringify(meta) + '\n')
    await writeFile(join(dir, 'sessions', 'rollout-date-thread-b.jsonl'), 'other conversation')
    assert.equal(await withoutCodexOnPath(dir, () => findRollout(dir, 'thread-a')), await realpath(file))
    assert.deepEqual((await readdir(dir)).sort(), ['no-codex-bin', 'sessions'],
      'offline rollout test must not invoke an installed codex binary against the fixture home')
    const r = new RolloutReader(file, 'thread-a', '/repo', dir)
    await r.poll()
    const text = JSON.stringify({ type: 'turn_context', payload: { model: 'model', cwd: '/repo/中文', effort: 'low' } }) + '\n'
    const data = Buffer.from(text), split = data.indexOf(Buffer.from('中文')) + 1
    await appendFile(file, data.subarray(0, split)); await r.poll()
    assert.equal(r.collector.snapshot()!.core.cwd, '/repo')
    await appendFile(file, data.subarray(split)); await r.poll()
    assert.equal(r.collector.snapshot()!.core.cwd, '/repo/中文')
    await appendFile(file, JSON.stringify(count) + '\n'); await r.poll()
    assert.equal(r.collector.snapshot()!.session.counts.tokens, 3201)
    await writeFile(file, ''); await assert.rejects(r.poll(), /replaced/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('Codex effort colour follows the exact model in the current local catalog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-model-default-'))
  try {
    const file = join(dir, 'rollout.jsonl'), catalog = join(dir, 'models_cache.json')
    const theme = makeTheme('graphite', false)
    const r = new RolloutReader(file, 'thread-a', '/repo', dir, cachedModelDefault(dir, () => null))
    const options = resolveCodexOptions({ repo: false, branch: false, status: false })
    const line = codexLine(r.collector, options, theme)
    const calm = theme.paint('label', 'sol:') + theme.paint('calm', 'low')
    const alert = theme.paint('label', 'sol:') + theme.paint('alert', 'low')
    const saveCatalog = (originalSol: string) => writeFile(catalog, JSON.stringify({ models: [
      { slug: 'gpt-6.1-sol', default_reasoning_level: 'low' },
      { slug: 'gpt-6-sol', default_reasoning_level: originalSol },
    ] }))
    await saveCatalog('medium')
    const first = { ...meta, payload: { ...meta.payload, model_provider: 'openai' } }
    await writeFile(file, [first, settings].map(record => JSON.stringify(record) + '\n').join(''))
    await r.poll()
    assert.ok((await line(200)).includes(calm))
    await appendFile(file, JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-sol', cwd: '/repo', effort: 'low' } }) + '\n')
    await r.poll()
    assert.ok((await line(200)).includes(alert))
    await saveCatalog('low')
    await r.poll()
    assert.ok((await line(200)).includes(calm))
    await rm(catalog)
    await r.poll()
    assert.ok((await line(200)).includes(alert))
    await saveCatalog('low')
    await appendFile(file, JSON.stringify({ ...settings, payload: { ...settings.payload,
      thread_settings: { ...settings.payload.thread_settings, model_provider_id: 'local_mock' } } }) + '\n')
    await r.poll()
    assert.ok((await line(200)).includes(alert))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('Codex uses a configured catalog for the saved workspace before the home cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-model-catalog-'))
  try {
    const file = join(dir, 'rollout.jsonl'), catalog = join(dir, 'configured.json')
    const model = 'gpt-6.1-sol'
    const models = (effort: string) => JSON.stringify({ models: [{ slug: model, default_reasoning_level: effort }] })
    await writeFile(join(dir, 'models_cache.json'), models('low'))
    await writeFile(catalog, models('xhigh'))
    const footer = new FooterSettings(async cwd => ({ selection: null, modelCatalog: cwd === '/custom' ? catalog : null }))
    await footer.preload(['/repo', '/custom'])
    const reader = new RolloutReader(file, 'thread-a', '/repo', dir,
      cachedModelDefault(dir, cwd => footer.modelCatalog(cwd)))
    const theme = makeTheme('graphite', false)
    const options = resolveCodexOptions({ repo: false, branch: false, status: false })
    const line = codexLine(reader.collector, options, theme)
    const context = (cwd: string, effort: string) => JSON.stringify({ type: 'turn_context', payload: { model, cwd, effort } }) + '\n'
    const first = { ...meta, payload: { ...meta.payload, model_provider: 'openai' } }
    await writeFile(file, JSON.stringify(first) + '\n' + context('/repo', 'low'))
    await reader.poll()
    assert.ok((await line(200)).includes(theme.paint('calm', 'low')))
    await appendFile(file, context('/custom', 'high'))
    await reader.poll()
    assert.ok((await line(200)).includes(theme.paint('alert', 'high')))
    await rm(catalog)
    await appendFile(file, context('/custom', 'low'))
    await reader.poll()
    assert.ok((await line(200)).includes(theme.paint('alert', 'low')))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('Fast selection follows thread settings and survives same-model turn contexts', () => {
  const r = new RolloutReader('/unused', 'thread-a', '/repo', '/home/user')
  r.observe(meta)
  const v = r.collector.snapshot()!
  assert.equal(v.session.fast, undefined)
  const select = (service_tier: string | null | undefined, thread_id = 'thread-a') => r.observe({
    ...settings, payload: { ...settings.payload, thread_id, thread_settings: { ...settings.payload.thread_settings, service_tier } },
  })
  select('priority')
  assert.equal(v.session.fast, true)
  r.observe({ type: 'turn_context', payload: { model: 'gpt-6.1-sol', cwd: '/repo', effort: 'max' } })
  assert.equal(v.session.fast, true)
  select('default', 'other')
  assert.equal(v.session.fast, true)
  for (const tier of ['default', null, undefined, 'flex', 'ultrafast']) {
    select(tier)
    assert.equal(v.session.fast, false)
    select('fast')
    assert.equal(v.session.fast, true)
  }
  r.observe({ type: 'turn_context', payload: { model: 'gpt-6-luna', cwd: '/repo' } })
  assert.equal(v.session.fast, undefined)
})

test('recorded subagent starts count once without changing tool totals or summing child histories', () => {
  const r = new RolloutReader('/unused', 'thread-a', '/repo', '/home/user')
  r.observe(meta)
  const item = (id: string, extra: Record<string, unknown>) => ({ type: 'event_msg', payload: {
    type: 'item_completed', thread_id: 'thread-a', item: { id, ...extra },
  } })
  const spawn = item('first', { type: 'SubAgentActivity', kind: 'started', agent_thread_id: 'child' })
  r.observe(spawn); r.observe(spawn)
  r.observe(item('first', { type: 'CollabAgentToolCall', tool: 'spawn_agent', status: 'completed' }))
  r.observe(item('second', { type: 'CollabAgentToolCall', tool: 'spawn_agent', status: 'completed' }))
  r.observe(item('failed', { type: 'CollabAgentToolCall', tool: 'spawn_agent', status: 'failed' }))
  r.observe(item('interaction', { type: 'SubAgentActivity', kind: 'interacted' }))
  r.observe({ type: 'event_msg', payload: { ...spawn.payload, thread_id: 'child', item: { ...spawn.payload.item, id: 'nested' } } })
  assert.deepEqual(r.collector.snapshot()!.session.counts, { tokens: 0, tools: 0, agents: 2, skills: 0 })
})

test('skill loads use marked injections or successful catalogued reads, once per skill per turn', () => {
  const r = new RolloutReader('/unused', 'thread-a', '/repo', '/home/user')
  r.observe(meta)
  const start = (turn_id: string) => r.observe({ type: 'event_msg', payload: { type: 'task_started', turn_id } })
  const message = (role: string, kind: string, text: string, turn_id = 'one') => r.observe({ type: 'response_item', payload: {
    type: 'message', role, content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id, content_item_kinds: [kind] },
  } })
  message('developer', 'host_skills.instructions', '<skills_instructions>\n### Skill roots\n- `r0` = `/repo/.agents/skills`\n### Available skills\n- alpha: Fixture. (file: r0/alpha/SKILL.md)\n- beta: Fixture. (file: /repo/.agents/skills/beta/SKILL.md)\n</skills_instructions>')
  start('one')
  const injection = '<skill>\n<name>alpha</name>\n<path>/repo/.agents/skills/alpha/SKILL.md</path>\ninstructions\n</skill>'
  message('user', 'skills.selected_skill_instructions', injection)
  message('user', 'skills.selected_skill_instructions', injection)
  message('user', 'user.text', injection.replaceAll('alpha', 'beta'))
  const read = (path: string, id = path, extra: Record<string, unknown> = {}, thread_id = 'thread-a', turn_id = 'one') => r.observe({ type: 'event_msg', payload: {
    type: 'item_completed', thread_id, turn_id, item: { id, type: 'CommandExecution', source: 'unified_exec_startup',
      cwd: pathToFileURL(resolve('/repo')).href, parsed_cmd: [{ type: 'read', path }], status: 'completed', exit_code: 0, ...extra },
  } })
  read('.agents/skills/alpha/SKILL.md')
  read('.agents/skills/beta/SKILL.md', 'failed', { exit_code: 1 })
  read('.agents/skills/beta/SKILL.md', 'child', {}, 'child')
  read('.agents/skills/beta/SKILL.md', 'control', { source: 'user_shell' })
  read('/other/SKILL.md')
  read('.agents/skills/alpha/references/details.md')
  assert.equal(r.collector.snapshot()!.session.counts.skills, 1)
  read('.agents/skills/beta/SKILL.md'); read('.agents/skills/beta/SKILL.md')
  assert.equal(r.collector.snapshot()!.session.counts.skills, 2)
  start('two')
  read('.agents/skills/alpha/SKILL.md', 'later', {}, 'thread-a', 'two')
  message('user', 'skills.selected_skill_instructions', injection, 'two')
  assert.equal(r.collector.snapshot()!.session.counts.skills, 3)
})

test('mixed-thread history omits agent and skill counts across later polling retries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-mixed-history-'))
  const file = join(dir, 'history.jsonl')
  const start = (turn_id: string) => ({ type: 'event_msg', payload: { type: 'task_started', turn_id } })
  const injection = (turn_id: string) => ({ type: 'response_item', payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text', text: '<skill>\n<name>alpha</name>\n<path>/repo/alpha/SKILL.md</path>\ninstructions\n</skill>' }],
    internal_chat_message_metadata_passthrough: { turn_id, content_item_kinds: ['skills.selected_skill_instructions'] },
  } })
  const spawn = (id: string) => ({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'SubAgentActivity', kind: 'started', id },
  } })
  const jsonl = (records: unknown[]) => records.map(record => JSON.stringify(record) + '\n').join('')
  try {
    await writeFile(file, jsonl([meta, start('own'), injection('own'), spawn('own')]))
    const r = new RolloutReader(file, 'thread-a', '/repo', dir)
    await r.poll()
    assert.equal(r.collector.snapshot()!.session.counts.skills, 1)
    assert.equal(r.collector.snapshot()!.session.counts.agents, 1)
    await appendFile(file, jsonl([{ ...meta, payload: { ...meta.payload, id: 'parent' } }, start('copied'), injection('copied')]))
    await assert.rejects(r.poll(), /another Codex thread/)
    assert.equal(r.collector.snapshot()!.session.counts.skills, 0)
    assert.equal(r.collector.snapshot()!.session.counts.agents, 0)
    // Later appends also keep agent and skill counts omitted once counters are unattributed.
    await appendFile(file, jsonl([start('later'), injection('later'), spawn('later')]))
    await r.poll(); await r.poll()
    assert.equal(r.collector.snapshot()!.session.counts.skills, 0)
    assert.equal(r.collector.snapshot()!.session.counts.agents, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('paginated child history skips the inherited prefix but retains its skill catalog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-child-history-'))
  const file = join(dir, 'history.jsonl')
  const childMeta = { ...meta, ordinal: 0, payload: { ...meta.payload,
    history_mode: 'paginated', subagent_history_start_ordinal: 8 } }
  const message = (role: string, kind: string, text: string) => ({ type: 'response_item', payload: {
    type: 'message', role, content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id: 'parent-turn', content_item_kinds: [kind] },
  } })
  const rows = [childMeta,
    { ...meta, payload: { ...meta.payload, id: 'parent' } },
    { type: 'turn_context', payload: { model: 'parent-model', cwd: '/parent' } },
    count,
    message('developer', 'host_skills.instructions', '- alpha: Fixture. (file: /repo/alpha/SKILL.md)'),
    message('user', 'skills.selected_skill_instructions', '<skill>\n<name>alpha</name>\n<path>/repo/alpha/SKILL.md</path>\ninstructions\n</skill>'),
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'parent-turn' } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: 'parent', item: { type: 'CommandExecution', id: 'parent-tool' } } },
    settings,
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'child-turn' } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a', turn_id: 'child-turn',
      item: { type: 'CommandExecution', id: 'own-read', source: 'agent', cwd: '/repo',
        parsed_cmd: [{ type: 'read', path: 'alpha/SKILL.md' }], exit_code: 0, status: 'completed' } } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
      item: { type: 'SubAgentActivity', id: 'own-spawn', kind: 'started' } } },
    count,
  ].map((record, ordinal) => ({ ...record, ordinal }))
  const jsonl = (records: unknown[]) => records.map(r => JSON.stringify(r) + '\n').join('')
  try {
    await writeFile(file, jsonl(rows.slice(0, 8)))
    const r = new RolloutReader(file, 'thread-a', '/repo', dir)
    await r.poll(); await r.poll()
    assert.equal(r.collector.snapshot()!.session.model, undefined)
    assert.deepEqual(r.collector.snapshot()!.session.counts, { tokens: 0, tools: 0, agents: 0, skills: 0 })
    await appendFile(file, jsonl(rows.slice(8)))
    await r.poll(); await r.poll()
    const v = r.collector.snapshot()!
    assert.equal(v.core.cwd, '/repo'); assert.equal(v.session.model, 'gpt-6.1-sol')
    assert.deepEqual(v.session.counts, { tokens: 3201, tools: 1, agents: 1, skills: 1 })
    const replay = new RolloutReader(file, 'thread-a', '/repo', dir)
    await replay.poll()
    assert.deepEqual(replay.collector.snapshot()!.session, v.session)
    // An ordinal-less append must not reopen attribution on the next retry.
    await appendFile(file, jsonl([count]))
    await assert.rejects(r.poll(), /valid ordinal/)
    await appendFile(file, jsonl([{ ...count, ordinal: rows.length }]))
    await assert.rejects(r.poll(), /valid ordinal/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})


test('Codex reported path selects the current session-suffixed history, not the newest filename', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'vargus-rollout-alias-')), priorPath = process.env.PATH
  const readDirectory = fs.promises.readdir
  let scans = 0
  const scan = t.mock.method(fs.promises, 'readdir', (...args: Parameters<typeof readDirectory>) => {
    if (args[0] === join(dir, 'sessions')) scans++
    return Reflect.apply(readDirectory, fs.promises, args)
  })
  syncBuiltinESMExports()
  try {
    await mkdir(join(dir, 'sessions')); await mkdir(join(dir, 'bin'))
    const old = join(dir, 'sessions', 'rollout-date-thread-a.jsonl')
    const current = join(dir, 'sessions', 'rollout-date-thread-a_11111111-1111-1111-1111-111111111111.jsonl')
    for (const file of [old, current]) await writeFile(file, JSON.stringify(meta) + '\n')
    await utimes(old, new Date('2030-01-01'), new Date('2030-01-01'))
    await utimes(current, new Date('2020-01-01'), new Date('2020-01-01'))
    const reported = join(dir, 'reported.json'), requests = join(dir, 'requests.jsonl'), unavailable = join(dir, 'unavailable')
    await writeFile(reported, JSON.stringify({ id: 'thread-a', path: current, ephemeral: false }))
    await writeFile(join(dir, 'bin', 'codex'), `#!${process.execPath}
const fs=require('node:fs'),r=require('node:readline').createInterface({input:process.stdin});r.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize')console.log(JSON.stringify({id:m.id,result:{}}));else{fs.appendFileSync(${JSON.stringify(requests)},JSON.stringify({method:m.method,params:m.params})+'\\n');console.log(JSON.stringify({id:m.id,...(fs.existsSync(${JSON.stringify(unavailable)})?{error:{message:'metadata unavailable'}}:{result:{thread:JSON.parse(fs.readFileSync(${JSON.stringify(reported)},'utf8'))}})}));}});
`, { mode: 0o755 })
    process.env.PATH = join(dir, 'bin') + ':' + priorPath
    assert.equal(await findRollout(dir, 'thread-a'), current)
    await writeFile(reported, JSON.stringify({ id: 'thread-a', path: old, ephemeral: false }))
    assert.equal(await findRollout(dir, 'thread-a'), old, 'the API pointer can move to an older-named file too')
    const calls = (await readFile(requests, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(calls.map(c => c.method), ['thread/read', 'thread/read'])
    assert.ok(calls.every(c => c.params.includeTurns === false))
    assert.equal(scans, 0, 'successful metadata reads do not enumerate saved sessions')
    await writeFile(reported, JSON.stringify({ id: 'thread-a', path: current, ephemeral: true }))
    await assert.rejects(findRollout(dir, 'thread-a'), /Ephemeral/)
    await writeFile(current, JSON.stringify({ ...meta, payload: { ...meta.payload, id: 'thread-b' } }) + '\n')
    await writeFile(reported, JSON.stringify({ id: 'thread-a', path: current, ephemeral: false }))
    await assert.rejects(findRollout(dir, 'thread-a'), /another Codex thread/)
    await rm(current)
    await writeFile(unavailable, '')
    assert.equal(await findRollout(dir, 'thread-a'), old, 'a failed RPC still uses the single matching filename')
    assert.equal(scans, 1, 'positive control: RPC failure reaches the recursive fallback scan')
  } finally {
    scan.mock.restore()
    syncBuiltinESMExports()
    if (priorPath === undefined) delete process.env.PATH
    else process.env.PATH = priorPath
    await rm(dir, { recursive: true, force: true })
  }
})


test('saved model-specific quota metadata selects the named bucket before the general quota', () => {
  const r = new RolloutReader('/unused', 'thread-a', '/repo', '/home/user')
  r.observe(meta); r.observe(settings); r.observe(count)
  assert.partialDeepStrictEqual(r.collector.snapshot()!.limits[0], { percent: 27.5 })
  r.observe({ type: 'event_msg', payload: { type: 'token_count', rate_limits: {
    limit_id: 'model-pool', normal_model_slug: 'gpt-6.1-sol',
    primary: { used_percent: 73, window_minutes: 300, resets_at: null },
  } } })
  assert.partialDeepStrictEqual(r.collector.snapshot()!.limits[0], { percent: 73 })
  r.observe({ ...settings, payload: { ...settings.payload, thread_settings: { ...settings.payload.thread_settings, model: 'gpt-6-luna' } } })
  assert.partialDeepStrictEqual(r.collector.snapshot()!.limits[0], { percent: 27.5 })
})

test('Codex rollout computes decode t/s from model item spans and token_usage_record', () => {
  const r = new RolloutReader('/unused', 'thread-a', '/repo', '/home/user')
  r.observe(meta)
  r.observe(settings)
  // Reasoning (400ms) + mid-step quota-only token_count (info: null) + AgentMessage (600ms) => 1000ms for 150 tokens => 150t/s
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'Reasoning', id: 'rs1' }, started_at_ms: 1000, completed_at_ms: 1400 } })
  r.observe({ type: 'response_item', payload: { type: 'reasoning', id: 'rs1' } })
  r.observe({ type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { limit_id: 'codex' } } })
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'AgentMessage', id: 'm1' }, started_at_ms: 1400, completed_at_ms: 2000 } })
  r.observe({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'm1' } })
  r.observe({ type: 'token_usage_record', payload: { thread_id: 'thread-a', usage: { output_tokens: 150 } } })
  r.observe(count)
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, 150)

  // Incoming inter-agent mailbox message (response_item type:"agent_message") before task_complete
  // is input, not model output, and must keep both cache hit and t/s intact.
  r.observe({ type: 'response_item', payload: { type: 'agent_message', author: '/root/child', recipient: '/root',
    content: [{ type: 'input_text', text: 'FINAL_ANSWER' }] } })
  r.observe({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, 150)
  assert.notEqual(r.collector.snapshot()!.session.cacheHitPercent, undefined)

  // Reasoning (400ms) + trailing client function_call (+300ms) => 700ms for 140 tokens => 200t/s
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'Reasoning', id: 'rs2' }, started_at_ms: 5000, completed_at_ms: 5400 } })
  r.observe({ type: 'response_item', payload: { type: 'reasoning', id: 'rs2' } })
  r.observe({ type: 'response_item', timestamp: new Date(5700).toISOString(),
    payload: { type: 'function_call', name: 'exec_command', call_id: 'c1' } })
  r.observe({ type: 'token_usage_record', payload: { thread_id: 'thread-a', usage: { output_tokens: 140 } } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, 200)
  r.observe({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1' } })

  // Pure function_call-only step (no started_at_ms) and 0ms burst preserve prior rate.
  r.observe({ type: 'response_item', timestamp: new Date(7000).toISOString(),
    payload: { type: 'function_call', name: 'exec_command', call_id: 'c2' } })
  r.observe({ type: 'token_usage_record', payload: { thread_id: 'thread-a', usage: { output_tokens: 30 } } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, 200)
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'AgentMessage', id: 'burst' }, started_at_ms: 8000, completed_at_ms: 8000 } })
  r.observe({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'burst' } })
  r.observe({ type: 'token_usage_record', payload: { thread_id: 'thread-a', usage: { output_tokens: 80 } } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, 200)
  r.observe(count)
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, 200)

  // Missing usage (new model output followed by stale repeated token_count) clears rate.
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'AgentMessage', id: 'nousage' }, started_at_ms: 9000, completed_at_ms: 9600 } })
  r.observe({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'nousage' } })
  r.observe(count)
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, undefined)

  // Fallback without token_usage_record across function_call_output -> token_count.
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'Reasoning', id: 'rs3' }, started_at_ms: 10_000, completed_at_ms: 10_600 } })
  r.observe({ type: 'response_item', payload: { type: 'reasoning', id: 'rs3' } })
  r.observe({ type: 'response_item', timestamp: new Date(11_000).toISOString(),
    payload: { type: 'function_call', name: 'exec_command', call_id: 'c3' } })
  r.observe({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c3' } })
  const nextTotal = { input_tokens: 50000, cached_input_tokens: 45000, output_tokens: 877, total_tokens: 50877 }
  const nextLast = { input_tokens: 7576, cached_input_tokens: 5000, output_tokens: 100, total_tokens: 7676 }
  r.observe({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: nextTotal, last_token_usage: nextLast, model_context_window: 190000,
  } } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, 100)

  // Abandoned fallback duration from a step missing both token_usage_record and token_count
  // must not leak into a subsequent pure function_call step's token_count.
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'Reasoning', id: 'rs-abandoned' }, started_at_ms: 11_100, completed_at_ms: 11_700 } })
  r.observe({ type: 'response_item', payload: { type: 'reasoning', id: 'rs-abandoned' } })
  r.observe({ type: 'response_item', timestamp: new Date(11_900).toISOString(),
    payload: { type: 'function_call', name: 'exec_command', call_id: 'c-abandoned' } })
  r.observe({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-abandoned' } })
  r.observe({ type: 'response_item', timestamp: new Date(12_000).toISOString(),
    payload: { type: 'function_call', name: 'exec_command', call_id: 'c-next' } })
  r.observe({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { ...nextTotal, output_tokens: 977, total_tokens: 50977 },
    last_token_usage: { ...nextLast, output_tokens: 100 },
    model_context_window: 190000,
  } } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, 100)

  // Quota-only update keeps the rate; task_complete after usage-less output clears it.
  r.observe({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { limit_id: 'codex' } } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, 100)
  r.observe({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'no-tc' } })
  r.observe({ type: 'token_usage_record', payload: { thread_id: 'thread-a', usage: { output_tokens: 0 } } })
  r.observe({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2' } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, undefined)

  // Compaction, model switch, and Fast toggle (including undefined -> priority) each clear rate.
  const recordRate = (id: string, startMs: number) => {
    r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
      item: { type: 'Plan', id }, started_at_ms: startMs, completed_at_ms: startMs + 1000 } })
    r.observe({ type: 'response_item', payload: { type: 'message', role: 'assistant', id } })
    r.observe({ type: 'token_usage_record', payload: { thread_id: 'thread-a', usage: { output_tokens: 100 } } })
    assert.equal(r.collector.snapshot()!.session.tokensPerSecond, 100)
  }
  recordRate('p1', 12_000)
  r.observe({ type: 'compacted', payload: {} })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, undefined)

  recordRate('p2', 14_000)
  r.observe({ type: 'turn_context', payload: { model: 'gpt-6-luna', cwd: '/repo', effort: 'high' } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, undefined)
  assert.equal(r.collector.snapshot()!.session.fast, undefined)

  recordRate('p3', 16_000)
  r.observe({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: 'thread-a',
    thread_settings: { model: 'gpt-6-luna', cwd: '/repo', service_tier: 'priority' } } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, undefined)

  recordRate('p4', 18_000)
  r.observe({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: 'thread-a',
    thread_settings: { model: 'gpt-6-luna', cwd: '/repo', service_tier: 'default' } } })
  assert.equal(r.collector.snapshot()!.session.tokensPerSecond, undefined)
})

test('RolloutReader.attributable gates clean, paginated, mixed and replaced-then-regrown transcripts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-attributable-'))
  const jsonl = (records: unknown[]) => records.map(r => JSON.stringify(r) + '\n').join('')
  try {
    // 1. Clean transcript: false before session_meta, true after, then latches false if replaced even after regrowing.
    const cleanFile = join(dir, 'clean.jsonl')
    await writeFile(cleanFile, '')
    const clean = new RolloutReader(cleanFile, 'thread-a', '/repo', dir)
    assert.equal(clean.attributable, false)
    await clean.poll(false)
    assert.equal(clean.attributable, false)
    await writeFile(cleanFile, jsonl([meta, count]))
    await clean.poll(false)
    assert.equal(clean.attributable, true)
    assert.equal(clean.collector.snapshot()!.session.counts.tokens, 3201)
    // Shrink file to trigger replacement detection, then regrow beyond previous offset.
    await writeFile(cleanFile, '')
    await assert.rejects(clean.poll(false), /replaced/)
    assert.equal(clean.attributable, false)
    await writeFile(cleanFile, jsonl([meta, count, count, count]))
    await assert.rejects(clean.poll(false), /replaced/, 'replaced-file error must stay latched after later growth')
    assert.equal(clean.attributable, false)

    // 2. Paginated forked child stays attributable until an ordinal-less record arrives.
    const paginatedFile = join(dir, 'paginated.jsonl')
    const childMeta = { ...meta, ordinal: 0, payload: { ...meta.payload,
      history_mode: 'paginated', subagent_history_start_ordinal: 2 } }
    await writeFile(paginatedFile, jsonl([
      childMeta,
      { ...meta, ordinal: 1, payload: { ...meta.payload, id: 'parent' } },
      { ...count, ordinal: 2 },
    ]))
    const paginated = new RolloutReader(paginatedFile, 'thread-a', '/repo', dir)
    await paginated.poll(false)
    assert.equal(paginated.attributable, true)
    assert.equal(paginated.collector.snapshot()!.session.counts.tokens, 3201)
    await appendFile(paginatedFile, jsonl([count]))
    await assert.rejects(paginated.poll(false), /valid ordinal/)
    assert.equal(paginated.attributable, false)

    // 3. Non-paginated mixed child flips attributable to false and stays false after clean appends.
    const mixedFile = join(dir, 'mixed.jsonl')
    await writeFile(mixedFile, jsonl([meta, { ...meta, payload: { ...meta.payload, id: 'parent' } }]))
    const mixed = new RolloutReader(mixedFile, 'thread-a', '/repo', dir)
    await assert.rejects(mixed.poll(false), /another Codex thread/)
    assert.equal(mixed.attributable, false)
    await appendFile(mixedFile, jsonl([count]))
    await mixed.poll(false)
    assert.equal(mixed.attributable, false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('RolloutReader.poll(false) skips modelDefault lookups and poll(true) resolves them on unchanged file size', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-poll-default-'))
  try {
    const file = join(dir, 'rollout.jsonl')
    const first = { ...meta, payload: { ...meta.payload, model_provider: 'openai' } }
    await writeFile(file, [first, settings].map(record => JSON.stringify(record) + '\n').join(''))
    let lookups = 0
    const modelDefault = async (model: string, cwd: string) => {
      lookups++
      assert.equal(model, 'gpt-6.1-sol')
      assert.equal(cwd, '/repo')
      return 'high'
    }
    const reader = new RolloutReader(file, 'thread-a', '/repo', dir, modelDefault)
    await reader.poll(false)
    assert.equal(lookups, 0)
    assert.equal(reader.collector.snapshot()!.session.defaultEffort, undefined)
    await reader.poll(false)
    assert.equal(lookups, 0)
    // Promoting the reader to active view resolves defaultEffort even when file size has not changed.
    await reader.poll(true)
    assert.equal(lookups, 1)
    assert.equal(reader.collector.snapshot()!.session.defaultEffort, 'high')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('corrupt or malformed JSONL records latch a permanent history error and drop attribution', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-rollout-corrupt-'))
  const jsonl = (records: unknown[]) => records.map(r => JSON.stringify(r) + '\n').join('')
  const nextCount = {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: 50000, cached_input_tokens: 40000, output_tokens: 1000, total_tokens: 51000 },
        last_token_usage: { input_tokens: 50000, cached_input_tokens: 40000, output_tokens: 1000, total_tokens: 51000 },
        model_context_window: 190000,
      },
    },
  }
  try {
    // 1. Mid-chunk corrupt JSON followed by trailing valid record stays latched across same-size and appended polls.
    const brokenFile = join(dir, 'broken.jsonl')
    await writeFile(brokenFile, jsonl([meta, count]) + '{broken\n' + jsonl([nextCount]))
    const broken = new RolloutReader(brokenFile, 'thread-a', '/repo', dir)
    await assert.rejects(broken.poll(false), /invalid JSON/)
    assert.equal(broken.attributable, false)
    await assert.rejects(broken.poll(false), /invalid JSON/, 'unchanged file size must stay latched')
    assert.equal(broken.attributable, false)
    await appendFile(brokenFile, jsonl([nextCount]))
    await assert.rejects(broken.poll(false), /invalid JSON/, 'later appends must stay latched')
    assert.throws(() => broken.observe(count), /invalid JSON/)

    // 2. Non-object JSONL values and typeless JSON objects latch invalid record error.
    for (const [name, badLine] of [
      ['null', 'null\n'],
      ['array', '[]\n'],
      ['number', '42\n'],
      ['string', '"oops"\n'],
      ['boolean', 'true\n'],
      ['empty-object', '{}\n'],
      ['missing-type', '{"foo":1}\n'],
      ['non-string-type', '{"type":123}\n'],
      ['empty-type', '{"type":""}\n'],
    ] as const) {
      const file = join(dir, `${name}.jsonl`)
      await writeFile(file, jsonl([meta, count]) + badLine + jsonl([nextCount]))
      const reader = new RolloutReader(file, 'thread-a', '/repo', dir)
      await assert.rejects(reader.poll(false), /invalid record/)
      assert.equal(reader.attributable, false)
      await assert.rejects(reader.poll(false), /invalid record/)
      assert.equal(reader.attributable, false)
    }

    // 3. Structurally malformed record throwing inside observe() latches invalid record error
    //    via both poll() and direct observe(), including after a prior foreign session_meta.
    const malformedFile = join(dir, 'malformed.jsonl')
    await writeFile(malformedFile, jsonl([meta, count, { type: 'event_msg' }, nextCount]))
    const malformed = new RolloutReader(malformedFile, 'thread-a', '/repo', dir)
    await assert.rejects(malformed.poll(false), /invalid record/)
    assert.equal(malformed.attributable, false)
    await assert.rejects(malformed.poll(false), /invalid record/)

    const direct = new RolloutReader('/unused', 'thread-a', '/repo', dir)
    direct.observe(meta)
    assert.equal(direct.attributable, true)
    assert.throws(() => direct.observe({ type: 'event_msg' } as any), /invalid record/)
    assert.equal(direct.attributable, false)
    assert.throws(() => direct.observe(count), /invalid record/)

    const mixedThenMalformed = join(dir, 'mixed-malformed.jsonl')
    await writeFile(mixedThenMalformed, jsonl([
      meta,
      { ...meta, payload: { ...meta.payload, id: 'parent' } },
      { type: 'event_msg' },
      nextCount,
    ]))
    const reader = new RolloutReader(mixedThenMalformed, 'thread-a', '/repo', dir)
    await assert.rejects(reader.poll(false), /another Codex thread/)
    assert.equal(reader.attributable, false)
    // Next poll on unchanged size drains buffered records and hits the malformed record.
    await assert.rejects(reader.poll(false), /invalid record/)
    await assert.rejects(reader.poll(false), /invalid record/)

    // 4. Valid Codex records with UNC or malformed file:// URLs in skill/read paths must not falsely latch.
    const urlFile = join(dir, 'urls.jsonl')
    const localSkill = pathToFileURL(resolve('alpha/SKILL.md')).href
    const relativeRead = (id: string, cwd: string) => ({ type: 'event_msg', payload: {
      type: 'item_completed', thread_id: 'thread-a', turn_id: 'u1', item: {
        id, cwd, type: 'CommandExecution', source: 'agent', status: 'completed', exit_code: 0,
        parsed_cmd: [{ type: 'read', path: 'alpha/SKILL.md' }],
      },
    } })
    await writeFile(urlFile, jsonl([
      meta,
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'u1' } },
      { type: 'response_item', payload: {
        type: 'message', role: 'developer',
        content: [{ type: 'input_text', text: `- remote: Fixture. (file: file://example.com/share/SKILL.md)\n- bad: Fixture. (file: file://%ZZ/SKILL.md)\n- local: Fixture. (file: ${localSkill})` }],
        internal_chat_message_metadata_passthrough: { turn_id: 'u1', content_item_kinds: ['host_skills.instructions'] },
      } },
      { type: 'response_item', payload: {
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: '<skill>\n<name>bad</name>\n<path>file://%ZZ/SKILL.md</path>\n</skill>' }],
        internal_chat_message_metadata_passthrough: { turn_id: 'u1', content_item_kinds: ['skills.selected_skill_instructions'] },
      } },
      { type: 'event_msg', payload: {
        type: 'item_completed', thread_id: 'thread-a', turn_id: 'u1',
        item: {
          id: 'cmd-url', type: 'CommandExecution', source: 'agent',
          cwd: 'file://example.com/share/repo',
          parsed_cmd: [
            { type: 'read', path: 'file://example.com/share/SKILL.md' },
            { type: 'read', path: 'file://%ZZ/SKILL.md' },
            { type: 'read', path: 'alpha/SKILL.md' },
          ],
          status: 'completed', exit_code: 0,
        },
      } },
      relativeRead('invalid-base', 'file://%ZZ/repo'), count,
    ]))
    const urlReader = new RolloutReader(urlFile, 'thread-a', '/repo', dir)
    await urlReader.poll(false)
    assert.equal(urlReader.attributable, true)
    assert.equal(urlReader.collector.snapshot()!.session.counts.tokens, 3201)
    const uncLoads = process.platform === 'win32' ? 1 : 0
    assert.equal(urlReader.collector.snapshot()!.session.counts.tools, 2)
    assert.equal(urlReader.collector.snapshot()!.session.counts.skills, uncLoads)
    await appendFile(urlFile, jsonl([relativeRead('valid-base', pathToFileURL(process.cwd()).href)]))
    await urlReader.poll(false)
    assert.equal(urlReader.collector.snapshot()!.session.counts.skills, uncLoads + 1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('buffered complete records after foreign session_meta drain on unchanged size and across 64 KiB UTF-8 splits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-rollout-drain-'))
  const jsonl = (records: unknown[]) => records.map(r => JSON.stringify(r) + '\n').join('')
  try {
    // 1. Same-chunk trailing record after foreign session_meta drains on poll 2 without file growth,
    //    and blank CRLF lines are ignored cleanly.
    const file = join(dir, 'same-size.jsonl')
    await writeFile(file, jsonl([meta]) + '\r\n' + jsonl([{ ...meta, payload: { ...meta.payload, id: 'parent' } }, count]))
    const reader = new RolloutReader(file, 'thread-a', '/repo', dir)
    await assert.rejects(reader.poll(false), /another Codex thread/)
    assert.equal(reader.attributable, false)
    assert.equal(reader.collector.snapshot()!.session.counts.tokens, 0)
    await reader.poll(false)
    assert.equal(reader.attributable, false)
    assert.equal(reader.collector.snapshot()!.session.counts.tokens, 3201)

    // 2. Multi-chunk (>64 KiB) read with foreign session_meta in chunk 1 and a split UTF-8 record across 64 KiB.
    const chunkedFile = join(dir, 'chunked.jsonl')
    const prefix = jsonl([meta, { ...meta, payload: { ...meta.payload, id: 'parent' } }])
    const tailRecord = JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.1-sol', cwd: '/repo/中文', effort: 'low' } }) + '\n'
    const utf8ByteOffset = Buffer.from(tailRecord).indexOf(Buffer.from('中文')) + 1
    const fillerBase = JSON.stringify({ type: 'note', payload: { pad: '' } }) + '\n'
    const padNeeded = 65536 - Buffer.byteLength(prefix) - Buffer.byteLength(fillerBase) - utf8ByteOffset
    assert.ok(padNeeded > 0)
    const filler = JSON.stringify({ type: 'note', payload: { pad: 'x'.repeat(padNeeded) } }) + '\n'
    await writeFile(chunkedFile, prefix + filler + tailRecord + jsonl([count]))
    const chunked = new RolloutReader(chunkedFile, 'thread-a', '/repo', dir)
    await assert.rejects(chunked.poll(false), /another Codex thread/)
    assert.equal(chunked.attributable, false)
    await chunked.poll(false)
    assert.equal(chunked.attributable, false)
    assert.equal(chunked.collector.snapshot()!.core.cwd, '/repo/中文')
    assert.equal(chunked.collector.snapshot()!.session.counts.tokens, 3201)

    // 3. File replacement (size < offset) while records are buffered in pending must latch /replaced/
    //    without draining stale buffered records, and stay latched even after the file regrows.
    const replacedBuffered = join(dir, 'replaced-buffered.jsonl')
    await writeFile(replacedBuffered, jsonl([meta, { ...meta, payload: { ...meta.payload, id: 'parent' } }, count]))
    const rb = new RolloutReader(replacedBuffered, 'thread-a', '/repo', dir)
    await assert.rejects(rb.poll(false), /another Codex thread/)
    assert.equal(rb.collector.snapshot()!.session.counts.tokens, 0)
    await writeFile(replacedBuffered, '')
    await assert.rejects(rb.poll(false), /replaced/)
    assert.equal(rb.attributable, false)
    assert.equal(rb.collector.snapshot()!.session.counts.tokens, 0, 'buffered records must not drain after replacement')
    await writeFile(replacedBuffered, jsonl([meta, count, count, count]))
    await assert.rejects(rb.poll(false), /replaced/, 'replaced error must remain latched after regrowth')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('RolloutReader replays .jsonl.zst with stat caching, paginated boundaries and latched corruption', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-rollout-zst-'))
  const sessions = join(dir, 'sessions')
  await mkdir(sessions)
  const jsonl = (records: unknown[]) => records.map(r => JSON.stringify(r) + '\n').join('')
  const origZstd = zlib.createZstdDecompress
  let decompressCalls = 0
  const spy = t.mock.method(zlib, 'createZstdDecompress', (...args: Parameters<typeof origZstd>) => {
    decompressCalls++
    return Reflect.apply(origZstd, zlib, args)
  })
  syncBuiltinESMExports()
  try {
    // 1. Clean compressed transcript with UTF-8, stat-cached across repeated polls, and modelDefault on promotion.
    const cleanZst = join(sessions, 'rollout-date-thread-a.jsonl.zst')
    const first = { ...meta, payload: { ...meta.payload, model_provider: 'openai' } }
    const utf8Ctx = { type: 'turn_context', payload: { model: 'gpt-6.1-sol', cwd: '/repo/中文', effort: 'low' } }
    await writeFile(cleanZst, zlib.zstdCompressSync(Buffer.from(jsonl([first, utf8Ctx, count]))))
    assert.equal(await savedTranscript(dir, 'thread-a', cleanZst), await realpath(cleanZst))
    assert.equal(await withoutCodexOnPath(dir, () => findRollout(dir, 'thread-a')), await realpath(cleanZst))

    let defaultLookups = 0
    const reader = new RolloutReader(cleanZst, 'thread-a', '/repo', dir, async () => { defaultLookups++; return 'high' })
    const beforePoll = decompressCalls
    await reader.poll(false)
    assert.equal(decompressCalls, beforePoll + 1)
    assert.equal(defaultLookups, 0)
    assert.equal(reader.attributable, true)
    assert.equal(reader.collector.snapshot()!.core.cwd, '/repo/中文')
    assert.equal(reader.collector.snapshot()!.session.counts.tokens, 3201)

    // Repeated unchanged polls do zero decompression; promoting to active view resolves modelDefault from cache.
    await reader.poll(false)
    await reader.poll(true)
    assert.equal(decompressCalls, beforePoll + 1, 'unchanged .jsonl.zst must not re-decompress')
    assert.equal(defaultLookups, 1)
    assert.equal(reader.collector.snapshot()!.session.defaultEffort, 'high')

    // Replacing a previously replayed .jsonl.zst latches a replacement error.
    await writeFile(cleanZst, zlib.zstdCompressSync(Buffer.from(jsonl([first, count, count]))))
    await assert.rejects(reader.poll(false), /replaced/)
    assert.equal(reader.attributable, false)
    await assert.rejects(reader.poll(false), /replaced/)

    // 2. Paginated compressed child preserves subagent_history_start_ordinal and inherited skill catalog.
    const paginatedZst = join(sessions, 'rollout-paginated.jsonl.zst')
    const childMeta = { ...meta, ordinal: 0, payload: { ...meta.payload,
      history_mode: 'paginated', subagent_history_start_ordinal: 4 } }
    const paginatedRows = [
      childMeta,
      { ...meta, ordinal: 1, payload: { ...meta.payload, id: 'parent' } },
      { ...count, ordinal: 2 },
      { type: 'response_item', ordinal: 3, payload: {
        type: 'message', role: 'developer',
        content: [{ type: 'input_text', text: '- alpha: Fixture. (file: /repo/alpha/SKILL.md)' }],
        internal_chat_message_metadata_passthrough: { turn_id: 'p1', content_item_kinds: ['host_skills.instructions'] },
      } },
      { ...count, ordinal: 4 },
      { type: 'event_msg', ordinal: 5, payload: { type: 'task_started', turn_id: 'c1' } },
      { type: 'event_msg', ordinal: 6, payload: { type: 'item_completed', thread_id: 'thread-a', turn_id: 'c1',
        item: { id: 'own-read', type: 'CommandExecution', source: 'agent', cwd: '/repo',
          parsed_cmd: [{ type: 'read', path: 'alpha/SKILL.md' }], exit_code: 0, status: 'completed' } } },
    ]
    await writeFile(paginatedZst, zlib.zstdCompressSync(Buffer.from(jsonl(paginatedRows))))
    const paginated = new RolloutReader(paginatedZst, 'thread-a', '/repo', dir)
    await paginated.poll(false)
    assert.equal(paginated.attributable, true)
    assert.deepEqual(paginated.collector.snapshot()!.session.counts, { tokens: 3201, tools: 1, agents: 0, skills: 1 })

    // 3. Corrupt framing (garbage, single-block, multi-block >128 KiB, multi-frame, checksum-truncated,
    //    trailing garbage), corrupted compressed payload and corrupt JSON all latch and drop attribution.
    const garbageZst = join(sessions, 'rollout-garbage.jsonl.zst')
    await writeFile(garbageZst, Buffer.from('not zstd bytes\n'))
    const garbage = new RolloutReader(garbageZst, 'thread-a', '/repo', dir)
    const callsBeforeGarbage = decompressCalls
    await assert.rejects(garbage.poll(false), /decompressed/)
    assert.equal(garbage.attributable, false)
    await assert.rejects(garbage.poll(false), /decompressed/)
    assert.equal(decompressCalls, callsBeforeGarbage, 'invalid zstd framing is rejected before allocating a decompressor')

    // Valid frame header with corrupted checksum hits ZSTD_error_checksum_wrong inside createZstdDecompress and latches.
    const checksumValid = zlib.zstdCompressSync(Buffer.from(jsonl([meta, count])), {
      params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
    })
    const badChecksum = Buffer.from(checksumValid)
    badChecksum[badChecksum.length - 1]! ^= 0xff
    const corruptPayloadZst = join(sessions, 'rollout-corrupt-payload.jsonl.zst')
    await writeFile(corruptPayloadZst, badChecksum)
    const corruptPayload = new RolloutReader(corruptPayloadZst, 'thread-a', '/repo', dir)
    const callsBeforeCorrupt = decompressCalls
    await assert.rejects(corruptPayload.poll(false), /decompressed/)
    assert.equal(corruptPayload.attributable, false)
    await assert.rejects(corruptPayload.poll(false), /decompressed/)
    assert.equal(decompressCalls, callsBeforeCorrupt + 1, 'latched zstd payload error must not re-decompress')

    const fullCompressed = zlib.zstdCompressSync(Buffer.from(jsonl([meta, count])))
    const multiBlockPrefix = jsonl([meta, count])
    const padLen = 131072 - Buffer.byteLength(multiBlockPrefix) - Buffer.byteLength('{"type":"note","payload":{"p":""}}\n')
    const multiBlockJsonl = multiBlockPrefix
      + JSON.stringify({ type: 'note', payload: { p: 'x'.repeat(padLen) } }) + '\n'
      + Array.from({ length: 1200 }, (_, i) => JSON.stringify({ type: 'note', payload: { i, v: Math.cos(i * 777).toString(36) } }) + '\n').join('')
      + jsonl([count])
    const multiBlockCompressed = zlib.zstdCompressSync(Buffer.from(multiBlockJsonl))
    const frame2 = zlib.zstdCompressSync(Buffer.from(jsonl([count])))
    const checksumCompressed = zlib.zstdCompressSync(Buffer.from(jsonl([meta, count])), {
      params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
    })

    for (const [label, bytes] of [
      ['single-truncated', fullCompressed.subarray(0, Math.floor(fullCompressed.length / 2))],
      ['multiblock-truncated', multiBlockCompressed.subarray(0, multiBlockCompressed.length - 1)],
      ['multiframe-truncated', Buffer.concat([fullCompressed, frame2.subarray(0, Math.floor(frame2.length / 2))])],
      ['checksum-truncated', checksumCompressed.subarray(0, checksumCompressed.length - 1)],
      ['trailing-garbage', Buffer.concat([fullCompressed, Buffer.from('TRAILING_GARBAGE')])],
    ] as const) {
      const f = join(sessions, `rollout-${label}.jsonl.zst`)
      await writeFile(f, bytes)
      const r = new RolloutReader(f, 'thread-a', '/repo', dir)
      await assert.rejects(r.poll(false), /decompressed/, label)
      assert.equal(r.attributable, false, label)
    }

    const badJsonZst = join(sessions, 'rollout-badjson.jsonl.zst')
    await writeFile(badJsonZst, zlib.zstdCompressSync(Buffer.from(jsonl([meta]) + '{broken\n')))
    const badJson = new RolloutReader(badJsonZst, 'thread-a', '/repo', dir)
    await assert.rejects(badJson.poll(false), /invalid JSON/)
    assert.equal(badJson.attributable, false)

    // 4. Non-paginated mixed history inside .jsonl.zst drops attribution, preserves remaining viewed records
    //    for poll 2 (matching plain JSONL), avoids re-decompressing unchanged file, and latches trailing errors/replacement.
    const mixedBytes = Buffer.from(jsonl([meta, { ...meta, payload: { ...meta.payload, id: 'parent' } }, count]))
    const mixedPlain = join(sessions, 'rollout-mixed.jsonl')
    const mixedZst = join(sessions, 'rollout-mixed.jsonl.zst')
    await writeFile(mixedPlain, mixedBytes)
    await writeFile(mixedZst, zlib.zstdCompressSync(mixedBytes))
    const mixedOpts = resolveCodexOptions({ session: false, repo: false, branch: false, status: false })
    const mixedTheme = makeTheme('graphite', true)

    const plainMixed = new RolloutReader(mixedPlain, 'thread-a', '/repo', dir)
    await assert.rejects(plainMixed.poll(false), /another Codex thread/)
    assert.equal(plainMixed.attributable, false)
    assert.equal(plainMixed.collector.snapshot()!.session.counts.tokens, 0)
    await plainMixed.poll(false)
    assert.equal(plainMixed.attributable, false)
    assert.equal(plainMixed.collector.snapshot()!.session.counts.tokens, 3201)
    assert.match(await codexLine(plainMixed.collector, mixedOpts, mixedTheme)(200), /token:3\.2k\(94\.3%\)/)

    const mixed = new RolloutReader(mixedZst, 'thread-a', '/repo', dir)
    const callsBeforeMixed = decompressCalls
    await assert.rejects(mixed.poll(false), /another Codex thread/)
    assert.equal(mixed.attributable, false)
    assert.equal(mixed.collector.snapshot()!.session.counts.tokens, 0)
    await mixed.poll(false)
    assert.equal(mixed.attributable, false)
    assert.equal(mixed.collector.snapshot()!.session.counts.tokens, 3201)
    assert.match(await codexLine(mixed.collector, mixedOpts, mixedTheme)(200), /token:3\.2k\(94\.3%\)/)
    await mixed.poll(false)
    assert.equal(decompressCalls, callsBeforeMixed + 1, 'unchanged mixed .jsonl.zst must not re-decompress')

    // Multi-frame mixed .jsonl.zst with split UTF-8 and no trailing newline drains all remaining records on poll 2.
    const mixedUtf8Tail = Buffer.from(jsonl([utf8Ctx]))
    const mixedUtf8Split = mixedUtf8Tail.indexOf(Buffer.from('中文')) + 1
    const mixedNoTrailingNl = Buffer.from(JSON.stringify(count))
    const mixedMultiFrameZst = join(sessions, 'rollout-mixed-multiframe.jsonl.zst')
    await writeFile(mixedMultiFrameZst, Buffer.concat([
      zlib.zstdCompressSync(Buffer.concat([
        Buffer.from(jsonl([meta, { ...meta, payload: { ...meta.payload, id: 'parent' } }])),
        mixedUtf8Tail.subarray(0, mixedUtf8Split),
      ])),
      zlib.zstdCompressSync(Buffer.concat([mixedUtf8Tail.subarray(mixedUtf8Split), mixedNoTrailingNl])),
    ]))
    const mixedMf = new RolloutReader(mixedMultiFrameZst, 'thread-a', '/repo', dir)
    const callsBeforeMixedMf = decompressCalls
    await assert.rejects(mixedMf.poll(false), /another Codex thread/)
    assert.equal(mixedMf.attributable, false)
    assert.equal(mixedMf.collector.snapshot()!.session.counts.tokens, 0)
    await mixedMf.poll(false)
    assert.equal(mixedMf.attributable, false)
    assert.equal(mixedMf.collector.snapshot()!.core.cwd, '/repo/中文')
    assert.equal(mixedMf.collector.snapshot()!.session.counts.tokens, 3201)
    assert.equal(decompressCalls, callsBeforeMixedMf + 2, 'multi-frame mixed .jsonl.zst must not re-decompress on poll 2')

    // Trailing invalid JSON after foreign session_meta inside .jsonl.zst latches on poll 2 without re-decompressing.
    const mixedCorruptZst = join(sessions, 'rollout-mixed-corrupt.jsonl.zst')
    await writeFile(mixedCorruptZst, zlib.zstdCompressSync(Buffer.from(
      jsonl([meta, { ...meta, payload: { ...meta.payload, id: 'parent' } }]) + '{broken\n' + jsonl([count]),
    )))
    const mixedCorrupt = new RolloutReader(mixedCorruptZst, 'thread-a', '/repo', dir)
    const callsBeforeMixedCorrupt = decompressCalls
    await assert.rejects(mixedCorrupt.poll(false), /another Codex thread/)
    await assert.rejects(mixedCorrupt.poll(false), /invalid JSON/)
    await assert.rejects(mixedCorrupt.poll(false), /invalid JSON/)
    assert.equal(mixedCorrupt.attributable, false)
    assert.equal(decompressCalls, callsBeforeMixedCorrupt + 1)

    // Replacing a mixed .jsonl.zst before poll 2 latches /replaced/ without draining buffered records.
    const mixedReplacedZst = join(sessions, 'rollout-mixed-replaced.jsonl.zst')
    await writeFile(mixedReplacedZst, zlib.zstdCompressSync(mixedBytes))
    const mixedReplaced = new RolloutReader(mixedReplacedZst, 'thread-a', '/repo', dir)
    await assert.rejects(mixedReplaced.poll(false), /another Codex thread/)
    assert.equal(mixedReplaced.collector.snapshot()!.session.counts.tokens, 0)
    await writeFile(mixedReplacedZst, zlib.zstdCompressSync(Buffer.from(jsonl([meta, count, count]))))
    await assert.rejects(mixedReplaced.poll(false), /replaced/)
    assert.equal(mixedReplaced.collector.snapshot()!.session.counts.tokens, 0)

    // Foreign session_meta in Frame 1 followed by a bad zstd checksum in Frame 2 must still latch /decompressed/
    // on poll 1 and stay latched on poll 2 without re-decompressing.
    const mixedBadFrame2 = Buffer.from(zlib.zstdCompressSync(Buffer.from(jsonl([count])), {
      params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
    }))
    mixedBadFrame2[mixedBadFrame2.length - 1]! ^= 0xff
    const mixedBadChecksumZst = join(sessions, 'rollout-mixed-bad-f2.jsonl.zst')
    await writeFile(mixedBadChecksumZst, Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(jsonl([meta, { ...meta, payload: { ...meta.payload, id: 'parent' } }]))),
      mixedBadFrame2,
    ]))
    const mixedBadChecksum = new RolloutReader(mixedBadChecksumZst, 'thread-a', '/repo', dir)
    const callsBeforeMixedBadChecksum = decompressCalls
    await assert.rejects(mixedBadChecksum.poll(false), /decompressed/)
    assert.equal(mixedBadChecksum.attributable, false)
    assert.equal(mixedBadChecksum.collector.snapshot()!.session.counts.tokens, 0)
    await assert.rejects(mixedBadChecksum.poll(false), /decompressed/)
    assert.equal(decompressCalls, callsBeforeMixedBadChecksum + 2)

    // Multiple foreign session_meta lines drain across polls 2 and 3 and resolve modelDefault once drained, with 1 decompression.
    const multiForeignZst = join(sessions, 'rollout-multi-foreign.jsonl.zst')
    await writeFile(multiForeignZst, zlib.zstdCompressSync(Buffer.from(jsonl([
      first,
      { ...meta, payload: { ...meta.payload, id: 'parent-1' } },
      { ...meta, payload: { ...meta.payload, id: 'parent-2' } },
      settings,
      count,
    ]))))
    let mfDefaultLookups = 0
    const multiForeign = new RolloutReader(multiForeignZst, 'thread-a', '/repo', dir, async () => { mfDefaultLookups++; return 'high' })
    const callsBeforeMultiForeign = decompressCalls
    await assert.rejects(multiForeign.poll(true), /another Codex thread/)
    assert.equal(multiForeign.collector.snapshot()!.session.counts.tokens, 0)
    assert.equal(mfDefaultLookups, 0)
    await assert.rejects(multiForeign.poll(true), /another Codex thread/)
    assert.equal(multiForeign.collector.snapshot()!.session.counts.tokens, 0)
    assert.equal(mfDefaultLookups, 0)
    await multiForeign.poll(true)
    assert.equal(multiForeign.attributable, false)
    assert.equal(multiForeign.collector.snapshot()!.session.counts.tokens, 3201)
    assert.equal(multiForeign.collector.snapshot()!.session.defaultEffort, 'high')
    assert.equal(mfDefaultLookups, 1)
    assert.equal(decompressCalls, callsBeforeMultiForeign + 1)

    // 5. Multi-frame and skippable-frame .jsonl.zst: replays every data frame (including split UTF-8/lines),
    //    skips skippable frames, rejects corrupt Frame 2+ payloads/JSON/skippable-only, and honours RFC 8878 FHD bits.
    const skippable = (payload: string, variant = 0) => {
      const body = Buffer.from(payload)
      const header = Buffer.alloc(8)
      header.writeUInt32LE(0x184D2A50 + variant, 0)
      header.writeUInt32LE(body.length, 4)
      return Buffer.concat([header, body])
    }
    const count2 = {
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 6000, cached_input_tokens: 1000, output_tokens: 500, total_tokens: 6500 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, total_tokens: 1100 },
          model_context_window: 200000,
        },
        rate_limits: null,
      },
    }
    const splitLineBytes = Buffer.from(jsonl([utf8Ctx]))
    const splitPoint = splitLineBytes.indexOf(Buffer.from('中文')) + 2 // mid-UTF-8 character
    const metaBytes = Buffer.from(jsonl([meta]))
    const metaSplit = Math.floor(metaBytes.length / 2)
    const multiFrameBytes = Buffer.concat([
      skippable('lead-meta', 0),
      zlib.zstdCompressSync(metaBytes.subarray(0, metaSplit)),
      zlib.zstdCompressSync(Buffer.concat([metaBytes.subarray(metaSplit), Buffer.from(jsonl([count]))])),
      zlib.zstdCompressSync(splitLineBytes.subarray(0, splitPoint)),
      skippable('mid-meta', 3),
      zlib.zstdCompressSync(Buffer.concat([splitLineBytes.subarray(splitPoint), Buffer.from(jsonl([count2]))])),
    ])
    const multiFrameZst = join(sessions, 'rollout-multiframe.jsonl.zst')
    await writeFile(multiFrameZst, multiFrameBytes)
    assert.equal(await savedTranscript(dir, 'thread-a', multiFrameZst), await realpath(multiFrameZst))
    const mfReader = new RolloutReader(multiFrameZst, 'thread-a', '/repo', dir)
    const callsBeforeMf = decompressCalls
    await mfReader.poll(false)
    assert.equal(mfReader.attributable, true)
    assert.equal(mfReader.collector.snapshot()!.core.cwd, '/repo/中文')
    assert.equal(mfReader.collector.snapshot()!.session.counts.tokens, 5500)
    assert.equal(decompressCalls, callsBeforeMf + 4)
    await mfReader.poll(false)
    assert.equal(decompressCalls, callsBeforeMf + 4, 'unchanged multi-frame .jsonl.zst must not re-decompress')

    // Frame 1 valid + Frame 2 corrupted checksum or invalid JSON must reject instead of stopping after Frame 1.
    const f2BadChecksum = Buffer.from(zlib.zstdCompressSync(Buffer.from(jsonl([count2])), {
      params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
    }))
    f2BadChecksum[f2BadChecksum.length - 1]! ^= 0xff
    const mfBadChecksumZst = join(sessions, 'rollout-mf-bad-checksum.jsonl.zst')
    await writeFile(mfBadChecksumZst, Buffer.concat([fullCompressed, f2BadChecksum]))
    const mfBadChecksum = new RolloutReader(mfBadChecksumZst, 'thread-a', '/repo', dir)
    await assert.rejects(mfBadChecksum.poll(false), /decompressed/)
    assert.equal(mfBadChecksum.attributable, false)

    const mfBadJsonZst = join(sessions, 'rollout-mf-bad-json.jsonl.zst')
    await writeFile(mfBadJsonZst, Buffer.concat([fullCompressed, zlib.zstdCompressSync(Buffer.from('{not valid json\n'))]))
    const mfBadJson = new RolloutReader(mfBadJsonZst, 'thread-a', '/repo', dir)
    await assert.rejects(mfBadJson.poll(false), /invalid JSON/)
    assert.equal(mfBadJson.attributable, false)

    const skipOnlyZst = join(sessions, 'rollout-skip-only.jsonl.zst')
    await writeFile(skipOnlyZst, skippable('only-skippable', 1))
    await assert.rejects(savedTranscript(dir, 'thread-a', skipOnlyZst), /decompressed/)
    const skipOnly = new RolloutReader(skipOnlyZst, 'thread-a', '/repo', dir)
    await assert.rejects(skipOnly.poll(false), /decompressed/)
    assert.equal(skipOnly.attributable, false)

    // RFC 8878 §3.1.1.1.1: Unused_bit (0x10) is accepted, Reserved_bit (0x08) is rejected before decompression.
    const unusedBitBytes = Buffer.from(fullCompressed)
    unusedBitBytes[4]! |= 0x10
    const unusedBitZst = join(sessions, 'rollout-unused-bit.jsonl.zst')
    await writeFile(unusedBitZst, unusedBitBytes)
    const unusedBitReader = new RolloutReader(unusedBitZst, 'thread-a', '/repo', dir)
    await unusedBitReader.poll(false)
    assert.equal(unusedBitReader.attributable, true)
    assert.equal(unusedBitReader.collector.snapshot()!.session.counts.tokens, 3201)

    const reservedBitBytes = Buffer.from(fullCompressed)
    reservedBitBytes[4]! |= 0x08
    const reservedBitZst = join(sessions, 'rollout-reserved-bit.jsonl.zst')
    await writeFile(reservedBitZst, reservedBitBytes)
    const reservedBitReader = new RolloutReader(reservedBitZst, 'thread-a', '/repo', dir)
    const callsBeforeReserved = decompressCalls
    await assert.rejects(reservedBitReader.poll(false), /decompressed/)
    assert.equal(reservedBitReader.attributable, false)
    assert.equal(decompressCalls, callsBeforeReserved)
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
    await rm(dir, { recursive: true, force: true })
  }
})

test('codexRead fails fast when codex is absent and waits for forced shutdown on Windows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-codex-read-'))
  const priorPath = process.env.PATH
  let childPid: number | undefined
  try {
    const startMissing = performance.now()
    await assert.rejects(
      withoutCodexOnPath(dir, () => codexRead('config/read', { includeLayers: false, cwd: dir }, dir, dir)),
      /Could not read saved Codex data|ENOENT/,
    )
    assert.ok(performance.now() - startMissing < 900, 'missing codex must not wait for the 1 s Windows EOF grace timer')

    if (process.platform === 'win32') {
      const bin = join(dir, 'bin'), pidFile = join(dir, 'child.pid'), script = join(dir, 'fake-codex.cjs')
      await mkdir(bin)
      await writeFile(script, [
        `const fs = require('node:fs'), rl = require('node:readline').createInterface({ input: process.stdin })`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))`,
        `rl.on('line', line => {`,
        `  const msg = JSON.parse(line)`,
        `  if (msg.method === 'initialize') console.log(JSON.stringify({ id: msg.id, result: {} }))`,
        `  else if (msg.id === 2) console.log(JSON.stringify({ id: msg.id, result: { ok: true } }))`,
        `})`,
        `setInterval(() => {}, 1000)`,
      ].join('\n'))
      await writeFile(join(bin, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
      process.env.PATH = bin + delimiter + (priorPath ?? '')
      const reply = await codexRead('config/read', { includeLayers: false, cwd: dir }, dir, dir)
      assert.deepEqual(reply, { ok: true })
      childPid = Number((await readFile(pidFile, 'utf8')).trim())
      assert.ok(Number.isInteger(childPid) && childPid > 0)
      assert.equal(await processIsRunning(childPid), false, 'taskkill chain must have exited before codexRead returns')
    }
  } finally {
    if (priorPath === undefined) delete process.env.PATH
    else process.env.PATH = priorPath
    if (childPid && await processIsRunning(childPid)) {
      await promisify(execFile)('taskkill.exe', ['/PID', String(childPid), '/T', '/F'], { windowsHide: true }).catch(() => {})
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('RolloutReader handles multi-chunk (>128 KiB) plain records with split UTF-8 across 64 KiB and partial appends', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-rollout-long-plain-'))
  try {
    const file = join(dir, 'long.jsonl')
    const metaBytes = Buffer.from(JSON.stringify(meta) + '\n', 'utf8')
    const prefix = '{"type":"turn_context","payload":{"model":"gpt-6.1-sol","effort":"low","cwd":"/repo/'
    const suffix = `/long","extra":"${'x'.repeat(70 * 1024)}"}}`
    const padLen = 65536 - metaBytes.length - Buffer.byteLength(prefix, 'utf8') - 1
    assert.ok(padLen > 0)
    const longLine = Buffer.from(prefix + 'a'.repeat(padLen) + '中文' + suffix + '\n', 'utf8')
    const combined = Buffer.concat([metaBytes, longLine])
    assert.equal(combined[65535], 0xe4)
    assert.equal(combined[65536], 0xb8)
    assert.equal(combined[65537], 0xad)

    await writeFile(file, combined.subarray(0, 65536))
    const reader = new RolloutReader(file, 'thread-a', '/repo', dir)
    await reader.poll(false)
    assert.equal(reader.collector.snapshot()!.core.cwd, '/repo')
    assert.equal(reader.collector.snapshot()!.session.counts.tokens, 0)

    await appendFile(file, Buffer.concat([combined.subarray(65536), Buffer.from(JSON.stringify(count) + '\n', 'utf8')]))
    await reader.poll(false)
    assert.equal(reader.collector.snapshot()!.core.cwd, `/repo/${'a'.repeat(padLen)}中文/long`)
    assert.equal(reader.collector.snapshot()!.session.counts.tokens, 3201)

    await reader.poll(false)
    assert.equal(reader.collector.snapshot()!.session.counts.tokens, 3201)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RolloutReader handles multi-chunk .jsonl.zst records with split UTF-8, no trailing newline, caching, and latched replacement', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-rollout-long-zst-'))
  const origZstd = zlib.createZstdDecompress
  let decompressCalls = 0
  const spy = t.mock.method(zlib, 'createZstdDecompress', (...args: Parameters<typeof origZstd>) => {
    decompressCalls++
    return Reflect.apply(origZstd, zlib, args)
  })
  syncBuiltinESMExports()
  try {
    const file = join(dir, 'long.jsonl.zst')
    const head = Buffer.from(JSON.stringify(meta) + '\n' + JSON.stringify(count) + '\n', 'utf8')
    const prefix = '{"type":"turn_context","payload":{"model":"gpt-6.1-sol","effort":"low","cwd":"/repo/'
    const suffix = `/zst","extra":"${'x'.repeat(70 * 1024)}"}}`
    const padLen = 65536 - head.length - Buffer.byteLength(prefix, 'utf8') - 1
    assert.ok(padLen > 0)
    // Omit trailing newline on the final record so flushTrailing handles it.
    const tail = Buffer.from(prefix + 'a'.repeat(padLen) + '中文' + suffix, 'utf8')
    const combined = Buffer.concat([head, tail])
    assert.equal(combined[65535], 0xe4)
    await writeFile(file, zlib.zstdCompressSync(combined))

    const reader = new RolloutReader(file, 'thread-a', '/repo', dir)
    const before = decompressCalls
    await reader.poll(false)
    assert.equal(decompressCalls, before + 1)
    assert.equal(reader.collector.snapshot()!.core.cwd, `/repo/${'a'.repeat(padLen)}中文/zst`)
    assert.equal(reader.collector.snapshot()!.session.counts.tokens, 3201)

    // Repeat poll on unchanged file uses cached readings without another decompression.
    await reader.poll(false)
    assert.equal(decompressCalls, before + 1)
    assert.equal(reader.collector.snapshot()!.session.counts.tokens, 3201)

    // Appending a second zstd frame changes size/mtimeMs and latches replacement error.
    await appendFile(file, zlib.zstdCompressSync(Buffer.from('\n' + JSON.stringify(count) + '\n', 'utf8')))
    await assert.rejects(reader.poll(false), /replaced/)
    assert.equal(reader.attributable, false)
    await assert.rejects(reader.poll(false), /replaced/)
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
    await rm(dir, { recursive: true, force: true })
  }
})

test('readFirstRolloutLine decodes multi-chunk split UTF-8, CRLF, and newline-free headers in plain and zstd files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-first-line-'))
  const skippable = (payload: string) => {
    const body = Buffer.from(payload)
    const header = Buffer.alloc(8)
    header.writeUInt32LE(0x184D2A50, 0)
    header.writeUInt32LE(body.length, 4)
    return Buffer.concat([header, body])
  }
  try {
    // 1. Plain multi-chunk header (>8 KiB) splitting 3-byte UTF-8 at 4096 and 4-byte UTF-8 at 8192.
    const plainSplit = join(dir, 'plain-split.jsonl')
    const part1 = 'a'.repeat(4095)
    const part2 = 'b'.repeat(4096 - Buffer.byteLength('中文', 'utf8'))
    const header1 = `${part1}中文${part2}🚀tail`
    const bytes1 = Buffer.from(`${header1}\n{"second":true}\n`, 'utf8')
    assert.equal(bytes1[4095], 0xe4)
    assert.equal(bytes1[4096], 0xb8)
    assert.equal(bytes1[8191], 0xf0)
    assert.equal(bytes1[8192], 0x9f)
    await writeFile(plainSplit, bytes1)
    assert.equal(await readFirstRolloutLine(plainSplit), header1)

    // Plain CRLF inline and split across the 4096-byte boundary.
    const plainCrlfInline = join(dir, 'plain-crlf-inline.jsonl')
    await writeFile(plainCrlfInline, 'first\r\nsecond\r\n')
    assert.equal(await readFirstRolloutLine(plainCrlfInline), 'first')

    const plainCrlfSplit = join(dir, 'plain-crlf-split.jsonl')
    const crlfHeader = 'c'.repeat(4095)
    const crlfBytes = Buffer.from(`${crlfHeader}\r\nsecond\n`, 'utf8')
    assert.equal(crlfBytes[4095], 0x0d)
    assert.equal(crlfBytes[4096], 0x0a)
    await writeFile(plainCrlfSplit, crlfBytes)
    assert.equal(await readFirstRolloutLine(plainCrlfSplit), crlfHeader)

    // Plain final line without trailing newline (split UTF-8 and trailing \r) and empty edge cases.
    const plainNoNl = join(dir, 'plain-no-nl.jsonl')
    const noNlHeader = `${'d'.repeat(4095)}中文🚀`
    await writeFile(plainNoNl, `${noNlHeader}\r`)
    assert.equal(await readFirstRolloutLine(plainNoNl), noNlHeader)

    const plainEmpty = join(dir, 'plain-empty.jsonl')
    await writeFile(plainEmpty, '')
    assert.equal(await readFirstRolloutLine(plainEmpty), undefined)

    const plainCrOnly = join(dir, 'plain-cr-only.jsonl')
    await writeFile(plainCrOnly, '\r')
    assert.equal(await readFirstRolloutLine(plainCrOnly), undefined)

    const plainLeadingLf = join(dir, 'plain-leading-lf.jsonl')
    await writeFile(plainLeadingLf, '\nsecond')
    assert.equal(await readFirstRolloutLine(plainLeadingLf), '')

    const plainLeadingCrlf = join(dir, 'plain-leading-crlf.jsonl')
    await writeFile(plainLeadingCrlf, '\r\nsecond')
    assert.equal(await readFirstRolloutLine(plainLeadingCrlf), '')

    // 2. Compressed .jsonl.zst: single multi-chunk frame (>131 KiB), multi-frame split UTF-8, split CRLF, no-newline, empty.
    const zstLarge = join(dir, 'zst-large.jsonl.zst')
    const largeHeader = `{"pad":"${'x'.repeat(140 * 1024)}中文🚀"}`
    await writeFile(zstLarge, zlib.zstdCompressSync(Buffer.from(`${largeHeader}\n{"second":true}\n`, 'utf8')))
    assert.equal(await readFirstRolloutLine(zstLarge), largeHeader)

    const zstMultiFrame = join(dir, 'zst-multiframe.jsonl.zst')
    const mfHeader = `${'e'.repeat(100)}中文🚀end`
    const mfLine = Buffer.from(mfHeader, 'utf8')
    const split1 = mfLine.indexOf(Buffer.from('中文')) + 1
    const split2 = mfLine.indexOf(Buffer.from('🚀')) + 2
    await writeFile(zstMultiFrame, Buffer.concat([
      skippable('lead'),
      zlib.zstdCompressSync(mfLine.subarray(0, split1)),
      zlib.zstdCompressSync(mfLine.subarray(split1, split2)),
      zlib.zstdCompressSync(Buffer.concat([mfLine.subarray(split2), Buffer.from('\nsecond\n', 'utf8')])),
    ]))
    assert.equal(await readFirstRolloutLine(zstMultiFrame), mfHeader)

    const zstCrlfInline = join(dir, 'zst-crlf-inline.jsonl.zst')
    await writeFile(zstCrlfInline, zlib.zstdCompressSync(Buffer.from('zfirst\r\nzsecond\r\n')))
    assert.equal(await readFirstRolloutLine(zstCrlfInline), 'zfirst')

    const zstCrlfSplit = join(dir, 'zst-crlf-split.jsonl.zst')
    await writeFile(zstCrlfSplit, Buffer.concat([
      zlib.zstdCompressSync(Buffer.from('split-crlf\r')),
      zlib.zstdCompressSync(Buffer.from('\nsecond\n')),
    ]))
    assert.equal(await readFirstRolloutLine(zstCrlfSplit), 'split-crlf')

    const zstNoNl = join(dir, 'zst-no-nl.jsonl.zst')
    await writeFile(zstNoNl, Buffer.concat([
      zlib.zstdCompressSync(mfLine.subarray(0, split1)),
      zlib.zstdCompressSync(Buffer.concat([mfLine.subarray(split1), Buffer.from('\r')])),
    ]))
    assert.equal(await readFirstRolloutLine(zstNoNl), mfHeader)

    const zstZero = join(dir, 'zst-zero.jsonl.zst')
    await writeFile(zstZero, '')
    assert.equal(await readFirstRolloutLine(zstZero), undefined)

    const zstEmptyPayload = join(dir, 'zst-empty-payload.jsonl.zst')
    await writeFile(zstEmptyPayload, zlib.zstdCompressSync(Buffer.alloc(0)))
    assert.equal(await readFirstRolloutLine(zstEmptyPayload), undefined)

    const zstLeadingLf = join(dir, 'zst-leading-lf.jsonl.zst')
    await writeFile(zstLeadingLf, zlib.zstdCompressSync(Buffer.from('\nsecond')))
    assert.equal(await readFirstRolloutLine(zstLeadingLf), '')

    const zstLeadingCrlf = join(dir, 'zst-leading-crlf.jsonl.zst')
    await writeFile(zstLeadingCrlf, zlib.zstdCompressSync(Buffer.from('\r\nsecond')))
    assert.equal(await readFirstRolloutLine(zstLeadingCrlf), '')

    // Truncated UTF-8 lead byte immediately before \n flushes replacement U+FFFD on both plain and zstd.
    const plainBadUtf8 = join(dir, 'plain-bad-utf8.jsonl')
    await writeFile(plainBadUtf8, Buffer.concat([Buffer.alloc(4095, 0x61), Buffer.from([0xe4, 0x0a]), Buffer.from('second\n')]))
    assert.equal(await readFirstRolloutLine(plainBadUtf8), `${'a'.repeat(4095)}\uFFFD`)

    const zstBadUtf8 = join(dir, 'zst-bad-utf8.jsonl.zst')
    await writeFile(zstBadUtf8, Buffer.concat([
      zlib.zstdCompressSync(Buffer.from([0x61, 0xe4])),
      zlib.zstdCompressSync(Buffer.from('\nsecond\n')),
    ]))
    assert.equal(await readFirstRolloutLine(zstBadUtf8), 'a\uFFFD')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Codex rollout recovers compaction tokens omitted by token_count via thread_token_usage', () => {
  const r = new RolloutReader('/unused', 'thread-a', '/repo', '/home/user')
  r.observe(meta)
  r.observe(settings)

  const preTotal = { input_tokens: 11_716_385, cached_input_tokens: 11_431_424, output_tokens: 48_317, total_tokens: 11_764_702 }
  const preLast = { input_tokens: 281_570, cached_input_tokens: 280_192, output_tokens: 332, total_tokens: 281_902 }
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'AgentMessage', id: 'm1' }, started_at_ms: 1000, completed_at_ms: 2000 } })
  r.observe({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'm1' } })
  r.observe({ type: 'token_usage_record', payload: {
    thread_id: 'thread-a',
    usage: preLast,
    thread_token_usage: preTotal,
  } })
  r.observe({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: preTotal, last_token_usage: preLast, model_context_window: 258_400,
  } } })
  const s = r.collector.snapshot()!.session
  assert.equal(s.counts.tokens, 333_278)
  assert.equal(s.tokensPerSecond, 332)
  assert.ok(s.cacheHitPercent !== undefined && s.contextPercent !== undefined)

  // Compaction (01a20796 sequence): +276,939 uncached+output logged in thread_token_usage,
  // while post-compaction token_count stays at preTotal and reports empty last_token_usage.
  const compactedTotal = { input_tokens: 11_998_307, cached_input_tokens: 11_438_592, output_tokens: 50_502, total_tokens: 12_048_809 }
  r.observe({ type: 'token_usage_record', payload: {
    thread_id: 'thread-a',
    usage: { input_tokens: 281_922, cached_input_tokens: 7_168, output_tokens: 2_185, total_tokens: 284_107 },
    thread_token_usage: compactedTotal,
  } })
  r.observe({ type: 'compacted', payload: {} })
  r.observe({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: preTotal,
    last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 31_065 },
    model_context_window: 258_400,
  } } })
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'ContextCompaction', id: 'cmp-1' } } })
  assert.equal(r.collector.snapshot()!.session.counts.tokens, 610_217)
  assert.equal(s.cacheHitPercent, undefined)
  assert.equal(s.contextPercent, undefined)
  assert.equal(s.tokensPerSecond, undefined)

  // Later turns keep the 276,939-token delta while recovering cacheHitPercent, contextPercent, and t/s.
  const nextTurnUsage = { input_tokens: 500_000, cached_input_tokens: 10_000, output_tokens: 7_360, total_tokens: 507_360 }
  r.observe({ type: 'event_msg', payload: { type: 'item_completed', thread_id: 'thread-a',
    item: { type: 'AgentMessage', id: 'm2' }, started_at_ms: 4000, completed_at_ms: 5000 } })
  r.observe({ type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'm2' } })
  r.observe({ type: 'token_usage_record', payload: {
    thread_id: 'thread-a',
    usage: nextTurnUsage,
    thread_token_usage: { input_tokens: 12_498_307, cached_input_tokens: 11_448_592, output_tokens: 57_862, total_tokens: 12_556_169 },
  } })
  r.observe({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: 12_216_385, cached_input_tokens: 11_441_424, output_tokens: 55_677, total_tokens: 12_272_062 },
    last_token_usage: nextTurnUsage,
    model_context_window: 258_400,
  } } })
  assert.equal(r.collector.snapshot()!.session.counts.tokens, 1_107_577)
  assert.equal(s.cacheHitPercent, 2)
  assert.equal(s.contextPercent, 100)
  assert.equal(s.tokensPerSecond, 7360)
})

test('token_usage_record covers rotated continuations, guards foreign/malformed/paginated records, and keeps legacy logs intact', () => {
  // 1. Rotated continuation file without compacted marker still recovers the compaction delta.
  const rotated = new RolloutReader('/unused', 'thread-a', '/repo', '/home/user')
  rotated.observe(meta)
  rotated.observe({ type: 'token_usage_record', payload: {
    thread_id: 'thread-a',
    usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100 },
    thread_token_usage: { input_tokens: 58_853_347, cached_input_tokens: 57_488_256, output_tokens: 136_174, total_tokens: 58_989_521 },
  } })
  rotated.observe({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: 58_571_425, cached_input_tokens: 57_481_088, output_tokens: 133_989, total_tokens: 58_705_414 },
    last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100, total_tokens: 600 },
    model_context_window: 258_400,
  } } })
  assert.equal(rotated.collector.snapshot()!.session.counts.tokens, 1_501_265)

  // 2. Foreign thread_id and malformed/nullish thread_token_usage stay safe without latching errors.
  for (const badPayload of [
    { thread_id: 'other-thread', usage: { output_tokens: 10 }, thread_token_usage: { input_tokens: 99_999_999, cached_input_tokens: 0, output_tokens: 0 } },
    { thread_id: 'thread-a', usage: { output_tokens: 10 } },
    { thread_id: 'thread-a', thread_token_usage: null },
    { thread_id: 'thread-a', thread_token_usage: { input_tokens: Number.NaN, cached_input_tokens: 0, output_tokens: 0 } },
    { thread_id: 'thread-a', thread_token_usage: { input_tokens: 1, cached_input_tokens: Number.POSITIVE_INFINITY, output_tokens: 0 } },
    { thread_id: 'thread-a', thread_token_usage: { input_tokens: -1, cached_input_tokens: 0, output_tokens: 0 } },
    { thread_id: 'thread-a', thread_token_usage: { input_tokens: '100', cached_input_tokens: 0, output_tokens: 0 } },
  ]) {
    rotated.observe({ type: 'token_usage_record', payload: badPayload })
  }
  assert.equal(rotated.attributable, true)
  assert.equal(rotated.collector.snapshot()!.session.counts.tokens, 1_501_265)

  // Omitted and null cached_input_tokens in thread_token_usage default to 0.
  rotated.observe({ type: 'token_usage_record', payload: {
    thread_id: 'thread-a',
    thread_token_usage: { input_tokens: 1_600_000, output_tokens: 2000 },
  } })
  assert.equal(rotated.collector.snapshot()!.session.counts.tokens, 1_602_000)
  rotated.observe({ type: 'token_usage_record', payload: {
    thread_id: 'thread-a',
    thread_token_usage: { input_tokens: 1_600_000, cached_input_tokens: null, output_tokens: 2500 },
  } })
  assert.equal(rotated.collector.snapshot()!.session.counts.tokens, 1_602_500)

  // 3. Paginated child skips pre-historyStart token_usage_record and keeps post-historyStart compaction totals.
  const child = new RolloutReader('/unused', 'thread-child', '/repo', '/home/user')
  child.observe({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'thread-child', cwd: '/repo', timestamp: '2026-11-23T04:00:00Z', history_mode: 'paginated', subagent_history_start_ordinal: 2 },
  })
  child.observe({
    type: 'token_usage_record',
    ordinal: 1,
    payload: { thread_id: 'thread-child', thread_token_usage: { input_tokens: 9_000_000, cached_input_tokens: 0, output_tokens: 50_000 } },
  })
  assert.equal(child.collector.snapshot()!.session.counts.tokens, 0)
  child.observe({
    type: 'token_usage_record',
    ordinal: 2,
    payload: { thread_id: 'thread-child', thread_token_usage: { input_tokens: 6_000, cached_input_tokens: 1_000, output_tokens: 400 } },
  })
  child.observe({
    type: 'event_msg',
    ordinal: 3,
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: 3_000, cached_input_tokens: 1_000, output_tokens: 200, total_tokens: 3_200 },
        last_token_usage: { input_tokens: 3_000, cached_input_tokens: 1_000, output_tokens: 200, total_tokens: 3_200 },
        model_context_window: 200_000,
      },
    },
  })
  assert.equal(child.collector.snapshot()!.session.counts.tokens, 5_400)

  // 4. Legacy token_count-only rollout works without token_usage_record.
  const legacy = new RolloutReader('/unused', 'thread-a', '/repo', '/home/user')
  legacy.observe(meta)
  legacy.observe(count)
  assert.equal(legacy.collector.snapshot()!.session.counts.tokens, 3201)
})

test('findRollout fallback resolves unambiguous rotated chains and rejects unorderable conflicts', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'vargus-find-rotated-'))
  try {
    const sessions = join(dir, 'sessions')
    await mkdir(sessions)
    const thread = '019a0000-0000-7000-8000-000000000099'
    const u1 = '019a0000-0001-7000-8000-00000000009a'
    const u2 = '019a0000-0002-7000-8000-00000000009b'
    const f0 = join(sessions, `rollout-2026-12-04T01-00-00-${thread}.jsonl`)
    const f1 = join(sessions, `rollout-2026-12-04T02-00-00-${thread}_${u1}.jsonl`)
    const f2 = join(sessions, `rollout-2026-12-04T03-00-00-${thread}_${u2}.jsonl`)
    const writeSeg = (file: string, ts: string, extra: Record<string, unknown> = {}) => writeFile(file, JSON.stringify({
      type: 'session_meta',
      timestamp: ts,
      payload: { id: thread, cwd: '/repo', timestamp: ts, ...extra },
    }) + '\n')

    // 1. 2-hop history_base chain selects F2 when RPC fails.
    await writeSeg(f0, '2026-12-04T01:00:00Z')
    await writeSeg(f1, '2026-12-04T02:00:00Z', { history_base: { thread_id: thread, end_ordinal_exclusive: 10 } })
    await writeSeg(f2, '2026-12-04T03:00:00Z', { history_base: { thread_id: u1, end_ordinal_exclusive: 20 } })
    assert.equal(await withoutCodexOnPath(dir, () => findRollout(dir, thread)), await realpath(f2))

    // 2. Timestamp ordering without history_base (revert before Turn 1) resolves F1 over F0.
    await rm(f2)
    await writeSeg(f1, '2026-12-04T02:00:00Z')
    assert.equal(await withoutCodexOnPath(dir, () => findRollout(dir, thread)), await realpath(f1))

    // 3. Unorderable non-v7 continuations without timestamps or history_base throw original error.
    await rm(f1)
    const nonV7 = join(sessions, `rollout-alt-${thread}_11111111-1111-1111-1111-111111111111.jsonl`)
    await writeFile(f0, JSON.stringify({ type: 'session_meta', payload: { id: thread, cwd: '/repo' } }) + '\n')
    await writeFile(nonV7, JSON.stringify({ type: 'session_meta', payload: { id: thread, cwd: '/repo' } }) + '\n')
    await assert.rejects(withoutCodexOnPath(dir, () => findRollout(dir, thread)))

    // 4. Duplicate base stems reject cleanly.
    await rm(nonV7)
    await mkdir(join(sessions, 'dup'))
    await writeFile(join(sessions, 'dup', `rollout-dup-${thread}.jsonl`), JSON.stringify({
      type: 'session_meta', payload: { id: thread, cwd: '/repo' },
    }) + '\n')
    await assert.rejects(withoutCodexOnPath(dir, () => findRollout(dir, thread)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RolloutReader replays history_base prefixes across plain and zstd segments cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-prefix-replay-'))
  try {
    const jsonl = (records: unknown[]) => records.map(r => JSON.stringify(r) + '\n').join('')
    const thread = 'thread-rot'
    const catalogMsg = (cwd: string) => ({
      type: 'response_item',
      payload: {
        type: 'message', role: 'developer',
        content: [{ type: 'input_text', text: `- alpha (file: ${cwd}/alpha/SKILL.md)` }],
        internal_chat_message_metadata_passthrough: { content_item_kinds: ['skills.catalog'] },
      },
    })
    const skillRead = (turnId: string, cwd: string) => ({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: thread,
        turn_id: turnId,
        item: { type: 'CommandExecution', id: `cmd-${turnId}`, status: 'completed', exit_code: 0, cwd, parsed_cmd: [{ type: 'read', path: 'alpha/SKILL.md' }] },
      },
    })
    const skillInj = (turnId: string, cwd: string) => ({
      type: 'response_item',
      payload: {
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: `<skill>\n<name>alpha</name>\n<path>${cwd}/alpha/SKILL.md</path>\nbody\n</skill>` }],
        internal_chat_message_metadata_passthrough: { turn_id: turnId, content_item_kinds: ['skills.selected_skill_instructions'] },
      },
    })
    const tc = (input: number, cached: number, output: number, ctx = input + output) => ({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output },
          last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: ctx },
          model_context_window: 200_000,
        },
      },
    })

    // 1. Plain F0 + rotated F1: preserves startedAt, counts up to endOrdinalExclusive, drops reverted turn, keeps skill catalog.
    const f0 = join(dir, 'f0.jsonl')
    const f1 = join(dir, 'f1.jsonl')
    await writeFile(f0, jsonl([
      { ordinal: 0, type: 'session_meta', payload: { id: thread, cwd: '/repo', timestamp: '2026-12-04T01:00:00Z', model_provider: 'openai' } },
      { ordinal: 1, type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { ordinal: 2, ...catalogMsg('/repo') },
      { ordinal: 3, ...skillInj('t1', '/repo') },
      { ordinal: 4, type: 'event_msg', payload: { type: 'item_completed', thread_id: thread, item: { type: 'FileChange', id: 'fc-1' } } },
      { ordinal: 5, type: 'event_msg', payload: { type: 'item_completed', thread_id: thread, item: { type: 'SubAgentActivity', id: 'sa-1', kind: 'started' } } },
      { ordinal: 6, type: 'token_usage_record', payload: { thread_id: thread, thread_token_usage: { input_tokens: 2_500, cached_input_tokens: 500, output_tokens: 100 } } },
      { ordinal: 7, ...tc(2_500, 500, 100, 20_000) },
      // Reverted turn at ordinals 8..10 must be excluded by endOrdinalExclusive = 8:
      { ordinal: 8, type: 'event_msg', payload: { type: 'item_completed', thread_id: thread, item: { type: 'FileChange', id: 'fc-reverted' } } },
      { ordinal: 9, type: 'token_usage_record', payload: { thread_id: thread, thread_token_usage: { input_tokens: 99_000, cached_input_tokens: 0, output_tokens: 9_000 } } },
      { ordinal: 10, ...tc(99_000, 0, 9_000) },
    ]))
    await writeFile(f1, jsonl([
      { ordinal: 8, type: 'session_meta', payload: { id: thread, cwd: '/repo/sub', timestamp: '2026-12-04T02:00:00Z', model_provider: 'openai' } },
      { ordinal: 9, type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } },
      { ordinal: 10, ...skillRead('t2', '/repo') },
    ]))
    const reader = new RolloutReader(f1, thread, '/repo', dir, undefined, [{ file: f0, endOrdinalExclusive: 8 }])
    await reader.poll(false)
    assert.equal(reader.attributable, true)
    assert.equal(reader.prefixesReady, true)
    const snap = reader.collector.snapshot()!
    assert.equal(snap.core.cwd, '/repo/sub')
    assert.equal(snap.session.startedAt, Date.parse('2026-12-04T01:00:00Z'))
    assert.equal(snap.session.cacheHitPercent, 20)
    assert.equal(snap.session.contextPercent, 4) // round((20000-12000)/(200000-12000)*100)
    assert.deepEqual(snap.session.counts, { tokens: 2_100, tools: 2, agents: 1, skills: 2 })

    // 2. 2-hop chain with compressed F0.zst -> plain F1 -> F2: keeps cumulative progression without replaying deleted/reverted items.
    const f0Zst = join(dir, 'f0.jsonl.zst')
    await writeFile(f0Zst, zlib.zstdCompressSync(await readFile(f0)))
    const f2 = join(dir, 'f2.jsonl')
    await appendFile(f1, jsonl([
      { ordinal: 11, type: 'token_usage_record', payload: { thread_id: thread, thread_token_usage: { input_tokens: 4_500, cached_input_tokens: 500, output_tokens: 300 } } },
      { ordinal: 12, ...tc(4_500, 500, 300) },
      { ordinal: 13, type: 'event_msg', payload: { type: 'item_completed', thread_id: thread, item: { type: 'FileChange', id: 'fc-f1-reverted' } } },
    ]))
    await writeFile(f2, jsonl([
      { ordinal: 13, type: 'session_meta', payload: { id: thread, cwd: '/repo/sub2', timestamp: '2026-12-04T03:00:00Z', model_provider: 'openai' } },
      { ordinal: 14, type: 'event_msg', payload: { type: 'item_completed', thread_id: thread, item: { type: 'WebSearch', id: 'ws-2' } } },
    ]))
    const twoHop = new RolloutReader(f2, thread, '/repo', dir, undefined, [
      { file: f0Zst, endOrdinalExclusive: 8 },
      { file: f1, endOrdinalExclusive: 13 },
    ])
    await twoHop.poll(false)
    await twoHop.poll(false)
    assert.equal(twoHop.prefixesReady, true)
    assert.equal(twoHop.collector.snapshot()!.session.startedAt, Date.parse('2026-12-04T01:00:00Z'))
    assert.deepEqual(twoHop.collector.snapshot()!.session.counts, { tokens: 4_300, tools: 3, agents: 1, skills: 2 })

    // 3. Paginated subagent prefix skips pre-historyStart activity while preserving catalog for post-revert reads.
    const c0 = join(dir, 'c0.jsonl')
    const c1 = join(dir, 'c1.jsonl')
    await writeFile(c0, jsonl([
      { ordinal: 0, type: 'session_meta', payload: { id: thread, cwd: '/repo', timestamp: '2026-12-04T01:00:00Z', history_mode: 'paginated', subagent_history_start_ordinal: 3 } },
      { ordinal: 1, ...catalogMsg('/repo') },
      { ordinal: 2, ...tc(80_000, 0, 1_000) },
      { ordinal: 3, ...tc(1_500, 0, 200) },
    ]))
    await writeFile(c1, jsonl([
      { ordinal: 4, type: 'session_meta', payload: { id: thread, cwd: '/repo', timestamp: '2026-12-04T02:00:00Z' } },
      { ordinal: 5, type: 'event_msg', payload: { type: 'task_started', turn_id: 'c-t2' } },
      { ordinal: 6, ...skillRead('c-t2', '/repo') },
    ]))
    const childReader = new RolloutReader(c1, thread, '/repo', dir, undefined, [{ file: c0, endOrdinalExclusive: 4 }])
    await childReader.poll(false)
    assert.equal(childReader.attributable, true)
    assert.deepEqual(childReader.collector.snapshot()!.session.counts, { tokens: 1_700, tools: 1, agents: 0, skills: 1 })

    // 4. Corrupt/missing-ordinal/foreign prefixes latch errors, while missing ENOENT prefix recovers once created.
    const missingOrdPrefix = join(dir, 'missing-ord.jsonl')
    await writeFile(missingOrdPrefix, jsonl([
      { type: 'session_meta', payload: { id: thread, cwd: '/repo', timestamp: '2026-12-04T01:00:00Z' } },
    ]))
    const rMissingOrd = new RolloutReader(f1, thread, '/repo', dir, undefined, [{ file: missingOrdPrefix, endOrdinalExclusive: 2 }])
    await assert.rejects(rMissingOrd.poll(false), /ordinal/)
    assert.equal(rMissingOrd.attributable, false)
    await assert.rejects(rMissingOrd.poll(false), /ordinal/)

    const badJsonPrefix = join(dir, 'bad-json.jsonl')
    await writeFile(badJsonPrefix, '{bad\n')
    const rBadJson = new RolloutReader(f1, thread, '/repo', dir, undefined, [{ file: badJsonPrefix, endOrdinalExclusive: 2 }])
    await assert.rejects(rBadJson.poll(false), /invalid JSON/)
    assert.equal(rBadJson.attributable, false)

    const badZstPrefix = join(dir, 'bad.jsonl.zst')
    await writeFile(badZstPrefix, Buffer.from('not zstd\n'))
    const rBadZst = new RolloutReader(f1, thread, '/repo', dir, undefined, [{ file: badZstPrefix, endOrdinalExclusive: 2 }])
    await assert.rejects(rBadZst.poll(false), /decompressed/)
    assert.equal(rBadZst.attributable, false)

    const foreignPrefix = join(dir, 'foreign.jsonl')
    await writeFile(foreignPrefix, jsonl([
      { ordinal: 0, type: 'session_meta', payload: { id: 'other-thread', cwd: '/repo', timestamp: '2026-12-04T01:00:00Z' } },
    ]))
    const rForeign = new RolloutReader(f1, thread, '/repo', dir, undefined, [{ file: foreignPrefix, endOrdinalExclusive: 2 }])
    await assert.rejects(rForeign.poll(false), /another Codex thread/)
    assert.equal(rForeign.attributable, false)

    const delayedPrefix = join(dir, 'delayed.jsonl')
    const f1Clean = join(dir, 'f1-clean.jsonl')
    await writeFile(f1Clean, jsonl([
      { ordinal: 8, type: 'session_meta', payload: { id: thread, cwd: '/repo/sub', timestamp: '2026-12-04T02:00:00Z', model_provider: 'openai' } },
    ]))
    const rDelayed = new RolloutReader(f1Clean, thread, '/repo', dir, undefined, [{ file: delayedPrefix, endOrdinalExclusive: 8 }])
    await assert.rejects(rDelayed.poll(false), { code: 'ENOENT' })
    assert.equal(rDelayed.prefixesReady, false)
    await writeFile(delayedPrefix, await readFile(f0))
    await rDelayed.poll(false)
    assert.equal(rDelayed.prefixesReady, true)
    assert.equal(rDelayed.collector.snapshot()!.session.counts.tokens, 2_100)

    // 5. Plain and compressed prefixes handle missing trailing newline, 0-byte zstd frame, and split UTF-8 after early stop.
    const noNlPrefixPlain = join(dir, 'no-nl-prefix.jsonl')
    const noNlPrefixZst = join(dir, 'no-nl-prefix.jsonl.zst')
    const noNlPayload = jsonl([
      { ordinal: 0, type: 'session_meta', payload: { id: thread, cwd: '/repo', timestamp: '2026-12-04T01:00:00Z' } },
    ]) + JSON.stringify({ ordinal: 1, ...tc(2_500, 0, 0) })
    await writeFile(noNlPrefixPlain, noNlPayload, 'utf8')
    await writeFile(noNlPrefixZst, zlib.zstdCompressSync(Buffer.from(noNlPayload, 'utf8')))
    for (const file of [noNlPrefixPlain, noNlPrefixZst]) {
      const rNoNlPrefix = new RolloutReader(f1Clean, thread, '/repo', dir, undefined, [{ file, endOrdinalExclusive: 5 }])
      await rNoNlPrefix.poll(false)
      assert.equal(rNoNlPrefix.attributable, true, file)
      assert.equal(rNoNlPrefix.prefixesReady, true, file)
      assert.equal(rNoNlPrefix.collector.snapshot()!.session.counts.tokens, 2_500, file)
    }

    const emptyZstPrefix = join(dir, 'empty-payload-prefix.jsonl.zst')
    await writeFile(emptyZstPrefix, zlib.zstdCompressSync(Buffer.alloc(0)))
    const rEmptyZstPrefix = new RolloutReader(f1Clean, thread, '/repo', dir, undefined, [{ file: emptyZstPrefix, endOrdinalExclusive: 2 }])
    await assert.rejects(rEmptyZstPrefix.poll(false), /decompressed/)
    assert.equal(rEmptyZstPrefix.attributable, false)
    await assert.rejects(rEmptyZstPrefix.poll(false), /decompressed/)

    const splitUtf8StopPlain = join(dir, 'split-utf8-stop-prefix.jsonl')
    const splitUtf8StopPrefix = join(dir, 'split-utf8-stop-prefix.jsonl.zst')
    const stopBytes = Buffer.concat([
      Buffer.from(jsonl([
        { ordinal: 0, type: 'session_meta', payload: { id: thread, cwd: '/repo', timestamp: '2026-12-04T01:00:00Z' } },
        { ordinal: 1, ...tc(1_200, 0, 0) },
        { ordinal: 2, ...tc(99_000, 0, 0) },
      ]), 'utf8'),
      Buffer.from([0xe4]),
    ])
    await writeFile(splitUtf8StopPlain, stopBytes)
    await writeFile(splitUtf8StopPrefix, zlib.zstdCompressSync(stopBytes))
    for (const file of [splitUtf8StopPlain, splitUtf8StopPrefix]) {
      const rStopPrefix = new RolloutReader(f1Clean, thread, '/repo', dir, undefined, [{ file, endOrdinalExclusive: 2 }])
      await rStopPrefix.poll(false)
      assert.equal(rStopPrefix.attributable, true, file)
      assert.equal(rStopPrefix.prefixesReady, true, file)
      assert.equal(rStopPrefix.collector.snapshot()!.session.counts.tokens, 1_200, file)
    }

    // Trailing truncated UTF-8 lead byte at EOF when stop === false must be flushed and rejected (not silently ignored).
    const eofTruncatedPlain = join(dir, 'eof-truncated-utf8.jsonl')
    const eofTruncatedZst = join(dir, 'eof-truncated-utf8.jsonl.zst')
    const eofTruncatedBytes = Buffer.concat([
      Buffer.from(jsonl([
        { ordinal: 0, type: 'session_meta', payload: { id: thread, cwd: '/repo', timestamp: '2026-12-04T01:00:00Z' } },
        { ordinal: 1, ...tc(2_500, 0, 0) },
      ]), 'utf8'),
      Buffer.from([0xe4]),
    ])
    await writeFile(eofTruncatedPlain, eofTruncatedBytes)
    await writeFile(eofTruncatedZst, zlib.zstdCompressSync(eofTruncatedBytes))
    for (const file of [eofTruncatedPlain, eofTruncatedZst]) {
      const rTrunc = new RolloutReader(f1Clean, thread, '/repo', dir, undefined, [{ file, endOrdinalExclusive: 5 }])
      await assert.rejects(rTrunc.poll(false), /invalid JSON/, file)
      assert.equal(rTrunc.attributable, false, file)
      await assert.rejects(rTrunc.poll(false), /invalid JSON/, file)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
