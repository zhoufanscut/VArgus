import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { rm, mkdir, writeFile, readdir, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { savedFooter, restoreFooter, footerIdentity } from '../../hosts/codex/footer.ts'
import { resolveCodexOptions, workerOptions } from '../../hosts/codex/options.ts'
import { mergeOptionLayers } from '../../options.ts'
import { readCheckoutOptionsSafe, readOptionsFile } from '../../node/options.ts'
import { findRollout, RolloutReader } from '../../hosts/codex/rollout.ts'
import { TmuxOutput } from '../../outputs/tmux/client.ts'
import { applicationArguments } from '../../outputs/tmux/process.ts'
import { applicationTarget, parsePaneTarget, type Target } from '../../outputs/tmux/target.ts'
import { withControlLock } from '../lock.ts'
import { startupControl, startupTarget, hasStartupState, startupSuppressed } from './startup.ts'
import {
  backups, controlRoot, findFooterBackup, footerPath, footerRoot, json, legacyTarget, recordPath, replyPath, requestPath, running,
  sameTarget, save, stopPath, workerVersion, type FooterBackup, type Running, type Spec,
} from './state.ts'

type Recovery = { version: 1; spec: Spec }
const recoveryPath = (target: Target) => recordPath(target) + '.reload'

async function matchesWorker(current: Pick<Running, 'pid' | 'token'>): Promise<boolean> {
  if (!running(current.pid)) return false
  // Retain the original token check when migrating a pre-follow worker.
  try {
    const args = await applicationArguments(current.pid)
    return args.includes('__row') && args.includes(`"token":"${current.token}"`)
  } catch (error) {
    if ((error as any).code !== 1) throw error
    return false
  }
}

async function readRunning(file: string): Promise<Running | undefined> {
  const r = await json<Running>(file)
  return r && await matchesWorker(r) ? r : undefined
}

export async function findRunningRecord(target: Target): Promise<Running | undefined> {
  const direct = await readRunning(recordPath(target))
  if (direct) return direct
  const legacy = legacyTarget(target)
  if (!legacy) return
  const older = await readRunning(recordPath(legacy))
  return older && sameTarget(older.target, target) ? older : undefined
}

export async function findRecovery(target: Target): Promise<Recovery | undefined> {
  const direct = await json<Recovery>(recoveryPath(target))
  if (direct) return direct
  const legacy = legacyTarget(target)
  if (!legacy) return
  const older = await json<Recovery>(recoveryPath(legacy))
  return older && sameTarget(older.spec.target, target) ? older : undefined
}

export async function removeRecovery(target: Target): Promise<void> {
  await rm(recoveryPath(target), { force: true })
  const legacy = legacyTarget(target)
  if (!legacy) return
  const legacyFile = recoveryPath(legacy)
  const older = await json<Recovery>(legacyFile)
  if (older && sameTarget(older.spec.target, target)) await rm(legacyFile, { force: true })
}

export async function stopWorker(current: Running, termTimeoutMs = 6000, killTimeoutMs = 2000): Promise<void> {
  const file = recordPath(current.target)
  const check = async (): Promise<boolean> => {
    const live = await readRunning(file)
    if (!live) return false
    if (live.pid !== current.pid || live.token !== current.token) {
      throw new Error('VArgus helper changed before it could be stopped; retry.')
    }
    return true
  }
  const checkForKill = async (): Promise<boolean> => {
    const live = await readRunning(file)
    if (live) {
      if (live.pid !== current.pid || live.token !== current.token) {
        throw new Error('VArgus helper changed before it could be stopped; retry.')
      }
      return true
    }
    return matchesWorker(current)
  }
  const pollStillOwned = async (): Promise<boolean> => {
    const live = await json<Running>(file)
    if (!live) return matchesWorker(current)
    if (live.pid !== current.pid || live.token !== current.token) return check()
    return running(current.pid)
  }
  const waitStopped = async (timeoutMs: number): Promise<boolean> => {
    const until = Date.now() + timeoutMs
    while (await pollStillOwned()) {
      if (Date.now() >= until) return true
      await delay(50)
    }
    return false
  }
  const signal = async (sig: 'SIGTERM' | 'SIGKILL', timeoutMs: number): Promise<boolean> => {
    try { process.kill(current.pid, sig) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      return false
    }
    return waitStopped(timeoutMs)
  }
  if (!await check()) return
  const stop = stopPath(current)
  try {
    // On Windows process.kill(..., 'SIGTERM') calls TerminateProcess immediately;
    // request graceful shutdown via a token-scoped stop file first so the worker
    // runs its finally detach/cleanup before escalating to a forced kill.
    const aliveAfterGraceful = process.platform === 'win32'
      ? (await save(stop, { pid: current.pid, token: current.token }), await waitStopped(termTimeoutMs))
      : await signal('SIGTERM', termTimeoutMs)
    if (aliveAfterGraceful && await checkForKill() && await signal('SIGKILL', killTimeoutMs)) {
      throw new Error('VArgus did not finish stopping; retry shortly.')
    }
  } finally {
    if (process.platform === 'win32') await rm(stop, { force: true })
  }
}
async function request(current: Running, action: 'on' | 'off'): Promise<Running | undefined> {
  const id = randomBytes(16).toString('hex'), path = requestPath(current)
  const lock = path + '.lock'
  return withControlLock(lock, async () => {
    const until = Date.now() + 12000
    try {
      // Publish a complete request; the worker is the sole writer of runtime state.
      const temporary = path + '.' + id
      await writeFile(temporary, JSON.stringify({ id, action }), { mode: 0o600 })
      await rename(temporary, path)
      const completed = async () => {
        const reply = await json<Running & { failed?: string }>(replyPath(id))
        if (reply?.failed) throw new Error(reply.failed)
        return reply
      }
      while (Date.now() < until) {
        const reply = await completed()
        if (reply) return reply
        if (!await readRunning(recordPath(current.target))) {
          // A restore helper can acknowledge and exit between the two reads.
          const final = await completed()
          if (final) return final
          if (action === 'on') return
          throw new Error('VArgus helper exited before confirming the control; retry.')
        }
        await delay(50)
      }
      throw new Error('VArgus control timed out; inspect !vargus status before retrying.')
    } finally { await rm(replyPath(id), { force: true }) }
  })
}
const paneLabel = (target: Target) => target.session ? `${target.session}:${target.pane}` : target.pane
function description(r: Running): string {
  if (r.mode === 'restore') return `VArgus is off; ${r.pending ?? 0} footer(s) pending restoration on next visit.${r.error ? ' ' + r.error : ''}`
  return `VArgus is on in ${paneLabel(r.target)} (thread ${r.selected ?? 'unknown'}).${r.error ? ' ' + r.error : ''}`
}

const CODEX_CONTROL_HELP = `Usage (Codex CLI only):
  vargus on|off|status|reload [--pane [SESSION:]%ID] [--session SESSION] [--socket PATH] [--theme NAME] [--config FILE]

Controls VArgus's tmux/psmux helper for Codex CLI (run as !vargus ... inside Codex).
Edits to vargus.jsonc apply automatically across all four hosts; --theme and
--config FILE (JSON or JSONC) override vargus.jsonc for this helper.

Other hosts use their native controls:
  OmO Native:      /vargus on|off|status|config, /reload after code updates
  Claude Code:     /config for options, /plugin to toggle, /reload-plugins after code updates
  Antigravity CLI: /statusline on|off|delete (picks up code and config updates automatically)`

export async function standalone(args: string[], automatic = false): Promise<number> {
  const [action, ...flags] = args
  if (flags.length === 1 && (flags[0] === '--help' || flags[0] === '-h')) {
    console.log(CODEX_CONTROL_HELP)
    return 0
  }
  let socket: string | undefined, pane: string | undefined, session: string | undefined
  let options: Record<string, unknown> = {}
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!, value = flags[++i]
    if (value === undefined) throw new Error(`Missing value for ${flag}.`)
    if (flag === '--pane') pane = value
    else if (flag === '--session') session = value
    else if (flag === '--socket') socket = value
    else if (flag === '--theme') options = mergeOptionLayers(options, { theme: value })
    else if (flag === '--config') options = mergeOptionLayers(options, readOptionsFile(value))
    else throw new Error(`Unknown VArgus option: ${flag}.`)
  }
  parsePaneTarget(pane, session)
  const checkoutResult = action === 'on' || action === 'reload' ? readCheckoutOptionsSafe() : undefined
  const checkout = checkoutResult?.ok ? checkoutResult.options : {}
  if (automatic && !resolveCodexOptions({ ...checkout, ...options }).codexAutoStart) return 0
  const thread = process.env.CODEX_THREAD_ID
  const home = process.env.CODEX_HOME ?? join(homedir(), '.codex')
  if (action === 'on' && !thread) {
    throw new Error('Inside Codex, run !vargus on. CODEX_THREAD_ID identifies the conversation. This command is for Codex CLI only; other hosts use /vargus (OmO), /statusline (Antigravity), or /plugin and /config (Claude).')
  }
  await mkdir(footerRoot(), { recursive: true, mode: 0o700 })
  const bindings: Array<{ target: Target; thread: string }> = []
  const addBinding = (value: { target: Target; thread: string }) => {
    const index = bindings.findIndex(entry => sameTarget(entry.target, value.target))
    if (index < 0) { bindings.push(value); return }
    // Prefer the session-qualified target when an upgraded helper and a retained legacy backup coexist.
    if (!bindings[index]!.target.session && value.target.session) bindings[index] = value
  }
  if (thread && !pane && !socket && !session) {
    for (const name of await readdir(controlRoot())) {
      if (name.endsWith('.json.reload')) {
        const value = (await json<Recovery>(join(controlRoot(), name)))?.spec
        if (value?.thread === thread && running(value.target.pid)) addBinding(value)
      }
      if (!name.endsWith('.json')) continue
      const value = await json<Running>(join(controlRoot(), name))
      if (value?.thread === thread && await matchesWorker(value)) addBinding(value)
    }
    for (const name of await readdir(footerRoot())) {
      if (!name.endsWith('.json')) continue
      const value = await json<FooterBackup>(join(footerRoot(), name))
      if (value?.thread === thread && running(value.target.pid)) addBinding(value)
    }
  }
  if (bindings.length > 1) throw new Error('This thread has multiple rows; select one with --pane (or --session) and --socket.')
  const existing = bindings[0]
  if (action !== 'on' && !existing && !pane && !socket && !session) {
    if (!thread) {
      if (action === 'reload') {
        throw new Error("vargus reload is for Codex CLI's tmux/psmux helper only (run !vargus reload inside Codex, or pass --pane [SESSION:]%ID (or --session SESSION) and --socket). Edits to vargus.jsonc apply automatically across all four hosts; after code updates, use /reload in OmO, /reload-plugins in Claude Code, or wait for the next refresh in Antigravity CLI.")
      }
      throw new Error(`vargus ${action} is for Codex CLI's tmux/psmux helper only (run !vargus ${action} inside Codex, or pass --pane [SESSION:]%ID (or --session SESSION) and --socket). Other hosts use /vargus ${action} in OmO, /statusline in Antigravity CLI, or /config in Claude Code.`)
    }
    // Off can arrive before the first automatic attachment. Once opted in,
    // remember that intent even though no worker/backup exists to find yet.
    if (action === 'off' && await hasStartupState(home)) {
      const target = await startupTarget(thread) ?? await applicationTarget('codex')
      await startupControl(home, target, thread, 'off', false, async () => 0)
    }
    console.log('VArgus is off for this Codex thread.'); return 0
  }
  let target = existing?.target ?? await applicationTarget('codex', socket, pane, session)
  if (process.platform === 'win32' && !target.session) {
    // Upgrade a pre-session Windows binding when the same live Codex PID is discoverable.
    try {
      const resolved = await applicationTarget('codex', target.socket, target.pane)
      if (sameTarget(resolved, target)) target = resolved
    } catch { /* keep existing target if ambiguous or unavailable */ }
  }
  const automaticSelection = automatic ? await savedFooter(process.cwd()) : undefined
  const automaticIdentity = footerIdentity(automaticSelection)
  if (automatic && automaticIdentity === 'none') return 0
  const perform = async () => {
  let current = await findRunningRecord(target)
  const sessionUpgrade = Boolean(target.session && current && !current.target.session)
  const migrating = action === 'on' && current && (current.version !== workerVersion || sessionUpgrade) &&
    current.thread === thread && current.reload?.version === 1
  if (action === 'reload' || migrating) {
    const live = await applicationTarget('codex', target.socket, target.pane, target.session)
    if (!sameTarget(live, target) || current && !sameTarget(current.target, target)) throw new Error('Reload stopped: the Codex process in this pane changed.')
    const recovery = await findRecovery(target)
    if (!current && !recovery) { console.log('No verified standalone helper; nothing to reload.'); return 0 }
    if (current && (current.reload?.version !== 1 || !current.transcript || !current.mode)) {
      throw new Error('This older helper has no reload options metadata. It is still running. Run !vargus off, then !vargus on with your original --config/--theme options once to enable reload.')
    }
    if (!current && recovery?.version !== 1) throw new Error('Reload stopped: unsupported recovery metadata. Run !vargus off, then on with your options.')
    const nextTarget = live.session ? live : target
    const savedTarget = current ? target : recovery!.spec.target
    const savedHome = current ? current.reload!.home : recovery!.spec.home
    if (!sameTarget(savedTarget, target) || savedHome !== home) throw new Error('Reload stopped: saved helper binding or CODEX_HOME differs.')
    const retained: Spec = current ? { target: nextTarget, thread: current.thread, transcript: current.transcript!, home: current.reload!.home,
      options: current.reload!.options, overrideKeys: current.reload!.overrideKeys, mode: current.mode!, token: current.token } : { ...recovery!.spec, target: nextTarget }
    // Resolve and replay before stopping a healthy helper. Readings are rebuilt by
    // the replacement, and the saved footer backups remain independently owned.
    const transcript = await findRollout(home, retained.thread)
    await new RolloutReader(transcript, retained.thread, process.cwd(), homedir()).poll()
    // Off admission records intent before delivery; cancellation can leave the
    // old helper on. Preserve that intent in both replacement and retry state.
    const mode = migrating ? 'on' : await startupSuppressed(home, nextTarget, retained.thread) ? 'restore' : retained.mode
    const spec: Spec = { ...retained, mode, transcript, ...workerOptions(checkout, options, retained), token: randomBytes(16).toString('hex') }
    await save(recoveryPath(nextTarget), { version: 1, spec } satisfies Recovery)
    if (current) await stopWorker(current)
    try {
      const reply = await startWorker(spec)
      await removeRecovery(nextTarget)
      console.log(`VArgus helper ${migrating ? 'upgraded' : 'reloaded'}. ${description(reply)}`)
    } catch (error) {
      await new TmuxOutput(nextTarget.socket, nextTarget.pane, undefined, nextTarget.session).cleanupAbandoned().catch(() => {})
      throw new Error(`Reload could not start the replacement: ${(error as Error).message} Footer backups and reload options are retained. Retry !vargus reload; !vargus off restores the footer.`)
    }
    return 0
  }
  if (current && !sameTarget(current.target, target)) { await stopWorker(current); current = undefined }
  if (action === 'status') {
    console.log(current ? description(current) : (await backups(target)).length ? 'VArgus is off; footer restoration is pending. Run !vargus off.' : 'VArgus is off.')
    return 0
  }
  const requestedTranscript = action === 'on' ? await findRollout(home, thread!, process.env.VARGUS_CODEX_TRANSCRIPT) : undefined
  await removeRecovery(target)
  let retainedOptions = action === 'off' ? current?.reload : undefined
  if (current && (!target.session || current.target.session === target.session) && ((action === 'off' && (!thread || current.thread === thread) && typeof current.version === 'number' && current.version >= 2 && current.version <= workerVersion) || (current.version === workerVersion && current.thread === thread && current.transcript === requestedTranscript))) {
    const reply = await request(current, action as 'on' | 'off')
    if (reply) {
      console.log(action === 'on' ? `VArgus is already on in ${paneLabel(target)}.${reply.error ? ' ' + reply.error : ''}` : description(reply))
      return 0
    }
    // Restoration can finish after on has read the worker but before it reads
    // the request. Continue normal startup under the same pane admission lock.
    retainedOptions = current.reload
    await rm(requestPath(current), { force: true })
    current = undefined
  }
  const saved = await backups(target)
  const root = thread ?? current?.thread ?? saved[0]?.thread
  if (!root) { await new TmuxOutput(target.socket, target.pane, undefined, target.session).cleanupAbandoned(); console.log('VArgus is off.'); return 0 }
  // Off must release abandoned row ownership even when history cannot be read.
  // Keep backups for a later retry; unknown views must not receive footer keys.
  if (action === 'off') {
    if (current) { await stopWorker(current); current = undefined }
    await new TmuxOutput(target.socket, target.pane, undefined, target.session).cleanupAbandoned()
  }
  let transcript: string
  try { transcript = requestedTranscript ?? await findRollout(home, root) }
  catch (error) {
    if (action !== 'off') throw error
    console.log(`VArgus is off; ${saved.length} footer(s) pending restoration. Cannot read the saved transcript: ${(error as Error).message} Restore through /statusline or restart Codex; retry off when the transcript is available.`)
    return 0
  }
  const file = footerPath(target, root)
  const newBackup = action === 'on' && !await findFooterBackup(target, root)
  if (newBackup) {
    const selection = automatic ? automaticSelection! : await savedFooter(process.cwd())
    restoreFooter(selection)
    await save(file, { target, thread: root, selection })
  }
  if (current) await stopWorker(current)
  const base = action === 'off' && retainedOptions ? retainedOptions.options : checkout
  const spec: Spec = { target, thread: root, transcript, home, ...workerOptions(base, options, retainedOptions), token: randomBytes(16).toString('hex'), mode: action === 'on' ? 'on' : 'restore' }
  try {
    const reply = await startWorker(spec)
    console.log(action === 'on' ? `VArgus is on in ${paneLabel(target)}.${reply.error ? ' ' + reply.error : ''}` : description(reply))
  } catch (error) {
    const startError = error as Error & { attached?: boolean; terminated?: boolean }
    if (startError.attached || startError.terminated) {
      await new TmuxOutput(target.socket, target.pane, undefined, target.session).cleanupAbandoned().catch(() => {})
    }
    if (newBackup && !startError.attached) await rm(file, { force: true })
    throw error
  }
  return 0
  }
  return startupControl(home, target, thread, action!, automatic,
    () => action === 'status' ? perform() : withControlLock(recordPath(target) + '.control', perform),
    automaticIdentity === 'first')
}

