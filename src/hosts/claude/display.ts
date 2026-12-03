import type { SessionValues } from '../../core/session.ts'
import {
  displaySession, matchModelFamily, shortModelName, splitModelSpeed, stripClaudeContext,
} from '../../render/session.ts'

export function claudeDisplay(session: SessionValues) {
  const display = displaySession(session, model => stripClaudeContext(model) || null)
  if (!display.modelName) return display
  const stripped = display.modelName
  const { base, speed } = splitModelSpeed(stripped)
  const family = matchModelFamily(base)
  if (family) {
    display.modelName = family
    if (speed) display.speed = speed
    return display
  }
  if (stripped.toLowerCase().startsWith('arn:')) {
    display.modelName = shortModelName(stripped)
    return display
  }
  display.modelName = base
  if (speed) display.speed = speed
  return display
}
