import { spawn } from 'node:child_process'
import { lstat, readFile, stat, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readOptionsFile } from '../node/options.ts'
import { envValue } from './launcher.ts'
import { withControlLock } from './lock.ts'
import { withSettingsLock, writeSetupFile } from './settings.ts'

const MARKER = '// VArgus OmO native extension loader.\n'
const HELP = `Usage:
  vargus install omo [--dir EXTENSIONS_DIRECTORY] [--config FILE]
  vargus remove omo [--dir EXTENSIONS_DIRECTORY]`

function loaderSource(entrySpecifier: string, configArgument?: string): string {
  return MARKER + (configArgument === undefined
    ? `export { default } from ${entrySpecifier};\n`
    : `import { configuredVargus } from ${entrySpecifier};\nexport default configuredVargus(${configArgument});\n`)
}

export function parseOmoLoader(content: string): { entryHref: string; configPath?: string } | undefined {
  const [, entryLine, configLine] = content.split('\n')
  const entryLiteral = entryLine?.match(/ from ("file:[^"\r\n]+");$/)?.[1]
  const configLiteral = configLine?.match(/\(("(?:[^"\\]|\\.)*")\);$/)?.[1]
  if (entryLiteral === undefined) return undefined
  if (content !== loaderSource(entryLiteral, configLiteral)) return undefined
  try {
    const entryHref = JSON.parse(entryLiteral) as string
    const configPath = configLiteral === undefined ? undefined : JSON.parse(configLiteral) as string
    return { entryHref, configPath }
  } catch {
    return undefined
  }
}

export type OmoInvocation = {
  file: string
  args: string[]
  windowsVerbatimArguments?: boolean
}

export async function resolveOmoInvocation(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<OmoInvocation> {
  if (platform !== 'win32') return { file: 'omo', args: ['config', 'agent-dir', '--json'] }
  const rawPath = envValue(env, 'PATH', platform) ?? ''
  const extensions = (envValue(env, 'PATHEXT', platform) || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  for (const dir of rawPath.split(';').map(part => part.replace(/^"+|"+$/g, '')).filter(Boolean)) {
    for (const ext of extensions) {
      const lower = join(dir, `omo${ext.toLowerCase()}`)
      const raw = join(dir, `omo${ext}`)
      for (const candidate of lower === raw ? [lower] : [lower, raw]) {
        const info = await stat(candidate).catch(() => undefined)
        if (!info?.isFile()) continue
        if (/\.(?:cmd|bat)$/i.test(candidate)) {
          if (/["%\r\n]/.test(candidate)) {
            throw new Error('OmO CLI was not found on PATH. Install omo or supply --dir EXTENSIONS_DIRECTORY.')
          }
          return {
            file: envValue(env, 'ComSpec', platform) ?? 'cmd.exe',
            args: ['/d', '/s', '/c', `""${candidate}" config agent-dir --json"`],
            windowsVerbatimArguments: true,
          }
        }
        return { file: candidate, args: ['config', 'agent-dir', '--json'] }
      }
    }
  }
  throw new Error('OmO CLI was not found on PATH. Install omo or supply --dir EXTENSIONS_DIRECTORY.')
}

function runProcess(invocation: OmoInvocation, env: NodeJS.ProcessEnv, timeout: number): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(invocation.file, invocation.args, {
      env,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeout)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', error => {
      clearTimeout(timer)
      const failure = error as NodeJS.ErrnoException
      if (failure.code === 'ENOENT') {
        reject(new Error('OmO CLI was not found on PATH. Install omo or supply --dir EXTENSIONS_DIRECTORY.', { cause: error }))
        return
      }
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) {
        reject(new Error(`OmO CLI timed out after ${timeout}ms.`))
        return
      }
      if (code !== 0) {
        reject(new Error(stderr.trim() || `OmO CLI exited with ${signal ?? code}.`))
        return
      }
      resolvePromise(stdout)
    })
  })
}

async function runOmoAgentDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, timeout: number): Promise<string> {
  const invocation = await resolveOmoInvocation(env, platform)
  return runProcess(invocation, env, timeout)
}

