import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TmuxOutput } from '../../../src/outputs/tmux/client.ts'
import { REFRESH_GRACE_MS } from '../../../src/render/freshness.ts'
import { makeTheme } from '../../../src/theme/index.ts'

// Exercise the Windows branch on every platform. Commands use the psmux 3.4.0
// option-list contract; psmux-windows.test.mts complements this with real psmux.
const platform = process.platform
Object.defineProperty(process, 'platform', { value: 'win32' })
after(() => Object.defineProperty(process, 'platform', { value: platform }))

class NativeServer {
  options = new Map<string, string>([
    ['status', 'on'], ['status-left', '[#S] '], ['status-right', 'RIGHT'],
    ['status-left-length', '10'], ['status-right-length', '40'],
  ])
  windowOptions = new Map([
    ['window-status-format', '#I:#W'], ['window-status-current-format', '#I:#W*'],
    ['window-status-separator', ' '], ['window-status-style', 'default'],
    ['window-status-current-style', 'default'], ['window-status-bell-style', 'default'],
    ['window-status-last-style', 'default'],
  ])
  localOptions = new Map([['@0', new Map<string, string>()], ['@1', new Map<string, string>()]])
  panes = new Map([['%0', new Map<string, string>()], ['%1', new Map<string, string>()]])
  formats: string[] = []
  hooks = new Map<string, string[]>()
  activePane = '%0'
  templates = 0
  failure?: { option: string; after: boolean; pane?: string }
  hookFailure?: { event: string; after: boolean }

  value(option: string, pane = '%0') { return this.panes.get(pane)?.get(option) ?? this.options.get(option) ?? '' }

