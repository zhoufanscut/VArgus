import { codexComposer } from './footer.ts'
import {
  buildRolloutPrefixes,
  compareRolloutSegments,
  isCompressedRollout,
  isRolloutFile,
  parseRolloutHistoryBase,
  parseRolloutSegment,
  parseRolloutTimestampMs,
  readFirstRolloutLine,
  rolloutStem,
  selectActiveSegment,
  type RolloutPrefix,
  type RolloutSegmentMeta,
} from './rollout.ts'
// Codex 0.167.0's contextual footer exposes the selected agent path even when
// configurable items are cleared. This is a versioned UI observation, not an API.
import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'

export type View = { thread: string; file: string; parent?: string; path?: string; cwd: string; prefixes?: readonly RolloutPrefix[] }
export type ViewScreen = { lines: string[]; x: number; y: number; visible: boolean; command: string }
export const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, '')

type DateCutoff = { minY: number; minM: number; minD: number }

function parseDateCutoffFromRel(rel: string): DateCutoff | undefined {
  const match = /^(\d{4})[\\/](\d{2})[\\/](\d{2})[\\/]/.exec(rel)
  if (!match) return undefined
  const y = Number(match[1]), m = Number(match[2]), d = Number(match[3])
  const base = new Date(Date.UTC(y, m - 1, d))
  if (base.getUTCFullYear() !== y || base.getUTCMonth() !== m - 1 || base.getUTCDate() !== d) return undefined
  // Allow one day before the UTC folder date so midnight-straddling spawns stay visible.
  const cutoff = new Date(Date.UTC(y, m - 1, d - 1))
  return { minY: cutoff.getUTCFullYear(), minM: cutoff.getUTCMonth() + 1, minD: cutoff.getUTCDate() }
}

function parseDateCutoff(realDir: string, rootRealStem: string | undefined): DateCutoff | undefined {
  if (!rootRealStem) return undefined
  return parseDateCutoffFromRel(relative(realDir, rootRealStem))
}

const cutoffKey = (c: DateCutoff): number => c.minY * 10000 + c.minM * 100 + c.minD

function minDateCutoff(a: DateCutoff | undefined, b: DateCutoff | undefined): DateCutoff | undefined {
  if (!a) return b
  if (!b) return a
  return cutoffKey(a) <= cutoffKey(b) ? a : b
}

function isWithinCutoff(rel: string, cutoff: DateCutoff | undefined): boolean {
  if (!cutoff) return true
  const match = /^(\d{4})[\\/](\d{2})[\\/](\d{2})[\\/]/.exec(rel)
  if (!match) return true
  const y = Number(match[1]), m = Number(match[2]), d = Number(match[3])
  return y * 10000 + m * 100 + d >= cutoffKey(cutoff)
}

async function collectSessionFiles(
  baseDir: string,
  cutoff: DateCutoff,
  rel = '',
  depth = 0,
  year?: number,
  month?: number,
): Promise<string[]> {
  const dir = rel ? join(baseDir, rel) : baseDir
  const entries = await readdir(dir, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    const entryRel = rel ? join(rel, entry.name) : entry.name
    if (entry.isDirectory()) {
      let nextYear = year
      let nextMonth = month
      if (depth === 0 && /^\d{4}$/.test(entry.name)) {
        nextYear = Number(entry.name)
        if (nextYear < cutoff.minY) continue
      } else if (depth === 1 && year !== undefined && /^\d{2}$/.test(entry.name)) {
        nextMonth = Number(entry.name)
        if (year * 100 + nextMonth < cutoff.minY * 100 + cutoff.minM) continue
      } else if (depth === 2 && year !== undefined && month !== undefined && /^\d{2}$/.test(entry.name)) {
        const day = Number(entry.name)
        if (year * 10000 + month * 100 + day < cutoff.minY * 10000 + cutoff.minM * 100 + cutoff.minD) continue
      }
      out.push(...await collectSessionFiles(baseDir, cutoff, entryRel, depth + 1, nextYear, nextMonth))
    } else if (isRolloutFile(entry.name)) {
      out.push(entryRel)
    }
  }
  return out
}

type Segment = RolloutSegmentMeta & {
  thread: string
  rel: string
  stem: string
  realStem?: string
  cwd: string
  parent?: string
  path?: string
  isGuardian: boolean
  older?: boolean
}