export async function resolveOmoAgentDir(options: {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  timeoutMs?: number
} = {}): Promise<string> {
  const stdout = await runOmoAgentDir(
    options.env ?? process.env,
    options.platform ?? process.platform,
    options.timeoutMs ?? 10000,
  )
  let selection: unknown
  try {
    selection = JSON.parse(stdout)
  } catch (error) {
    throw new Error('OmO did not report its agent directory. Supply --dir EXTENSIONS_DIRECTORY.', { cause: error })
  }
  if (selection === null || typeof selection !== 'object'
    || !('version' in selection) || selection.version !== 1
    || !('ok' in selection) || selection.ok !== true
    || !('dir' in selection) || typeof selection.dir !== 'string' || !selection.dir) {
    throw new Error('OmO did not report its agent directory. Supply --dir EXTENSIONS_DIRECTORY.')
  }
  return selection.dir
}

export type OmoSetupDeps = {
  resolveAgentDir?: () => Promise<string>
  entryHref?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export async function omo(argv: string[], deps: OmoSetupDeps = {}): Promise<number> {
  const action = argv[0]
  if (action !== 'install' && action !== 'remove') throw new Error(HELP)
  let directory: string | undefined
  let config: string | undefined
  for (let i = 1; i < argv.length; i += 2) {
    const [flag, value] = argv.slice(i, i + 2)
    if (!value) throw new Error(HELP)
    if (flag === '--dir' && directory === undefined) directory = resolve(value)
    else if (flag === '--config' && config === undefined && action === 'install') config = resolve(value)
    else throw new Error(HELP)
  }
  if (config !== undefined) readOptionsFile(config)
  if (directory === undefined) {
    const dir = await (deps.resolveAgentDir
      ? deps.resolveAgentDir()
      : resolveOmoAgentDir({ env: deps.env, platform: deps.platform }))
    directory = join(dir, 'extensions')
  }
  const target = join(directory, 'vargus.ts')
  if (action === 'remove') {
    const info = await lstat(target).catch(error => {
      if (!isMissing(error)) throw error
    })
    if (!info) {
      console.log(`VArgus loader is not configured: ${target}`)
      return 0
    }
    // Lock the link path itself so removing a symlink unlinks it without deleting the target.
    const removed = await withControlLock(target + '.vargus.lock', async () => {
      let previous: string
      try { previous = await readFile(target, 'utf8') }
      catch (error) {
        if (isMissing(error)) return false
        throw error
      }
      if (!parseOmoLoader(previous)) throw new Error(`Refusing to replace an unrelated or modified extension: ${target}`)
      await unlink(target)
      return true
    }, 'Another VArgus setup is editing this OmO extension. Run the command again.')
    console.log(removed
      ? `VArgus loader removed: ${target}\nRun /reload in each OmO session to restore its native footer.`
      : `VArgus loader is not configured: ${target}`)
    return 0
  }

  const entryHref = deps.entryHref ?? new URL('../hosts/omo/register.ts', import.meta.url).href
  const status = await withSettingsLock(target, async file => {
    let previous: string | undefined
    try { previous = await readFile(file, 'utf8') }
    catch (error) {
      if (!isMissing(error)) throw error
    }
    const parsed = previous === undefined ? undefined : parseOmoLoader(previous)
    if (previous !== undefined && !parsed) {
      throw new Error(`Refusing to replace an unrelated or modified extension: ${target}`)
    }
    const nextConfig = config === undefined ? parsed?.configPath : config
    const loader = loaderSource(
      JSON.stringify(entryHref),
      nextConfig === undefined ? undefined : JSON.stringify(nextConfig),
    )
    if (previous === loader) return 'already' as const
    await writeSetupFile(file, previous, loader)
    return 'installed' as const
  }, 'Another VArgus setup is editing this OmO extension. Run the command again.')

  console.log(status === 'already'
    ? `VArgus loader is already configured: ${target}`
    : `VArgus loader installed: ${target}\nRun /reload in OmO. Use /vargus off to restore the native footer.`)
  return 0
}
