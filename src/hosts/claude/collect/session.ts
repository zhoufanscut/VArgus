// The session area's collector (DESIGN, "Data sources"): model, effort,
// context %, session start, tokens and call counts. The hooks live in
// src/hosts/claude/register.ts, which calls the functions below; each only observes
// (the hook passes `next(e)` on unchanged and returns what `next` gave).
//
// What each count means, against VantageHUD 0.6.0 (src/hud/token-tally.js):
// - tokens: `input_tokens + cache_creation_input_tokens + output_tokens` of
//   `turn.step` results' usage and `session.compact` summarizer requests
//   (`SessionCompacted.usage`). Deliberately departs from VantageHUD 0.6.0's
//   `tokensFromUsage` by including newly written cache tokens alongside
//   uncached input and output (matching OpenAI, Gemini and direct Kimi),
//   while leaving `cache_read_input_tokens` out; `input_tokens` is the part
//   neither read from nor written to the prompt cache (`ModelUsage`), so
//   nothing is counted twice. One `turn.step` or `session.compact` usage object
//   is one request with its settled usage, so VantageHUD's per-message.id
//   de-duplication and its `~` for unsettled rows have nothing to do here.
// - tools, agents, skills: `tool.call` starts, including a call later refused.
//   Calls to `Agent` and `Skill` also increment their respective totals.
//   Counting `agent.spawn` would include agents started by plugins.
// - main vs subagent split: main-loop (`e.agentId` absent) and in-process
//   subagent (`e.agentId` present) tokens and call counts are tracked and
//   persisted separately in `$.state`. `includeSubagents` defaults to true
//   (combining recorded subagent counts at render time); disabling it shows
//   main-loop counts only while keeping cache hit, decode speed, context and
//   effort main-only.
// Edges: a hook above VArgus that answers without `next` hides that event
// from it; the tool names are the 2.1.300 tool table's (VantageHUD also
// counted `Task`, `proxy_Task`, `proxy_Skill`, which that table lacks).

import {
  addCounts, cacheHitFromSplitInput, initialCounts, outputTokensPerSecond, type Counts, type SessionValues,
} from '../../../core/session'
export { initialSession, type SessionValues } from '../../../core/session'
import type {
  EngineInterface, ModelUsage, SessionCompactInput, SessionCompactResult, SessionContextUsage,
  SessionEndInput, SessionMeasureInput, ToolCallInput, TurnStepInput, TurnStepResult,
  TurnStepServerToolUse,
} from 'claude-code'
import type { VargusCounts } from '../state'

export type StepTiming = {
  firstTokenAt: number
  endedAt: number
  outputChunks: number
}

const COUNTS = { plugin: 'vargus', key: 'counts' } as const

// Built-in model defaults from Claude Code's model configuration guide.
const DEFAULT_EFFORTS = new Map([
  ['claude-fable-5-2', 'medium'],
  ['claude-opus-5-5', 'medium'],
  ['claude-sonnet-5-5', 'medium'],
  ['claude-haiku-5-5', 'medium'],
  ['claude-opus-4-7', 'xhigh'],
  ['claude-fable-5', 'high'],
  ['claude-fable-5-1', 'high'],
  ['claude-opus-5', 'high'],
  ['claude-sonnet-5', 'high'],
  ['claude-opus-4-8', 'high'],
  ['claude-opus-4-6', 'high'],
  ['claude-sonnet-4-6', 'high'],
])

// Saves run one after another, each writing the counts as they are when it
// runs, so the last save holds the latest counts whatever order calls came in.
let saving: Promise<unknown> = Promise.resolve()
let sessionGeneration = 0
let lastStepModel: string | undefined
let subagentCounts: Counts = initialCounts()

export function effectiveCounts(values: SessionValues, includeSubagents: boolean): Counts {
  return includeSubagents ? addCounts(values.counts, subagentCounts) : values.counts
}

function nonnegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function tokensFromUsage(usage: Partial<ModelUsage>): number {
  return nonnegative(usage.input_tokens)
    + nonnegative(usage.cache_creation_input_tokens)
    + nonnegative(usage.output_tokens)
}

