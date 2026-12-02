import { homedir } from 'node:os'
import { staleLine, staleParts } from '../render/freshness.ts'
import { cachePath, defaultCacheDir, readCache, writeCache } from '../hosts/antigravity/cache.ts'
import { collectAntigravityPayload, parseTerminalWidth, type AntigravityPayload } from '../hosts/antigravity/collect.ts'
import { antigravityDisplay } from '../hosts/antigravity/display.ts'
import { updateAntigravityRate } from '../hosts/antigravity/rate.ts'
import { collectAntigravitySubagentCounts } from '../hosts/antigravity/subagents.ts'
import { collectDeclaredSkillRoots, readTranscriptState, resolveConversationId, resolveTranscriptPath } from '../hosts/antigravity/transcript.ts'
import { readCachedVcs } from '../hosts/antigravity/vcs.ts'
import { resolveLabels } from '../i18n/index.ts'
import { readCheckoutOptionsSafe, readOptionsFile } from '../node/options.ts'
import { detectWsl } from '../node/wsl.ts'
import { mergeOptionLayers, resolveOptions } from '../options.ts'
import { configErrorLine, isFragmentKey, joinParts, renderParts, type RenderedPart } from '../render/index.ts'
import { makeTheme } from '../theme/index.ts'

export const ANTIGRAVITY_THEME = 'agy-tokyonight'
export const STATUSLINE_PADDING = '  '

type CachedRowV2 = { version: 2; parts: string[] }
type CachedRowV3 = { version: 3; parts: RenderedPart[] }
type CachedRow = CachedRowV2 | CachedRowV3

function isRenderedPart(value: unknown): value is RenderedPart {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && isFragmentKey((value as { key?: unknown }).key)
    && typeof (value as { text?: unknown }).text === 'string'
}

function isCachedRowV3(value: unknown): value is CachedRowV3 {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (value as { version?: unknown }).version === 3
    && Array.isArray((value as { parts?: unknown }).parts)
    && (value as { parts: unknown[] }).parts.every(isRenderedPart)
}

function isCachedRowV2(value: unknown): value is CachedRowV2 {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (value as { version?: unknown }).version === 2
    && Array.isArray((value as { parts?: unknown }).parts)
    && (value as { parts: unknown[] }).parts.every(part => typeof part === 'string')
}

function subtractPadding(columns: number | undefined): number | undefined {
  return columns !== undefined ? Math.max(0, columns - STATUSLINE_PADDING.length) : undefined
}

function availableColumns(width: unknown): number | undefined {
  return subtractPadding(parseTerminalWidth(width))
}

function sameParts(a: readonly RenderedPart[], b: readonly RenderedPart[]): boolean {
  return a.length === b.length && a.every((part, i) => part.key === b[i]!.key && part.text === b[i]!.text)
}

export type StatuslineRuntime = {
  givenOptions?: Record<string, unknown>
  configError?: unknown
  home?: string
  appDataDir?: string
  isWsl?: boolean
  noColor?: boolean
  cacheDir?: string
  now?: number
  observedAt?: number
  fallbackCwd?: string
}

export async function renderAntigravityStatusLine(
  payload: AntigravityPayload,
  runtime: StatuslineRuntime = {},
): Promise<string> {
  if (runtime.configError !== undefined) {
    const noColor = runtime.noColor ?? Boolean(process.env.NO_COLOR)
    const options = resolveOptions(runtime.givenOptions ?? {})
    const theme = makeTheme(options.theme, noColor, ANTIGRAVITY_THEME, options.customTheme)
    const columns = availableColumns(payload.terminal_width)
    const errLine = configErrorLine(runtime.configError, { t: theme, l: resolveLabels('en'), columns })
    return errLine ? `${STATUSLINE_PADDING}${errLine}` : ''
  }
  const id = resolveConversationId(payload)
  if (!id) return (await collectLine(payload, runtime)).line
  const dir = runtime.cacheDir ?? defaultCacheDir()
  const isWsl = runtime.isWsl ?? detectWsl()
  const noColor = runtime.noColor ?? Boolean(process.env.NO_COLOR)
  const options = resolveOptions(runtime.givenOptions ?? {})
  const key = JSON.stringify([runtime.appDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR, runtime.home ?? homedir(),
    id, payload.workspace?.current_dir ?? payload.cwd ?? runtime.fallbackCwd ?? process.cwd(),
    options, noColor, isWsl])
  const file = cachePath(dir, 'row', key)
  const previousPromise = readCache<CachedRow | string>(file)
  let current: { parts: RenderedPart[]; line: string }
  try {
    current = await collectLine(payload, runtime)
  } catch (error) {
    const previous = await previousPromise
    const columns = availableColumns(payload.terminal_width)
    const style = { t: makeTheme(options.theme, noColor, ANTIGRAVITY_THEME, options.customTheme), l: resolveLabels('en'), isWsl }
    if (isCachedRowV3(previous) || isCachedRowV2(previous)) {
      const stale = staleParts(previous.parts, columns, style)
      if (stale) return STATUSLINE_PADDING + stale
    } else if (typeof previous === 'string' && previous.length > 0) {
      const body = previous.startsWith(STATUSLINE_PADDING) ? previous.slice(STATUSLINE_PADDING.length) : previous
      const stale = staleLine(body, columns, style)
      if (stale) return STATUSLINE_PADDING + stale
    }
    throw error
  }
  const previous = await previousPromise
  if (!isCachedRowV3(previous) || !sameParts(previous.parts, current.parts)) {
    await writeCache(dir, file, { version: 3, parts: current.parts } satisfies CachedRowV3).catch(() => {})
  }
  return current.line
}

