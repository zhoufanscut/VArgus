import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdir, mkdtemp, writeFile, readFile, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applicationProcesses, applicationArguments } from '../../../src/outputs/tmux/process.ts'
import { TmuxOutput } from '../../../src/outputs/tmux/client.ts'
import { PaneInput } from '../../../src/outputs/tmux/input.ts'
import { REFRESH_GRACE_MS } from '../../../src/render/freshness.ts'
import { removeNativeFixture, sameStartFileTime, snapshotWindowsFixture, withIsolatedWindowsProfile } from '../../native-fixture.mts'

const exec = promisify(execFile)
const windows = process.platform === 'win32'
async function waitForStatus(run: (...args: string[]) => Promise<string>, status: string): Promise<void> {
  const until = Date.now() + 8000
  while (await run('show-options', '-v', 'status') !== status && Date.now() < until) await delay(50)
  assert.equal(await run('show-options', '-v', 'status'), status)
}
async function withPsmuxServer(prefix: string, fn: (ctx: {
  dir: string
  socket: string
  run: (...args: string[]) => Promise<string>
  onCleanup: (action: () => Promise<void>) => void
}) => Promise<void>): Promise<void> {
  await withIsolatedWindowsProfile(prefix, async ({ dir, onCleanup }) => {
    const socket = join(dir, 'server')
    const run = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args],
      { windowsHide: true, env: { ...process.env, TMUX: '' } })).stdout.replace(/\r?\n$/, '')
    onCleanup(async () => { await run('kill-server') })
    await fn({ dir, socket, run, onCleanup })
  })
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

test('Windows CIM fixture cleanup retains directories with live owned processes (including JSON-escaped paths) and removes them after exit', { skip: !windows, timeout: 30000 }, async () => {
  const { spawn } = await import('node:child_process')
  for (const mode of ['raw', 'json'] as const) {
    const dir = await mkdtemp(join(tmpdir(), `vargus-windows-cim-${mode}-`))
    const arg = mode === 'json' ? JSON.stringify({ dir }) : dir
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', arg], { windowsHide: true })
    try {
      const tracked = await snapshotWindowsFixture(dir)
      assert.ok(tracked.some(p => p.pid === child.pid), `${mode}: expected child PID ${child.pid} in ${JSON.stringify(tracked)}`)
      await assert.rejects(removeNativeFixture(dir, { tracked, timeoutMs: 250 }), /Retained fixture .* with live processes/)
      assert.equal(await stat(dir).then(() => true, () => false), true, `${mode}: fixture dir must be retained while child is alive`)
      const exit = once(child, 'exit')
      child.kill()
      await exit
      await removeNativeFixture(dir, { tracked })
      assert.equal(await stat(dir).then(() => true, () => false), false, `${mode}: fixture dir must be removed after confirmed exit`)
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exit = once(child, 'exit')
        child.kill()
        await exit.catch(() => {})
      }
      if (await stat(dir).then(() => true, () => false)) {
        await removeNativeFixture(dir).catch(() => {})
      }
    }
  }
})

test('Windows CIM timestamp checks fail closed on missing FILETIMEs and reject malformed psmux .pid files', { skip: !windows, timeout: 20000 }, async () => {
  assert.equal(sameStartFileTime('', '134406616998399323'), false)
  assert.equal(sameStartFileTime('134406616998399323', ''), false)
  assert.equal(sameStartFileTime('', ''), false)
  assert.equal(sameStartFileTime('134406616998399323', '134406616998390000'), true)
  assert.equal(sameStartFileTime('134406616998399323', '134406616998380000'), false)
  assert.equal(sameStartFileTime('not-a-filetime', 'not-a-filetime'), false)

  const dir = await mkdtemp(join(tmpdir(), 'vargus-windows-badpid-'))
  try {
    const home = join(dir, 'home')
    await mkdir(join(home, '.psmux'), { recursive: true })
    await writeFile(join(home, '.psmux', 'broken.pid'), `${process.pid}`)
    await assert.rejects(snapshotWindowsFixture(dir, { psmuxHomes: [home] }), /Invalid psmux pid file without numeric :filetime/)
    await writeFile(join(home, '.psmux', 'broken.pid'), `${process.pid}:not-numeric`)
    await assert.rejects(snapshotWindowsFixture(dir, { psmuxHomes: [home] }), /Invalid psmux pid file without numeric :filetime/)
  } finally {
    await removeNativeFixture(dir)
  }
})

