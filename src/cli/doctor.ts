import { lstat, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULTS, parseOptions, validOption, type PickerOptionKey } from '../options.ts'
import { AUTO_THEME, FALLBACK_THEME, lookupPaletteName, parseCustomTheme } from '../theme/index.ts'
import { TOKEN_NAMES } from '../theme/palettes.ts'
import { isVargusStatusLine as isAntigravityVargusStatusLine, parseVargusStatusLineCommand, resolveAntigravitySettingsPath } from './antigravity-setup.ts'
import { isCurrentVargusReader, isVargusStatusLine as isClaudeVargusStatusLine, resolveClaudePaths } from './claude-setup.ts'
import { extractCodexHookLauncher, isVargusCallback, type CodexHookGroup } from './codex/setup.ts'
import { startupDirectory } from './codex/startup.ts'
import {
  CHECKOUT, defaultHome, defaultLinkDir, envValue, findPathLauncher,
  inspectLauncherFile, linkFileName, readPackageVersion, resolveLauncherToken, type LauncherFileInfo,
} from './launcher.ts'
import { parseOmoLoader, resolveOmoAgentDir } from './omo.ts'
import { isObject, samePath } from './settings.ts'

const REQUIRED_NODE = '24.12.0'
const HEX_COLOR = /^#[0-9a-f]{6}$/i
const RETIRED_KEYS = new Set([
  'spendLimit', 'workflowRuns', 'otherModelWeekly', 'detachedHead',
  'codexAgentCounts', 'codexSkillCounts', 'blankStopped', 'detailView',
  'codexShortModel', 'tmuxOutput',
])
const TOKEN_NAME_SET = new Set<string>(TOKEN_NAMES)
const HELP = `Usage:
  vargus doctor [--json]

Inspects Node, vargus.jsonc, the PATH launcher, and setup state across all four hosts.`

export type CheckStatus = 'ok' | 'warn' | 'error' | 'not-installed'

export type DoctorCheck = {
  status: CheckStatus
  summary: string
  details?: string[]
  hint?: string
}

export type DoctorReport = {
  ok: boolean
  version: string
  checkout: string
  node: DoctorCheck & { version: string; required: string }
  config: DoctorCheck & { path: string }
  launcher: DoctorCheck & { path?: string; target?: string; defaultPath: string; onPath?: boolean }
  hosts: {
    antigravity: DoctorCheck
    claude: DoctorCheck
    codex: DoctorCheck
    omo: DoctorCheck
  }
}

export type DoctorDeps = {
  checkout?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  nodeVersion?: string
  resolveOmoDir?: () => Promise<string>
}

function allowMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error
}

function checkNode(version: string): DoctorCheck & { version: string; required: string } {
  const parts = version.replace(/^v/, '').split('-')[0]?.split('.').map(Number) ?? []
  const major = parts[0] ?? 0
  const minor = parts[1] ?? 0
  const ok = major > 24 || (major === 24 && minor >= 12)
  return {
    status: ok ? 'ok' : 'error',
    version,
    required: REQUIRED_NODE,
    summary: ok ? `v${version} (>= ${REQUIRED_NODE})` : `v${version} (requires >= ${REQUIRED_NODE})`,
    hint: ok ? undefined : `Upgrade Node.js to ${REQUIRED_NODE} or later.`,
  }
}

function validateCustomTheme(value: unknown, warnings: string[]): void {
  if (!isObject(value)) {
    warnings.push('"customTheme" must be an object (ignored)')
    return
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'polarity') {
      const normalized = typeof entry === 'string' ? entry.trim().toLowerCase() : ''
      if (normalized !== 'dark' && normalized !== 'light') {
        warnings.push('invalid customTheme.polarity (expected "dark" or "light")')
      }
    } else if (TOKEN_NAME_SET.has(key)) {
      if (typeof entry !== 'string' || !HEX_COLOR.test(entry.trim())) {
        warnings.push(`invalid customTheme.${key} (expected "#rrggbb")`)
      }
    } else {
      warnings.push(`unknown customTheme key "${key}" (ignored)`)
    }
  }
  if (!parseCustomTheme(value)) {
    warnings.push('"customTheme" has no valid #rrggbb token overrides (ignored)')
  }
}

