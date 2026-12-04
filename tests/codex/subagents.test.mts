import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { Views, type View } from '../../src/hosts/codex/views.ts'
import { RolloutReader } from '../../src/hosts/codex/rollout.ts'
import { codexLine } from '../../src/cli/codex/line.ts'
import { foldDescendantCounts, RolloutReaderCache } from '../../src/cli/codex/worker.ts'
import { resolveCodexOptions } from '../../src/hosts/codex/options.ts'
import { makeTheme } from '../../src/theme/index.ts'

const theme = makeTheme('graphite', true)
const jsonl = (records: unknown[]) => records.map(r => JSON.stringify(r) + '\n').join('')

const sessionMeta = (id: string, cwd: string, parent?: string, path?: string, extra: Record<string, unknown> = {}) => ({
  type: 'session_meta',
  payload: {
    id, cwd, timestamp: '2026-11-23T04:00:00Z', model_provider: 'openai',
    source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent, agent_path: path } } } : 'cli',
    ...extra,
  },
})

const tokenCount = (input: number, cached: number, output: number, window = 200000) => ({
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: {
      total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output },
      last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output },
      model_context_window: window,
    },
  },
})

const settings = (threadId: string, model: string, effort: string, cwd: string) => ({
  type: 'event_msg',
  payload: { type: 'thread_settings_applied', thread_id: threadId, thread_settings: { model, reasoning_effort: effort, cwd } },
})

const toolItem = (threadId: string, id: string) => ({
  type: 'event_msg',
  payload: { type: 'item_completed', thread_id: threadId, item: { type: 'CommandExecution', id, source: 'agent' } },
})

const agentSpawn = (threadId: string, id: string) => ({
  type: 'event_msg',
  payload: { type: 'item_completed', thread_id: threadId, item: { type: 'SubAgentActivity', id, kind: 'started' } },
})

const skillInjection = (turnId: string, name: string) => ({
  type: 'response_item',
  payload: {
    type: 'message', role: 'user',
    content: [{ type: 'input_text', text: `<skill>\n<name>${name}</name>\n<path>/repo/${name}/SKILL.md</path>\nbody\n</skill>` }],
    internal_chat_message_metadata_passthrough: { turn_id: turnId, content_item_kinds: ['skills.selected_skill_instructions'] },
  },
})

