import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { applicationProcesses, applicationName, tmuxFields, type ApplicationProcess } from './process.ts'
const exec = promisify(execFile)
export type Target = { socket: string; pane: string; pid: number; command?: string; session?: string }
export type TargetCandidate = { target: Target; matchesFilter: boolean }

export function parsePaneTarget(pane?: string, session?: string): { pane?: string; session?: string } {
  if (!pane) return { session }
  const colon = pane.lastIndexOf(':')
  if (colon <= 0) return { pane, session }
  const parsedSession = pane.slice(0, colon)
  const parsedPane = pane.slice(colon + 1)
  if (!/^%\d+$/.test(parsedPane)) return { pane, session }
  if (session && session !== parsedSession) {
    throw new Error(`Conflicting session targets: --session ${session} and --pane ${pane}.`)
  }
  return { pane: parsedPane, session: session ?? parsedSession }
}

export function resolveTargetCandidates(
  stdout: string,
  table: readonly ApplicationProcess[],
  command: string,
  pane?: string,
  session?: string,
  platform: NodeJS.Platform = process.platform,
): { candidates: TargetCandidate[]; descends: (pid: number, root: number) => boolean } {
  const filter = parsePaneTarget(pane, session)
  const descends = (pid: number, root: number) => {
    const seen = new Set<number>()
    while (pid && !seen.has(pid)) {
      if (pid === root) return true
      seen.add(pid)
      pid = table.find(p => p.pid === pid)?.parent ?? 0
    }
    return false
  }
  const sep = platform === 'win32' ? '|' : '\t'
  const candidates = stdout.trim().split(/\r?\n/).filter(Boolean).flatMap(line => {
    const [path, id, root, foreground, sid, ...nameParts] = line.split(sep)
    if (platform !== 'win32' && applicationName(foreground ?? '') !== command) return []
    const sessionName = nameParts.length ? nameParts.join(sep) : undefined
    const matchedCandidates = table.filter(p => p.command === command && descends(p.pid, Number(root)))
    // The frontend is the outermost matching process; an embedded server may be
    // its child. Prompt text is not a reliable process-role discriminator.
    const processes = matchedCandidates.filter(p => !matchedCandidates.some(parent => parent.pid !== p.pid && descends(p.pid, parent.pid)))
    if (processes.length !== 1) return []
    const target: Target = {
      socket: path!,
      pane: id!,
      pid: processes[0]!.pid,
      ...(platform === 'win32' ? { command, ...(sid ? { session: sid } : {}) } : {}),
    }
    const matchesFilter = (!filter.pane || id === filter.pane)
      && (!filter.session || sid === filter.session || sessionName === filter.session)
    return [{ target, matchesFilter }]
  })
  return { candidates, descends }
}

export function selectApplicationTarget(
  candidates: readonly TargetCandidate[],
  descends: (pid: number, root: number) => boolean,
  command: string,
  socket?: string,
  callerPid = process.pid,
): Target {
  const targets = candidates.filter(c => c.matchesFilter).map(c => c.target)
  const ancestry = targets.filter(t => descends(callerPid, t.pid))
  if (ancestry.length === 1) return ancestry[0]!
  if (targets.length !== 1) {
    const multiSession = targets.some(t => t.session)
    const specHint = multiSession ? 'SESSION:%ID (or --session SESSION --pane %ID)' : '%ID'
    const listed = targets.map(t => t.session ? `${t.session}:${t.pane}` : t.pane).join(', ') || 'none'
    throw new Error(`Select one ${command} pane with --pane ${specHint}${socket ? '' : ' (and --socket PATH for a custom tmux server)'}. Matching panes: ${listed}.`)
  }
  return targets[0]!
}

// Resolve a foreground application, never an arbitrary inherited TMUX_PANE.
// A daemon may have inherited another terminal's environment (DESIGN, Hosts and outputs).
async function discoverTargets(command: string, socket?: string, pane?: string, session?: string) {
  parsePaneTarget(pane, session)
  const env = { ...process.env, TMUX: '' }
  const format = tmuxFields('#{socket_path}\t#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{session_id}\t#{session_name}')
  const args = [...(socket ? ['-S', socket] : []), 'list-panes', '-a', '-F', format]
  const { stdout } = await exec('tmux', args, { env, windowsHide: true, timeout: 5000 })
  const table = await applicationProcesses()
  return resolveTargetCandidates(stdout, table, command, pane, session)
}

export async function applicationTargetCandidates(command: string, socket?: string, pane?: string, session?: string): Promise<TargetCandidate[]> {
  return (await discoverTargets(command, socket, pane, session)).candidates
}

export async function applicationTargets(command: string, socket?: string, pane?: string, session?: string): Promise<Target[]> {
  return (await discoverTargets(command, socket, pane, session)).candidates.filter(c => c.matchesFilter).map(c => c.target)
}

export async function applicationTarget(command: string, socket?: string, pane?: string, session?: string): Promise<Target> {
  const { candidates, descends } = await discoverTargets(command, socket, pane, session)
  return selectApplicationTarget(candidates, descends, command, socket)
}