function validateConfigSemantics(parsed: Record<string, unknown>): string[] {
  const warnings: string[] = []
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'codexAutoStart') {
      if (typeof value !== 'boolean') warnings.push('"codexAutoStart" expects a boolean')
      continue
    }
    if (key === 'customTheme') {
      validateCustomTheme(value, warnings)
      continue
    }
    if (Object.hasOwn(DEFAULTS, key)) {
      const optionKey = key as PickerOptionKey
      if (!validOption(optionKey, value)) {
        const expected = optionKey === 'folderFoldThreshold'
          ? 'a positive integer'
          : optionKey === 'rateLimitsPercent'
            ? '"used" or "remaining"'
            : optionKey === 'rateLimitsTime'
              ? '"countdown" or "elapsed"'
              : `a ${typeof DEFAULTS[optionKey]}`
        warnings.push(`"${key}" expects ${expected}`)
      } else if (optionKey === 'theme') {
        const themeName = value as string
        if (themeName.trim().toLowerCase() !== AUTO_THEME && !lookupPaletteName(themeName)) {
          warnings.push(`unknown theme "${themeName}" (falls back to "${FALLBACK_THEME}"; run \`vargus themes\` to list valid themes)`)
        }
      }
      continue
    }
    warnings.push(RETIRED_KEYS.has(key) ? `"${key}" was removed and is ignored` : `unknown option "${key}" (ignored)`)
  }
  return warnings
}

async function checkConfig(checkout: string): Promise<DoctorCheck & { path: string }> {
  const path = join(checkout, 'vargus.jsonc')
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'ok', path, summary: 'using built-in defaults (no vargus.jsonc)' }
    }
    return {
      status: 'error',
      path,
      summary: `could not read ${path}: ${(error as Error).message}`,
    }
  }
  try {
    const parsed = parseOptions(raw)
    const warnings = validateConfigSemantics(parsed)
    if (warnings.length > 0) {
      return {
        status: 'warn',
        path,
        summary: `${warnings.length} config warning${warnings.length === 1 ? '' : 's'} in ${path}`,
        details: warnings,
        hint: 'Check option names and values against vargus.sample.jsonc.',
      }
    }
    const count = Object.keys(parsed).length
    return {
      status: 'ok',
      path,
      summary: `valid (${count} override${count === 1 ? '' : 's'}) at ${path}`,
    }
  } catch (error) {
    return {
      status: 'error',
      path,
      summary: `invalid vargus.jsonc: ${(error as Error).message}`,
      hint: `Fix JSONC syntax or remove ${path}.`,
    }
  }
}

