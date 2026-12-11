import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FIVE_HOUR_MS, SEVEN_DAY_MS } from '../../src/core/limits.ts'
import { CodexCollector } from '../../src/hosts/codex/collect.ts'
import { render } from '../../src/render/index.ts'
import { codexDisplay } from '../../src/hosts/codex/display.ts'
import { resolveCodexOptions } from '../../src/hosts/codex/options.ts'
import { makeTheme } from '../../src/theme/index.ts'
import { en } from '../../src/i18n/en.ts'

function start(c: CodexCollector) {
  c.start('/repo', 1)
  const v = c.snapshot()!
  v.session.model = 'gpt-6.1-sol'
  v.session.effort = 'high'
}
const usage = (inputTokens = 20000, cachedInputTokens = 16000, outputTokens = 400) => ({
  total: { inputTokens, cachedInputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
  last: { inputTokens: 39000, cachedInputTokens: 30000, outputTokens: 1000, totalTokens: 40000 },
  modelContextWindow: 200000,
})

test('saved-log readings keep cumulative totals per view, short display and native context gauge', () => {
  const c = new CodexCollector('/repo', '/home/u')
  assert.equal(c.snapshot(), undefined)
  start(c)
  assert.equal(c.snapshot()!.session.contextPercent, undefined)
  c.updateUsage(usage())
  c.updateUsage(usage())
  assert.equal(c.snapshot()!.session.counts.tokens, 4400)
  assert.equal(c.snapshot()!.session.contextPercent, 15)
  const v = c.snapshot()!
  const o = resolveCodexOptions({})
  const text = render({ v, display: codexDisplay(v.session), o, l: en, t: makeTheme('graphite', true), now: 60000 })
  assert.match(text, /sol:high/)
  assert.equal(v.session.model, 'gpt-6.1-sol')
  assert.match(text, /ctx:15%/)
  assert.match(text, /token:4\.4k\(76\.9%\)/)
  c.completeItem({ id: 'compact1', type: 'contextCompaction' })
  assert.equal(c.snapshot()!.session.contextPercent, undefined)
  assert.equal(c.snapshot()!.session.cacheHitPercent, undefined)
  c.updateUsage(usage())
  assert.equal(c.snapshot()!.session.contextPercent, 15)
})

test('latest prompt with zero cache reads is distinct from a context-only estimate', () => {
  const c = new CodexCollector('/repo', undefined)
  start(c)
  const update = usage()
  update.last.cachedInputTokens = 0
  c.updateUsage(update)
  assert.equal(c.snapshot()!.session.cacheHitPercent, 0)
  update.last.inputTokens = 0
  c.updateUsage(update)
  assert.equal(c.snapshot()!.session.cacheHitPercent, undefined)
})

test('separate saved-log collectors isolate usage, counters and metadata', () => {
  const parent = new CodexCollector('/repo', undefined)
  start(parent)
  parent.updateUsage(usage())
  parent.completeItem({ id: 'same-item-id', type: 'commandExecution' })
  const child = new CodexCollector('/different', undefined)
  child.start('/different', 42)
  assert.equal(child.snapshot()!.session.counts.tokens, 0)
  assert.equal(child.snapshot()!.core.cwd, '/different')
  assert.equal(child.snapshot()!.session.startedAt, 42000)
  assert.equal(child.snapshot()!.session.model, undefined)
  child.updateUsage(usage(700, 500, 50))
  child.completeItem({ id: 'same-item-id', type: 'commandExecution' })
  assert.equal(child.snapshot()!.session.counts.tokens, 250)
  assert.equal(child.snapshot()!.session.counts.tools, 1)
  assert.equal(parent.snapshot()!.session.counts.tokens, 4400)
  assert.equal(parent.snapshot()!.session.counts.tools, 1)
})

test('Codex quota windows use reported duration and sparse notifications preserve other windows', () => {
  const c = new CodexCollector('/repo', undefined)
  start(c)
  c.updateLimits({
    limitId: 'codex', primary: { usedPercent: 24, windowDurationMins: 300, resetsAt: 9000000000 },
    secondary: { usedPercent: 61, windowDurationMins: 10080, resetsAt: 9000000000 },
  })
  c.updateLimits({
    limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 15, resetsAt: 9000000000 }, secondary: null,
  })
  const bothWindows = [
    { label: '15m', percent: 25, resetsAt: 9_000_000_000_000, durationMs: 15 * 60_000 },
    { label: '7d', percent: 61, resetsAt: 9_000_000_000_000, durationMs: SEVEN_DAY_MS },
  ]
  assert.deepEqual(c.snapshot()!.limits, bothWindows)
  c.updateLimits({
    limitId: 'model', normalModelSlug: 'gpt-6.1-sol', primary: { usedPercent: 70, windowDurationMins: 300, resetsAt: null },
  })
  assert.deepEqual(c.snapshot()!.limits, [{ label: '5h', percent: 70, resetsAt: null, durationMs: FIVE_HOUR_MS }])
  c.snapshot()!.session.model = 'gpt-6-luna'
  assert.deepEqual(c.snapshot()!.limits, bothWindows)
  c.updateLimits({
    limitId: 'fallback', normalModelSlug: 'gpt-6-fallback',
    primary: { usedPercent: 18, windowDurationMins: null, resetsAt: null },
    secondary: { usedPercent: 42, windowDurationMins: 0, resetsAt: null },
  })
  c.snapshot()!.session.model = 'gpt-6-fallback'
  assert.deepEqual(c.snapshot()!.limits, [
    { label: '1st', percent: 18, resetsAt: null },
    { label: '2nd', percent: 42, resetsAt: null },
  ])
  c.updateLimits({
    limitId: 'fallback', normalModelSlug: 'gpt-6-fallback',
    primary: { usedPercent: 30, windowDurationMins: -5, resetsAt: null },
    secondary: { usedPercent: 55, windowDurationMins: Number.NaN, resetsAt: null },
  })
  assert.deepEqual(c.snapshot()!.limits, [
    { label: '1st', percent: 30, resetsAt: null },
    { label: '2nd', percent: 55, resetsAt: null },
  ])
  c.updateLimits({
    limitId: 'overflow', normalModelSlug: 'gpt-6-overflow',
    primary: { usedPercent: 10, windowDurationMins: 1e305, resetsAt: 1e306 },
    secondary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Number.NaN },
  })
  c.snapshot()!.session.model = 'gpt-6-overflow'
  assert.equal(Object.hasOwn(c.snapshot()!.limits[0] as object, 'durationMs'), false)
  assert.equal((c.snapshot()!.limits[0] as { resetsAt: number | null }).resetsAt, null)
  assert.deepEqual(c.snapshot()!.limits[1], { label: '5h', percent: 20, resetsAt: null, durationMs: FIVE_HOUR_MS })
  c.updateLimits({
    limitId: 'nonfinite', normalModelSlug: 'gpt-6-nonfinite',
    primary: { usedPercent: Number.NaN, windowDurationMins: 300, resetsAt: 9000000000 },
    secondary: { usedPercent: Number.POSITIVE_INFINITY, windowDurationMins: 10080, resetsAt: Number.NEGATIVE_INFINITY },
  })
  c.snapshot()!.session.model = 'gpt-6-nonfinite'
  assert.deepEqual(c.snapshot()!.limits, [])
})

