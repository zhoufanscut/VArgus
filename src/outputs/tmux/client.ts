import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, unlink, rmdir, readdir, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { processIsRunning } from '../../node/process.ts'
import { tmuxLine, TMUX_PADDING } from './format.ts'
import { ansiRuns } from '../ansi.ts'
import { REFRESH_GRACE_MS, staleLine, staleParts, type Part, type StaleStyle } from '../../render/freshness.ts'
import { stringWidth } from '../../render/width.ts'

const exec = promisify(execFile)
type Owner = { pid: number; pane: string; token: string; priorLine?: string; priorHeader?: string; priorFreshness?: Record<string, string>; inheritedMark?: string }
type NativeBase = { left: string; leftLength: string; rightLength: string; priorLeftAlias: string; template: string;
  appliedHeader?: string; priorAppliedHeader?: string; sharedMark?: string; priorSharedLine?: string; priorSharedHeader?: string; priorLayout?: string;
  priorLlen?: string; priorRlen?: string }
type NativeRows = { command: string; hooks: [string, string][]; prior: Record<string, [string, string][]> }
type WindowRows = { emptyHooks: string[]; status: string; active: string; aliases: [string, string][]; hooks: [string, string][]; command: string[] }
type NativeState = { status: string; index: number; base?: NativeBase; rows?: NativeRows; hookToken?: string; priorHooks?: string; priorHeight?: string }
type State = { owners: Owner[]; backup: string; applied: string; windowRows?: WindowRows; native?: NativeState }
const freshnessOptions = ['@vargus_clock', '@vargus_deadline', '@vargus_header_deadline', '@vargus_stale']
function timedRow(line: string, deadline: string): string {
  const expired = `#{&&:#{${deadline}},#{>=:#{T:@vargus_clock},#{${deadline}}}}`
  return `#{?${expired},#{@vargus_stale},#{${line}}}`
}
const ROW = timedRow('@vargus_line', '@vargus_deadline')
const NATIVE_ROW = ROW + '#{@vargus_row_probe}'
const NATIVE_HEADER = timedRow('@vargus_header', '@vargus_header_deadline')
// psmux's terminal columns are u16; this lets the padded header fill a row.
const NATIVE_LEFT_LENGTH = '65535'
// psmux joins P: results with spaces, even when every pane value is empty.
const NATIVE_PRESENT = '#{m/r:[^ ],#{P:#{@vargus_owner}}}'
const nativeQuote = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
const NATIVE_APPEND_ROOTS = ['status-left', 'status-right', 'window-status-format', 'window-status-current-format',
  'window-status-separator', 'status-left-style', 'status-right-style', 'window-status-style',
  'window-status-current-style', 'window-status-bell-style', 'window-status-activity-style', 'window-status-last-style']
const NATIVE_WINDOW_CHECK_MS = 10_000
const NATIVE_ROW_HOOKS = [
  'after-select-window', 'after-new-window', 'after-kill-pane',
  'after-break-pane', 'after-join-pane', 'after-swap-pane',
  'window-unlinked', 'pane-exited', 'client-attached',
] as const

type NativeSnapshot = {
  options: Map<string, string>
  windowGlobal: Map<string, string>
  windows: string[]
  present: boolean
  windowWidth: number
}

function parseOptionLines(text: string, stripOuterQuotes: boolean): Map<string, string> {
  const options = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf(' ')
    if (at <= 0) continue
    const raw = line.slice(at + 1)
    const value = stripOuterQuotes && raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
      ? raw.slice(1, -1) : raw
    options.set(line.slice(0, at), value)
  }
  return options
}

function nativeHeightChanges(native: NonNullable<State['native']>, options: Map<string, string>, present: boolean): [string, string][] {
  const changes: [string, string][] = []
  const current = options.get('status') ?? ''
  const active = String(native.index + 1)
  const heightOwned = !native.hookToken || options.get('@vargus_native_height') === native.hookToken
  if (heightOwned && (current === native.status || current === active)) {
    const desired = present ? active : native.status
    if (current !== desired) changes.push(['status', desired])
  }
  const base = native.base
  if (base && (options.get('@vargus_native_layout') ?? '') === base.sharedMark) {
    // Restore the actual native scalar bar in plain windows. Rebuilding it
    // with format trimming would count style markup as visible characters.
    const llenOwned = !native.hookToken || options.get('@vargus_native_llen') === native.hookToken
    const rlenOwned = !native.hookToken || options.get('@vargus_native_rlen') === native.hookToken
    for (const [option, original, applied, owned] of [
      ['status-left', base.left, base.appliedHeader ?? '#{@vargus_header}', true],
      ['status-left-length', base.leftLength, NATIVE_LEFT_LENGTH, llenOwned],
      ['status-right-length', base.rightLength, '0', rlenOwned],
    ] as const) {
      if (!owned) continue
      const value = options.get(option) ?? ''
      const desired = present ? applied : original
      if ((value === original || value === applied) && value !== desired) changes.push([option, desired])
    }
  }
  return changes
}

function nativeRowHookCommand(native: NativeState): string {
  const token = native.hookToken!
  const active = String(native.index + 1)
  // psmux 3.4.0 format.rs exposes #{status} only as on/off (flattening 2..5)
  // and omits status-{left,right}-length; @vargus_native_height/llen/rlen are
  // cleared on update()/reconcile() if the user edits those options.
  const statusGuard = native.status === 'off'
    ? `#{==:#{@vargus_native_height},${token}}`
    : `#{&&:#{==:#{@vargus_native_height},${token}},#{==:#{status},on}}`
  const base = native.base
  if (!base) {
    const inner = `if-shell -F ${nativeQuote(NATIVE_PRESENT)} ${nativeQuote(`set-option status ${active}`)} ${nativeQuote(`set-option status ${native.status}`)}`
    const guard = `#{&&:#{==:#{@vargus_native_hooks},${token}},${statusGuard}}`
    return `if-shell -F ${nativeQuote(guard)} ${nativeQuote(inner)}`
  }
  const header = base.appliedHeader ?? NATIVE_HEADER
  const mark = base.sharedMark!
  const leftGuard = `#{&&:#{==:#{@vargus_native_layout},${mark}},#{||:#{==:#{status-left},#{@vargus_original_left}},#{==:#{status-left},#{@vargus_applied_header}}}}`
  const llenGuard = `#{&&:#{==:#{@vargus_native_layout},${mark}},#{==:#{@vargus_native_llen},${token}}}`
  const rlenGuard = `#{&&:#{==:#{@vargus_native_layout},${mark}},#{==:#{@vargus_native_rlen},${token}}}`
  const ownedCmds = [
    `if-shell -F ${nativeQuote(leftGuard)} ${nativeQuote(`set-option status-left ${nativeQuote(header)}`)}`,
    ...(base.leftLength ? [`if-shell -F ${nativeQuote(llenGuard)} ${nativeQuote(`set-option status-left-length ${NATIVE_LEFT_LENGTH}`)}`] : []),
    ...(base.rightLength ? [`if-shell -F ${nativeQuote(rlenGuard)} ${nativeQuote('set-option status-right-length 0')}`] : []),
    `if-shell -F ${nativeQuote(statusGuard)} ${nativeQuote(`set-option status ${active}`)}`,
  ].join(' ; ')
  const plainCmds = [
    `if-shell -F ${nativeQuote(leftGuard)} ${nativeQuote(`set-option status-left ${nativeQuote(base.left)}`)}`,
    ...(base.leftLength ? [`if-shell -F ${nativeQuote(llenGuard)} ${nativeQuote(`set-option status-left-length ${base.leftLength}`)}`] : []),
    ...(base.rightLength ? [`if-shell -F ${nativeQuote(rlenGuard)} ${nativeQuote(`set-option status-right-length ${base.rightLength}`)}`] : []),
    `if-shell -F ${nativeQuote(statusGuard)} ${nativeQuote(`set-option status ${native.status}`)}`,
  ].join(' ; ')
  const inner = `if-shell -F ${nativeQuote(NATIVE_PRESENT)} ${nativeQuote(ownedCmds)} ${nativeQuote(plainCmds)}`
  return `if-shell -F ${nativeQuote(`#{==:#{@vargus_native_hooks},${token}}`)} ${nativeQuote(inner)}`
}