async function checkLauncher(
  checkout: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<DoctorReport['launcher']> {
  const defaultDir = defaultLinkDir(env, platform)
  const defaultPath = join(defaultDir, linkFileName(platform))
  const [found, defaultInfo] = await Promise.all([
    findPathLauncher({ checkout, env, platform }),
    inspectLauncherFile(defaultPath, checkout, env, platform),
  ])

  if (found.status === 'match') {
    const details = defaultInfo.status === 'other-vargus' && defaultInfo.broken
      ? [`Default launcher ${defaultPath} is broken (-> ${defaultInfo.target}).`]
      : undefined
    return {
      status: 'ok',
      path: found.path,
      target: found.target,
      defaultPath,
      onPath: true,
      summary: `${found.path} (${found.kind}) -> ${found.target}`,
      details,
    }
  }
  if (defaultInfo.status === 'other-vargus' && defaultInfo.broken) {
    return {
      status: 'error',
      path: defaultPath,
      target: defaultInfo.target,
      defaultPath,
      summary: `${defaultPath} is a broken VArgus link (-> ${defaultInfo.target})`,
      hint: 'Run `vargus link` from this checkout to repoint it.',
    }
  }
  if (found.status === 'other') {
    return {
      status: 'warn',
      path: found.path,
      target: found.target,
      defaultPath,
      onPath: true,
      summary: found.isVargus
        ? `${found.path} resolves to another checkout (${found.target})`
        : `${found.path} is not a VArgus launcher (${found.target})`,
      hint: 'Run `./bin/vargus link` or adjust PATH order.',
    }
  }
  if (defaultInfo.status === 'match') {
    return {
      status: 'warn',
      defaultPath,
      target: defaultInfo.target,
      onPath: false,
      summary: `${defaultPath} points here, but ${defaultDir} is not on PATH`,
      hint: `Add ${defaultDir} to PATH.`,
    }
  }
  return {
    status: 'warn',
    defaultPath,
    onPath: false,
    summary: '`vargus` not found on PATH',
    hint: 'Run `./bin/vargus link` to create a PATH launcher.',
  }
}

async function readOptionalJson(file: string): Promise<{ missing?: true; data?: Record<string, unknown>; error?: string }> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { missing: true }
    return { error: `could not read ${file}: ${(error as Error).message}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { error: `invalid JSON in ${file}: ${(error as Error).message}` }
  }
  if (!isObject(parsed)) return { error: `expected a JSON object in ${file}` }
  return { data: parsed }
}

function describeLauncherMismatch(info: Exclude<LauncherFileInfo, { status: 'match' }>): string {
  if (info.status === 'absent') return 'does not exist'
  if (info.status === 'other-vargus') {
    if (info.broken) return `is a broken link (-> ${info.target})`
    return info.kind === 'direct' ? 'points to another checkout' : `points to ${info.target}`
  }
  return 'is not a VArgus launcher'
}

async function checkAntigravity(
  checkout: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  launcher: DoctorReport['launcher'],
): Promise<DoctorCheck> {
  let settingsPath: string
  try {
    settingsPath = resolveAntigravitySettingsPath(env, platform)
  } catch (error) {
    return { status: 'error', summary: (error as Error).message }
  }
  const read = await readOptionalJson(settingsPath)
  if (read.missing) return { status: 'not-installed', summary: `not configured (${settingsPath} absent)` }
  if (read.error) return { status: 'error', summary: read.error }

  const statusLine = read.data!.statusLine
  if (statusLine === undefined || typeof statusLine === 'boolean') {
    return { status: 'not-installed', summary: `not configured in ${settingsPath}` }
  }
  if (!isObject(statusLine)
    || (statusLine.type !== undefined && statusLine.type !== 'command')
    || (statusLine.command !== undefined && typeof statusLine.command !== 'string')) {
    return { status: 'error', summary: `malformed statusLine entry in ${settingsPath}` }
  }
  const command = statusLine.command?.trim()
  if (!command) return { status: 'not-installed', summary: `not configured in ${settingsPath}` }
  if (!isAntigravityVargusStatusLine(command)) {
    return {
      status: 'warn',
      summary: `different statusLine command configured in ${settingsPath}`,
      details: [`command: ${command}`],
    }
  }

  const parsed = parseVargusStatusLineCommand(command, platform)!
  const details = [`command: ${command}`]
  if (statusLine.padding !== undefined) details.push(`padding: ${String(statusLine.padding)}`)
  if (statusLine.stack_with_default !== undefined) details.push(`stack_with_default: ${String(statusLine.stack_with_default)}`)

  if (parsed.isBare) {
    if (launcher.status !== 'ok') {
      return {
        status: 'warn',
        summary: `configured in ${settingsPath}, but \`vargus\` on PATH is not ready`,
        details,
        hint: launcher.hint ?? 'Run `./bin/vargus link`.',
      }
    }
  } else {
    const expanded = resolveLauncherToken(parsed.rawToken, env, platform)
    const info = await inspectLauncherFile(expanded, checkout, env, platform)
    if (info.status !== 'match') {
      return {
        status: 'warn',
        summary: `configured in ${settingsPath}, but ${expanded} ${describeLauncherMismatch(info)}`,
        details,
        hint: 'Run `vargus link` or update statusLine.command.',
      }
    }
  }

  if (statusLine.enabled === false) {
    return {
      status: 'warn',
      summary: `configured in ${settingsPath} but disabled (enabled: false)`,
      details,
      hint: 'Run `/statusline on` inside Antigravity CLI.',
    }
  }
  return { status: 'ok', summary: `configured in ${settingsPath}`, details }
}

