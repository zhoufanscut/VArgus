import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TmuxOutput } from '../../../src/outputs/tmux/client.ts'
import { PaneInput } from '../../../src/outputs/tmux/input.ts'
import { nativeFixtureEnv, removeNativeFixture } from '../../native-fixture.mts'

const exec = promisify(execFile)
async function rig() {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-tmux-test-'))
  const socket = join(dir, 'server')
  const run = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args], {
    env: nativeFixtureEnv(dir, { TMUX: '' }),
  })).stdout.replace(/\n$/, '')
  await run('-f', '/dev/null', 'new-session', '-d', '-s', 'test', '-x', '157', '-y', '50', 'sleep 120')
  const pane = await run('display-message', '-p', '#{pane_id}')
  return { dir, socket, run, pane, root: join(dir, 'state'), async close() {
    await run('kill-server')
    await removeNativeFixture(dir)
  } }
}

test('real tmux: preserve existing rows, select active-pane content, restore only after the last owner', { timeout: 15000 }, async () => {
  const r = await rig()
  const first = new TmuxOutput(r.socket, r.pane, r.root)
  let second: TmuxOutput | undefined
  try {
    await r.run('set-option', '-g', 'status', '2')
    await r.run('set-option', '-g', 'status-format[0]', 'original #{session_name}')
    await r.run('set-option', '-g', 'status-format[1]', 'second original row')
    const before = await r.run('show-options', '-t', 'test')
    await first.attach()
    assert.equal(await r.run('show-options', '-v', '-t', 'test', 'status'), '3')
    assert.equal(await r.run('display-message', '-p', '-t', r.pane, '#{E:status-format[1]}'), 'original test')
    assert.equal(await r.run('display-message', '-p', '-t', r.pane, '#{E:status-format[2]}'), 'second original row')
    const other = await r.run('split-window', '-h', '-P', '-F', '#{pane_id}', '-t', r.pane, 'sleep 120')
    second = new TmuxOutput(r.socket, other, r.root)
    await second.attach()
    await first.update('first session')
    await second.update('second session')
    await r.run('select-pane', '-t', r.pane)
    assert.match(await r.run('display-message', '-p', '#{@vargus_line}'), /first session/)
    await r.run('select-pane', '-t', other)
    assert.match(await r.run('display-message', '-p', '#{@vargus_line}'), /second session/)
    await first.detach()
    assert.equal(await r.run('show-options', '-v', '-t', 'test', 'status'), '3')
    await second.detach()
    assert.equal(await r.run('show-options', '-t', 'test'), before)
  } finally { await first.detach(); await second?.detach(); await r.close() }
})

test('real tmux expands a stalled pane’s row at redraw and clears it on the next identical update', async () => {
  const r = await rig()
  const output = new TmuxOutput(r.socket, r.pane, r.root)
  const row = () => r.run('display-message', '-p', '-t', r.pane, '#{E:status-format[0]}')
  try {
    await r.run('set-option', 'status-interval', '0')
    await output.attach()
    await output.update('sol | ctx:7% | token:3.2k')
    assert.doesNotMatch(await row(), /⌛stale/)
    await r.run('set-option', '-p', '-t', r.pane, '@vargus_deadline', '1')
    assert.match(await row(), /sol \| ctx:7% \| token:3.2k \| ⌛stale/)
    await new Promise(done => setTimeout(done, 1100))
    await output.update('sol | ctx:7% | token:3.2k')
    assert.doesNotMatch(await row(), /⌛stale/)
    assert.equal(await r.run('show-options', '-v', 'status-interval'), '0')
  } finally { await output.detach(); await r.close() }
})

test('real tmux: a user edit made while the row is active survives shutdown', { timeout: 15000 }, async () => {
  const r = await rig()
  const output = new TmuxOutput(r.socket, r.pane, r.root)
  try {
    await output.attach()
    await r.run('set-option', '-t', 'test', 'status-format[0]', 'my newer bar')
    await output.detach()
    assert.equal(await r.run('show-options', '-v', '-t', 'test', 'status-format[0]'), 'my newer bar')
  } finally { await output.detach(); await r.close() }
})