function hasCounts(c: Counts): boolean {
  return c.tokens > 0 || c.tools > 0 || c.agents > 0 || c.skills > 0
}

function serverToolDurationMs(
  uses: readonly TurnStepServerToolUse[] | undefined,
  start: number,
  end: number,
): number {
  if (!uses?.length) return 0
  const spans: [number, number][] = []
  for (const tool of uses) {
    const toolEnd = tool.endedAt ?? end
    if (!Number.isFinite(tool.startedAt) || !Number.isFinite(toolEnd)) continue
    const s = Math.max(start, tool.startedAt)
    const f = Math.min(end, toolEnd)
    if (f > s) spans.push([s, f])
  }
  if (!spans.length) return 0
  spans.sort((a, b) => a[0] - b[0])
  let total = 0
  let [curStart, curEnd] = spans[0]!
  for (let i = 1; i < spans.length; i++) {
    const [s, f] = spans[i]!
    if (s <= curEnd) curEnd = Math.max(curEnd, f)
    else {
      total += curEnd - curStart
      curStart = s
      curEnd = f
    }
  }
  return total + (curEnd - curStart)
}

function save($: EngineInterface, values: SessionValues): void {
  saving = saving.then(() => {
    const saved: VargusCounts = { ...values.counts }
    if (hasCounts(subagentCounts)) saved.subagents = { ...subagentCounts }
    if (values.cacheHitPercent !== undefined) saved.cacheHitPercent = values.cacheHitPercent
    if (values.tokensPerSecond !== undefined) saved.tokensPerSecond = values.tokensPerSecond
    return $.state.set(COUNTS, saved)
  }).catch(() => {})
}

function modelChanged($: EngineInterface, values: SessionValues): void {
  if (values.tokensPerSecond === undefined) return
  values.tokensPerSecond = undefined
  save($, values)
}

export function setModel($: EngineInterface, values: SessionValues, model: string | undefined): void {
  const previous = values.model
  values.model = model
  if (previous !== undefined && model !== undefined && model !== previous) {
    modelChanged($, values)
  }
}

// Model and session start, and the context when no event pushed it. Called
// unawaited (see startSession). Each read on its own, so one refused read
// keeps the others.
async function readSession($: EngineInterface, values: SessionValues, withContext: boolean): Promise<void> {
  try {
    setModel($, values, await $.session.model())
  } catch {
    // keep the last
  }
  const generation = sessionGeneration
  try {
    const usage = await $.session.usage()
    // A response requested before /clear or resume belongs to the old session.
    if (generation !== sessionGeneration) return
    values.startedAt = usage.startedAt
    if (withContext) setContext(values, usage.context)
  } catch {
    // keep the last
  }
}

// Called from register.ts's one session.start hook (the validator allows one
// hook per event and module without a matcher). A hot reload runs
// session.start again with module values new: take the counts back from
// $.state (DESIGN, "The line file"); a save made between the reload and this
// read is lost to it (in-process, so rare). The other reads are not awaited:
// session.start must not wait on them (DESIGN, "When the line is written").
export async function startSession($: EngineInterface, values: SessionValues): Promise<void> {
  try {
    const saved = (await $.state.get(COUNTS)).value
    if (saved) {
      values.counts = initialCounts(saved)
      subagentCounts = initialCounts(saved.subagents)
      values.cacheHitPercent = saved.cacheHitPercent
      values.tokensPerSecond = saved.tokensPerSecond
    }
  } catch {
    // nothing saved
  }
  readSession($, values, true).catch(() => {})
}

// The context percentage as the host gives it.
export function setContext(values: SessionValues, context: SessionContextUsage): void {
  values.contextPercent = context.percent
}

// One function per event, so another collector hooking the same event can be
// called from one shared hook instead.

// Pushed after each main-thread turn, and when a rate-limit window moves: the
// context, and a fresh read of the model and session start (which /clear and a
// resume move). Just after a compaction the pushed context can still be the
// old window's, so the next main step supersedes it instead.
export function measured($: EngineInterface, e: SessionMeasureInput, values: SessionValues): void {
  if (!values.compactPending) setContext(values, e.context)
  readSession($, values, false).catch(() => {})
}

