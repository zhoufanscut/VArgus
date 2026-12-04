import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { fixtureCheckout } from '../checkout.mts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectWsl } from '../../src/node/wsl.ts'
import { omoHistoryReducer, omoSettingsReducer, OMO_CONFIG_ENTRY } from '../../src/hosts/omo/collect.ts'
import vargus from '../../src/hosts/omo/register.ts'
import { OmoSubagents } from '../../src/hosts/omo/subagents.ts'
import { OmoVcs } from '../../src/hosts/omo/vcs.ts'
import type { SessionEntry } from '../../src/hosts/omo/contracts.ts'
import { makeTheme } from '../../src/theme/index.ts'
import { host } from './omo-host.mts'
test('OmO disable survives reload and stays isolated from another session', async () => {
  const first = host()
  const second = host()
  first.load(); second.load()
  await first.event('session_start'); await second.event('session_start')
  try {
    assert.equal(first.hidden, true)
    assert.equal(second.hidden, true)
    assert.match(first.row?.render(200).join('') ?? '', /sol/)
    await first.command('off')
    assert.equal(first.hidden, false)
    assert.equal(first.listeners, 0)
    assert.equal(second.hidden, true)
    first.event('session_shutdown')
    first.load(); await first.event('session_start')
    assert.equal(first.hidden, false)
    assert.equal(first.row, undefined)
    await first.command('on')
    assert.equal(first.hidden, true)
    assert.equal(first.listeners, 1)
  } finally {
    first.event('session_shutdown'); second.event('session_shutdown')
  }
  assert.equal(first.hidden, false)
  assert.equal(second.hidden, false)
  assert.equal(first.listeners, 0)
  assert.equal(second.listeners, 0)
})

test('OmO warns on a redraw after missed updates and clears the warning after recovery', async t => {
  const h = host()
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const hadNoColor = 'NO_COLOR' in process.env
  const savedNoColor = process.env.NO_COLOR
  delete process.env.NO_COLOR
  const isWsl = detectWsl()
  const theme = makeTheme('omo-violet', false)
  const staleMark = isWsl ? '!:stale' : '⌛stale'
  const styledSuffix = theme.paint('sep', ' | ') + theme.paint('label', staleMark)
  h.load(); await h.event('session_start')
  const raw = () => h.row!.render(200)[0]!
  const text = () => raw().replace(/\x1b\[[0-9;]*m/g, '')
  try {
    const healthyRaw = raw()
    const healthy = text()
    now += 4500
    assert.equal(text(), healthy)
    h.ctx.getContextUsage = () => { throw new Error('collection failed') }
    await h.event('message_end')
    now += 501
    assert.equal(raw(), healthyRaw + styledSuffix)
    assert.equal(text(), healthy + ' | ' + staleMark)
    h.ctx.getContextUsage = () => {
      now += 6000
      return { tokens: 750, contextWindow: 1000, percent: 75 }
    }
    await h.event('message_end')
    assert.match(text(), /ctx:75%/)
    assert.doesNotMatch(text(), new RegExp(staleMark))
  } finally {
    h.event('session_shutdown')
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
  }
})

test('OmO honours NO_COLOR only when non-empty, matching the other hosts', async () => {
  const hadNoColor = 'NO_COLOR' in process.env
  const savedNoColor = process.env.NO_COLOR
  try {
    process.env.NO_COLOR = ''
    const colored = host()
    colored.load(); await colored.event('session_start')
    const emptyLine = colored.row?.render(200).join('') ?? ''
    colored.event('session_shutdown')
    assert.ok(emptyLine.includes('\x1b[38;2;'), 'empty NO_COLOR must keep ANSI colours')

    process.env.NO_COLOR = '1'
    const plain = host()
    plain.load(); await plain.event('session_start')
    const plainLine = plain.row?.render(200).join('') ?? ''
    plain.event('session_shutdown')
    assert.equal(plainLine.includes('\x1b['), false, 'non-empty NO_COLOR must strip all ANSI codes')
  } finally {
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
  }
})

test('OmO stale trimming preserves whole fragments containing ` | ` under NO_COLOR', async t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const hadNoColor = 'NO_COLOR' in process.env
  const savedNoColor = process.env.NO_COLOR
  process.env.NO_COLOR = '1'
  const isWsl = detectWsl()
  const staleMark = isWsl ? '!:stale' : '⌛stale'
  const h = host('tui', '/a | b')
  h.load(); await h.event('session_start')
  try {
    // Narrow live width drops session and folder before model and context.
    assert.deepEqual(h.row?.render(24), ['  sol:high | ctx:25%'])
    h.ctx.getContextUsage = () => { throw new Error('collection failed') }
    await h.event('message_end')
    now += 6000
    assert.deepEqual(h.row?.render(24), [`  sol:high | ${staleMark}`])
    assert.deepEqual(h.row?.render(17), [`  ${staleMark}`])
  } finally {
    h.event('session_shutdown')
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
  }
})

