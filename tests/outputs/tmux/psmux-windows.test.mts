import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applicationProcesses, applicationArguments } from '../../../src/outputs/tmux/process.ts'
import { TmuxOutput } from '../../../src/outputs/tmux/client.ts'
import { PaneInput } from '../../../src/outputs/tmux/input.ts'
import { REFRESH_GRACE_MS } from '../../../src/render/freshness.ts'

const exec = promisify(execFile)
const windows = process.platform === 'win32'
async function waitForStatus(run: (...args: string[]) => Promise<string>, status: string): Promise<void> {
  const until = Date.now() + 8000
  while (await run('show-options', '-v', 'status') !== status && Date.now() < until) await delay(50)
  assert.equal(await run('show-options', '-v', 'status'), status)
}
test('Windows process queries identify a real Node PID and its JSON worker token', { skip: !windows }, async () => {
  assert.equal((await applicationProcesses()).find(p => p.pid === process.pid)?.command, 'node')
  const token = 'windows-native-token'
  const code = 'setInterval(() => {}, 1000)'
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, ['-e', code, '__row', JSON.stringify({ token })], { windowsHide: true })
  try {
    const args = await applicationArguments(child.pid!)
    assert.ok(args.includes('__row') && args.includes(`"token":"${token}"`), args)
  } finally { const exit = once(child, 'exit'); child.kill(); await exit }
})

