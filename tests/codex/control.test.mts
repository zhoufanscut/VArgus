import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startWorker, stopWorker } from '../../src/cli/codex/control.ts'
import { controlRoot, recordPath, save, stopPath, type Running, type Spec } from '../../src/cli/codex/state.ts'
import { processIsRunning } from '../../src/node/process.ts'

async function spawnFakeWorker(
  dir: string,
  token: string,
  mode: 'graceful' | 'ignore-term',
): Promise<{
  pid: number
  record: Running
  closed: Promise<[number | null, NodeJS.Signals | null]>
  killAndWait: () => Promise<void>
}> {
  const gotTermFile = join(dir, 'got-term')
  const script = `
const { writeFileSync } = require('node:fs')
process.on('SIGTERM', () => {
  if (${JSON.stringify(mode)} === 'graceful') process.exit(0)
  writeFileSync(${JSON.stringify(gotTermFile)}, '1')
})
process.send('ready')
setInterval(() => {}, 1000)
`
  const child = spawn(process.execPath, ['-e', script, '__row', JSON.stringify({ token })], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  let exited = false
  const closed = new Promise<[number | null, NodeJS.Signals | null]>(resolve => {
    child.once('exit', (code, signal) => {
      exited = true
      resolve([code, signal])
    })
  })
  const killAndWait = async () => {
    if (!exited) {
      try { process.kill(child.pid!, 'SIGKILL') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
      await closed
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('message', msg => {
        if (msg === 'ready') resolve()
        else reject(new Error(`Unexpected worker message: ${String(msg)}`))
      })
      closed.then(([code, signal]) => reject(new Error(`Worker exited before ready (${signal ?? code})`)))
    })
    if (child.connected) child.disconnect()
    const pid = child.pid!
    const target = { socket: join(dir, 'tmux.sock'), pane: '%0', pid: process.pid }
    const record: Running = { pid, thread: '00000000-0000-0000-0000-000000000001', target, token }
    await mkdir(controlRoot(), { recursive: true, mode: 0o700 })
    await save(recordPath(target), record)
    return { pid, record, closed, killAndWait }
  } catch (error) {
    await killAndWait()
    throw error
  }
}

async function withTempControlEnv(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'vargus-stop-worker-test-'))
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

test('stopWorker exits cleanly on SIGTERM without escalating', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
  await withTempControlEnv(async dir => {
    const worker = await spawnFakeWorker(dir, 'token-graceful', 'graceful')
    try {
      await stopWorker(worker.record, 1500, 500)
      const [code, signal] = await worker.closed
      assert.equal(code, 0)
      assert.equal(signal, null)
      assert.equal(await processIsRunning(worker.pid), false)
    } finally {
      await worker.killAndWait()
    }
  })
})

test('stopWorker escalates to SIGKILL when a POSIX worker ignores SIGTERM', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
  await withTempControlEnv(async dir => {
    const worker = await spawnFakeWorker(dir, 'token-stuck', 'ignore-term')
    try {
      await stopWorker(worker.record, 250, 1500)
      assert.equal(existsSync(join(dir, 'got-term')), true, 'SIGTERM must be attempted before SIGKILL')
      const [code, signal] = await worker.closed
      assert.equal(code, null)
      assert.equal(signal, 'SIGKILL')
      assert.equal(await processIsRunning(worker.pid), false)
    } finally {
      await worker.killAndWait()
    }
  })
})

test('stopWorker refuses to signal a worker whose recorded token changed', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
  await withTempControlEnv(async dir => {
    const worker = await spawnFakeWorker(dir, 'token-actual', 'graceful')
    try {
      await assert.rejects(
        stopWorker({ ...worker.record, token: 'token-other' }, 200, 200),
        /changed before it could be stopped/,
      )
      assert.equal(await processIsRunning(worker.pid), true)
    } finally {
      await worker.killAndWait()
    }
  })
})

