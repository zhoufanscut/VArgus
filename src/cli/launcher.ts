import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readlink, realpath, rename, rm, stat, symlink, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { withControlLock } from './lock.ts'
import { samePath, writeSetupFile } from './settings.ts'

export const CHECKOUT = resolve(import.meta.dirname, '../..')

export async function readPackageVersion(checkout = CHECKOUT): Promise<string> {
  try {
    const raw = await readFile(join(checkout, 'package.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && 'version' in parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {
    // Fall back when package.json is absent or unreadable.
  }
  return 'unknown'
}

const LINK_HELP = `Usage:
  vargus link [--dir BIN_DIR]

Links this checkout's launcher into BIN_DIR (default: ~/.local/bin).`

const UNLINK_HELP = `Usage:
  vargus unlink [--dir BIN_DIR]

Removes the VArgus launcher from BIN_DIR (default: ~/.local/bin) if it points to this checkout.`

export type LauncherKind = 'symlink' | 'forwarder' | 'direct' | 'file'

export type LauncherFileInfo =
  | { status: 'absent' }
  | { status: 'match'; kind: 'symlink' | 'forwarder' | 'direct'; target: string }
  | { status: 'other-vargus'; kind: 'symlink' | 'forwarder' | 'direct'; target: string; broken: boolean }
  | { status: 'unrelated'; kind: LauncherKind; target?: string; broken?: boolean }

export type PathLauncherResult =
  | { status: 'match'; path: string; target: string; kind: 'symlink' | 'forwarder' | 'direct' }
  | { status: 'other'; path: string; target: string; kind: LauncherKind; isVargus: boolean }
  | { status: 'missing' }

export type LinkResult = {
  state: 'created' | 'updated' | 'already'
  path: string
  target: string
  previousTarget?: string
  onPath: boolean
  shadowing?: { path: string; target: string }
}

export type UnlinkResult = {
  state: 'removed' | 'absent'
  path: string
  target?: string
}

function allowMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error
}

export function envValue(env: NodeJS.ProcessEnv, name: string, platform = process.platform): string | undefined {
  if (platform !== 'win32') return env[name]
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target) return value
  }
  return undefined
}

export function checkoutEntry(checkout = CHECKOUT, platform = process.platform): string {
  return join(checkout, 'bin', platform === 'win32' ? 'vargus.cmd' : 'vargus')
}

export function linkFileName(platform = process.platform): string {
  return platform === 'win32' ? 'vargus.cmd' : 'vargus'
}

export function defaultHome(env = process.env, platform = process.platform): string {
  if (platform === 'win32') {
    return envValue(env, 'USERPROFILE', platform) || envValue(env, 'HOME', platform) || homedir()
  }
  return env.HOME || env.USERPROFILE || homedir()
}

export function defaultLinkDir(env = process.env, platform = process.platform): string {
  return join(defaultHome(env, platform), '.local', 'bin')
}

export function expandLauncherPath(raw: string, env = process.env, platform = process.platform): string {
  const home = envValue(env, 'HOME', platform) || homedir()
  const unixExpanded = raw.replace(/^(?:~|\$HOME|\$\{HOME\})(?=$|[\\/])/, () => home)
  if (platform !== 'win32') return unixExpanded
  const profile = envValue(env, 'USERPROFILE', platform) || home
  return unixExpanded.replace(/^%USERPROFILE%(?=$|[\\/])/i, () => profile)
}

