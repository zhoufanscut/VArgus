import { cacheHitPercent, initialSession, outputTokensPerSecond } from '../../core/session.ts'
import type { QuotaWindow } from '../../core/limits.ts'
import { initialVcs } from '../../core/vcs.ts'
import type { Values } from '../../core/types.ts'
import type { Item, Limits, TokenUsage, Usage } from './protocol.ts'

const TOOL_ITEMS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageGeneration', 'imageView'])

function uncachedPlusOutput(usage: Pick<Usage, 'inputTokens' | 'cachedInputTokens' | 'outputTokens'>): number {
  return Math.max(0, usage.inputTokens - usage.cachedInputTokens) + usage.outputTokens
}

// Tracks cumulative readings, rather than adding cumulative totals repeatedly.
// The saved-log reader supplies completed items; skill loads are counted there.
export class CodexCollector {
  private values: Values
  private selected = false
  private seen = new Set<string>()
  private agentItems = new Set<string>()
  private tokenCountUsage = 0
  private recordUsage?: number
  private lastCumulativeInput?: number
  private lastCumulativeOutput?: number
  private limits = new Map<string, Limits>()

  constructor(cwd: string, home: string | undefined) {
    this.values = {
      core: { cwd, home, columns: undefined, isWsl: false },
      session: initialSession(), limits: [], vcs: initialVcs(),
    }
  }

  start(cwd: string, createdAt: number): void {
    this.selected = true
    this.values.core.cwd = cwd
    this.values.session.startedAt = createdAt * 1000
  }

  recordResponseRate(outputTokens: unknown, durationMs: unknown): void {
    const rate = outputTokensPerSecond(outputTokens, durationMs)
    if (rate !== undefined) this.values.session.tokensPerSecond = rate
  }

  updateUsage(usage: TokenUsage, fallbackDurationMs?: number): { freshOutput: boolean } {
    this.tokenCountUsage = uncachedPlusOutput(usage.total)
    const v = this.values.session
    const percent = cacheHitPercent(usage.last.cachedInputTokens, usage.last.inputTokens)
    // A repeated snapshot can carry the previous request's counters. Only new
    // prompt input can supply a fresh percentage after the reader clears it.
    if (percent === undefined || usage.total.inputTokens !== this.lastCumulativeInput) v.cacheHitPercent = percent
    this.lastCumulativeInput = usage.total.inputTokens
    const freshOutput = usage.total.outputTokens !== this.lastCumulativeOutput
    if (freshOutput && fallbackDurationMs !== undefined) {
      this.recordResponseRate(usage.last.outputTokens, fallbackDurationMs)
    }
    this.lastCumulativeOutput = usage.total.outputTokens
    v.contextTokens = usage.last.totalTokens
    v.contextWindow = usage.modelContextWindow ?? undefined
    // Match Codex's own context gauge, including its baseline allowance.
    if (v.contextWindow !== undefined) {
      const effective = v.contextWindow - 12000
      const remaining = effective <= 0 ? 0 : Math.round(Math.max(0, Math.min(1,
        (effective - Math.max(0, v.contextTokens - 12000)) / effective)) * 100)
      v.contextPercent = 100 - remaining
    } else v.contextPercent = undefined
    return { freshOutput }
  }

  updateThreadUsage(usage: Usage): void {
    if (!Number.isFinite(usage.inputTokens) || usage.inputTokens < 0
      || !Number.isFinite(usage.cachedInputTokens) || usage.cachedInputTokens < 0
      || !Number.isFinite(usage.outputTokens) || usage.outputTokens < 0) return
    this.recordUsage = uncachedPlusOutput(usage)
  }

  completeItem(item: Item): void {
    if (item.type === 'contextCompaction') this.compact()
    if (TOOL_ITEMS.has(item.type) && !this.seen.has(item.id)) {
      this.seen.add(item.id)
      this.values.session.counts.tools++
    }
    const spawn = item.type === 'subAgentActivity' && item.kind === 'started'
    if (spawn && !this.agentItems.has(item.id)) {
      this.agentItems.add(item.id)
      this.values.session.counts.agents++
    }
  }

  compact(): void {
    this.values.session.cacheHitPercent = undefined
    this.values.session.tokensPerSecond = undefined
    this.values.session.contextPercent = undefined
    this.values.session.contextTokens = undefined
  }

  updateLimits(next: Limits): void {
    const id = next.limitId ?? 'codex'
    const old = this.limits.get(id) ?? {}
    this.limits.set(id, { ...old, ...Object.fromEntries(Object.entries(next).filter(([, v]) => v != null)) })
  }

  snapshot(): Values | undefined {
    if (!this.selected) return undefined
    const v = this.values
    v.session.counts.tokens = this.recordUsage === undefined
      ? this.tokenCountUsage
      : Math.max(this.tokenCountUsage, this.recordUsage)
    const limit = [...this.limits.values()].find(l => v.session.model !== undefined && l.normalModelSlug === v.session.model)
      ?? this.limits.get('codex')
    v.limits = limit ? [this.window(limit.primary, '1st'), this.window(limit.secondary, '2nd')]
      .filter((w): w is QuotaWindow => w !== undefined) : []
    return v
  }

  private window(w: Limits['primary'], fallbackLabel: string): QuotaWindow | undefined {
    if (!w || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) return undefined
    const rawResetMs = typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt * 1000 : null
    const resetsAt = rawResetMs !== null && Number.isFinite(rawResetMs) ? rawResetMs : null
    const mins = w.windowDurationMins
    if (mins == null || !Number.isFinite(mins) || mins <= 0) {
      return { label: fallbackLabel, percent: w.usedPercent, resetsAt }
    }
    const label = mins % 1440 === 0 ? `${mins / 1440}d` : mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`
    const durationMs = mins * 60_000
    return {
      label,
      percent: w.usedPercent,
      resetsAt,
      ...(Number.isFinite(durationMs) ? { durationMs } : {}),
    }
  }
}