async function collectLine(payload: AntigravityPayload, runtime: StatuslineRuntime): Promise<{ parts: RenderedPart[]; line: string }> {
  const now = runtime.now ?? Date.now()
  const home = runtime.home ?? homedir()
  const appDataDir = runtime.appDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR
  const isWsl = runtime.isWsl ?? detectWsl()
  const noColor = runtime.noColor ?? Boolean(process.env.NO_COLOR)
  const cacheDir = runtime.cacheDir ?? defaultCacheDir()
  const options = resolveOptions(runtime.givenOptions ?? {})
  const theme = makeTheme(options.theme, noColor, ANTIGRAVITY_THEME, options.customTheme)
  const labels = resolveLabels('en')
  const values = collectAntigravityPayload(payload, {
    labels,
    home,
    isWsl,
    now,
    fallbackCwd: runtime.fallbackCwd ?? process.cwd(),
  })
  values.core.columns = subtractPadding(values.core.columns)

  const collectVcs = options.repo || options.branch || options.status
  const needTranscript = options.tokens || options.session || options.callCounts || collectVcs
  let mutatingToolsSeen = 0
  let sessionKey = ''

  if (needTranscript) {
    const transcriptPath = await resolveTranscriptPath(payload, { home, appDataDir })
    if (transcriptPath) {
      sessionKey = transcriptPath
      const baseContext = {
        cwd: values.core.cwd,
        projectDir: payload.workspace?.project_dir,
        home,
        appDataDir,
      }
      let skillRootsPromise: Promise<readonly string[]> | undefined
      const transcriptContext = {
        ...baseContext,
        resolveSkillRoots: () => (skillRootsPromise ??= collectDeclaredSkillRoots(baseContext)),
      }
      const transcript = await readTranscriptState(transcriptPath, cacheDir, transcriptContext)
      if (options.session) values.session.startedAt = transcript.startedAt
      mutatingToolsSeen = transcript.mutatingToolsSeen
      const [counts, rate, vcs] = await Promise.all([
        (options.tokens || options.callCounts) && options.includeSubagents && transcript.subagentIds.length > 0
          ? collectAntigravitySubagentCounts({
            rootTranscriptPath: transcriptPath,
            rootId: resolveConversationId(payload),
            rootTranscript: transcript,
            cacheDir,
            context: transcriptContext,
          })
          : Promise.resolve((options.tokens || options.callCounts) ? transcript.counts : undefined),
        options.tokens && transcript.firstLineHash
          ? updateAntigravityRate(transcriptPath, transcript, payload, cacheDir, now, runtime.observedAt ?? now)
          : Promise.resolve(undefined),
        collectVcs && values.core.cwd
          ? readCachedVcs(values.core.cwd, sessionKey, mutatingToolsSeen, cacheDir, now)
          : Promise.resolve(undefined),
      ])
      if (counts !== undefined) values.session.counts = counts
      if (rate !== undefined) values.session.tokensPerSecond = rate
      if (vcs !== undefined) values.vcs = vcs
    }
  }

  if (collectVcs && values.core.cwd && !sessionKey) {
    values.vcs = await readCachedVcs(
      values.core.cwd,
      sessionKey,
      mutatingToolsSeen,
      cacheDir,
      now,
    )
  }

  const parts = renderParts({
    v: values,
    display: antigravityDisplay(values.session),
    o: options,
    l: labels,
    t: theme,
    now,
  })
  const rendered = joinParts(parts, theme)
  return { parts, line: rendered ? `${STATUSLINE_PADDING}${rendered}` : '' }
}

const STATUSLINE_HELP = `Usage (Antigravity CLI internal):
  vargus statusline [--theme NAME] [--config FILE]

Reads Antigravity statusLine JSON from stdin and prints one ANSI status row.
Configured via \`vargus install antigravity\` or \`/statusline\` in Antigravity CLI.`

export async function statusline(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(STATUSLINE_HELP)
    return 0
  }
  const checkout = readCheckoutOptionsSafe()
  let given = checkout.ok ? checkout.options : {}
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!
    const value = args[++i]
    if (value === undefined) throw new Error(`Missing value for ${flag}.`)
    if (flag === '--theme') given = mergeOptionLayers(given, { theme: value })
    else if (flag === '--config') given = mergeOptionLayers(given, readOptionsFile(value))
    else throw new Error(`Unknown VArgus option: ${flag}.`)
  }

  if (process.stdin.isTTY) {
    throw new Error('vargus statusline reads Antigravity statusLine JSON from stdin. Configure it in ~/.gemini/antigravity-cli/settings.json or with /statusline.')
  }

  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw.trim()) return 0

  let payload: AntigravityPayload
  try {
    payload = JSON.parse(raw) as AntigravityPayload
  } catch {
    return 0
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 0

  const now = Date.now()
  const observedAt = now - Math.round(process.uptime() * 1000)
  const line = await renderAntigravityStatusLine(payload, {
    givenOptions: given,
    configError: checkout.ok ? undefined : checkout.error,
    now,
    observedAt,
  })
  if (line) process.stdout.write(`${line}\n`)
  return 0
}
