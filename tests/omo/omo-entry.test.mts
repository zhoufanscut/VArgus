import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { fixtureCheckout } from '../checkout.mts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectWsl } from '../../src/node/wsl.ts'
import type { HistoryReducer, SessionEntry } from '../../src/hosts/omo/contracts.ts'
import { makeTheme } from '../../src/theme/index.ts'
import { host } from './omo-host.mts'
test('OmO disable survives reload and stays isolated from another session', async () => {
  const first = host()
  const second = host()
  first.load(); second.load()
  first.event('session_start'); second.event('session_start')
  try {
    assert.equal(first.hidden, true)
    assert.equal(second.hidden, true)
    assert.match(first.row?.render(200).join('') ?? '', /sol/)
    await first.command('off')
    assert.equal(first.hidden, false)
    assert.equal(first.listeners, 0)
    assert.equal(second.hidden, true)
    first.event('session_shutdown')
    first.load(); first.event('session_start')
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

test('OmO warns on a redraw after missed updates and clears the warning after recovery', t => {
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
  h.load(); h.event('session_start')
  const raw = () => h.row!.render(200)[0]!
  const text = () => raw().replace(/\x1b\[[0-9;]*m/g, '')
  try {
    const healthyRaw = raw()
    const healthy = text()
    now += 4500
    assert.equal(text(), healthy)
    h.ctx.getContextUsage = () => { throw new Error('collection failed') }
    h.event('message_end')
    now += 501
    assert.equal(raw(), healthyRaw + styledSuffix)
    assert.equal(text(), healthy + ' | ' + staleMark)
    h.ctx.getContextUsage = () => {
      now += 6000
      return { tokens: 750, contextWindow: 1000, percent: 75 }
    }
    h.event('message_end')
    assert.match(text(), /ctx:75%/)
    assert.doesNotMatch(text(), new RegExp(staleMark))
  } finally {
    h.event('session_shutdown')
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
  }
})

test('OmO honours NO_COLOR only when non-empty, matching the other hosts', () => {
  const hadNoColor = 'NO_COLOR' in process.env
  const savedNoColor = process.env.NO_COLOR
  try {
    process.env.NO_COLOR = ''
    const colored = host()
    colored.load(); colored.event('session_start')
    const emptyLine = colored.row?.render(200).join('') ?? ''
    colored.event('session_shutdown')
    assert.ok(emptyLine.includes('\x1b[38;2;'), 'empty NO_COLOR must keep ANSI colours')

    process.env.NO_COLOR = '1'
    const plain = host()
    plain.load(); plain.event('session_start')
    const plainLine = plain.row?.render(200).join('') ?? ''
    plain.event('session_shutdown')
    assert.equal(plainLine.includes('\x1b['), false, 'non-empty NO_COLOR must strip all ANSI codes')
  } finally {
    if (hadNoColor) process.env.NO_COLOR = savedNoColor
    else delete process.env.NO_COLOR
  }
})

test('OmO stale trimming preserves whole fragments containing ` | ` under NO_COLOR', t => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const hadNoColor = 'NO_COLOR' in process.env
  const savedNoColor = process.env.NO_COLOR
  process.env.NO_COLOR = '1'
  const isWsl = detectWsl()
  const staleMark = isWsl ? '!:stale' : '⌛stale'
  const h = host('tui', '/a | b')
  h.load(); h.event('session_start')
  try {
    // Narrow live width drops session and folder before model and context.
    assert.deepEqual(h.row?.render(24), ['  sol:high | ctx:25%'])
    h.ctx.getContextUsage = () => { throw new Error('collection failed') }
    h.event('message_end')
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
  h.load(); h.event('session_start')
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
    h.load(); h.event('session_start')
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
  h.load(); h.event('session_start')
  try {
    assert.match(text(), /token:120\(20%\)/)
    h.append({ id: 'miss', type: 'message', timestamp: '', message: {
      role: 'assistant', usage: { input: 25, output: 5, cacheRead: 0, cacheWrite: 0 },
    } })
    h.event('message_end')
    assert.match(text(), /token:150\(0%\)/)
    h.event('session_before_tree', { preparation: { targetId: 'original' } })
    h.append(edited)
    h.event('session_tree', { newLeafId: 'edited', oldLeafId: 'original' })
    assert.match(text(), /token:150\(0%\)/)
    h.event('session_shutdown')
    h.load(); h.event('session_start')
    assert.match(text(), /token:150\(0%\)/)
    // A navigation to an existing response, and another actual response with
    // identical usage, must not be mistaken for an edit.
    h.event('session_before_tree', { preparation: { targetId: 'original' } })
    h.event('session_tree', { newLeafId: 'original', oldLeafId: 'edited' })
    h.append({ ...original, id: 'second-response' })
    h.event('message_end')
    assert.match(text(), /token:270\(20%\)/)
  } finally { h.event('session_shutdown') }
})

test('OmO live streaming computes decode t/s excluding TTFT and clears on model switch or compaction', t => {
  const h = host()
  let perf = 1000
  t.mock.method(performance, 'now', () => perf)
  const text = () => h.row?.render(200).join('').replace(/\x1b\[[0-9;]*m/g, '') ?? ''
  h.load(); h.event('session_start')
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
    h.event('message_end', { message: assistantMsg })
    assert.match(text(), /token:220\(80%, 150t\/s\)/)

    // Short burst (< 500ms) keeps the previous valid rate.
    const shortMsg = { role: 'assistant', usage: { input: 100, output: 20, cacheRead: 400, cacheWrite: 0 }, stopReason: 'stop' }
    h.event('message_start', { message: { role: 'assistant' } })
    perf += 100
    h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_start' } })
    perf += 100
    h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_end' } })
    h.append({ id: 'm2', type: 'message', timestamp: '', message: shortMsg })
    h.event('message_end', { message: shortMsg })
    assert.match(text(), /token:340\(80%, 150t\/s\)/)

    // Aborted, error and deferred replies keep the previous rate; assistant edit keeps the rate.
    for (const stopReason of ['aborted', 'error', 'deferred'] as const) {
      h.event('message_start', { message: { role: 'assistant' } })
      perf += 600
      h.event('message_end', { message: { role: 'assistant', stopReason, usage: { output: 0 } } })
      assert.match(text(), /token:340\(80%, 150t\/s\)/)
    }

    h.event('session_before_tree', { preparation: { targetId: 'm1' } })
    h.append({ id: 'm1-edit', type: 'message', timestamp: '', message: assistantMsg })
    h.event('session_tree', { newLeafId: 'm1-edit', oldLeafId: 'm1' })
    assert.match(text(), /token:340\(80%, 150t\/s\)/)

    // Non-edit tree navigation clears the rate.
    h.event('session_before_tree', { preparation: { targetId: 'm1' } })
    h.event('session_tree', { newLeafId: 'm1', oldLeafId: 'm1-edit' })
    assert.match(text(), /token:340\(80%\)(?!.*t\/s)/)

    const streamTurn = (id: string, output: number, durationMs: number) => {
      h.event('message_start', { message: { role: 'assistant' } })
      h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_delta' } })
      perf += durationMs
      h.event('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_delta' } })
      const msg = { ...assistantMsg, usage: { input: 50, output, cacheRead: 150, cacheWrite: 0 } }
      h.append({ id, type: 'message', timestamp: '', message: msg })
      h.event('message_end', { message: msg })
    }

    // Provider-only switch, missing-previousModel switch, and model deselection clear the rate.
    streamTurn('m3', 80, 1000)
    assert.match(text(), /80t\/s\)/)
    h.event('model_select', {
      previousModel: { id: 'gpt-6.1-sol', provider: 'test' },
      model: { id: 'gpt-6.1-sol', provider: 'other-provider' },
    })
    assert.doesNotMatch(text(), /t\/s/)

    streamTurn('m4', 80, 1000)
    assert.match(text(), /80t\/s\)/)
    h.event('model_select', { model: { id: 'claude-opus-5-5', provider: 'anthropic' } })
    assert.doesNotMatch(text(), /t\/s/)

    streamTurn('m4b', 80, 1000)
    assert.match(text(), /80t\/s\)/)
    h.event('model_select', { model: undefined }, { ...h.ctx, model: undefined })
    assert.doesNotMatch(text(), /t\/s/)

    // Completed response with zero output clears the rate.
    streamTurn('m5', 80, 1000)
    assert.match(text(), /80t\/s\)/)
    h.event('message_start', { message: { role: 'assistant' } })
    h.event('message_end', { message: { role: 'assistant', stopReason: 'stop', usage: { input: 50, output: 0 } } })
    assert.doesNotMatch(text(), /t\/s/)

    // Compaction also clears a recorded rate.
    streamTurn('m6', 80, 1000)
    assert.match(text(), /80t\/s\)/)
    h.event('session_compact')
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
    h.load(); h.event('session_start')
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
    live.event('session_start')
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
    live.event('message_end', { message: msg })
    assert.match(row(), /150t\/s/)

    // Edit vargus.jsonc without /reload -> applies on next 1s tick and preserves 150t/s.
    await writeFile(sharedConfig, '{"theme":"graphite","model":false,"rateLimits":false}')
    t.mock.timers.tick(1000)
    assert.ok(row().includes(graphite.paint('sep', ' | ')))
    assert.doesNotMatch(row(), /sol/)
    assert.equal(live.listeners, 0)
    assert.match(row(), /150t\/s/)

    // Broken JSONC mid-edit replaces the row with an alert-styled error tip until fixed or deleted.
    await writeFile(sharedConfig, '{broken')
    t.mock.timers.tick(1000)
    assert.ok(row().includes(graphite.paint('alert', '[CONFIG ERR] vargus.jsonc:').replace(/\x1b\[0m$/, '')))
    assert.doesNotMatch(row(), /sol|150t\/s/)

    // Deleting vargus.jsonc reverts to defaults on next 1s tick and preserves 150t/s.
    await rm(sharedConfig)
    t.mock.timers.tick(1000)
    assert.ok(row().includes(omo.paint('sep', ' | ')))
    assert.match(row(), /sol/)
    assert.equal(live.listeners, 1)
    assert.match(row(), /150t\/s/)

    // 2. configuredVargus keeps precedence: /vargus config > --config > vargus.jsonc > defaults.
    const layered = host('tui', dir)
    sessions.push(layered)
    layered.load(mod.configuredVargus(explicitConfig))
    layered.event('session_start')
    await layered.command('config {"model":false}')
    await writeFile(sharedConfig, '{"model":true,"context":false,"theme":"daylight"}')
    t.mock.timers.tick(1000)
    const layeredRow = layered.row?.render(200).join('') ?? ''
    assert.ok(layeredRow.includes(graphite.paint('sep', ' | ')))
    assert.doesNotMatch(layeredRow, /sol/)
    assert.doesNotMatch(layeredRow, /ctx:/)
    assert.equal(layeredRow.includes(daylight.paint('sep', ' | ')), false)

    // 3. Explicit fileOptions in vargus(api, {}) does not read or poll checkout vargus.jsonc.
    const explicitOnly = host('tui', dir)
    sessions.push(explicitOnly)
    explicitOnly.load(api => mod.default(api, {}))
    explicitOnly.event('session_start')
    t.mock.timers.tick(1000)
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
    live.event('session_start')
    const row = () => live.row?.render(200).join('') ?? ''
    assert.ok(row().includes(custom1.paint('sep', ' | ')))

    await writeFile(sharedConfig, JSON.stringify({ customTheme: { sep: '#445566' } }))
    t.mock.timers.tick(1000)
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
    clean.event('session_start')
    assert.ok((clean.row?.render(200).join('') ?? '').includes(custom2.paint('sep', ' | ')))
    await rm(sharedConfig)
    t.mock.timers.tick(1000)
    assert.ok((clean.row?.render(200).join('') ?? '').includes(omo.paint('sep', ' | ')))

    // Explicit `--config` setting `"theme"` overrides checkout `customTheme`.
    await writeFile(sharedConfig, JSON.stringify({ customTheme: { sep: '#112233' } }))
    const layered = host('tui', dir)
    sessions.push(layered)
    layered.load(mod.configuredVargus(explicitConfig))
    layered.event('session_start')
    const layeredRow = layered.row?.render(200).join('') ?? ''
    assert.ok(layeredRow.includes(daylight.paint('sep', ' | ')))
    assert.equal(layeredRow.includes(custom1.paint('sep', ' | ')), false)

    // Cold-start broken vargus.jsonc mounts with [CONFIG ERR] and recovers when fixed.
    await writeFile(sharedConfig, '{broken')
    const brokenStart = host('tui', dir)
    sessions.push(brokenStart)
    brokenStart.load(mod.default)
    brokenStart.event('session_start')
    const brokenRow = () => brokenStart.row?.render(200).join('') ?? ''
    assert.ok(brokenRow().includes(omo.paint('alert', '[CONFIG ERR] vargus.jsonc:').replace(/\x1b\[0m$/, '')))
    await writeFile(sharedConfig, JSON.stringify({ theme: 'daylight' }))
    t.mock.timers.tick(1000)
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
