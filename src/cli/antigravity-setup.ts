import { lstat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { CHECKOUT, defaultHome, envValue, findPathLauncher, unquoteLauncherToken } from './launcher.ts'
import { isObject, readSettings, withSettingsLock, writeSettings } from './settings.ts'

const COMMAND_WORD = String.raw`(?:"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|[^\s"';&|<>()]+)`
const INVOCATION = new RegExp(String.raw`^(${COMMAND_WORD})[ \t]+statusline(?:[ \t]+--(?:config|theme)[ \t]+${COMMAND_WORD})*$`)

export function resolveAntigravitySettingsPath(env = process.env, platform = process.platform): string {
  const appData = envValue(env, 'ANTIGRAVITY_APP_DATA_DIR', platform)
  if (appData) {
    const drivePath = platform === 'win32' && /^[A-Za-z]:[\\/]/.test(appData)
    if (!isAbsolute(appData) && !drivePath) {
      throw new Error('Set ANTIGRAVITY_APP_DATA_DIR to an absolute path and retry.')
    }
    return join(appData, 'settings.json')
  }
  return join(defaultHome(env, platform), '.gemini', 'antigravity-cli', 'settings.json')
}

export function parseVargusStatusLineCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): { rawToken: string; launcher: string; isBare: boolean } | undefined {
  const invocation = INVOCATION.exec(command.trim())
  const rawToken = invocation?.[1]
  if (!rawToken) return undefined
  const launcher = unquoteLauncherToken(rawToken, platform)
  const base = launcher.split(/[\\/]/).at(-1)?.toLowerCase()
  if (base !== 'vargus' && base !== 'vargus.cmd') return undefined
  return { rawToken, launcher, isBare: !launcher.includes('/') && !launcher.includes('\\') }
}

export function isVargusStatusLine(command: string): boolean {
  return parseVargusStatusLineCommand(command) !== undefined
}

function readStatusLine(current: unknown, file: string): Record<string, unknown> & { type?: 'command'; command?: string } {
  const statusLine = current === undefined || typeof current === 'boolean' ? {} : current
  if (!isObject(statusLine)
    || (statusLine.type !== undefined && statusLine.type !== 'command')
    || (statusLine.command !== undefined && typeof statusLine.command !== 'string')) {
    throw new Error(`Expected a statusLine command object in ${file}.`)
  }
  return statusLine as Record<string, unknown> & { type?: 'command'; command?: string }
}

async function installStatusLine(file: string): Promise<{ installed: boolean; command: string }> {
  const { previous, settings } = await readSettings(file)

  // agy also accepts a boolean for the built-in status line.
  const statusLine = readStatusLine(settings.statusLine, file)
  if (statusLine.command?.trim()) {
    if (isVargusStatusLine(statusLine.command)) return { installed: false, command: statusLine.command }
    throw new Error(`A different statusLine command is configured in ${file}. Use /statusline in Antigravity CLI to change it.`)
  }

  settings.statusLine = { ...statusLine, type: 'command', command: 'vargus statusline', enabled: true }
  await writeSettings(file, previous, settings)
  return { installed: true, command: 'vargus statusline' }
}

async function removeStatusLine(file: string): Promise<boolean> {
  const { previous, settings } = await readSettings(file)
  if (previous === undefined) return false

  const current = settings.statusLine
  if (current === undefined || typeof current === 'boolean') return false
  const statusLine = readStatusLine(current, file)
  if (typeof statusLine.command !== 'string' || !statusLine.command.trim()) return false
  if (!isVargusStatusLine(statusLine.command)) {
    throw new Error(`A different statusLine command is configured in ${file}. Use /statusline in Antigravity CLI to change it.`)
  }

  const next = { ...settings }
  delete next.statusLine
  await writeSettings(file, previous, next)
  return true
}

export type AntigravitySetupOptions = {
  env?: NodeJS.ProcessEnv
  checkout?: string
  platform?: NodeJS.Platform
}

export async function installAntigravity(
  path = resolveAntigravitySettingsPath(),
  options: AntigravitySetupOptions = {},
): Promise<number> {
  const { installed, command } = await withSettingsLock(path, installStatusLine,
    'Another VArgus setup is editing these Antigravity CLI settings. Run the command again.')
  console.log(installed
    ? `VArgus status line installed in ${path}. Open or reopen Antigravity CLI to load it.`
    : `VArgus status line is already configured in ${path}.`)
  const parsed = parseVargusStatusLineCommand(command)
  if (parsed?.isBare) {
    const found = await findPathLauncher(options)
    if (found.status === 'missing') {
      console.log('Warning: `vargus` was not found on PATH. Run `vargus link` (or add bin/vargus to PATH) so Antigravity CLI can invoke `vargus statusline`.')
    } else if (found.status === 'other') {
      console.log(`Warning: \`vargus\` on PATH resolves to ${found.target} instead of this checkout (${options.checkout ?? CHECKOUT}). Run \`vargus link\` to update it.`)
    }
  }
  return 0
}

export async function removeAntigravity(path = resolveAntigravitySettingsPath()): Promise<number> {
  const info = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  if (!info) {
    console.log(`VArgus status line is not configured in ${path}.`)
    return 0
  }
  const removed = await withSettingsLock(path, removeStatusLine,
    'Another VArgus setup is editing these Antigravity CLI settings. Run the command again.')
  console.log(removed
    ? `VArgus status line removed from ${path}. Reopen Antigravity CLI to apply.`
    : `VArgus status line is not configured in ${path}.`)
  return 0
}