test('Codex descendant folding sums attributable multi-level subtrees, skips unsafe logs and isolates view-only metrics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-codex-subagents-'))
  const sessions = join(dir, 'sessions')
  await mkdir(sessions)
  try {
    const write = (name: string, records: unknown[]) => writeFile(join(sessions, name), jsonl(records))

    // Root: 2000 uncached + 500 output = 2500 tokens, 1 tool, 2 agents (spawned childA & childB), 1 skill.
    await write('rollout-root.jsonl', [
      sessionMeta('root', '/repo'),
      settings('root', 'gpt-6.1-sol', 'high', '/repo'),
      tokenCount(10000, 8000, 500),
      toolItem('root', 'r-t1'),
      agentSpawn('root', 'r-a1'),
      agentSpawn('root', 'r-a2'),
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'r1' } },
      skillInjection('r1', 'alpha'),
    ])

    // Clean childA: 3000 uncached + 1000 output = 4000 tokens, 2 tools, 1 agent (spawned grandchild), 1 skill.
    await write('rollout-childA.jsonl', [
      sessionMeta('childA', '/repo/child-a', 'root', '/root/childA'),
      settings('childA', 'gpt-6.1-sol', 'low', '/repo/child-a'),
      tokenCount(4000, 1000, 1000),
      toolItem('childA', 'a-t1'),
      toolItem('childA', 'a-t2'),
      agentSpawn('childA', 'a-a1'),
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'a1' } },
      skillInjection('a1', 'beta'),
    ])

    // Grandchild under childA: 1000 uncached + 500 output = 1500 tokens, 1 tool, 0 agents, 1 skill.
    await write('rollout-grandchild.jsonl', [
      sessionMeta('grandchild', '/repo/grand', 'childA', '/root/childA/grand'),
      settings('grandchild', 'gpt-6-luna', 'medium', '/repo/grand'),
      tokenCount(1000, 0, 500),
      toolItem('grandchild', 'g-t1'),
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'g1' } },
      skillInjection('g1', 'gamma'),
    ])

    // Paginated forked childB: skips inherited parent prefix (ordinals 1..2), counts own 2000 tokens + 1 tool.
    await write('rollout-childB.jsonl', [
      { ...sessionMeta('childB', '/repo', 'root', '/root/childB', { history_mode: 'paginated', subagent_history_start_ordinal: 3 }), ordinal: 0 },
      { ...sessionMeta('root', '/repo'), ordinal: 1 },
      { ...tokenCount(99000, 0, 1000), ordinal: 2 },
      { ...tokenCount(1500, 0, 500), ordinal: 3 },
      { ...toolItem('childB', 'b-t1'), ordinal: 4 },
    ])

    // Non-paginated mixed child: hits foreign session_meta, must be excluded from folding.
    await write('rollout-mixed.jsonl', [
      sessionMeta('mixed', '/repo', 'root', '/root/mixed'),
      sessionMeta('root', '/repo'),
      tokenCount(50000, 0, 0),
    ])

    // Corrupt child: valid session_meta + tokens followed by mid-chunk corrupt JSON and trailing records;
    // must be excluded on first poll, unchanged-size retries, and later appends.
    const corruptFile = join(sessions, 'rollout-corrupt.jsonl')
    await writeFile(
      corruptFile,
      jsonl([sessionMeta('corrupt', '/repo', 'root', '/root/corrupt'), tokenCount(700, 0, 0)])
        + '{broken\n'
        + jsonl([tokenCount(9999, 0, 0)]),
    )

    // Replaced child: starts valid, later shrinks and regrows, must be excluded once replaced.
    const replacedFile = join(sessions, 'rollout-replaced.jsonl')
    await write('rollout-replaced.jsonl', [
      sessionMeta('replaced', '/repo', 'root', '/root/replaced'),
      tokenCount(1000, 0, 0),
    ])

    // Foreign root and its child: must be excluded from root's descendants.
    await write('rollout-foreign.jsonl', [
      sessionMeta('foreignRoot', '/other'),
      tokenCount(77000, 0, 0),
    ])
    await write('rollout-foreign-child.jsonl', [
      sessionMeta('foreignChild', '/other', 'foreignRoot', '/root/foreign'),
      tokenCount(88000, 0, 0),
    ])

    const views = new Views(dir, 'root', join(sessions, 'rollout-root.jsonl'))
    await views.refresh()
    // Unreadable/missing child registered in known views: skipped without disturbing active view.
    views.known.set('missing', { thread: 'missing', parent: 'root', path: '/root/missing', file: join(sessions, 'missing.jsonl'), cwd: '/repo' })

    const defaultLookups: string[] = []
    const modelDefault = async (model: string) => { defaultLookups.push(model); return 'high' }
    const readers = new Map<string, RolloutReader>()
    const getReader = (view: View) => {
      let reader = readers.get(view.thread)
      if (!reader) {
        reader = new RolloutReader(view.file, view.thread, view.cwd, dir, modelDefault)
        readers.set(view.thread, reader)
      }
      return reader
    }

    const rootView = views.known.get('root')!
    const rootReader = getReader(rootView)
    await rootReader.poll(true)
    const rootExtra = await foldDescendantCounts(views.descendants('root'), getReader)
    // childA (4000,2,1,1) + grandchild (1500,1,0,1) + childB (2000,1,0,0) + replaced (1000,0,0,0)
    assert.deepEqual(rootExtra, { tokens: 8500, tools: 4, agents: 1, skills: 2 })
    assert.deepEqual(defaultLookups, ['gpt-6.1-sol'], 'background descendant polls must not call modelDefault')

    const opts = resolveCodexOptions({ session: false, repo: false, branch: false, status: false, includeSubagents: true })
    const rootLine = codexLine(rootReader.collector, opts, theme)
    // Root (2500, 1, 2, 1) + extra (8500, 4, 1, 2) = (11000, 5, 3, 3), keeping root cache% (80%) and model (sol:high)
    const renderedRoot = await rootLine(500, rootExtra)
    assert.match(renderedRoot, /sol:high/)
    assert.match(renderedRoot, /token:11\.0k\(80%\)/)
    assert.match(renderedRoot, /🔧5 🤖3 ⚡3/)

    // Omitting extraCounts renders root self-only without mutating counts.
    const selfRoot = await rootLine(500)
    assert.match(selfRoot, /token:2\.5k\(80%\)/)
    assert.match(selfRoot, /🔧1 🤖2 ⚡1/)

    // Replace + regrow 'replaced' and append clean lines to 'mixed' and 'corrupt': none may fold on next ticks.
    await writeFile(replacedFile, '')
    await foldDescendantCounts(views.descendants('root'), getReader)
    await writeFile(replacedFile, jsonl([sessionMeta('replaced', '/repo', 'root', '/root/replaced'), tokenCount(9000, 0, 0), tokenCount(9000, 0, 0)]))
    await appendFile(join(sessions, 'rollout-mixed.jsonl'), jsonl([tokenCount(60000, 0, 0)]))
    // First re-check before appending to corruptFile (unchanged file size): corrupt child must still be excluded.
    const afterUnchangedCorrupt = await foldDescendantCounts(views.descendants('root'), getReader)
    assert.deepEqual(afterUnchangedCorrupt, { tokens: 7500, tools: 4, agents: 1, skills: 2 })
    // Appending valid records to corruptFile must still keep it excluded.
    await appendFile(corruptFile, jsonl([tokenCount(12000, 0, 0)]))
    const afterFaults = await foldDescendantCounts(views.descendants('root'), getReader)
    // Now only childA + grandchild + childB = (7500, 4, 1, 2)
    assert.deepEqual(afterFaults, { tokens: 7500, tools: 4, agents: 1, skills: 2 })

    // Promoting childA to active view resolves its modelDefault on unchanged file size and folds only grandchild.
    const childAView = views.known.get('childA')!
    const childAReader = getReader(childAView)
    await childAReader.poll(true)
    assert.equal(defaultLookups.length, 2)
    assert.equal(childAReader.collector.snapshot()!.session.defaultEffort, 'high')
    const childAExtra = await foldDescendantCounts(views.descendants('childA'), getReader)
    assert.deepEqual(childAExtra, { tokens: 1500, tools: 1, agents: 0, skills: 1 })
    const childALine = codexLine(childAReader.collector, opts, theme)
    // childA (4000, 2, 1, 1) + grandchild (1500, 1, 0, 1) = (5500, 3, 1, 2), cache% from childA (1000/4000 = 25%)
    const renderedChildA = await childALine(500, childAExtra)
    assert.match(renderedChildA, /sol:low/)
    assert.match(renderedChildA, /token:5\.5k\(25%\)/)
    assert.match(renderedChildA, /🔧3 🤖1 ⚡2/)

    // Leaf grandchild view has no descendants -> extraCounts is undefined -> self-only.
    const grandView = views.known.get('grandchild')!
    const grandReader = getReader(grandView)
    await grandReader.poll(true)
    const grandExtra = await foldDescendantCounts(views.descendants('grandchild'), getReader)
    assert.equal(grandExtra, undefined)
    const grandLine = codexLine(grandReader.collector, opts, theme)
    const renderedGrand = await grandLine(500, grandExtra)
    assert.match(renderedGrand, /luna:medium/)
    assert.match(renderedGrand, /token:1\.5k\(0%\)/)
    assert.match(renderedGrand, /🔧1/)
    assert.match(renderedGrand, /⚡1/)
    assert.doesNotMatch(renderedGrand, /🤖/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('Codex descendant folding survives .jsonl.zst compression on fresh discovery, live transition, paginated children and folding-off', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-codex-zst-subagents-'))
  const sessions = join(dir, 'sessions')
  await mkdir(sessions)
  const origZstd = zlib.createZstdDecompress
  let decompressCalls = 0
  const spy = t.mock.method(zlib, 'createZstdDecompress', (...args: Parameters<typeof origZstd>) => {
    decompressCalls++
    return Reflect.apply(origZstd, zlib, args)
  })
  syncBuiltinESMExports()
  try {
    const parentFile = join(sessions, 'rollout-parent.jsonl')
    const childPlain = join(sessions, 'rollout-child.jsonl')
    const childZst = join(sessions, 'rollout-child.jsonl.zst')
    const parentBytes = Buffer.from(jsonl([
      sessionMeta('parent', '/repo'),
      settings('parent', 'gpt-6.1-sol', 'high', '/repo'),
      tokenCount(2000, 0, 0),
    ]))
    const childBytes = Buffer.from(jsonl([
      sessionMeta('child', '/repo', 'parent', '/root/child'),
      tokenCount(7000, 0, 0),
    ]))
    await writeFile(parentFile, parentBytes)
    await writeFile(childPlain, childBytes)

    // 1. Live worker starts with plain child -> 9,000 tokens.
    const views = new Views(dir, 'parent', parentFile)
    const replacedThreads: string[] = []
    const readers = new RolloutReaderCache(dir, undefined, id => replacedThreads.push(id))
    const getReader = (v: View) => readers.get(v)
    await views.refresh(true)
    const rootReader = getReader(views.known.get('parent')!)
    await rootReader.poll(false)
    let extra = await foldDescendantCounts(views.descendants('parent'), getReader)
    assert.equal(rootReader.collector.snapshot()!.session.counts.tokens + (extra?.tokens ?? 0), 9000)

    // 2. Transient overlap (both .jsonl and .jsonl.zst exist): counts logical child once -> still 9,000.
    await writeFile(childZst, zlib.zstdCompressSync(childBytes))
    await views.refresh(true)
    extra = await foldDescendantCounts(views.descendants('parent'), getReader)
    assert.equal(views.descendants('parent').length, 1)
    assert.equal(rootReader.collector.snapshot()!.session.counts.tokens + (extra?.tokens ?? 0), 9000)
    assert.deepEqual(replacedThreads, [])

    // 3. Plain child removed -> live worker transitions reader to .jsonl.zst -> still 9,000, cached on next tick.
    await rm(childPlain)
    await views.refresh(true)
    const callsBeforeLiveFold = decompressCalls
    extra = await foldDescendantCounts(views.descendants('parent'), getReader)
    assert.deepEqual(replacedThreads, ['child'])
    assert.equal(views.descendants('parent').length, 1)
    assert.equal(rootReader.collector.snapshot()!.session.counts.tokens + (extra?.tokens ?? 0), 9000)
    assert.equal(decompressCalls, callsBeforeLiveFold + 1)

    // Next tick on unchanged compressed child does zero decompression.
    await views.refresh(true)
    extra = await foldDescendantCounts(views.descendants('parent'), getReader)
    assert.equal(rootReader.collector.snapshot()!.session.counts.tokens + (extra?.tokens ?? 0), 9000)
    assert.equal(decompressCalls, callsBeforeLiveFold + 1)

    // 4. Fresh discovery with compressed child + paginated compressed child + ambiguous/corrupt compressed children.
    const paginatedZst = join(sessions, 'rollout-paginated.jsonl.zst')
    await writeFile(paginatedZst, zlib.zstdCompressSync(Buffer.from(jsonl([
      { ...sessionMeta('paginated', '/repo', 'parent', '/root/paginated', { history_mode: 'paginated', subagent_history_start_ordinal: 3 }), ordinal: 0 },
      { ...sessionMeta('parent', '/repo'), ordinal: 1 },
      { ...tokenCount(50000, 0, 0), ordinal: 2 },
      { ...tokenCount(1000, 0, 0), ordinal: 3 },
    ]))))
    await writeFile(join(sessions, 'rollout-corrupt.jsonl.zst'), Buffer.from('not zstd\n'))
    await writeFile(join(sessions, 'rollout-mixed.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(jsonl([
      sessionMeta('mixedZst', '/repo', 'parent', '/root/mixedZst'),
      sessionMeta('parent', '/repo'),
      tokenCount(9000, 0, 0),
    ]))))
    await writeFile(join(sessions, 'rollout-amb-a.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(jsonl([
      sessionMeta('amb', '/repo', 'parent', '/root/amb'), tokenCount(3333, 0, 0),
    ]))))
    await writeFile(join(sessions, 'rollout-amb-b.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(jsonl([
      sessionMeta('amb', '/repo', 'parent', '/root/amb'), tokenCount(4444, 0, 0),
    ]))))

    const freshViews = new Views(dir, 'parent', parentFile)
    const freshReaders = new RolloutReaderCache(dir)
    await freshViews.refresh(true)
    const freshRoot = freshReaders.get(freshViews.known.get('parent')!)
    await freshRoot.poll(false)
    const freshExtra = await foldDescendantCounts(freshViews.descendants('parent'), v => freshReaders.get(v))
    // parent (2000) + child (7000) + paginated (1000) = 10000; corrupt, mixed and ambiguous skipped.
    assert.equal(freshRoot.collector.snapshot()!.session.counts.tokens + (freshExtra?.tokens ?? 0), 10000)
    // Second poll drains mixedZst's buffered records for direct viewing while keeping it ineligible for ancestor totals.
    const freshExtra2 = await foldDescendantCounts(freshViews.descendants('parent'), v => freshReaders.get(v))
    assert.equal(freshRoot.collector.snapshot()!.session.counts.tokens + (freshExtra2?.tokens ?? 0), 10000)
    const mixedChildReader = freshReaders.get(freshViews.known.get('mixedZst')!)
    assert.equal(mixedChildReader.attributable, false)
    assert.equal(mixedChildReader.collector.snapshot()!.session.counts.tokens, 9000)

    // 5. With folding off (refresh(false), no foldDescendantCounts): parent stays 2,000 with zero decompressions.
    const callsBeforeOff = decompressCalls
    const offViews = new Views(dir, 'parent', parentFile)
    const offReaders = new RolloutReaderCache(dir)
    await offViews.refresh(false)
    const offRoot = offReaders.get(offViews.known.get('parent')!)
    await offRoot.poll(false)
    assert.equal(offRoot.collector.snapshot()!.session.counts.tokens, 2000)
    assert.equal(offViews.descendants('parent').length, 0)
    assert.equal(decompressCalls, callsBeforeOff, 'folding off must not decompress background children')
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Codex descendant folding recovers compacted child tokens from thread_token_usage across plain and zstd paginated forks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-codex-compact-subagents-'))
  const sessions = join(dir, 'sessions')
  await mkdir(sessions)
  try {
    const parentFile = join(sessions, 'rollout-parent.jsonl')
    await writeFile(parentFile, jsonl([
      sessionMeta('parent', '/repo'),
      settings('parent', 'gpt-6.1-sol', 'high', '/repo'),
      tokenCount(10_000, 8_000, 500), // 2,500 tokens, 80% cache hit, context 0%
    ]))

    const paginatedCompacted = (id: string, path: string, compInput: number, compOut: number, lagInput: number, lagOut: number) => [
      { ...sessionMeta(id, '/repo', 'parent', path, { history_mode: 'paginated', subagent_history_start_ordinal: 2 }), ordinal: 0 },
      { type: 'token_usage_record', ordinal: 1, payload: {
        thread_id: id,
        thread_token_usage: { input_tokens: 99_000, cached_input_tokens: 0, output_tokens: 1_000 },
      } },
      { type: 'token_usage_record', ordinal: 2, payload: {
        thread_id: id,
        usage: { input_tokens: 4_000, cached_input_tokens: 0, output_tokens: 200 },
        thread_token_usage: { input_tokens: compInput, cached_input_tokens: 1_000, output_tokens: compOut },
      } },
      { type: 'compacted', ordinal: 3, payload: {} },
      { ...tokenCount(lagInput, 1_000, lagOut, 200_000), ordinal: 4 },
    ]

    // Plain paginated child: thread_token_usage = (7,000 - 1,000) + 500 = 6,500 vs lagging token_count = 2,100.
    await writeFile(
      join(sessions, 'rollout-child-plain.jsonl'),
      jsonl(paginatedCompacted('child-plain', '/root/plain', 7_000, 500, 3_000, 100)),
    )
    // Compressed paginated child: thread_token_usage = (5,000 - 1,000) + 300 = 4,300 vs lagging token_count = 1,600.
    await writeFile(
      join(sessions, 'rollout-child-zst.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from(jsonl(paginatedCompacted('child-zst', '/root/zst', 5_000, 300, 2_500, 100)))),
    )
    // Pre-historyStart guard child: skipped ordinal 1 token_usage_record (99k) + post-historyStart token_count only (2,000).
    await writeFile(
      join(sessions, 'rollout-child-preguard.jsonl'),
      jsonl([
        { ...sessionMeta('child-preguard', '/repo', 'parent', '/root/preguard', { history_mode: 'paginated', subagent_history_start_ordinal: 2 }), ordinal: 0 },
        { type: 'token_usage_record', ordinal: 1, payload: {
          thread_id: 'child-preguard',
          thread_token_usage: { input_tokens: 99_000, cached_input_tokens: 0, output_tokens: 1_000 },
        } },
        { ...tokenCount(2_000, 500, 500, 200_000), ordinal: 2 },
      ]),
    )

    const views = new Views(dir, 'parent', parentFile)
    const readers = new RolloutReaderCache(dir)
    await views.refresh(true)
    const rootReader = readers.get(views.known.get('parent')!)
    await rootReader.poll(true)

    const extra = await foldDescendantCounts(views.descendants('parent'), v => readers.get(v))
    assert.deepEqual(extra, { tokens: 12_800, tools: 0, agents: 0, skills: 0 })

    const opts = resolveCodexOptions({ session: false, repo: false, branch: false, status: false, includeSubagents: true })
    const rendered = await codexLine(rootReader.collector, opts, theme)(500, extra)
    assert.match(rendered, /token:15\.3k\(80%\)/)
    assert.match(rendered, /ctx:0%/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('foldDescendantCounts folds guardian tokens only and skips guardian decompression when tokens are disabled', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-codex-guardians-'))
  const sessions = join(dir, 'sessions')
  await mkdir(sessions)
  const origZstd = zlib.createZstdDecompress
  let decompressCalls = 0
  const spy = t.mock.method(zlib, 'createZstdDecompress', (...args: Parameters<typeof origZstd>) => {
    decompressCalls++
    return Reflect.apply(origZstd, zlib, args)
  })
  syncBuiltinESMExports()
  try {
    const parentFile = join(sessions, 'rollout-parent.jsonl')
    await writeFile(parentFile, jsonl([
      sessionMeta('parent', '/repo'),
      settings('parent', 'gpt-6.1-sol', 'high', '/repo'),
      tokenCount(2_500, 0, 0),
      toolItem('parent', 'p-t1'),
      agentSpawn('parent', 'p-a1'),
    ]))
    await writeFile(join(sessions, 'rollout-child.jsonl'), jsonl([
      sessionMeta('child', '/repo', 'parent', '/root/child'),
      tokenCount(4_000, 0, 0),
      toolItem('child', 'c-t1'),
      toolItem('child', 'c-t2'),
      agentSpawn('child', 'c-a1'),
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'c1' } },
      skillInjection('c1', 'beta'),
    ]))
    // Root guardian (plain): 5000 tokens + 2 tools + 1 skill — only tokens may fold.
    await writeFile(join(sessions, 'rollout-g-root.jsonl'), jsonl([
      {
        type: 'session_meta',
        payload: {
          id: 'g-root', cwd: '/repo', timestamp: '2026-12-04T01:00:00Z',
          source: { subagent: { other: 'guardian' } }, parent_thread_id: 'parent', thread_source: 'guardian_review',
        },
      },
      tokenCount(5_000, 0, 0),
      toolItem('g-root', 'gr-t1'),
      toolItem('g-root', 'gr-t2'),
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'gr1' } },
      skillInjection('gr1', 'guard-skill'),
    ]))
    // Child guardian (.jsonl.zst, paginated): skips pre-historyStart, counts 3000 tokens, zeroes 1 tool.
    await writeFile(join(sessions, 'rollout-g-child.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(jsonl([
      {
        ordinal: 0, type: 'session_meta',
        payload: {
          id: 'g-child', cwd: '/repo', timestamp: '2026-12-04T01:00:00Z',
          source: { subagent: { other: 'guardian' } }, parent_thread_id: 'child',
          history_mode: 'paginated', subagent_history_start_ordinal: 2,
        },
      },
      { ...tokenCount(80_000, 0, 0), ordinal: 1 },
      { ...tokenCount(3_000, 0, 0), ordinal: 2 },
      { ...toolItem('g-child', 'gc-t1'), ordinal: 3 },
    ]))))
    // Foreign guardian & corrupt guardian: both must be ignored.
    await writeFile(join(sessions, 'rollout-g-foreign.jsonl'), jsonl([
      {
        type: 'session_meta',
        payload: { id: 'g-foreign', cwd: '/other', source: { subagent: { other: 'guardian' } }, parent_thread_id: 'other' },
      },
      tokenCount(9_000, 0, 0),
    ]))
    await writeFile(join(sessions, 'rollout-g-corrupt.jsonl'), jsonl([
      {
        type: 'session_meta',
        payload: { id: 'g-corrupt', cwd: '/repo', source: { subagent: { other: 'guardian' } }, parent_thread_id: 'parent' },
      },
    ]) + '{broken\n')

    const views = new Views(dir, 'parent', parentFile)
    const readers = new RolloutReaderCache(dir)
    await views.refresh(true)
    const callsAfterRefresh = decompressCalls
    assert.equal(callsAfterRefresh, 1, 'positive control: refresh(true) inspects compressed guardian header once')
    const rootReader = readers.get(views.known.get('parent')!)
    await rootReader.poll(true)

    const rootExtra = await foldDescendantCounts(views.descendants('parent'), v => readers.get(v), views.guardiansFor('parent'))
    assert.deepEqual(rootExtra, { tokens: 12_000, tools: 2, agents: 1, skills: 1 })
    assert.equal(decompressCalls, callsAfterRefresh + 1, 'positive control: folding guardians decompresses g-child once')

    const opts = resolveCodexOptions({ session: false, repo: false, branch: false, status: false, includeSubagents: true })
    const rendered = await codexLine(rootReader.collector, opts, theme)(500, rootExtra)
    assert.match(rendered, /token:14\.5k\(0%\)/)
    assert.match(rendered, /🔧3 🤖2 ⚡1/)

    // Child subtree folds only its own child guardian's tokens.
    const childExtra = await foldDescendantCounts(views.descendants('child'), v => readers.get(v), views.guardiansFor('child'))
    assert.deepEqual(childExtra, { tokens: 3_000, tools: 0, agents: 0, skills: 0 })

    // When tokens are disabled (only callCounts enabled -> no guardians passed), compressed guardians are not polled/decompressed during fold.
    const noTokReaders = new RolloutReaderCache(dir)
    const callsBeforeNoTok = decompressCalls
    const noTokExtra = await foldDescendantCounts(views.descendants('parent'), v => noTokReaders.get(v))
    assert.deepEqual(noTokExtra, { tokens: 4_000, tools: 2, agents: 1, skills: 1 })
    assert.equal(decompressCalls, callsBeforeNoTok)
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
    await rm(dir, { recursive: true, force: true })
  }
})

