import assert from 'node:assert/strict'
import vargus, { type OmoApi } from '../../src/hosts/omo/register.ts'
import type { HistoryReducer, SessionEntry } from '../../src/hosts/omo/contracts.ts'

const GUARDED_MEMBERS: readonly PropertyKey[] = [
  Symbol.iterator,
  'enabled',
  'options',
  'counts',
  'entries',
  'calls',
  'agents',
  'subagentSkills',
  'spawnReceipts',
  'spawnsVersion',
  'usage',
  'latestUsage',
  'edits',
  'id',
  'type',
  'message',
  'data',
  'customType',
]

export class MockSessionReadNotAwaitedError extends Error {
  readonly code = 'session_read_not_awaited'
  readonly method: string
  constructor(method: string) {
    super(`SessionManager.${method}() returns a Promise: await it.`)
    this.name = 'SessionReadNotAwaitedError'
    this.method = method
  }
}

function guardReadPromise<T>(promise: Promise<T>, method: string): Promise<T> {
  const members: PropertyDescriptorMap = {}
  const fail = (): never => { throw new MockSessionReadNotAwaitedError(method) }
  for (const key of GUARDED_MEMBERS) members[key] = { get: fail }
  Object.setPrototypeOf(promise, Object.create(Promise.prototype, members))
  return promise
}

export function host(
  mode = 'tui',
  cwd = '/repo',
  opts?: {
    options?: Record<string, unknown>
    onRender?: () => void
    syncReads?: boolean
    reduceHistory?: <S>(reducer: HistoryReducer<S>, fallback: () => Promise<S> | S) => Promise<S> | S
    getEntry?: (id: string, fallback: () => Promise<SessionEntry | undefined> | SessionEntry | undefined) => Promise<SessionEntry | undefined> | SessionEntry | undefined
  },
) {
  const entries: SessionEntry[] = []
  const handlers = new Map<string, (event: unknown, ctx: Context) => void | Promise<void>>()
  type Context = Parameters<Parameters<OmoApi['on']>[1]>[1]
  let command: Parameters<OmoApi['registerCommand']>[1] | undefined
  let footerHidden = false
  let row: { render(width: number): string[]; invalidate(): void } | undefined
  let listeners = 0
  const pending = new Set<Promise<unknown>>()
  const track = <T,>(promise: Promise<T>): Promise<T> => {
    const tracked = promise.finally(() => { pending.delete(tracked) })
    pending.add(tracked)
    return tracked
  }
  const syncGetEntry = (id: string) => entries.find(entry => entry.id === id)
  const syncReduce = <S,>(reducer: HistoryReducer<S>) =>
    entries.reduce((state, entry) => reducer.add(state, entry), reducer.initial())

  const ctx: Context = {
    modelRegistry: { getProviderAuth: async () => undefined },
    mode, cwd, model: { id: 'gpt-6.1-sol', provider: 'test' }, thinkingLevel: 'high',
    getContextUsage: () => ({ tokens: 250, contextWindow: 1000, percent: 25 }),
    sessionManager: {
      getSessionId: () => 'test-session',
      getEntry: id => {
        if (opts?.getEntry) {
          const result = opts.getEntry(id, () => opts.syncReads ? syncGetEntry(id) : Promise.resolve().then(() => syncGetEntry(id)))
          return result instanceof Promise ? guardReadPromise(track(result), 'getEntry') : result
        }
        if (opts?.syncReads) return syncGetEntry(id)
        return guardReadPromise(track(Promise.resolve().then(() => syncGetEntry(id))), 'getEntry')
      },
      getHeader: () => ({ timestamp: '2026-11-14T00:00:00Z' }),
      reduceHistory: <S,>(reducer: HistoryReducer<S>) => {
        if (opts?.reduceHistory) {
          const result = opts.reduceHistory(reducer, () => opts.syncReads ? syncReduce(reducer) : Promise.resolve().then(() => syncReduce(reducer)))
          return result instanceof Promise ? guardReadPromise(track(result), 'reduceHistory') : result
        }
        if (opts?.syncReads) return syncReduce(reducer)
        return guardReadPromise(track(Promise.resolve().then(() => syncReduce(reducer))), 'reduceHistory')
      },
    },
    ui: {
      setFooter(factory) { footerHidden = factory !== undefined },
      setWidget(_key, factory) { row = factory?.({ requestRender() { opts?.onRender?.() } }) },
      notify() {},
    },
  }
  // Disable Git by default for UI lifecycle tests; callers can opt in explicitly.
  entries.push({ id: 'settings', type: 'custom', timestamp: '', customType: 'vargus-settings',
    data: { enabled: true, options: opts?.options ?? { repo: false, branch: false, status: false } } })
  const api: OmoApi = {
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
    getSubscriptionLimits: () => [],
    onSubscriptionLimits() { listeners++; return () => { listeners-- } },
    appendEntry(customType, data) {
      entries.push({ id: String(entries.length), type: 'custom', timestamp: '', customType, data })
    },
    registerCommand(_name, value) { command = value },
  }
  return {
    load(factory?: typeof vargus) {
      if (factory) factory(api)
      else vargus(api, {})
    },
    async event(name: string, event: unknown = {}, nextCtx: Context = ctx) {
      await handlers.get(name)?.(event, nextCtx)
    },
    async drain() {
      while (pending.size > 0) {
        await Promise.allSettled([...pending])
      }
      await Promise.resolve()
    },
    append(entry: SessionEntry) { entries.push(entry) },
    async command(args: string) {
      assert.ok(command)
      await command.handler(args, ctx)
    },
    ctx,
    get hidden() { return footerHidden },
    get row() { return row },
    get listeners() { return listeners },
  }
}
