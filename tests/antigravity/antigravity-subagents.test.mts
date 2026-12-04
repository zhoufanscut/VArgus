import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { renderAntigravityStatusLine } from '../../src/cli/antigravity.ts'
import { type AntigravityPayload } from '../../src/hosts/antigravity/collect.ts'
import { cachePath } from '../../src/hosts/antigravity/cache.ts'
import {
  collectAntigravitySubagentCounts,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENT_TRANSCRIPTS,
  SUBAGENT_BUDGET_MS,
} from '../../src/hosts/antigravity/subagents.ts'
import {
  collectDeclaredSkillRoots,
  extractBrainDir,
  normalizePathKey,
  readTranscriptState,
  transcriptSkillContextKey,
} from '../../src/hosts/antigravity/transcript.ts'
import { makeTheme } from '../../src/theme/index.ts'
test('extractBrainDir normalizes posix and win32 paths and rejects escapes or non-standard layouts', () => {
  const id = '589a8157-60c7-4597-99cd-58eacbb2e5d6'

  assert.equal(
    extractBrainDir(`/home/alice/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`, id, 'posix'),
    '/home/alice/.gemini/antigravity-cli/brain',
  )
  assert.equal(
    extractBrainDir(`/brain/${id}/.system_generated/logs/transcript.jsonl`, id, 'posix'),
    '/brain',
  )
  assert.equal(
    extractBrainDir(`/home/alice/x/../.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`, id, 'posix'),
    '/home/alice/.gemini/antigravity-cli/brain',
  )
  // POSIX rejections: relative, wrong parentId, unsafe ID, backslash segment, escape, wrong dir name, non-standard layout.
  assert.equal(extractBrainDir(`brain/${id}/.system_generated/logs/transcript.jsonl`, id, 'posix'), null)
  assert.equal(extractBrainDir(`/home/alice/brain/other/.system_generated/logs/transcript.jsonl`, id, 'posix'), null)
  assert.equal(extractBrainDir(`/home/alice/brain/${id}/.system_generated/logs/transcript.jsonl`, '../other', 'posix'), null)
  assert.equal(extractBrainDir(`/home/alice/x\\brain\\${id}\\.system_generated\\logs\\transcript.jsonl`, id, 'posix'), null)
  assert.equal(extractBrainDir(`/home/alice/brain/${id}/.system_generated/logs/../../other/transcript.jsonl`, id, 'posix'), null)
  assert.equal(extractBrainDir(`/home/alice/notbrain/${id}/.system_generated/logs/transcript.jsonl`, id, 'posix'), null)
  assert.equal(extractBrainDir(`/home/alice/brain/${id}/transcript.jsonl`, id, 'posix'), null)

  // Windows drive, forward-slash, root brain, and UNC paths.
  assert.equal(
    extractBrainDir(`C:\\Users\\alice\\.gemini\\antigravity-cli\\brain\\${id}\\.system_generated\\logs\\transcript.jsonl`, id, 'win32'),
    'C:\\Users\\alice\\.gemini\\antigravity-cli\\brain',
  )
  assert.equal(
    extractBrainDir(`C:/Users/alice/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`, id, 'win32'),
    'C:\\Users\\alice\\.gemini\\antigravity-cli\\brain',
  )
  assert.equal(
    extractBrainDir(`C:\\brain\\${id}\\.system_generated\\logs\\transcript.jsonl`, id, 'win32'),
    'C:\\brain',
  )
  assert.equal(
    extractBrainDir(`\\\\server\\share\\brain\\${id}\\.system_generated\\logs\\transcript.jsonl`, id, 'win32'),
    '\\\\server\\share\\brain',
  )
  // Windows rejections: bogus UNC where `brain` is host, drive-relative, escape, non-brain parent.
  assert.equal(extractBrainDir(`\\\\brain\\${id}\\.system_generated\\logs\\transcript.jsonl`, id, 'win32'), null)
  assert.equal(extractBrainDir(`C:brain\\${id}\\.system_generated\\logs\\transcript.jsonl`, id, 'win32'), null)
  assert.equal(extractBrainDir(`C:\\Users\\alice\\brain\\${id}\\..\\..\\secret.jsonl`, id, 'win32'), null)
  assert.equal(extractBrainDir(`C:\\Users\\alice\\mybrain\\${id}\\.system_generated\\logs\\transcript.jsonl`, id, 'win32'), null)
})


