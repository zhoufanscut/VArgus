import { lstat, mkdir, rm, rmdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { CHECKOUT, checkoutEntry, defaultHome, envValue, findPathLauncher, unquoteLauncherToken } from '../launcher.ts'
import { isObject, readSettings, withSettingsLock, writeSettings } from '../settings.ts'
import { startupDirectory } from './startup.ts'

export type CodexCallback = { type: string; command?: string; commandWindows?: string; command_windows?: string }
export type CodexHookGroup = { hooks?: CodexCallback[]; matcher?: string }
export type CodexHooksRecord = Record<string, CodexHookGroup[]>

const HELP = `Usage:
  vargus install codex [--home CODEX_HOME]
  vargus remove codex [--home CODEX_HOME]`
const EVENTS = [
  { name: 'SessionStart', hook: 'session-start', matcher: '^(startup|resume|clear|fork)$' },
  { name: 'UserPromptSubmit', hook: 'prompt', matcher: undefined },
] as const

// Match the installed command and the direct launcher forms in older guides,
// including options after the hook name. Shell wrappers can be edited by hand.
const WORD = String.raw`(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^\s"';&|<>()]+)`
const INVOCATION = new RegExp(String.raw`^\s*(?:&\s+)?(${WORD})\s+hook\s+(session-start|prompt)(?:\s+--(?:config|socket|pane|session|theme)\s+${WORD})*\s*$`)

export type CodexSetupDeps = {
  env?: NodeJS.ProcessEnv
  checkout?: string
  platform?: NodeJS.Platform
}

export function extractCodexHookLauncher(
  command: string,
  platform: NodeJS.Platform = process.platform,
): {
  rawToken: string
  launcher: string
  hook: 'session-start' | 'prompt'
  isBare: boolean
  powershell: boolean
} | undefined {
  const match = INVOCATION.exec(command)
  const rawToken = match?.[1]
  if (!rawToken || (match[2] !== 'session-start' && match[2] !== 'prompt')) return undefined
  const powershell = /^\s*&\s+/.test(command)
  const launcher = unquoteLauncherToken(rawToken, platform, { powershell })
  const base = launcher.split(/[\\/]/).at(-1)?.toLowerCase()
  if (base !== 'vargus' && base !== 'vargus.cmd') return undefined
  return {
    rawToken,
    launcher,
    hook: match[2],
    isBare: !launcher.includes('/') && !launcher.includes('\\'),
    powershell,
  }
}

export function isVargusCallback(callback: CodexCallback, hook: string): boolean {
  if (callback.type !== 'command' || typeof callback.command !== 'string') return false
  const commands = [callback.command, callback.commandWindows ?? callback.command_windows]
  return commands.every(command => {
    if (command === undefined) return true
    const parsed = extractCodexHookLauncher(command)
    return parsed?.hook === hook
  })
}

async function hookCommand(hook: string, deps: CodexSetupDeps): Promise<string> {
  const platform = deps.platform ?? process.platform
  const checkout = deps.checkout ?? CHECKOUT
  const found = await findPathLauncher({ checkout, env: deps.env, platform })
  const entry = found.status === 'match' ? found.path : checkoutEntry(checkout, platform)
  const launcher = platform === 'win32' ? `& '${entry.replaceAll("'", "''")}'` : `"${entry.replace(/["\\$`]/g, '\\$&')}"`
  return `${launcher} hook ${hook}`
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function changeHooks(file: string, install: boolean, deps: CodexSetupDeps): Promise<boolean> {
  const { previous, settings } = await readSettings(file)
  if (previous === undefined && !install) return false
  const hooks = settings.hooks === undefined ? {} : settings.hooks
  if (!isObject(hooks)) throw new Error(`Expected a hooks object in ${file}.`)
  const typedHooks = hooks as CodexHooksRecord
  let changed = false
  for (const { name, hook, matcher } of EVENTS) {
    const groups = typedHooks[name] ?? []
    if (install) {
      if (groups.some(group => group.hooks?.some(callback => isVargusCallback(callback, hook)))) continue
      const callback = { type: 'command', command: await hookCommand(hook, deps), async: true, timeout: 30 }
      typedHooks[name] = [...groups, { matcher, hooks: [callback] }]
      changed = true
    } else {
      const remaining = groups.flatMap((group, index) => {
        const callbacks = group.hooks
        if (!callbacks) return [group]
        const kept = callbacks.filter(callback => !isVargusCallback(callback, hook))
        if (kept.length === callbacks.length) return [group]
        if (kept.some((callback, position) => callback !== callbacks[position])) {
          throw new Error(`Removing VArgus from ${name} in ${file} would move other callbacks. Remove its callback manually and review that group in Codex's /hooks.`)
        }
        changed = true
        // Following groups keep their indices in Codex's hook trust keys.
        return kept.length || index < groups.length - 1 ? [{ ...group, hooks: kept }] : []
      })
      if (remaining.length) typedHooks[name] = remaining
      else if (groups.length) delete typedHooks[name]
    }
  }
  if (!changed) return false
  await writeSettings(file, previous, { ...settings, hooks: typedHooks })
  return true
}

