import type { SessionValues } from '../../core/session.ts'
import { displaySession, matchModelFamily, splitModelSpeed } from '../../render/session.ts'

export function omoDisplay(session: SessionValues) {
  const display = displaySession(session, model => model.trim() || null)
  if (!display.modelName) return display
  const { base, speed } = splitModelSpeed(display.modelName)
  display.modelName = matchModelFamily(base) ?? base
  if (speed) display.speed = speed
  return display
}