test('OmO configuration changes rendering and keeps a disabled session disabled', async () => {
  const h = host()
  h.load(); await h.event('session_start')
  try {
    await h.command('config {"model":false}')
    assert.doesNotMatch(h.row?.render(200).join('') ?? '', /sol/)
    await h.command('off')
    await h.command('config {"model":true}')
    assert.equal(h.hidden, false)
    assert.equal(h.listeners, 0)
  } finally { h.event('session_shutdown') }
})

test('OmO leaves RPC and print surfaces untouched', async () => {
  for (const mode of ['rpc', 'print', 'json']) {
    const h = host(mode)
    h.load(); await h.event('session_start')
    await h.command('on')
    assert.equal(h.hidden, false)
    assert.equal(h.row, undefined)
    assert.equal(h.listeners, 0)
    h.event('session_shutdown')
  }
})

test('native assistant edits preserve consumed tokens across live updates and reload', async () => {
  const h = host()
  const original: SessionEntry = {
    id: 'original', type: 'message', timestamp: '',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Original' }],
      usage: { input: 100, output: 20, cacheRead: 40, cacheWrite: 60 } },
  }
  const edited: SessionEntry = {
    id: 'edited', type: 'message', timestamp: '',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Edited' }],
      usage: { input: 100, output: 20, cacheRead: 40, cacheWrite: 60 } },
  }
  const text = () => h.row?.render(200).join('').replace(/\x1b\[[0-9;]*m/g, '') ?? ''
  h.append(original)
  h.load(); await h.event('session_start')
  try {
    assert.match(text(), /token:180\(20%\)/)
    h.append({ id: 'miss', type: 'message', timestamp: '', message: {
      role: 'assistant', usage: { input: 25, output: 5, cacheRead: 0, cacheWrite: 0 },
    } })
    await h.event('message_end')
    assert.match(text(), /token:210\(0%\)/)
    h.event('session_before_tree', { preparation: { targetId: 'original' } })
    h.append(edited)
    await h.event('session_tree', { newLeafId: 'edited', oldLeafId: 'original' })
    assert.match(text(), /token:210\(0%\)/)
    h.event('session_shutdown')
    h.load(); await h.event('session_start')
    assert.match(text(), /token:210\(0%\)/)
    // A navigation to an existing response, and another actual response with
    // identical usage, must not be mistaken for an edit.
    h.event('session_before_tree', { preparation: { targetId: 'original' } })
    await h.event('session_tree', { newLeafId: 'original', oldLeafId: 'edited' })
    h.append({ ...original, id: 'second-response' })
    await h.event('message_end')
    assert.match(text(), /token:390\(20%\)/)
  } finally { h.event('session_shutdown') }
})