test('Windows psmux refresh survives tty client names while retaining rendered readings', { skip: !windows, timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-windows-refresh-test-')), socket = join(dir, 'server')
  const run = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args],
    { windowsHide: true, env: { ...process.env, TMUX: '' } })).stdout.trimEnd()
  let output: TmuxOutput | undefined
  try {
    await run('new-session', '-d', '-s', 'test')
    const pane = await run('display-message', '-p', '#{pane_id}')
    const hooksBefore = await run('show-hooks')
    class TtyClientOutput extends TmuxOutput {
      override async command(...args: string[]): Promise<string> {
        // Enumeration alone is seeded from the real attached Windows client
        // that reproduced the failure; every refresh still hits real psmux.
        if (args[0] === 'list-clients') return '/dev/pts/7532'
        return super.command(...args)
      }
    }
    output = new TtyClientOutput(socket, pane, join(dir, 'state'))
    await output.attach()
    for (const reading of ['FIRST READING', 'SECOND READING']) {
      await output.update(reading)
      await output.redraw()
      const frame = JSON.parse(await run('dump-state'))
      assert.ok(frame.status_left.includes(reading))
      assert.ok(frame.status_format[1].includes('test'))
      assert.equal(await run('show-options', '-v', 'status'), '2')
    }
    await run('set-option', '-p', '-t', pane, '@vargus_header_deadline', '1')
    const stale = JSON.parse(await run('dump-state'))
    assert.match(stale.status_left, /SECOND READING.* \| ⌛stale/)
    assert.doesNotMatch(stale.status_format[1], /⌛stale/)
    await output.detach()
    assert.equal(await run('show-options', '-v', 'status'), 'on')
    assert.equal(await run('show-hooks'), hooksBefore)
  } finally {
    await output?.detach().catch(() => {})
    await run('kill-server').catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('Windows built-in bar keeps session/window/right information below the VArgus header and restores scalar options', { skip: !windows, timeout: 40000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-windows-order-test-')), socket = join(dir, 'server')
  const run = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args],
    { windowsHide: true, env: { ...process.env, TMUX: '' } })).stdout.replace(/\r?\n$/, '')
  let output: TmuxOutput | undefined
  try {
    await run('new-session', '-d', '-s', 'test', '-n', 'ORIGINAL WINDOW', '-x', '160', '-y', '40')
    const pane = await run('display-message', '-p', '#{pane_id}')
    const window = await run('display-message', '-p', '#{window_id}')
    await run('set-option', 'status-left', 'LEFT #{session_name} ')
    await run('set-option', 'status-right', 'RIGHT %H:%M')
    await run('set-option', 'status-left-length', '30')
    await run('set-option', 'status-right-length', '30')
    output = new TmuxOutput(socket, pane, join(dir, 'state'))
    await output.attach(); await output.update('VARGUS HEADER')
    let frame = JSON.parse(await run('dump-state'))
    assert.ok(frame.status_left.includes('VARGUS HEADER'))
    assert.equal(frame.status_right_length, 0)
    assert.equal(frame.status_lines, 2)
    assert.ok(frame.status_format[1].includes('LEFT test'))
    assert.ok(frame.status_format[1].includes('ORIGINAL WINDOW'))
    assert.match(frame.status_format[1], /RIGHT \d{2}:\d{2}/)
    const stateFiles = (await readdir(join(dir, 'state'), { recursive: true })).filter(name => name.endsWith('state.json'))
    const stateFile = join(dir, 'state', stateFiles[0]!)
    const savedState = await readFile(stateFile, 'utf8')
    // Reproduce the existing writer's truncation interval without changing
    // the output's valid immutable attachment data.
    await writeFile(stateFile, '')
    try { await output.update('DURING SECOND OWNER SAVE') } finally { await writeFile(stateFile, savedState) }
    const unwrapped = await run('new-window', '-d', '-P', '-F', '#{pane_id}', '-n', 'UNWRAPPED')
    await run('select-window', '-t', unwrapped)
    await waitForStatus(run, 'on')
    frame = JSON.parse(await run('dump-state'))
    assert.equal(frame.status_lines, 1)
    assert.equal(frame.status_left, 'LEFT test ')
    assert.match(frame.status_right, /RIGHT \d{2}:\d{2}/)
    await output.update('WRAPPED HEADER WHILE UNWRAPPED IS ACTIVE')
    frame = JSON.parse(await run('dump-state'))
    assert.equal(frame.status_lines, 1)
    assert.equal(frame.status_left, 'LEFT test ')
    await run('select-window', '-t', window)
    await waitForStatus(run, '2')
    assert.equal(JSON.parse(await run('dump-state')).status_lines, 2)
    await output.detach()
    // The same raw scalar expressions and width settings are restored.
    assert.equal(await run('show-options', '-v', 'status-left'), 'LEFT #{session_name} ')
    assert.equal(await run('show-options', '-v', 'status-right'), 'RIGHT %H:%M')
    assert.equal(await run('show-options', '-v', 'status-left-length'), '30')
    assert.equal(await run('show-options', '-v', 'status-right-length'), '30')
    assert.equal(await run('show-options', '-v', 'status'), 'on')
    await output.attach(); await output.update('SECOND HEADER')
    await run('set-option', 'status-left', 'USER NEW LEFT')
    await output.detach()
    assert.equal(await run('show-options', '-v', 'status-left'), 'USER NEW LEFT')
    frame = JSON.parse(await run('dump-state'))
    assert.equal(frame.status_lines, 1)
  } finally {
    await output?.detach().catch(() => {})
    await run('kill-server').catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

for (const layout of ['scalar', 'custom', 'multi', 'hidden']) {
test(`Windows ${layout} window heights follow owners while preserving custom rows, hooks and newer settings`, { skip: !windows, timeout: 45000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vargus-windows-switch-test-')), socket = join(dir, 'server')
    const run = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args],
      { windowsHide: true, env: { ...process.env, TMUX: '' } })).stdout.replace(/\r?\n$/, '')
    const outputs: TmuxOutput[] = []
    try {
      await run('new-session', '-d', '-s', 'test', '-n', 'OWNED')
      const pane = await run('display-message', '-p', '#{pane_id}')
      const window = await run('display-message', '-p', '#{window_id}')
      await run('set-option', 'status-position', 'top')
      const originalLeft = (layout === 'scalar' ? '#[fg=red]' : '') + "LEFT '#S' \\"
      await run('set-option', 'status-left', originalLeft)
      if (layout === 'custom' || layout === 'multi') await run('set-option', 'status-format[0]', 'CUSTOM #{window_name} #{@dynamic}')
      if (layout === 'multi') {
        await run('set-option', 'status-format[1]', 'SECOND #{@dynamic}')
        await run('set-option', 'status', '2')
      }
      if (layout === 'hidden') await run('set-option', 'status', 'off')
      const original = await run('show-options', '-v', 'status'), height = layout === 'multi' ? 3 : 2
      const normal = layout === 'multi' ? 2 : 1
      await run('set-hook', 'after-select-window', 'set-option @user_hook BEFORE')
      await run('set-hook', '-a', 'after-select-window', 'set-option @user_second "two words"')
      const first = new TmuxOutput(socket, pane, join(dir, 'state')); outputs.push(first)
      await first.attach(); await first.update('FIRST')
      assert.equal(JSON.parse(await run('dump-state')).status_lines, height)
      // A newly selected window must shrink before any helper update.
      const plain = await run('new-window', '-P', '-F', '#{pane_id}', '-n', 'PLAIN')
      const plainWindow = await run('display-message', '-p', '#{window_id}')
      await waitForStatus(run, original)
      let frame = JSON.parse(await run('dump-state'))
      assert.equal(frame.status_visible, layout !== 'hidden')
      assert.equal(frame.status_lines, normal)
      await run('set-option', '@dynamic', 'LIVE')
      if (layout === 'custom' || layout === 'multi') assert.equal(JSON.parse(await run('dump-state')).status_format[0], 'CUSTOM PLAIN LIVE')
      if (layout === 'scalar') {
        assert.equal(frame.status_left, "#[fg=red]LEFT 'test' \\")
        assert.equal(await run('show-options', '-v', 'status-left'), originalLeft)
        assert.equal(frame.status_left_length, 10)
        assert.equal(frame.status_right_length, 40)
      }
      await run('select-window', '-t', window)
      await waitForStatus(run, String(height))
      assert.equal(await run('show-options', '-v', '@user_hook'), 'BEFORE')
      assert.equal(await run('show-options', '-v', '@user_second'), 'two words')
      assert.equal(JSON.parse(await run('dump-state')).status_lines, height)
      // Ownership anywhere in the window keeps its row, even on another pane.
      await run('split-window', '-h', '-t', pane)
      assert.equal(JSON.parse(await run('dump-state')).status_lines, height)
      const second = new TmuxOutput(socket, plain, join(dir, 'state')); outputs.push(second)
      await second.attach(); await second.update('SECOND')
      await run('select-window', '-t', plainWindow)
      await waitForStatus(run, String(height))
      await first.detach()
      assert.equal(JSON.parse(await run('dump-state')).status_lines, height)
      await run('select-window', '-t', window)
      await waitForStatus(run, original)
      assert.equal(await run('show-options', '-v', 'status'), original)
      await run('set-hook', '-a', 'after-select-window', 'set-option @user_later AFTER')
      await second.detach()
      const hooks = await run('show-hooks')
      assert.ok(!hooks.includes('select-rows.mjs'), hooks)
      assert.match(hooks, /set-option @user_hook BEFORE/)
      assert.match(hooks, /set-option @user_second "two words"/)
      assert.match(hooks, /set-option @user_later AFTER/)
      assert.equal(await run('show-options', '-v', 'status-position'), 'top')
      assert.equal(await run('show-options', '-v', 'status-left'), originalLeft)
      // A different height and scalar values belong to the user thereafter.
      await first.attach(); await first.update('AGAIN')
      await run('set-option', 'status', '4')
      await run('set-option', 'status-left', 'NEW LEFT')
      await run('set-option', 'status-right', 'NEW RIGHT')
      await run('select-window', '-t', plainWindow)
      // Let the callback run before checking that it left this newer height.
      await delay(700)
      assert.equal(await run('show-options', '-v', 'status'), '4')
      await first.detach()
      assert.equal(await run('show-options', '-v', 'status'), '4')
      assert.equal(await run('show-options', '-v', 'status-left'), 'NEW LEFT')
      assert.equal(await run('show-options', '-v', 'status-right'), 'NEW RIGHT')
    } finally {
      for (const output of outputs) await output.detach().catch(() => {})
      await run('kill-server').catch(() => {})
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
})
}