// Session options are shared, but content belongs to the active pane. A short
// filesystem lock serializes launches/exits from separate VArgus processes.
export class TmuxOutput {
  private session = ''
  private directory = ''
  private owner: Owner
  private attached = false
  private nativeBase: NativeBase | undefined
  private nativeRows: State['native']
  private nativeWindowsKey = ''
  private nativeWindowCheckedAt = -Infinity
  private published = new Map<string, string>()

  private socket: string
  private pane: string
  private stateRoot: string
  constructor(socket: string, pane: string, stateRoot = join(tmpdir(), `vargus-tmux-${process.getuid?.() ?? 'user'}`), session?: string) {
    this.socket = socket; this.pane = pane; this.stateRoot = stateRoot
    if (!/^%\d+$/.test(pane)) throw new Error('VArgus needs a tmux pane (TMUX_PANE).')
    if (session) this.session = session
    this.owner = { pid: process.pid, pane, token: randomUUID() }
  }

  static async fromEnvironment(stateRoot?: string): Promise<TmuxOutput> {
    const fallback = process.env.TMUX?.split(',')[0]
    const pane = process.env.TMUX_PANE
    if (!fallback || !pane) throw new Error('Run VArgus inside tmux.')
    if (process.platform !== 'win32') return new TmuxOutput(fallback, pane, stateRoot)
    // Inside a psmux pane, $env:TMUX carries a synthetic /tmp/psmux-... path
    // rather than #{socket_path}, and multiple sessions share the default path.
    // Querying without -S resolves both the canonical socket and session via TMUX.
    const { stdout } = await exec('tmux', ['display-message', '-p', '#{socket_path}|#{session_id}'],
      { windowsHide: true, timeout: 5000 })
    const text = stdout.replace(/\r?\n$/, '')
    const sep = text.lastIndexOf('|')
    const socket = sep > 0 ? text.slice(0, sep) : fallback
    const session = sep > 0 ? text.slice(sep + 1) : ''
    return new TmuxOutput(socket, pane, stateRoot, session || undefined)
  }

  private sessionArgs(): string[] {
    return process.platform === 'win32' && this.session ? ['-t', this.session] : []
  }

  private paneTarget(pane = this.pane): string {
    return process.platform === 'win32' && this.session ? `${this.session}:${pane}` : pane
  }

  private windowTarget(window: string): string {
    return process.platform === 'win32' && this.session ? `${this.session}:${window}` : window
  }

  async command(...args: string[]): Promise<string> {
    const env = { ...process.env, TMUX: '' }
    const { stdout } = await exec('tmux', ['-S', this.socket, ...args], { env, windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 })
    return stdout.replace(/\r?\n$/, '')
  }

  async redraw(): Promise<void> {
    if (process.platform === 'win32') {
      // psmux 3.4.0 routes a tty-valued -t as a session, even for
      // refresh-client. Target the session explicitly so concurrent sessions stay isolated.
      await this.command('refresh-client', ...this.sessionArgs())
      return
    }
    const clients = (await this.command('list-clients', '-t', this.pane, '-F', '#{client_name}')).split('\n').filter(Boolean)
    if (!clients.length) return
    const args: string[] = []
    for (const client of clients) {
      if (args.length) args.push(';')
      args.push('refresh-client', '-t', client)
    }
    await this.command(...args)
  }

  private async initialize(): Promise<void> {
    if (this.directory) return
    if (!this.session) {
      this.session = await this.command('display-message', '-p',
        ...(process.platform === 'win32' ? [] : ['-t', this.pane]), '#{session_id}')
    }
    const key = createHash('sha256').update(this.socket + '\0' + this.session).digest('hex').slice(0, 24)
    this.directory = join(this.stateRoot, key)
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
  }