export class Views {
  readonly known = new Map<string, View>()
  readonly guardians = new Map<string, View>()
  private seen = new Set<string>()
  private failedCompressed = new Map<string, { ino: number; size: number; mtimeMs: number }>()
  private ambiguous = new Set<string>()
  private segments = new Map<string, Map<string, Segment>>()
  private checkedOlderChains = new Set<string>()
  private home: string
  readonly root: string
  private rootFile: string | undefined
  private realDir: string | undefined
  private rootRealStemCache: { stem: string; resolved: boolean } | undefined
  private activeRootRealStem: string | undefined
  private familyCutoff: DateCutoff | undefined
  private retainedMissing = new Set<string>()
  private deferredCompressed = new Set<string>()
  constructor(home: string, root: string, rootFile?: string) {
    this.home = home; this.root = root; this.rootFile = rootFile
  }
  private activeSegmentFor(
    threadId: string,
    segMap: Map<string, Segment>,
    rootRealStem: string | undefined,
  ): Segment | undefined {
    return threadId === this.root
      ? this.resolveRootActive(segMap, rootRealStem)
      : selectActiveSegment(segMap)
  }
  hasUnresolvedHistory(threadId: string): boolean {
    if (this.deferredCompressed.has(threadId)) return true
    const segMap = this.segments.get(threadId)
    if (!segMap) return false
    const active = this.activeSegmentFor(threadId, segMap, this.rootRealStemCache?.stem)
    if (active) {
      const seen = new Set<string>([active.key])
      let cur: Segment | undefined = active
      while (cur?.historyBase) {
        const baseId = cur.historyBase.threadId
        if (!segMap.has(baseId)) return true
        if (seen.has(baseId)) break
        seen.add(baseId)
        cur = segMap.get(baseId)
      }
      return false
    }
    for (const seg of segMap.values()) {
      if (seg.historyBase && !segMap.has(seg.historyBase.threadId)) return true
    }
    return false
  }
  private resolveRootActive(segMap: Map<string, Segment>, rootRealStem: string | undefined): Segment | undefined {
    if (rootRealStem !== undefined) {
      const anchor = [...segMap.values()].find(s => s.realStem === (this.activeRootRealStem ?? rootRealStem))
        ?? [...segMap.values()].find(s => s.realStem === rootRealStem)
      if (!anchor) return undefined
      const candidates = new Map<string, Segment>([[anchor.key, anchor]])
      for (const s of segMap.values()) {
        if (s.kind === 'continuation' && compareRolloutSegments(s, anchor, segMap) > 0) {
          candidates.set(s.key, s)
        }
      }
      return selectActiveSegment(candidates) ?? anchor
    }
    return selectActiveSegment(segMap) ?? (this.known.has(this.root) ? undefined : [...segMap.values()][0])
  }
  async refresh(
    includeCompressed = true,
    includeOlder = false,
    displayedThread?: string,
    extraTargets?: Iterable<string>,
  ): Promise<void> {
    const directory = join(this.home, 'sessions')
    if (this.rootFile && !this.rootRealStemCache?.resolved) {
      const altRoot = isCompressedRollout(this.rootFile) ? rolloutStem(this.rootFile) : this.rootFile + '.zst'
      try { this.rootRealStemCache = { stem: rolloutStem(await realpath(this.rootFile)), resolved: true } }
      catch {
        try { this.rootRealStemCache = { stem: rolloutStem(await realpath(altRoot)), resolved: true } }
        catch { this.rootRealStemCache = { stem: rolloutStem(resolve(this.rootFile)), resolved: false } }
      }
    }
    const rootRealStem = this.rootRealStemCache?.stem
    const realDir = this.realDir ?? await realpath(directory).then(resolved => (this.realDir = resolved), () => resolve(directory))
    const rootCutoff = includeOlder ? undefined : parseDateCutoff(realDir, this.activeRootRealStem ?? rootRealStem)
    let cutoff = includeOlder ? undefined : (this.familyCutoff ?? rootCutoff)
    const entries = cutoff ? await collectSessionFiles(directory, cutoff) : await readdir(directory, { recursive: true })
    const present = new Set(entries)
    const olderEntries: string[] = []
    if (cutoff) {
      for (const segMap of this.segments.values()) {
        for (const seg of segMap.values()) {
          if (!seg.older || present.has(seg.rel)) continue
          const plainRel = rolloutStem(seg.rel), plainFile = rolloutStem(seg.file)
          const zstRel = plainRel + '.zst', zstFile = plainFile + '.zst'
          if (!present.has(plainRel) && await stat(plainFile).then(() => true, () => false)) {
            olderEntries.push(plainRel)
            present.add(plainRel)
          }
          if (!present.has(zstRel) && await stat(zstFile).then(() => true, () => false)) {
            olderEntries.push(zstRel)
            present.add(zstRel)
          }
        }
      }
    }
    for (const name of this.seen) if (!present.has(name)) this.seen.delete(name)
    for (const name of this.failedCompressed.keys()) if (!present.has(name)) this.failedCompressed.delete(name)
    const dirtyThreads = new Set<string>([...this.retainedMissing, ...this.deferredCompressed])
    const clearCheckedOlderChains = (threadId: string) => {
      const prefix = `${threadId}:`
      for (const key of this.checkedOlderChains) {
        if (key.startsWith(prefix)) this.checkedOlderChains.delete(key)
      }
    }
    for (const [threadId, segMap] of this.segments) {
      for (const [key, seg] of segMap) {
        if (!present.has(seg.rel)) {
          segMap.delete(key)
          dirtyThreads.add(threadId)
          clearCheckedOlderChains(threadId)
        }
      }
      if (segMap.size === 0) this.segments.delete(threadId)
    }
    const effectiveRootStem = this.activeRootRealStem ?? rootRealStem
    const effectiveRootBase = effectiveRootStem ? basename(effectiveRootStem) : undefined
    const targetThreads = new Set<string>([this.root])
    if (displayedThread) targetThreads.add(displayedThread)
    const extraTargetList = extraTargets ? [...extraTargets].filter(Boolean) : []
    for (const tid of extraTargetList) targetThreads.add(tid)
    const targetStems = new Set<string>()
    for (const tid of targetThreads) {
      if (tid === this.root) continue
      const knownFile = this.known.get(tid)?.file
      if (knownFile) targetStems.add(rolloutStem(knownFile))
    }
    const allowCompressedFor = (threadId: string) => includeCompressed || targetThreads.has(threadId)
    const hasDeferredCompressed = (threadId: string, requireActiveMissing: boolean): boolean => {
      if (includeCompressed || threadId === this.root || targetThreads.has(threadId)) return false
      const existing = this.known.get(threadId)
      if (!existing) return false
      const existingRel = relative(directory, existing.file)
      if (!isWithinCutoff(existingRel, cutoff)) return false
      if (requireActiveMissing && present.has(existingRel)) return false
      const zstRel = rolloutStem(existingRel) + '.zst'
      if (present.has(zstRel) && !present.has(rolloutStem(zstRel)) && !this.seen.has(zstRel) && !this.failedCompressed.has(zstRel)) return true
      for (const name of present) {
        if (isCompressedRollout(name) && !present.has(rolloutStem(name)) && !this.seen.has(name) && !this.failedCompressed.has(name)
          && parseRolloutSegment(name, threadId).kind !== 'other') {
          return true
        }
      }
      return false
    }
    const newlyInspected = new Set<string>()
    const inspectEntries = async (candidates: readonly string[], older: boolean) => {
      for (const name of candidates) {
        if (!isRolloutFile(name) || this.seen.has(name)) continue
        const compressed = isCompressedRollout(name)
        const file = join(directory, name)
        if (compressed) {
          if (!includeCompressed) {
            const isRoot = effectiveRootStem !== undefined && (
              rolloutStem(join(realDir, name)) === effectiveRootStem
              || (basename(rolloutStem(name)) === effectiveRootBase && rolloutStem(await realpath(file).catch(() => resolve(file))) === effectiveRootStem)
            )
            const isTarget = isRoot
              || targetStems.has(rolloutStem(file))
              || [...targetThreads].some(tid => parseRolloutSegment(name, tid).kind !== 'other')
            if (!isTarget) continue
          }
          // Prefer the plain file while both `<stem>.jsonl` and `<stem>.jsonl.zst` coexist;
          // leave the compressed sibling unseen so it is picked up once the plain file disappears.
          if (present.has(rolloutStem(name))) continue
        }
        let compressedStat: { ino: number; size: number; mtimeMs: number } | undefined
        if (compressed) {
          try {
            const info = await stat(file)
            compressedStat = { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs }
          } catch {
            continue
          }
          const failed = this.failedCompressed.get(name)
          if (failed && failed.ino === compressedStat.ino && failed.size === compressedStat.size && failed.mtimeMs === compressedStat.mtimeMs) continue
        }
        try {
          const line = await readFirstRolloutLine(file)
          if (!line) {
            if (compressed && compressedStat) this.failedCompressed.set(name, compressedStat)
            continue
          }
          const meta = JSON.parse(line)
          if (meta && typeof meta === 'object' && meta.type === 'session_meta'
            && meta.payload && typeof meta.payload === 'object' && typeof meta.payload.id === 'string') {
            const p = meta.payload, spawn = p.source?.subagent?.thread_spawn
            this.seen.add(name)
            // Clear any previously seen compressed sibling so a later removal of the plain file re-adopts `.jsonl.zst`.
            if (!compressed) this.seen.delete(name + '.zst')
            this.failedCompressed.delete(name)
            if (this.ambiguous.has(p.id)) continue
            const segInfo = parseRolloutSegment(file, p.id)
            const stem = rolloutStem(file)
            const realStem = p.id === this.root ? rolloutStem(await realpath(file).catch(() => resolve(file))) : undefined
            const isGuardian = p.id !== this.root && p.source?.subagent?.other === 'guardian'
            const parent = isGuardian
              ? (typeof p.parent_thread_id === 'string' && p.parent_thread_id ? p.parent_thread_id : undefined)
              : spawn?.parent_thread_id
            const path = isGuardian ? undefined : spawn?.agent_path
            const seg: Segment = {
              thread: p.id,
              file,
              rel: name,
              stem,
              realStem,
              cwd: p.cwd,
              parent,
              path,
              isGuardian,
              ...(older ? { older: true } : {}),
              kind: segInfo.kind,
              key: segInfo.key,
              tsMs: parseRolloutTimestampMs(meta),
              historyBase: parseRolloutHistoryBase(p),
            }
            let segMap = this.segments.get(p.id)
            if (!segMap) { segMap = new Map(); this.segments.set(p.id, segMap) }
            if (p.id === this.root) {
              if (rootRealStem !== undefined) {
                if (realStem === rootRealStem) {
                  segMap.set(seg.key, seg)
                  dirtyThreads.add(p.id)
                } else if (seg.kind === 'base' || seg.kind === 'continuation') {
                  const existing = segMap.get(seg.key)
                  if (!(existing && existing.realStem === rootRealStem && seg.realStem !== rootRealStem)
                    && (!existing || existing.stem === seg.stem)) {
                    segMap.set(seg.key, seg)
                    dirtyThreads.add(p.id)
                  }
                }
              } else {
                const existing = segMap.get(seg.key)
                if (!existing || existing.stem === seg.stem) {
                  segMap.set(seg.key, seg)
                  dirtyThreads.add(p.id)
                }
              }
            } else {
              const existing = segMap.get(seg.key)
              let collision = false
              for (const item of segMap.values()) {
                if (item.isGuardian !== seg.isGuardian) { collision = true; break }
                if ((seg.kind === 'other' || item.kind === 'other') && item.stem !== seg.stem) { collision = true; break }
              }
              if (!collision && existing && existing.stem !== seg.stem) collision = true
              if (collision) {
                this.ambiguous.add(p.id)
                this.retainedMissing.delete(p.id)
                this.deferredCompressed.delete(p.id)
                this.known.delete(p.id)
                this.guardians.delete(p.id)
                this.segments.delete(p.id)
                dirtyThreads.delete(p.id)
                continue
              }
              segMap.set(seg.key, seg)
              newlyInspected.add(seg.rel)
              dirtyThreads.add(p.id)
            }
          } else {
            this.seen.add(name)
            this.failedCompressed.delete(name)
          }
        } catch (error) {
          if (compressed) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && compressedStat) {
              this.failedCompressed.set(name, compressedStat)
            }
            continue
          }
          // A new log can be observed before its first JSON record is complete.
          if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
    await inspectEntries(entries, false)
    if (!includeCompressed && extraTargetList.length > 0) {
      for (;;) {
        const missingParents = new Set<string>()
        for (const tid of targetThreads) {
          const segMap = this.segments.get(tid)
          if (!segMap) continue
          for (const seg of segMap.values()) {
            if (!seg.isGuardian && seg.parent && !targetThreads.has(seg.parent) && !this.segments.has(seg.parent)) {
              missingParents.add(seg.parent)
            }
          }
        }
        if (missingParents.size === 0) break
        for (const parentId of missingParents) {
          targetThreads.add(parentId)
          const knownFile = this.known.get(parentId)?.file
          if (knownFile) targetStems.add(rolloutStem(knownFile))
        }
        const parentCandidates: string[] = []
        for (const name of present) {
          if (!isCompressedRollout(name) || this.seen.has(name)) continue
          if (targetStems.has(rolloutStem(join(directory, name)))) {
            parentCandidates.push(name)
            continue
          }
          for (const parentId of missingParents) {
            if (parseRolloutSegment(name, parentId).kind !== 'other') {
              parentCandidates.push(name)
              break
            }
          }
        }
        if (parentCandidates.length === 0) break
        await inspectEntries(parentCandidates, false)
      }
    }
    if (cutoff) {
      for (const [threadId, segMap] of this.segments) {
        if (threadId === this.root) continue
        if ([...segMap.values()].some(s => !s.older)) continue
        if (hasDeferredCompressed(threadId, true)) continue
        for (const seg of segMap.values()) {
          const plainRel = rolloutStem(seg.rel)
          const zstRel = plainRel + '.zst'
          for (const rel of [seg.rel, plainRel, zstRel]) {
            present.delete(rel)
            this.seen.delete(rel)
            this.failedCompressed.delete(rel)
          }
        }
        this.segments.delete(threadId)
        dirtyThreads.add(threadId)
        clearCheckedOlderChains(threadId)
      }
    }
    if (olderEntries.length > 0) {
      const remainingOlder = olderEntries.filter(name => present.has(name))
      if (remainingOlder.length > 0) await inspectEntries(remainingOlder, true)
    }
    let allEntries: string[] | undefined
    const resolveOlderChains = async () => {
      if (!cutoff) return
      const unresolved = new Map<string, boolean>()
      const pendingKeys: string[] = []
      for (const [threadId, segMap] of this.segments) {
        const allowCompressed = allowCompressedFor(threadId)
        const active = this.activeSegmentFor(threadId, segMap, rootRealStem)
        if (active) {
          const seen = new Set<string>([active.key])
          let cur: Segment | undefined = active
          while (cur?.historyBase) {
            const baseId = cur.historyBase.threadId
            if (!segMap.has(baseId)) {
              const checkKey = `${threadId}:${baseId}:${allowCompressed}`
              if (!this.checkedOlderChains.has(checkKey)) {
                unresolved.set(threadId, allowCompressed)
                pendingKeys.push(checkKey)
              }
              break
            }
            if (seen.has(baseId)) break
            seen.add(baseId)
            cur = segMap.get(baseId)
          }
        } else {
          for (const seg of segMap.values()) {
            if (!seg.historyBase || segMap.has(seg.historyBase.threadId)) continue
            const checkKey = `${threadId}:${seg.historyBase.threadId}:${allowCompressed}`
            if (!this.checkedOlderChains.has(checkKey)) {
              unresolved.set(threadId, allowCompressed)
              pendingKeys.push(checkKey)
            }
          }
        }
      }
      if (unresolved.size > 0) {
        allEntries ??= await readdir(directory, { recursive: true })
        const olderCandidates: string[] = []
        for (const name of allEntries) {
          if (!isRolloutFile(name) || present.has(name)) continue
          const compressed = isCompressedRollout(name)
          for (const [threadId, allowCompressed] of unresolved) {
            if (compressed && !allowCompressed) continue
            if (parseRolloutSegment(name, threadId).kind !== 'other') {
              present.add(name)
              olderCandidates.push(name)
              break
            }
          }
        }
        await inspectEntries(olderCandidates, true)
        for (const checkKey of pendingKeys) this.checkedOlderChains.add(checkKey)
      }
    }
    await resolveOlderChains()
    if (cutoff) {
      const rootSegMap = this.segments.get(this.root)
      const rootActive = rootSegMap?.size ? this.resolveRootActive(rootSegMap, rootRealStem) : undefined
      if (rootActive && rootSegMap) {
        this.activeRootRealStem = rootActive.realStem
        const retained: Segment[] = [rootActive]
        const seenSegs = new Set<string>([rootActive.key])
        let cur: Segment | undefined = rootActive
        while (cur?.historyBase) {
          const parentKey = cur.historyBase.threadId
          if (seenSegs.has(parentKey)) break
          const prev = rootSegMap.get(parentKey)
          if (!prev) break
          seenSegs.add(parentKey)
          retained.push(prev)
          cur = prev
        }
        let retainedCutoff: DateCutoff | undefined
        for (const seg of retained) {
          retainedCutoff = minDateCutoff(retainedCutoff, parseDateCutoffFromRel(seg.rel))
        }
        if (retainedCutoff) {
          this.familyCutoff = retainedCutoff
          if (cutoffKey(retainedCutoff) < cutoffKey(cutoff)) {
            cutoff = retainedCutoff
            const expandedEntries = await collectSessionFiles(directory, cutoff)
            const expandedSet = new Set(expandedEntries)
            for (const segMap of this.segments.values()) {
              for (const seg of segMap.values()) {
                if (seg.older && expandedSet.has(seg.rel)) seg.older = false
              }
            }
            const extraEntries: string[] = []
            for (const name of expandedEntries) {
              if (!present.has(name)) {
                present.add(name)
                extraEntries.push(name)
              }
            }
            if (extraEntries.length > 0) {
              await inspectEntries(extraEntries, false)
              await resolveOlderChains()
            }
          } else if (cutoffKey(retainedCutoff) > cutoffKey(cutoff)) {
            cutoff = retainedCutoff
            const keptOlderRels = new Set<string>()
            for (const [tid, segMap] of this.segments) {
              const active = this.activeSegmentFor(tid, segMap, rootRealStem)
              if (!active || !isWithinCutoff(active.rel, cutoff)) continue
              const seenSeg = new Set<string>([active.key])
              let segCur: Segment | undefined = active
              while (segCur?.historyBase) {
                const prevKey = segCur.historyBase.threadId
                if (seenSeg.has(prevKey)) break
                const prev = segMap.get(prevKey)
                if (!prev) break
                seenSeg.add(prevKey)
                if (!isWithinCutoff(prev.rel, cutoff)) {
                  prev.older = true
                  keptOlderRels.add(prev.rel)
                }
                segCur = prev
              }
            }
            for (const name of [...present]) {
              if (!isWithinCutoff(name, cutoff) && !keptOlderRels.has(name)) {
                present.delete(name)
                this.seen.delete(name)
                this.failedCompressed.delete(name)
              }
            }
            for (const [threadId, segMap] of this.segments) {
              for (const [key, seg] of segMap) {
                if (!present.has(seg.rel)) {
                  segMap.delete(key)
                  dirtyThreads.add(threadId)
                }
              }
              if (segMap.size === 0) this.segments.delete(threadId)
            }
            this.checkedOlderChains.clear()
          }
        }
      }
    }
    for (const threadId of dirtyThreads) {
      const segMap = this.segments.get(threadId)
      if (!segMap || segMap.size === 0) {
        if (threadId !== this.root) {
          if (hasDeferredCompressed(threadId, false)) {
            this.deferredCompressed.add(threadId)
            this.retainedMissing.delete(threadId)
          } else {
            this.deferredCompressed.delete(threadId)
            const existing = this.known.get(threadId)
            const keepDisplayed = threadId === displayedThread
              && existing !== undefined
              && isWithinCutoff(relative(directory, existing.file), cutoff)
            if (keepDisplayed) {
              this.retainedMissing.add(threadId)
            } else {
              this.retainedMissing.delete(threadId)
              this.known.delete(threadId)
              this.guardians.delete(threadId)
            }
          }
        }
        continue
      }
      if (threadId === this.root) {
        this.retainedMissing.delete(threadId)
        this.deferredCompressed.delete(threadId)
        const active = this.resolveRootActive(segMap, rootRealStem)
        if (active) {
          this.activeRootRealStem = active.realStem
          const prefixes = buildRolloutPrefixes(active, segMap)
          this.known.set(this.root, {
            thread: active.thread,
            file: active.file,
            cwd: active.cwd,
            parent: active.parent,
            path: active.path,
            ...(prefixes ? { prefixes } : {}),
          })
        }
      } else {
        const active = selectActiveSegment(segMap)
        if (!active) {
          this.ambiguous.add(threadId)
          this.retainedMissing.delete(threadId)
          this.deferredCompressed.delete(threadId)
          this.known.delete(threadId)
          this.guardians.delete(threadId)
          this.segments.delete(threadId)
        } else {
          const existing = this.known.get(threadId)
          const isDowngrade = existing !== undefined
            && (!newlyInspected.has(active.rel) || !!existing.prefixes?.some(p => rolloutStem(p.file) === active.stem))
          if (!active.isGuardian && isDowngrade && hasDeferredCompressed(threadId, true)) {
            this.deferredCompressed.add(threadId)
            this.retainedMissing.delete(threadId)
            continue
          }
          this.retainedMissing.delete(threadId)
          this.deferredCompressed.delete(threadId)
          const prefixes = buildRolloutPrefixes(active, segMap)
          const view: View = {
            thread: active.thread,
            file: active.file,
            cwd: active.cwd,
            parent: active.parent,
            path: active.path,
            ...(prefixes ? { prefixes } : {}),
          }
          if (active.isGuardian) {
            this.known.delete(threadId)
            this.guardians.set(threadId, view)
          } else {
            this.guardians.delete(threadId)
            this.known.set(threadId, view)
          }
        }
      }
    }
  }
  private reachable(threadId: string): Set<string> {
    const visited = new Set([threadId])
    for (;;) {
      const size = visited.size
      for (const v of this.known.values()) if (v.parent && visited.has(v.parent)) visited.add(v.thread)
      if (size === visited.size) break
    }
    return visited
  }
  descendants(threadId: string): View[] {
    const visited = this.reachable(threadId)
    visited.delete(threadId)
    return [...this.known.values()].filter(v => visited.has(v.thread))
  }
  guardiansFor(threadId: string): View[] {
    const visited = this.reachable(threadId)
    const out = new Set<string>()
    for (;;) {
      const size = out.size
      for (const v of this.guardians.values()) {
        if (v.thread !== threadId && v.parent && (visited.has(v.parent) || out.has(v.parent))) {
          out.add(v.thread)
        }
      }
      if (size === out.size) break
    }
    return [...this.guardians.values()].filter(v => out.has(v.thread))
  }
  family(): View[] {
    const visited = this.reachable(this.root)
    return [...this.known.values()].filter(v => visited.has(v.thread))
  }
  restoreCandidates(threads: Iterable<string>): View[] {
    const pending = new Set(threads), family = new Set(this.family().map(view => view.thread))
    // Agent paths are family-local and can be reused by another root. Such
    // backups may be selected by full ID, but never by a foreign path label.
    return [...this.known.values()].filter(view => pending.has(view.thread))
      .map(view => family.has(view.thread) ? view : { ...view, path: undefined })
  }
  selected(screen: ViewScreen, identity: 'first' | 'whole' | 'none' = 'whole'): View | undefined {
    return selectedView(screen, this.family(), this.root, identity)
  }
}

// Codex 0.174.0 draws a full-width horizontal border immediately below the
// composer where <= 0.173.0 left a blank line. Require column-0 rules (no
// leading spaces) so indented multi-line draft text cannot spoof a separator.
const isComposerSeparator = (line: string) => line.trim() === '' || /^─{3,}$/.test(line.trimEnd())

function emptyFooterRows(screen: ViewScreen): string[] {
  const sep = screen.y + 1
  if (sep < 0 || sep >= screen.lines.length || !isComposerSeparator(plain(screen.lines[sep]!))) return []
  const rows: string[] = []
  for (let i = sep + 1; i < Math.min(screen.lines.length, sep + 4); i++) {
    const line = plain(screen.lines[i]!)
    if (isComposerSeparator(line)) break
    rows.push(line)
  }
  return rows
}

// Native fields have no type tags. A clipped row can leave a UUID-valued branch
// visible after the real tail ID disappears. Only a known first-item layout may
// use its prefix; other layouts need a complete row with one UUID field.
function footerFields(screen: ViewScreen): string[] | undefined {
  if (!codexComposer(screen, '')) return
  const footer = emptyFooterRows(screen)
  return footer[0]?.split(' · ').map(item => item.trim())
}
const isId = (item: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(item)

// A hint can justify reading the configuration, never activating or changing a view.
export function footerCandidates(screen: ViewScreen): string[] {
  return footerFields(screen)?.filter(isId) ?? []
}
export function footerThread(screen: ViewScreen, firstItem = false): string | undefined {
  return threadField(footerFields(screen), firstItem)
}
function threadField(fields: string[] | undefined, firstItem: boolean): string | undefined {
  if (!fields) return
  if (firstItem) return fields[0] && isId(fields[0]) ? fields[0] : undefined
  if (fields.some(field => field.includes('…'))) return
  const ids = fields.filter(isId)
  return ids.length === 1 ? ids[0] : undefined
}

// The live editable arrow is bold; submitted prompts are dimmed and popup
// selections can be reversed. Ignore colour parameters when reading modifiers.
function livePrompt(line: string): boolean {
  const prefix = line.match(/^((?:\x1b\[[0-9;]*m)+)[›!](?:\x1b\[[0-9;]*m)* /)?.[1]
  if (!prefix) return false
  const codes = prefix.replace(/(?:38|48);(?:5;\d+|2;\d+;\d+;\d+)/g, '').match(/\d+/g) ?? []
  const modifiers = new Set<number>()
  for (const code of codes.map(Number)) {
    if (code === 0) modifiers.clear()
    else if (code === 22) { modifiers.delete(1); modifiers.delete(2) }
    else if (code === 27) modifiers.delete(7)
    else modifiers.add(code)
  }
  return modifiers.has(1) && !modifiers.has(2) && !modifiers.has(7)
}

// Display-only recognition of 0.167.0's editable draft. The native context/shell hint
// anchors the footer below the textarea; cursor-relative slices can read draft
// continuation lines as agent labels or IDs. Footer delivery keeps its separate
// strict empty-composer guard, as do the exported startup ID readers above.
function withoutWarning(line: string): string {
  return line.replace(/\s+(?:·\s+)?⚠ \d+(?: warnings? · .+ to view| · .+)?$/, '')
}

function emptySideComposer(screen: ViewScreen): boolean {
  const line = screen.lines[screen.y] ?? ''
  return screen.x === 2 && livePrompt(line) && plain(line) === '› Ask a follow-up question'
    && /\x1b\[(?:[0-9]+;)*2mAsk a follow-up question/.test(line)
}

function draftFrame(screen: ViewScreen): { start: number; footer: string[]; side: boolean } | undefined {
  if (screen.x < 2) return
  let end = screen.lines.length - 1
  while (end > screen.y && !plain(screen.lines[end]!).trim()) end--
  // Codex can share this hint row with a full, compact or count-only warning notice.
  const hint = withoutWarning(plain(screen.lines[end] ?? '').trim())
  const shell = /\bShell mode$/.test(hint)
  const side = /(?:^| · | {2,})Side(?: \d+\/\d+)? from (?:main|parent) thread\b.* · [^·]+ to (?:close|archive)(?:$| · | {2,})/.test(hint)
  const sideShortcut = /(?:^| · | {2,})(?:\^|ctrl\+)\S+ for side(?:$| · | {2,})/.test(hint)
  if (end <= screen.y || (!side && !shell && !sideShortcut && !/\b\d+% context left$/.test(hint))) return
  let footer = end
  while (footer > screen.y + 1 && !isComposerSeparator(plain(screen.lines[footer - 1]!))) footer--
  if (footer <= screen.y + 1 || !isComposerSeparator(plain(screen.lines[footer - 1]!))) return
  let start = screen.y
  while (start >= 0 && !livePrompt(screen.lines[start] ?? '')) {
    const line = plain(screen.lines[start] ?? '')
    if (line.trim() && !line.startsWith('  ')) return
    start--
  }
  if (start < 0) return
  // Parent-owned children retain a bold arrow but have a dim placeholder, which
  // can be clipped before the existing empty-composer guard recognizes it.
  if (/\x1b\[(?:[0-9]+;)*2m(?:Ask Codex|Viewing sub-agent)/.test(screen.lines[start]!)) return
  if (!side && plain(screen.lines[start]!).startsWith('! ') !== shell) return
  for (let i = start + 1; i < footer - 1; i++) {
    const line = plain(screen.lines[i]!)
    if (line.trim() && !line.startsWith('  ')) return
  }
  return { start, footer: screen.lines.slice(footer, end + 1).map(plain), side }
}

// An unidentified draft or a side chat can show the last confirmed snapshot.
export function readingHold(screen: ViewScreen): 'draft' | 'side' | undefined {
  if (!screen.visible || screen.command !== 'codex' || codexComposer(screen, '')) return
  if (emptySideComposer(screen)) return 'side'
  const draft = draftFrame(screen)
  if (!draft) return
  if (draft.side) return 'side'
  const footer = draft.footer.join('\n')
  if (!/[`…]/.test(footer) && !/(?:^| · | {2,})Main \[default\](?:$| · | {2,})/m.test(footer)
    && !draft.footer.some(line => line.split(' · ').some(field => isId(field.trim())))) return 'draft'
}

// Resolve the displayed saved-log family through the versioned Codex UI.
export function selectedView<T extends { thread: string; path?: string }>(screen: ViewScreen,
  family: T[], root: string, identity: 'first' | 'whole' | 'none' = 'whole'): T | undefined {
    if (!screen.visible || screen.command !== 'codex' || emptySideComposer(screen)) return
    const empty = codexComposer(screen, '')
    const draft = empty ? undefined : draftFrame(screen)
    if (draft?.side) return
    const promptLine = screen.lines[draft?.start ?? screen.y] ?? ''
    const composer = plain(promptLine)
    if (!composer.startsWith('› ') && !(draft && composer.startsWith('! '))) return
    if (!empty && !draft && !livePrompt(promptLine)) return
    const rows = draft?.footer ?? emptyFooterRows(screen)
    const footer = rows.map(row => withoutWarning(row.trim())).join('\n')
    if (identity !== 'none') {
      const fields = draft ? rows[0]?.split(' · ').map(item => item.trim()) : footerFields(screen)
      const id = threadField(fields, identity === 'first')
      if (fields?.some(field => isId(field) || field.includes('…'))) {
        return id ? family.find(view => view.thread === id) : undefined
      }
    }
    // The label can follow configurable items or be right-aligned beside the
    // native shortcuts after those items clear. Titles can contain backticks.
    const shell = !!draft && composer.startsWith('! ')
    const labelPattern = shell
      ? /(?:^| · | for (?:agents|shortcuts|side) +)(Main \[default\]|`([^`\n]+)`)(?= · [^·\n]* for agents\b|[ \t]*(?:(?:· )?Shell mode)?$)/gm
      : /(?:^| · | for (?:agents|shortcuts|side) +)(Main \[default\]|`([^`\n]+)`)(?= · [^·\n]* for agents\b|[ \t]*(?:(?:· )?\d+% context left)?$)/gm
    const label = [...footer.matchAll(labelPattern)].at(-1)
    if (label?.[1] === 'Main [default]') return family.find(view => view.thread === root)
    if (label?.[2] && (footer.includes(' for agents') || composer.startsWith('› Viewing sub-agent') || draft)) {
      const matched = family.filter(v => v.path === label[2])
      return matched.length === 1 ? matched[0] : undefined
    }
    // Empty parent-owned children use a dim placeholder but allow editable
    // drafts. Only the empty primary fallback can use the activation root.
    // Standalone /new and /resume still require a fresh !vargus on binding.
    if (empty && composer === '› Ask Codex to do anything') return family.find(view => view.thread === root)
}