test('Windows hook restoration preserves literal indexed names beside real command vectors', { skip: !windows, timeout: 40000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-windows-hooks-test-')), socket = join(dir, 'server')
  const run = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args],
    { windowsHide: true, env: { ...process.env, TMUX: '' } })).stdout.replace(/\r?\n$/, '')
  const normalized = (text: string) => text.split('\n').filter(Boolean).sort()
  let output: TmuxOutput | undefined
  try {
    await run('new-session', '-d', '-s', 'test')
    const pane = await run('display-message', '-p', '#{pane_id}')
    await run('set-hook', 'after-select-window', 'set-option @user USER')
    await run('set-hook', 'after-select-window[0]', 'set-option @literal LITERAL')
    for (const event of ['after-select-pane', 'after-new-window']) {
      await run('set-hook', event, 'set-option @one ONE')
      await run('set-hook', '-a', event, 'set-option @two TWO')
      await run('set-hook', `${event}[${event === 'after-select-pane' ? 2 : 0}]`, 'set-option @literal LITERAL')
    }
    const original = normalized(await run('show-hooks'))
    output = new TmuxOutput(socket, pane, join(dir, 'state'))
    await output.attach(); await output.update('HOOK OWNER')
    assert.match(await run('show-hooks'), /select-rows\.mjs/)
    await output.detach()
    assert.deepEqual(normalized(await run('show-hooks')), original)
    // Switching after detach must not resurrect callbacks.
    const window = await run('display-message', '-p', '#{window_id}')
    await run('new-window')
    await run('select-window', '-t', window)
    await delay(700)
    assert.deepEqual(normalized(await run('show-hooks')), original)
  } finally {
    await output?.detach().catch(() => {})
    await run('kill-server').catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('Windows updates publish only changed cells in one batch without forced refresh and keep shell formatters asynchronous', { skip: !windows, timeout: 90000 }, async t => {
  for (const scenario of ['steady', 'shell', 'bare-alias', 'separator']) {
    const dir = await mkdtemp(join(tmpdir(), 'vargus-windows-diff-test-')), socket = join(dir, 'server')
    const run = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args],
      { windowsHide: true, env: { ...process.env, TMUX: '' } })).stdout.replace(/\r?\n$/, '')
    let output: TmuxOutput | undefined
    try {
      await run('new-session', '-d', '-s', 'test', '-n', 'STABLE WINDOW', '-x', '160', '-y', '40')
      const pane = await run('display-message', '-p', '#{pane_id}')
      const session = await run('display-message', '-p', '#{session_id}')
      await run('set-window-option', 'automatic-rename', 'off')
      class CountedOutput extends TmuxOutput {
        mutations = 0
        refreshes = 0
        mutationArgs: string[][] = []
        override async command(...args: string[]): Promise<string> {
          if (args.includes('set-option')) {
            this.mutations++
            this.mutationArgs.push(args)
          }
          if (args[0] === 'refresh-client') this.refreshes++
          return super.command(...args)
        }
      }
      const counted = output = new CountedOutput(socket, pane, join(dir, 'state'))
      if (scenario === 'steady') {
        await run('set-option', 'status-right', 'RIGHT CONSTANT')
        await output.attach()
        let now = Date.now()
        const clock = t.mock.method(Date, 'now', () => now)
        try {
          await output.update('UNCHANGED HEADER')
          const before = counted.mutations, refreshes = counted.refreshes
          await output.update('UNCHANGED HEADER')
          assert.equal(counted.mutations, before, JSON.stringify(counted.mutationArgs.slice(before)))
          assert.equal(counted.refreshes, refreshes)
          now += 1000
          await output.update('UNCHANGED HEADER')
          assert.equal(counted.mutations, before + 1, 'renew only the deadline across a Unix-second boundary')
          assert.deepEqual(counted.mutationArgs[before], ['set-option', '-p', '-t', `${session}:${pane}`, '@vargus_header_deadline', String(Math.ceil((now + REFRESH_GRACE_MS) / 1000))])
          assert.equal(counted.refreshes, refreshes)
          await output.update('CHANGED HEADER')
          assert.equal(counted.mutations, before + 2, 'publish changed values in one command batch')
          const batch = counted.mutationArgs[before + 1]
          assert.equal(batch?.filter(arg => arg === 'set-option').length, 2, JSON.stringify(batch))
          assert.ok(batch?.includes('@vargus_header') && batch.includes('@vargus_stale'), JSON.stringify(batch))
          assert.equal(counted.refreshes, refreshes)
        } finally {
          clock.mock.restore()
        }
      } else {
        const encoded = Buffer.from('Start-Sleep -Milliseconds 5200; Write-Output ASYNC_FORMATTER', 'utf16le').toString('base64')
        const format = `#(powershell.exe -NoProfile -EncodedCommand ${encoded})`
        if (scenario === 'bare-alias') await run('set-option', '@shell_value', format)
        const configured = scenario === 'bare-alias' ? '#{E:shell_value}' : format
        const option = scenario === 'separator' ? 'window-status-separator' : 'status-right'
        await run('set-option', '-g', option, configured)
        await output.attach()
        await output.update('HEADER WITH SLOW ORIGINAL FORMATTER')
        assert.equal(await run('show-options', '-v', 'status-left'), '[#S] ')
        assert.equal(await run('show-options', '-v', option), configured)
        const ownedWindow = await run('display-message', '-p', '#{window_id}')
        await run('new-window', '-n', 'ASYNC PLAIN')
        await waitForStatus(run, 'on')
        await run('select-window', '-t', ownedWindow)
        await waitForStatus(run, '2')
        assert.equal(await run('show-options', '-v', option), configured)
        // A later edit gets the same safe fallback before template evaluation.
        await output.detach()
        await run('set-option', '-g', option, 'PLAIN')
        await output.attach(); await output.update('TOP HEADER')
        await run('set-option', '-g', option, configured)
        await output.update('HEADER AFTER CONFIGURATION CHANGE')
        assert.equal(await run('show-options', '-v', 'status-left'), '[#S] ')
      }
    } finally {
      await output?.detach().catch(() => {})
      await run('kill-server').catch(() => {})
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})