test('OmO live streaming computes decode t/s excluding TTFT and clears on model switch or compaction', async t => {
  const h = host()
  let perf = 1000
  t.mock.method(performance, 'now', () => perf)
  const text = () => h.row?.render(200).join('').replace(/\x1b\[[0-9;]*m/g, '') ?? ''
  h.load(); await h.event('session_start')
  try {
    // 500ms TTFT after message_start before thinking_start, then 800ms stream for 120 output tokens => 150t/s
    const assistantMsg = { role: 'assistant', usage: { input: 100, output: 120, cacheRead: 400, cacheWrite: 0 }, stopReason: 'stop' }
    h.event('message_start', { message: { role: 'assistant' } })
    perf += 500
    h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'thinking_start' } })
    perf += 400
    h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_delta' } })
    perf += 400
    h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_end' } })
    h.append({ id: 'm1', type: 'message', timestamp: '', message: assistantMsg })
    await h.event('message_end', { message: assistantMsg })
    assert.match(text(), /token:220\(80%, 150t\/s\)/)

    // Short burst (< 500ms) keeps the previous valid rate.
    const shortMsg = { role: 'assistant', usage: { input: 100, output: 20, cacheRead: 400, cacheWrite: 0 }, stopReason: 'stop' }
    h.event('message_start', { message: { role: 'assistant' } })
    perf += 100
    h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_start' } })
    perf += 100
    h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_end' } })
    h.append({ id: 'm2', type: 'message', timestamp: '', message: shortMsg })
    await h.event('message_end', { message: shortMsg })
    assert.match(text(), /token:340\(80%, 150t\/s\)/)

    // Aborted, error and deferred replies keep the previous rate; assistant edit keeps the rate.
    for (const stopReason of ['aborted', 'error', 'deferred'] as const) {
      h.event('message_start', { message: { role: 'assistant' } })
      perf += 600
      await h.event('message_end', { message: { role: 'assistant', stopReason, usage: { output: 0 } } })
      assert.match(text(), /token:340\(80%, 150t\/s\)/)
    }

    h.event('session_before_tree', { preparation: { targetId: 'm1' } })
    h.append({ id: 'm1-edit', type: 'message', timestamp: '', message: assistantMsg })
    await h.event('session_tree', { newLeafId: 'm1-edit', oldLeafId: 'm1' })
    assert.match(text(), /token:340\(80%, 150t\/s\)/)

    // Non-edit tree navigation clears the rate.
    h.event('session_before_tree', { preparation: { targetId: 'm1' } })
    await h.event('session_tree', { newLeafId: 'm1', oldLeafId: 'm1-edit' })
    assert.match(text(), /token:340\(80%\)(?!.*t\/s)/)

    const streamTurn = async (id: string, output: number, durationMs: number) => {
      h.event('message_start', { message: { role: 'assistant' } })
      h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_delta' } })
      perf += durationMs
      h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_delta' } })
      const msg = { ...assistantMsg, usage: { input: 50, output, cacheRead: 150, cacheWrite: 0 } }
      h.append({ id, type: 'message', timestamp: '', message: msg })
      await h.event('message_end', { message: msg })
    }

    // Provider-only switch, missing-previousModel switch, and model deselection clear the rate.
    await streamTurn('m3', 80, 1000)
    assert.match(text(), /80t\/s\)/)
    await h.event('model_select', {
      previousModel: { id: 'gpt-6.1-sol', provider: 'test' },
      model: { id: 'gpt-6.1-sol', provider: 'other-provider' },
    })
    assert.doesNotMatch(text(), /t\/s/)

    await streamTurn('m4', 80, 1000)
    assert.match(text(), /80t\/s\)/)
    await h.event('model_select', { model: { id: 'claude-opus-5-5', provider: 'anthropic' } })
    assert.doesNotMatch(text(), /t\/s/)

    await streamTurn('m4b', 80, 1000)
    assert.match(text(), /80t\/s\)/)
    await h.event('model_select', { model: undefined }, { ...h.ctx, model: undefined })
    assert.doesNotMatch(text(), /t\/s/)

    // Completed response with zero output clears the rate.
    await streamTurn('m5', 80, 1000)
    assert.match(text(), /80t\/s\)/)
    h.event('message_start', { message: { role: 'assistant' } })
    await h.event('message_end', { message: { role: 'assistant', stopReason: 'stop', usage: { input: 50, output: 0 } } })
    assert.doesNotMatch(text(), /t\/s/)

    // Compaction also clears a recorded rate.
    await streamTurn('m6', 80, 1000)
    assert.match(text(), /80t\/s\)/)
    await h.event('session_compact')
    assert.doesNotMatch(text(), /t\/s/)
  } finally { h.event('session_shutdown') }
})