export function unquoteLauncherToken(
  rawToken: string,
  platform: NodeJS.Platform = process.platform,
  options: { powershell?: boolean } = {},
): string {
  if (rawToken.length >= 2 && rawToken.startsWith('"') && rawToken.endsWith('"')) {
    const inner = rawToken.slice(1, -1)
    return platform === 'win32' ? inner : inner.replace(/\\(["\\$`])/g, '$1')
  }
  if (rawToken.length >= 2 && rawToken.startsWith("'") && rawToken.endsWith("'")) {
    const inner = rawToken.slice(1, -1)
    return options.powershell || platform === 'win32' ? inner.replaceAll("''", "'") : inner
  }
  return rawToken
}

export function resolveLauncherToken(
  rawToken: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  options: { powershell?: boolean } = {},
): string {
  if (rawToken.length >= 2 && rawToken.startsWith('"') && rawToken.endsWith('"')) {
    const inner = rawToken.slice(1, -1)
    if (platform === 'win32') {
      const profile = envValue(env, 'USERPROFILE', platform) || envValue(env, 'HOME', platform) || homedir()
      return inner.replace(/^%USERPROFILE%(?=$|[\\/])/i, () => profile)
    }
    const home = envValue(env, 'HOME', platform) || homedir()
    const homeMatch = /^(?:\$HOME|\$\{HOME\})(?=$|[\\/])/.exec(inner)
    if (homeMatch) {
      return home + inner.slice(homeMatch[0].length).replace(/\\(["\\$`])/g, '$1')
    }
    return inner.replace(/\\(["\\$`])/g, '$1')
  }
  if (rawToken.length >= 2 && rawToken.startsWith("'") && rawToken.endsWith("'")) {
    return unquoteLauncherToken(rawToken, platform, options)
  }
  return expandLauncherPath(rawToken, env, platform)
}

export function windowsForwarderContent(target: string): string {
  if (/["%\r\n]/.test(target)) {
    throw new Error(`Unsupported character in Windows launcher target: ${target}`)
  }
  return `@echo off\r\n"${target}" %*\r\n`
}

export function parseWindowsForwarder(content: string, env = process.env): string | undefined {
  const normalized = content.replace(/\r\n/g, '\n').replace(/\n+$/, '')
  const lines = normalized.split('\n')
  if (lines.length !== 2 || !/^@echo off$/i.test(lines[0]!)) return undefined
  const match = /^"([^"\r\n]+)" %\*\s*$/.exec(lines[1]!)
  if (!match) return undefined
  const target = expandLauncherPath(match[1]!, env, 'win32')
  return /[\\/]bin[\\/]vargus\.cmd$/i.test(target) ? target : undefined
}

function pathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = envValue(env, 'PATH', platform) ?? ''
  const sep = platform === 'win32' ? ';' : ':'
  return raw.split(sep).map(part => platform === 'win32' ? part.replace(/^"+|"+$/g, '') : part).filter(Boolean)
}

export async function isDirOnPath(dir: string, env = process.env, platform = process.platform): Promise<boolean> {
  for (const entry of pathEntries(env, platform)) {
    if (await samePath(entry, dir, platform)) return true
  }
  return false
}

export async function inspectLauncherFile(
  file: string,
  checkout = CHECKOUT,
  env = process.env,
  platform = process.platform,
): Promise<LauncherFileInfo> {
  const info = await lstat(file).catch(allowMissing)
  if (!info) return { status: 'absent' }
  const expected = checkoutEntry(checkout, platform)
  if (info.isSymbolicLink()) {
    const rawTarget = await readlink(file)
    const fallback = resolve(dirname(file), rawTarget)
    const targetInfo = await stat(file).catch(allowMissing)
    if (targetInfo?.isFile()) {
      const resolved = await realpath(file).catch(() => fallback)
      if (await samePath(resolved, expected, platform)) {
        return { status: 'match', kind: 'symlink', target: resolved }
      }
      if (/[\\/]bin[\\/]vargus(?:\.cmd)?$/i.test(resolved) || /[\\/]bin[\\/]vargus(?:\.cmd)?$/i.test(rawTarget)) {
        return { status: 'other-vargus', kind: 'symlink', target: resolved, broken: false }
      }
      return { status: 'unrelated', kind: 'symlink', target: resolved, broken: false }
    }
    if (/[\\/]bin[\\/]vargus(?:\.cmd)?$/i.test(fallback) || /[\\/]bin[\\/]vargus(?:\.cmd)?$/i.test(rawTarget)) {
      return { status: 'other-vargus', kind: 'symlink', target: fallback, broken: true }
    }
    return { status: 'unrelated', kind: 'symlink', target: fallback, broken: true }
  }
  if (info.isFile()) {
    const resolved = await realpath(file).catch(() => resolve(file))
    if (await samePath(resolved, expected, platform)) {
      return { status: 'match', kind: 'direct', target: resolved }
    }
    if (platform === 'win32' || file.toLowerCase().endsWith('.cmd')) {
      const content = await readFile(file, 'utf8').catch(() => '')
      const target = parseWindowsForwarder(content, env)
      if (target !== undefined) {
        const targetInfo = await stat(target).catch(allowMissing)
        if (targetInfo?.isFile() && await samePath(target, expected, platform)) {
          return { status: 'match', kind: 'forwarder', target: await realpath(target).catch(() => resolve(target)) }
        }
        return { status: 'other-vargus', kind: 'forwarder', target, broken: !targetInfo?.isFile() }
      }
    }
    if (/[\\/]bin[\\/]vargus(?:\.cmd)?$/i.test(resolved)) {
      const cliEntry = await stat(join(dirname(resolved), '..', 'src', 'cli.ts')).catch(allowMissing)
      if (cliEntry?.isFile()) {
        return { status: 'other-vargus', kind: 'direct', target: resolved, broken: false }
      }
    }
    return { status: 'unrelated', kind: 'file', target: resolved }
  }
  return { status: 'unrelated', kind: 'file' }
}

export async function findPathLauncher(options: {
  checkout?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
} = {}): Promise<PathLauncherResult> {
  const checkout = options.checkout ?? CHECKOUT
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const extensions = platform === 'win32'
    ? (envValue(env, 'PATHEXT', platform) || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of pathEntries(env, platform)) {
    const names = platform === 'win32'
      ? extensions.flatMap(ext => {
        const lower = `vargus${ext.toLowerCase()}`
        const raw = `vargus${ext}`
        return lower === raw ? [lower] : [lower, raw]
      })
      : ['vargus']
    for (const name of names) {
      const candidate = join(dir, name)
      const info = await stat(candidate).catch(allowMissing)
      if (!info?.isFile()) continue
      if (platform !== 'win32' && (info.mode & 0o111) === 0) continue
      const inspected = await inspectLauncherFile(candidate, checkout, env, platform)
      if (inspected.status === 'match') {
        return { status: 'match', path: candidate, target: inspected.target, kind: inspected.kind }
      }
      if (inspected.status === 'other-vargus') {
        return { status: 'other', path: candidate, target: inspected.target, kind: inspected.kind, isVargus: true }
      }
      return {
        status: 'other',
        path: candidate,
        target: inspected.status === 'unrelated' && inspected.target ? inspected.target : candidate,
        kind: inspected.status === 'unrelated' ? inspected.kind : 'file',
        isVargus: false,
      }
    }
  }
  return { status: 'missing' }
}

export async function linkLauncher(options: {
  dir?: string
  checkout?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
} = {}): Promise<LinkResult> {
  const checkout = options.checkout ?? CHECKOUT
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const dir = resolve(options.dir ?? defaultLinkDir(env, platform))
  const target = checkoutEntry(checkout, platform)
  const linkPath = join(dir, linkFileName(platform))
  await mkdir(dir, { recursive: true })

  const outcome = await withControlLock(linkPath + '.vargus.lock', async (): Promise<{
    state: 'created' | 'updated' | 'already'
    previousTarget?: string
  }> => {
    const existing = await inspectLauncherFile(linkPath, checkout, env, platform)
    if (existing.status === 'unrelated' || (existing.status === 'other-vargus' && existing.kind === 'direct')) {
      throw new Error(`Refusing to overwrite unrelated command: ${linkPath}`)
    }
    if (existing.status === 'match') {
      return { state: 'already' }
    }
    const previousTarget = existing.status === 'other-vargus' ? existing.target : undefined
    if (platform === 'win32') {
      const previousRaw = existing.status === 'absent' ? undefined : await readFile(linkPath, 'utf8').catch(allowMissing)
      await writeSetupFile(linkPath, previousRaw, windowsForwarderContent(target))
    } else {
      const temporary = `${linkPath}.${randomUUID()}.tmp`
      try {
        await symlink(target, temporary)
        await rename(temporary, linkPath)
      } finally {
        await rm(temporary, { force: true })
      }
    }
    return { state: previousTarget ? 'updated' : 'created', previousTarget }
  }, 'Another VArgus setup is editing this launcher. Run the command again.')

  const onPath = await isDirOnPath(dir, env, platform)
  let shadowing: { path: string; target: string } | undefined
  if (onPath) {
    const found = await findPathLauncher({ checkout, env, platform })
    if (found.status !== 'missing' && !(await samePath(found.path, linkPath, platform))) {
      shadowing = { path: found.path, target: found.target }
    }
  }
  return { ...outcome, path: linkPath, target, onPath, shadowing }
}

export async function unlinkLauncher(options: {
  dir?: string
  checkout?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
} = {}): Promise<UnlinkResult> {
  const checkout = options.checkout ?? CHECKOUT
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const dir = resolve(options.dir ?? defaultLinkDir(env, platform))
  const linkPath = join(dir, linkFileName(platform))
  const initial = await lstat(linkPath).catch(allowMissing)
  if (!initial) return { state: 'absent', path: linkPath }

  return withControlLock(linkPath + '.vargus.lock', async (): Promise<UnlinkResult> => {
    const existing = await inspectLauncherFile(linkPath, checkout, env, platform)
    if (existing.status === 'absent') return { state: 'absent', path: linkPath }
    if (existing.status === 'unrelated') {
      throw new Error(`Refusing to remove unrelated command: ${linkPath}`)
    }
    if (existing.kind === 'direct') {
      throw new Error(`Refusing to remove checkout launcher: ${linkPath}`)
    }
    if (existing.status === 'other-vargus') {
      throw new Error(`Launcher ${linkPath} points to another VArgus checkout (${existing.target}). Run unlink from that checkout or remove it manually.`)
    }
    await unlink(linkPath)
    return { state: 'removed', path: linkPath, target: existing.target }
  }, 'Another VArgus setup is editing this launcher. Run the command again.')
}

function parseLinkDirArgs(argv: string[], help: string): string | undefined {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return undefined
  if (argv.length === 0) return undefined
  if (argv.length === 2 && argv[0] === '--dir' && argv[1]) return argv[1]
  throw new Error(help)
}

export async function linkCommand(argv: string[]): Promise<number> {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(LINK_HELP)
    return 0
  }
  const dir = parseLinkDirArgs(argv, LINK_HELP)
  const result = await linkLauncher({ dir })
  if (result.state === 'already') {
    console.log(`VArgus launcher is already linked: ${result.path} -> ${result.target}`)
  } else if (result.state === 'updated') {
    console.log(`VArgus launcher updated: ${result.path} -> ${result.target} (was ${result.previousTarget})`)
  } else {
    console.log(`VArgus launcher linked: ${result.path} -> ${result.target}`)
  }
  if (!result.onPath) {
    console.log(`Add ${dirname(result.path)} to PATH to invoke \`vargus\` directly.`)
  } else if (result.shadowing) {
    console.log(`Warning: an earlier \`vargus\` on PATH shadows this launcher: ${result.shadowing.path} -> ${result.shadowing.target}`)
  }
  return 0
}

export async function unlinkCommand(argv: string[]): Promise<number> {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(UNLINK_HELP)
    return 0
  }
  const dir = parseLinkDirArgs(argv, UNLINK_HELP)
  const result = await unlinkLauncher({ dir })
  console.log(result.state === 'removed'
    ? `VArgus launcher removed: ${result.path}`
    : `VArgus launcher is not linked at ${result.path}.`)
  return 0
}