test('stopWorker refuses SIGKILL escalation if a new worker replaces the record after SIGTERM', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
  await withTempControlEnv(async dir => {
    const worker = await spawnFakeWorker(dir, 'token-before', 'ignore-term')
    const replacement = await spawnFakeWorker(dir, 'token-replaced', 'graceful')
    await save(recordPath(worker.record.target), worker.record)
    const gotTerm = join(dir, 'got-term')
    const stopper = stopWorker(worker.record, 250, 1500)
    stopper.catch(() => {})
    try {
      const until = Date.now() + 3000
      while (!existsSync(gotTerm) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(existsSync(gotTerm), true)
      await save(recordPath(worker.record.target), replacement.record)
      await assert.rejects(stopper, /changed before it could be stopped/)
      assert.equal(await processIsRunning(worker.pid), true)
      assert.equal(await processIsRunning(replacement.pid), true)
    } finally {
      await stopper.catch(() => {})
      await replacement.killAndWait()
      await worker.killAndWait()
    }
  })
})

async function spawnFakeWindowsWorker(
  dir: string,
  token: string,
  mode: 'graceful' | 'ignore-stop',
): Promise<{
  pid: number
  record: Running
  cleanedFile: string
  sawStopFile: string
  closed: Promise<[number | null, NodeJS.Signals | null]>
  killAndWait: () => Promise<void>
}> {
  const target = { socket: join(dir, 'tmux.sock'), pane: '%0', pid: process.pid }
  const stopFile = stopPath({ token })
  const recordFile = recordPath(target)
  const cleanedFile = join(dir, `cleaned-${token}`)
  const sawStopFile = join(dir, `saw-stop-${token}`)
  const script = `
const { existsSync, rmSync, writeFileSync } = require('node:fs')
process.send('ready')
setInterval(() => {
  if (!existsSync(${JSON.stringify(stopFile)})) return
  writeFileSync(${JSON.stringify(sawStopFile)}, '1')
  if (${JSON.stringify(mode)} === 'graceful') {
    writeFileSync(${JSON.stringify(cleanedFile)}, '1')
    rmSync(${JSON.stringify(recordFile)}, { force: true })
    rmSync(${JSON.stringify(stopFile)}, { force: true })
    process.exit(0)
  }
}, 25)
`
  const child = spawn(process.execPath, ['-e', script, '__row', JSON.stringify({ token })], {
    cwd: dir,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  let exited = false
  const closed = new Promise<[number | null, NodeJS.Signals | null]>(resolve => {
    child.once('exit', (code, signal) => {
      exited = true
      resolve([code, signal])
    })
  })
  const killAndWait = async () => {
    if (!exited) {
      try { process.kill(child.pid!, 'SIGKILL') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
      await closed
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('message', msg => {
        if (msg === 'ready') resolve()
        else reject(new Error(`Unexpected worker message: ${String(msg)}`))
      })
      closed.then(([code, signal]) => reject(new Error(`Worker exited before ready (${signal ?? code})`)))
    })
    if (child.connected) child.disconnect()
    const pid = child.pid!
    const record: Running = { pid, thread: '00000000-0000-0000-0000-000000000001', target, token }
    await mkdir(controlRoot(), { recursive: true, mode: 0o700 })
    await save(recordFile, record)
    return { pid, record, cleanedFile, sawStopFile, closed, killAndWait }
  } catch (error) {
    await killAndWait()
    throw error
  }
}

test('stopWorker exits cleanly via stop file on Windows without force-killing', { skip: process.platform !== 'win32', timeout: 20_000 }, async () => {
  await withTempControlEnv(async dir => {
    const worker = await spawnFakeWindowsWorker(dir, 'win-graceful', 'graceful')
    try {
      await stopWorker(worker.record, 3000, 1500)
      const [code, signal] = await worker.closed
      assert.equal(code, 0)
      assert.equal(signal, null)
      assert.equal(existsSync(worker.cleanedFile), true, 'graceful stop must let worker run its cleanup path')
      assert.equal(existsSync(stopPath(worker.record)), false)
      assert.equal(await processIsRunning(worker.pid), false)
    } finally {
      await worker.killAndWait()
    }
  })
})

test('stopWorker escalates to forced kill on Windows when a worker ignores the stop file', { skip: process.platform !== 'win32', timeout: 20_000 }, async () => {
  await withTempControlEnv(async dir => {
    const worker = await spawnFakeWindowsWorker(dir, 'win-stuck', 'ignore-stop')
    try {
      await stopWorker(worker.record, 400, 2000)
      assert.equal(existsSync(worker.sawStopFile), true, 'stop file must be written before forced kill')
      const [code] = await worker.closed
      assert.notEqual(code, 0)
      assert.equal(existsSync(stopPath(worker.record)), false)
      assert.equal(await processIsRunning(worker.pid), false)
    } finally {
      await worker.killAndWait()
    }
  })
})

test('stopWorker refuses to stop a Windows worker whose recorded token changed', { skip: process.platform !== 'win32', timeout: 20_000 }, async () => {
  await withTempControlEnv(async dir => {
    const worker = await spawnFakeWindowsWorker(dir, 'win-actual', 'graceful')
    try {
      await assert.rejects(
        stopWorker({ ...worker.record, token: 'win-other' }, 300, 300),
        /changed before it could be stopped/,
      )
      assert.equal(existsSync(stopPath({ token: 'win-other' })), false)
      assert.equal(existsSync(stopPath(worker.record)), false)
      assert.equal(await processIsRunning(worker.pid), true)
    } finally {
      await worker.killAndWait()
    }
  })
})

test('stopWorker refuses forced-kill escalation on Windows if a new worker replaces the record while waiting', { skip: process.platform !== 'win32', timeout: 20_000 }, async () => {
  await withTempControlEnv(async dir => {
    const worker = await spawnFakeWindowsWorker(dir, 'win-before', 'ignore-stop')
    const replacement = await spawnFakeWindowsWorker(dir, 'win-replaced', 'graceful')
    await save(recordPath(worker.record.target), worker.record)
    const stopper = stopWorker(worker.record, 1500, 2000)
    stopper.catch(() => {})
    try {
      const until = Date.now() + 5000
      while (!existsSync(worker.sawStopFile) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(existsSync(worker.sawStopFile), true)
      await save(recordPath(worker.record.target), replacement.record)
      await assert.rejects(stopper, /changed before it could be stopped/)
      assert.equal(existsSync(stopPath(worker.record)), false)
      assert.equal(await processIsRunning(worker.pid), true)
      assert.equal(await processIsRunning(replacement.pid), true)
    } finally {
      await stopper.catch(() => {})
      await replacement.killAndWait()
      await worker.killAndWait()
    }
  })
})

function makeStartSpec(dir: string, token: string): Spec {
  return {
    target: { socket: join(dir, 'tmux.sock'), pane: '%0', pid: process.pid },
    thread: '00000000-0000-0000-0000-000000000001',
    transcript: join(dir, 'rollout.jsonl'),
    home: dir,
    options: {},
    overrideKeys: [],
    token,
    mode: 'on',
  }
}

function makeStartupTimeoutScript(
  pidFile: string,
  stopFile: string,
  sawStopFile: string,
  cleanedFile: string,
  mode: 'graceful' | 'ignore-stop',
): string {
  if (process.platform === 'win32') {
    return `
const { existsSync, rmSync, writeFileSync } = require('node:fs')
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
process.send({ stage: 'attached' })
setInterval(() => {
  if (!existsSync(${JSON.stringify(stopFile)})) return
  writeFileSync(${JSON.stringify(sawStopFile)}, '1')
  if (${JSON.stringify(mode)} === 'graceful') {
    writeFileSync(${JSON.stringify(cleanedFile)}, '1')
    rmSync(${JSON.stringify(stopFile)}, { force: true })
    process.exit(0)
  }
}, 25)
`
  }
  return `
const { writeFileSync } = require('node:fs')
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
process.on('SIGTERM', () => {
  writeFileSync(${JSON.stringify(sawStopFile)}, '1')
  if (${JSON.stringify(mode)} === 'graceful') {
    writeFileSync(${JSON.stringify(cleanedFile)}, '1')
    process.exit(0)
  }
})
process.send({ stage: 'attached' })
setInterval(() => {}, 1000)
`
}

async function ensurePidExited(pidFile: string): Promise<number | undefined> {
  if (!existsSync(pidFile)) return undefined
  const pid = Number((await readFile(pidFile, 'utf8')).trim())
  if (Number.isInteger(pid) && pid > 0 && await processIsRunning(pid)) {
    try { process.kill(pid, 'SIGKILL') } catch {}
    const until = Date.now() + 2000
    while (await processIsRunning(pid) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25))
  }
  return pid
}

test('startWorker gracefully stops a timed-out worker via .stop on Windows (or SIGTERM on POSIX) and cleans up', { timeout: 20_000 }, async () => {
  await withTempControlEnv(async dir => {
    await mkdir(controlRoot(), { recursive: true, mode: 0o700 })
    const spec = makeStartSpec(dir, 'start-graceful')
    const pidFile = join(dir, 'pid')
    const sawStopFile = join(dir, 'saw-stop')
    const cleanedFile = join(dir, 'cleaned')
    const script = makeStartupTimeoutScript(pidFile, stopPath(spec), sawStopFile, cleanedFile, 'graceful')
    try {
      await assert.rejects(
        startWorker(spec, { startupTimeoutMs: 1500, graceTimeoutMs: 2500, workerArgs: ['-e', script] }),
        error => {
          const e = error as Error & { attached?: boolean; terminated?: boolean }
          assert.match(e.message, /VArgus startup timed out/)
          assert.equal(e.attached, true)
          assert.equal(e.terminated, true)
          return true
        },
      )
      assert.equal(existsSync(sawStopFile), true, 'graceful stop must be delivered before any kill')
      assert.equal(existsSync(cleanedFile), true, 'timed-out worker must run its graceful cleanup path')
      assert.equal(existsSync(stopPath(spec)), false, 'stop file must be cleaned up in finally')
      const pid = Number((await readFile(pidFile, 'utf8')).trim())
      assert.equal(await processIsRunning(pid), false)
    } finally {
      await ensurePidExited(pidFile)
    }
  })
})

test('startWorker escalates to SIGKILL when a timed-out worker ignores graceful stop', { timeout: 20_000 }, async () => {
  await withTempControlEnv(async dir => {
    await mkdir(controlRoot(), { recursive: true, mode: 0o700 })
    const spec = makeStartSpec(dir, 'start-stuck')
    const pidFile = join(dir, 'pid')
    const sawStopFile = join(dir, 'saw-stop')
    const cleanedFile = join(dir, 'cleaned')
    const script = makeStartupTimeoutScript(pidFile, stopPath(spec), sawStopFile, cleanedFile, 'ignore-stop')
    try {
      await assert.rejects(
        startWorker(spec, { startupTimeoutMs: 1500, graceTimeoutMs: 400, workerArgs: ['-e', script] }),
        error => {
          const e = error as Error & { attached?: boolean; terminated?: boolean }
          assert.match(e.message, /VArgus startup timed out/)
          assert.equal(e.attached, true)
          assert.equal(e.terminated, true)
          return true
        },
      )
      assert.equal(existsSync(sawStopFile), true, 'graceful stop must be attempted before SIGKILL')
      assert.equal(existsSync(cleanedFile), false)
      assert.equal(existsSync(stopPath(spec)), false, 'stop file must be cleaned up in finally')
      const pid = Number((await readFile(pidFile, 'utf8')).trim())
      assert.equal(await processIsRunning(pid), false)
    } finally {
      await ensurePidExited(pidFile)
    }
  })
})

test('startWorker still escalates to SIGKILL on Windows if writing the .stop file fails', { skip: process.platform !== 'win32', timeout: 20_000 }, async () => {
  await withTempControlEnv(async dir => {
    // Omit mkdir(controlRoot()) so save(stopPath(spec), ...) fails with ENOENT.
    const spec = makeStartSpec(dir, 'start-stop-write-fail')
    const pidFile = join(dir, 'pid')
    const sawStopFile = join(dir, 'saw-stop')
    const cleanedFile = join(dir, 'cleaned')
    const script = makeStartupTimeoutScript(pidFile, stopPath(spec), sawStopFile, cleanedFile, 'graceful')
    try {
      await assert.rejects(
        startWorker(spec, { startupTimeoutMs: 1500, graceTimeoutMs: 400, workerArgs: ['-e', script] }),
        error => {
          const e = error as Error & { attached?: boolean; terminated?: boolean }
          assert.match(e.message, /VArgus startup timed out/)
          assert.equal(e.attached, true)
          assert.equal(e.terminated, true)
          return true
        },
      )
      assert.equal(existsSync(sawStopFile), false)
      const pid = Number((await readFile(pidFile, 'utf8')).trim())
      assert.equal(await processIsRunning(pid), false)
    } finally {
      await ensurePidExited(pidFile)
    }
  })
})