test('real tmux: maximum row count is rejected without changing session options', { timeout: 15000 }, async () => {
  const r = await rig()
  const output = new TmuxOutput(r.socket, r.pane, r.root)
  try {
    await r.run('set-option', '-t', 'test', 'status', '5')
    const before = await r.run('show-options', '-t', 'test')
    await assert.rejects(output.attach(), /maximum status rows/)
    assert.equal(await r.run('show-options', '-t', 'test'), before)
  } finally { await output.detach(); await r.close() }
})

test('real tmux: reset refuses a live owner and restores an abandoned row after its owner exits', { timeout: 15000 }, async () => {
  const r = await rig()
  const output = new TmuxOutput(r.socket, r.pane, r.root)
  try {
    const before = await r.run('show-options', '-t', 'test')
    await output.attach()
    await assert.rejects(new TmuxOutput(r.socket, r.pane, r.root).reset(), /still running/)
    await output.detach()
    const module = new URL('../../../src/outputs/tmux/client.ts', import.meta.url).href
    const code = `import { TmuxOutput } from ${JSON.stringify(module)};
      const o = new TmuxOutput(${JSON.stringify(r.socket)}, ${JSON.stringify(r.pane)}, ${JSON.stringify(r.root)});
      await o.attach(); await o.update('abandoned row');`
    await exec(process.execPath, ['--input-type=module', '-e', code])
    assert.equal(await r.run('show-options', '-v', '-t', 'test', 'status'), '2')
    await new TmuxOutput(r.socket, r.pane, r.root).reset()
    assert.equal(await r.run('show-options', '-t', 'test'), before)
  } finally { await output.detach(); await r.close() }
})

test('real tmux: clear an abandoned row before the helper PID is reaped', { skip: process.platform !== 'linux', timeout: 15000 }, async () => {
  const r = await rig()
  const module = new URL('../../../src/outputs/tmux/client.ts', import.meta.url).href
  const code = `import { TmuxOutput } from ${JSON.stringify(module)};
    const output = new TmuxOutput(${JSON.stringify(r.socket)}, ${JSON.stringify(r.pane)}, ${JSON.stringify(r.root)});
    await output.attach(); await output.update('exited helper reading');`
  const parent = spawn('python3', ['-c', `
import os, subprocess, sys
helper = subprocess.Popen(sys.argv[1:])
os.waitid(os.P_PID, helper.pid, os.WEXITED | os.WNOWAIT)
print(helper.pid, flush=True)
sys.stdin.read()
sys.exit(helper.wait())
`, process.execPath, '--input-type=module', '-e', code], { env: nativeFixtureEnv(r.dir, {}) })
  const exit = once(parent, 'exit')
  try {
    const pid = await Promise.race([
      once(parent.stdout, 'data').then(([data]) => Number(String(data).trim())),
      exit.then(([code]) => { throw new Error(`Helper parent exited before reporting the PID (${code})`) }),
    ])
    assert.match(await readFile(`/proc/${pid}/stat`, 'utf8'), /\) Z /)
    assert.equal(await r.run('show-options', '-v', '-t', 'test', 'status'), '2')
    const line = () => r.run('display-message', '-p', '-t', r.pane, '#{@vargus_line}')
    assert.match(await line(), /exited helper reading/)
    await new TmuxOutput(r.socket, r.pane, r.root).cleanupAbandoned()
    assert.equal(await line(), '')
    assert.equal(await r.run('show-options', '-A', '-v', '-t', 'test', 'status'), 'on')
  } finally {
    parent.stdin.end()
    try { assert.equal((await exit)[0], 0) } finally { await r.close() }
  }
})