async function checkClaude(
  checkout: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<DoctorCheck> {
  let paths: { config: string; data: string; path: string }
  try {
    paths = resolveClaudePaths(env, platform)
  } catch (error) {
    return { status: 'error', summary: (error as Error).message }
  }
  const read = await readOptionalJson(paths.path)
  if (read.missing) return { status: 'not-installed', summary: `not configured (${paths.path} absent)` }
  if (read.error) return { status: 'error', summary: read.error }
  const settings = read.data!

  const knownPath = join(paths.config, 'plugins', 'known_marketplaces.json')
  const known = await readOptionalJson(knownPath)
  const enabledPlugins = isObject(settings.enabledPlugins) ? settings.enabledPlugins : undefined
  const pluginEntry = enabledPlugins?.['vargus@vargus']
  const pluginEnabled = pluginEntry === true
  const pluginDisabled = pluginEntry === false

  const extraMarketplaces = isObject(settings.extraKnownMarketplaces) ? settings.extraKnownMarketplaces : undefined
  const settingsMarket = isObject(extraMarketplaces?.vargus) && isObject(extraMarketplaces.vargus.source)
    ? extraMarketplaces.vargus.source : undefined
  const knownMarket = known.data && isObject(known.data.vargus) && isObject(known.data.vargus.source)
    ? known.data.vargus.source : undefined
  const marketSource = settingsMarket ?? knownMarket

  const hasVargusReader = isClaudeVargusStatusLine(settings.statusLine)
  const hasAnyStatusLine = settings.statusLine !== undefined
  if (!pluginEnabled && !pluginDisabled && !hasVargusReader && !marketSource) {
    const details = hasAnyStatusLine ? [`another statusLine is configured in ${paths.path}`] : undefined
    return { status: 'not-installed', summary: `not configured at user scope (${paths.path})`, details }
  }

  const warnings: string[] = []
  if (known.error) warnings.push(known.error)
  if (pluginDisabled) warnings.push(`vargus@vargus is disabled in ${paths.path}`)
  else if (!pluginEnabled) {
    warnings.push(hasVargusReader
      ? `user statusLine reader is configured, but vargus@vargus is not enabled at user scope (may be project/local scope)`
      : `vargus marketplace is registered, but vargus@vargus is not enabled at user scope`)
  }

  if (pluginEnabled && !hasVargusReader) {
    warnings.push(hasAnyStatusLine
      ? `vargus@vargus is enabled, but a different statusLine is configured in ${paths.path}`
      : `vargus@vargus is enabled, but statusLine is missing in ${paths.path}`)
  } else if (hasVargusReader && !isCurrentVargusReader((settings.statusLine as { command: string }).command, paths.data, env, platform)) {
    warnings.push(`outdated statusLine reader in ${paths.path} (missing $f.live stale-row support)`)
  }

  if (marketSource && marketSource.source === 'directory') {
    const marketDir = typeof marketSource.path === 'string' ? marketSource.path : ''
    if (!marketDir) {
      warnings.push('vargus directory marketplace has an empty path')
    } else {
      const info = await stat(marketDir).catch(allowMissing)
      if (!info?.isDirectory()) {
        warnings.push(`vargus marketplace directory is missing: ${marketDir}`)
      } else if (!(await samePath(marketDir, checkout, platform))) {
        warnings.push(`vargus marketplace points to ${marketDir} instead of ${checkout}`)
      }
    }
  }

  if (warnings.length) {
    return {
      status: 'warn',
      summary: warnings[0]!,
      details: warnings.slice(1),
      hint: 'Run `vargus install claude` to repair or upgrade user-scope setup.',
    }
  }
  return { status: 'ok', summary: `user-scope plugin and current reader configured in ${paths.path}` }
}

async function checkCodex(
  checkout: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  launcher: DoctorReport['launcher'],
): Promise<DoctorCheck> {
  const codexHome = envValue(env, 'CODEX_HOME', platform) || join(defaultHome(env, platform), '.codex')
  const hooksPath = join(codexHome, 'hooks.json')
  const autostartDir = startupDirectory(codexHome)
  const hasAutostart = Boolean(await lstat(autostartDir).catch(allowMissing))
  const read = await readOptionalJson(hooksPath)
  if (read.missing) {
    if (hasAutostart) {
      return {
        status: 'warn',
        summary: `leftover vargus/autostart directory at ${autostartDir} without hooks.json`,
        hint: 'Run `vargus remove codex` to clean up.',
      }
    }
    return {
      status: 'not-installed',
      summary: `no startup hooks in ${hooksPath}`,
      details: ['Manual `!vargus on` inside Codex tmux/psmux works without startup hooks.'],
    }
  }
  if (read.error) return { status: 'error', summary: read.error }
  const hooks = read.data!.hooks === undefined ? {} : read.data!.hooks
  if (!isObject(hooks)) return { status: 'error', summary: `expected a hooks object in ${hooksPath}` }

  const findCallbacks = (event: string, hookName: 'session-start' | 'prompt') => {
    const groups = Array.isArray(hooks[event]) ? (hooks[event] as CodexHookGroup[]) : []
    return groups.flatMap(group => Array.isArray(group?.hooks)
      ? group.hooks.filter(cb => cb && isVargusCallback(cb, hookName))
      : [])
  }
  const startHooks = findCallbacks('SessionStart', 'session-start')
  const promptHooks = findCallbacks('UserPromptSubmit', 'prompt')
  if (!startHooks.length && !promptHooks.length) {
    if (hasAutostart) {
      return {
        status: 'warn',
        summary: `leftover vargus/autostart directory at ${autostartDir} without VArgus hooks`,
        hint: 'Run `vargus remove codex` to clean up.',
      }
    }
    return {
      status: 'not-installed',
      summary: `no startup hooks in ${hooksPath}`,
      details: ['Manual `!vargus on` inside Codex tmux/psmux works without startup hooks.'],
    }
  }

  const warnings: string[] = []
  if (!startHooks.length || !promptHooks.length) {
    warnings.push(`missing ${!startHooks.length ? 'SessionStart' : 'UserPromptSubmit'} hook in ${hooksPath}`)
  }
  if (!hasAutostart) warnings.push(`missing autostart directory ${autostartDir}`)

  const details: string[] = []
  for (const cb of [...startHooks, ...promptHooks]) {
    const cmd = cb.command ?? ''
    details.push(cmd)
    const parsed = extractCodexHookLauncher(cmd, platform)
    if (!parsed) continue
    if (parsed.isBare) {
      if (launcher.status !== 'ok') {
        warnings.push(`hook uses bare \`${parsed.launcher}\`, but \`vargus\` on PATH is not ready`)
      }
    } else {
      const expanded = resolveLauncherToken(parsed.rawToken, env, platform, { powershell: parsed.powershell })
      const info = await inspectLauncherFile(expanded, checkout, env, platform)
      if (info.status !== 'match') {
        warnings.push(`hook target ${expanded} ${describeLauncherMismatch(info)}`)
      }
    }
  }

  if (warnings.length) {
    return {
      status: 'warn',
      summary: warnings[0]!,
      details: [...warnings.slice(1), ...details],
      hint: 'Run `vargus link` (if hooks use the PATH launcher) or `vargus remove codex && vargus install codex`.',
    }
  }
  return { status: 'ok', summary: `startup hooks active in ${hooksPath}`, details }
}

async function checkOmo(
  checkout: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  resolveOmoDir?: () => Promise<string>,
): Promise<DoctorCheck> {
  let extensionsDir: string
  let fallbackNote: string | undefined
  try {
    const dir = await (resolveOmoDir ? resolveOmoDir() : resolveOmoAgentDir({ env, platform, timeoutMs: 3000 }))
    extensionsDir = join(dir, 'extensions')
  } catch {
    extensionsDir = join(defaultHome(env, platform), '.omo', 'agent', 'extensions')
    fallbackNote = 'omo config agent-dir --json unavailable; checked default path'
  }
  const loaderPath = join(extensionsDir, 'vargus.ts')
  let content: string
  try {
    content = await readFile(loaderPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        status: 'not-installed',
        summary: `not installed (${loaderPath} absent)`,
        details: fallbackNote ? [fallbackNote] : undefined,
      }
    }
    return { status: 'error', summary: `could not read ${loaderPath}: ${(error as Error).message}` }
  }
  const parsed = parseOmoLoader(content)
  if (!parsed) {
    return {
      status: 'warn',
      summary: `unrelated or modified extension at ${loaderPath}`,
      details: fallbackNote ? [fallbackNote] : undefined,
    }
  }
  let entryPath: string
  try {
    entryPath = fileURLToPath(parsed.entryHref)
  } catch {
    return { status: 'error', summary: `invalid loader URL in ${loaderPath}: ${parsed.entryHref}` }
  }

  if (parsed.configPath !== undefined) {
    let configText: string
    try {
      configText = await readFile(parsed.configPath, 'utf8')
    } catch (error) {
      return {
        status: 'error',
        summary: `loader ${loaderPath} references unreadable --config ${parsed.configPath}: ${(error as Error).message}`,
        hint: 'Create the config file or reinstall OmO with a valid --config.',
      }
    }
    try {
      parseOptions(configText)
    } catch (error) {
      return {
        status: 'error',
        summary: `loader ${loaderPath} has invalid --config ${parsed.configPath}: ${(error as Error).message}`,
        hint: `Fix JSONC syntax in ${parsed.configPath}.`,
      }
    }
  }

  const expectedRegister = join(checkout, 'src', 'hosts', 'omo', 'register.ts')
  const targetInfo = await stat(entryPath).catch(allowMissing)
  const matchesCheckout = Boolean(targetInfo?.isFile()) && await samePath(entryPath, expectedRegister, platform)
  const details = [...(fallbackNote ? [fallbackNote] : []), `entry: ${entryPath}`]
  if (parsed.configPath) details.push(`config: ${parsed.configPath}`)
  if (!matchesCheckout) {
    return {
      status: 'warn',
      summary: `${loaderPath} points to ${entryPath}${targetInfo?.isFile() ? '' : ' (missing)'}`,
      details,
      hint: 'Run `vargus install omo` from this checkout to update it.',
    }
  }
  return { status: 'ok', summary: `loader installed at ${loaderPath}`, details }
}