  expand(format: string): string {
    return format.replace(/#\{\?#\{&&:#\{(@vargus_\w*deadline)\},#\{>=:#\{T:@vargus_clock\},#\{\1\}\}\},#\{@vargus_stale\},#\{(@vargus_\w+)\}\}/g,
      (_, deadline: string, line: string) => {
        const until = Number(this.value(deadline, this.activePane))
        return this.value(until && until <= Date.now() / 1000 ? '@vargus_stale' : line, this.activePane)
      }).replace(/#\{(@[\w-]+)\}/g, (_, name: string) => this.value(name, this.activePane))
  }

  async command(...args: string[]): Promise<string> {
    const separator = args.indexOf(';')
    if (separator >= 0) {
      if (args[0] === 'set-hook') throw new Error('psmux hook writes must be separate requests')
      const first = await this.command(...args.slice(0, separator))
      const rest = await this.command(...args.slice(separator + 1))
      return [first, rest].filter(Boolean).join('\n')
    }
    const [command, ...flags] = args
    const targetAt = flags.indexOf('-t')
    const rawTarget = targetAt >= 0 ? flags[targetAt + 1]! : undefined
    const target = rawTarget?.includes(':') ? rawTarget.slice(rawTarget.indexOf(':') + 1) : rawTarget ?? '%0'
    const option = flags.at(-1)!
    if (command === 'display-message') {
      if (option === '#{session_id}') return '$1'
      if (option === '#{window_width}') return '80'
      if (option === '#{m/r:[^ ],#{P:#{@vargus_owner}}}') return this.value('@vargus_owner', this.activePane) ? '1' : '0'
      if (option === '#{@vargus_line}' || option.startsWith('#{?#{&&:')) return this.expand(option)
      if (option.includes('#{m/r:[^ ],#{P:#{@vargus_owner}}}') || option.includes('#{window_width}')) {
        return option
          .replaceAll('#{m/r:[^ ],#{P:#{@vargus_owner}}}', this.value('@vargus_owner', this.activePane) ? '1' : '0')
          .replaceAll('#{window_width}', '80')
          .replaceAll('#{@vargus_native_height}', this.options.get('@vargus_native_height') ?? '')
      }
      this.templates++
      return 'ORIGINAL INFO'
    }
    if (command === 'dump-state') return JSON.stringify({ status_format: this.formats.map(format =>
      this.expand(format)) })
    if (command === 'list-windows') {
      const fmtAt = flags.indexOf('-F')
      const fmt = fmtAt >= 0 ? flags[fmtAt + 1]! : '#{window_id}'
      return [...this.localOptions.keys()].map(id => fmt.replaceAll('#{window_id}', id)).join('\n')
    }
    if (command === 'show-hooks') return [...this.hooks].flatMap(([event, commands]) => commands.map((command, i) =>
      `${event}${commands.length > 1 ? `[${i}]` : ''} -> ${command}`)).join('\n')
    if (command === 'set-hook') {
      let index = 0
      while (flags[index]?.startsWith('-')) index += flags[index] === '-t' ? 2 : 1
      const event = flags[index]!
      const failure = this.hookFailure?.event === event ? this.hookFailure : undefined
      if (failure) this.hookFailure = undefined
      if (failure && !failure.after) throw new Error('CONTROLLED HOOK FAILURE')
      if (flags.includes('-u')) this.hooks.delete(event)
      else this.hooks.set(event, [...(flags.includes('-a') ? this.hooks.get(event) ?? [] : []), flags.at(-1)!])
      if (failure) throw new Error('CONTROLLED HOOK FAILURE')
      return ''
    }
    if (command === 'refresh-client') return ''
    if (command === 'show-options') {
      if (flags.includes('-v')) return flags.includes('-p') ? this.value(option, target) : this.options.get(option) ?? this.windowOptions.get(option) ?? ''
      if (flags.includes('-p')) {
        const entries = this.panes.get(target)
        return entries ? [...entries].map(([key, value]) => `${key} ${value}`).join('\n') : ''
      }
      if (flags.includes('-w')) {
        const entries = flags.includes('-g') ? this.windowOptions : this.localOptions.get(target)
        if (!entries) throw new Error(`psmux: can't find window: ${target}`)
        return [...entries].map(([key, value]) => `${key} ${value}`).join('\n')
      }
      // Plain ShowOptions omits the global separator and bell/last styles, and flattens numeric status (2..5) to "on".
      return [...this.options, ...[...this.windowOptions].filter(([key]) => !['window-status-separator', 'window-status-bell-style', 'window-status-last-style'].includes(key))]
        .map(([key, value]) => `${key} "${key === 'status' && /^[2-5]$/.test(value) ? 'on' : value}"`).join('\n')
    }
    if (command === 'set-option') {
      const separator = flags.indexOf(';')
      if (separator >= 0) {
        await this.command(command, ...flags.slice(0, separator))
        return this.command(...flags.slice(separator + 1))
      }
      let index = 0
      while (flags[index]?.startsWith('-')) index += flags[index] === '-t' ? 2 : 1
      const name = flags[index]!, value = flags[index + 1] ?? ''
      const failure = this.failure?.option === name && (!this.failure.pane || target === this.failure.pane) ? this.failure : undefined
      if (failure) this.failure = undefined
      if (failure && !failure.after) throw new Error('CONTROLLED WRITE FAILURE')
      const row = name.match(/^status-format\[(\d+)\]$/)
      if (row) {
        while (this.formats.length <= Number(row[1])) this.formats.push('')
        this.formats[Number(row[1])] = value
      } else {
        const values = flags.includes('-p') ? this.panes.get(target)! : this.options
        if (flags.includes('-u')) values.delete(name)
        else values.set(name, value)
      }
      if (failure) throw new Error('CONTROLLED WRITE FAILURE')
      return ''
    }
    throw new Error('Unexpected native command: ' + args.join(' '))
  }
}

async function rig() {
  const root = await mkdtemp(join(tmpdir(), 'vargus-native-contract-')), server = new NativeServer()
  class Output extends TmuxOutput {
    override command(...args: string[]) { return server.command(...args) }
  }
  return { root, server, output: (pane = '%0') => new Output('native-test', pane, root),
    states: async () => Promise.all((await readdir(root, { recursive: true })).filter(name => name.endsWith('state.json'))
      .map(async name => JSON.parse(await readFile(join(root, name), 'utf8')))),
    close: () => rm(root, { recursive: true, force: true }) }
}

test('native stale readings occupy only the VArgus slot in each layout', async t => {
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  for (const scalar of [true, false]) {
    const r = await rig(), output = r.output()
    if (!scalar) r.server.formats.push('ORIGINAL')
    try {
      await output.attach(); await output.update('sol | ctx:7%')
      const rows = () => [r.server.expand(r.server.options.get('status-left')!), r.server.expand(r.server.formats[1]!)]
      const at = scalar ? 0 : 1
      assert.match(rows()[at]!, /ctx:7%/)
      assert.doesNotMatch(rows().join(''), /⌛stale/)
      now += 6000
      assert.match(rows()[at]!, /sol \| ctx:7% \| ⌛stale/)
      assert.doesNotMatch(rows()[1 - at]!, /⌛stale/)
      await output.update('sol | ctx:7%')
      assert.doesNotMatch(rows().join(''), /⌛stale/)
      const t = makeTheme('graphite', false)
      await output.update('sol | ctx:7%', undefined, { t, isWsl: false })
      now += 6000
      assert.ok(rows()[at]!.includes('#[fg=#4a4a4a,nobold] | #[fg=#aeaeae,nobold]⌛stale'))
      await output.update('sol | ctx:7%', undefined, { t, isWsl: true })
      now += 6000
      assert.ok(rows()[at]!.includes('#[fg=#4a4a4a,nobold] | #[fg=#aeaeae,nobold]!:stale'))
      await output.update('~/a | b | ctx:7%', 15, { t: makeTheme('graphite', true), isWsl: false }, ['~/a | b', 'ctx:7%'])
      now += 6000
      assert.ok(rows()[at]!.includes('⌛stale'))
      assert.equal(rows()[at]!.includes('~/a | ⌛stale'), false)
      await output.update('')
      now += 6000
      assert.doesNotMatch(rows().join(''), /⌛stale|!:stale/)
      await output.detach()
      assert.equal(r.server.value('@vargus_deadline'), '')
      assert.equal(r.server.value('@vargus_header_deadline'), '')
    } finally { await output.detach(); await r.close() }
  }
})

test('native attachment rolls back rejected writes before and after their application and can retry', async () => {
  for (const option of ['@vargus_original_left', '@vargus_applied_header', 'status-left', 'status-left-length', 'status-right-length', '@vargus_native_layout', '@vargus_native_llen', '@vargus_native_rlen', '@vargus_native_hooks', '@vargus_native_height', 'status', '@vargus_owner']) {
    for (const after of [false, true]) {
      const r = await rig(), output = r.output()
      const original = new Map(r.server.options)
      r.server.panes.get('%0')!.set('@vargus_line', 'PRIOR LINE')
      r.server.panes.get('%0')!.set('@vargus_header', 'PRIOR HEADER')
      try {
        r.server.failure = { option, after }
        await assert.rejects(output.attach(), /CONTROLLED WRITE FAILURE/)
        await output.detach()
        for (const [name, value] of original) assert.equal(r.server.options.get(name), value, `${option} after=${after}: ${name}`)
        for (const marker of ['@vargus_native_hooks', '@vargus_native_height', '@vargus_applied_header', '@vargus_native_llen', '@vargus_native_rlen']) {
          assert.equal(r.server.options.has(marker), false, `${option} after=${after}: leaked ${marker}`)
        }
        assert.equal(r.server.value('@vargus_line'), 'PRIOR LINE')
        assert.equal(r.server.value('@vargus_header'), 'PRIOR HEADER')
        assert.equal(r.server.value('@vargus_owner'), '')
        assert.deepEqual(await r.states(), [])
        await output.attach(); await output.update('RETRIED'); await output.detach()
        assert.equal(r.server.options.get('status'), 'on')
      } finally { await output.detach(); await r.close() }
    }
  }
})

test('a failed native join preserves the existing owner and its bar', async () => {
  const r = await rig(), first = r.output(), second = r.output('%1')
  try {
    await first.attach(); await first.update('FIRST OWNER')
    r.server.failure = { option: '@vargus_owner', pane: '%1', after: true }
    await assert.rejects(second.attach(), /CONTROLLED WRITE FAILURE/)
    assert.equal(r.server.options.get('status'), '2')
    assert.equal((await r.states())[0].owners.length, 1)
    assert.match(r.server.value('@vargus_header'), /FIRST OWNER/)
    await second.attach(); await second.detach()
    await first.update('STILL RUNNING')
    assert.match(r.server.value('@vargus_header'), /STILL RUNNING/)
    await first.detach()
    assert.equal(r.server.options.get('status-left'), '[#S] ')
  } finally { await first.detach(); await second.detach(); await r.close() }
})

test('partial native hook installation rolls back while preserving user hooks and can retry', async () => {
  for (const after of [false, true]) {
    const r = await rig(), output = r.output()
    r.server.hooks.set('after-select-window', ['set-option @user BEFORE', 'set-option @second "two words"'])
    r.server.hooks.set('after-select-window[1000]', ['set-option @literal INDEXED'])
    const original = structuredClone(r.server.hooks)
    try {
      r.server.hookFailure = { event: 'after-new-window', after }
      await assert.rejects(output.attach(), /CONTROLLED HOOK FAILURE/)
      assert.deepEqual(r.server.hooks, original)
      assert.deepEqual(await r.states(), [])
      assert.equal(r.server.options.get('status'), 'on')
      await output.attach(); await output.update('RETRIED'); await output.detach()
      assert.deepEqual(r.server.hooks, original)
    } finally { await output.detach(); await r.close() }
  }
})

test('native render ticks reconcile window routes without hooks and preserve later heights', async () => {
  const r = await rig(), output = r.output()
  try {
    await output.attach(); await output.update('OWNED')
    assert.equal(r.server.options.get('status'), '2')
    r.server.activePane = '%1'
    await output.update('OWNED WHILE ANOTHER WINDOW IS SELECTED')
    assert.equal(r.server.options.get('status'), 'on')
    r.server.activePane = '%0'
    await output.update('BACK')
    assert.equal(r.server.options.get('status'), '2')
    r.server.options.set('status', '4')
    r.server.activePane = '%1'
    await output.update('USER HEIGHT')
    await output.detach()
    assert.equal(r.server.options.get('status'), '4')
  } finally { await output.detach(); await r.close() }
})

test('native hook cleanup distinguishes literal indexed names from real vectors and preserves later ambiguity', async () => {
  for (const mode of ['singleton', 'vector', 'ambiguous', 'later']) {
    const r = await rig(), output = r.output(), event = 'after-new-window'
    r.server.hooks.set(event, mode === 'singleton' ? ['set-option @user USER'] : ['set-option @user USER', 'set-option @second SECOND'])
    if (mode !== 'later') r.server.hooks.set(`${event}[${mode === 'vector' ? 2 : 0}]`, ['set-option @literal LITERAL'])
    const original = structuredClone(r.server.hooks)
    try {
      await output.attach(); await output.update('OWNED')
      for (const skipped of ['after-select-pane', 'after-split-window', 'after-rotate-window']) {
        assert.equal(r.server.hooks.has(skipped), false, `noisy hook ${skipped} must not be registered`)
      }
      if (mode === 'ambiguous') assert.ok(!(await r.states())[0].native.rows.hooks.some(([name]: [string]) => name === event))
      if (mode === 'later') r.server.hooks.set(`${event}[0]`, ['set-option @new_literal NEW'])
      await output.detach()
      if (mode === 'later') {
        assert.deepEqual(r.server.hooks.get(`${event}[0]`), ['set-option @new_literal NEW'])
        assert.deepEqual(r.server.hooks.get(event)!.slice(0, 2), original.get(event))
      } else assert.deepEqual(r.server.hooks, original)
      assert.deepEqual(await r.states(), [])
    } finally { await output.detach(); await r.close() }
  }
})

test('native global separator and flag-style shell formatters use the append layout, including aliases and later edits', async () => {
  for (const option of ['window-status-separator', 'window-status-bell-style', 'window-status-last-style']) {
    for (const alias of [false, true]) {
      const r = await rig(), output = r.output()
      const format = alias ? '#{E:formatter}' : '#(slow-command)'
      r.server.options.set('@formatter', '#(slow-command)')
      try {
        r.server.windowOptions.set(option, format)
        await output.attach(); await output.update('APPENDED READING')
        assert.equal(r.server.options.get('status-left'), '[#S] ')
        assert.equal(r.server.templates, 0)
        assert.match(r.server.value('@vargus_line'), /APPENDED READING/)
        await output.detach()
        r.server.windowOptions.set(option, 'default')
        await output.attach(); await output.update('TOP HEADER')
        assert.match(r.server.options.get('status-left')!, /vargus_header/)
        const templates = r.server.templates
        r.server.windowOptions.set(option, format)
        await output.update('LATER APPENDED READING')
        assert.equal(r.server.options.get('status-left'), '[#S] ')
        assert.equal(r.server.templates, templates)
      } finally { await output.detach(); await r.close() }
    }
  }
})

test('native window-local bar overrides retain psmux rendering before attachment and when added with two owners', async t => {
  let now = 100_000
  const clock = t.mock.method(Date, 'now', () => now)
  try {
    for (const option of ['window-status-format', 'window-status-current-format', 'window-status-style', 'window-status-current-style', 'window-status-separator']) {
      const r = await rig(), first = r.output(), second = r.output('%1')
      try {
        r.server.localOptions.get('@1')!.set(option, 'CUSTOM LOCAL VALUE')
        await first.attach(); await first.update('APPENDED')
        assert.equal(r.server.options.get('status-left'), '[#S] ')
        assert.equal(r.server.localOptions.get('@1')!.get(option), 'CUSTOM LOCAL VALUE')
        assert.equal(r.server.templates, 0)
        await first.detach()
        r.server.localOptions.get('@1')!.delete(option)
        await first.attach(); await second.attach(); await first.update('FIRST'); await second.update('SECOND')
        assert.match(r.server.options.get('status-left')!, /vargus_header/)
        r.server.localOptions.get('@1')!.set(option, 'LATER LOCAL VALUE')
        await first.update('WITHIN HOLD')
        assert.match(r.server.options.get('status-left')!, /vargus_header/)
        const templates = r.server.templates
        now += 10_000
        await first.update('FIRST APPENDED'); await second.update('SECOND APPENDED')
        assert.equal(r.server.options.get('status-left'), '[#S] ')
        assert.equal(r.server.templates, templates)
        assert.match(r.server.value('@vargus_line', '%0'), /FIRST APPENDED/)
        assert.match(r.server.value('@vargus_line', '%1'), /SECOND APPENDED/)
        await first.detach()
        assert.equal(r.server.options.get('status'), 'on')
        await second.detach()
        assert.equal(r.server.options.get('status'), 'on')
      } finally { await first.detach(); await second.detach(); await r.close() }
    }
  } finally {
    clock.mock.restore()
  }
})

test('native window-local override check bypasses the 10s hold on window list changes or backward clock steps', async t => {
  let now = 100_000
  const clock = t.mock.method(Date, 'now', () => now)
  try {
    // 1. Adding a window within the 10s hold checks immediately and falls back to append mode.
    const rAdd = await rig(), outAdd = rAdd.output()
    try {
      await outAdd.attach(); await outAdd.update('INITIAL')
      assert.match(rAdd.server.options.get('status-left')!, /vargus_header/)
      now += 1000
      rAdd.server.localOptions.set('@2', new Map([['window-status-format', 'NEW WINDOW LOCAL']]))
      await outAdd.update('AFTER WINDOW ADD')
      assert.equal(rAdd.server.options.get('status-left'), '[#S] ')
      assert.match(rAdd.server.value('@vargus_line', '%0'), /AFTER WINDOW ADD/)
    } finally {
      await outAdd.detach().catch(() => {})
      await rAdd.close()
    }

    // 2. Clock rollback (now < nativeWindowCheckedAt) bypasses the 10s hold.
    const rBack = await rig(), outBack = rBack.output()
    try {
      await outBack.attach(); await outBack.update('BEFORE ROLLBACK')
      assert.match(rBack.server.options.get('status-left')!, /vargus_header/)
      rBack.server.localOptions.get('@1')!.set('window-status-style', 'fg=yellow')
      now -= 500
      await outBack.update('AFTER CLOCK ROLLBACK')
      assert.equal(rBack.server.options.get('status-left'), '[#S] ')
      assert.match(rBack.server.value('@vargus_line', '%0'), /AFTER CLOCK ROLLBACK/)
    } finally {
      await outBack.detach().catch(() => {})
      await rBack.close()
    }
  } finally {
    clock.mock.restore()
  }
})

test('native updates suppress identical publishes within one second, renew only the deadline across seconds, and batch changed cells', async t => {
  let now = 100000
  const clock = t.mock.method(Date, 'now', () => now)
  try {
    for (const scalar of [true, false]) {
      const r = await rig()
      if (!scalar) r.server.formats.push('ORIGINAL')
      const mutationArgs: string[][] = []
      class CountedOutput extends TmuxOutput {
        override async command(...args: string[]): Promise<string> {
          if (args.includes('set-option')) mutationArgs.push(args)
          return r.server.command(...args)
        }
      }
      const output = new CountedOutput('native-test', '%0', r.root)
      const deadlineOption = scalar ? '@vargus_header_deadline' : '@vargus_deadline'
      const textOption = scalar ? '@vargus_header' : '@vargus_line'
      try {
        await output.attach()
        await output.update('UNCHANGED HEADER')
        const before = mutationArgs.length
        await output.update('UNCHANGED HEADER')
        assert.equal(mutationArgs.length, before, JSON.stringify(mutationArgs.slice(before)))
        now += 1000
        await output.update('UNCHANGED HEADER')
        assert.equal(mutationArgs.length, before + 1)
        assert.deepEqual(mutationArgs[before], ['set-option', '-p', '-t', '$1:%0', deadlineOption, String(Math.ceil((now + REFRESH_GRACE_MS) / 1000))])
        await output.update('CHANGED HEADER')
        assert.equal(mutationArgs.length, before + 2)
        const batch = mutationArgs[before + 1]
        assert.equal(batch?.filter(arg => arg === 'set-option').length, 2, JSON.stringify(batch))
        assert.ok(batch?.includes(textOption) && batch.includes('@vargus_stale'), JSON.stringify(batch))
      } finally {
        await output.detach()
        await r.close()
      }
    }
  } finally {
    clock.mock.restore()
  }
})

test('native multi-session targeting routes every psmux command explicitly by session ID without cross-session leakage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-native-multi-'))
  const sessions = new Map<string, NativeServer>([
    ['$0', new NativeServer()],
    ['$1', new NativeServer()],
  ])
  for (const server of sessions.values()) server.activePane = '%1'
  const dispatch = async (args: string[]): Promise<string> => {
    const separator = args.indexOf(';')
    if (separator >= 0) {
      const first = await dispatch(args.slice(0, separator))
      const rest = await dispatch(args.slice(separator + 1))
      return [first, rest].filter(Boolean).join('\n')
    }
    const targetAt = args.indexOf('-t')
    assert.ok(targetAt > 0, `expected explicit -t session target on Windows psmux command: ${args.join(' ')}`)
    const rawTarget = args[targetAt + 1]!
    const sid = rawTarget.includes(':') ? rawTarget.slice(0, rawTarget.indexOf(':')) : rawTarget
    assert.ok(sessions.has(sid), `unknown session target ${rawTarget} in: ${args.join(' ')}`)
    // display-message -t $0:%1 fails in psmux 3.4.0 ("can't find window: %1")
    if (args[0] === 'display-message') {
      assert.equal(rawTarget.includes(':%'), false, `display-message must not use session:%pane target: ${args.join(' ')}`)
    }
    return sessions.get(sid)!.command(...args)
  }
  class MultiOutput extends TmuxOutput {
    override command(...args: string[]) { return dispatch(args) }
  }
  const alpha = new MultiOutput('shared-default-socket', '%1', root, '$0')
  const beta = new MultiOutput('shared-default-socket', '%1', root, '$1')
  try {
    await alpha.attach()
    await alpha.update('ALPHA READING')
    await alpha.redraw()
    assert.equal(sessions.get('$0')!.options.get('status'), '2')
    assert.match(sessions.get('$0')!.value('@vargus_header', '%1'), /ALPHA READING/)
    assert.equal(sessions.get('$1')!.options.get('status'), 'on', 'beta must stay untouched when alpha attaches')
    assert.equal(sessions.get('$1')!.options.get('status-left'), '[#S] ')
    assert.equal(sessions.get('$1')!.hooks.size, 0)
    assert.equal(sessions.get('$1')!.value('@vargus_header', '%1'), '')

    await beta.attach()
    await beta.update('BETA READING')
    await beta.redraw()
    assert.equal(sessions.get('$1')!.options.get('status'), '2')
    assert.match(sessions.get('$1')!.value('@vargus_header', '%1'), /BETA READING/)
    assert.match(sessions.get('$0')!.value('@vargus_header', '%1'), /ALPHA READING/)

    const stateFiles = (await readdir(root, { recursive: true })).filter(name => name.endsWith('state.json'))
    assert.equal(stateFiles.length, 2, 'each session must maintain its own state.json under the shared socket')

    await alpha.detach()
    assert.equal(sessions.get('$0')!.options.get('status'), 'on')
    assert.equal(sessions.get('$0')!.options.get('status-left'), '[#S] ')
    assert.equal(sessions.get('$0')!.hooks.size, 0)
    assert.equal(sessions.get('$1')!.options.get('status'), '2', 'detaching alpha must not disturb beta')
    assert.match(sessions.get('$1')!.value('@vargus_header', '%1'), /BETA READING/)

    await beta.detach()
    assert.equal(sessions.get('$1')!.options.get('status'), 'on')
    assert.equal(sessions.get('$1')!.options.get('status-left'), '[#S] ')
    assert.equal(sessions.get('$1')!.hooks.size, 0)
  } finally {
    await alpha.detach().catch(() => {})
    await beta.detach().catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})

