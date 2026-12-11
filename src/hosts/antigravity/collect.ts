import { FIVE_HOUR_MS, SEVEN_DAY_MS, resetTime, type QuotaWindow } from '../../core/limits.ts'
import { en, type Labels } from '../../i18n/en.ts'
import { cacheHitFromSplitInput, initialSession } from '../../core/session.ts'
import type { Values } from '../../core/types.ts'
import { initialVcs } from '../../core/vcs.ts'

export type AntigravityModel = {
  id?: string
  display_name?: string
  effort?: string
}

export type AntigravityContextWindow = {
  current_usage?: {
    input_tokens?: number
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
    output_tokens?: number
  } | null
  total_input_tokens?: number
  total_output_tokens?: number
  context_window_size?: number
  used_percentage?: number
  remaining_percentage?: number
}

export type AntigravityQuotaBucket = {
  remaining_fraction?: number
  reset_time?: string
  reset_in_seconds?: number
  disabled?: boolean
}

export type AntigravityPayload = {
  cwd?: string
  session_id?: string
  conversation_id?: string
  transcript_path?: string
  agent_state?: string
  model?: AntigravityModel | string
  workspace?: {
    current_dir?: string
    project_dir?: string
  }
  context_window?: AntigravityContextWindow | null
  quota?: Record<string, AntigravityQuotaBucket | null | undefined> | null
  terminal_width?: number
}

export type AntigravityEnv = {
  labels?: Labels
  home?: string
  isWsl?: boolean
  now?: number
  fallbackCwd?: string
}

const EFFORT_IN_LABEL = /\((low|medium|high|xhigh|max)\)\s*$/i
// Google's model guide explicitly names High as the default for these two models.
const HIGH_DEFAULT_MODEL = /^gemini-4-(?:neon|hydrogen)(?:-(?:low|medium|high|xhigh|max))?$/

function antigravityDefaultEffort(model: unknown): string | undefined {
  if (typeof model !== 'string') return undefined
  const id = model.replace(EFFORT_IN_LABEL, '').trim().toLowerCase().replace(/\s+/g, '-')
  return HIGH_DEFAULT_MODEL.test(id) ? 'high' : undefined
}

function extractModelAndEffort(raw: AntigravityPayload['model']): { model: string | undefined; effort: string | undefined } {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    const inferred = EFFORT_IN_LABEL.exec(trimmed)?.[1]?.toLowerCase()
    return { model: trimmed || undefined, effort: inferred }
  }
  if (!raw || typeof raw !== 'object') return { model: undefined, effort: undefined }
  const label = (typeof raw.display_name === 'string' && raw.display_name.trim())
    || (typeof raw.id === 'string' && raw.id.trim())
    || ''
  // On Antigravity 1.5.8's initial `authenticating` frames `model.effort` is
  // omitted while `display_name` already carries `(High)`. Inferring only the
  // five effort words keeps `Orchestrator (Carbon)` untouched and avoids startup flicker.
  const explicitEffort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim() : undefined
  const inferredEffort = explicitEffort ?? (label ? EFFORT_IN_LABEL.exec(label)?.[1]?.toLowerCase() : undefined)
  return {
    model: label || undefined,
    effort: inferredEffort,
  }
}

function validBucket(bucket: AntigravityQuotaBucket | null | undefined): bucket is AntigravityQuotaBucket & { remaining_fraction: number } {
  return Boolean(
    bucket
    && bucket.disabled !== true
    && typeof bucket.remaining_fraction === 'number'
    && Number.isFinite(bucket.remaining_fraction),
  )
}

function bucketPercentUsed(bucket: { remaining_fraction: number }): number {
  return Math.max(0, Math.min(100, (1 - bucket.remaining_fraction) * 100))
}

const MAX_DATE_MS = 8.64e15

function bucketResetTime(bucket: AntigravityQuotaBucket, now: number): number | null {
  const absolute = resetTime(bucket.reset_time)
  if (absolute !== null) return absolute
  if (typeof bucket.reset_in_seconds === 'number' && Number.isFinite(bucket.reset_in_seconds)) {
    const ms = now + bucket.reset_in_seconds * 1000
    if (Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS) return Math.trunc(ms)
  }
  return null
}