test('live rollout rotation via Views and RolloutReaderCache preserves counts, updates readers, and skips compressed replayed prefixes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-codex-live-rotation-'))
  const sessions = join(dir, 'sessions')
  await mkdir(sessions)
  const origZstd = zlib.createZstdDecompress
  let decompressCalls = 0
  const spy = t.mock.method(zlib, 'createZstdDecompress', (...args: Parameters<typeof origZstd>) => {
    decompressCalls++
    return Reflect.apply(origZstd, zlib, args)
  })
  syncBuiltinESMExports()
  try {
    const parentId = '019a0000-0000-7000-8000-000000000101'
    const childId = '019a0000-0000-7000-8000-000000000102'
    const pU = '019a0000-0001-7000-8000-000000000103'
    const cU = '019a0000-0002-7000-8000-000000000104'
    const f0 = join(sessions, `rollout-2026-12-04T01-00-00-${parentId}.jsonl`)
    const f1 = join(sessions, `rollout-2026-12-04T02-00-00-${parentId}_${pU}.jsonl`)
    const f0Zst = `${f0}.zst`
    const c0 = join(sessions, `rollout-2026-12-04T01-00-00-${childId}.jsonl`)
    const c1 = join(sessions, `rollout-2026-12-04T02-00-00-${childId}_${cU}.jsonl`)

    await writeFile(f0, jsonl([
      { ordinal: 0, type: 'session_meta', timestamp: '2026-12-04T01:00:00Z', payload: { id: parentId, cwd: '/repo', timestamp: '2026-12-04T01:00:00Z', model_provider: 'openai', source: 'cli' } },
      { ordinal: 1, ...settings(parentId, 'gpt-6.1-sol', 'high', '/repo') },
      { ordinal: 2, ...tokenCount(2_500, 0, 0) },
      { ordinal: 3, ...toolItem(parentId, 'p-t1') },
      { ordinal: 4, type: 'event_msg', payload: { type: 'task_started', turn_id: 'pt1' } },
      { ordinal: 5, ...skillInjection('pt1', 'alpha') },
    ]))
    await writeFile(c0, jsonl([
      { ordinal: 0, type: 'session_meta', timestamp: '2026-12-04T01:00:00Z', payload: { id: childId, cwd: '/repo', timestamp: '2026-12-04T01:00:00Z', model_provider: 'openai', source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_path: '/root/child' } } } } },
      { ordinal: 1, ...tokenCount(1_000, 0, 0) },
    ]))

    const replaced: string[] = []
    const views = new Views(dir, parentId, f0)
    const readers = new RolloutReaderCache(dir, undefined, id => replaced.push(id))
    const getReader = (v: View) => readers.get(v)

    await views.refresh(true)
    await getReader(views.known.get(parentId)!).poll(false)
    let extra = await foldDescendantCounts(views.descendants(parentId), getReader)
    assert.deepEqual(extra, { tokens: 1_000, tools: 0, agents: 0, skills: 0 })

    // Append reverted turn to F0 and create rotated F1 before any Turn 3 usage arrives.
    await appendFile(f0, jsonl([
      { ordinal: 6, ...tokenCount(50_000, 0, 0) },
      { ordinal: 7, ...toolItem(parentId, 'p-reverted') },
    ]))
    await writeFile(f1, jsonl([
      { ordinal: 6, type: 'session_meta', timestamp: '2026-12-04T02:00:00Z', payload: { id: parentId, cwd: '/repo', timestamp: '2026-12-04T02:00:00Z', model_provider: 'openai', source: 'cli', history_base: { thread_id: parentId, end_ordinal_exclusive: 6 } } },
    ]))
    await views.refresh(true)
    const rotatedRoot = getReader(views.known.get(parentId)!)
    assert.deepEqual(replaced, [parentId])
    await rotatedRoot.poll(false)
    assert.equal(rotatedRoot.prefixesReady, true)
    assert.equal(rotatedRoot.collector.snapshot()!.session.startedAt, Date.parse('2026-12-04T01:00:00Z'))
    assert.deepEqual(rotatedRoot.collector.snapshot()!.session.counts, { tokens: 2_500, tools: 1, agents: 0, skills: 1 })

    // Compressing already-replayed prefix F0 must NOT replace the reader or decompress F0.zst on next poll.
    await writeFile(f0Zst, zlib.zstdCompressSync(await readFile(f0)))
    await rm(f0)
    await appendFile(f1, jsonl([
      { ordinal: 7, type: 'token_usage_record', payload: { thread_id: parentId, thread_token_usage: { input_tokens: 4_000, cached_input_tokens: 0, output_tokens: 200 } } },
    ]))
    await views.refresh(true)
    const callsAfterViews = decompressCalls
    assert.equal(getReader(views.known.get(parentId)!), rotatedRoot)
    await rotatedRoot.poll(false)
    assert.equal(decompressCalls, callsAfterViews, 'already-replayed compressed prefix must not be re-decompressed')
    assert.equal(rotatedRoot.collector.snapshot()!.session.counts.tokens, 4_200)

    // Removing the already-replayed prefix F0.zst altogether keeps the live reader intact (retaining F0 startedAt/tools/skills).
    await rm(f0Zst)
    await views.refresh(true)
    assert.equal(views.known.get(parentId)?.prefixes, undefined)
    assert.equal(getReader(views.known.get(parentId)!), rotatedRoot)
    assert.deepEqual(replaced, [parentId])
    assert.equal(rotatedRoot.collector.snapshot()!.session.startedAt, Date.parse('2026-12-04T01:00:00Z'))
    assert.deepEqual(rotatedRoot.collector.snapshot()!.session.counts, { tokens: 4_200, tools: 1, agents: 0, skills: 1 })

    // Starting on F1 with refresh(false) when compressed prefix F0.zst exists:
    // preserves the displayed root's compressed base (without opening unrelated compressed children),
    // reuses the replayed prefix when folding is enabled later, and resolves a selected child's
    // compressed base only once that child is displayed.
    const lateDir = join(dir, 'late')
    const lateSessions = join(lateDir, 'sessions')
    await mkdir(lateSessions, { recursive: true })
    const l0 = join(lateSessions, `rollout-2026-12-04T01-00-00-${parentId}.jsonl`)
    const l0Zst = `${l0}.zst`
    const l1 = join(lateSessions, `rollout-2026-12-04T02-00-00-${parentId}_${pU}.jsonl`)
    const lChildId = '019a0000-0000-7000-8000-000000000030'
    const lChildU = '019a0000-0006-7000-8000-000000000031'
    const lC0Zst = join(lateSessions, `rollout-2026-12-04T01-10-00-${lChildId}.jsonl.zst`)
    const lC1 = join(lateSessions, `rollout-2026-12-04T02-10-00-${lChildId}_${lChildU}.jsonl`)
    const lOtherChildZst = join(lateSessions, `rollout-2026-12-04T01-20-00-019a0000-0000-7000-8000-000000000040.jsonl.zst`)
    await writeFile(l0Zst, zlib.zstdCompressSync(Buffer.from(jsonl([
      { ordinal: 0, type: 'session_meta', timestamp: '2026-12-04T01:00:00Z', payload: { id: parentId, cwd: '/repo', timestamp: '2026-12-04T01:00:00Z', model_provider: 'openai', source: 'cli' } },
      { ordinal: 1, ...toolItem(parentId, 'l-t1') },
      { ordinal: 2, ...tokenCount(2_500, 0, 0) },
    ]))))
    await writeFile(l1, jsonl([
      { ordinal: 3, type: 'session_meta', timestamp: '2026-12-04T02:00:00Z', payload: { id: parentId, cwd: '/repo', timestamp: '2026-12-04T02:00:00Z', model_provider: 'openai', source: 'cli', history_base: { thread_id: parentId, end_ordinal_exclusive: 3 } } },
    ]))
    await writeFile(lC0Zst, zlib.zstdCompressSync(Buffer.from(jsonl([
      { ordinal: 0, type: 'session_meta', timestamp: '2026-12-04T01:10:00Z', payload: { id: lChildId, cwd: '/repo', timestamp: '2026-12-04T01:10:00Z', model_provider: 'openai', source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_path: '/root/late-child' } } } } },
      { ordinal: 1, ...toolItem(lChildId, 'lc-t1') },
      { ordinal: 2, ...tokenCount(1_200, 0, 0) },
    ]))))
    await writeFile(lC1, jsonl([
      { ordinal: 3, type: 'session_meta', timestamp: '2026-12-04T02:10:00Z', payload: { id: lChildId, cwd: '/repo', timestamp: '2026-12-04T02:10:00Z', model_provider: 'openai', source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_path: '/root/late-child' } } }, history_base: { thread_id: lChildId, end_ordinal_exclusive: 3 } } },
    ]))
    await writeFile(lOtherChildZst, zlib.zstdCompressSync(Buffer.from(jsonl([
      { ordinal: 0, type: 'session_meta', timestamp: '2026-12-04T01:20:00Z', payload: { id: '019a0000-0000-7000-8000-000000000040', cwd: '/repo', timestamp: '2026-12-04T01:20:00Z', model_provider: 'openai', source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_path: '/root/late-other' } } } } },
      { ordinal: 1, ...tokenCount(900, 0, 0) },
    ]))))
    const lateReplaced: string[] = []
    const lateViews = new Views(lateDir, parentId, l1)
    const lateReaders = new RolloutReaderCache(lateDir, undefined, id => lateReplaced.push(id))
    const callsBeforeLate = decompressCalls
    await lateViews.refresh(false)
    assert.deepEqual(lateViews.known.get(parentId)?.prefixes, [{ file: l0Zst, endOrdinalExclusive: 3 }])
    assert.equal(decompressCalls, callsBeforeLate + 1, 'refresh(false) must decompress only the displayed root compressed base')
    const lateInitial = lateReaders.get(lateViews.known.get(parentId)!)
    await lateInitial.poll(false)
    assert.equal(decompressCalls, callsBeforeLate + 2)
    assert.equal(lateInitial.collector.snapshot()!.session.startedAt, Date.parse('2026-12-04T01:00:00Z'))
    assert.deepEqual(lateInitial.collector.snapshot()!.session.counts, { tokens: 2_500, tools: 1, agents: 0, skills: 0 })

    // Non-displayed child keeps unresolved history_base until selected, and unrelated compressed child stays unopened.
    assert.equal(lateViews.hasUnresolvedHistory(lChildId), true)
    const lateChildInitial = lateReaders.get(lateViews.known.get(lChildId)!)
    await lateChildInitial.poll(false)
    assert.equal(lateChildInitial.collector.snapshot()!.session.counts.tokens, 0)
    await lateViews.refresh(false, false, lChildId)
    assert.equal(lateViews.hasUnresolvedHistory(lChildId), false)
    assert.deepEqual(lateViews.known.get(lChildId)?.prefixes, [{ file: lC0Zst, endOrdinalExclusive: 3 }])
    assert.equal(decompressCalls, callsBeforeLate + 3, 'selecting child decompresses only that child compressed base header')
    const lateChildReloaded = lateReaders.get(lateViews.known.get(lChildId)!)
    assert.notEqual(lateChildReloaded, lateChildInitial)
    assert.deepEqual(lateReplaced, [lChildId])
    await lateChildReloaded.poll(false)
    assert.equal(lateChildReloaded.collector.snapshot()!.session.startedAt, Date.parse('2026-12-04T01:10:00Z'))
    assert.deepEqual(lateChildReloaded.collector.snapshot()!.session.counts, { tokens: 1_200, tools: 1, agents: 0, skills: 0 })

    // Enabling folding afterward reuses the already-replayed root and selected-child readers without re-decompressing their bases.
    await lateViews.refresh(true)
    assert.equal(lateReaders.get(lateViews.known.get(parentId)!), lateInitial)
    assert.equal(lateReaders.get(lateViews.known.get(lChildId)!), lateChildReloaded)
    assert.deepEqual(lateReplaced, [lChildId])
    assert.equal(lateViews.known.has('019a0000-0000-7000-8000-000000000040'), true)

    // Compressing an UNPOLLED plain prefix (!prefixesReady) before first poll must reload the reader onto .jsonl.zst.
    const unreadyDir = join(dir, 'unready')
    const unreadySessions = join(unreadyDir, 'sessions')
    await mkdir(unreadySessions, { recursive: true })
    const u0 = join(unreadySessions, `rollout-2026-12-04T01-00-00-${parentId}.jsonl`)
    const u0Zst = `${u0}.zst`
    const u1 = join(unreadySessions, `rollout-2026-12-04T02-00-00-${parentId}_${pU}.jsonl`)
    await writeFile(u0, jsonl([
      { ordinal: 0, type: 'session_meta', timestamp: '2026-12-04T01:00:00Z', payload: { id: parentId, cwd: '/repo', timestamp: '2026-12-04T01:00:00Z', model_provider: 'openai', source: 'cli' } },
      { ordinal: 1, ...toolItem(parentId, 'u-t1') },
      { ordinal: 2, ...tokenCount(2_500, 0, 0) },
    ]))
    await writeFile(u1, jsonl([
      { ordinal: 3, type: 'session_meta', timestamp: '2026-12-04T02:00:00Z', payload: { id: parentId, cwd: '/repo', timestamp: '2026-12-04T02:00:00Z', model_provider: 'openai', source: 'cli', history_base: { thread_id: parentId, end_ordinal_exclusive: 3 } } },
    ]))
    const unreadyReplaced: string[] = []
    const unreadyViews = new Views(unreadyDir, parentId, u1)
    const unreadyReaders = new RolloutReaderCache(unreadyDir, undefined, id => unreadyReplaced.push(id))
    await unreadyViews.refresh(true)
    const uInitial = unreadyReaders.get(unreadyViews.known.get(parentId)!)
    assert.equal(uInitial.prefixesReady, false)
    await writeFile(u0Zst, zlib.zstdCompressSync(await readFile(u0)))
    await rm(u0)
    await unreadyViews.refresh(true)
    const uReloaded = unreadyReaders.get(unreadyViews.known.get(parentId)!)
    assert.notEqual(uReloaded, uInitial)
    assert.deepEqual(unreadyReplaced, [parentId])
    await uReloaded.poll(false)
    assert.equal(uReloaded.prefixesReady, true)
    assert.equal(uReloaded.collector.snapshot()!.session.startedAt, Date.parse('2026-12-04T01:00:00Z'))
    assert.deepEqual(uReloaded.collector.snapshot()!.session.counts, { tokens: 2_500, tools: 1, agents: 0, skills: 0 })

    // Child rotation transitions via onReplace and keeps pre-revert + new counts.
    await writeFile(c1, jsonl([
      { ordinal: 2, type: 'session_meta', timestamp: '2026-12-04T02:00:00Z', payload: { id: childId, cwd: '/repo', timestamp: '2026-12-04T02:00:00Z', model_provider: 'openai', source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_path: '/root/child' } } }, history_base: { thread_id: childId, end_ordinal_exclusive: 2 } } },
      { ordinal: 3, ...toolItem(childId, 'c-t2') },
    ]))
    await views.refresh(true)
    extra = await foldDescendantCounts(views.descendants(parentId), getReader)
    assert.deepEqual(replaced, [parentId, childId])
    assert.deepEqual(extra, { tokens: 1_000, tools: 1, agents: 0, skills: 0 })
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
    await rm(dir, { recursive: true, force: true })
  }
})