  private async locked<T>(action: () => Promise<T>): Promise<T> {
    await this.initialize()
    const lock = join(this.directory, 'lock')
    const holder = `${process.pid}-${randomUUID()}`
    const candidate = join(this.directory, `lock-${randomUUID()}`)
    await mkdir(candidate)
    await writeFile(join(candidate, holder), '')
    let acquired = false
    const until = Date.now() + 10000
    // A prepared nonempty directory is published atomically. Contenders never
    // inspect a lock between its creation and the writing of its owner record.
    const release = async (directory: string, name: string) => {
      try { await unlink(join(directory, name)) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
      try { await rmdir(directory) } catch (error) {
        // Another contender may already have replaced the now-empty directory.
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      }
    }
    try {
      while (!acquired) {
        try {
          await rename(candidate, lock)
          acquired = true
        } catch (error) {
          if (!['ENOTEMPTY', 'EEXIST', ...(process.platform === 'win32' ? ['EPERM'] : [])].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
          let holders: string[] | undefined
          try { holders = await readdir(lock) } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
          if (holders?.length === 1 && /^\d+-[0-9a-f-]+$/.test(holders[0]!)) {
            const owner = holders[0]!
            if (!await processIsRunning(Number(owner.split('-')[0]))) await release(lock, owner)
          }
          if (Date.now() > until) throw new Error('Timed out waiting for the VArgus tmux lock.')
          await delay(25)
        }
      }
      return await action()
    } finally {
      await release(acquired ? lock : candidate, holder)
    }
  }

  private async local(): Promise<string> {
    return (await this.command('show-options', '-t', this.session)).split('\n')
      .filter(line => line.startsWith('status ') || line.startsWith('status-format[')).join('\n')
  }

  private async state(): Promise<State | undefined> {
    try { return JSON.parse(await readFile(join(this.directory, 'state.json'), 'utf8')) as State }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  }

  private save(state: State): Promise<void> {
    return writeFile(join(this.directory, 'state.json'), JSON.stringify(state), { mode: 0o600 })
  }

  private async nativeOptionsSnapshot(mode: 'full' | 'session' | 'status'): Promise<NativeSnapshot> {
    const tag = randomUUID().replaceAll('-', '').slice(0, 12)
    const winPrefix = `__vargus_win_${tag}__`
    const metaPrefix = `__vargus_meta_${tag}__|`
    const args: string[] = []
    const push = (...cmd: string[]) => { if (args.length) args.push(';'); args.push(...cmd) }
    if (mode !== 'status') push('show-options', ...this.sessionArgs())
    if (mode === 'full') {
      // Place list-windows between session and global-window listings so both
      // sections split cleanly without adding an extra separator command.
      push('list-windows', ...this.sessionArgs(), '-F', `${winPrefix}#{window_id}`)
      push('show-options', '-w', '-g', ...this.sessionArgs())
    }
    push('display-message', '-p', ...this.sessionArgs(), `${metaPrefix}${NATIVE_PRESENT}|#{window_width}${mode === 'status' ? '|#{@vargus_native_height}' : ''}`)
    // psmux 3.4.0's show-options listing flattens numeric status heights (2..5)
    // to "status on"; show-options -v status returns the exact value.
    push('show-options', '-v', ...this.sessionArgs(), 'status')
    const text = await this.command(...args)
    const sessionLines: string[] = []
    const windowGlobalLines: string[] = []
    const windows: string[] = []
    let sawWindow = false
    let sawMeta = false
    let present = false
    let windowWidth = 0
    let statusHeightMarker: string | undefined
    let status: string | undefined
    for (const line of text.split(/\r?\n/)) {
      if (sawMeta) {
        if (line) { status = line; break }
      } else if (line.startsWith(metaPrefix)) {
        sawMeta = true
        const parts = line.slice(metaPrefix.length).split('|')
        present = parts[0] === '1'
        windowWidth = Number(parts[1])
        if (mode === 'status' && parts.length > 2) statusHeightMarker = parts.slice(2).join('|')
      } else if (mode === 'full' && line.startsWith(winPrefix)) {
        sawWindow = true
        const id = line.slice(winPrefix.length)
        if (id) windows.push(id)
      } else if (sawWindow) {
        windowGlobalLines.push(line)
      } else if (mode !== 'status') {
        sessionLines.push(line)
      }
    }
    // psmux 3.4.0 wraps string values in show-options with one outer pair of
    // double quotes without escaping internal quotes; show-options -w -g and
    // show-options -p are unquoted (and -p returns only pane-local options).
    const options = parseOptionLines(sessionLines.join('\n'), true)
    if (statusHeightMarker !== undefined) options.set('@vargus_native_height', statusHeightMarker)
    if (status !== undefined) options.set('status', status)
    else options.delete('status')
    return {
      options,
      windowGlobal: parseOptionLines(windowGlobalLines.join('\n'), false),
      windows,
      present,
      windowWidth,
    }
  }

  private nativeGlobalAppendRequired(left: string, snap: Pick<NativeSnapshot, 'options' | 'windowGlobal'>): boolean {
    const options = new Map(snap.options)
    // psmux's session listing omits some global window options, including
    // the separator and bell/last styles. The global window table is complete.
    for (const [key, value] of snap.windowGlobal) options.set(key, value)
    options.set('status-left', left)
    const pending = NATIVE_APPEND_ROOTS.map(name => options.get(name) ?? '')
    const seen = new Set<string>()
    while (pending.length) {
      const value = pending.pop()!
      if (seen.has(value)) continue
      seen.add(value)
      if (value.includes('#(')) return true
      for (const match of value.matchAll(/#\{(?:[ET]:)?(@[\w-]+|[a-z][\w-]+)\}/g)) {
        // psmux resolves an unprefixed user option through @name too.
        const next = options.get(match[1]!) ?? options.get('@' + match[1]!)
        if (next !== undefined) pending.push(next)
      }
    }
    return false
  }

  private async nativeWindowAppendRequired(windows: readonly string[]): Promise<boolean> {
    if (!windows.length) return false
    const hasLocalOverride = (text: string) =>
      text.split(/\r?\n/).some(line => NATIVE_APPEND_ROOTS.some(name => line.startsWith(name + ' ')))
    // psmux's E:window-status-* lookup reads global values. Let its native
    // renderer retain window-local formats/styles instead of rebuilding them.
    const args: string[] = []
    for (const window of windows) {
      if (args.length) args.push(';')
      args.push('show-options', '-w', '-t', this.windowTarget(window))
    }
    try {
      return hasLocalOverride(await this.command(...args))
    } catch {
      // A window may have closed between list-windows and the batched query.
      for (const window of windows) {
        try {
          if (hasLocalOverride(await this.command('show-options', '-w', '-t', this.windowTarget(window)))) return true
        } catch { /* window closed */ }
      }
      return false
    }
  }

  private async nativeAppendRequired(left: string, snapshot?: Pick<NativeSnapshot, 'options' | 'windowGlobal' | 'windows'>): Promise<boolean> {
    const snap = snapshot ?? await this.nativeOptionsSnapshot('full')
    return this.nativeGlobalAppendRequired(left, snap) || await this.nativeWindowAppendRequired(snap.windows)
  }

  private async restoreNativeBase(base: NativeBase, hookToken?: string): Promise<void> {
    const options = parseOptionLines(await this.command('show-options', ...this.sessionArgs()), true)
    const args: string[] = []
    const set = (option: string, value: string) => {
      if (args.length) args.push(';')
      args.push('set-option', ...this.sessionArgs(), option, value)
    }
    const unset = (option: string) => {
      if (args.length) args.push(';')
      args.push('set-option', '-u', ...this.sessionArgs(), option)
    }
    const llenOwned = !hookToken || options.get('@vargus_native_llen') === hookToken
    const rlenOwned = !hookToken || options.get('@vargus_native_rlen') === hookToken
    for (const [option, applied, original, owned] of [
      ['status-left', base.appliedHeader ?? '#{@vargus_header}', base.left, true],
      ['status-left-length', NATIVE_LEFT_LENGTH, base.leftLength, llenOwned],
      ['status-right-length', '0', base.rightLength, rlenOwned],
      ['@vargus_original_left', base.left, base.priorLeftAlias, true],
      ...(base.sharedMark ? [['@vargus_native_layout', base.sharedMark, base.priorLayout ?? '', true] as const] : []),
    ] as const) if (owned && (options.get(option) ?? '') === applied) set(option, original)
    const markers: [string, string, string | undefined][] = hookToken ? [
      ['@vargus_applied_header', base.appliedHeader ?? NATIVE_HEADER, base.priorAppliedHeader],
      ['@vargus_native_llen', hookToken, base.priorLlen],
      ['@vargus_native_rlen', hookToken, base.priorRlen],
    ] : []
    for (const [option, applied, prior] of markers) {
      if (options.get(option) === applied) {
        if (prior === undefined) unset(option)
        else set(option, prior)
      }
    }
    if (base.sharedMark) for (const [option, original] of [
      ['@vargus_line', base.priorSharedLine ?? ''], ['@vargus_header', base.priorSharedHeader ?? ''],
    ]) if ((options.get(option!) ?? '').endsWith(base.sharedMark)) set(option!, original!)
    if (args.length) await this.command(...args)
  }

  private async nativeAppendFallback(): Promise<void> {
    await this.locked(async () => {
      const state = await this.state()
      if (state?.native?.base) {
        await this.restoreNativeBase(state.native.base, state.native.hookToken)
        delete state.native.base
        await this.save(state)
      }
      this.nativeBase = undefined
      this.nativeWindowsKey = ''
      this.nativeWindowCheckedAt = -Infinity
      if (this.nativeRows) delete this.nativeRows.base
      this.published.clear()
    })
  }

  private async publish(changes: { pane?: string; option: string; value: string; unset?: boolean }[], trailing?: readonly string[]): Promise<string> {
    const marker = (change: { value: string; unset?: boolean }) => change.unset ? '\0unset' : change.value
    const changed = changes.filter(change => this.published.get((change.pane ?? '') + '\0' + change.option) !== marker(change))
    if (!changed.length && !trailing?.length) return ''
    const args: string[] = []
    for (const change of changed) {
      if (args.length) args.push(';')
      args.push('set-option', ...(change.unset ? ['-u'] : []), ...(change.pane ? ['-p', '-t', this.paneTarget(change.pane)] : this.sessionArgs()), change.option, ...(change.unset ? [] : [change.value]))
    }
    if (trailing?.length) {
      if (args.length) args.push(';')
      args.push(...trailing)
    }
    // Publish one batch of differences. SetOption already requests a psmux
    // redraw; forcing another refresh sends redundant metadata/full frames.
    const output = await this.command(...args)
    for (const change of changed) this.published.set((change.pane ?? '') + '\0' + change.option, marker(change))
    return output
  }

  private nativeOwnershipReleases(options: Map<string, string>, native = this.nativeRows): { option: string; value: string; unset?: boolean }[] {
    if (!native?.hookToken) return []
    const releases: { option: string; value: string; unset?: boolean }[] = []
    const currentStatus = options.get('status') ?? ''
    const activeStatus = String(native.index + 1)
    if (options.get('@vargus_native_height') === native.hookToken
      && currentStatus && currentStatus !== native.status && currentStatus !== activeStatus) {
      releases.push({ option: '@vargus_native_height', value: native.priorHeight ?? '', unset: native.priorHeight === undefined })
    }
    const base = native.base
    if (base && (options.get('@vargus_native_layout') ?? '') === base.sharedMark) {
      const currentLlen = options.get('status-left-length') ?? ''
      if (options.get('@vargus_native_llen') === native.hookToken
        && currentLlen && currentLlen !== base.leftLength && currentLlen !== NATIVE_LEFT_LENGTH) {
        releases.push({ option: '@vargus_native_llen', value: base.priorLlen ?? '', unset: base.priorLlen === undefined })
      }
      const currentRlen = options.get('status-right-length') ?? ''
      if (options.get('@vargus_native_rlen') === native.hookToken
        && currentRlen && currentRlen !== base.rightLength && currentRlen !== '0') {
        releases.push({ option: '@vargus_native_rlen', value: base.priorRlen ?? '', unset: base.priorRlen === undefined })
      }
    }
    return releases
  }

  private async nativeSlotOwned(index: number): Promise<boolean> {
    if (await this.command('show-options', '-v', ...this.sessionArgs(), '@vargus_native_row') !== String(index)) return false
    const prior = await this.command('show-options', '-v', ...this.sessionArgs(), '@vargus_row_probe')
    // A style-only witness is observable in dump-state without flashing text
    // in the bar. Never reconstruct or assign an existing raw format.
    const witness = `#[fg=#${randomUUID().replaceAll('-', '').slice(0, 6)}]`
    await this.command('set-option', ...this.sessionArgs(), '@vargus_row_probe', witness)
    try {
      const live = JSON.parse(await this.command('dump-state', ...this.sessionArgs())) as { status_format: string[] }
      const rendered = live.status_format[index]
      if (!rendered?.endsWith(witness)) return false
      const line = await this.command('display-message', '-p', ...this.sessionArgs(), ROW)
      if (rendered === line + witness) return true
      // Earlier releases reserved a slot containing just the plain line and witness.
      return rendered === await this.command('display-message', '-p', ...this.sessionArgs(), '#{@vargus_line}') + witness
    } finally {
      if (prior) await this.command('set-option', ...this.sessionArgs(), '@vargus_row_probe', prior)
      else await this.command('set-option', '-u', ...this.sessionArgs(), '@vargus_row_probe')
    }
  }

  private async clearOwner(owner: Owner): Promise<void> {
    try {
      const target = this.paneTarget(owner.pane)
      if (await this.command('show-options', '-p', '-v', '-t', target, '@vargus_owner') !== owner.token) return
      const inherited = (value: string | undefined) => value === undefined || (process.platform === 'win32'
        && (value === '' || (!!owner.inheritedMark && value.endsWith(owner.inheritedMark))))
      const args: string[] = []
      const push = (...cmd: string[]) => { if (args.length) args.push(';'); args.push(...cmd) }
      if (owner.priorFreshness) for (const name of freshnessOptions) {
        const prior = owner.priorFreshness[name]
        if (prior === undefined) push('set-option', '-p', '-u', '-t', target, name)
        else push('set-option', '-p', '-t', target, name, prior)
      }
      if (inherited(owner.priorLine)) push('set-option', '-p', '-u', '-t', target, '@vargus_line')
      else push('set-option', '-p', '-t', target, '@vargus_line', owner.priorLine!)
      if (process.platform === 'win32') {
        if (inherited(owner.priorHeader)) push('set-option', '-p', '-u', '-t', target, '@vargus_header')
        else push('set-option', '-p', '-t', target, '@vargus_header', owner.priorHeader!)
      }
      push('set-option', '-p', '-u', '-t', target, '@vargus_owner')
      await this.command(...args)
    } catch { /* the pane may already have been closed */ }
  }

  private async prune(state: State): Promise<void> {
    const live: Owner[] = []
    for (const owner of state.owners) {
      if (await processIsRunning(owner.pid)) live.push(owner)
      else await this.clearOwner(owner)
    }
    state.owners = live
  }

  // Reconcile the selected window without shifting raw native custom formats.
  private async selectRows(state: State): Promise<void> {
    if (state.native?.rows) await this.selectNativeHeight(state.native)
    if (state.windowRows) await this.command('if-shell', '-F', '-t', this.session,
      ...state.windowRows.command)
  }

  private async selectNativeHeight(native: NativeState): Promise<void> {
    // psmux's #{status} and show-options listing lose numeric heights; read
    // show-options -v status (plus session options when reconciling a scalar bar).
    const snap = await this.nativeOptionsSnapshot(native.base ? 'session' : 'status')
    const changes = nativeHeightChanges(native, snap.options, snap.present)
    const releases = this.nativeOwnershipReleases(snap.options, native)
    if (!changes.length && !releases.length) return
    const args: string[] = []
    for (const [option, value] of changes) {
      if (args.length) args.push(';')
      args.push('set-option', ...this.sessionArgs(), option, value)
    }
    for (const release of releases) {
      if (args.length) args.push(';')
      args.push('set-option', ...(release.unset ? ['-u'] : []), ...this.sessionArgs(), release.option, ...(release.unset ? [] : [release.value]))
    }
    await this.command(...args)
  }

  // Retained for pre-upgrade sessions whose select-rows.mjs hook callback still
  // imports this entrypoint; new attachments use in-server if-shell -F hooks.
  static async selectNativeRows(socket: string, session: string, directory: string): Promise<void> {
    const output = new TmuxOutput(socket, '%0', undefined, session)
    output.directory = directory
    await output.locked(async () => {
      const state = await output.state()
      if (state?.native?.rows) await output.selectRows(state)
    })
  }

  private nativeHookEntries(text: string, event: string): [string, string][] {
    return text.split(/\r?\n/).flatMap(line => {
      const at = line.indexOf(' -> '), name = line.slice(0, at)
      return at >= 0 && (name === event || new RegExp(`^${event}\\[\\d+\\]$`).test(name))
        ? [[name, line.slice(at + 4)] as [string, string]] : []
    })
  }

  private nativeHooks(text: string, event: string, owned: string, prior: [string, string][]): string[] | undefined {
    const entries = this.nativeHookEntries(text, event)
    const witnesses = entries.filter(([, command]) => command === owned)
    if (witnesses.length !== 1) return undefined
    const name = witnesses[0]![0]
    const index = name === event ? 0 : Number(name.slice(event.length + 1, -1))
    // A pre-install singleton names the real hook directly. Otherwise our
    // appended index bounds the old real vector; higher old labels are literals.
    const singleton = prior.some(([name]) => name === event)
    for (const [name, command] of prior.filter(([name]) => name !== event
      && (singleton || Number(name.slice(event.length + 1, -1)) >= index))) {
      const at = entries.findIndex(entry => entry[0] === name && entry[1] === command)
      if (at >= 0) entries.splice(at, 1)
    }
    const single = entries.find(([name]) => name === event)
    if (single) return [single[1]]
    // Later user edits can introduce another collision. Keep that event intact
    // instead of guessing; its callback becomes inert after the state is removed.
    if (new Set(entries.map(([name]) => name)).size !== entries.length) return undefined
    const commands: string[] = []
    for (let i = 0; ; i++) {
      const entry = entries.find(([name]) => name === `${event}[${i}]`)
      if (!entry) return commands
      commands.push(entry[1])
    }
  }

  private async installNativeRows(state: State): Promise<void> {
    const native = state.native!
    native.rows = { command: nativeRowHookCommand(native), hooks: [], prior: {} }
    // psmux has one hook table per server/session. Indexed names are literal;
    // append to its command vector instead, and remove only our exact command.
    const before = await this.command('show-hooks', ...this.sessionArgs())
    for (const event of NATIVE_ROW_HOOKS) {
      const entries = this.nativeHookEntries(before, event)
      // A vector already mixed with colliding literal names is unreadable.
      // Leave it alone; normal rendering still reconciles window height.
      if (new Set(entries.map(([name]) => name)).size !== entries.length) continue
      native.rows.prior[event] = entries
      native.rows.hooks.push([event, native.rows.command])
    }
    await this.save(state)
    // psmux takes a hook's command from the entire raw request line. Batching
    // set-hook would store the remaining batch inside the first hook.
    for (const [event, command] of native.rows.hooks) await this.command('set-hook', ...this.sessionArgs(), '-a', event, command)
  }

  private async restoreNativeHooks(rows: NativeRows): Promise<void> {
    const text = await this.command('show-hooks', ...this.sessionArgs())
    for (const [event, owned] of rows.hooks) {
      const current = this.nativeHooks(text, event, owned, rows.prior[event] ?? [])
      if (!current?.includes(owned)) continue
      await this.command('set-hook', ...this.sessionArgs(), '-u', event)
      for (const command of current.filter(command => command !== owned)) await this.command('set-hook', ...this.sessionArgs(), '-a', event, command)
    }
  }

  private async disableNativeHooks(native: NativeState): Promise<boolean> {
    if (!native.hookToken) return true
    const options = parseOptionLines(await this.command('show-options', ...this.sessionArgs()), true)
    const heightOwned = options.get('@vargus_native_height') === native.hookToken
    if (options.get('@vargus_native_hooks') === native.hookToken) {
      if (native.priorHooks === undefined) await this.command('set-option', '-u', ...this.sessionArgs(), '@vargus_native_hooks')
      else await this.command('set-option', ...this.sessionArgs(), '@vargus_native_hooks', native.priorHooks)
    }
    return heightOwned
  }

  private async restore(state: State): Promise<void> {
    if (state.native) {
      const { status, index, base, hookToken, priorHeight } = state.native
      // Disable in-server hooks first so any retained or in-flight hook is an
      // instant no-op before removing hooks and restoring status options.
      // Keep @vargus_native_height until status is restored so retries stay idempotent.
      const heightOwned = await this.disableNativeHooks(state.native)
      if (state.native.rows) await this.restoreNativeHooks(state.native.rows)
      const current = await this.command('show-options', '-v', ...this.sessionArgs(), 'status')
      const clearHeight = hookToken && heightOwned
        ? (priorHeight === undefined
          ? ['set-option', '-u', ...this.sessionArgs(), '@vargus_native_height']
          : ['set-option', ...this.sessionArgs(), '@vargus_native_height', priorHeight])
        : []
      if (heightOwned && current === String(index + 1)
        && await this.nativeSlotOwned(index)) {
        // Keep the raw owned slot hidden for a later activation. Clearing an
        // expanded-empty slot could erase an unrelated user's expression.
        await this.command(
          'set-option', ...this.sessionArgs(), 'status', status,
          ...(clearHeight.length ? [';', ...clearHeight] : []),
        )
      } else {
        if (current !== status) console.error('VArgus: psmux status options no longer match its attachment; kept them.')
        if (clearHeight.length) await this.command(...clearHeight)
      }
      if (base) await this.restoreNativeBase(base, hookToken)
      await unlink(join(this.directory, 'state.json'))
      return
    }
    if (state.windowRows) {
      for (const [name, applied] of state.windowRows.hooks) {
        if (await this.command('show-hooks', '-t', this.session, name) === applied)
          await this.command('set-hook', '-u', '-t', this.session, name)
        const event = name.split('[')[0]!
        if (!(await this.command('show-hooks', '-t', this.session, event)).includes('[')) {
          if (state.windowRows.emptyHooks.includes(event)) await this.command('set-hook', '-t', this.session, event, '')
          else await this.command('set-hook', '-u', '-t', this.session, event)
        }
      }
    }
    const local = await this.local()
    const comparable = state.windowRows
      ? local.replace(/^status (?:on|off|[0-5])$/m, line =>
        line === `status ${state.windowRows!.status}` ? `status ${state.windowRows!.active}` : line)
      : local
    if (comparable === state.applied) {
      // source-file reads the server's own quoted option values. It never gets
      // line content, paths from the repository, or shell-expanded strings.
      const script = [
        `set-option -u -t '${this.session}' status-format`,
        `set-option -u -t '${this.session}' status`,
        ...state.backup.split('\n').filter(Boolean).map(line => `set-option -t '${this.session}' ${line}`),
      ].join('\n') + '\n'
      const file = join(this.directory, 'restore.tmux')
      await writeFile(file, script, { mode: 0o600 })
      await this.command('source-file', file)
      await unlink(file)
    } else {
      console.error('VArgus: tmux status options changed while running; kept your newer settings.')
    }
    // A retained conditional format still needs its original-format aliases.
    for (const [name, value] of comparable === state.applied ? state.windowRows?.aliases ?? [] : []) {
      if (await this.command('show-options', '-v', '-t', this.session, name) === value)
        await this.command('set-option', '-u', '-t', this.session, name)
    }
    await unlink(join(this.directory, 'state.json'))
  }

  async attach(): Promise<void> {
    await this.locked(async () => {
      let state = await this.state()
      if (state) {
        this.nativeBase = state.native?.base
        await this.prune(state)
        if (!state.owners.length) { await this.restore(state); state = undefined }
      }
      if (state?.owners.some(owner => owner.pane === this.pane)) throw new Error('VArgus is already running in this pane.')
      let attachedWindowsKey = ''
      let attachedWindowCheckedAt = -Infinity
      const paneTarget = this.paneTarget()
      let posixSetupHandled = false
      let posixStateMutated = false
      try {
        this.owner.priorLine = undefined
        this.owner.priorHeader = undefined
        this.owner.priorFreshness = {}
        if (process.platform !== 'win32') {
          const queryArgs: string[] = []
          for (const name of ['@vargus_line', ...freshnessOptions]) {
            if (queryArgs.length) queryArgs.push(';')
            queryArgs.push('show-options', '-p', '-q', '-t', paneTarget, name)
          }
          const paneOptions = new Set(
            (await this.command(...queryArgs))
              .split('\n')
              .map(line => line.split(' ', 1)[0]!)
              .filter(Boolean),
          )
          if (paneOptions.has('@vargus_line')) {
            try { this.owner.priorLine = await this.command('show-options', '-p', '-v', '-t', paneTarget, '@vargus_line') } catch { /* unset */ }
          }
          for (const name of freshnessOptions) {
            if (!paneOptions.has(name)) continue
            try {
              this.owner.priorFreshness[name] = await this.command('show-options', '-p', '-v', '-t', paneTarget, name)
            } catch { /* no pane-local override */ }
          }
        }
        if (!state) {
          if (process.platform === 'win32') {
            const snap = await this.nativeOptionsSnapshot('full')
            const status = snap.options.get('status') ?? 'on'
            const rows = status === 'off' ? 0 : status === 'on' ? 1 : Number(status)
            if (rows >= 5) throw new Error('tmux already uses its maximum status rows; VArgus did not change them.')
            // psmux 3.4.0 renders status-format[] but cannot read its raw values
            // through show-options. Append after the existing rows; do not shift
            // or reconstruct those formats from expanded display text.
            const live = JSON.parse(await this.command('dump-state', ...this.sessionArgs())) as { status_format: string[] }
            const index = Math.max(1, rows)
            const existing = live.status_format.length > index
            if (existing && !await this.nativeSlotOwned(index)) throw new Error('psmux has an existing inactive status slot; VArgus did not overwrite its raw format.')
            const hookToken = randomUUID().replaceAll('-', '').slice(0, 12)
            const priorHooks = snap.options.get('@vargus_native_hooks')
            const priorHeight = snap.options.get('@vargus_native_height')
            let base: NativeBase | undefined
            if (rows <= 1 && !live.status_format[0]) {
              const left = snap.options.get('status-left') ?? ''
              if (!await this.nativeAppendRequired(left, snap)) {
              attachedWindowsKey = snap.windows.join('\0')
              attachedWindowCheckedAt = Date.now()
              const leftLength = snap.options.get('status-left-length') ?? ''
              const rightLength = snap.options.get('status-right-length') ?? ''
              const priorLeftAlias = snap.options.get('@vargus_original_left') ?? ''
              const priorAppliedHeader = snap.options.get('@vargus_applied_header')
              const priorLlen = snap.options.get('@vargus_native_llen')
              const priorRlen = snap.options.get('@vargus_native_rlen')
              const flagStyle = '#[#{?window_bell_flag,#{E:window-status-bell-style},#{?window_activity_flag,#{E:window-status-activity-style},#{?window_last_flag,#{E:window-status-last-style},default}}}]'
              const inactive = '#[#{E:window-status-style}]' + flagStyle + '#[range=window|#{window_index}]#{E:window-status-format}#[range=none]#{E:window-status-separator}'
              const active = '#[#{E:window-status-current-style}]#[range=window|#{window_index}]#{E:window-status-current-format}#[range=none]#{E:window-status-separator}'
              const template = `#[align=left]#[#{E:status-left-style}]#{=${leftLength}:#{E:@vargus_original_left}}#[default]#{W:${inactive},${active}}#[align=right]#[#{E:status-right-style}]#{=${rightLength}:#{T:status-right}}#[default]`
              const priorSharedLine = snap.options.get('@vargus_line') ?? ''
              const priorSharedHeader = snap.options.get('@vargus_header') ?? ''
              const priorLayout = snap.options.get('@vargus_native_layout') ?? ''
              const sharedMark = `#[fg=#${randomUUID().replaceAll('-', '').slice(0, 6)}]`
              base = { appliedHeader: NATIVE_HEADER, priorAppliedHeader, left, leftLength, rightLength, priorLeftAlias, template, sharedMark, priorSharedLine, priorSharedHeader, priorLayout, priorLlen, priorRlen }
              }
            }
            state = { owners: [], backup: '', applied: '', native: { status, index, base, hookToken, priorHooks, priorHeight } }
            await this.save(state)
            if (!existing) {
              // Publish ownership before the first assignment. A setup failure
              // can then identify and reuse the reserved slot on its next try.
              await this.command('set-option', ...this.sessionArgs(), '@vargus_native_row', String(index),
                ';', 'set-option', ...this.sessionArgs(), `status-format[${index}]`, NATIVE_ROW)
            } else {
              await this.command('set-option', ...this.sessionArgs(), `status-format[${index}]`, NATIVE_ROW)
            }
            if (base) {
              // Publish ownership markers before scalar options so partial setup
              // rollback can restore every modified length option cleanly.
              await this.command(
                'set-option', ...this.sessionArgs(), '@vargus_original_left', base.left, ';',
                'set-option', ...this.sessionArgs(), '@vargus_applied_header', NATIVE_HEADER, ';',
                'set-option', ...this.sessionArgs(), '@vargus_native_layout', base.sharedMark!, ';',
                'set-option', ...this.sessionArgs(), '@vargus_native_llen', hookToken, ';',
                'set-option', ...this.sessionArgs(), '@vargus_native_rlen', hookToken, ';',
                'set-option', ...this.sessionArgs(), 'status-left', NATIVE_HEADER, ';',
                'set-option', ...this.sessionArgs(), 'status-left-length', NATIVE_LEFT_LENGTH, ';',
                'set-option', ...this.sessionArgs(), 'status-right-length', '0',
              )
            }
            await this.command(
              'set-option', ...this.sessionArgs(), '@vargus_native_hooks', hookToken, ';',
              'set-option', ...this.sessionArgs(), '@vargus_native_height', hookToken, ';',
              'set-option', ...this.sessionArgs(), 'status', String(index + 1),
            )
            await this.installNativeRows(state)
          } else {
          const status = await this.command('show-options', '-A', '-v', '-t', this.session, 'status')
          const rows = status === 'off' ? 0 : status === 'on' ? 1 : Number(status)
          if (rows >= 5) throw new Error('tmux already uses its maximum status rows; VArgus did not change them.')
          const originals: string[] = []
          for (let i = 0; i < rows; i++) originals.push(await this.command('show-options', '-A', '-v', '-t', this.session, `status-format[${i}]`))
          const backup = await this.local()
          state = { owners: [], backup, applied: '' }
          try {
            const active = rows === 0 ? 'on' : String(rows + 1)
            const present = '#{!=:#{P:#{@vargus_owner}},}'
            const prefix = '@vargus_original_' + randomUUID().replaceAll('-', '')
            const aliases: [string, string][] = originals.map((value, i) => [`${prefix}_${i}`, value])
            // Keep a custom bar's format expansion (including shell jobs) in
            // tmux; VArgus never evaluates or reconstructs its rendered text.
            state.windowRows = { emptyHooks: [], status, active, aliases, hooks: [], command: [] }
            const setupArgs: string[] = []
            const pushSetup = (...cmd: string[]) => { if (setupArgs.length) setupArgs.push(';'); setupArgs.push(...cmd) }
            for (const [name, value] of aliases) pushSetup('set-option', '-t', this.session, name, value)
            const original = (i: number) => aliases[i] ? `#{E:${aliases[i]![0]}}` : ''
            for (let i = 0; i <= rows; i++) pushSetup('set-option', '-t', this.session,
              `status-format[${i}]`, `#{?${present},${i === 0 ? ROW : original(i - 1)},${original(i)}}`)
            pushSetup('set-option', '-t', this.session, 'status', active)
            await this.command(...setupArgs)
            const allowed = `#{||:#{==:#{status},${status}},#{==:#{status},${active}}}`
            const choose = `if-shell -F -t '${this.session}' '${present}' "set-option -t '${this.session}' status ${active}" "set-option -t '${this.session}' status ${status}"`
            state.windowRows.command = [allowed, choose]
            // Appended hook entries preserve existing user hooks. Record the
            // server's serialized value so cleanup also respects later edits.
            for (const event of ['session-window-changed', 'window-pane-changed']) {
              let existing = await this.command('show-hooks', '-t', this.session, event)
              if (existing === event) state.windowRows.emptyHooks.push(event)
              if (!existing) {
                // A local hook array shadows the global array. Copy inherited
                // entries first, then remove unchanged copies on shutdown.
                existing = await this.command('show-hooks', '-g', event)
                const file = join(this.directory, 'hooks.tmux')
                for (const line of existing.split('\n').filter(line => line.startsWith(event + '['))) {
                  const name = line.slice(0, line.indexOf(' '))
                  const command = line.slice(name.length + 1).replaceAll("'", "'\\''")
                  await writeFile(file, `set-hook -t '${this.session}' ${name} '${command}'\n`, { mode: 0o600 })
                  await this.command('source-file', file)
                  state.windowRows.hooks.push([name, await this.command('show-hooks', '-t', this.session, name)])
                }
                await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
              }
              let index = 1000
              while (existing.includes(`${event}[${index}]`)) index++
              const name = `${event}[${index}]`
              await this.command('set-hook', '-t', this.session, name, `if-shell -F -t '${this.session}' '${allowed}' '${choose.replaceAll("'", "'\\''")}'`)
              state.windowRows.hooks.push([name, await this.command('show-hooks', '-t', this.session, name)])
            }
            state.applied = await this.local()
            await this.save(state)
            posixStateMutated = true
          } catch (error) {
            posixSetupHandled = true
            state.applied = await this.local()
            await this.save(state)
            await this.restore(state)
            throw error
          }
          }
        }
        if (process.platform === 'win32') {
          // psmux 3.4.0 show-options -p emits unquoted pane-local options only.
          const paneOptions = parseOptionLines(await this.command('show-options', '-p', '-t', paneTarget), false)
          this.owner.priorLine = paneOptions.get('@vargus_line')
          this.owner.priorHeader = paneOptions.get('@vargus_header')
          for (const name of freshnessOptions) {
            const value = paneOptions.get(name)
            if (value) this.owner.priorFreshness[name] = value
          }
        }
        this.owner.inheritedMark = state.native?.base?.sharedMark
        state.owners.push(this.owner)
        await this.save(state)
        posixStateMutated = true
        this.nativeBase = state.native?.base
        this.nativeWindowsKey = attachedWindowsKey
        this.nativeWindowCheckedAt = attachedWindowCheckedAt
        this.nativeRows = state.native?.rows ? state.native : undefined
        this.published.clear()
        this.attached = true
        await this.command('set-option', '-p', '-t', paneTarget, '@vargus_owner', this.owner.token)
        await this.selectRows(state)
      } catch (error) {
        if (process.platform === 'win32' && state?.native) {
          this.attached = false
          this.nativeBase = undefined
          this.nativeWindowsKey = ''
          this.nativeWindowCheckedAt = -Infinity
          this.nativeRows = undefined
          this.published.clear()
          await this.clearOwner(this.owner)
          state.owners = state.owners.filter(owner => owner.token !== this.owner.token)
          // Retain an ownerless recovery record if restoration itself fails.
          await this.save(state)
          if (!state.owners.length) await this.restore(state)
        } else if (process.platform !== 'win32' && state && posixStateMutated && !posixSetupHandled) {
          this.attached = false
          this.published.clear()
          await this.clearOwner(this.owner)
          state.owners = state.owners.filter(owner => owner.token !== this.owner.token)
          // Retain an ownerless recovery record if restoration itself fails.
          await this.save(state)
          if (!state.owners.length) await this.restore(state)
          else await this.selectRows(state)
        }
        throw error
      }
    })
  }

  async width(): Promise<number> {
    const target = process.platform === 'win32' ? this.sessionArgs() : ['-t', this.pane]
    return Math.max(0, Number(await this.command('display-message', '-p', ...target, '#{window_width}')) - TMUX_PADDING.length)
  }

  async reconcile(): Promise<void> {
    if (process.platform !== 'win32' || !this.attached || !this.nativeRows) return
    const snap = await this.nativeOptionsSnapshot(this.nativeBase ? 'session' : 'status')
    if (this.nativeBase?.sharedMark && (snap.options.get('@vargus_native_layout') ?? '') !== this.nativeBase.sharedMark) {
      this.nativeBase = undefined
      this.nativeWindowsKey = ''
      this.nativeWindowCheckedAt = -Infinity
      delete this.nativeRows.base
      this.published.clear()
    }
    const releases = this.nativeOwnershipReleases(snap.options)
    if (releases.length) await this.publish(releases)
    if (nativeHeightChanges(this.nativeRows, snap.options, snap.present).length > 0) {
      await this.locked(() => this.selectNativeHeight(this.nativeRows!))
    }
  }

  async update(ansi: string, availableWidth?: number, staleStyle?: StaleStyle, parts?: readonly Part[]): Promise<void> {
    const changes: { pane?: string; option: string; value: string; unset?: boolean }[] = []
    let nativeSnap: NativeSnapshot | undefined
    let fellBack = false
    if (process.platform === 'win32') {
      nativeSnap = await this.nativeOptionsSnapshot(this.nativeBase ? 'full' : 'status')
      // NativeBase is immutable for an attachment and captured under its lock.
      // A render must not read the shared JSON while another owner saves it.
      if (this.nativeBase?.sharedMark && (nativeSnap.options.get('@vargus_native_layout') ?? '') !== this.nativeBase.sharedMark) {
        this.nativeBase = undefined
        this.nativeWindowsKey = ''
        this.nativeWindowCheckedAt = -Infinity
        if (this.nativeRows) delete this.nativeRows.base
        this.published.clear()
      }
      if (this.nativeBase) {
        let needAppend = this.nativeGlobalAppendRequired(this.nativeBase.left, nativeSnap)
        if (!needAppend) {
          const now = Date.now()
          const windowsKey = nativeSnap.windows.join('\0')
          if (windowsKey !== this.nativeWindowsKey || now < this.nativeWindowCheckedAt || now >= this.nativeWindowCheckedAt + NATIVE_WINDOW_CHECK_MS) {
            needAppend = await this.nativeWindowAppendRequired(nativeSnap.windows)
            if (!needAppend) {
              this.nativeWindowsKey = windowsKey
              this.nativeWindowCheckedAt = now
            }
          }
        }
        if (needAppend) {
          await this.nativeAppendFallback()
          fellBack = true
        }
      }
      changes.push(...this.nativeOwnershipReleases(nativeSnap.options))
    }
    const columns = availableWidth ?? (nativeSnap ? Math.max(0, nativeSnap.windowWidth - TMUX_PADDING.length) : await this.width())
    const stale = parts ? staleParts(parts, columns, staleStyle) : staleLine(ansi, columns, staleStyle)
    if (this.nativeBase) {
      const base = this.nativeBase
      const width = columns + TMUX_PADDING.length
      const text = ansiRuns(ansi).map(run => run.text).join('')
      const line = tmuxLine(ansi) + ' '.repeat(Math.max(0, width - stringWidth(text) - (text ? TMUX_PADDING.length : 0)))
      const staleHeader = tmuxLine(stale) + ' '.repeat(Math.max(0, columns - stringWidth(stale)))
      changes.push({ pane: this.pane, option: '@vargus_header', value: line },
        { pane: this.pane, option: '@vargus_stale', value: staleHeader })
      const original = await this.command('display-message', '-p', ...this.sessionArgs(), base.template)
      changes.push({ pane: this.pane, option: '@vargus_line', value: original })
      if (base.sharedMark) {
        const activeWidth = nativeSnap!.windowWidth
        changes.push({ option: '@vargus_header', value: ' '.repeat(activeWidth) + base.sharedMark })
        changes.push({ option: '@vargus_line', value: original + base.sharedMark })
      }
    } else changes.push({ pane: this.pane, option: '@vargus_line', value: tmuxLine(ansi) },
      { pane: this.pane, option: '@vargus_stale', value: tmuxLine(stale) })
    const deadline = ansi ? String(Math.ceil((Date.now() + REFRESH_GRACE_MS) / 1000)) : ''
    changes.push({ pane: this.pane, option: '@vargus_clock', value: '%s' },
      { pane: this.pane, option: '@vargus_deadline', value: this.nativeBase ? '' : deadline },
      { pane: this.pane, option: '@vargus_header_deadline', value: this.nativeBase ? deadline : '' })
    const clientPrefix = process.platform === 'win32'
      ? ''
      : `__vargus_client_${randomUUID().replaceAll('-', '').slice(0, 12)}__|`
    const listed = await this.publish(
      changes,
      clientPrefix ? ['list-clients', '-t', this.session, '-F', `${clientPrefix}#{client_name}`] : undefined,
    )
    if (process.platform === 'win32') {
      // Some psmux pane-targeted window routes omit the selection hook.
      // Reconcile under the lifecycle lock only when the snapshot shows drift.
      if (this.nativeRows && (fellBack || nativeHeightChanges(this.nativeRows, nativeSnap!.options, nativeSnap!.present).length > 0)) {
        await this.locked(() => this.selectNativeHeight(this.nativeRows!))
      }
      return
    }
    const clients = listed.split('\n')
      .filter(line => line.startsWith(clientPrefix))
      .map(line => line.slice(clientPrefix.length))
      .filter(Boolean)
    if (!clients.length) return
    const refreshArgs: string[] = []
    for (const client of clients) {
      if (refreshArgs.length) refreshArgs.push(';')
      refreshArgs.push('refresh-client', '-S', '-t', client)
    }
    await this.command(...refreshArgs)
  }

  async detach(): Promise<void> {
    if (!this.attached) return
    await this.locked(async () => {
      const state = await this.state()
      if (!state) return
      await this.clearOwner(this.owner)
      state.owners = state.owners.filter(owner => owner.token !== this.owner.token)
      await this.prune(state)
      if (state.owners.length) { await this.save(state); await this.selectRows(state) }
      else await this.restore(state)
    })
    this.attached = false
    this.nativeBase = undefined
    this.nativeWindowsKey = ''
    this.nativeWindowCheckedAt = -Infinity
    this.nativeRows = undefined
  }

  async cleanupAbandoned(): Promise<void> {
    await this.locked(async () => {
      const state = await this.state()
      if (!state) return
      await this.prune(state)
      if (state.owners.length) { await this.save(state); await this.selectRows(state) }
      else await this.restore(state)
    })
  }

  async reset(): Promise<void> {
    await this.locked(async () => {
      const state = await this.state()
      if (!state) return
      await this.prune(state)
      if (state.owners.length) throw new Error('VArgus is still running; run !vargus off or exit Codex before resetting the row.')
      await this.restore(state)
    })
  }
}