test('item identities prevent duplicate tool counts; messages and subagent tools do not inflate lead counts', () => {
  const c = new CodexCollector('/repo', undefined)
  start(c)
  for (const item of [
    { id: 'tool1', type: 'commandExecution' }, { id: 'tool1', type: 'commandExecution' },
    { id: 'agent1', type: 'subAgentActivity', kind: 'started' }, { id: 'agent1', type: 'subAgentActivity', kind: 'started' },
    { id: 'message', type: 'agentMessage' },
  ]) c.completeItem(item)
  assert.deepEqual(c.snapshot()!.session.counts, { tokens: 0, tools: 1, agents: 1, skills: 0 })
})

test('updateThreadUsage preserves compaction tokens across lagging token_count and ignores invalid values', () => {
  const c = new CodexCollector('/repo', undefined)
  start(c)
  c.updateUsage(usage(20000, 16000, 400), 1000)
  const s = c.snapshot()!.session
  assert.equal(s.counts.tokens, 4400)
  assert.equal(s.tokensPerSecond, 1000)
  const hit = s.cacheHitPercent
  assert.equal(s.contextPercent, 15)

  // Compaction record advances total without touching cacheHitPercent, contextPercent, or t/s tracking.
  c.updateThreadUsage({ inputTokens: 30000, cachedInputTokens: 17000, outputTokens: 900, totalTokens: 30900 })
  c.snapshot()
  assert.equal(s.counts.tokens, 13900)
  assert.equal(s.cacheHitPercent, hit)
  assert.equal(s.tokensPerSecond, 1000)
  assert.equal(s.contextPercent, 15)

  // compact() clears context/cache/rate while preserving token total, and a lagging updateUsage cannot pull it down.
  c.compact()
  c.updateUsage(usage(20000, 16000, 400))
  c.snapshot()
  assert.equal(s.counts.tokens, 13900)
  assert.equal(s.cacheHitPercent, undefined)
  assert.equal(s.tokensPerSecond, undefined)
  assert.equal(s.contextPercent, 15)

  // Fresh prompt input matching updateThreadUsage's 30,000 inputTokens still recovers
  // cacheHitPercent (proving updateThreadUsage did not overwrite lastCumulativeInput),
  // and higher token_count advances counts.tokens.
  c.updateUsage(usage(30000, 15000, 1000), 1000)
  c.snapshot()
  assert.equal(s.counts.tokens, 16000)
  assert.equal(s.cacheHitPercent, hit)
  c.updateUsage(usage(35000, 16000, 1000), 1000)
  c.snapshot()
  assert.equal(s.counts.tokens, 20000)
  assert.equal(s.cacheHitPercent, hit)

  // Invalid / negative updateThreadUsage values are ignored; cached > input clamps uncached input to 0.
  for (const bad of [
    { inputTokens: Number.NaN, cachedInputTokens: 0, outputTokens: 50000, totalTokens: 50000 },
    { inputTokens: Number.POSITIVE_INFINITY, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
    { inputTokens: 40000, cachedInputTokens: -1, outputTokens: 100, totalTokens: 40100 },
    { inputTokens: 40000, cachedInputTokens: 0, outputTokens: -5, totalTokens: 40000 },
  ]) {
    c.updateThreadUsage(bad)
    c.snapshot()
    assert.equal(s.counts.tokens, 20000)
  }

  c.updateThreadUsage({ inputTokens: 10000, cachedInputTokens: 12000, outputTokens: 25000, totalTokens: 35000 })
  c.snapshot()
  assert.equal(s.counts.tokens, 25000)
})