test('withIsolatedWindowsProfile preserves primary test errors alongside fixture retention failures via AggregateError', { skip: !windows, timeout: 30000 }, async () => {
  const { spawn } = await import('node:child_process')
  let retainedDir = ''
  let child: ReturnType<typeof spawn> | undefined
  try {
    await assert.rejects(
      withIsolatedWindowsProfile('vargus-windows-agg-test-', async ({ dir }) => {
        retainedDir = dir
        child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', JSON.stringify({ dir })], { windowsHide: true })
        throw new Error('PRIMARY TEST FAILURE')
      }),
      error => {
        assert.ok(error instanceof AggregateError, `expected AggregateError, got ${String(error)}`)
        assert.equal(error.errors.length, 2)
        assert.match(String(error.errors[0]), /PRIMARY TEST FAILURE/)
        assert.match(String(error.errors[1]), /Retained fixture .* with live processes/)
        return true
      },
    )
    assert.ok(retainedDir)
    assert.equal(await stat(retainedDir).then(() => true, () => false), true, 'fixture dir must stay retained while leaked child lives')
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit')
      child.kill()
      await exit.catch(() => {})
    }
    if (retainedDir && await stat(retainedDir).then(() => true, () => false)) {
      await removeNativeFixture(retainedDir)
    }
  }
})

test('Windows psmux refresh survives tty client names while retaining rendered readings', { skip: !windows, timeout: 25000 }, async () => {
  await withPsmuxServer('vargus-windows-refresh-test-', async ({ dir, socket, run, onCleanup }) => {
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
    const output = new TtyClientOutput(socket, pane, join(dir, 'state'))
    onCleanup(() => output.detach())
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
  })
})

test('Windows built-in bar keeps session/window/right information below the VArgus header and restores scalar options', { skip: !windows, timeout: 40000 }, async () => {
  await withPsmuxServer('vargus-windows-order-test-', async ({ dir, socket, run, onCleanup }) => {
    await run('new-session', '-d', '-s', 'test', '-n', 'ORIGINAL WINDOW', '-x', '160', '-y', '40')
    const pane = await run('display-message', '-p', '#{pane_id}')
    const window = await run('display-message', '-p', '#{window_id}')
    await run('set-option', 'status-left', 'LEFT #{session_name} ')
    await run('set-option', 'status-right', 'RIGHT %H:%M')
    await run('set-option', 'status-left-length', '30')
    await run('set-option', 'status-right-length', '30')
    const output = new TmuxOutput(socket, pane, join(dir, 'state'))
    onCleanup(() => output.detach())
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
    const [unwrappedWindow, unwrappedPane] = (await run('new-window', '-d', '-P', '-F', '#{window_id}|#{pane_id}', '-n', 'UNWRAPPED')).split('|')
    await run('select-window', '-t', unwrappedWindow!)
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
    // psmux 3.4.0 routes pane-targeted select-window -t %pane through FocusPane
    // without firing after-select-window; reconcile() still shrinks the bar.
    await run('select-window', '-t', unwrappedPane!)
    await output.reconcile()
    assert.equal(await run('show-options', '-v', 'status'), 'on')
    assert.equal(JSON.parse(await run('dump-state')).status_lines, 1)
    await run('select-window', '-t', window)
    await waitForStatus(run, '2')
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
  })
})