async function ensureStartupDirectory(home: string): Promise<boolean> {
  const autostartDir = startupDirectory(home)
  const existing = await lstat(autostartDir).catch(error => {
    if (!isMissing(error)) throw error
  })
  if (existing) return false
  await mkdir(autostartDir, { recursive: true, mode: 0o700 })
  return true
}

async function removeStartupDirectory(home: string): Promise<boolean> {
  const vargusDir = join(home, 'vargus')
  const autostartDir = startupDirectory(home)
  const vargusInfo = await lstat(vargusDir).catch(error => {
    if (!isMissing(error)) throw error
  })
  if (!vargusInfo || vargusInfo.isSymbolicLink() || !vargusInfo.isDirectory()) return false
  const autostartInfo = await lstat(autostartDir).catch(error => {
    if (!isMissing(error)) throw error
  })
  let removed = false
  if (autostartInfo && !autostartInfo.isSymbolicLink() && autostartInfo.isDirectory()) {
    await rm(autostartDir, { recursive: true, force: true })
    removed = true
  }
  try { await rmdir(vargusDir) } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
  return removed
}

export async function codexSetup(argv: string[], deps: CodexSetupDeps = {}): Promise<number> {
  const [action, flag, directory] = argv
  if ((action !== 'install' && action !== 'remove')
    || (argv.length !== 1 && !(argv.length === 3 && flag === '--home' && directory))) {
    throw new Error(HELP)
  }
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const home = resolve(directory ?? (envValue(env, 'CODEX_HOME', platform) || join(defaultHome(env, platform), '.codex')))
  const install = action === 'install'
  if (install) await mkdir(home, { recursive: true, mode: 0o700 })
  const path = join(home, 'hooks.json')
  const info = await lstat(path).catch(error => {
    if (!isMissing(error)) throw error
  })
  let changed = false
  if (install || info) {
    changed = await withSettingsLock(path, async file => {
      if (install) {
        const hooksChanged = await changeHooks(file, true, deps)
        const dirCreated = await ensureStartupDirectory(home)
        return dirCreated || hooksChanged
      }
      const hooksChanged = await changeHooks(file, false, deps)
      const dirRemoved = await removeStartupDirectory(home)
      return hooksChanged || dirRemoved
    }, 'Another VArgus setup is editing these Codex hooks. Run the command again.')
  } else {
    changed = await removeStartupDirectory(home)
  }
  if (install) {
    console.log(changed
      ? `VArgus startup hooks are set up in ${path}. Select Thread ID in Codex and review the callbacks in /hooks.`
      : `VArgus startup hooks are already configured in ${path}.`)
  } else {
    console.log(changed
      ? `VArgus startup hooks removed from ${path}. Run !vargus off in affected sessions and close them to reload hooks.`
      : `VArgus startup hooks are not configured in ${path}.`)
  }
  return 0
}
