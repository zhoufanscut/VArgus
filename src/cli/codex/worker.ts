import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { addCounts, type Counts } from '../../core/session.ts'
import { restoreFooter, clearFooter, codexComposer, footerCommandError, footerIdentity, savedFooterSettings, FooterSettings } from '../../hosts/codex/footer.ts'
import { cachedModelDefault, type ModelDefault } from '../../hosts/codex/model-defaults.ts'
import { CODEX_THEME, resolveCodexOptions, workerOptions, type SavedOptions } from '../../hosts/codex/options.ts'
import { RolloutReader, rolloutStem, type RolloutPrefix } from '../../hosts/codex/rollout.ts'
import { Views, readingHold, selectedView, type View, type ViewScreen } from '../../hosts/codex/views.ts'
import { en } from '../../i18n/en.ts'
import { OptionsPoller } from '../../node/options.ts'
import { sameOptions } from '../../options.ts'
import { TmuxOutput } from '../../outputs/tmux/client.ts'
import { TMUX_PADDING } from '../../outputs/tmux/format.ts'
import { PaneInput } from '../../outputs/tmux/input.ts'
import { applicationTarget } from '../../outputs/tmux/target.ts'
import { staleParts, type Part } from '../../render/freshness.ts'
import { configErrorLine, joinParts } from '../../render/index.ts'
import { cleanText } from '../../render/text.ts'
import { makeTheme, type CustomTheme } from '../../theme/index.ts'
import { detectWsl } from '../../node/wsl.ts'
import { codexLine } from './line.ts'
import {
  backups, findFooterBackup, footerPath, json, recordPath, replyPath, requestPath, running, save, stopPath,
  workerVersion, type Running, type Spec,
} from './state.ts'

type Request = { id: string; action: 'on' | 'off' }
const IDLE_RENEW_MS = 3000
const VIEWS_REFRESH_MS = 3000

function needsPrefixReload(
  reader: RolloutReader,
  nextPrefixes: readonly RolloutPrefix[] | undefined,
): boolean {
  const current = reader.prefixes
  const next = nextPrefixes ?? []
  if (!reader.prefixesReady) {
    if (current.length !== next.length) return true
    for (let i = 0; i < current.length; i++) {
      const l = current[i]!, r = next[i]!
      if (l.endOrdinalExclusive !== r.endOrdinalExclusive || l.file !== r.file) return true
    }
    return false
  }
  return next.some(n => !current.some(c =>
    c.endOrdinalExclusive === n.endOrdinalExclusive && rolloutStem(c.file) === rolloutStem(n.file)))
}

export class RolloutReaderCache {
  private readers = new Map<string, RolloutReader>()
  private home: string
  private modelDefault: ModelDefault | undefined
  private onReplace: ((thread: string) => void) | undefined
  constructor(home: string, modelDefault?: ModelDefault, onReplace?: (thread: string) => void) {
    this.home = home; this.modelDefault = modelDefault; this.onReplace = onReplace
  }
  get(view: View): RolloutReader {
    let reader = this.readers.get(view.thread)
    if (!reader || reader.file !== view.file || needsPrefixReload(reader, view.prefixes)) {
      if (reader) this.onReplace?.(view.thread)
      reader = new RolloutReader(view.file, view.thread, view.cwd, this.home, this.modelDefault, view.prefixes)
      this.readers.set(view.thread, reader)
    }
    return reader
  }
}

export async function foldDescendantCounts(
  descendants: readonly View[],
  getReader: (view: View) => RolloutReader,
  tokenOnly: readonly View[] = [],
): Promise<Counts | undefined> {
  let extraCounts: Counts | undefined
  const fold = async (views: readonly View[], tokensOnly: boolean) => {
    for (const child of views) {
      const childReader = getReader(child)
      try {
        await childReader.poll(false)
        if (childReader.attributable) {
          const counts = childReader.collector.snapshot()?.session.counts
          if (counts) {
            const delta = tokensOnly ? { tokens: counts.tokens, tools: 0, agents: 0, skills: 0 } : counts
            extraCounts = extraCounts ? addCounts(extraCounts, delta) : { ...delta }
          }
        }
      } catch {
        // Skip unreadable, corrupt, replaced, or mixed-history descendant logs without affecting the active view.
      }
    }
  }
  await fold(descendants, false)
  await fold(tokenOnly, true)
  return extraCounts
}