test('Antigravity includeSubagents parses anchored GENERIC spawns, guards against false positives, upgrades v3 caches, and handles rewind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-spawn-parse-'))
  try {
    const cacheDir = join(root, 'cache')
    const home = join(root, 'home')
    const id = 'parent-conv'
    const transcript = join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(join(transcript, '..'), { recursive: true })

    const child1 = '589a8157-60c7-4597-99cd-58eacbb2e5d6'
    const child2 = 'child-two_02'
    const realSpawnContent = [
      'Created At: 2026-11-23T10:44:45+08:00',
      'Completed At: 2026-11-23T10:44:48+08:00',
      'Created At: 2026-11-23T10:44:45+08:00',
      'Completed At: 2026-11-23T10:44:48+08:00',
      'Created the following subagent:',
      JSON.stringify({
        conversationId: child1,
        logAbsoluteUri: `file:///outside/escape/brain/${child1}/.system_generated/logs/transcript.jsonl`,
        workspaceUris: ['file:///tmp/dir{with}/braces\\and\\"quotes"'],
      }, null, 2),
      'The subagent will send you a message when it has completed its task or requires guidance. There is no need to poll for its response. {ignored}',
    ].join('\n')

    const crlfSpawnContent = [
      'Created At: 2026-11-23T10:45:00+08:00',
      'Completed At: 2026-11-23T10:45:01+08:00',
      'Created the following subagent:',
      `{"conversationId":"${child2}"}`,
      'Trailing text',
    ].join('\r\n')

    const firstLine = JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T02:44:40Z' })
    const initialLines = [
      firstLine,
      // Non-spawn batch: read_file echoing a raw spawn block must NOT be captured.
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T02:44:41Z',
        input_tokens: 100,
        output_tokens: 20,
        tool_calls: [{ name: 'read_file', args: { Path: '"notes.txt"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-11-23T02:44:42Z',
        content: 'Created At: 2026-11-23T10:44:42+08:00\nCreated the following subagent:\n{"conversationId":"fake-non-spawn"}\n',
      }),
      // Parallel batch with invoke_subagent + read_file + run_command + traversal ID attempt:
      // read_file/run_command headers keep their echoed spawn text unanchored; traversal ID is rejected; real spawn is extracted.
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T02:44:45Z',
        input_tokens: 200,
        output_tokens: 30,
        tool_calls: [
          { name: 'invoke_subagent', args: { TypeName: '"research"' } },
          { name: 'read_file', args: { Path: '"spoof.txt"' } },
          { name: 'run_command', args: { CommandLine: '"cat spoof.txt"' } },
          { name: 'invoke_subagent', args: { TypeName: '"research"' } },
        ],
      }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        created_at: '2026-11-23T02:44:45Z',
        content: 'Created At: 2026-11-23T10:44:45+08:00\nCompleted At: 2026-11-23T10:44:45+08:00\nShowing lines 1-5 of 5\nCreated the following subagent:\n{"conversationId":"fake-read-file"}\n',
      }),
      JSON.stringify({
        step_index: 5,
        type: 'GENERIC',
        created_at: '2026-11-23T02:44:45Z',
        content: 'Created At: 2026-11-23T10:44:45+08:00\nCommand exited with code 0\n\nCommand output:\nCreated the following subagent:\n{"conversationId":"fake-run-cmd"}\n',
      }),
      JSON.stringify({
        step_index: 6,
        type: 'GENERIC',
        created_at: '2026-11-23T02:44:46Z',
        content: 'Created the following subagent:\n{"conversationId":"../escape"}\n',
      }),
      JSON.stringify({
        step_index: 7,
        type: 'GENERIC',
        created_at: '2026-11-23T02:44:48Z',
        content: realSpawnContent,
      }),
      // Trailing stray GENERIC after pendingTools reached 0 must not be parsed even if it looks like a spawn.
      JSON.stringify({
        step_index: 8,
        type: 'GENERIC',
        created_at: '2026-11-23T02:44:49Z',
        content: 'Created the following subagent:\n{"conversationId":"fake-after-batch"}\n',
      }),
      // Spawn batch interrupted by USER_INPUT / CHECKPOINT before GENERIC arrives must clear batchHasSubagentSpawn.
      JSON.stringify({
        step_index: 9,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T02:44:50Z',
        input_tokens: 50,
        output_tokens: 10,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"' } }],
      }),
      JSON.stringify({ step_index: 10, type: 'USER_INPUT', created_at: '2026-11-23T02:44:51Z' }),
      JSON.stringify({
        step_index: 11,
        type: 'GENERIC',
        created_at: '2026-11-23T02:44:52Z',
        content: 'Created the following subagent:\n{"conversationId":"fake-after-user-input"}\n',
      }),
      JSON.stringify({
        step_index: 12,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T02:44:53Z',
        input_tokens: 50,
        output_tokens: 10,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"' } }],
      }),
      JSON.stringify({ step_index: 13, type: 'CHECKPOINT', created_at: '2026-11-23T02:44:54Z' }),
      JSON.stringify({
        step_index: 14,
        type: 'GENERIC',
        created_at: '2026-11-23T02:44:55Z',
        content: 'Created the following subagent:\n{"conversationId":"fake-after-checkpoint"}\n',
      }),
      // Pending spawn split across incremental reads (PLANNER_RESPONSE now, GENERIC appended next).
      JSON.stringify({
        step_index: 15,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T02:44:58Z',
        input_tokens: 50,
        output_tokens: 10,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"executor"' } }],
      }),
    ].join('\n') + '\n'
    await writeFile(transcript, initialLines)

    const s1 = await readTranscriptState(transcript, cacheDir)
    assert.deepEqual(s1.subagentIds, [child1])

    // Verify incremental resume preserves batchHasSubagentSpawn across reads and dedupes repeated IDs.
    await appendFile(transcript, [
      JSON.stringify({
        step_index: 16,
        type: 'GENERIC',
        created_at: '2026-11-23T02:45:01Z',
        content: crlfSpawnContent,
      }),
      JSON.stringify({
        step_index: 17,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T02:45:02Z',
        input_tokens: 10,
        output_tokens: 5,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"' } }],
      }),
      JSON.stringify({
        step_index: 18,
        type: 'GENERIC',
        created_at: '2026-11-23T02:45:03Z',
        content: realSpawnContent,
      }),
    ].join('\n') + '\n')
    const s2 = await readTranscriptState(transcript, cacheDir)
    assert.deepEqual(s2.subagentIds, [child1, child2])

    // Fast-path cache hit returns the same subagentIds.
    const s2Cached = await readTranscriptState(transcript, cacheDir)
    assert.deepEqual(s2Cached.subagentIds, [child1, child2])

    // Legacy v3/v4 caches (lacking v5+ fields) and v5 caches (older version) trigger full replay and upgrade to v6.
    const cacheFile = cachePath(cacheDir, 'transcript', transcript)
    const v6Cache = JSON.parse(await readFile(cacheFile, 'utf8')) as Record<string, unknown>
    assert.equal(v6Cache.version, 6)
    const v3Cache: Record<string, unknown> = { ...v6Cache, version: 3 }
    delete v3Cache.batchHasSubagentSpawn
    delete v3Cache.subagents
    delete v3Cache.skillContextKey
    await writeFile(cacheFile, JSON.stringify(v3Cache))
    const sUpgradedV3 = await readTranscriptState(transcript, cacheDir)
    assert.deepEqual(sUpgradedV3.subagentIds, [child1, child2])
    assert.equal(JSON.parse(await readFile(cacheFile, 'utf8')).version, 6)

    const v4Cache: Record<string, unknown> = { ...v6Cache, version: 4, subagentIds: [child1] }
    delete v4Cache.subagents
    delete v4Cache.skillContextKey
    await writeFile(cacheFile, JSON.stringify(v4Cache))
    const sUpgradedV4 = await readTranscriptState(transcript, cacheDir)
    assert.deepEqual(sUpgradedV4.subagentIds, [child1, child2])
    assert.equal(JSON.parse(await readFile(cacheFile, 'utf8')).version, 6)

    const v5Cache: Record<string, unknown> = { ...v6Cache, version: 5, counts: { tokens: 1, tools: 99, agents: 0, skills: 0 } }
    await writeFile(cacheFile, JSON.stringify(v5Cache))
    const sUpgradedV5 = await readTranscriptState(transcript, cacheDir)
    assert.deepEqual(sUpgradedV5.subagentIds, [child1, child2])
    assert.equal(sUpgradedV5.counts.tools, 9)
    assert.equal(JSON.parse(await readFile(cacheFile, 'utf8')).version, 6)

    // Poisoned v6 caches with an unsafe subagent ID or non-absolute workspaceDir force full replay instead of trusting cached entries.
    for (const poisonedSubagents of [
      [{ id: '../escape' }],
      [{ id: child1, workspaceDirs: ['relative/escape'] }],
      [{ id: child1, workspaceDirs: [] }],
    ]) {
      await writeFile(cacheFile, JSON.stringify({ ...v6Cache, subagents: poisonedSubagents }))
      const sRecovered = await readTranscriptState(transcript, cacheDir)
      assert.deepEqual(sRecovered.subagentIds, [child1, child2])
    }

    // Mid-transcript `/rewind` (same line 1, larger total bytes, changed bytes before cached.size) drops rewound child IDs.
    const rewound = [
      firstLine,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T02:46:00Z',
        input_tokens: 500,
        output_tokens: 50,
        padding: 'x'.repeat(initialLines.length + 1024),
      }),
    ].join('\n') + '\n'
    await writeFile(transcript, rewound)
    const sRewound = await readTranscriptState(transcript, cacheDir)
    assert.deepEqual(sRewound.subagentIds, [])
    assert.equal(sRewound.counts.tokens, 550)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('Antigravity includeSubagents folds recursive trees while keeping root metrics isolated and handling cycles, corruption and caps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-subagents-'))
  try {
    const cacheDir = join(root, 'cache')
    const home = join(root, 'home')
    const workspace = join(home, 'proj', 'demo')
    const brainDir = join(home, '.gemini', 'antigravity-cli', 'brain')
    await mkdir(join(workspace, '.agents'), { recursive: true })
    await writeFile(join(workspace, '.agents', 'skills.json'), JSON.stringify({
      entries: [{ path: 'custom-skills' }],
    }))
    const customSkill = join(workspace, 'custom-skills', 'audit', 'SKILL.md')
    const builtinSkill = join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'guide', 'SKILL.md')

    const writeConv = async (id: string, steps: Record<string, unknown>[], mtimeMs?: number) => {
      const tr = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
      await mkdir(join(tr, '..'), { recursive: true })
      await writeFile(tr, steps.map(s => JSON.stringify(s)).join('\n') + '\n')
      if (mtimeMs !== undefined) {
        const at = new Date(mtimeMs)
        await utimes(tr, at, at)
      }
      return tr
    }
    const spawnGeneric = (stepIndex: number, childId: string, createdAt: string) => ({
      step_index: stepIndex,
      type: 'GENERIC',
      created_at: createdAt,
      content: `Created At: ${createdAt}\nCompleted At: ${createdAt}\nCreated the following subagent:\n{"conversationId":"${childId}","logAbsoluteUri":"file:///should/never/be/followed/${childId}.jsonl"}\nThe subagent will send you a message.`,
    })

    const baseTime = Date.parse('2026-11-23T03:00:00.000Z')
    const rootId = 'root-conv'
    const childA = 'child-a'
    const childB = 'child-b'
    const grandC = 'grand-c'

    // Grandchild C also has a cycle back to root and childA, earlier timestamp (must NOT change root session age!),
    // mutating write_file (must NOT change root mutatingToolsSeen!), and reads a custom manifest skill.
    await writeConv(grandC, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T01:00:00Z' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T01:00:05Z',
        input_tokens: 1500,
        cache_read_tokens: 99999,
        output_tokens: 500,
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(customSkill) } },
          { name: 'write_file', args: { Path: JSON.stringify(join(workspace, 'out.txt')), Content: '"x"' } },
          { name: 'invoke_subagent', args: { TypeName: '"research"' } },
          { name: 'invoke_subagent', args: { TypeName: '"research"' } },
        ],
      },
      spawnGeneric(2, rootId, '2026-11-23T01:00:06Z'),
      spawnGeneric(3, childA, '2026-11-23T01:00:07Z'),
    ])

    // Child A spawns grandC (plus reads a builtin skill) and has a mutating tool.
    const childATr = await writeConv(childA, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T02:00:00Z' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T02:00:05Z',
        input_tokens: 3000,
        output_tokens: 1000,
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(builtinSkill) } },
          { name: 'invoke_subagent', args: { TypeName: '"executor"' } },
          { name: 'run_command', args: { CommandLine: '"echo hi"' } },
        ],
      },
      spawnGeneric(2, grandC, '2026-11-23T02:00:06Z'),
    ])

    // Child B also links to grandC (diamond DAG -> grandC must be counted ONCE, not twice).
    const childBTr = await writeConv(childB, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T02:30:00Z' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T02:30:05Z',
        input_tokens: 2000,
        output_tokens: 500,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"' } }],
      },
      spawnGeneric(2, grandC, '2026-11-23T02:30:06Z'),
    ])

    // Root starts at 03:00:00Z (10m before `now`), spawns childA and childB, has a measured 100t/s rate on its own step.
    const rootU0 = { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T03:00:00Z' }
    const rootP1 = {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-23T03:00:05Z',
      input_tokens: 5000,
      output_tokens: 500,
      tool_calls: [
        { name: 'invoke_subagent', args: { TypeName: '"research"' } },
        { name: 'invoke_subagent', args: { TypeName: '"research"' } },
      ],
    }
    const rootTr = await writeConv(rootId, [rootU0], baseTime + 100)

    const makePayload = (state = 'working'): AntigravityPayload => ({
      cwd: workspace,
      // Deliberate surrounding whitespace tests rootId trimming for cycle detection & brainDir extraction.
      conversation_id: `  ${rootId}  `,
      session_id: `  ${rootId}  `,
      transcript_path: join(home, '.gemini', 'antigravity', 'brain', rootId, '.system_generated', 'logs', 'transcript.jsonl'),
      agent_state: state,
      model: { id: 'Gemini 4 Neon (High)', display_name: 'Gemini 4 Neon (High)', effort: 'high' },
      workspace: { current_dir: workspace, project_dir: workspace },
      context_window: {
        total_input_tokens: 5000,
        total_output_tokens: 500,
        current_usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0, output_tokens: 500 },
        context_window_size: 1048576,
        used_percentage: 12,
      },
      terminal_width: 220,
    })

    const baseOpts = { repo: false, branch: false, status: false, rateLimits: false }
    // Seed live root decode rate: streamStart at +2000, rootP1 flushed at +7000 -> 500 tok / 5s = 100t/s.
    await renderAntigravityStatusLine(makePayload('working'), {
      home, noColor: true, cacheDir, now: baseTime + 200, givenOptions: baseOpts,
    })
    await renderAntigravityStatusLine(makePayload('working'), {
      home, noColor: true, cacheDir, now: baseTime + 2000, givenOptions: baseOpts,
    })
    await writeConv(rootId, [
      rootU0,
      rootP1,
      spawnGeneric(2, childA, '2026-11-23T03:00:07Z'),
      spawnGeneric(3, childB, '2026-11-23T03:00:07Z'),
    ], baseTime + 7000)

    const now = baseTime + 10 * 60_000
    const label = join('~', 'proj', 'demo')
    // 1. Explicit includeSubagents: false -> root only (tokens: 5500, tools: 2, agents: 2, skills: 0), zero child cache files written.
    const mainOnlyLine = await renderAntigravityStatusLine(makePayload('idle'), {
      home, noColor: true, cacheDir, now, givenOptions: { ...baseOpts, includeSubagents: false },
    })
    assert.equal(
      mainOnlyLine,
      `  ${label} | neon:high | ctx:12% | token:5.5k(80%, 100t/s) | session:10m | 🔧2 🤖2`,
    )
    await assert.rejects(() => readFile(cachePath(cacheDir, 'transcript', childATr), 'utf8'))

    // 2. Default includeSubagents: true with tokens:false & callCounts:false -> still skips all child transcript I/O.
    const hiddenCountsLine = await renderAntigravityStatusLine(makePayload('idle'), {
      home, noColor: true, cacheDir, now, givenOptions: { ...baseOpts, tokens: false, callCounts: false },
    })
    assert.equal(hiddenCountsLine, `  ${label} | neon:high | ctx:12% | session:10m`)
    await assert.rejects(() => readFile(cachePath(cacheDir, 'transcript', childATr), 'utf8'))

    // 3. Default includeSubagents: true -> folds root (5500,2,2,0) + childA (4000,3,1,1) + childB (2500,1,1,0) + grandC (2000,4,2,1)
    //    = tokens: 14.0k, tools: 10, agents: 6, skills: 2.
    //    ctx (12%), cache% (80%), t/s (100t/s), session age (10m) remain strictly root-only!
    const foldedLine = await renderAntigravityStatusLine(makePayload('idle'), {
      home, noColor: true, cacheDir, now, givenOptions: baseOpts,
    })
    assert.equal(
      foldedLine,
      `  ${label} | neon:high | ctx:12% | token:14.0k(80%, 100t/s) | session:10m | 🔧10 🤖6 ⚡2`,
    )
    // Verify root mutatingToolsSeen stays 0 even though childA and grandC ran mutating tools.
    assert.equal((await readTranscriptState(rootTr, cacheDir)).mutatingToolsSeen, 0)

    // Asymmetric tokens / callCounts combinations with default includeSubagents: true still fold the enabled counter.
    const tokensOnlyFolded = await renderAntigravityStatusLine(makePayload('idle'), {
      home, noColor: true, cacheDir, now, givenOptions: { ...baseOpts, tokens: true, callCounts: false },
    })
    assert.equal(
      tokensOnlyFolded,
      `  ${label} | neon:high | ctx:12% | token:14.0k(80%, 100t/s) | session:10m`,
    )
    const callsOnlyFolded = await renderAntigravityStatusLine(makePayload('idle'), {
      home, noColor: true, cacheDir, now, givenOptions: { ...baseOpts, tokens: false, callCounts: true },
    })
    assert.equal(
      callsOnlyFolded,
      `  ${label} | neon:high | ctx:12% | session:10m | 🔧10 🤖6 ⚡2`,
    )

    // Flipping back to includeSubagents: false immediately returns root-only counts (distinct row cache key).
    const backToMainOnly = await renderAntigravityStatusLine(makePayload('idle'), {
      home, noColor: true, cacheDir, now, givenOptions: { ...baseOpts, includeSubagents: false },
    })
    assert.equal(backToMainOnly, mainOnlyLine)

    // 4. Corrupt child cache isolation: damage childA's cache + append a line so childA throws on read.
    //    Parent row must still render cleanly WITHOUT `| ⌛stale`, folding healthy childB + grandC (via childB).
    const childACache = cachePath(cacheDir, 'transcript', childATr)
    const savedChildA = JSON.parse(await readFile(childACache, 'utf8')) as Record<string, unknown>
    await writeFile(childACache, JSON.stringify({ ...savedChildA, seenSkillsInTurn: 42 }))
    await appendFile(childATr, '{}\n')
    const isolatedLine = await renderAntigravityStatusLine(makePayload('idle'), {
      home, noColor: true, cacheDir, now, givenOptions: baseOpts,
    })
    assert.doesNotMatch(isolatedLine, /stale/)
    // Root (5500,2,2,0) + childB (2500,1,1,0) + grandC (2000,4,2,1) = 10.0k, tools 7, agents 5, skills 1.
    assert.equal(
      isolatedLine,
      `  ${label} | neon:high | ctx:12% | token:10.0k(80%, 100t/s) | session:10m | 🔧7 🤖5 ⚡1`,
    )

    // Restore childA cache and test hard caps deterministically via collectAntigravitySubagentCounts.
    await writeFile(childACache, JSON.stringify(savedChildA))
    assert.equal(MAX_SUBAGENT_DEPTH, 8)
    assert.equal(MAX_SUBAGENT_TRANSCRIPTS, 64)
    assert.equal(SUBAGENT_BUDGET_MS, 400)

    const rootState = await readTranscriptState(rootTr, cacheDir)
    // Direct untrimmed rootId trims cleanly for extractBrainDir and cycle visited seeding.
    const trimmedDirect = await collectAntigravitySubagentCounts({
      rootTranscriptPath: rootTr,
      rootId: `  ${rootId}  `,
      rootTranscript: rootState,
      cacheDir,
      context: { cwd: workspace, projectDir: workspace, home },
    })
    assert.deepEqual(trimmedDirect, { tokens: 14000, tools: 10, agents: 6, skills: 2 })

    // Depth cap = 1: reads childA + childB, stops before grandC (depth 2).
    const depth1 = await collectAntigravitySubagentCounts({
      rootTranscriptPath: rootTr,
      rootId,
      rootTranscript: rootState,
      cacheDir,
      context: { cwd: workspace, projectDir: workspace, home },
      maxDepth: 1,
    })
    assert.deepEqual(depth1, { tokens: 5500 + 4000 + 2500, tools: 2 + 3 + 1, agents: 2 + 1 + 1, skills: 1 })

    // Transcript cap = 1: reads only first child (childA), skips childB and grandC.
    const cap1 = await collectAntigravitySubagentCounts({
      rootTranscriptPath: rootTr,
      rootId,
      rootTranscript: rootState,
      cacheDir,
      context: { cwd: workspace, projectDir: workspace, home },
      maxTranscripts: 1,
    })
    assert.deepEqual(cap1, { tokens: 5500 + 4000, tools: 2 + 3, agents: 2 + 1, skills: 1 })

    // Budget cap: deterministic clock exceeds budget after reading 1 child (childA), returning partial counts safely.
    const ticks = [0, 0, 100, 500]
    let tickIndex = 0
    const budgeted = await collectAntigravitySubagentCounts({
      rootTranscriptPath: rootTr,
      rootId,
      rootTranscript: rootState,
      cacheDir,
      context: { cwd: workspace, projectDir: workspace, home },
      budgetMs: 400,
      nowMs: () => ticks[Math.min(tickIndex++, ticks.length - 1)]!,
    })
    assert.deepEqual(budgeted, { tokens: 5500 + 4000, tools: 2 + 3, agents: 2 + 1, skills: 1 })

    // Lazy skill-root resolution: 0 calls when all children hit cache, 1 call across 3 cold children.
    let resolveCalls = 0
    const spyResolve = async () => {
      resolveCalls += 1
      return collectDeclaredSkillRoots({ cwd: workspace, projectDir: workspace, home })
    }
    await collectAntigravitySubagentCounts({
      rootTranscriptPath: rootTr,
      rootId,
      rootTranscript: rootState,
      cacheDir,
      context: { cwd: workspace, projectDir: workspace, home, resolveSkillRoots: spyResolve },
    })
    assert.equal(resolveCalls, 0)

    const coldCacheDir = join(root, 'cold-sub-cache')
    const coldCounts = await collectAntigravitySubagentCounts({
      rootTranscriptPath: rootTr,
      rootId,
      rootTranscript: rootState,
      cacheDir: coldCacheDir,
      context: { cwd: workspace, projectDir: workspace, home, resolveSkillRoots: spyResolve },
    })
    assert.equal(resolveCalls, 1)
    assert.deepEqual(coldCounts, { tokens: 14000, tools: 10, agents: 6, skills: 2 })
    assert.ok(childBTr.endsWith('transcript.jsonl'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('Antigravity includeSubagents resolves isolated worktree and multi-root child custom skills without cache poisoning', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-worktree-skills-'))
  try {
    const home = join(root, 'home')
    const appDataDir = join(home, '.gemini', 'antigravity-cli')
    const brainDir = join(appDataDir, 'brain')
    const parentWs = join(root, 'parent-checkout')
    const childWs = join(root, 'child-worktree')
    const extraWs = join(root, 'extra-workspace')

    for (const ws of [parentWs, childWs]) {
      await mkdir(join(ws, '.agents'), { recursive: true })
      await writeFile(join(ws, '.agents', 'skills.json'), JSON.stringify({ entries: [{ path: 'custom-skills' }] }))
      await mkdir(join(ws, 'custom-skills', 'audit'), { recursive: true })
      await writeFile(join(ws, 'custom-skills', 'audit', 'SKILL.md'), '---\nname: audit\n---\n')
    }
    await mkdir(join(extraWs, '.agents'), { recursive: true })
    await writeFile(join(extraWs, '.agents', 'skills.json'), JSON.stringify({ entries: [{ path: 'extra-skills' }] }))
    await mkdir(join(extraWs, 'extra-skills', 'review'), { recursive: true })
    await writeFile(join(extraWs, 'extra-skills', 'review', 'SKILL.md'), '---\nname: review\n---\n')

    const writeConv = async (id: string, steps: Record<string, unknown>[]) => {
      const tr = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
      await mkdir(join(tr, '..'), { recursive: true })
      await writeFile(tr, steps.map(s => JSON.stringify(s)).join('\n') + '\n')
      return tr
    }
    const baseOpts = {
      repo: false, branch: false, status: false, rateLimits: false,
      session: false, folder: false, model: false, context: false,
    }

    // 1. Compare shared checkout vs isolated worktree: both yield 130 tokens, 2 tools, 1 agent, 1 skill on parent
    //    and 1 skill on child across both warmed and fresh caches.
    for (const [label, targetWs] of [['shared', parentWs], ['worktree', childWs]] as const) {
      const cacheDir = join(root, `cache-${label}`)
      const freshCacheDir = join(root, `fresh-${label}`)
      const parentId = `parent-${label}`
      const childId = `child-${label}`
      const childSkill = join(targetWs, 'custom-skills', 'audit', 'SKILL.md')

      const parentTr = await writeConv(parentId, [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T03:00:00Z' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-23T03:00:02Z',
          input_tokens: 80,
          output_tokens: 20,
          tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"' } }],
        },
        {
          step_index: 2,
          type: 'GENERIC',
          created_at: '2026-11-23T03:00:03Z',
          content: `Created the following subagent:\n${JSON.stringify({
            conversationId: childId,
            workspaceUris: [pathToFileURL(targetWs).href],
          })}`,
        },
      ])
      const childTr = await writeConv(childId, [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T03:00:04Z' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-23T03:00:05Z',
          input_tokens: 25,
          output_tokens: 5,
          tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(childSkill) } }],
        },
      ])

      const parentPayload: AntigravityPayload = {
        conversation_id: parentId,
        transcript_path: parentTr,
        cwd: parentWs,
        workspace: { current_dir: parentWs, project_dir: parentWs },
      }
      const childPayload: AntigravityPayload = {
        conversation_id: childId,
        transcript_path: childTr,
        cwd: targetWs,
        workspace: { current_dir: targetWs, project_dir: targetWs },
      }

      // Folding off keeps parent at its own 100 tokens and 1 spawn without reading the child.
      const offLine = await renderAntigravityStatusLine(parentPayload, {
        home, appDataDir, cacheDir, noColor: true, givenOptions: { ...baseOpts, includeSubagents: false },
      })
      assert.equal(offLine, '  token:100 | 🔧1 🤖1', `${label} folding off`)
      await assert.rejects(() => readFile(cachePath(cacheDir, 'transcript', childTr), 'utf8'))

      // Folding on by default resolves the child skill in targetWs.
      const foldedParent = await renderAntigravityStatusLine(parentPayload, {
        home, appDataDir, cacheDir, noColor: true, givenOptions: baseOpts,
      })
      assert.equal(foldedParent, '  token:130 | 🔧2 🤖1 ⚡1', `${label} folded parent`)

      // Direct child render with the warmed cache hits cache and shows 1 skill.
      const warmChild = await renderAntigravityStatusLine(childPayload, {
        home, appDataDir, cacheDir, noColor: true, givenOptions: baseOpts,
      })
      assert.equal(warmChild, '  token:30 | 🔧1 ⚡1', `${label} warm child`)

      // Direct child render with a fresh cache agrees.
      const freshChild = await renderAntigravityStatusLine(childPayload, {
        home, appDataDir, cacheDir: freshCacheDir, noColor: true, givenOptions: baseOpts,
      })
      assert.equal(freshChild, '  token:30 | 🔧1 ⚡1', `${label} fresh child`)
    }

    // 2. Stale v4 caches (parent lacking workspaceUris, child holding poisoned skills:0) upgrade to v6 and recover skills:1.
    const upgradeCacheDir = join(root, 'cache-upgrade')
    const upParentId = 'parent-worktree'
    const upChildId = 'child-worktree'
    const upParentTr = join(brainDir, upParentId, '.system_generated', 'logs', 'transcript.jsonl')
    const upChildTr = join(brainDir, upChildId, '.system_generated', 'logs', 'transcript.jsonl')
    // Seed valid v6 caches first, then downgrade both on disk to poisoned v4 entries.
    const upParentState = await readTranscriptState(upParentTr, upgradeCacheDir, { cwd: parentWs, projectDir: parentWs, home, appDataDir })
    assert.deepEqual(upParentState.subagents, [{ id: upChildId, workspaceDirs: [childWs] }])
    await readTranscriptState(upChildTr, upgradeCacheDir, { cwd: childWs, projectDir: childWs, home, appDataDir })
    const pCacheFile = cachePath(upgradeCacheDir, 'transcript', upParentTr)
    const cCacheFile = cachePath(upgradeCacheDir, 'transcript', upChildTr)
    const pRaw = JSON.parse(await readFile(pCacheFile, 'utf8')) as Record<string, unknown>
    const cRaw = JSON.parse(await readFile(cCacheFile, 'utf8')) as Record<string, unknown>
    await writeFile(pCacheFile, JSON.stringify({ ...pRaw, version: 4, subagentIds: [upChildId] }))
    await writeFile(cCacheFile, JSON.stringify({ ...cRaw, version: 4, subagentIds: [], counts: { tokens: 30, tools: 1, agents: 0, skills: 0 } }))
    const upgradedParent = await renderAntigravityStatusLine({
      conversation_id: upParentId, transcript_path: upParentTr, cwd: parentWs, workspace: { current_dir: parentWs, project_dir: parentWs },
    }, { home, appDataDir, cacheDir: upgradeCacheDir, noColor: true, givenOptions: { ...baseOpts, includeSubagents: true } })
    assert.equal(upgradedParent, '  token:130 | 🔧2 🤖1 ⚡1')
    assert.equal(JSON.parse(await readFile(cCacheFile, 'utf8')).version, 6)

    // 3. Cross-workspace cache isolation: a child first read under parentWs (skills:0) replays under childWs (skills:1)
    //    while preserving transcript epoch when underlying bytes have not changed.
    const isoCacheDir = join(root, 'cache-iso')
    const wrongCtxState = await readTranscriptState(upChildTr, isoCacheDir, { cwd: parentWs, projectDir: parentWs, home, appDataDir })
    assert.equal(wrongCtxState.counts.skills, 0)
    const rightCtxState = await readTranscriptState(upChildTr, isoCacheDir, { cwd: childWs, projectDir: childWs, home, appDataDir })
    assert.equal(rightCtxState.counts.skills, 1)
    assert.equal(rightCtxState.epoch, wrongCtxState.epoch)

    // 4. Multi-root workspaceUris + grandchild inheriting worktree workspace + same-workspace fast path.
    const multiCacheDir = join(root, 'cache-multi')
    const multiParentId = 'multi-parent'
    const multiChildId = 'multi-child'
    const multiGrandId = 'multi-grand'
    const multiParentTr = await writeConv(multiParentId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T03:00:00Z' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T03:00:01Z',
        input_tokens: 50,
        output_tokens: 10,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-11-23T03:00:02Z',
        content: `Created the following subagent:\n${JSON.stringify({
          conversationId: multiChildId,
          workspaceUris: [
            'https://ignored.example/not-file',
            pathToFileURL(childWs).href,
            pathToFileURL(extraWs).href,
          ],
        })}`,
      },
    ])
    await writeConv(multiChildId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T03:00:03Z' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T03:00:04Z',
        input_tokens: 20,
        output_tokens: 5,
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(join(extraWs, 'extra-skills', 'review', 'SKILL.md')) } },
          { name: 'invoke_subagent', args: { TypeName: '"research"' } },
        ],
      },
      // Grandchild omits workspaceUris and should inherit multiChild's workspace context (childWs + extraWs).
      {
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-11-23T03:00:05Z',
        content: `Created the following subagent:\n${JSON.stringify({ conversationId: multiGrandId })}`,
      },
    ])
    await writeConv(multiGrandId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T03:00:06Z' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-23T03:00:07Z',
        input_tokens: 15,
        output_tokens: 5,
        tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(join(childWs, 'custom-skills', 'audit', 'SKILL.md')) } }],
      },
    ])
    const multiLine = await renderAntigravityStatusLine({
      conversation_id: multiParentId,
      transcript_path: multiParentTr,
      cwd: parentWs,
      workspace: { current_dir: parentWs, project_dir: parentWs },
    }, { home, appDataDir, cacheDir: multiCacheDir, noColor: true, givenOptions: { ...baseOpts, includeSubagents: true } })
    // parent (60,1,1,0) + child (25,2,1,1) + grand (20,1,0,1) = 105 tokens, 4 tools, 2 agents, 2 skills.
    assert.equal(multiLine, '  token:105 | 🔧4 🤖2 ⚡2')

    // Same-workspace child with matching workspaceUris reuses the parent's lazy resolveSkillRoots promise.
    const sharedParentTr = join(brainDir, 'parent-shared', '.system_generated', 'logs', 'transcript.jsonl')
    const sharedFastCache = join(root, 'cache-fast-shared')
    let parentRootCalls = 0
    let sharedRootsPromise: Promise<readonly string[]> | undefined
    const parentCtx = {
      cwd: parentWs,
      projectDir: parentWs,
      home,
      appDataDir,
      resolveSkillRoots: () => (sharedRootsPromise ??= (parentRootCalls += 1, collectDeclaredSkillRoots({ cwd: parentWs, projectDir: parentWs, home, appDataDir }))),
    }
    const sharedRootState = await readTranscriptState(sharedParentTr, sharedFastCache, parentCtx)
    const fastCounts = await collectAntigravitySubagentCounts({
      rootTranscriptPath: sharedParentTr,
      rootId: 'parent-shared',
      rootTranscript: sharedRootState,
      cacheDir: sharedFastCache,
      context: parentCtx,
    })
    assert.equal(parentRootCalls, 1)
    assert.deepEqual(fastCounts, { tokens: 130, tools: 2, agents: 1, skills: 1 })
    // Repeat call with warmed cache performs 0 manifest lookups even with a fresh unmemoized spy.
    let warmSpyCalls = 0
    await collectAntigravitySubagentCounts({
      rootTranscriptPath: sharedParentTr,
      rootId: 'parent-shared',
      rootTranscript: sharedRootState,
      cacheDir: sharedFastCache,
      context: {
        cwd: parentWs,
        projectDir: parentWs,
        home,
        appDataDir,
        resolveSkillRoots: async () => {
          warmSpyCalls += 1
          return collectDeclaredSkillRoots({ cwd: parentWs, projectDir: parentWs, home, appDataDir })
        },
      },
    })
    assert.equal(warmSpyCalls, 0)

    // 5. Missing dot-dir probes across 5+ workspaces or deep subdirectories must not exhaust the loaded-manifest cap,
    //    remote UNC file:// hosts are rejected, normalizePathKey preserves '/', and sameWorkspace does not leak workspaceDirs.
    const emptyWorkspaces = await Promise.all(
      Array.from({ length: 4 }, async (_, i) => {
        const ws = join(root, `empty-ws-${i}`)
        await mkdir(ws, { recursive: true })
        return ws
      }),
    )
    const globalConfigDir = join(home, '.gemini', 'config')
    await mkdir(globalConfigDir, { recursive: true })
    await writeFile(join(globalConfigDir, 'skills.json'), JSON.stringify({ entries: [{ path: join(root, 'global-custom-skills') }] }))
    const manyRoots = await collectDeclaredSkillRoots({
      cwd: emptyWorkspaces[0],
      projectDir: emptyWorkspaces[0],
      workspaceDirs: [...emptyWorkspaces, extraWs],
      home,
    })
    assert.ok(manyRoots.includes(normalizePathKey(join(extraWs, 'extra-skills'))), '5th workspace manifest must be loaded')
    assert.ok(manyRoots.includes(normalizePathKey(join(root, 'global-custom-skills'))), 'global skills.json must not be starved')

    const deepSubdir = join(parentWs, 'a', 'b', 'c', 'd', 'e')
    await mkdir(deepSubdir, { recursive: true })
    const deepRoots = await collectDeclaredSkillRoots({ cwd: deepSubdir, projectDir: parentWs, home })
    assert.ok(deepRoots.includes(normalizePathKey(join(parentWs, 'custom-skills'))), 'deep walk must reach project root manifest')
    assert.ok(deepRoots.includes(normalizePathKey(join(root, 'global-custom-skills'))), 'deep walk must reach global manifest')

    assert.equal(normalizePathKey('/'), '/')
    assert.notEqual(transcriptSkillContextKey({ cwd: '/' }), transcriptSkillContextKey({}))

    // Remote UNC file:// URI is rejected without dropping conversationId.
    const uncParentId = 'unc-parent'
    const uncParentTr = await writeConv(uncParentId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T03:00:00Z' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-23T03:00:01Z', input_tokens: 10, output_tokens: 5,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"' } }] },
      { step_index: 2, type: 'GENERIC', created_at: '2026-11-23T03:00:02Z',
        content: `Created the following subagent:\n${JSON.stringify({ conversationId: 'unc-child', workspaceUris: ['file://evil.example/share'] })}` },
    ])
    const uncState = await readTranscriptState(uncParentTr, join(root, 'cache-unc'))
    assert.deepEqual(uncState.subagents, [{ id: 'unc-child' }])

    // Direct caller with single-element workspaceDirs differing from cwd must not leak extraWs into a child scoped to parentWs.
    const leakChildId = 'leak-child'
    const leakParentId = 'leak-parent'
    const leakParentTr = await writeConv(leakParentId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T03:00:00Z' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-23T03:00:01Z', input_tokens: 10, output_tokens: 5,
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"' } }] },
      { step_index: 2, type: 'GENERIC', created_at: '2026-11-23T03:00:02Z',
        content: `Created the following subagent:\n${JSON.stringify({ conversationId: leakChildId, workspaceUris: [pathToFileURL(parentWs).href] })}` },
    ])
    await writeConv(leakChildId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T03:00:03Z' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-23T03:00:04Z', input_tokens: 10, output_tokens: 5,
        tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(join(extraWs, 'extra-skills', 'review', 'SKILL.md')) } }] },
    ])
    const leakCacheDir = join(root, 'cache-leak')
    const leakRoot = await readTranscriptState(leakParentTr, leakCacheDir, { cwd: parentWs, projectDir: parentWs, workspaceDirs: [extraWs], home })
    const leakCounts = await collectAntigravitySubagentCounts({
      rootTranscriptPath: leakParentTr,
      rootId: leakParentId,
      rootTranscript: leakRoot,
      cacheDir: leakCacheDir,
      context: { cwd: parentWs, projectDir: parentWs, workspaceDirs: [extraWs], home },
    })
    assert.equal(leakCounts.skills, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('Antigravity token alert threshold switches from 8M (default) to 2M (includeSubagents: false) without row-cache bleed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-token-alert-'))
  try {
    const home = join(root, 'home')
    const appDataDir = join(root, 'app')
    const cacheDir = join(root, 'cache')
    const convDir = join(appDataDir, 'brain', 'conv-alert', '.system_generated', 'logs')
    await mkdir(convDir, { recursive: true })
    const transcriptPath = join(convDir, 'transcript.jsonl')
    await writeFile(transcriptPath, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-24T00:00:00Z' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-24T00:00:01Z', input_tokens: 2_500_000, output_tokens: 0 }),
    ].join('\n') + '\n')

    const colored = makeTheme('agy-tokyonight', false)
    const baseOpts = { folder: false, model: false, rateLimits: false, context: false, session: false, callCounts: false, repo: false, branch: false, status: false }
    const payload: AntigravityPayload = { conversation_id: 'conv-alert', transcript_path: transcriptPath, cwd: root }

    const subCalmRow = await renderAntigravityStatusLine(payload, {
      home, appDataDir, cacheDir, noColor: false, isWsl: false, givenOptions: baseOpts,
    })
    assert.equal(subCalmRow, '  ' + colored.paint('label', 'token:') + colored.paint('calm', '2.50M'))

    const mainRow = await renderAntigravityStatusLine(payload, {
      home, appDataDir, cacheDir, noColor: false, isWsl: false, givenOptions: { ...baseOpts, includeSubagents: false },
    })
    assert.equal(mainRow, '  ' + colored.paint('label', 'token:') + colored.paint('alert', '2.50M'))

    // Corrupt the transcript cache and force an incremental read failure: each mode must
    // fall back to its own cached row (calm vs alert) without row-cache bleed.
    const transcriptCache = cachePath(cacheDir, 'transcript', transcriptPath)
    const savedTranscriptCache = await readFile(transcriptCache, 'utf8')
    await writeFile(transcriptCache, JSON.stringify({ ...JSON.parse(savedTranscriptCache), seenSkillsInTurn: 42 }))
    await appendFile(transcriptPath, '{}\n')
    const staleSuffix = colored.paint('sep', ' | ') + colored.paint('label', '⌛stale')
    const subStaleRow = await renderAntigravityStatusLine(payload, {
      home, appDataDir, cacheDir, noColor: false, isWsl: false, givenOptions: baseOpts,
    })
    assert.equal(subStaleRow, subCalmRow + staleSuffix)
    const mainStaleRow = await renderAntigravityStatusLine(payload, {
      home, appDataDir, cacheDir, noColor: false, isWsl: false, givenOptions: { ...baseOpts, includeSubagents: false },
    })
    assert.equal(mainStaleRow, mainRow + staleSuffix)

    // Restore the valid transcript cache and check the exact 7,994,999 -> 7,995,000 flip.
    await writeFile(transcriptCache, savedTranscriptCache)
    await appendFile(transcriptPath, JSON.stringify({
      step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-24T00:00:02Z', input_tokens: 5_494_999, output_tokens: 0,
    }) + '\n')
    const subBorderCalmRow = await renderAntigravityStatusLine(payload, {
      home, appDataDir, cacheDir, noColor: false, isWsl: false, givenOptions: baseOpts,
    })
    assert.equal(subBorderCalmRow, '  ' + colored.paint('label', 'token:') + colored.paint('calm', '7.99M'))

    await appendFile(transcriptPath, JSON.stringify({
      step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-24T00:00:03Z', input_tokens: 1, output_tokens: 0,
    }) + '\n')
    const subAlertRow = await renderAntigravityStatusLine(payload, {
      home, appDataDir, cacheDir, noColor: false, isWsl: false, givenOptions: baseOpts,
    })
    assert.equal(subAlertRow, '  ' + colored.paint('label', 'token:') + colored.paint('alert', '8.00M'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Antigravity includeSubagents folds >4 concurrent wave children while isolating corrupt children and preserving maxTranscripts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-wave-'))
  try {
    const cacheDir = join(root, 'cache')
    const home = join(root, 'home')
    const brainDir = join(home, '.gemini', 'antigravity-cli', 'brain')
    const writeConv = async (id: string, steps: Record<string, unknown>[]) => {
      const tr = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
      await mkdir(join(tr, '..'), { recursive: true })
      await writeFile(tr, steps.map(s => JSON.stringify(s)).join('\n') + '\n')
      return tr
    }
    const children = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']
    const rootSteps: Record<string, unknown>[] = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-24T00:00:00Z' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-24T00:00:01Z', input_tokens: 100, output_tokens: 0,
        tool_calls: children.map(() => ({ name: 'invoke_subagent', args: { TypeName: '"research"' } })) },
      ...children.map((id, i) => ({
        step_index: 2 + i, type: 'GENERIC', created_at: '2026-11-24T00:00:02Z',
        content: `Created the following subagent:\n{"conversationId":"${id}"}`,
      })),
    ]
    const rootTr = await writeConv('wave-root', rootSteps)
    for (let i = 0; i < children.length; i++) {
      const id = children[i]!
      const tr = await writeConv(id, [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-24T00:00:03Z' },
        { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-24T00:00:04Z', input_tokens: 100, output_tokens: 0 },
      ])
      if (i === 2) {
        // Seed and poison c3's cache so it throws on read.
        await readTranscriptState(tr, cacheDir)
        const cFile = cachePath(cacheDir, 'transcript', tr)
        await writeFile(cFile, JSON.stringify({ ...JSON.parse(await readFile(cFile, 'utf8')), seenSkillsInTurn: 99 }))
        await appendFile(tr, '{}\n')
      }
    }
    const rootState = await readTranscriptState(rootTr, cacheDir)
    const folded = await collectAntigravitySubagentCounts({
      rootTranscriptPath: rootTr, rootId: 'wave-root', rootTranscript: rootState, cacheDir,
    })
    assert.deepEqual(folded, { tokens: 100 + 5 * 100, tools: 6, agents: 6, skills: 0 })

    const capped = await collectAntigravitySubagentCounts({
      rootTranscriptPath: rootTr, rootId: 'wave-root', rootTranscript: rootState, cacheDir, maxTranscripts: 5,
    })
    assert.deepEqual(capped, { tokens: 100 + 4 * 100, tools: 6, agents: 6, skills: 0 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Antigravity readTranscriptState skips discarded tool_calls on errored PLANNER_RESPONSE, preserves pendingTools across ERROR_MESSAGE, and upgrades v5 caches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-error-steps-'))
  try {
    const cacheDir = join(root, 'cache')
    const home = join(root, 'home')
    const appDataDir = join(home, '.gemini', 'antigravity-cli')
    const brainDir = join(appDataDir, 'brain')
    const builtinSkill = join(appDataDir, 'builtin', 'skills', 'guide', 'SKILL.md')
    const writeLines = async (id: string, steps: Record<string, unknown>[]) => {
      const tr = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl')
      await mkdir(join(tr, '..'), { recursive: true })
      await writeFile(tr, steps.map(s => JSON.stringify(s)).join('\n') + '\n')
      return tr
    }
    const appendSteps = async (tr: string, steps: Record<string, unknown>[]) => {
      await appendFile(tr, steps.map(s => JSON.stringify(s)).join('\n') + '\n')
    }

    // 1. PLANNER_RESPONSE with status: "ERROR": counts billed tokens, ignores discarded tool_calls, preserves lastPlanner/plannerStepsSeen,
    //    sets awaitingModel & unboundedTrailingStep, clears pendingTools/batchHasSubagentSpawn/firstToolAfterPlannerCreatedAt, and does not poison seenSkills.
    const ctx = { cwd: root, projectDir: root, home, appDataDir }
    const errPlannerTr = await writeLines('conv-err-planner', [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-23T09:44:00Z' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-23T09:44:05Z',
        input_tokens: 100,
        output_tokens: 40,
        tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(join(root, 'notes.txt')) } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-11-23T09:44:06Z', content: 'ok' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'ERROR',
        error: 'Malformed function call',
        created_at: '2026-11-23T09:44:41Z',
        input_tokens: 500,
        output_tokens: 50,
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(builtinSkill) } },
          { name: 'run_command', args: { CommandLine: '"echo nope"' } },
          { name: 'invoke_subagent', args: { TypeName: '"research"' } },
          { name: 'swarm', args: { action: '"add"', n: 2 } },
        ],
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-23T09:44:42Z',
        content: 'Created the following subagent:\n{"conversationId":"spoof-after-error"}\n',
      },
    ])
    const sErrPlanner = await readTranscriptState(errPlannerTr, cacheDir, ctx)
    assert.deepEqual(sErrPlanner.counts, { tokens: 690, tools: 1, agents: 0, skills: 0 })
    assert.equal(sErrPlanner.mutatingToolsSeen, 0)
    assert.equal(sErrPlanner.plannerStepsSeen, 1)
    assert.deepEqual(sErrPlanner.lastPlanner, { stepCount: 2, outputTokens: 40 })
    assert.equal(sErrPlanner.awaitingModel, true)
    assert.equal(sErrPlanner.unboundedTrailingStep, true)
    assert.equal(sErrPlanner.firstToolAfterPlannerCreatedAt, undefined)
    assert.deepEqual(sErrPlanner.subagentIds, [])

    // Subsequent retry PLANNER_RESPONSE ("DONE") reading the same builtin skill must still count it.
    await appendSteps(errPlannerTr, [
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-23T09:44:50Z',
        input_tokens: 200,
        output_tokens: 25,
        tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(builtinSkill) } }],
      },
    ])
    const sRetryDone = await readTranscriptState(errPlannerTr, cacheDir, ctx)
    assert.deepEqual(sRetryDone.counts, { tokens: 915, tools: 2, agents: 0, skills: 1 })
    assert.equal(sRetryDone.plannerStepsSeen, 2)

    // 4. Legacy v5 cache (matching size/hashes/epoch, inflated by pre-fix errored tool_calls) upgrades to v6, fixes counts, and keeps epoch.
    const errCacheFile = cachePath(cacheDir, 'transcript', errPlannerTr)
    const errCacheV6 = JSON.parse(await readFile(errCacheFile, 'utf8')) as Record<string, unknown>
    assert.equal(errCacheV6.version, 6)
    await writeFile(errCacheFile, JSON.stringify({
      ...errCacheV6,
      version: 5,
      plannerStepsSeen: 3,
      mutatingToolsSeen: 1,
      counts: { tokens: 915, tools: 6, agents: 3, skills: 1 },
    }))
    const sUpgraded = await readTranscriptState(errPlannerTr, cacheDir, ctx)
    assert.deepEqual(sUpgraded.counts, { tokens: 915, tools: 2, agents: 0, skills: 1 })
    assert.equal(sUpgraded.mutatingToolsSeen, 0)
    assert.equal(sUpgraded.plannerStepsSeen, 2)
    assert.equal(sUpgraded.epoch, errCacheV6.epoch)
    assert.equal(JSON.parse(await readFile(errCacheFile, 'utf8')).version, 6)

    // 1b. Errored PLANNER_RESPONSE immediately after a 0-tool DONE planner (no trailing GENERIC)
    //     sets awaitingModel and unboundedTrailingStep; mid-batch errored PLANNER_RESPONSE clears pendingTools/batchHasSubagentSpawn.
    const zeroToolErrTr = await writeLines('conv-err-zero-tool', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T09:50:00Z' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-23T09:50:02Z', input_tokens: 80, output_tokens: 40 },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'ERROR', created_at: '2026-11-23T09:50:04Z', input_tokens: 90, output_tokens: 10 },
    ])
    const sZeroToolErr = await readTranscriptState(zeroToolErrTr, cacheDir, ctx)
    assert.equal(sZeroToolErr.awaitingModel, true)
    assert.equal(sZeroToolErr.unboundedTrailingStep, true)
    assert.equal(sZeroToolErr.plannerStepsSeen, 1)

    const midErrPlannerTr = await writeLines('conv-err-mid-batch', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T09:55:00Z' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-23T09:55:02Z',
        input_tokens: 80,
        output_tokens: 20,
        tool_calls: [
          { name: 'read_file', args: { Path: '"a.txt"' } },
          { name: 'invoke_subagent', args: { TypeName: '"research"' } },
        ],
      },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'ERROR', created_at: '2026-11-23T09:55:03Z', input_tokens: 50, output_tokens: 5 },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-23T09:55:04Z',
        content: 'Created the following subagent:\n{"conversationId":"spoof-after-mid-err"}\n',
      },
    ])
    const sMidErrPlanner = await readTranscriptState(midErrPlannerTr, cacheDir, ctx)
    assert.deepEqual(sMidErrPlanner.subagentIds, [])
    assert.equal(sMidErrPlanner.awaitingModel, true)
    assert.equal(sMidErrPlanner.firstToolAfterPlannerCreatedAt, undefined)
    assert.equal(sMidErrPlanner.unboundedTrailingStep, true)
    const midErrCached = JSON.parse(await readFile(cachePath(cacheDir, 'transcript', midErrPlannerTr), 'utf8')) as Record<string, unknown>
    assert.equal(midErrCached.pendingTools, 0)
    assert.equal(midErrCached.batchHasSubagentSpawn, false)

    // 2. Failed GENERIC (status: "ERROR") and mid-batch ERROR_MESSAGE during a 2-tool batch leave pendingTools and batchHasSubagentSpawn intact across incremental reads.
    const midBatchTr = await writeLines('conv-mid-err-msg', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T10:00:00Z' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-23T10:00:02Z',
        input_tokens: 100,
        output_tokens: 30,
        tool_calls: [
          { name: 'read_file', args: { Path: '"a.txt"' } },
          { name: 'invoke_subagent', args: { TypeName: '"research"' } },
        ],
      },
      { step_index: 2, type: 'GENERIC', status: 'ERROR', created_at: '2026-11-23T10:00:03Z', content: 'Error reading file' },
    ])
    const sBeforeErr = await readTranscriptState(midBatchTr, cacheDir, ctx)
    assert.equal(sBeforeErr.awaitingModel, false)
    assert.equal(sBeforeErr.firstToolAfterPlannerCreatedAt, Date.parse('2026-11-23T10:00:03Z'))

    await appendSteps(midBatchTr, [
      {
        step_index: 3,
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        error: 'Mid-batch transient notice',
        created_at: '2026-11-23T10:00:04Z',
      },
    ])
    const sAfterErr = await readTranscriptState(midBatchTr, cacheDir, ctx)
    assert.equal(sAfterErr.awaitingModel, false)
    assert.equal(sAfterErr.unboundedTrailingStep, true)
    assert.equal(sAfterErr.firstToolAfterPlannerCreatedAt, undefined)
    assert.deepEqual(sAfterErr.subagentIds, [])

    await appendSteps(midBatchTr, [
      {
        step_index: 4,
        type: 'GENERIC',
        created_at: '2026-11-23T10:00:05Z',
        content: 'Created the following subagent:\n{"conversationId":"child-after-err-msg"}\n',
      },
      {
        step_index: 5,
        type: 'GENERIC',
        created_at: '2026-11-23T10:00:06Z',
        content: 'Created the following subagent:\n{"conversationId":"spoof-trailing"}\n',
      },
    ])
    const sBatchDone = await readTranscriptState(midBatchTr, cacheDir, ctx)
    assert.equal(sBatchDone.awaitingModel, true)
    assert.deepEqual(sBatchDone.subagentIds, ['child-after-err-msg'])

    // 3. ERROR_MESSAGE when pendingTools === 0 after a 0-tool PLANNER_RESPONSE sets awaitingModel and unboundedTrailingStep.
    const idleErrTr = await writeLines('conv-idle-err-msg', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-23T11:00:00Z' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-23T11:00:02Z',
        input_tokens: 100,
        output_tokens: 20,
      },
      {
        step_index: 2,
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        error: 'API error',
        created_at: '2026-11-23T11:00:05Z',
      },
    ])
    const sIdleErr = await readTranscriptState(idleErrTr, cacheDir, ctx)
    assert.equal(sIdleErr.awaitingModel, true)
    assert.equal(sIdleErr.unboundedTrailingStep, true)
    assert.equal(sIdleErr.firstToolAfterPlannerCreatedAt, undefined)
    assert.equal(sIdleErr.plannerStepsSeen, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

