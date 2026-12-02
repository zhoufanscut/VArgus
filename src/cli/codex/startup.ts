import { access, mkdir, writeFile, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { applicationTargetCandidates, type Target } from '../../outputs/tmux/target.ts'
import { PaneInput } from '../../outputs/tmux/input.ts'
import { footerThread, footerCandidates } from '../../hosts/codex/hooks.ts'
import { withControlLock } from '../lock.ts'
import { legacyTarget } from './state.ts'

// Broadcast within the selected tmux server. A full current footer ID is the
// binding; neither shared-daemon ancestry nor inherited terminal variables bind it.
async function selectTarget(thread: string, socket: string | undefined, pane: string | undefined, mode: 'whole' | 'first' | 'hint', session?: string): Promise<Target | undefined> {
  const candidates = await applicationTargetCandidates('codex', socket, pane, session)
  const matches: typeof candidates = []
  for (const candidate of candidates) {
    const screen = await new PaneInput(candidate.target).snapshot()
    if (mode === 'hint' ? footerCandidates(screen).includes(thread) : footerThread(screen, mode === 'first') === thread) matches.push(candidate)
  }
  if (matches.length === 1 && matches[0]!.matchesFilter) return matches[0]!.target
}

export const startupTarget = (thread: string, socket?: string, pane?: string, firstItem = false, session?: string) =>
  selectTarget(thread, socket, pane, firstItem ? 'first' : 'whole', session)
export const startupHint = (thread: string, socket?: string, pane?: string, session?: string) =>
  selectTarget(thread, socket, pane, 'hint', session)

export const startupDirectory = (home: string) => join(home, 'vargus', 'autostart')

const startupKey = (target: Target) => createHash('sha256').update(JSON.stringify(target)).digest('hex')
const offMarker = (home: string, target: Target, thread: string | undefined) => join(startupDirectory(home), startupKey(target) + '-' + thread + '.off')
async function markerExists(path: string): Promise<boolean> {
  try { await access(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}
export async function startupSuppressed(home: string, target: Target, thread: string): Promise<boolean> {
  if (await markerExists(offMarker(home, target, thread))) return true
  const legacy = legacyTarget(target)
  return legacy ? markerExists(offMarker(home, legacy, thread)) : false
}

export async function hasStartupState(home: string): Promise<boolean> {
  try { await access(startupDirectory(home)); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

// Manual off suppresses automatic activation for this thread in this TUI process.
// An explicit on clears it; a new TUI PID or different thread has a separate key.
// The pane lock serializes the final identity check/startup with manual controls.
export async function startupControl(home: string, target: Target, thread: string | undefined,
  action: string, automatic: boolean, perform: () => Promise<number>, firstItem = false): Promise<number> {
  if (action === 'status') return perform()
  const directory = startupDirectory(home)
  if (automatic) await mkdir(directory, { recursive: true, mode: 0o700 })
  else if (!await hasStartupState(home)) return perform()
  const key = startupKey(target)
  const marker = offMarker(home, target, thread)
  return withControlLock(join(directory, key + '.lock'), async () => {
    if (automatic) {
      if (await startupSuppressed(home, target, thread!)) return 0
      const live = await startupTarget(thread!, target.socket, target.pane, firstItem, target.session)
      if (!live || live.pid !== target.pid) return 0
    } else if (thread && action === 'off') await writeFile(marker, '', { mode: 0o600 })
    else if (thread && action === 'on') {
      await rm(marker, { force: true })
      const legacy = legacyTarget(target)
      if (legacy) await rm(offMarker(home, legacy, thread), { force: true })
    }
    return perform()
  })
}