for (const layout of ['scalar', 'custom', 'multi', 'hidden']) {
test(`Windows ${layout} window heights follow owners while preserving custom rows, hooks and newer settings`, { skip: !windows, timeout: 45000 }, async () => {
  await withPsmuxServer('vargus-windows-switch-test-', async ({ dir, socket, run, onCleanup }) => {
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
      const first = new TmuxOutput(socket, pane, join(dir, 'state'))
      onCleanup(() => first.detach())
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
      const second = new TmuxOutput(socket, plain, join(dir, 'state'))
      onCleanup(() => second.detach())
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
      assert.ok(!hooks.includes('@vargus_native_hooks') && !hooks.includes('select-rows.mjs'), hooks)
      assert.match(hooks, /set-option @user_hook BEFORE/)
      assert.match(hooks, /set-option @user_second "two words"/)
      assert.match(hooks, /set-option @user_later AFTER/)
      assert.equal(await run('show-options', '-v', 'status-position'), 'top')
      assert.equal(await run('show-options', '-v', 'status-left'), originalLeft)
      // A different height and scalar values belong to the user thereafter.
      // status-left and status off are protected live in-server; numeric height
      // and length edits are detected on the next update()/reconcile() tick.
      await first.attach(); await first.update('AGAIN')
      await run('set-option', 'status-left', 'NEW LEFT')
      await run('set-option', 'status-right', 'NEW RIGHT')
      if (layout !== 'hidden') {
        await run('set-option', 'status', 'off')
        await run('select-window', '-t', plainWindow)
        assert.equal(await run('show-options', '-v', 'status'), 'off')
        assert.equal(await run('show-options', '-v', 'status-left'), 'NEW LEFT')
        await run('select-window', '-t', window)
        assert.equal(await run('show-options', '-v', 'status'), 'off')
        await run('set-option', 'status', String(height))
      } else {
        await run('select-window', '-t', plainWindow)
        assert.equal(await run('show-options', '-v', 'status-left'), 'NEW LEFT')
        await run('select-window', '-t', window)
      }
      await run('set-option', 'status', '4')
      if (layout === 'scalar') {
        await run('set-option', 'status-left-length', '25')
        await run('set-option', 'status-right-length', '25')
      }
      await first.update('USER HEIGHT')
      await run('select-window', '-t', plainWindow)
      assert.equal(await run('show-options', '-v', 'status'), '4')
      assert.equal(await run('show-options', '-v', 'status-left'), 'NEW LEFT')
      if (layout === 'scalar') {
        const edited = JSON.parse(await run('dump-state'))
        assert.equal(edited.status_left_length, 25)
        assert.equal(edited.status_right_length, 25)
      }
      await first.detach()
      assert.equal(await run('show-options', '-v', 'status'), '4')
      assert.equal(await run('show-options', '-v', 'status-left'), 'NEW LEFT')
      assert.equal(await run('show-options', '-v', 'status-right'), 'NEW RIGHT')
      if (layout === 'scalar') {
        const afterDetach = JSON.parse(await run('dump-state'))
        assert.equal(afterDetach.status_left_length, 25)
        assert.equal(afterDetach.status_right_length, 25)
      }
  })
})
}

test('Windows hook restoration preserves literal indexed names beside real command vectors', { skip: !windows, timeout: 40000 }, async () => {
  await withPsmuxServer('vargus-windows-hooks-test-', async ({ dir, socket, run, onCleanup }) => {
    const normalized = (text: string) => text.split('\n').filter(Boolean).sort()
    await run('new-session', '-d', '-s', 'test')
    const pane = await run('display-message', '-p', '#{pane_id}')
    await run('set-hook', 'after-select-window', 'set-option @user USER')
    await run('set-hook', 'after-select-window[0]', 'set-option @literal LITERAL')
    for (const event of ['after-kill-pane', 'after-new-window']) {
      await run('set-hook', event, 'set-option @one ONE')
      await run('set-hook', '-a', event, 'set-option @two TWO')
      await run('set-hook', `${event}[${event === 'after-kill-pane' ? 2 : 0}]`, 'set-option @literal LITERAL')
    }
    const original = normalized(await run('show-hooks'))
    const output = new TmuxOutput(socket, pane, join(dir, 'state'))
    onCleanup(() => output.detach())
    await output.attach(); await output.update('HOOK OWNER')
    const installedHooks = await run('show-hooks')
    assert.match(installedHooks, /if-shell -F .*@vargus_native_hooks/)
    assert.doesNotMatch(installedHooks, /run-shell|select-rows\.mjs/)
    await output.detach()
    assert.deepEqual(normalized(await run('show-hooks')), original)
    // Switching after detach must not resurrect callbacks.
    const window = await run('display-message', '-p', '#{window_id}')
    await run('new-window')
    await run('select-window', '-t', window)
    await delay(700)
    assert.deepEqual(normalized(await run('show-hooks')), original)
  })
})