test('native updates batch reads, skip reconciled height checks, preserve quoted options, and survive closed windows', async t => {
  let now = 100000
  const clock = t.mock.method(Date, 'now', () => now)
  const r = await rig()
  r.server.localOptions.set('@2', new Map())
  r.server.options.set('status-left', 'LEFT "quoted" \\ ')
  const calls: string[][] = []
  let dropWindowOnce = false
  class TrackedOutput extends TmuxOutput {
    override async command(...args: string[]): Promise<string> {
      calls.push(args)
      const res = await r.server.command(...args)
      if (dropWindowOnce && args.includes('list-windows')) {
        dropWindowOnce = false
        r.server.localOptions.delete('@2')
      }
      return res
    }
  }
  const output = new TrackedOutput('native-test', '%0', r.root)
  try {
    await output.attach()
    await output.update('STEADY READING')

    calls.length = 0
    await output.update('STEADY READING')
    assert.equal(calls.length, 2, `expected 2 batched read commands with paced window check skipped and no write on same-second update: ${JSON.stringify(calls)}`)

    now += 1000
    calls.length = 0
    await output.update('STEADY READING')
    assert.equal(calls.length, 3, `expected 2 batched reads + 1 deadline write on +1s update: ${JSON.stringify(calls)}`)

    // Closed window between list-windows and batched show-options -w must not crash,
    // and must still inspect remaining windows for local overrides after the 10s pace expires.
    now += 10_000
    dropWindowOnce = true
    r.server.localOptions.get('@1')!.set('window-status-format', 'LOCAL OVERRIDE')
    await output.update('AFTER WINDOW CLOSE')
    assert.equal(r.server.options.get('status-left'), 'LEFT "quoted" \\ ')
    assert.match(r.server.value('@vargus_line', '%0'), /AFTER WINDOW CLOSE/)

    // Appended mode uses 1 read command when same-second and 2 (+1 write) across seconds.
    calls.length = 0
    await output.update('AFTER WINDOW CLOSE')
    assert.equal(calls.length, 1, `expected 1 batched read in appended mode same-second: ${JSON.stringify(calls)}`)
    now += 1000
    calls.length = 0
    await output.update('AFTER WINDOW CLOSE')
    assert.equal(calls.length, 2, `expected 1 batched read + 1 deadline write in appended mode +1s: ${JSON.stringify(calls)}`)

    await output.detach()
    assert.equal(r.server.options.get('status-left'), 'LEFT "quoted" \\ ')
    assert.equal(r.server.options.get('status'), 'on')
  } finally {
    clock.mock.restore()
    await output.detach().catch(() => {})
    await r.close()
  }
})