test('Windows preserves expanded-empty custom slots and retries a partially assigned owned slot', { skip: !windows, timeout: 40000 }, async () => {
  for (const scenario of ['custom', 'partial']) {
    const dir = await mkdtemp(join(tmpdir(), 'vargus-windows-slot-test-')), socket = join(dir, 'server')
    const run = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args],
      { windowsHide: true, env: { ...process.env, TMUX: '' } })).stdout.trimEnd()
    let output: TmuxOutput | undefined
    try {
      await run('new-session', '-d', '-s', 'test')
      const pane = await run('display-message', '-p', '#{pane_id}')
      if (scenario === 'custom') {
        await run('set-option', 'status-format[1]', '#{@future}')
        await run('set-option', '@future', 'POSITIVE CONTROL')
        assert.equal(JSON.parse(await run('dump-state')).status_format[1], 'POSITIVE CONTROL')
        await run('set-option', '@future', '')
        output = new TmuxOutput(socket, pane, join(dir, 'state'))
        await assert.rejects(output.attach(), /existing inactive status slot/)
        await run('set-option', '@future', 'PRESERVED ORIGINAL EXPRESSION')
        assert.equal(JSON.parse(await run('dump-state')).status_format[1], 'PRESERVED ORIGINAL EXPRESSION')
        assert.equal(await run('show-options', '-v', 'status'), 'on')
      } else {
        const scalars = ['status-left', 'status-left-length', 'status-right', 'status-right-length', '@vargus_original_left', '@vargus_native_layout']
        const before = await Promise.all(scalars.map(option => run('show-options', '-v', option)))
        class InterruptedOutput extends TmuxOutput {
          override async command(...args: string[]): Promise<string> {
            if (args[0] === 'set-option' && args.at(-2) === 'status' && args.at(-1) === '2') throw new Error('CONTROLLED SETUP INTERRUPTION')
            return super.command(...args)
          }
        }
        await assert.rejects(new InterruptedOutput(socket, pane, join(dir, 'state')).attach(), /CONTROLLED SETUP INTERRUPTION/)
        assert.equal(await run('show-options', '-v', 'status'), 'on')
        assert.deepEqual(await Promise.all(scalars.map(option => run('show-options', '-v', option))), before)
        output = new TmuxOutput(socket, pane, join(dir, 'state'))
        await output.attach(); await output.update('RETRIED OWNED ROW'); await output.detach()
        assert.equal(await run('show-options', '-v', 'status'), 'on')
        // A later edit can also expand empty. It must survive shutdown
        // rather than being mistaken for our slot.
        await output.attach(); await output.update('OWNED ROW')
        await run('set-option', 'status-format[1]', '#{@future}')
        await output.detach()
        await run('set-option', '@future', 'PRESERVED USER EDIT')
        assert.equal(JSON.parse(await run('dump-state')).status_format[1], 'PRESERVED USER EDIT')
      }
    } finally {
      await output?.detach().catch(() => {})
      await run('kill-server').catch(() => {})
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})

