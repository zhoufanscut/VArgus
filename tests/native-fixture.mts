import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export type TrackedProcess = { pid: number; creationFileTime: string; name?: string }
export type RemoveNativeFixtureOptions = {
  tracked?: readonly TrackedProcess[]
  psmuxHomes?: readonly string[]
  timeoutMs?: number
}

type CimProcess = {
  ProcessId: number
  ParentProcessId: number
  Name: string
  CreationDate: string | null
  CreationFileTime: string
  CommandLine: string | null
}

export function nativeFixtureEnv(dir: string, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...process.env, ...overrides, VARGUS_NATIVE_FIXTURE: dir }
}

export async function startTestDaemon(home: string, env: NodeJS.ProcessEnv): Promise<void> {
  const dir = join(home, 'app-server-daemon')
  const file = join(dir, 'settings.json')
  await mkdir(dir, { recursive: true })
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}'
    throw error
  })
  const settings = JSON.parse(text) as { updater?: { autoUpdateEnabled?: boolean } }
  settings.updater = { ...settings.updater, autoUpdateEnabled: false }
  await writeFile(file, JSON.stringify(settings))
  await exec('codex', ['app-server', 'daemon', 'start'], { env, timeout: 20000 })
}

const windowsCimScript = [
  '$procs = @(Get-CimInstance Win32_Process | ForEach-Object {',
  '  $ft = if ($_.CreationDate) { [string]$_.CreationDate.ToFileTimeUtc() } else { "" }',
  '  $iso = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString("o") } else { $null }',
  '  [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CreationDate = $iso; CreationFileTime = $ft; CommandLine = $_.CommandLine }',
  '})',
  'ConvertTo-Json -Compress -InputObject $procs',
].join('\n')

function dirNeedles(dir: string): string[] {
  const forward = dir.replaceAll('\\', '/').toLowerCase()
  const back = dir.replaceAll('/', '\\').toLowerCase()
  const jsonBack = back.replaceAll('\\', '\\\\')
  const encoded = encodeURI(forward).toLowerCase()
  return [...new Set([back, jsonBack, forward, encoded].filter(Boolean))]
}

function commandMatchesDir(commandLine: string | null | undefined, needles: readonly string[]): boolean {
  if (!commandLine) return false
  const lower = commandLine.toLowerCase()
  return needles.some(needle => lower.includes(needle))
}

async function readPsmuxPidEntries(psmuxHomes: readonly string[]): Promise<TrackedProcess[]> {
  const entries: TrackedProcess[] = []
  for (const home of psmuxHomes) {
    const psmuxDir = join(home, '.psmux')
    const names = await readdir(psmuxDir).catch(() => [] as string[])
    for (const name of names) {
      if (!name.endsWith('.pid')) continue
      const filePath = join(psmuxDir, name)
      const text = (await readFile(filePath, 'utf8').catch(() => '')).trim()
      if (!text) continue
      const parts = text.split(':')
      const pid = Number(parts[0])
      if (Number.isInteger(pid) && pid > 0) {
        const fileTime = parts[1]
        if (parts.length !== 2 || !fileTime || !/^\d+$/.test(fileTime)) {
          throw new Error(`Invalid psmux pid file without numeric :filetime at ${filePath}: ${JSON.stringify(text)}`)
        }
        entries.push({ pid, creationFileTime: fileTime })
      }
    }
  }
  return entries
}

async function queryWindowsProcesses(markerDir: string): Promise<{ scanPid: number | undefined; processes: CimProcess[] }> {
  const safeComment = markerDir.replace(/[\r\n]/g, '')
  const scan = exec('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '& ([scriptblock]::Create($env:VARGUS_CIM_SCRIPT)); #',
    safeComment,
  ], {
    env: { ...process.env, VARGUS_CIM_SCRIPT: windowsCimScript },
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 16 * 1024 * 1024,
  })
  const { stdout } = await scan.catch(() => {
    throw new Error(`Could not inspect fixture processes via CIM. Retained ${markerDir}`)
  })
  const raw = stdout.trim()
  const processes = (raw ? JSON.parse(raw) : []) as CimProcess[]
  return { scanPid: scan.child.pid, processes }
}