test('real tmux: explicit local formats and a hidden bar restore byte-for-byte', { timeout: 15000 }, async () => {
  const r = await rig()
  const output = new TmuxOutput(r.socket, r.pane, r.root)
  try {
    await r.run('set-option', '-t', 'test', 'status-format[0]', 'literal $HOME ; #{pane_id} "quoted" \\ path')
    await r.run('set-option', '-t', 'test', 'status', 'off')
    const before = await r.run('show-options', '-t', 'test')
    await output.attach()
    assert.equal(await r.run('show-options', '-v', '-t', 'test', 'status'), 'on')
    await output.detach()
    assert.equal(await r.run('show-options', '-t', 'test'), before)
  } finally { await output.detach(); await r.close() }
})

test('real concurrent processes can start and exit without losing the session lock', { timeout: 45000 }, async () => {
  const r = await rig()
  try {
    const before = await r.run('show-options', '-t', 'test')
    const module = new URL('../../../src/outputs/tmux/client.ts', import.meta.url).href
    for (let batch = 0; batch < 3; batch++) {
      const panes: string[] = []
      for (let i = 0; i < 8; i++) panes.push(await r.run('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'test', 'sleep 120'))
      const results = await Promise.allSettled(panes.map((pane, index) => {
        const code = `import { TmuxOutput } from ${JSON.stringify(module)};
          const o = new TmuxOutput(${JSON.stringify(r.socket)}, ${JSON.stringify(pane)}, ${JSON.stringify(r.root)});
          await o.attach(); await o.update('concurrent owner');
          await new Promise(r => setTimeout(r, ${index * 3})); await o.detach();`
        return exec(process.execPath, ['--input-type=module', '-e', code])
      }))
      for (const result of results) assert.equal(result.status, 'fulfilled', result.status === 'rejected' ? String(result.reason) : '')
      assert.equal(await r.run('show-options', '-t', 'test'), before)
    }
  } finally { await r.close() }
})


test('real tmux: switching windows restores normal height and original bar while other owners remain', { timeout: 15000 }, async () => {
  const r = await rig()
  const first = new TmuxOutput(r.socket, r.pane, r.root)
  let second: TmuxOutput | undefined
  try {
    await r.run('set-option', '-g', 'status-format[0]', 'ORIGINAL #{session_name}, #{window_name}')
    const before = await r.run('show-options', '-t', 'test')
    const hooks = await r.run('show-hooks', '-t', 'test')
    const other = await r.run('new-window', '-d', '-n', 'plain', '-P', '-F', '#{pane_id}', '-t', 'test', 'sleep 120')
    const height = () => r.run('show-options', '-A', '-v', '-t', 'test', 'status')
    const row = () => r.run('display-message', '-p', '-t', 'test', '#{E:status-format[0]}')
    await first.attach(); await first.update('FIRST')
    assert.equal(await height(), '2')
    assert.match(await row(), /FIRST/)
    await r.run('select-window', '-t', other)
    assert.equal(await height(), 'on')
    assert.equal(await row(), 'ORIGINAL test, plain')
    second = new TmuxOutput(r.socket, other, r.root)
    await second.attach(); await second.update('SECOND')
    assert.equal(await height(), '2')
    await second.detach()
    assert.equal(await height(), 'on')
    assert.equal(await row(), 'ORIGINAL test, plain')
    await r.run('select-window', '-t', r.pane)
    assert.equal(await height(), '2')
    assert.match(await row(), /FIRST/)
    await r.run('select-window', '-t', other)
    await first.detach()
    assert.equal(await r.run('show-options', '-t', 'test'), before)
    assert.equal(await r.run('show-hooks', '-t', 'test'), hooks)
  } finally { await first.detach(); await second?.detach(); await r.close() }
})


test('real tmux: preserve user hooks and custom heights across window switches', { timeout: 15000 }, async () => {
  for (const local of [false, true]) for (const status of ['off', '2']) {
    const r = await rig()
    const output = new TmuxOutput(r.socket, r.pane, r.root)
    try {
      const scope = local ? ['-t', 'test'] : ['-g']
      await r.run('set-hook', ...scope, 'session-window-changed[42]', 'set-option -t test @visited YES ; set-option -t test @second "two words"')
      await r.run('set-option', '-t', 'test', 'status', status)
      await r.run('set-option', '-t', 'test', 'status-format[0]', 'FIRST, #{session_name}')
      await r.run('set-option', '-t', 'test', 'status-format[1]', 'SECOND')
      const hooks = await r.run('show-hooks', ...scope)
      const before = await r.run('show-options', '-t', 'test', 'status-format')
      const other = await r.run('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'test', 'sleep 120')
      await output.attach(); await output.update('VARGUS')
      await r.run('select-window', '-t', other)
      assert.equal(await r.run('show-options', '-v', '-t', 'test', 'status'), status)
      assert.equal(await r.run('show-options', '-v', '-t', 'test', '@visited'), 'YES')
      assert.equal(await r.run('show-options', '-v', '-t', 'test', '@second'), 'two words')
      if (status !== 'off') assert.equal(await r.run('display-message', '-p', '-t', 'test', '#{E:status-format[0]}'), 'FIRST, test')
      await r.run('select-window', '-t', r.pane)
      assert.equal(await r.run('show-options', '-v', '-t', 'test', 'status'), status === 'off' ? 'on' : '3')
      await output.detach()
      assert.equal(await r.run('show-options', '-t', 'test', 'status-format'), before)
      assert.equal(await r.run('show-hooks', ...scope), hooks)
    } finally { await output.detach(); await r.close() }
  }
})


test('real tmux: an explicitly empty local hook stays disabled during attachment and after cleanup', { timeout: 15000 }, async () => {
  const r = await rig()
  const output = new TmuxOutput(r.socket, r.pane, r.root)
  try {
    const events = ['session-window-changed']
    for (const event of events) {
      await r.run('set-option', '-t', 'test', '@' + event, 'not-run')
      await r.run('set-hook', '-g', event, `set-option -t test @${event} ran`)
      await r.run('set-hook', '-t', 'test', event, '')
    }
    const before = await r.run('show-hooks', '-t', 'test')
    const other = await r.run('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'test', 'sleep 120')
    await output.attach(); await output.update('FIRST')
    await r.run('select-window', '-t', other)
    for (const event of events) assert.equal(await r.run('show-options', '-v', '-t', 'test', '@' + event), 'not-run', event)
    await output.detach()
    assert.equal(await r.run('show-hooks', '-t', 'test'), before)
    for (const event of events) await r.run('set-hook', '-u', '-t', 'test', event)
    await r.run('select-window', '-t', r.pane)
    for (const event of events) assert.equal(await r.run('show-options', '-v', '-t', 'test', '@' + event), 'ran')
  } finally { await output.detach(); await r.close() }
})

test('real tmux: PaneInput.snapshot includes windowWidth on POSIX including splits', { timeout: 15000 }, async () => {
  const r = await rig()
  try {
    const input = new PaneInput({ socket: r.socket, pane: r.pane })
    const initial = await input.snapshot()
    assert.equal(initial.windowWidth, 157)
    await r.run('split-window', '-h', '-t', r.pane, 'sleep 120')
    await r.run('resize-window', '-t', 'test', '-x', '110', '-y', '40')
    const resized = await input.snapshot()
    assert.equal(resized.windowWidth, 110)
    assert.ok(resized.width < 110)
  } finally { await r.close() }
})

class RecordedTmuxOutput extends TmuxOutput {
  readonly commands: string[][] = []
  override command(...args: string[]): Promise<string> {
    this.commands.push(args)
    return super.command(...args)
  }
}

async function attachControlClient(r: Awaited<ReturnType<typeof rig>>) {
  const client = spawn('tmux', ['-S', r.socket, '-C', 'attach-session', '-t', 'test'], {
    env: nativeFixtureEnv(r.dir, { TMUX: '' }),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const exit = once(client, 'exit')
  let buf = ''
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      client.stdout.off('data', onData)
      client.off('exit', onExit)
    }
    const timer = setTimeout(() => {
      cleanup()
      client.kill('SIGTERM')
      reject(new Error(`Timed out waiting for tmux control client: ${buf}`))
    }, 5000)
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      if (buf.includes('%session-changed') || buf.includes('%begin')) {
        cleanup()
        resolve()
      }
    }
    const onExit = (code: number | null) => {
      cleanup()
      reject(new Error(`tmux control client exited early (${code}): ${buf}`))
    }
    client.stdout.on('data', onData)
    client.on('exit', onExit)
  })
  return {
    async close() {
      if (client.exitCode === null && client.signalCode === null) {
        client.stdin.end()
        client.kill('SIGTERM')
        await exit
      }
    },
  }
}

test('real tmux: batched update refreshes attached clients on both changed and unchanged rows', { timeout: 15000 }, async t => {
  const r = await rig()
  const output = new RecordedTmuxOutput(r.socket, r.pane, r.root)
  const clients: Array<{ close: () => Promise<void> }> = []
  const nowMock = t.mock.method(Date, 'now', () => 1_700_000_000_000)
  try {
    await output.attach()

    output.commands.length = 0
    await output.update('row one', 100)
    assert.equal(output.commands.length, 1)
    assert.ok(output.commands[0]!.includes('set-option'))
    assert.ok(output.commands[0]!.includes('list-clients'))

    output.commands.length = 0
    await output.update('row one', 100)
    assert.equal(output.commands.length, 1)
    assert.equal(output.commands[0]![0], 'list-clients')
    assert.ok(!output.commands[0]!.includes('set-option'))

    clients.push(await attachControlClient(r))

    output.commands.length = 0
    await output.update('row two', 100)
    assert.equal(output.commands.length, 2)
    assert.equal(output.commands[0]![0], 'set-option')
    const sepIndex = output.commands[0]!.lastIndexOf(';')
    assert.ok(sepIndex > 0)
    assert.equal(output.commands[0]![sepIndex + 1], 'list-clients')
    assert.equal(output.commands[1]![0], 'refresh-client')
    assert.ok(output.commands[1]!.includes('-S'))
    assert.match(await r.run('display-message', '-p', '-t', r.pane, '#{@vargus_line}'), /row two/)

    output.commands.length = 0
    await output.update('row two', 100)
    assert.equal(output.commands.length, 2)
    assert.equal(output.commands[0]![0], 'list-clients')
    assert.ok(!output.commands[0]!.includes('set-option'))
    assert.equal(output.commands[1]![0], 'refresh-client')
    assert.ok(output.commands[1]!.includes('-S'))

    clients.push(await attachControlClient(r))
    output.commands.length = 0
    await output.update('row two', 100)
    assert.equal(output.commands.length, 2)
    assert.equal(output.commands[0]![0], 'list-clients')
    assert.equal(output.commands[1]!.filter(arg => arg === 'refresh-client').length, 2)
  } finally {
    nowMock.mock.restore()
    for (const client of clients) await client.close().catch(() => {})
    await output.detach()
    await r.close()
  }
})

test('real tmux: attach lists pane-local options once and restores empty, quoted, multiline, and inherited overrides', { timeout: 15000 }, async () => {
  // Sub-case A: clean pane with global/session/window inherited options does zero show-options -p -v calls.
  {
    const r = await rig()
    const output = new RecordedTmuxOutput(r.socket, r.pane, r.root)
    try {
      await r.run('set-option', '-g', '@vargus_line', 'global-line')
      await r.run('set-option', '-t', 'test', '@vargus_clock', 'session-clock')
      await r.run('set-option', '-w', '-t', r.pane, '@vargus_stale', 'window-stale')

      await output.attach()
      const listCalls = output.commands.filter(args => args[0] === 'show-options' && args.includes('-p') && !args.includes('-v'))
      const valueCalls = output.commands.filter(args => args[0] === 'show-options' && args.includes('-p') && args.includes('-v'))
      assert.equal(listCalls.length, 1)
      assert.deepEqual(
        listCalls[0]!.join(' ').split(' ; '),
        ['@vargus_line', '@vargus_clock', '@vargus_deadline', '@vargus_header_deadline', '@vargus_stale']
          .map(name => `show-options -p -q -t ${r.pane} ${name}`),
      )
      assert.equal(valueCalls.length, 0)
      assert.equal(output.commands.length, 17)

      await output.update('active', 100)
      await output.detach()

      assert.equal(await r.run('show-options', '-p', '-t', r.pane), '')
      assert.equal(await r.run('show-options', '-g', '-v', '@vargus_line'), 'global-line')
      assert.equal(await r.run('show-options', '-v', '-t', 'test', '@vargus_clock'), 'session-clock')
      assert.equal(await r.run('show-options', '-w', '-v', '-t', r.pane, '@vargus_stale'), 'window-stale')
    } finally {
      await output.detach()
      await r.close()
    }
  }

  // Sub-case B: pane-local empty, quoted, and multiline overrides restore exact values without touching inherited ones.
  {
    const r = await rig()
    const output = new RecordedTmuxOutput(r.socket, r.pane, r.root)
    const quoted = 'a "b" \'c\' \\ $HOME ; end'
    const multiline = 'line1\n@vargus_deadline spoof\nline3'
    const otherMulti = 'x\n@vargus_header_deadline fake'
    try {
      await r.run('set-option', '-t', 'test', '@vargus_header_deadline', 'inherited-header')
      await r.run('set-option', '-p', '-t', r.pane, '@vargus_line', '')
      await r.run('set-option', '-p', '-t', r.pane, '@vargus_clock', quoted)
      await r.run('set-option', '-p', '-t', r.pane, '@vargus_stale', multiline)
      await r.run('set-option', '-p', '-t', r.pane, '@other_multi', otherMulti)

      await output.attach()
      const listCalls = output.commands.filter(args => args[0] === 'show-options' && args.includes('-p') && !args.includes('-v'))
      const valueCalls = output.commands.filter(args => args[0] === 'show-options' && args.includes('-p') && args.includes('-v'))
      assert.equal(listCalls.length, 1)
      assert.deepEqual(
        listCalls[0]!.join(' ').split(' ; '),
        ['@vargus_line', '@vargus_clock', '@vargus_deadline', '@vargus_header_deadline', '@vargus_stale']
          .map(name => `show-options -p -q -t ${r.pane} ${name}`),
      )
      assert.deepEqual(valueCalls.map(args => args.at(-1)).sort(), ['@vargus_clock', '@vargus_line', '@vargus_stale'])

      await output.update('active', 100)
      await output.detach()

      assert.ok((await r.run('show-options', '-p', '-t', r.pane)).split('\n').some(line => line.startsWith('@vargus_line ')))
      assert.equal(await r.run('show-options', '-p', '-v', '-t', r.pane, '@vargus_line'), '')
      assert.equal(await r.run('show-options', '-p', '-v', '-t', r.pane, '@vargus_clock'), quoted)
      assert.equal(await r.run('show-options', '-p', '-v', '-t', r.pane, '@vargus_stale'), multiline)
      assert.equal(await r.run('show-options', '-p', '-v', '-t', r.pane, '@other_multi'), otherMulti)
      await assert.rejects(r.run('show-options', '-p', '-v', '-t', r.pane, '@vargus_deadline'))
      await assert.rejects(r.run('show-options', '-p', '-v', '-t', r.pane, '@vargus_header_deadline'))
      assert.equal(await r.run('show-options', '-v', '-t', 'test', '@vargus_header_deadline'), 'inherited-header')
    } finally {
      await output.detach()
      await r.close()
    }
  }
})

test('real tmux: batched update ignores after-set-option hook output for detached and attached clients', { timeout: 15000 }, async t => {
  const r = await rig()
  const output = new RecordedTmuxOutput(r.socket, r.pane, r.root)
  const clients: Array<{ close: () => Promise<void> }> = []
  const nowMock = t.mock.method(Date, 'now', () => 1_700_000_000_000)
  try {
    await output.attach()
    await r.run('set-hook', '-g', 'after-set-option', 'display-message -p fixture-option-changed')

    output.commands.length = 0
    await output.update('row one', 100)
    assert.equal(output.commands.length, 1)
    assert.equal(output.commands[0]![0], 'set-option')
    const sepDetached = output.commands[0]!.lastIndexOf(';')
    assert.ok(sepDetached > 0)
    assert.equal(output.commands[0]![sepDetached + 1], 'list-clients')
    const fmtDetached = output.commands[0]!.at(-1)!
    assert.ok(fmtDetached.endsWith('#{client_name}') && fmtDetached.length > '#{client_name}'.length)
    assert.match(await r.run('display-message', '-p', '-t', r.pane, '#{@vargus_line}'), /row one/)

    output.commands.length = 0
    await output.update('row one', 100)
    assert.equal(output.commands.length, 1)
    assert.equal(output.commands[0]![0], 'list-clients')
    assert.ok(!output.commands[0]!.includes('set-option'))

    clients.push(await attachControlClient(r))

    output.commands.length = 0
    await output.update('row two', 100)
    assert.equal(output.commands.length, 2)
    assert.equal(output.commands[0]![0], 'set-option')
    const sepAttached = output.commands[0]!.lastIndexOf(';')
    assert.ok(sepAttached > 0)
    assert.equal(output.commands[0]![sepAttached + 1], 'list-clients')
    assert.equal(output.commands[1]![0], 'refresh-client')
    assert.ok(output.commands[1]!.includes('-S'))
    assert.ok(!output.commands[1]!.includes('fixture-option-changed'))
    assert.match(await r.run('display-message', '-p', '-t', r.pane, '#{@vargus_line}'), /row two/)

    output.commands.length = 0
    await output.update('row two', 100)
    assert.equal(output.commands.length, 2)
    assert.equal(output.commands[0]![0], 'list-clients')
    assert.ok(!output.commands[0]!.includes('set-option'))
    assert.equal(output.commands[1]![0], 'refresh-client')
    assert.ok(output.commands[1]!.includes('-S'))
    assert.ok(!output.commands[1]!.includes('fixture-option-changed'))
  } finally {
    nowMock.mock.restore()
    for (const client of clients) await client.close().catch(() => {})
    await output.detach()
    await r.close()
  }
})

test('real tmux: attach ignores >1 MiB unrelated pane option and leaves layout untouched on snapshot or post-layout failure', { timeout: 15000 }, async () => {
  // Sub-case A: >1 MiB unrelated pane-local option attaches in 17 invocations and restores cleanly.
  {
    const r = await rig()
    const output = new RecordedTmuxOutput(r.socket, r.pane, r.root)
    try {
      const chunk = 'x'.repeat(12000)
      for (let i = 0; i < 90; i++) {
        await r.run('set-option', '-ap', '-t', r.pane, '@huge_unrelated', chunk)
      }
      const before = await r.run('show-options', '-t', 'test')
      assert.equal(await r.run('show-options', '-A', '-v', '-t', 'test', 'status'), 'on')

      await output.attach()
      const listCalls = output.commands.filter(args => args[0] === 'show-options' && args.includes('-p') && !args.includes('-v'))
      const valueCalls = output.commands.filter(args => args[0] === 'show-options' && args.includes('-p') && args.includes('-v'))
      assert.equal(listCalls.length, 1)
      assert.equal(valueCalls.length, 0)
      assert.equal(output.commands.length, 17)
      assert.equal(await r.run('show-options', '-A', '-v', '-t', 'test', 'status'), '2')

      await output.update('active', 100)
      assert.match(await r.run('display-message', '-p', '-t', r.pane, '#{@vargus_line}'), /active/)
      await output.detach()

      assert.equal(await r.run('show-options', '-A', '-v', '-t', 'test', 'status'), 'on')
      assert.equal(await r.run('show-options', '-t', 'test'), before)
      const hugeValue = (await exec('tmux', ['-S', r.socket, 'show-options', '-p', '-v', '-t', r.pane, '@huge_unrelated'], {
        env: nativeFixtureEnv(r.dir, { TMUX: '' }),
        maxBuffer: 2 * 1024 * 1024,
      })).stdout.replace(/\n$/, '')
      assert.equal(hugeValue.length, 90 * 12000)
    } finally {
      await output.detach()
      await r.close()
    }
  }

  // Sub-case B: snapshot failure leaves layout untouched; post-layout failure restores layout.
  {
    const r = await rig()
    class SnapshotFailOutput extends TmuxOutput {
      override command(...args: string[]): Promise<string> {
        if (args[0] === 'show-options' && args.includes('-p') && args.includes('-q')) {
          return Promise.reject(new Error('CONTROLLED SNAPSHOT FAILURE'))
        }
        return super.command(...args)
      }
    }
    class OwnerFailOutput extends TmuxOutput {
      override command(...args: string[]): Promise<string> {
        if (args[0] === 'set-option' && args.includes('@vargus_owner')) {
          return Promise.reject(new Error('CONTROLLED OWNER FAILURE'))
        }
        return super.command(...args)
      }
    }
    try {
      const before = await r.run('show-options', '-t', 'test')
      await assert.rejects(new SnapshotFailOutput(r.socket, r.pane, r.root).attach(), /CONTROLLED SNAPSHOT FAILURE/)
      assert.equal(await r.run('show-options', '-A', '-v', '-t', 'test', 'status'), 'on')
      assert.equal(await r.run('show-options', '-t', 'test'), before)

      await assert.rejects(new OwnerFailOutput(r.socket, r.pane, r.root).attach(), /CONTROLLED OWNER FAILURE/)
      assert.equal(await r.run('show-options', '-A', '-v', '-t', 'test', 'status'), 'on')
      assert.equal(await r.run('show-options', '-t', 'test'), before)

      const clean = new TmuxOutput(r.socket, r.pane, r.root)
      await clean.attach()
      await clean.update('recovered', 100)
      await clean.detach()
      assert.equal(await r.run('show-options', '-t', 'test'), before)
    } finally {
      await r.close()
    }
  }
})

test('real tmux: failed attach in a second window reconciles its status height while preserving the first owner', { timeout: 15000 }, async () => {
  const r = await rig()
  const first = new TmuxOutput(r.socket, r.pane, r.root)
  let second: TmuxOutput | undefined
  try {
    await first.attach()
    await first.update('WINDOW_A_ROW', 100)
    const ownerA = await r.run('show-options', '-p', '-v', '-t', r.pane, '@vargus_owner')

    const paneB = await r.run('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'test', 'sleep 120')
    await r.run('select-window', '-t', paneB)
    assert.equal(await r.run('show-options', '-A', '-v', '-t', 'test', 'status'), 'on')

    await r.run('set-hook', '-g', 'after-set-option',
      'if-shell -F "#{==:#{status},2}" "set-hook -gu after-set-option ; select-pane -t %999"')

    second = new TmuxOutput(r.socket, paneB, r.root)
    await assert.rejects(second.attach(), /can't find pane: %999/)

    assert.equal(await r.run('show-options', '-A', '-v', '-t', 'test', 'status'), 'on')
    await assert.rejects(r.run('show-options', '-p', '-v', '-t', paneB, '@vargus_owner'))
    assert.equal(await r.run('show-options', '-p', '-v', '-t', r.pane, '@vargus_owner'), ownerA)
    assert.match(await r.run('display-message', '-p', '-t', r.pane, '#{@vargus_line}'), /WINDOW_A_ROW/)

    await r.run('select-window', '-t', r.pane)
    assert.equal(await r.run('show-options', '-A', '-v', '-t', 'test', 'status'), '2')
    assert.match(await r.run('display-message', '-p', '-t', 'test', '#{E:status-format[0]}'), /WINDOW_A_ROW/)
  } finally {
    await second?.detach()
    await first.detach()
    await r.close()
  }
})