export function stepStarting($: EngineInterface, e: TurnStepInput, values: SessionValues): void {
  if (e.agentId !== undefined) return
  if (lastStepModel !== undefined && e.model !== lastStepModel) {
    modelChanged($, values)
  }
  lastStepModel = e.model
  values.effort = e.effort
  const model = e.model.toLowerCase().replace(/\[1m\]$/, '').replace(/-\d{8}$/, '')
  values.defaultEffort = DEFAULT_EFFORTS.get(model)
}

// A main-loop response is already in usage() when its step resolves; a
// subagent's response is not the main conversation's window. Read after every
// main step, even one without usage: a failed response then keeps the last fill.
export async function stepDone(
  $: EngineInterface,
  e: TurnStepInput,
  r: TurnStepResult,
  values: SessionValues,
  timing?: StepTiming,
): Promise<void> {
  const usage = r.usage
  if (usage) {
    const target = e.agentId === undefined ? values.counts : subagentCounts
    target.tokens += tokensFromUsage(usage)
  }
  const mainResponse = e.agentId === undefined && (usage !== null || r.stopReason !== null)
  if (mainResponse) {
    values.cacheHitPercent = cacheHitFromSplitInput(
      usage?.cache_read_input_tokens, usage?.input_tokens, usage?.cache_creation_input_tokens,
    )
    if (usage === null) {
      values.tokensPerSecond = undefined
    } else if (timing && timing.outputChunks >= 2) {
      const genMs = timing.endedAt - timing.firstTokenAt
        - serverToolDurationMs(r.serverToolUses, timing.firstTokenAt, timing.endedAt)
      const rate = outputTokensPerSecond(usage.output_tokens, genMs)
      if (rate !== undefined) values.tokensPerSecond = rate
    }
  }
  if (usage || mainResponse) save($, values)
  if (e.agentId !== undefined) return
  values.compactPending = false
  const generation = sessionGeneration
  try {
    const usage = await $.session.usage()
    if (generation !== sessionGeneration) return
    setContext(values, usage.context)
    if (values.startedAt === undefined) values.startedAt = usage.startedAt
  } catch {
    // keep the last
  }
}

export function toolCalled($: EngineInterface, e: ToolCallInput, values: SessionValues): void {
  const c = e.agentId === undefined ? values.counts : subagentCounts
  c.tools += 1
  if (e.tool === 'Agent') c.agents += 1
  else if (e.tool === 'Skill') c.skills += 1
  save($, values)
}

// /clear and a resume go on under another session id with no session.start;
// the counts start over, as $.session.usage() does at /clear. Context and
// start are unknown until the next main-loop step or session.measure.
export function sessionEnding($: EngineInterface, e: SessionEndInput, values: SessionValues): void {
  if (e.reason !== 'clear' && e.reason !== 'resume') return
  sessionGeneration += 1
  lastStepModel = undefined
  values.counts = initialCounts()
  subagentCounts = initialCounts()
  values.cacheHitPercent = undefined
  values.tokensPerSecond = undefined
  values.contextPercent = undefined
  values.startedAt = undefined
  values.compactPending = false
  save($, values)
}

// A compaction that stands adds any summarizer request usage (`SessionCompacted.usage`)
// to main or subagent tokens (including `precompute` and subagent compactions; omitted
// when a later compaction reuses a precomputed summary). When installed on the main
// loop, it also drops the old fill and clears cache%/t/s until the next main step;
// a hook's skip leaves counts and readings alone.
export function compacted($: EngineInterface, e: SessionCompactInput, r: SessionCompactResult, values: SessionValues): void {
  if (r.skip !== undefined) return
  let changed = false
  if (r.usage) {
    const added = tokensFromUsage(r.usage)
    if (added > 0) {
      const target = e.agentId === undefined ? values.counts : subagentCounts
      target.tokens += added
      changed = true
    }
  }
  if (e.agentId === undefined && e.trigger !== 'precompute') {
    values.contextPercent = undefined
    values.compactPending = true
    values.cacheHitPercent = undefined
    values.tokensPerSecond = undefined
    changed = true
  }
  if (changed) save($, values)
}