export function sameStartFileTime(a: string, b: string): boolean {
  if (!a || !b) return false
  try {
    const diff = BigInt(a) - BigInt(b)
    // WMI CIM CreationDate rounds Windows FILETIME to microsecond/millisecond precision,
    // while psmux .pid files record raw 100 ns GetProcessTimes FILETIMEs.
    return diff >= -10_000n && diff <= 10_000n
  } catch {
    return false
  }
}

function isDescendantStart(parentFileTime: string, childFileTime: string): boolean {
  if (!parentFileTime || !childFileTime) return false
  try {
    // Windows reuses PIDs without clearing dead ParentProcessId links; a real
    // child cannot predate its parent (allow 1 ms for WMI CreationDate rounding).
    return BigInt(childFileTime) >= BigInt(parentFileTime) - 10_000n
  } catch {
    return false
  }
}

function collectOwnedWindowsProcesses(
  processes: readonly CimProcess[],
  dir: string,
  scanPid: number | undefined,
  tracked: readonly TrackedProcess[],
): CimProcess[] {
  const needles = dirNeedles(dir)
  const self = processes.find(p => p.ProcessId === scanPid)
  if (!self || !commandMatchesDir(self.CommandLine, needles)) {
    throw new Error(`Windows CIM process scan could not see its fixture marker. Retained ${dir}`)
  }

  const byPid = new Map<number, CimProcess>()
  const children = new Map<number, CimProcess[]>()
  for (const proc of processes) {
    byPid.set(proc.ProcessId, proc)
    const list = children.get(proc.ParentProcessId)
    if (list) list.push(proc)
    else children.set(proc.ParentProcessId, [proc])
  }

  const owned = new Map<number, CimProcess>()
  const addWithDescendants = (root: CimProcess) => {
    const queue = [root]
    while (queue.length) {
      const current = queue.shift()!
      if (current.ProcessId === scanPid || current.ProcessId === process.pid || owned.has(current.ProcessId)) continue
      owned.set(current.ProcessId, current)
      for (const child of children.get(current.ProcessId) ?? []) {
        if (isDescendantStart(current.CreationFileTime, child.CreationFileTime)) queue.push(child)
      }
    }
  }

  for (const proc of processes) {
    if (proc.ProcessId === scanPid || proc.ProcessId === process.pid) continue
    if (commandMatchesDir(proc.CommandLine, needles)) addWithDescendants(proc)
  }

  for (const entry of tracked) {
    const live = byPid.get(entry.pid)
    if (!live) continue
    if (!sameStartFileTime(entry.creationFileTime, live.CreationFileTime)) continue
    addWithDescendants(live)
  }

  return [...owned.values()]
}

export async function snapshotWindowsFixture(
  dir: string,
  options: { psmuxHomes?: readonly string[]; pids?: readonly number[] } = {},
): Promise<TrackedProcess[]> {
  if (process.platform !== 'win32') return []
  const psmuxHomes = options.psmuxHomes ?? []
  const pidEntries = await readPsmuxPidEntries(psmuxHomes)
  const { scanPid, processes } = await queryWindowsProcesses(dir)
  const extraTracked: TrackedProcess[] = [...pidEntries]
  for (const pid of options.pids ?? []) {
    const live = processes.find(p => p.ProcessId === pid)
    if (live) extraTracked.push({ pid: live.ProcessId, creationFileTime: live.CreationFileTime, name: live.Name })
  }
  const owned = collectOwnedWindowsProcesses(processes, dir, scanPid, extraTracked)
  const merged = new Map<number, TrackedProcess>()
  for (const proc of owned) {
    merged.set(proc.ProcessId, { pid: proc.ProcessId, creationFileTime: proc.CreationFileTime, name: proc.Name })
  }
  for (const entry of extraTracked) {
    if (!merged.has(entry.pid)) merged.set(entry.pid, entry)
  }
  return [...merged.values()]
}