test('Windows window-local bar formats and styles retain native rendering before attachment and after later edits', { skip: !windows, timeout: 20000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-windows-local-test-')), socket = join(dir, 'server')
  const run = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args],
    { windowsHide: true, env: { ...process.env, TMUX: '' } })).stdout.replace(/\r?\n$/, '')
  let output: TmuxOutput | undefined
  try {
    await run('new-session', '-d', '-s', 'test', '-n', 'LOCAL WINDOW')
    const pane = await run('display-message', '-p', '#{pane_id}')
    const window = await run('display-message', '-p', '#{window_id}')
    await run('set-window-option', '-t', window, 'automatic-rename', 'off')
    const left = await run('show-options', '-v', 'status-left')
    await run('set-window-option', '-t', window, 'window-status-current-format', 'CUSTOM LOCAL #W')
    output = new TmuxOutput(socket, pane, join(dir, 'state'))
    await output.attach(); await output.update('APPENDED HEADER')
    assert.equal(await run('show-options', '-v', 'status-left'), left)
    let frame = JSON.parse(await run('dump-state'))
    assert.match(frame.windows[0].tab_text, /CUSTOM LOCAL LOCAL WINDOW/)
    assert.match(frame.status_format[1], /APPENDED HEADER/)
    await output.detach()
    await run('set-window-option', '-u', '-t', window, 'window-status-current-format')
    await output.attach(); await output.update('TOP HEADER')
    assert.match(JSON.parse(await run('dump-state')).status_left, /TOP HEADER/)
    await run('set-window-option', '-t', window, 'window-status-current-format', 'LATER LOCAL #W')
    await run('set-window-option', '-t', window, 'window-status-current-style', 'fg=red,bold')
    await output.update('LATER APPENDED HEADER')
    assert.equal(await run('show-options', '-v', 'status-left'), left)
    frame = JSON.parse(await run('dump-state'))
    assert.match(frame.windows[0].tab_text, /LATER LOCAL LOCAL WINDOW/)
    assert.equal(frame.windows[0].wsc_style, 'fg=red,bold')
    assert.match(frame.status_format[1], /LATER APPENDED HEADER/)
    await output.detach()
    assert.equal(await run('show-options', '-v', 'status'), 'on')
  } finally {
    await output?.detach().catch(() => {})
    await run('kill-server').catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

async function withIsolatedPsmuxProfile(prefix: string, fn: (ctx: {
  dir: string
  home: string
  tmp: string
  run: (...args: string[]) => Promise<string>
}) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const home = join(dir, 'home')
  const tmp = join(dir, 'tmp')
  await mkdir(home, { recursive: true })
  await mkdir(tmp, { recursive: true })
  const saved = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    HOMEDRIVE: process.env.HOMEDRIVE,
    HOMEPATH: process.env.HOMEPATH,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    TMPDIR: process.env.TMPDIR,
    TMUX: process.env.TMUX,
    TMUX_PANE: process.env.TMUX_PANE,
    VOLTA_HOME: process.env.VOLTA_HOME,
  }
  if (!process.env.VOLTA_HOME && process.env.LOCALAPPDATA) {
    process.env.VOLTA_HOME = join(process.env.LOCALAPPDATA, 'Volta')
  }
  process.env.USERPROFILE = home
  process.env.HOME = home
  process.env.HOMEDRIVE = home.slice(0, 2)
  process.env.HOMEPATH = home.slice(2)
  process.env.TEMP = tmp
  process.env.TMP = tmp
  process.env.TMPDIR = tmp
  process.env.TMUX = ''
  process.env.TMUX_PANE = ''
  const run = async (...args: string[]) => (await exec('tmux', args, { windowsHide: true, timeout: 10000 })).stdout.replace(/\r?\n$/, '')
  try {
    await fn({ dir, home, tmp, run })
  } finally {
    for (const session of ['alpha', 'beta']) await run('kill-session', '-t', session).catch(() => {})
    await run('kill-server').catch(() => {})
    await delay(800)
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
  }
}