export async function collectDoctorReport(deps: DoctorDeps = {}): Promise<DoctorReport> {
  const checkout = deps.checkout ?? CHECKOUT
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const [version, node, config, launcher] = await Promise.all([
    readPackageVersion(checkout),
    Promise.resolve(checkNode(deps.nodeVersion ?? process.versions.node)),
    checkConfig(checkout),
    checkLauncher(checkout, env, platform),
  ])
  const [antigravity, claude, codex, omo] = await Promise.all([
    checkAntigravity(checkout, env, platform, launcher),
    checkClaude(checkout, env, platform),
    checkCodex(checkout, env, platform, launcher),
    checkOmo(checkout, env, platform, deps.resolveOmoDir),
  ])
  const checks = [node, config, launcher, antigravity, claude, codex, omo]
  return {
    ok: checks.every(check => check.status !== 'error'),
    version,
    checkout,
    node,
    config,
    launcher,
    hosts: { antigravity, claude, codex, omo },
  }
}

const TAG: Record<CheckStatus, string> = {
  ok: 'ok',
  warn: 'warn',
  error: 'error',
  'not-installed': 'not installed',
}

function formatCheck(name: string, check: DoctorCheck): string[] {
  const lines = [`  ${name.padEnd(13)} [${TAG[check.status]}] ${check.summary}`]
  for (const detail of check.details ?? []) lines.push(`    - ${detail}`)
  if (check.hint) lines.push(`    hint: ${check.hint}`)
  return lines
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = [
    `VArgus doctor v${report.version} (${report.checkout})`,
    ...formatCheck('Node', report.node),
    ...formatCheck('Config', report.config),
    ...formatCheck('Launcher', report.launcher),
    'Hosts:',
    ...formatCheck('Antigravity', report.hosts.antigravity),
    ...formatCheck('Claude', report.hosts.claude),
    ...formatCheck('Codex', report.hosts.codex),
    ...formatCheck('OmO', report.hosts.omo),
  ]
  return lines.join('\n')
}

export async function doctor(argv: string[], deps: DoctorDeps = {}): Promise<number> {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(HELP)
    return 0
  }
  const json = argv.length === 1 && argv[0] === '--json'
  if (argv.length > 0 && !json) throw new Error(HELP)
  const report = await collectDoctorReport(deps)
  console.log(json ? JSON.stringify(report, null, 2) : formatDoctorReport(report))
  return report.ok ? 0 : 1
}
