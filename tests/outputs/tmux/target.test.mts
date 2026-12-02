import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  parsePaneTarget, resolveTargetCandidates, selectApplicationTarget, type Target,
} from '../../../src/outputs/tmux/target.ts'
import { TmuxOutput } from '../../../src/outputs/tmux/client.ts'
import { findRecovery, findRunningRecord, removeRecovery, standalone, stopWorker } from '../../../src/cli/codex/control.ts'
import { hook } from '../../../src/cli/codex/hooks.ts'
import { startupControl, startupDirectory, startupSuppressed } from '../../../src/cli/codex/startup.ts'
import {
  backups, findFooterBackup, footerPath, footerRoot, recordPath, save, stopPath,
  sameTarget, type FooterBackup, type Running,
} from '../../../src/cli/codex/state.ts'
import { processIsRunning } from '../../../src/node/process.ts'

async function withTempControlEnv(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'vargus-target-test-'))
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP }
  process.env.TMPDIR = dir
  process.env.TMP = dir
  process.env.TEMP = dir
  try {
    await fn(dir)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
}

describe('tmux target and session state helpers', () => {
  test('parsePaneTarget splits SESSION:%ID and validates conflicts with --session', () => {
    assert.deepEqual(parsePaneTarget(), { session: undefined })
    assert.deepEqual(parsePaneTarget('%1'), { pane: '%1', session: undefined })
    assert.deepEqual(parsePaneTarget(undefined, 'alpha'), { session: 'alpha' })
    assert.deepEqual(parsePaneTarget('%1', '$0'), { pane: '%1', session: '$0' })
    assert.deepEqual(parsePaneTarget('$0:%1'), { pane: '%1', session: '$0' })
    assert.deepEqual(parsePaneTarget('alpha:%12'), { pane: '%12', session: 'alpha' })
    assert.deepEqual(parsePaneTarget('my:session:%3'), { pane: '%3', session: 'my:session' })
    assert.deepEqual(parsePaneTarget('$0:%1', '$0'), { pane: '%1', session: '$0' })
    assert.deepEqual(parsePaneTarget('not:a-pane'), { pane: 'not:a-pane', session: undefined })
    assert.throws(() => parsePaneTarget('$0:%1', '$1'), /Conflicting session targets/)
  })

  test('control and hook commands fail fast on conflicting --pane and --session flags', async () => {
    await assert.rejects(standalone(['status', '--pane', '$0:%1', '--session', '$1']), /Conflicting session targets/)
    await assert.rejects(hook(['session-start', '--pane', 'alpha:%1', '--session', 'beta']), /Conflicting session targets/)
  })

  test('state paths and sameTarget isolate concurrent sessions while keeping sessionless compatibility', () => {
    const legacy: Target = { socket: 'C:\\Users\\u\\.psmux/default', pane: '%1', pid: 100 }
    const alpha: Target = { ...legacy, session: '$0' }
    const beta: Target = { ...legacy, session: '$1' }
    const alphaOtherPid: Target = { ...alpha, pid: 200 }

    assert.notEqual(recordPath(alpha), recordPath(beta))
    assert.notEqual(recordPath(alpha), recordPath(legacy))
    assert.notEqual(footerPath(alpha, 't1'), footerPath(beta, 't1'))
    assert.notEqual(footerPath(alpha, 't1'), footerPath(legacy, 't1'))

    assert.equal(sameTarget(alpha, { ...alpha }), true)
    assert.equal(sameTarget(alpha, beta), false)
    assert.equal(sameTarget(alpha, alphaOtherPid), false)
    // Pre-session records with the same (socket, pane, pid) still match for safe migration/off.
    assert.equal(sameTarget(alpha, legacy), true)
    assert.equal(sameTarget(legacy, beta), true)
    assert.equal(sameTarget(legacy, alphaOtherPid), false)
  })

  test('pre-session Windows backups, running records and recovery files resolve and clean up under session-qualified targets', async () => {
    await withTempControlEnv(async dir => {
      await mkdir(footerRoot(), { recursive: true, mode: 0o700 })
      const sock = join(dir, 'default')
      const thread = '01a1bdc7-7e98-7dd3-bfbf-0dd7710dcd91'

      // Spawn a real fake worker recorded at the pre-session recordPath.
      const token = 'legacy-worker-token'
      const stopFile = stopPath({ token })
      const legacyTarget: Target = { socket: sock, pane: '%1', pid: 0 }
      const script = process.platform === 'win32'
        ? `const { existsSync, rmSync } = require('node:fs'); process.send('ready'); setInterval(() => { if (existsSync(${JSON.stringify(stopFile)})) { rmSync(${JSON.stringify(stopFile)}, { force: true }); process.exit(0) } }, 25)`
        : `process.on('SIGTERM', () => process.exit(0)); process.send('ready'); setInterval(() => {}, 1000)`
      const child = spawn(process.execPath, ['-e', script, '__row', JSON.stringify({ token })], {
        cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      })
      const closed = new Promise<void>(resolve => child.once('exit', () => resolve()))
      try {
        await new Promise<void>((resolve, reject) => {
          child.once('error', reject)
          child.once('message', msg => msg === 'ready' ? resolve() : reject(new Error(String(msg))))
        })
        if (child.connected) child.disconnect()
        const pid = child.pid!
        legacyTarget.pid = pid
        const upgraded: Target = { ...legacyTarget, session: '$0' }
        const otherSession: Target = { socket: sock, pane: '%1', pid: pid + 99999, session: '$1' }

        // 1. Pre-session FooterBackup is found by backups(upgraded) and findFooterBackup(upgraded, thread),
        //    returns its exact legacy file path, and deleting that path empties backups(upgraded).
        const legacyBackupFile = footerPath(legacyTarget, thread)
        const legacyBackup: FooterBackup = { target: legacyTarget, thread, selection: null }
        await save(legacyBackupFile, legacyBackup)
        assert.equal((await backups(upgraded)).length, 1)
        assert.equal((await backups(otherSession)).length, 0)
        const foundBackup = await findFooterBackup(upgraded, thread)
        assert.ok(foundBackup)
        assert.equal(foundBackup.file, legacyBackupFile)
        assert.equal(await findFooterBackup(otherSession, thread), undefined)
        await rm(foundBackup.file, { force: true })
        assert.deepEqual(await backups(upgraded), [], 'deleting found legacy backup must empty backups() so restore worker exits')
        assert.equal(await findFooterBackup(upgraded, thread), undefined)

        // 2. Pre-session running record and recovery record resolve under session-qualified target and clean up cleanly.
        const runningRecord: Running = { pid, thread, target: legacyTarget, token }
        await save(recordPath(legacyTarget), runningRecord)
        const foundRunning = await findRunningRecord(upgraded)
        assert.equal(foundRunning?.pid, pid)
        assert.equal(foundRunning?.token, token)
        assert.equal(await findRunningRecord(otherSession), undefined)

        const legacyRecoveryFile = recordPath(legacyTarget) + '.reload'
        await save(legacyRecoveryFile, {
          version: 1,
          spec: { target: legacyTarget, thread, transcript: '/t', home: dir, options: {}, overrideKeys: [], token, mode: 'on' },
        })
        assert.ok(await findRecovery(upgraded))
        assert.equal(await findRecovery(otherSession), undefined)
        await removeRecovery(otherSession)
        assert.equal(existsSync(legacyRecoveryFile), true, 'unrelated target must not remove another PID legacy recovery')
        await removeRecovery(upgraded)
        assert.equal(existsSync(legacyRecoveryFile), false)

        // 3. stopWorker stops the pre-session worker cleanly via its own recordPath(current.target).
        await stopWorker(foundRunning!, 3000, 1500)
        await closed
        assert.equal(await processIsRunning(pid), false)
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          try { process.kill(child.pid!, 'SIGKILL') } catch {}
          await closed
        }
      }
    })
  })

  test('flagless status coalesces an upgraded worker with a retained pre-session backup while still rejecting distinct rows', async t => {
    await withTempControlEnv(async dir => {
      await mkdir(footerRoot(), { recursive: true, mode: 0o700 })
      const sock = join(dir, 'default')
      const thread = '01a1bdc7-7e98-7dd3-bfbf-0dd7710dcd92'
      const token = 'coalesce-worker-token'
      const script = `process.send('ready'); setInterval(() => {}, 1000)`
      const child = spawn(process.execPath, ['-e', script, '__row', JSON.stringify({ token })], {
        cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      })
      const closed = new Promise<void>(resolve => child.once('exit', () => resolve()))
      const priorThread = process.env.CODEX_THREAD_ID
      const logged: string[] = []
      const logSpy = t.mock.method(console, 'log', (msg?: unknown) => { logged.push(String(msg ?? '')) })
      try {
        await new Promise<void>((resolve, reject) => {
          child.once('error', reject)
          child.once('message', msg => msg === 'ready' ? resolve() : reject(new Error(String(msg))))
        })
        if (child.connected) child.disconnect()
        // Use process.pid as the live TUI PID for target, and child.pid as the live helper PID.
        const legacyTarget: Target = { socket: sock, pane: '%1', pid: process.pid, command: 'codex' }
        const upgradedTarget: Target = { ...legacyTarget, session: '$0' }
        await save(recordPath(upgradedTarget), {
          pid: child.pid!, thread, target: upgradedTarget, token, mode: 'on', selected: thread,
        } satisfies Running)
        await save(footerPath(legacyTarget, thread), {
          target: legacyTarget, thread, selection: null,
        } satisfies FooterBackup)

        process.env.CODEX_THREAD_ID = thread
        assert.equal(await standalone(['status']), 0)
        assert.match(logged.at(-1) ?? '', /VArgus is on in \$0:%1/)

        // Positive control: a second distinct live TUI PID in another session still triggers multi-row disambiguation.
        const secondTarget: Target = { socket: sock, pane: '%1', pid: child.pid!, command: 'codex', session: '$1' }
        await save(footerPath(secondTarget, thread), {
          target: secondTarget, thread, selection: null,
        } satisfies FooterBackup)
        await assert.rejects(standalone(['status']), /This thread has multiple rows/)
      } finally {
        logSpy.mock.restore()
        if (priorThread === undefined) delete process.env.CODEX_THREAD_ID
        else process.env.CODEX_THREAD_ID = priorThread
        if (child.exitCode === null && child.signalCode === null) {
          try { process.kill(child.pid!, 'SIGKILL') } catch {}
          await closed
        }
      }
    })
  })

  test('startupSuppressed and startupControl honor and clear pre-session Windows .off markers', async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'vargus-startup-legacy-'))
    try {
      const home = join(dir, 'codex')
      await mkdir(startupDirectory(home), { recursive: true })
      const thread = '01a1bdc7-7e98-7dd3-bfbf-0dd7710dcd93'
      const legacy: Target = { socket: 'C:\\Users\\u\\.psmux/default', pane: '%1', pid: 4321, command: 'codex' }
      const upgraded: Target = { ...legacy, session: '$0' }
      const otherPid: Target = { ...upgraded, pid: 9999 }

      await startupControl(home, legacy, thread, 'off', false, async () => 0)
      assert.equal(await startupSuppressed(home, upgraded, thread), true, 'upgraded target must honor pre-session .off marker')
      assert.equal(await startupSuppressed(home, otherPid, thread), false, 'different PID must not inherit pre-session .off marker')

      await startupControl(home, upgraded, thread, 'on', false, async () => 0)
      assert.equal(await startupSuppressed(home, upgraded, thread), false)
      assert.equal(await startupSuppressed(home, legacy, thread), false, 'manual on must clear legacy .off marker too')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('resolveTargetCandidates and selectApplicationTarget handle multi-session Windows psmux and POSIX list-panes formats', () => {
    const winTable = [
      { pid: 1000, parent: 1, command: 'pwsh' },
      { pid: 1001, parent: 1000, command: 'codex' },
      { pid: 1002, parent: 1001, command: 'pwsh' },
      { pid: 2000, parent: 1, command: 'pwsh' },
      { pid: 2001, parent: 2000, command: 'codex' },
    ]
    const winStdout = [
      'C:\\Users\\u\\.psmux/default|%1|1000|pwsh|$0|alpha|one',
      'C:\\Users\\u\\.psmux/default|%1|2000|pwsh|$1|beta',
    ].join('\n')

    const allWin = resolveTargetCandidates(winStdout, winTable, 'codex', undefined, undefined, 'win32')
    assert.equal(allWin.candidates.length, 2)
    assert.deepEqual(allWin.candidates.map(c => c.target), [
      { socket: 'C:\\Users\\u\\.psmux/default', pane: '%1', pid: 1001, command: 'codex', session: '$0' },
      { socket: 'C:\\Users\\u\\.psmux/default', pane: '%1', pid: 2001, command: 'codex', session: '$1' },
    ])
    // Ancestry selects alpha automatically when invoked from inside alpha's Codex shell (pid 1002).
    assert.equal(selectApplicationTarget(allWin.candidates, allWin.descends, 'codex', undefined, 1002).session, '$0')
    // Outside Codex (unrelated caller pid 9999), multi-session ambiguity reports SESSION:%ID targets.
    assert.throws(
      () => selectApplicationTarget(allWin.candidates, allWin.descends, 'codex', undefined, 9999),
      /Select one codex pane with --pane SESSION:%ID \(or --session SESSION --pane %ID\).*Matching panes: \$0:%1, \$1:%1\./,
    )
    // Explicit session ID, session name (including pipe character), and --session flag all disambiguate cleanly.
    const byId = resolveTargetCandidates(winStdout, winTable, 'codex', '$0:%1', undefined, 'win32')
    assert.equal(selectApplicationTarget(byId.candidates, byId.descends, 'codex', undefined, 9999).pid, 1001)
    assert.deepEqual(byId.candidates.map(c => c.matchesFilter), [true, false])
    const byPipeName = resolveTargetCandidates(winStdout, winTable, 'codex', 'alpha|one:%1', undefined, 'win32')
    assert.equal(selectApplicationTarget(byPipeName.candidates, byPipeName.descends, 'codex', undefined, 9999).pid, 1001)
    const bySessionFlag = resolveTargetCandidates(winStdout, winTable, 'codex', '%1', 'beta', 'win32')
    assert.equal(selectApplicationTarget(bySessionFlag.candidates, bySessionFlag.descends, 'codex', undefined, 9999).pid, 2001)
    // CRLF line endings must not leave a trailing \r on the final session_name column.
    const winCrlf = resolveTargetCandidates(winStdout.replaceAll('\n', '\r\n') + '\r\n', winTable, 'codex', '%1', 'alpha|one', 'win32')
    assert.deepEqual(winCrlf.candidates.map(c => c.matchesFilter), [true, false])
    assert.equal(selectApplicationTarget(winCrlf.candidates, winCrlf.descends, 'codex', undefined, 9999).pid, 1001)
    assert.throws(
      () => resolveTargetCandidates(winStdout, winTable, 'codex', 'beta:%1', 'alpha|one', 'win32'),
      /Conflicting session targets/,
    )

    // POSIX: 4-column legacy mock output and 6-column real tmux output both omit session on Target.
    const posixTable = [
      { pid: 810000, parent: 1, command: 'bash' },
      { pid: 810001, parent: 810000, command: 'codex' },
      { pid: 820000, parent: 1, command: 'bash' },
      { pid: 820001, parent: 820000, command: 'codex' },
    ]
    const posix4 = '/scratch/socket\t%0\t810000\tcodex\n/scratch/socket\t%1\t820000\tcodex'
    const res4 = resolveTargetCandidates(posix4, posixTable, 'codex', undefined, undefined, 'linux')
    assert.deepEqual(res4.candidates.map(c => c.target), [
      { socket: '/scratch/socket', pane: '%0', pid: 810001 },
      { socket: '/scratch/socket', pane: '%1', pid: 820001 },
    ])
    const posix6 = '/scratch/socket\t%0\t810000\tcodex\t$0\twork\n/scratch/socket\t%1\t820000\tcodex\t$1\tother'
    const res6 = resolveTargetCandidates(posix6, posixTable, 'codex', undefined, 'work', 'linux')
    assert.deepEqual(res6.candidates.map(c => c.matchesFilter), [true, false])
    assert.deepEqual(selectApplicationTarget(res6.candidates, res6.descends, 'codex', '/scratch/socket', 9999), {
      socket: '/scratch/socket', pane: '%0', pid: 810001,
    })
    const posix6Crlf = resolveTargetCandidates(posix6.replaceAll('\n', '\r\n') + '\r\n', posixTable, 'codex', undefined, 'work', 'linux')
    assert.deepEqual(posix6Crlf.candidates.map(c => c.matchesFilter), [true, false])
  })

  test('TmuxOutput.fromEnvironment rejects missing tmux environment variables', async () => {
    const saved = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE }
    delete process.env.TMUX
    delete process.env.TMUX_PANE
    try {
      await assert.rejects(TmuxOutput.fromEnvironment(), /Run VArgus inside tmux/)
      process.env.TMUX = '/tmp/tmux-1000/default,123,0'
      await assert.rejects(TmuxOutput.fromEnvironment(), /Run VArgus inside tmux/)
    } finally {
      if (saved.TMUX === undefined) delete process.env.TMUX
      else process.env.TMUX = saved.TMUX
      if (saved.TMUX_PANE === undefined) delete process.env.TMUX_PANE
      else process.env.TMUX_PANE = saved.TMUX_PANE
    }
  })
})