test('OmO auto theme defaults to omo-violet, supports explicit overrides, and falls back to graphite', async () => {
  const savedNoColor = process.env.NO_COLOR
  const h = host()
  try {
    delete process.env.NO_COLOR
    const omo = makeTheme('omo-violet', false)
    const graphite = makeTheme('graphite', false)
    h.load(); await h.event('session_start')
    assert.ok((h.row?.render(200).join('') ?? '').includes(omo.paint('sep', ' | ')))

    await h.command('config {"theme":" Auto "}')
    assert.ok((h.row?.render(200).join('') ?? '').includes(omo.paint('sep', ' | ')))

    await h.command('config {"theme":"graphite"}')
    assert.ok((h.row?.render(200).join('') ?? '').includes(graphite.paint('sep', ' | ')))

    await h.command('config {"theme":"nope"}')
    assert.ok((h.row?.render(200).join('') ?? '').includes(graphite.paint('sep', ' | ')))
  } finally {
    h.event('session_shutdown')
    if (savedNoColor === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = savedNoColor
  }
})

test('OmO live-reloads checkout vargus.jsonc edits and deletions in place, preserves t/s and overrides, and isolates explicit fileOptions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-live-config-'))
  const savedNoColor = process.env.NO_COLOR
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedHome = process.env.HOME
  const sessions: Array<ReturnType<typeof host>> = []
  try {
    delete process.env.NO_COLOR
    process.env.HOME = dir
    process.env.OMO_CODING_AGENT_DIR = join(dir, 'agent')
    const checkout = await fixtureCheckout(dir)
    const sharedConfig = join(checkout, 'vargus.jsonc')
    const explicitConfig = join(dir, 'explicit.jsonc')
    await writeFile(sharedConfig, '{"theme":"omo-violet"}')
    await writeFile(explicitConfig, '{"theme":"graphite"}')

    t.mock.timers.enable({ apis: ['setInterval'] })
    const mod = await import(pathToFileURL(join(checkout, 'src/hosts/omo/register.ts')).href + '?live')
    const omo = makeTheme('omo-violet', false)
    const graphite = makeTheme('graphite', false)
    const daylight = makeTheme('daylight', false)

    // 1. Default loader polls checkout vargus.jsonc every 1s, reconfigures in place, and keeps live t/s.
    const live = host('tui', dir)
    sessions.push(live)
    live.load(mod.default)
    await live.event('session_start')
    const row = () => live.row?.render(200).join('') ?? ''
    assert.equal(live.listeners, 1)
    assert.ok(row().includes(omo.paint('sep', ' | ')))
    assert.match(row(), /sol/)

    // Establish a live decode t/s reading.
    let perf = 1000
    t.mock.method(performance, 'now', () => perf)
    const msg = { role: 'assistant', usage: { input: 100, output: 120, cacheRead: 400, cacheWrite: 0 }, stopReason: 'stop' }
    live.event('message_start', { message: { role: 'assistant' } })
    perf += 200
    live.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_start' } })
    perf += 800
    live.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_end' } })
    live.append({ id: 'm1', type: 'message', timestamp: '', message: msg })
    await live.event('message_end', { message: msg })
    assert.match(row(), /150t\/s/)

    // Edit vargus.jsonc without /reload -> applies on next 1s tick and preserves 150t/s.
    await writeFile(sharedConfig, '{"theme":"graphite","model":false,"rateLimits":false}')
    t.mock.timers.tick(1000)
    await live.drain()
    assert.ok(row().includes(graphite.paint('sep', ' | ')))
    assert.doesNotMatch(row(), /sol/)
    assert.equal(live.listeners, 0)
    assert.match(row(), /150t\/s/)

    // Broken JSONC mid-edit replaces the row with an alert-styled error tip until fixed or deleted.
    await writeFile(sharedConfig, '{broken')
    t.mock.timers.tick(1000)
    await live.drain()
    assert.ok(row().includes(graphite.paint('alert', '[CONFIG ERR] vargus.jsonc:').replace(/\x1b\[0m$/, '')))
    assert.doesNotMatch(row(), /sol|150t\/s/)

    // Deleting vargus.jsonc reverts to defaults on next 1s tick and preserves 150t/s.
    await rm(sharedConfig)
    t.mock.timers.tick(1000)
    await live.drain()
    assert.ok(row().includes(omo.paint('sep', ' | ')))
    assert.match(row(), /sol/)
    assert.equal(live.listeners, 1)
    assert.match(row(), /150t\/s/)

    // 2. configuredVargus keeps precedence: /vargus config > --config > vargus.jsonc > defaults.
    const layered = host('tui', dir)
    sessions.push(layered)
    layered.load(mod.configuredVargus(explicitConfig))
    await layered.event('session_start')
    await layered.command('config {"model":false}')
    await writeFile(sharedConfig, '{"model":true,"context":false,"theme":"daylight"}')
    t.mock.timers.tick(1000)
    await layered.drain()
    const layeredRow = layered.row?.render(200).join('') ?? ''
    assert.ok(layeredRow.includes(graphite.paint('sep', ' | ')))
    assert.doesNotMatch(layeredRow, /sol/)
    assert.doesNotMatch(layeredRow, /ctx:/)
    assert.equal(layeredRow.includes(daylight.paint('sep', ' | ')), false)

    // 3. Explicit fileOptions in vargus(api, {}) does not read or poll checkout vargus.jsonc.
    const explicitOnly = host('tui', dir)
    sessions.push(explicitOnly)
    explicitOnly.load(api => mod.default(api, {}))
    await explicitOnly.event('session_start')
    t.mock.timers.tick(1000)
    await explicitOnly.drain()
    assert.match(explicitOnly.row?.render(200).join('') ?? '', /sol/)
  } finally {
    for (const s of sessions) s.event('session_shutdown')
    if (savedNoColor === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = savedNoColor
    if (savedAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR
    else process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    await rm(dir, { recursive: true, force: true })
  }
})

test('OmO live-reloads customTheme and lets --config and /vargus config theme overrides win or clear it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-custom-theme-'))
  const savedNoColor = process.env.NO_COLOR
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedHome = process.env.HOME
  const sessions: Array<ReturnType<typeof host>> = []
  try {
    delete process.env.NO_COLOR
    process.env.HOME = dir
    process.env.OMO_CODING_AGENT_DIR = join(dir, 'agent')
    const checkout = await fixtureCheckout(dir)
    const sharedConfig = join(checkout, 'vargus.jsonc')
    const explicitConfig = join(dir, 'explicit.jsonc')
    await writeFile(sharedConfig, JSON.stringify({ customTheme: { sep: '#112233' } }))
    await writeFile(explicitConfig, JSON.stringify({ theme: 'daylight' }))

    t.mock.timers.enable({ apis: ['setInterval'] })
    const mod = await import(pathToFileURL(join(checkout, 'src/hosts/omo/register.ts')).href + '?custom')
    const omo = makeTheme('omo-violet', false)
    const daylight = makeTheme('daylight', false)
    const custom1 = makeTheme('omo-violet', false, undefined, { sep: '#112233' })
    const custom2 = makeTheme('omo-violet', false, undefined, { sep: '#445566' })

    const live = host('tui', dir)
    sessions.push(live)
    live.load(mod.default)
    await live.event('session_start')
    const row = () => live.row?.render(200).join('') ?? ''
    assert.ok(row().includes(custom1.paint('sep', ' | ')))

    await writeFile(sharedConfig, JSON.stringify({ customTheme: { sep: '#445566' } }))
    t.mock.timers.tick(1000)
    await live.drain()
    assert.ok(row().includes(custom2.paint('sep', ' | ')))

    // Session `/vargus config {"theme": ...}` overrides checkout customTheme.
    await live.command('config {"theme":"daylight"}')
    assert.ok(row().includes(daylight.paint('sep', ' | ')))
    assert.equal(row().includes(custom2.paint('sep', ' | ')), false)

    // Session `/vargus config {"customTheme": ...}` overlays and `null` clears back to default.
    await live.command('config {"customTheme":{"sep":"#778899"}}')
    assert.ok(row().includes(makeTheme('daylight', false, undefined, { sep: '#778899' }).paint('sep', ' | ')))
    await live.command('config {"customTheme":null}')
    assert.ok(row().includes(daylight.paint('sep', ' | ')))

    // Removing customTheme from checkout reverts when no session override is set.
    const clean = host('tui', dir)
    sessions.push(clean)
    clean.load(mod.default)
    await clean.event('session_start')
    assert.ok((clean.row?.render(200).join('') ?? '').includes(custom2.paint('sep', ' | ')))
    await rm(sharedConfig)
    t.mock.timers.tick(1000)
    await clean.drain()
    assert.ok((clean.row?.render(200).join('') ?? '').includes(omo.paint('sep', ' | ')))

    // Explicit `--config` setting `"theme"` overrides checkout `customTheme`.
    await writeFile(sharedConfig, JSON.stringify({ customTheme: { sep: '#112233' } }))
    const layered = host('tui', dir)
    sessions.push(layered)
    layered.load(mod.configuredVargus(explicitConfig))
    await layered.event('session_start')
    const layeredRow = layered.row?.render(200).join('') ?? ''
    assert.ok(layeredRow.includes(daylight.paint('sep', ' | ')))
    assert.equal(layeredRow.includes(custom1.paint('sep', ' | ')), false)

    // Cold-start broken vargus.jsonc mounts with [CONFIG ERR] and recovers when fixed.
    await writeFile(sharedConfig, '{broken')
    const brokenStart = host('tui', dir)
    sessions.push(brokenStart)
    brokenStart.load(mod.default)
    await brokenStart.event('session_start')
    const brokenRow = () => brokenStart.row?.render(200).join('') ?? ''
    assert.ok(brokenRow().includes(omo.paint('alert', '[CONFIG ERR] vargus.jsonc:').replace(/\x1b\[0m$/, '')))
    await writeFile(sharedConfig, JSON.stringify({ theme: 'daylight' }))
    t.mock.timers.tick(1000)
    await brokenStart.drain()
    assert.ok(brokenRow().includes(daylight.paint('sep', ' | ')))
  } finally {
    for (const s of sessions) s.event('session_shutdown')
    if (savedNoColor === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = savedNoColor
    if (savedAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR
    else process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    await rm(dir, { recursive: true, force: true })
  }
})

test('OmO supports legacy synchronous SessionManager reads without version detection', async () => {
  const h = host('tui', '/repo', { syncReads: true })
  const original: SessionEntry = {
    id: 'orig', type: 'message', timestamp: '',
    message: { role: 'assistant', usage: { input: 80, output: 20, cacheRead: 0, cacheWrite: 0 } },
  }
  const edited: SessionEntry = {
    id: 'orig-edit', type: 'message', timestamp: '',
    message: { role: 'assistant', usage: { input: 80, output: 20, cacheRead: 0, cacheWrite: 0 } },
  }
  const text = () => h.row?.render(200).join('').replace(/\x1b\[[0-9;]*m/g, '') ?? ''
  h.append(original)
  h.load()
  await h.event('session_start')
  try {
    assert.equal(h.hidden, true)
    assert.match(text(), /token:100\(0%\)/)
    h.event('session_before_tree', { preparation: { targetId: 'orig' } })
    h.append(edited)
    await h.event('session_tree', { newLeafId: 'orig-edit', oldLeafId: 'orig' })
    assert.match(text(), /token:100\(0%\)/)
    await h.command('off')
    assert.equal(h.hidden, false)
    await h.command('on')
    assert.equal(h.hidden, true)
    await h.command('config {"model":false}')
    assert.doesNotMatch(text(), /sol/)
  } finally {
    h.event('session_shutdown')
  }
})

test('OmO handles SessionDisposedError and StaleExtensionContextError across start, timers, listeners, tree, and commands without unhandled rejections', async t => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  const disposedError = () => Object.assign(new Error('The session was disposed'), { name: 'SessionDisposedError' })
  const staleError = () => Object.assign(new Error('Stale extension context'), { name: 'StaleExtensionContextError' })

  try {
    // 1. SessionDisposedError during start().
    {
      const h = host('tui', '/repo', {
        reduceHistory: async () => { throw disposedError() },
      })
      h.load()
      await h.event('session_start')
      assert.equal(h.hidden, false)
      assert.equal(h.row, undefined)
      assert.equal(h.listeners, 0)
    }

    // 2. SessionDisposedError during 1s timer tick retires cleanly and stops ticking.
    {
      t.mock.timers.enable({ apis: ['setInterval'] })
      let failHistory = false
      let calls = 0
      const h = host('tui', '/repo', {
        reduceHistory: async (reducer, fallback) => {
          if (failHistory && (reducer as unknown) === omoHistoryReducer) {
            calls++
            throw disposedError()
          }
          return fallback()
        },
      })
      h.load()
      await h.event('session_start')
      assert.equal(h.hidden, true)
      failHistory = true
      t.mock.timers.tick(1000)
      await h.drain()
      assert.equal(calls, 1)
      assert.equal(h.hidden, false)
      assert.equal(h.row, undefined)
      assert.equal(h.listeners, 0)
      t.mock.timers.tick(1000)
      await h.drain()
      assert.equal(calls, 1)
      t.mock.timers.reset()
    }

    // 3. SessionDisposedError during onSubscriptionLimits callback, session_tree, and /vargus commands.
    {
      let subListener: (() => void) | undefined
      let failReduce = false
      let failGetEntry = false
      const h = host('tui', '/repo', {
        reduceHistory: async (reducer, fallback) => {
          if (failReduce && (reducer as unknown) === omoHistoryReducer) throw disposedError()
          return fallback()
        },
        getEntry: async (_id, fallback) => {
          if (failGetEntry) throw disposedError()
          return fallback()
        },
      })
      const apiWithSub: typeof vargus = api => {
        const origOnSub = api.onSubscriptionLimits
        vargus({
          ...api,
          onSubscriptionLimits(listener) {
            subListener = () => listener({ provider: 'test', account: 'a', reportedAt: new Date().toISOString(), windows: [] })
            return origOnSub(listener)
          },
        }, {})
      }
      h.load(apiWithSub)
      await h.event('session_start')
      assert.ok(subListener)
      failReduce = true
      subListener()
      await h.drain()
      assert.equal(h.hidden, false)

      // Restart cleanly, then trigger SessionDisposedError in session_tree and /vargus on/config.
      failReduce = false
      await h.event('session_start')
      assert.equal(h.hidden, true)
      h.event('session_before_tree', { preparation: { targetId: 'x' } })
      failGetEntry = true
      await h.event('session_tree', { newLeafId: 'y', oldLeafId: 'x' })
      failGetEntry = false

      const savedReduce = h.ctx.sessionManager.reduceHistory
      h.ctx.sessionManager.reduceHistory = async () => { throw disposedError() }
      await h.command('on')
      await h.command('config {"model":false}')
      h.ctx.sessionManager.reduceHistory = savedReduce
      h.event('session_shutdown')
    }

    // 4. StaleExtensionContextError thrown from ctx getter after await reduceHistory resolves,
    //    and in model_select without event.model, and in resolveKimiAuth.
    {
      let staleAfterRead = false
      const h = host('tui', '/repo', {
        reduceHistory: async (reducer, fallback) => {
          const result = await fallback()
          if (staleAfterRead && (reducer as unknown) === omoHistoryReducer) {
            Object.defineProperty(h.ctx, 'model', {
              configurable: true,
              get() { throw staleError() },
            })
          }
          return result
        },
      })
      h.load()
      await h.event('session_start')
      assert.equal(h.hidden, true)
      staleAfterRead = true
      await h.event('thinking_level_select')
      assert.equal(h.hidden, false)
      assert.equal(h.row, undefined)
      assert.equal(h.listeners, 0)
    }

    {
      const h = host('tui', '/repo')
      h.load()
      await h.event('session_start')
      assert.equal(h.hidden, true)
      const staleCtx = {
        ...h.ctx,
        get model(): typeof h.ctx.model { throw staleError() },
      }
      await h.event('model_select', {}, staleCtx)
      assert.equal(h.hidden, false)
      assert.equal(h.row, undefined)
      assert.equal(h.listeners, 0)
    }

    {
      const h = host('tui', '/repo', {
        options: { repo: false, branch: false, status: false, rateLimits: true },
      })
      Object.defineProperty(h.ctx, 'model', {
        value: { id: 'kimi-k3', provider: 'kimi-coding' },
        configurable: true,
      })
      let rejectAuth!: (err: unknown) => void
      h.ctx.modelRegistry.getProviderAuth = () => new Promise((_, rej) => { rejectAuth = rej })
      h.load()
      await h.event('session_start')
      assert.equal(h.hidden, true)
      rejectAuth(disposedError())
      await new Promise(resolveTick => setTimeout(resolveTick, 0))
      assert.equal(h.hidden, false)
      assert.equal(h.row, undefined)
      assert.equal(h.listeners, 0)
    }

    await new Promise(resolveTick => setTimeout(resolveTick, 0))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('OmO generation guards discard superseded or stopped start() and update() completions', async () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  // 1. session_shutdown while start() is suspended on omoSettingsReducer mounts nothing.
  {
    const gate = deferred<unknown>()
    const h = host('tui', '/repo', {
      reduceHistory: async (reducer, fallback) => {
        if ((reducer as unknown) === omoSettingsReducer) await gate.promise
        return fallback()
      },
    })
    h.load()
    const starting = h.event('session_start')
    h.event('session_shutdown')
    gate.resolve(undefined)
    await starting
    assert.equal(h.hidden, false)
    assert.equal(h.row, undefined)
    assert.equal(h.listeners, 0)
  }

  // 2. /vargus off while start() is suspended on omoHistoryReducer mounts nothing.
  {
    const gate = deferred<unknown>()
    let blockHistory = true
    const h = host('tui', '/repo', {
      reduceHistory: async (reducer, fallback) => {
        if (blockHistory && (reducer as unknown) === omoHistoryReducer) {
          blockHistory = false
          await gate.promise
        }
        return fallback()
      },
    })
    h.load()
    const starting = h.event('session_start')
    await Promise.resolve()
    await Promise.resolve()
    await h.command('off')
    gate.resolve(undefined)
    await starting
    assert.equal(h.hidden, false)
    assert.equal(h.row, undefined)
    assert.equal(h.listeners, 0)
  }

  // 3. Second session_start completing while first start() is suspended never overwrites newer widget.
  {
    const firstGate = deferred<unknown>()
    let startCalls = 0
    const h = host('tui', '/repo', {
      reduceHistory: async (reducer, fallback) => {
        if ((reducer as unknown) === omoSettingsReducer) {
          startCalls++
          if (startCalls === 1) await firstGate.promise
        }
        return fallback()
      },
    })
    h.load()
    const firstStart = h.event('session_start')
    const secondStart = h.event('session_start')
    await secondStart
    assert.equal(h.hidden, true)
    assert.equal(h.listeners, 1)
    const activeRow = h.row
    firstGate.resolve(undefined)
    await firstStart
    assert.equal(h.hidden, true)
    assert.equal(h.listeners, 1)
    assert.equal(h.row, activeRow)
    h.event('session_shutdown')
  }

  // 4. session_shutdown while update() is suspended never redraws after stop and resolves queued waiters.
  {
    let renderCalls = 0
    const gate = deferred<unknown>()
    let blockNext = false
    const h = host('tui', '/repo', { onRender: () => { renderCalls++ } })
    const baseReduce = h.ctx.sessionManager.reduceHistory
    h.ctx.sessionManager.reduceHistory = async reducer => {
      if (blockNext && (reducer as unknown) === omoHistoryReducer) {
        blockNext = false
        await gate.promise
      }
      return baseReduce(reducer)
    }
    h.load()
    await h.event('session_start')
    const before = renderCalls
    blockNext = true
    const pending1 = h.event('thinking_level_select')
    const pending2 = h.event('thinking_level_select')
    h.event('session_shutdown')
    gate.resolve(undefined)
    await Promise.all([pending1, pending2])
    assert.equal(renderCalls, before)
    assert.equal(h.hidden, false)
  }

  // 5. sessionGen guards in session_tree and /vargus discard stale continuations across session_shutdown/session_start.
  {
    const treeGate = deferred<void>()
    let appendCalls = 0
    const h = host('tui', '/repo')
    const baseGetEntry = h.ctx.sessionManager.getEntry
    let blockEntry = false
    h.ctx.sessionManager.getEntry = async id => {
      if (blockEntry) {
        blockEntry = false
        await treeGate.promise
      }
      return baseGetEntry(id)
    }
    const orig: SessionEntry = {
      id: 'orig-race', type: 'message', timestamp: '',
      message: { role: 'assistant', usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 } },
    }
    const edited: SessionEntry = {
      id: 'edit-race', type: 'message', timestamp: '',
      message: { role: 'assistant', usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 } },
    }
    h.append(orig)
    h.append(edited)
    h.load(api => {
      const origAppend = api.appendEntry
      vargus({
        ...api,
        appendEntry(type, data) {
          if (type === 'vargus-assistant-edit') appendCalls++
          origAppend(type, data)
        },
      }, {})
    })
    await h.event('session_start')
    h.event('session_before_tree', { preparation: { targetId: 'orig-race' } })
    blockEntry = true
    const treePending = h.event('session_tree', { newLeafId: 'edit-race', oldLeafId: 'orig-race' })
    h.event('session_shutdown')
    await h.event('session_start')
    treeGate.resolve()
    await treePending
    assert.equal(appendCalls, 0)

    const cmdGate = deferred<void>()
    let blockCmdSettings = true
    const cmdHost = host('tui', '/repo', {
      reduceHistory: async (reducer, fallback) => {
        if (blockCmdSettings && (reducer as unknown) === omoSettingsReducer) {
          blockCmdSettings = false
          await cmdGate.promise
        }
        return fallback()
      },
    })
    cmdHost.load()
    const cmdPending = cmdHost.command('off')
    cmdHost.event('session_shutdown')
    await cmdHost.event('session_start')
    cmdGate.resolve()
    await cmdPending
    assert.equal(cmdHost.hidden, true)
    cmdHost.event('session_shutdown')
    h.event('session_shutdown')
  }
})

test('OmO serializes concurrent updates and coalesces forced VCS and subagent flags without losing edits', async t => {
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

  let releaseFirst!: () => void
  let blockHistory = false
  let historyCalls = 0
  const h = host('tui', '/repo', {
    options: { repo: true, branch: true, status: true, includeSubagents: true },
    reduceHistory: async (reducer, fallback) => {
      if ((reducer as unknown) === omoHistoryReducer) {
        historyCalls++
        if (blockHistory) {
          blockHistory = false
          await new Promise<void>(resolve => { releaseFirst = resolve })
        }
      }
      return fallback()
    },
  })
  h.load()
  await h.event('session_start')
  try {
    vcsForces.length = 0
    subForces.length = 0
    historyCalls = 0

    blockHistory = true
    const first = h.event('thinking_level_select')
    // Wait until first update is suspended inside reduceHistory.
    await Promise.resolve()
    h.append({
      id: 'm-edit', type: 'message', timestamp: '',
      message: { role: 'assistant', usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 } },
    })
    const forced = h.event('tool_execution_end', { toolName: 'edit' })
    const unforced = h.event('thinking_level_select')
    assert.equal(historyCalls, 1)

    releaseFirst()
    await Promise.all([first, forced, unforced])
    assert.equal(historyCalls, 2)
    assert.deepEqual(vcsForces, [false, true])
    assert.deepEqual(subForces, [false, true])
    assert.match((h.row?.render(200).join('') ?? '').replace(/\x1b\[[0-9;]*m/g, ''), /token:60\(0%\)/)
  } finally {
    h.event('session_shutdown')
  }
})

test('OmO enabling includeSubagents via vargus.jsonc avoids 0-agent flicker before async hydration settles', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-dynamic-sub-'))
  const savedNoColor = process.env.NO_COLOR
  const savedAgentDir = process.env.OMO_CODING_AGENT_DIR
  const savedHome = process.env.HOME
  let h: ReturnType<typeof host> | undefined
  try {
    process.env.NO_COLOR = '1'
    process.env.HOME = dir
    process.env.OMO_CODING_AGENT_DIR = join(dir, 'agent')
    const checkout = await fixtureCheckout(dir)
    const sharedConfig = join(checkout, 'vargus.jsonc')
    await writeFile(sharedConfig, JSON.stringify({ includeSubagents: false, repo: false, branch: false, status: false, rateLimits: false }))

    t.mock.timers.enable({ apis: ['setInterval'] })
    const mod = await import(pathToFileURL(join(checkout, 'src/hosts/omo/register.ts')).href + '?dyn-sub')

    let settingsOverride: { enabled: boolean; options: Record<string, unknown> } | undefined = { enabled: true, options: {} }
    let sessionIdCalls = 0
    const session = host('tui', dir, {
      reduceHistory: async (reducer, fallback) => {
        if ((reducer as unknown) === omoSettingsReducer && settingsOverride) {
          await Promise.resolve()
          return settingsOverride as never
        }
        return fallback()
      },
    })
    h = session
    const baseGetSessionId = session.ctx.sessionManager.getSessionId
    session.ctx.sessionManager.getSessionId = () => {
      sessionIdCalls++
      return baseGetSessionId()
    }
    session.append({
      id: 'm1', type: 'message', timestamp: '',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'task', arguments: {} }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } },
    })
    session.append({
      id: 'r1', type: 'message', timestamp: '',
      message: { role: 'toolResult', toolCallId: 'tc1', toolName: 'task', details: { mode: 'spawn', task_id: 'st_00000001', status: 'completed' } },
    })

    session.load(mod.default)
    await session.event('session_start')
    settingsOverride = undefined
    const line = () => session.row?.render(200).join('') ?? ''
    assert.match(line(), /🤖1|A:1/)
    assert.equal(sessionIdCalls, 0)

    await writeFile(sharedConfig, JSON.stringify({ includeSubagents: true, repo: false, branch: false, status: false, rateLimits: false }))
    t.mock.timers.tick(1000)
    // Immediately after synchronous syncOptions() before async update() resolves, main agent count stays 1 (no 0-agent flicker).
    assert.match(line(), /🤖1|A:1/)
    await session.drain()
    assert.ok(sessionIdCalls > 0)
    assert.match(line(), /🤖1|A:1/)
  } finally {
    h?.event('session_shutdown')
    if (savedNoColor === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = savedNoColor
    if (savedAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR
    else process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    await rm(dir, { recursive: true, force: true })
  }
})
