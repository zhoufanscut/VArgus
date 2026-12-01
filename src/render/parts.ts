import { stringWidth } from './width.ts'

export type FragmentKey =
  | 'folder'
  | 'model'
  | 'rateLimits'
  | 'context'
  | 'tokens'
  | 'session'
  | 'callCounts'
  | 'repo'
  | 'branch'
  | 'status'

export type RenderedPart = { readonly key: FragmentKey; readonly text: string }
export type Part = string | RenderedPart

// Fixed built-in hide priority when a row exceeds available columns: first
// hidden → last survivor (DESIGN, "Fragments"). Remaining fragments keep their
// normal left-to-right display order.
export const DROP_ORDER: readonly FragmentKey[] = [
  'repo',
  'branch',
  'session',
  'callCounts',
  'status',
  'tokens',
  'rateLimits',
  'folder',
  'context',
  'model',
]

const DROP_RANK = new Map<FragmentKey, number>(DROP_ORDER.map((key, rank) => [key, rank]))

export function isFragmentKey(value: unknown): value is FragmentKey {
  return typeof value === 'string' && DROP_RANK.has(value as FragmentKey)
}

export function partText(part: Part): string {
  return typeof part === 'string' ? part : part.text
}

function dropIndex(parts: readonly Part[]): number {
  let bestIndex = parts.length - 1
  let bestRank = Number.POSITIVE_INFINITY
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    const rank = typeof part === 'string' ? -1 : (DROP_RANK.get(part.key) ?? -1)
    // Ties (such as untagged plain strings) drop from the right end.
    if (rank <= bestRank) {
      bestRank = rank
      bestIndex = i
    }
  }
  return bestIndex
}

export function fitParts<T extends Part>(
  parts: readonly T[],
  columns: number | undefined,
  separator: string,
  opts: { minParts?: number; suffix?: string } = {},
): T[] {
  const minParts = opts.minParts ?? 1
  const suffix = opts.suffix ?? ''
  const kept = [...parts]
  if (columns === undefined) return kept
  while (kept.length > minParts && stringWidth(kept.map(partText).join(separator) + suffix) > columns) {
    kept.splice(dropIndex(kept), 1)
  }
  return kept
}