test('native hooks use in-server if-shell -F, release ownership markers on user edits, and reconcile without touching pane content', async () => {
  for (const scalar of [true, false]) {
    const r = await rig(), output = r.output()
    if (!scalar) r.server.formats.push('ORIGINAL')
    r.server.options.set('@vargus_native_hooks', 'PRIOR_HOOKS')
    r.server.options.set('@vargus_native_height', 'PRIOR_HEIGHT')
    if (scalar) {
      r.server.options.set('@vargus_applied_header', 'PRIOR_HEADER')
      r.server.options.set('@vargus_native_llen', 'PRIOR_LLEN')
      r.server.options.set('@vargus_native_rlen', 'PRIOR_RLEN')
    }
    try {
      await output.attach()
      const hookCmd = r.server.hooks.get('after-select-window')?.[0] ?? ''
      assert.match(hookCmd, /^if-shell -F /)
      assert.doesNotMatch(hookCmd, /run-shell|select-rows\.mjs/)
      assert.ok(hookCmd.includes('@vargus_native_hooks'))
      assert.ok(hookCmd.includes('@vargus_native_height'))
      assert.equal(hookCmd.includes('@vargus_applied_header'), scalar)

      await output.update('LIVE READING')
      const headerBefore = r.server.value('@vargus_header', '%0')
      const lineBefore = r.server.value('@vargus_line', '%0')
      const deadlineBefore = r.server.value(scalar ? '@vargus_header_deadline' : '@vargus_deadline', '%0')

      // Switching to a plain window without firing hooks: reconcile() shrinks height
      // without clearing pane-local row content or renewing its deadline.
      r.server.activePane = '%1'
      await output.reconcile()
      assert.equal(r.server.options.get('status'), 'on')
      assert.equal(r.server.value('@vargus_header', '%0'), headerBefore)
      assert.equal(r.server.value('@vargus_line', '%0'), lineBefore)
      assert.equal(r.server.value(scalar ? '@vargus_header_deadline' : '@vargus_deadline', '%0'), deadlineBefore)

      // Returning to owned pane and applying user edits releases the matching ownership markers.
      r.server.activePane = '%0'
      await output.reconcile()
      assert.equal(r.server.options.get('status'), '2')
      r.server.options.set('status', '4')
      if (scalar) {
        r.server.options.set('status-left-length', '25')
        r.server.options.set('status-right-length', '25')
      }
      await output.update('AFTER USER EDITS')
      assert.equal(r.server.options.get('@vargus_native_height'), 'PRIOR_HEIGHT')
      if (scalar) {
        assert.equal(r.server.options.get('@vargus_native_llen'), 'PRIOR_LLEN')
        assert.equal(r.server.options.get('@vargus_native_rlen'), 'PRIOR_RLEN')
      }

      // After release, a later user edit to the marker option must not be overwritten
      // (including through a fresh owner with no cached published map), and returning
      // status/lengths to VArgus's original or applied values must stay owned by the user.
      r.server.options.set('@vargus_native_height', 'USER_CUSTOM_MARKER')
      const second = r.output('%1')
      await second.attach()
      assert.equal(r.server.options.get('@vargus_native_height'), 'USER_CUSTOM_MARKER')
      r.server.options.set('status', 'on')
      if (scalar) {
        r.server.options.set('status-left-length', '10')
        r.server.options.set('status-right-length', '40')
      }
      await output.reconcile()
      await output.update('AFTER USER RECLAIMED ORIGINAL VALUES')
      assert.equal(r.server.options.get('status'), 'on')
      if (scalar) {
        assert.equal(r.server.options.get('status-left-length'), '10')
        assert.equal(r.server.options.get('status-right-length'), '40')
      }
      // Even if the user sets status back to 2 (or lengths back to applied values)
      // after taking ownership, detach must leave their settings intact.
      r.server.options.set('status', '2')
      if (scalar) {
        r.server.options.set('status-left-length', '65535')
        r.server.options.set('status-right-length', '0')
      }
      await second.detach()
      await output.detach()
      assert.equal(r.server.options.get('status'), '2')
      assert.equal(r.server.options.get('@vargus_native_hooks'), 'PRIOR_HOOKS')
      assert.equal(r.server.options.get('@vargus_native_height'), 'USER_CUSTOM_MARKER')
      if (scalar) {
        assert.equal(r.server.options.get('status-left-length'), '65535')
        assert.equal(r.server.options.get('status-right-length'), '0')
        assert.equal(r.server.options.get('@vargus_applied_header'), 'PRIOR_HEADER')
        assert.equal(r.server.options.get('@vargus_native_llen'), 'PRIOR_LLEN')
        assert.equal(r.server.options.get('@vargus_native_rlen'), 'PRIOR_RLEN')
      }
    } finally {
      await output.detach().catch(() => {})
      await r.close()
    }
  }
})