export async function stopStartingChild(
  child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'once' | 'kill'>,
  spec: Pick<Spec, 'token'>,
  graceTimeoutMs = 2000,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
  const stop = stopPath(spec)
  try {
    if (platform === 'win32') {
      await save(stop, { pid: child.pid, token: spec.token }).catch(() => {})
    } else {
      child.kill('SIGTERM')
    }
    if (child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, graceTimeoutMs)
      try { await exited } finally { clearTimeout(timer) }
    }
  } finally {
    if (platform === 'win32') await rm(stop, { force: true }).catch(() => {})
  }
  return true
}

export async function startWorker(
  spec: Spec,
  options?: { startupTimeoutMs?: number; graceTimeoutMs?: number; workerArgs?: string[] },
): Promise<Running> {
  const startupTimeoutMs = options?.startupTimeoutMs ?? 12000
  const graceTimeoutMs = options?.graceTimeoutMs ?? 2000
  const workerArgs = options?.workerArgs ?? [fileURLToPath(new URL('../../cli.ts', import.meta.url)), '__row', JSON.stringify(spec)]
  const child = spawn(process.execPath, workerArgs, {
    detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, VARGUS_CLI_MAIN: '1' },
  })
  let errors = '', attached = false, terminated = false
  child.stderr!.on('data', chunk => { errors += String(chunk) })
  try {
    const reply = await new Promise<Running>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`VArgus startup timed out. ${errors}`)), startupTimeoutMs)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`VArgus could not start (${code}). ${errors}`)) })
      child.on('message', value => { attached = true; if ((value as any).stage === 'attached') return; clearTimeout(timer); resolve(value as Running) })
    })
    return reply
  } catch (error) {
    // Wait for detach/runtime cleanup before a retry can acquire the pane lock.
    terminated = await stopStartingChild(child, spec, graceTimeoutMs)
    ;(error as Error & { attached?: boolean; terminated?: boolean }).attached = attached
    ;(error as Error & { attached?: boolean; terminated?: boolean }).terminated = terminated
    throw error
  } finally { child.stderr!.destroy(); if (child.connected) child.disconnect(); child.unref() }
}