export function codexTheme(theme: string, noColor: boolean, custom?: CustomTheme) {
  return makeTheme(theme, noColor, CODEX_THEME, custom)
}

export async function rowWorker(spec: Spec): Promise<number> {
  const { target, thread } = spec
  const file = recordPath(target), stopFile = stopPath(spec), views = new Views(spec.home, thread, spec.transcript), input = new PaneInput(target)
  const output = new TmuxOutput(target.socket, target.pane, undefined, target.session)
  let options = resolveCodexOptions(spec.options), theme = codexTheme(options.theme, !!process.env.NO_COLOR, options.customTheme)
  const isWsl = detectWsl()
  let staleStyle = { t: theme, l: en, isWsl }
  const footerSettings = new FooterSettings(cwd => savedFooterSettings(cwd, spec.home))
  let modelDefaultCache: ModelDefault | undefined
  const modelDefault: ModelDefault = async (model, cwd) => {
    if (!(options.model && options.effort)) return undefined
    modelDefaultCache ??= cachedModelDefault(spec.home, dir => footerSettings.modelCatalog(dir))
    return modelDefaultCache(model, cwd)
  }
  let foldSubagents = options.includeSubagents && (options.tokens || options.callCounts)
  const savedOverrides: SavedOptions = { options: spec.options, overrideKeys: spec.overrideKeys }
  const checkoutPoller = new OptionsPoller()
  const lines = new Map<string, ReturnType<typeof codexLine>>()
  const readers = new RolloutReaderCache(homedir(), modelDefault, threadId => { lines.delete(threadId) })
  const getReader = (targetView: View): RolloutReader => readers.get(targetView)
  const suppressed = new Set<string>()
  let mode = spec.mode, selected: string | undefined, error: string | undefined
  let stopping = false, attached = false, inactive = false, optionsAt = 0, refreshAt = 0, lastViewsRefreshAt = 0, renderAt = 0, lastReconcileAt = 0
  let lastConfirmed: string | undefined, readingError: string | undefined, configError: Error | undefined, published = ''
  let lastOutputLine: string | undefined, lastOutputWidth: number | undefined, lastOutputAt = 0
  let pendingCount: number | undefined
  let lastReadings: { thread: string; label: string; readFailed: boolean; line: ReturnType<typeof codexLine> } | undefined
  let paused: Running['paused']
  let identity: 'first' | 'whole' | 'none' = 'none'
  let candidates: View[] = []
  const select = (screen: ViewScreen) => selectedView(screen, candidates, thread, identity)
  const stopRequested = () => stopping || existsSync(stopFile)
  const stop = () => { stopping = true }
  process.on('SIGTERM', stop); process.on('SIGHUP', stop)
  const syncCheckoutOptions = () => {
    const polled = checkoutPoller.poll()
    if (!polled.changed) return
    if (!polled.ok) {
      configError = polled.error
      lastOutputLine = undefined
      renderAt = 0
      return
    }
    const hadError = configError !== undefined
    configError = undefined
    const next = resolveCodexOptions(workerOptions(polled.options, {}, savedOverrides).options)
    if (sameOptions(options, next)) {
      if (hadError) { lastOutputLine = undefined; renderAt = 0 }
      return
    }
    options = next
    theme = codexTheme(options.theme, !!process.env.NO_COLOR, options.customTheme)
    staleStyle = { t: theme, l: en, isWsl }
    const nextFold = options.includeSubagents && (options.tokens || options.callCounts)
    if (nextFold && !foldSubagents) refreshAt = 0
    foldSubagents = nextFold
    let updatedLast = false
    for (const viewLine of lines.values()) {
      viewLine.reconfigure(options, theme)
      if (lastReadings && viewLine === lastReadings.line) updatedLast = true
    }
    if (lastReadings && !updatedLast) lastReadings.line.reconfigure(options, theme)
    lastOutputLine = undefined
    renderAt = 0
  }
  const state = async (): Promise<Running> => ({ pid: process.pid, thread, transcript: spec.transcript, target, token: spec.token, version: workerVersion,
    reload: { version: 1, home: spec.home, options, overrideKeys: spec.overrideKeys },
    mode, selected, paused, pending: pendingCount ?? (pendingCount = (await backups(target)).length), error })
  const step = async () => {
    if (Date.now() >= optionsAt) {
      syncCheckoutOptions()
      optionsAt = Date.now() + 1000
    }
    const screen = await input.snapshot()
    const wasInactive = inactive
    inactive = !!screen.inactive
    if (inactive) {
      // On Windows psmux, dump-state only covers the active window. Keep the
      // pane's last published row intact (without renewing its freshness
      // deadline) so switching back does not flash a blank row, while still
      // reconciling height/user-edit markers for any unhooked window routes.
      if (mode !== 'on') paused = undefined
      if (mode === 'restore') pendingCount = (await backups(target)).length
      error = mode === 'restore' && (pendingCount ?? 0) > 0
        ? 'Footer restoration paused: switch to this window with an empty composer.'
        : paused
          ? `Readings paused from ${paused.label} (${paused.thread}); the current view is unknown.`
          : configError?.message ?? readingError
      if (!stopRequested() && mode === 'on' && attached) {
        const now = Date.now()
        if (!wasInactive || now < lastReconcileAt || now >= lastReconcileAt + IDLE_RENEW_MS) {
          await output.reconcile()
          lastReconcileAt = now
        }
      }
      const value = await state(), serialized = JSON.stringify(value)
      if (!stopRequested() && serialized !== published) { await save(file, value); published = serialized }
      return
    }
    if (wasInactive) {
      renderAt = 0
      lastOutputAt = 0
    }
    const restoreBackups = mode === 'restore' ? await backups(target) : undefined
    if (restoreBackups !== undefined) pendingCount = restoreBackups.length
    const saved = restoreBackups ? new Map(restoreBackups.map(backup => [backup.thread, backup.selection])) : undefined
    let refreshedThisStep = false
    const refreshViews = async () => {
      await views.refresh(mode === 'on' && foldSubagents, mode === 'restore', selected, saved?.keys())
      if (mode === 'on') await footerSettings.preload(views.family().map(view => view.cwd))
      lastViewsRefreshAt = Date.now()
      refreshAt = lastViewsRefreshAt + VIEWS_REFRESH_MS
      refreshedThisStep = true
    }
    if (Date.now() >= refreshAt || Date.now() < lastViewsRefreshAt) await refreshViews()
    // A new root replaces the reader, but earlier footer backups still belong
    // to this TUI. Restore those views too; on-mode readings stay in one family.
    const updateCandidates = () => {
      candidates = saved ? views.restoreCandidates(saved.keys()) : views.family()
      const layouts = saved ? [...saved.values()] : candidates.map(view => {
        try { return footerSettings.get(view.cwd) } catch { return undefined }
      })
      const identities = layouts.map(footerIdentity)
      identity = identities.length && identities.every(value => value !== 'none')
        ? identities.every(value => value === 'first') ? 'first' : 'whole' : 'none'
    }
    updateCandidates()
    let view = select(screen)
    if (!view && !refreshedThisStep && (Date.now() < lastViewsRefreshAt || Date.now() >= lastViewsRefreshAt + 1000)) {
      await refreshViews()
      updateCandidates()
      view = select(screen)
    }
    const changed = selected !== view?.thread
    selected = view?.thread
    if (changed && view && mode === 'on' && !foldSubagents && views.hasUnresolvedHistory(view.thread)) {
      await refreshViews()
      updateCandidates()
      view = select(screen)
      selected = view?.thread
    }
    if (changed) readingError = undefined
    error = undefined
    if (view && !stopRequested() && (mode === 'restore' || !suppressed.has(view.thread))) {
      try {
        const found = await findFooterBackup(target, view.thread)
        const backupFile = found?.file ?? footerPath(target, view.thread)
        let backup = found?.backup
        if ((mode === 'restore' && backup || mode === 'on' && !suppressed.has(view.thread)) && footerCommandError(screen.lines)) {
          throw new Error('Footer command completion is inconclusive: a native statusline error remains visible. Resolve it and move it out of view before retrying.')
        }
        if (mode === 'on' && !suppressed.has(view.thread) && codexComposer(screen, '')) {
          if (!backup) {
            const selection = footerSettings.get(view.cwd)
            restoreFooter(selection)
            backup = { target, thread: view.thread, selection }
            await save(backupFile, backup)
            pendingCount = undefined
          }
          await change(clearFooter, view.thread)
          suppressed.add(view.thread)
        } else if (mode === 'restore' && backup && codexComposer(screen, '')) {
          await change(restoreFooter(backup.selection), view.thread)
          await rm(backupFile, { force: true })
          saved?.delete(view.thread)
          if (pendingCount !== undefined) pendingCount = Math.max(0, pendingCount - 1)
          suppressed.delete(view.thread)
        } else if (mode === 'restore' && backup) {
          error = 'Footer restoration paused: leave the composer empty.'
        }
      } catch (e) { error = (e as Error).message }
    }
    if (!view) error = 'View identity is unknown; widen the pane or close the popup and leave the composer empty.'
    const hold = lastReadings && !view ? readingHold(screen) : undefined
    if (mode !== 'on') paused = undefined
    if (!stopRequested() && mode === 'on' && (changed || Date.now() >= renderAt || !!hold !== !!paused)) {
      const renderStart = Date.now()
      renderAt = renderStart + 1000
      const getWidth = async () => screen.windowWidth !== undefined
        ? Math.max(0, screen.windowWidth - TMUX_PADDING.length) : output.width()
      let line = ''
      let parts: readonly Part[] | undefined
      let width: number | undefined
      const pauseChanged = !!hold !== !!paused
      paused = undefined
      if (configError && (view || (hold && lastReadings))) {
        width = await getWidth()
        line = configErrorLine(configError, { t: theme, l: en, columns: width })
        parts = line ? [line] : []
        if (!view && lastReadings) paused = { thread: lastReadings.thread, label: lastReadings.label }
      } else if (view) {
        readingError = undefined
        try {
          const reader = getReader(view)
          await reader.poll(true)
          let viewLine = lines.get(view.thread)
          if (!viewLine) {
            viewLine = codexLine(reader.collector, options, theme, isWsl)
            lines.set(view.thread, viewLine)
          }
          const extraCounts = foldSubagents
            ? await foldDescendantCounts(
                views.descendants(view.thread),
                getReader,
                options.tokens ? views.guardiansFor(view.thread) : undefined,
              )
            : undefined
          width = await getWidth()
          parts = await viewLine.parts(width, extraCounts)
          line = joinParts(parts, theme)
          if (line) lastReadings = { thread: view.thread, label: cleanText(view.path ?? 'main'), line: viewLine, readFailed: false }
        } catch (e) {
          readingError = (e as Error).message
          lastOutputLine = undefined
          if (lastReadings?.thread === view.thread) lastReadings.readFailed = true
        }
      } else if (hold && lastReadings) {
        width = await getWidth()
        const frozenParts = lastReadings.line.pausedParts(width)
        if (frozenParts.length) {
          parts = frozenParts
          line = hold === 'side' || lastReadings.readFailed
            ? staleParts(frozenParts, width, staleStyle)
            : joinParts(frozenParts, theme)
          paused = { thread: lastReadings.thread, label: lastReadings.label }
        }
      }
      // Release the row when there are no readings and the composer is empty.
      // Transient shell/popup frames must not discard a draft's saved readings.
      const keepFailedReading = attached && readingError && view && lastReadings?.thread === view.thread
      if (line) {
        const newlyAttached = !attached
        if (!attached) { await output.attach(); attached = true }
        // Skip redundant unchanged updates for up to 3 s while keeping the 5 s
        // freshness deadline renewed well within REFRESH_GRACE_MS.
        const skipUnchanged = !newlyAttached && !changed && !pauseChanged
          && line === lastOutputLine && width === lastOutputWidth
          && renderStart >= lastOutputAt && renderStart < lastOutputAt + IDLE_RENEW_MS
        if (skipUnchanged) {
          renderAt = Math.min(renderAt, lastOutputAt + IDLE_RENEW_MS)
        } else {
          await output.update(line, width, staleStyle, parts)
          lastOutputLine = line
          lastOutputWidth = width
          lastOutputAt = renderStart
        }
      } else if (attached && !keepFailedReading && codexComposer(screen, '')) {
        await output.detach(); attached = false; lastReadings = undefined; lastOutputLine = undefined; lastOutputAt = 0
      } else if (attached && !keepFailedReading) {
        await output.update('')
        lastOutputLine = undefined; lastOutputAt = 0
      }
      // Thread switches rebuild the terminal surface. Redraw once at a confirmed
      // identity transition, rather than repainting the full client every poll.
      if (view && lastConfirmed !== view.thread) {
        await output.redraw()
        lastConfirmed = view.thread
      }
    }
    if (paused) error = `Readings paused from ${paused.label} (${paused.thread}); the current view is unknown.`
    error ??= configError?.message ?? readingError
    const value = await state(), serialized = JSON.stringify(value)
    if (!stopRequested() && serialized !== published) { await save(file, value); published = serialized }
  }
  const change = async (command: string, expected: string) => {
    const live = await applicationTarget('codex', target.socket, target.pane, target.session)
    if (live.pid !== target.pid) throw new Error('Footer automation stopped: the Codex process in this pane changed.')
    // Inserting a slash command can hide the contextual agent label. Its exact
    // draft and cursor must still match before Enter; empty-prompt checks bind
    // the operation to the selected view before insertion and after completion.
    const after = await input.submit(command, (screen, text) => codexComposer(screen, text) && (text !== '' || select(screen)?.thread === expected))
    if (footerCommandError(after.lines)) throw new Error('Footer command completion is inconclusive: a native statusline error remains visible. Saved restoration state is retained. Resolve the error and move it out of view before retrying.')
  }
  try {
    if (mode === 'on') { await output.attach(); attached = true }
    else await output.cleanupAbandoned()
    process.send?.({ stage: 'attached' })
    await step()
    process.send?.(await state())
    while (!stopRequested() && running(target.pid)) {
      const request = await json<Request>(requestPath(spec))
      if (request) {
        await rm(requestPath(spec), { force: true })
        pendingCount = undefined
        try {
          mode = request.action === 'on' ? 'on' : 'restore'
          readingError = undefined
          if (mode === 'on') {
            footerSettings.reset(); optionsAt = 0; refreshAt = 0; inactive = false; lastReconcileAt = 0
            suppressed.clear(); lastOutputLine = undefined; lastOutputAt = 0; renderAt = 0
            if (!attached) { await output.attach(); attached = true }
          } else {
            refreshAt = 0
            if (attached) { await output.detach(); attached = false; inactive = false; lastReconcileAt = 0; lastOutputLine = undefined; lastOutputAt = 0 }
          }
          await step()
          await save(replyPath(request.id), await state())
        } catch (e) { await save(replyPath(request.id), { ...await state(), failed: (e as Error).message }) }
      } else await step()
      if (stopRequested() || (mode === 'restore' && (pendingCount !== undefined ? pendingCount === 0 : !(await backups(target)).length))) break
      const steadyPoll = mode === 'on' && attached && ((!!selected && suppressed.has(selected)) || inactive)
      const ticks = steadyPoll ? 10 : 5
      for (let i = 0; i < ticks && !stopRequested() && running(target.pid) && !existsSync(requestPath(spec)); i++) await delay(50)
    }
    return 0
  } finally {
    try { if (attached) await output.detach() } finally {
      await rm(file, { force: true }); await rm(requestPath(spec), { force: true }); await rm(stopFile, { force: true })
      if (!running(target.pid)) for (const b of await backups(target)) await rm(footerPath(b.target, b.thread), { force: true })
    }
    process.off('SIGTERM', stop); process.off('SIGHUP', stop)
  }
}