function preferredQuotaPrefix(model: string | undefined): 'gemini' | '3p' | null {
  if (!model) return null
  const trimmed = model.trim()
  if (/^(?:gemini|orchestrator)\b/i.test(trimmed)) return 'gemini'
  if (/^(?:claude|gpt)\b/i.test(trimmed)) return '3p'
  return null
}

function findSingleSuffixBucket(
  quota: Record<string, AntigravityQuotaBucket | null | undefined>,
  suffix: '-5h' | '-weekly',
): (AntigravityQuotaBucket & { remaining_fraction: number }) | undefined {
  const matches = Object.entries(quota)
    .filter(([key, value]) => key.endsWith(suffix) && validBucket(value))
    .map(([, value]) => value as AntigravityQuotaBucket & { remaining_fraction: number })
  return matches.length === 1 ? matches[0] : undefined
}

export function collectAntigravityLimits(
  quota: AntigravityPayload['quota'],
  model: string | undefined,
  now: number,
  labels: Labels = en,
): QuotaWindow[] {
  const limits: QuotaWindow[] = []
  if (!quota || typeof quota !== 'object') return limits

  const prefix = preferredQuotaPrefix(model)
  // Known model groups read only their own `gemini-*` or `3p-*` buckets so a
  // disabled/missing group never displays the other group's quota; unfamiliar
  // gateway models fall back only when a single `*-5h` / `*-weekly` bucket exists.
  const fiveHourBucket = prefix
    ? quota[`${prefix}-5h`]
    : findSingleSuffixBucket(quota, '-5h')
  const weeklyBucket = prefix
    ? quota[`${prefix}-weekly`]
    : findSingleSuffixBucket(quota, '-weekly')

  if (validBucket(fiveHourBucket)) {
    limits.push({
      label: labels.fiveHour,
      percent: bucketPercentUsed(fiveHourBucket),
      resetsAt: bucketResetTime(fiveHourBucket, now),
      durationMs: FIVE_HOUR_MS,
    })
  }
  if (validBucket(weeklyBucket)) {
    limits.push({
      label: labels.sevenDay,
      percent: bucketPercentUsed(weeklyBucket),
      resetsAt: bucketResetTime(weeklyBucket, now),
      durationMs: SEVEN_DAY_MS,
    })
  }

  return limits
}

export function parseTerminalWidth(width: unknown): number | undefined {
  if (typeof width !== 'number' || !Number.isFinite(width)) return undefined
  const columns = Math.floor(width)
  return columns > 0 ? columns : undefined
}

export function collectAntigravityPayload(payload: AntigravityPayload, env: AntigravityEnv = {}): Values {
  const now = env.now ?? Date.now()
  const cwd = (typeof payload.workspace?.current_dir === 'string' && payload.workspace.current_dir)
    || (typeof payload.cwd === 'string' && payload.cwd)
    || env.fallbackCwd
    || ''
  const columns = parseTerminalWidth(payload.terminal_width)

  const session = initialSession()
  const { model, effort } = extractModelAndEffort(payload.model)
  session.model = model
  session.effort = effort
  const id = typeof payload.model === 'object' ? payload.model?.id : undefined
  session.defaultEffort = antigravityDefaultEffort(id) ?? antigravityDefaultEffort(model)

  const cw = payload.context_window
  const usage = cw?.current_usage
  if (usage) {
    session.cacheHitPercent = cacheHitFromSplitInput(
      usage.cache_read_input_tokens, usage.input_tokens, usage.cache_creation_input_tokens,
    )
  }
  if (cw && typeof cw === 'object' && typeof cw.context_window_size === 'number' && cw.context_window_size > 0) {
    session.contextWindow = cw.context_window_size
    const tokens = typeof cw.total_input_tokens === 'number' && Number.isFinite(cw.total_input_tokens)
      ? Math.max(0, cw.total_input_tokens)
      : undefined
    session.contextTokens = tokens
    if (typeof cw.used_percentage === 'number' && Number.isFinite(cw.used_percentage)) {
      session.contextPercent = cw.used_percentage
    } else if (tokens !== undefined) {
      session.contextPercent = (tokens / cw.context_window_size) * 100
    }
  }

  return {
    core: {
      cwd,
      home: env.home,
      columns,
      isWsl: env.isWsl ?? false,
    },
    session,
    limits: collectAntigravityLimits(payload.quota, model, now, env.labels),
    vcs: initialVcs(),
  }
}