test('Windows multi-session psmux isolates status bars, hooks, snapshots and send-keys across concurrent sessions', { skip: !windows, timeout: 60000 }, async () => {
  await withIsolatedPsmuxProfile('vargus-windows-multi-test-', async ({ dir, run }) => {
    let alphaOut: TmuxOutput | undefined
    let betaOut: TmuxOutput | undefined
    try {
      await run('new-session', '-d', '-s', 'alpha', '-n', 'W_ALPHA', '-x', '120', '-y', '30')
      await run('split-window', '-h', '-t', 'alpha')
      await run('new-session', '-d', '-s', 'beta', '-n', 'W_BETA', '-x', '100', '-y', '25')
      const rows = (await run('list-panes', '-a', '-F', '#{socket_path}|#{session_id}|#{session_name}|#{window_id}|#{pane_id}')).split('\n').filter(Boolean)
      const alphaRow = rows.find(line => line.includes('|alpha|') && line.endsWith('|%1'))!.split('|')
      const betaRow = rows.find(line => line.includes('|beta|') && line.endsWith('|%1'))!.split('|')
      const sock = alphaRow[0]!, alphaSid = alphaRow[1]!, betaSid = betaRow[1]!
      assert.equal(betaRow[0], sock, 'default psmux sessions share one reported socket_path')
      assert.notEqual(alphaSid, betaSid)

      const stateRoot = join(dir, 'state')
      alphaOut = new TmuxOutput(sock, '%1', stateRoot, alphaSid)
      betaOut = new TmuxOutput(sock, '%1', stateRoot, betaSid)

      // Make %1 active for the status_left header checks (split-window made %2 active).
      await run('-S', sock, 'select-pane', '-t', `${alphaSid}:@1.%1`)

      // Attaching and updating alpha (created first) must not touch beta (created last).
      await alphaOut.attach()
      await alphaOut.update('ALPHA ONLY HEADER')
      await alphaOut.redraw()
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', alphaSid, 'status'), '2')
      assert.match(JSON.parse(await run('-S', sock, 'dump-state', '-t', alphaSid)).status_left, /ALPHA ONLY HEADER/)
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status'), 'on')
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status-left'), '[#S] ')
      assert.doesNotMatch(await run('-S', sock, 'show-hooks', '-t', betaSid), /select-rows\.mjs/)

      // Attaching beta concurrently keeps both sessions independent.
      await betaOut.attach()
      await betaOut.update('BETA ONLY HEADER')
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status'), '2')
      assert.match(JSON.parse(await run('-S', sock, 'dump-state', '-t', betaSid)).status_left, /BETA ONLY HEADER/)
      assert.match(JSON.parse(await run('-S', sock, 'dump-state', '-t', alphaSid)).status_left, /ALPHA ONLY HEADER/)

      // Select %2 so %1 is inactive, then verify PaneInput snapshot and submit route exclusively to alpha's %1.
      await run('-S', sock, 'select-pane', '-t', `${alphaSid}:@1.%2`)
      const untilPrompt = Date.now() + 10000
      while (Date.now() < untilPrompt) {
        const cap = await run('-S', sock, 'capture-pane', '-p', '-t', `${alphaSid}:@1.%1`)
        if (/PS /.test(cap)) break
        await delay(150)
      }
      const input = new PaneInput({ socket: sock, pane: '%1', session: alphaSid, command: 'pwsh' })
      const marker = 'VARGUS_ALPHA_ONLY_MARKER'
      const submitted = await input.submit(`# ${marker}`, (screen, text) => {
        const joined = screen.lines.join('\n')
        return text === '' ? /PS [^\r\n>]+>\s*$/m.test(joined.replace(/\x1b\[[0-9;]*m/g, '')) : joined.includes(text)
      })
      assert.ok(submitted.lines.join('\n').includes(marker))
      assert.equal((await run('-S', sock, 'capture-pane', '-p', '-t', `${alphaSid}:@1.%2`)).includes(marker), false)
      assert.equal((await run('-S', sock, 'capture-pane', '-p', '-t', `${betaSid}:@1.%1`)).includes(marker), false)

      // Detaching alpha restores alpha without disturbing beta.
      await alphaOut.detach()
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', alphaSid, 'status'), 'on')
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', alphaSid, 'status-left'), '[#S] ')
      assert.doesNotMatch(await run('-S', sock, 'show-hooks', '-t', alphaSid), /select-rows\.mjs/)
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status'), '2')
      assert.match(JSON.parse(await run('-S', sock, 'dump-state', '-t', betaSid)).status_left, /BETA ONLY HEADER/)

      await betaOut.detach()
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status'), 'on')
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status-left'), '[#S] ')
      assert.doesNotMatch(await run('-S', sock, 'show-hooks', '-t', betaSid), /select-rows\.mjs/)
    } finally {
      await alphaOut?.detach().catch(() => {})
      await betaOut?.detach().catch(() => {})
    }
  })
})

test('Windows vargus tmux-reset resolves canonical socket and session inside a default psmux pane without disturbing another session', { skip: !windows, timeout: 60000 }, async () => {
  await withIsolatedPsmuxProfile('vargus-windows-reset-test-', async ({ dir, run }) => {
    let betaOut: TmuxOutput | undefined
    try {
      await run('new-session', '-d', '-s', 'alpha', '-x', '120', '-y', '30')
      await run('new-session', '-d', '-s', 'beta', '-x', '120', '-y', '30')
      const rows = (await run('list-panes', '-a', '-F', '#{socket_path}|#{session_id}|#{session_name}|#{window_id}|#{pane_id}')).split('\n').filter(Boolean)
      const alphaRow = rows.find(line => line.includes('|alpha|') && line.endsWith('|%1'))!.split('|')
      const betaRow = rows.find(line => line.includes('|beta|') && line.endsWith('|%1'))!.split('|')
      const sock = alphaRow[0]!, alphaSid = alphaRow[1]!, betaSid = betaRow[1]!

      // Leave an abandoned VArgus attachment in alpha (child attaches then exits without detaching).
      const clientUrl = pathToFileURL(fileURLToPath(new URL('../../../src/outputs/tmux/client.ts', import.meta.url))).href
      const abandonCode = `import { TmuxOutput } from ${JSON.stringify(clientUrl)};`
        + `const o = new TmuxOutput(${JSON.stringify(sock)}, '%1', undefined, ${JSON.stringify(alphaSid)});`
        + `await o.attach(); await o.update('ABANDONED ALPHA');`
      await exec(process.execPath, ['--input-type=module', '-e', abandonCode], { windowsHide: true, timeout: 15000 })
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', alphaSid, 'status'), '2')

      // Keep a live attachment in beta while resetting alpha.
      betaOut = new TmuxOutput(sock, '%1', undefined, betaSid)
      await betaOut.attach()
      await betaOut.update('LIVE BETA')
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status'), '2')

      // Run `vargus tmux-reset` inside alpha's pane so it inherits psmux's real $env:TMUX (/tmp/psmux-.../default,...).
      const untilPrompt = Date.now() + 10000
      while (Date.now() < untilPrompt) {
        if (/PS /.test(await run('-S', sock, 'capture-pane', '-p', '-t', `${alphaSid}:@1.%1`))) break
        await delay(150)
      }
      const cliPath = fileURLToPath(new URL('../../../src/cli.ts', import.meta.url))
      const doneFile = join(dir, 'reset-done.txt')
      const cmd = `$env:VARGUS_CLI_MAIN='1'; & '${process.execPath}' '${cliPath}' tmux-reset; "EXIT=$LASTEXITCODE" | Set-Content -LiteralPath '${doneFile}'`
      await run('-S', sock, 'send-keys', '-l', '-t', `${alphaSid}:@1.%1`, cmd)
      await run('-S', sock, 'send-keys', '-t', `${alphaSid}:@1.%1`, 'Enter')
      const untilReset = Date.now() + 15000
      let exitText = ''
      while (Date.now() < untilReset) {
        try { exitText = (await readFile(doneFile, 'utf8')).trim(); if (exitText) break } catch {}
        await delay(150)
      }
      assert.equal(exitText, 'EXIT=0')
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', alphaSid, 'status'), 'on')
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', alphaSid, 'status-left'), '[#S] ')
      assert.doesNotMatch(await run('-S', sock, 'show-hooks', '-t', alphaSid), /select-rows\.mjs/)
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status'), '2', 'resetting alpha must not disturb beta')
      assert.match(JSON.parse(await run('-S', sock, 'dump-state', '-t', betaSid)).status_left, /LIVE BETA/)
    } finally {
      await betaOut?.detach().catch(() => {})
    }
  })
})
