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