export async function withIsolatedWindowsProfile(
  prefix: string,
  fn: (ctx: { dir: string; home: string; tmp: string; onCleanup: (action: () => Promise<void>) => void }) => Promise<void>,
): Promise<void> {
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
    VARGUS_NATIVE_FIXTURE: process.env.VARGUS_NATIVE_FIXTURE,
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
  process.env.VARGUS_NATIVE_FIXTURE = dir

  const cleanups: (() => Promise<void>)[] = []
  const onCleanup = (action: () => Promise<void>) => { cleanups.push(action) }
  let primaryError: unknown
  let hasPrimaryError = false
  let cleanupError: unknown
  let hasCleanupError = false
  try {
    await fn({ dir, home, tmp, onCleanup })
  } catch (error) {
    primaryError = error
    hasPrimaryError = true
  } finally {
    let tracked: TrackedProcess[] = []
    let snapshotError: unknown
    let hasSnapshotError = false
    try {
      tracked = await snapshotWindowsFixture(dir, { psmuxHomes: [home] })
    } catch (error) {
      snapshotError = error
      hasSnapshotError = true
    }
    try {
      for (const action of cleanups.reverse()) await action().catch(() => {})
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    if (hasSnapshotError) {
      cleanupError = snapshotError
      hasCleanupError = true
    } else {
      try {
        await removeNativeFixture(dir, { tracked, psmuxHomes: [home] })
      } catch (error) {
        cleanupError = error
        hasCleanupError = true
      }
    }
  }
  if (hasPrimaryError && hasCleanupError) {
    throw new AggregateError([primaryError, cleanupError], 'Test body and Windows fixture cleanup both failed')
  }
  if (hasPrimaryError) throw primaryError
  if (hasCleanupError) throw cleanupError
}

async function activeWindowsFixtureProcesses(dir: string, options: RemoveNativeFixtureOptions): Promise<string[]> {
  const pidEntries = await readPsmuxPidEntries(options.psmuxHomes ?? [])
  const tracked = [...(options.tracked ?? []), ...pidEntries]
  const { scanPid, processes } = await queryWindowsProcesses(dir)
  const owned = collectOwnedWindowsProcesses(processes, dir, scanPid, tracked)
  return owned.map(proc => `${proc.ProcessId} ${proc.Name} ${proc.CreationDate ?? 'unknown'} ${proc.CommandLine ?? ''}`.trim())
}

async function activePosixFixtureProcesses(dir: string): Promise<string[]> {
  const scan = exec('ps', ['xeww', '-o', 'pid=,stat=,lstart=,args='], {
    env: nativeFixtureEnv(dir, { LC_ALL: 'C' }), timeout: 5000, maxBuffer: 8 * 1024 * 1024,
  })
  const { stdout } = await scan.catch(() => {
    throw new Error(`Could not inspect fixture processes. Retained ${dir}`)
  })
  const marker = ' VARGUS_NATIVE_FIXTURE=' + dir
  const processes = stdout.split('\n')
    .filter(line => line.includes(marker + ' ') || line.endsWith(marker) || line.includes(dir + '/'))
    .map(line => line.trimStart().split(/\s+/, 7))
  if (!processes.some(([pid]) => Number(pid) === scan.child.pid)) {
    throw new Error(`Process scan could not see its fixture marker. Retained ${dir}`)
  }
  return processes.filter(([pid, state]) =>
    Number(pid) !== scan.child.pid && !state?.startsWith('Z')).map(fields => fields.join(' '))
}

async function activeFixtureProcesses(dir: string, options: RemoveNativeFixtureOptions): Promise<string[]> {
  return process.platform === 'win32'
    ? activeWindowsFixtureProcesses(dir, options)
    : activePosixFixtureProcesses(dir)
}

export async function removeNativeFixture(dir: string, options: RemoveNativeFixtureOptions = {}): Promise<void> {
  const until = Date.now() + (options.timeoutMs ?? 5000)
  let remaining = await activeFixtureProcesses(dir, options)
  while (remaining.length && Date.now() < until) {
    await delay(100)
    remaining = await activeFixtureProcesses(dir, options)
  }
  if (remaining.length) {
    throw new Error(`Retained fixture ${dir} with live processes (PID, state, start time) ${remaining.join(', ')}`)
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
