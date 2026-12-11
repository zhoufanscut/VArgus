import type { QuotaWindow } from '../../core/limits.ts'
import type { Fragment, Theme } from '../../core/types.ts'
import type { RateLimitsPercent, RateLimitsTime } from '../../options.ts'
import { formatDuration } from '../format.ts'
import { cleanText } from '../text.ts'

const ALERT_USED_PERCENT = 80
const ALERT_REMAINING_PERCENT = 100 - ALERT_USED_PERCENT

function validResetAt(value: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function windowTimeMinutes(w: QuotaWindow, resetsAt: number | null, now: number, mode: RateLimitsTime): number | null {
  if (resetsAt === null) return null
  const remainingMs = resetsAt - now
  if (!Number.isFinite(remainingMs)) return null
  if (mode === 'countdown') return remainingMs / 60_000
  if (typeof w.durationMs !== 'number' || !Number.isFinite(w.durationMs) || w.durationMs <= 0) return null
  const elapsedMs = Math.min(w.durationMs, Math.max(0, w.durationMs - remainingMs))
  return elapsedMs / 60_000
}

// One window: label, calm/alert percent (>=80% used or <=20% remaining), and
// countdown or elapsed time in detail. Null for a non-finite percent or a
// window past its reset: its percent belongs to the window that just ended. A
// window with no finite reset time is kept (the API can send null); in elapsed
// mode, a window without a known duration omits the parenthetical time.
function drawWindow(
  t: Theme,
  now: number,
  w: QuotaWindow,
  percentMode: RateLimitsPercent,
  timeMode: RateLimitsTime,
): string | null {
  if (typeof w.percent !== 'number' || !Number.isFinite(w.percent)) return null
  const resetsAt = validResetAt(w.resetsAt)
  if (resetsAt !== null && resetsAt <= now) return null
  const usedPct = Math.min(100, Math.max(0, Math.round(w.percent)))
  const pct = percentMode === 'remaining' ? 100 - usedPct : usedPct
  const alert = percentMode === 'remaining' ? pct <= ALERT_REMAINING_PERCENT : pct >= ALERT_USED_PERCENT
  let out = t.paint('label', `${cleanText(w.label)}:`) + t.paint(alert ? 'alert' : 'calm', `${pct}%`)
  const minutes = windowTimeMinutes(w, resetsAt, now, timeMode)
  if (minutes !== null) out += t.paint('detail', `(${formatDuration(minutes)})`)
  return out
}

export const limits: Fragment = ({ v, o, l, t, now }) => {
  const parts = v.limits.map(reading => {
    switch (reading) {
      case 'rate_limited': return t.paint('alert', l.apiRateLimited)
      case 'auth': return t.paint('alert', l.apiAuth)
      case 'network': return t.paint('alert', l.apiError)
      default: return drawWindow(t, now, reading, o.rateLimitsPercent, o.rateLimitsTime)
    }
  })
  return parts.filter(Boolean).join(' ') || null
}