test('native restore keeps @vargus_native_height until status is restored, ignores empty status reads, and preserves @vargus_applied_header for legacy states', async () => {
  // 1. Mid-restore failure keeps @vargus_native_height intact so a retried detach/cleanup still restores status.
  for (const hasPrior of [false, true]) {
    for (const fault of [
      { kind: 'hook', event: 'after-select-window', after: false },
      { kind: 'option', option: 'status', after: false },
      { kind: 'option', option: 'status', after: true },
      { kind: 'option', option: '@vargus_native_height', after: false },
      { kind: 'option', option: '@vargus_native_height', after: true },
    ] as const) {
      const r = await rig(), output = r.output()
      if (hasPrior) {
        r.server.options.set('@vargus_native_hooks', 'PRIOR_HOOKS')
        r.server.options.set('@vargus_native_height', 'PRIOR_HEIGHT')
      }
      try {
        await output.attach()
        await output.update('LIVE')
        const hookToken = r.server.options.get('@vargus_native_height') ?? ''
        assert.match(hookToken, /^[0-9a-f]{12}$/)
        if (fault.kind === 'hook') r.server.hookFailure = { event: fault.event, after: fault.after }
        else r.server.failure = { option: fault.option, after: fault.after }
        await assert.rejects(output.detach(), /CONTROLLED (?:HOOK|WRITE) FAILURE/)
        assert.equal(r.server.options.get('@vargus_native_hooks'), hasPrior ? 'PRIOR_HOOKS' : undefined)
        const expectedMidHeight = fault.kind === 'option' && fault.option === '@vargus_native_height' && fault.after
          ? (hasPrior ? 'PRIOR_HEIGHT' : undefined)
          : hookToken
        assert.equal(r.server.options.get('@vargus_native_height'), expectedMidHeight)

        await output.detach()
        assert.equal(r.server.options.get('status'), 'on')
        assert.equal(r.server.options.get('status-left'), '[#S] ')
        assert.equal(r.server.hooks.size, 0)
        assert.equal(r.server.options.get('@vargus_native_hooks'), hasPrior ? 'PRIOR_HOOKS' : undefined)
        assert.equal(r.server.options.get('@vargus_native_height'), hasPrior ? 'PRIOR_HEIGHT' : undefined)
        assert.deepEqual(await r.states(), [])
      } finally {
        await output.detach().catch(() => {})
        await r.close()
      }
    }
  }

  // 2. Empty status read in nativeOptionsSnapshot must not release @vargus_native_height.
  for (const scenario of [
    { scalar: false, initialStatus: 'on' },
    { scalar: true, initialStatus: 'on' },
    { scalar: true, initialStatus: 'off' },
  ] as const) {
    const r = await rig()
    if (!scenario.scalar) r.server.formats.push('ORIGINAL')
    r.server.options.set('status', scenario.initialStatus)
    let dropStatusOnce = false
    class EmptyStatusOutput extends TmuxOutput {
      override async command(...args: string[]): Promise<string> {
        const res = await r.server.command(...args)
        if (dropStatusOnce && args.includes('show-options') && args.includes('-v') && args.at(-1) === 'status') {
          dropStatusOnce = false
          return res.replace(/(^__vargus_meta_[^\n]+)\n[^\n]*$/m, '$1')
        }
        return res
      }
    }
    const output = new EmptyStatusOutput('native-test', '%0', r.root)
    try {
      await output.attach()
      await output.update('LIVE')
      const hookToken = r.server.options.get('@vargus_native_height')
      dropStatusOnce = true
      await output.reconcile()
      assert.equal(dropStatusOnce, false, `expected reconcile() empty-status intercept for ${JSON.stringify(scenario)}`)
      assert.equal(r.server.options.get('@vargus_native_height'), hookToken)
      dropStatusOnce = true
      await output.update('AFTER EMPTY STATUS')
      assert.equal(dropStatusOnce, false, `expected update() empty-status intercept for ${JSON.stringify(scenario)}`)
      assert.equal(r.server.options.get('@vargus_native_height'), hookToken)
      await output.detach()
      assert.equal(r.server.options.get('status'), scenario.initialStatus)
    } finally {
      await output.detach().catch(() => {})
      await r.close()
    }
  }

  // 3. Pre-upgrade state.json without hookToken must not unset/alter @vargus_applied_header.
  {
    const r = await rig(), output = r.output()
    try {
      await output.attach()
      await output.update('LEGACY')
      const stateRel = (await readdir(r.root, { recursive: true })).find(name => name.endsWith('state.json'))!
      const statePath = join(r.root, stateRel)
      const saved = JSON.parse(await readFile(statePath, 'utf8'))
      const appliedHeader = saved.native.base.appliedHeader as string
      assert.ok(appliedHeader)
      delete saved.native.hookToken
      delete saved.native.base.priorAppliedHeader
      await writeFile(statePath, JSON.stringify(saved))

      await output.detach()
      assert.equal(r.server.options.get('status'), 'on')
      assert.equal(r.server.options.get('status-left'), '[#S] ')
      assert.equal(r.server.options.get('@vargus_applied_header'), appliedHeader)
    } finally {
      await output.detach().catch(() => {})
      await r.close()
    }
  }
})