test('Windows updates publish only changed cells in one batch without forced refresh and keep shell formatters asynchronous', { skip: !windows, timeout: 90000 }, async t => {
  for (const scenario of ['steady', 'shell', 'bare-alias', 'separator']) {
    await withPsmuxServer('vargus-windows-diff-test-', async ({ dir, socket, run, onCleanup }) => {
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
      const counted = new CountedOutput(socket, pane, join(dir, 'state'))
      onCleanup(() => counted.detach())
      if (scenario === 'steady') {
        await run('set-option', 'status-right', 'RIGHT CONSTANT')
        await counted.attach()
        let now = Date.now()
        const clock = t.mock.method(Date, 'now', () => now)
        try {
          await counted.update('UNCHANGED HEADER')
          const before = counted.mutations, refreshes = counted.refreshes
          await counted.update('UNCHANGED HEADER')
          assert.equal(counted.mutations, before, JSON.stringify(counted.mutationArgs.slice(before)))
          assert.equal(counted.refreshes, refreshes)
          now += 1000
          await counted.update('UNCHANGED HEADER')
          assert.equal(counted.mutations, before + 1, 'renew only the deadline across a Unix-second boundary')
          assert.deepEqual(counted.mutationArgs[before], ['set-option', '-p', '-t', `${session}:${pane}`, '@vargus_header_deadline', String(Math.ceil((now + REFRESH_GRACE_MS) / 1000))])
          assert.equal(counted.refreshes, refreshes)
          await counted.update('CHANGED HEADER')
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
        await counted.attach()
        await counted.update('HEADER WITH SLOW ORIGINAL FORMATTER')
        assert.equal(await run('show-options', '-v', 'status-left'), '[#S] ')
        assert.equal(await run('show-options', '-v', option), configured)
        const ownedWindow = await run('display-message', '-p', '#{window_id}')
        await run('new-window', '-n', 'ASYNC PLAIN')
        await waitForStatus(run, 'on')
        await run('select-window', '-t', ownedWindow)
        await waitForStatus(run, '2')
        assert.equal(await run('show-options', '-v', option), configured)
        // A later edit gets the same safe fallback before template evaluation.
        await counted.detach()
        await run('set-option', '-g', option, 'PLAIN')
        await counted.attach(); await counted.update('TOP HEADER')
        await run('set-option', '-g', option, configured)
        await counted.update('HEADER AFTER CONFIGURATION CHANGE')
        assert.equal(await run('show-options', '-v', 'status-left'), '[#S] ')
      }
    })
  }
})

test('Windows preserves expanded-empty custom slots and retries a partially assigned owned slot', { skip: !windows, timeout: 40000 }, async () => {
  for (const scenario of ['custom', 'partial']) {
    await withPsmuxServer('vargus-windows-slot-test-', async ({ dir, socket, run, onCleanup }) => {
      await run('new-session', '-d', '-s', 'test')
      const pane = await run('display-message', '-p', '#{pane_id}')
      if (scenario === 'custom') {
        await run('set-option', 'status-format[1]', '#{@future}')
        await run('set-option', '@future', 'POSITIVE CONTROL')
        assert.equal(JSON.parse(await run('dump-state')).status_format[1], 'POSITIVE CONTROL')
        await run('set-option', '@future', '')
        const output = new TmuxOutput(socket, pane, join(dir, 'state'))
        onCleanup(() => output.detach())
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
        const output = new TmuxOutput(socket, pane, join(dir, 'state'))
        onCleanup(() => output.detach())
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
    })
  }
})

test('Windows window-local bar formats and styles retain native rendering before attachment and after later edits', { skip: !windows, timeout: 30000 }, async t => {
  let now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now)
  try {
    await withPsmuxServer('vargus-windows-local-test-', async ({ dir, socket, run, onCleanup }) => {
      await run('new-session', '-d', '-s', 'test', '-n', 'LOCAL WINDOW')
      const pane = await run('display-message', '-p', '#{pane_id}')
      const window = await run('display-message', '-p', '#{window_id}')
      await run('set-window-option', '-t', window, 'automatic-rename', 'off')
      const left = await run('show-options', '-v', 'status-left')
      await run('set-window-option', '-t', window, 'window-status-current-format', 'CUSTOM LOCAL #W')
      const output = new TmuxOutput(socket, pane, join(dir, 'state'))
      onCleanup(() => output.detach())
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
      now += 10_000
      await output.update('LATER APPENDED HEADER')
      assert.equal(await run('show-options', '-v', 'status-left'), left)
      frame = JSON.parse(await run('dump-state'))
      assert.match(frame.windows[0].tab_text, /LATER LOCAL LOCAL WINDOW/)
      assert.equal(frame.windows[0].wsc_style, 'fg=red,bold')
      assert.match(frame.status_format[1], /LATER APPENDED HEADER/)
      await output.detach()
      assert.equal(await run('show-options', '-v', 'status'), 'on')
    })
  } finally {
    clock.mock.restore()
  }
})

async function withIsolatedPsmuxProfile(prefix: string, fn: (ctx: {
  dir: string
  home: string
  tmp: string
  run: (...args: string[]) => Promise<string>
  onCleanup: (action: () => Promise<void>) => void
}) => Promise<void>): Promise<void> {
  await withIsolatedWindowsProfile(prefix, async ({ dir, home, tmp, onCleanup }) => {
    const run = async (...args: string[]) => (await exec('tmux', args, { windowsHide: true, timeout: 10000 })).stdout.replace(/\r?\n$/, '')
    onCleanup(async () => {
      for (const session of ['alpha', 'beta']) await run('kill-session', '-t', session).catch(() => {})
      await run('kill-server').catch(() => {})
    })
    await fn({ dir, home, tmp, run, onCleanup })
  })
}

test('Windows multi-session psmux isolates status bars, hooks, snapshots and send-keys across concurrent sessions', { skip: !windows, timeout: 60000 }, async () => {
  await withIsolatedPsmuxProfile('vargus-windows-multi-test-', async ({ dir, run, onCleanup }) => {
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
      const alphaOut = new TmuxOutput(sock, '%1', stateRoot, alphaSid)
      const betaOut = new TmuxOutput(sock, '%1', stateRoot, betaSid)
      onCleanup(() => alphaOut.detach())
      onCleanup(() => betaOut.detach())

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
      assert.doesNotMatch(await run('-S', sock, 'show-hooks', '-t', betaSid), /@vargus_native_hooks|select-rows\.mjs/)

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
      assert.doesNotMatch(await run('-S', sock, 'show-hooks', '-t', alphaSid), /@vargus_native_hooks|select-rows\.mjs/)
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status'), '2')
      assert.match(JSON.parse(await run('-S', sock, 'dump-state', '-t', betaSid)).status_left, /BETA ONLY HEADER/)

      await betaOut.detach()
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status'), 'on')
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status-left'), '[#S] ')
      assert.doesNotMatch(await run('-S', sock, 'show-hooks', '-t', betaSid), /@vargus_native_hooks|select-rows\.mjs/)
  })
})

test('Windows vargus tmux-reset resolves canonical socket and session inside a default psmux pane without disturbing another session', { skip: !windows, timeout: 60000 }, async () => {
  await withIsolatedPsmuxProfile('vargus-windows-reset-test-', async ({ dir, run, onCleanup }) => {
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
      const betaOut = new TmuxOutput(sock, '%1', undefined, betaSid)
      onCleanup(() => betaOut.detach())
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
      assert.doesNotMatch(await run('-S', sock, 'show-hooks', '-t', alphaSid), /@vargus_native_hooks|select-rows\.mjs/)
      assert.equal(await run('-S', sock, 'show-options', '-v', '-t', betaSid, 'status'), '2', 'resetting alpha must not disturb beta')
      assert.match(JSON.parse(await run('-S', sock, 'dump-state', '-t', betaSid)).status_left, /LIVE BETA/)
  })
})

test('Windows psmux preserves quoted pane-local options across attach/detach and leaves no inherited options on a second scalar owner', { skip: !windows, timeout: 40000 }, async () => {
  await withPsmuxServer('vargus-windows-pane-opts-test-', async ({ dir, socket, run, onCleanup }) => {
    await run('new-session', '-d', '-s', 'opts', '-x', '120', '-y', '30')
    const sid = await run('display-message', '-p', '#{session_id}')
    const pane1 = await run('display-message', '-p', '#{pane_id}')
    const pane2 = await run('split-window', '-h', '-P', '-F', '#{pane_id}')
    const target1 = `${sid}:${pane1}`
    const target2 = `${sid}:${pane2}`
    const priorLine = 'PRIOR "quoted" LINE'
    const priorHeader = 'PRIOR "quoted" HEADER'
    await run('set-option', '-p', '-t', target1, '@vargus_line', priorLine)
    await run('set-option', '-p', '-t', target1, '@vargus_header', priorHeader)

    const stateRoot = join(dir, 'state')
    const first = new TmuxOutput(socket, pane1, stateRoot, sid)
    const second = new TmuxOutput(socket, pane2, stateRoot, sid)
    onCleanup(() => second.detach())
    onCleanup(() => first.detach())

    await first.attach()
    await first.update('OWNER 1')
    // Confirm psmux 3.4.0 show-options -p returns only pane-local options (not session-inherited ones).
    assert.equal(await run('show-options', '-p', '-t', target2), '')
    assert.match(await run('show-options', '-v', '-t', sid, '@vargus_line'), /#\[fg=#[0-9a-f]{6}\]$/)

    await second.attach()
    await second.update('OWNER 2')
    await second.detach()
    assert.equal(await run('show-options', '-p', '-t', target2), '', 'detaching owner 2 must not leave stale inherited options on pane 2')

    await first.detach()
    assert.equal(await run('show-options', '-p', '-v', '-t', target1, '@vargus_line'), priorLine)
    assert.equal(await run('show-options', '-p', '-v', '-t', target1, '@vargus_header'), priorHeader)
    assert.equal(await run('show-options', '-p', '-t', target2), '')
  })
})

test('Windows in-server hooks round-trip empty/tricky status-left values and PaneInput marks inactive windows without blanking headers', { skip: !windows, timeout: 45000 }, async () => {
  await withPsmuxServer('vargus-windows-inactive-test-', async ({ dir, socket, run, onCleanup }) => {
    await run('new-session', '-d', '-s', 'test', '-n', 'OWNED', '-x', '120', '-y', '30')
    const sid = await run('display-message', '-p', '#{session_id}')
    const pane = await run('display-message', '-p', '#{pane_id}')
    const ownedWin = await run('display-message', '-p', '#{window_id}')
    const plainWin = await run('new-window', '-d', '-P', '-F', '#{window_id}', '-n', 'PLAIN')
    const input = new PaneInput({ socket, pane, session: sid, command: 'pwsh' })

    for (const originalLeft of ['', `#[fg=red]LEFT,a}b {c} '#S' "dbl" ; %H:%M \\`]) {
      await run('select-window', '-t', ownedWin)
      await run('set-option', 'status-left', originalLeft)
      const output = new TmuxOutput(socket, pane, join(dir, 'state'), sid)
      onCleanup(() => output.detach())
      await output.attach()
      await output.update('LIVE CODEX HEADER')

      const activeSnap = await input.snapshot()
      assert.equal(activeSnap.inactive, undefined)
      const headerBefore = await run('show-options', '-p', '-v', '-t', `${sid}:${pane}`, '@vargus_header')
      assert.match(headerBefore, /LIVE CODEX HEADER/)

      // Switch to plain window: in-server hook shrinks immediately and restores raw status-left verbatim.
      await run('select-window', '-t', plainWin)
      assert.equal(await run('show-options', '-v', 'status'), 'on')
      assert.equal(await run('show-options', '-v', 'status-left'), originalLeft)
      assert.equal(JSON.parse(await run('dump-state')).status_lines, 1)

      // PaneInput reports inactive: true, and reconcile() preserves the inactive pane's @vargus_header.
      const inactiveSnap = await input.snapshot()
      assert.equal(inactiveSnap.inactive, true)
      await output.reconcile()
      assert.equal(await run('show-options', '-p', '-v', '-t', `${sid}:${pane}`, '@vargus_header'), headerBefore)

      // Switching back restores 2 rows and reveals the intact @vargus_header immediately.
      await run('select-window', '-t', ownedWin)
      assert.equal(await run('show-options', '-v', 'status'), '2')
      assert.match(JSON.parse(await run('dump-state')).status_left, /LIVE CODEX HEADER/)

      await output.detach()
      assert.equal(await run('show-options', '-v', 'status'), 'on')
      assert.equal(await run('show-options', '-v', 'status-left'), originalLeft)
      assert.doesNotMatch(await run('show-hooks'), /@vargus_native_hooks|select-rows\.mjs/)
      const afterOptions = await run('show-options')
      for (const marker of ['@vargus_native_hooks', '@vargus_native_height', '@vargus_applied_header', '@vargus_native_llen', '@vargus_native_rlen']) {
        assert.doesNotMatch(afterOptions, new RegExp(`^${marker} `, 'm'))
        assert.equal(await run('show-options', '-v', marker), '')
      }
    }
  })
})
