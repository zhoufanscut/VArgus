import type { SessionValues } from '../../core/session.ts'
import { displaySession, matchModelFamily } from '../../render/session.ts'

const SPEED_SUFFIX = /-(?:ultrafast|fast|highspeed)$/i
// Venice's catalog ID for Kimi K3 Fast.
const KIMI_FAST_ALIAS = /(^|\/)kimi-k3-fast-api$/i

export function omoDisplay(session: SessionValues) {
  const display = displaySession(session, model => model.trim() || null)
  if (!display.modelName) return display
  const id = display.modelName.replace(KIMI_FAST_ALIAS, '$1kimi-k3-fast')
  const speed = SPEED_SUFFIX.exec(id)
  const base = speed ? id.slice(0, speed.index) : id
  display.modelName = matchModelFamily(base) ?? base
  if (speed) display.speed = speed[0].toLowerCase() === '-ultrafast' ? 'ultrafast' : 'fast'
  return display
}
