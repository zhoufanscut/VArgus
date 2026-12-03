import type { SessionValues } from '../core/session.ts'
import type { SessionDisplay } from '../core/types.ts'
import { cleanText } from './text.ts'

const CLAUDE_CONTEXT_SUFFIX = /\[1m\]$/i
const SPEED_SUFFIX = /-(?:ultrafast|fast|highspeed)$/i
// Venice's catalog ID for Kimi K3 Fast.
const KIMI_FAST_ALIAS = /(^|\/)kimi-k3-fast-api$/i
const BEDROCK_REGION = /^(?:apac|au|ca|eu|global|in|jp|us|us-gov)\./
const BEDROCK_VENDOR = /^(?:amazon|anthropic|deepseek|google|meta|minimax|moonshot(?:ai)?|openai|qwen|xai|zai)\./
const KIMI_CODING = /^(?:kimi(?:-for-coding)?|(?:kimi-)?k\d+(?:[.-]\d+)*(?:-pro)?(?:-\d{4,8})?(?:-(?:preview|latest))?)$/

// Optional release/snapshot suffix: -preview, -exp, -latest, and/or dates (YYYY-MM-DD, MM-DD, MM-YYYY, MMDD, YYYYMMDD).
// Gemini also accepts 3-digit revision numbers (-001) and Vertex @YYYYMMDD suffixes.
const DATE_TAIL = '(?:-(?:preview|exp|latest))?(?:-(?:\\d{4}-\\d{2}-\\d{2}|\\d{2}-\\d{2,4}|\\d{4}|\\d{8}))?'
const GEMINI_TAIL = '(?:-(?:preview|exp|latest))?(?:-(?:\\d{4}-\\d{2}-\\d{2}|\\d{2}-\\d{2,4}|\\d{3,4}|\\d{8}))?(?:@\\d{6,8})?'

// Capture the family label and, where present, the tier that goes with it.
const MODEL_FAMILIES = [
  /^claude[-\s]+(?:\d+(?:[-.\s]\d+)*[-\s]+)?([a-z]{2,})(?=$|[-.\s@:\[])/,
  /^(fable|opus|sonnet|haiku)(?:[-\s]+\d+(?:[-.]\d+)*)?(?:\s*\(\d+[km]\s+context\))?$/,
  new RegExp('^(?:openai-)?gpt-(?:\\d+(?:\\.\\d+)*-)?(astra|luna|sol|terra)(?:-(pro))?' + DATE_TAIL + '$'),
  /^(astra|luna|sol|terra)(?:[-.]\d+(?:\.\d+)*)?$/,
  new RegExp('^gemini[-\\s]+(?:\\d+(?:\\.\\d+)*[-\\s]+)?(argon|carbon|hydrogen|neon)' + GEMINI_TAIL + '$'),
  new RegExp('^(gemini)[-\\s]+(?:\\d+(?:\\.\\d+)*[-\\s]+)?(flash[-\\s]lite|flash|pro)' + GEMINI_TAIL + '$'),
  new RegExp('^(deepseek)(?:-v\\d+(?:[.-]\\d+)*)?(?:-(flash|pro|chat|reasoner))?' + DATE_TAIL + '$'),
  new RegExp('^(qwen)(?:-?\\d+(?:\\.\\d+)*)?(?:-(max|plus|flash|coder|turbo|vl))?' + DATE_TAIL + '$'),
  new RegExp('^(glm)-\\d+(?:\\.\\d+)*(?:-(flash|turbo))?' + DATE_TAIL + '$'),
  new RegExp('^(grok)-\\d+(?:\\.\\d+)*' + DATE_TAIL + '$'),
  new RegExp('^(minimax)-m\\d+(?:\\.\\d+)*(?:-(flash))?' + DATE_TAIL + '$'),
  /^(nova)-(?:\d+-)?(lite|micro|premier|pro)(?:-v\d+:\d+)?$/,
  /^(llama)-?4-(scout|maverick)(?:-\d+b(?:-\d+e)?-instruct)?(?:-v\d+:\d+)?$/,
]

const MODEL_LABEL_OVERRIDES = new Map([
  ['deepseek-flash', 'deepseek'],
])

// Match known Claude and third-party model families using the slug leaf
// (stripping gateway paths and Bedrock region/vendor prefixes). Returns null
// when the ID shape is unrecognized.
export function matchModelFamily(model: string): string | null {
  const leaf = model.slice(model.lastIndexOf('/') + 1).toLowerCase()
  const id = leaf.replace(BEDROCK_REGION, '').replace(BEDROCK_VENDOR, '')
  if (KIMI_CODING.test(id)) return 'kimi'
  for (const pattern of MODEL_FAMILIES) {
    const match = pattern.exec(id)
    if (match?.[1]) {
      const label = match[2] ? `${match[1]}-${match[2].replace(/\s+/g, '-')}` : match[1]
      return MODEL_LABEL_OVERRIDES.get(label) ?? label
    }
  }
  return null
}

export function stripClaudeContext(model: string): string {
  return model.trim().replace(CLAUDE_CONTEXT_SUFFIX, '').trim()
}

// Extract trailing speed markers (`-ultrafast`, `-fast`, `-highspeed`, and
// Venice's `kimi-k3-fast-api` alias) without collapsing an empty base or path.
export function splitModelSpeed(model: string): { base: string; speed?: 'fast' | 'ultrafast' } {
  const id = model.replace(KIMI_FAST_ALIAS, '$1kimi-k3-fast')
  const match = SPEED_SUFFIX.exec(id)
  if (!match || match.index === 0) return { base: id }
  const base = id.slice(0, match.index)
  if (base.endsWith('/') || /\s$/.test(base)) return { base: id }
  return { base, speed: match[0].toLowerCase() === '-ultrafast' ? 'ultrafast' : 'fast' }
}

// Short display label for name-only callers (Antigravity Claude names and shared
// theme previews); `claudeDisplay` also extracts speed suffixes separately.
// Strips any `[1m]` context suffix, matches known Claude/third-party families,
// maps opaque `arn:` inference profiles to their service, and preserves
// unrecognized IDs whole instead of truncating to the first word.
export function shortModelName(model: string): string | null {
  const stripped = stripClaudeContext(model)
  if (stripped === '') return null
  const family = matchModelFamily(stripped)
  if (family) return family
  if (stripped.toLowerCase().startsWith('arn:')) return stripped.split(':')[2]?.toLowerCase() || 'arn'
  return stripped
}

export function displaySession(
  session: SessionValues,
  shortName: (id: string) => string | null,
): SessionDisplay {
  return {
    modelName: shortName(cleanText(session.model ?? '')),
    speed: session.fast ? 'fast' : undefined,
    contextPercent: session.contextPercent ?? 0,
    counts: session.counts,
  }
}
