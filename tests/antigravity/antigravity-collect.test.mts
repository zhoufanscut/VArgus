import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { collectAntigravityPayload, parseTerminalWidth, type AntigravityPayload } from '../../src/hosts/antigravity/collect.ts'
import { cachePath } from '../../src/hosts/antigravity/cache.ts'
import {
  collectDeclaredSkillRoots,
  normalizePathKey,
  readTranscriptState,
  resolveContainedTranscriptCandidate,
  resolveTranscriptPath,
  transcriptSkillContextKey,
} from '../../src/hosts/antigravity/transcript.ts'
import { POLL_MS, readCachedVcs } from '../../src/hosts/antigravity/vcs.ts'
import { en } from '../../src/i18n/en.ts'
import { DEFAULTS, type Options } from '../../src/options.ts'
import { limits } from '../../src/render/fragments/limits.ts'
import { antigravityDisplay, shortAntigravityModelName } from '../../src/hosts/antigravity/display.ts'
import { model } from '../../src/render/fragments/model.ts'
import { makeTheme } from '../../src/theme/index.ts'

const exec = promisify(execFile)
const plain = makeTheme('graphite', true)
test('Antigravity model catalog shortens Gemini/Claude families, keeps Orchestrator variants and preserves other IDs', () => {
  const catalog: readonly [string, string, string, string | undefined][] = [
    ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)', 'carbon', 'medium'],
    ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)', 'carbon', 'high'],
    ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)', 'carbon', 'low'],
    ['gemini-4-argon-medium', 'Gemini 4 Argon (Medium)', 'argon', 'medium'],
    ['gemini-4-argon-high', 'Gemini 4 Argon (High)', 'argon', 'high'],
    ['gemini-4-argon-low', 'Gemini 4 Argon (Low)', 'argon', 'low'],
    ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)', 'hydrogen', 'high'],
    ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)', 'hydrogen', 'xhigh'],
    ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)', 'hydrogen', 'medium'],
    ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)', 'hydrogen', 'low'],
    ['gemini-pro-orchestrator', 'Orchestrator (Carbon)', 'orchestrator(carbon)', undefined],
    ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)', 'orchestrator(argon)', undefined],
    ['gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)', 'flash', 'high'],
    ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)', 'flash', 'medium'],
    ['gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)', 'flash', 'low'],
    ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)', 'opus', 'low'],
    ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)', 'opus', 'medium'],
    ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)', 'opus', 'high'],
    ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)', 'sonnet', 'low'],
    ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)', 'sonnet', 'medium'],
    ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)', 'sonnet', 'high'],
    ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)', 'gpt-oss-120b', 'medium'],
  ]

  for (const [slug, label, expectedName, expectedEffort] of catalog) {
    assert.equal(shortAntigravityModelName(label), expectedName, `display label ${label}`)
    assert.equal(shortAntigravityModelName(slug), expectedName, `slug ${slug}`)
    // Verify initial authenticating frames (where `model.effort` is omitted) infer effort
    // from `(Low|Medium|High|XHigh)` without mistaking `(Carbon)` or `(Argon)` for effort.
    const values = collectAntigravityPayload({ model: { id: label, display_name: label } })
    assert.equal(values.session.effort, expectedEffort, `inferred effort for ${label}`)
    const rendered = model({ v: values, display: antigravityDisplay(values.session), o: DEFAULTS, l: en, t: plain, now: 0 })
    assert.equal(rendered, expectedEffort ? `${expectedName}:${expectedEffort}` : expectedName)
  }

  assert.equal(shortAntigravityModelName('vendor/qwen-3-coder'), 'vendor/qwen-3-coder')
  assert.equal(shortAntigravityModelName('qwen-vl-max'), 'qwen-vl-max')
  assert.equal(shortAntigravityModelName('alibaba/qwen-3-max'), 'alibaba/qwen-3-max')
  assert.equal(shortAntigravityModelName('Gemini 2.5 Flash-Lite'), 'flash-lite')
  assert.equal(shortAntigravityModelName('Gemini 2.5 Flash Lite (Low)'), 'flash-lite')
  assert.equal(shortAntigravityModelName('  '), null)
})


test('Antigravity colour follows the published default or the high cutoff', () => {
  const theme = makeTheme('graphite', false)
  for (const [payload, name, effort, color, defaultEffort] of [
    [{ display_name: 'Gemini 4 Hydrogen (Medium)' }, 'hydrogen', 'medium', 'alert', 'high'],
    [{ display_name: 'Gemini 4 Hydrogen (High)' }, 'hydrogen', 'high', 'calm', 'high'],
    [{ id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)', effort: 'xhigh' }, 'neon', 'xhigh', 'calm', 'high'],
    [{ display_name: 'Gemini 4 Carbon (Medium)' }, 'carbon', 'medium', 'alert', undefined],
    [{ display_name: 'Gemini 4 Carbon (High)' }, 'carbon', 'high', 'calm', undefined],
  ] as const) {
    const v = collectAntigravityPayload({ model: payload })
    assert.equal(v.session.defaultEffort, defaultEffort)
    const display = antigravityDisplay(v.session)
    assert.equal(model({ v, display, o: DEFAULTS, l: en, t: theme, now: 0 }),
      theme.paint('label', `${name}:`) + theme.paint(color, effort))
  }

  for (const [displayName, variant] of [
    ['Orchestrator (Carbon)', 'carbon'],
    ['Orchestrator (Argon)', 'argon'],
  ] as const) {
    const v = collectAntigravityPayload({ model: { display_name: displayName } })
    assert.equal(
      model({ v, display: antigravityDisplay(v.session), o: DEFAULTS, l: en, t: theme, now: 0 }),
      theme.paint('label', 'orchestrator') + theme.paint('detail', `(${variant})`),
    )
  }
  const fastOrch = collectAntigravityPayload({ model: { display_name: 'Orchestrator (Carbon)' } })
  fastOrch.session.fast = true
  assert.equal(
    model({ v: fastOrch, display: antigravityDisplay(fastOrch.session), o: DEFAULTS, l: en, t: theme, now: 0 }),
    theme.paint('label', 'orchestrator') + theme.paint('detail', '(carbon, fast)'),
  )
})


test('Antigravity quota maps active model group and skips disabled or expired windows', () => {
  const now = Date.parse('2026-11-14T01:00:00Z')
  function draw(payload: AntigravityPayload, o: Partial<Options> = {}) {
    const v = collectAntigravityPayload(payload, { now })
    return limits({ v, display: antigravityDisplay(v.session), o: { ...DEFAULTS, ...o }, l: en, t: plain, now })
  }
  const quota: NonNullable<AntigravityPayload['quota']> = {
    'gemini-5h': { remaining_fraction: 0.96, reset_time: '2026-11-14T05:37:00Z' },
    'gemini-weekly': { remaining_fraction: 0.61, reset_time: '2026-11-20T07:00:00Z' },
    '3p-5h': { remaining_fraction: 0.75, reset_time: '2026-11-14T04:00:00Z' },
    '3p-weekly': { remaining_fraction: 0.15, reset_time: '2026-11-18T01:00:00Z' },
  }

  const gemini = {
    model: { display_name: 'Gemini 4 Carbon (High)', effort: 'high' },
    quota,
  }
  assert.equal(draw(gemini), '5h:4%(4h37m) 7d:39%(6d6h)')
  assert.equal(draw(gemini, { rateLimitsPercent: 'remaining', rateLimitsTime: 'elapsed' }), '5h:96%(23m) 7d:61%(18h0m)')

  const claude = {
    model: { display_name: 'Claude Opus 5.5 (High)', effort: 'high' },
    quota,
  }
  assert.equal(draw(claude), '5h:25%(3h0m) 7d:85%(4d0h)')

  // A known model group with disabled buckets has no quota to display.
  const disabled3p = {
    model: { display_name: 'Claude Opus 5.5 (High)', effort: 'high' },
    quota: {
      'gemini-5h': { remaining_fraction: 0.9, reset_time: '2026-11-14T05:37:00Z' },
      'gemini-weekly': { remaining_fraction: 0.1, reset_time: '2026-11-20T07:00:00Z' },
      '3p-5h': { remaining_fraction: 0.5, disabled: true, reset_time: '2026-11-14T04:00:00Z' },
      '3p-weekly': { remaining_fraction: 0.5, disabled: true, reset_time: '2026-11-18T01:00:00Z' },
    },
  }
  assert.equal(draw(disabled3p), null)

  // Disabled buckets and windows already past reset (`reset_time <= now` or `reset_in_seconds <= 0`)
  // are omitted; custom single suffix falls back cleanly; out-of-range `reset_in_seconds` never throws.
  const fallback = {
    model: { display_name: 'vendor/gateway-model' },
    quota: {
      'enterprise-5h': { remaining_fraction: 0.5, reset_in_seconds: 3600 },
      'enterprise-weekly': { remaining_fraction: 0.2, disabled: true, reset_time: '2026-11-20T01:00:00Z' },
    },
  }
  assert.equal(draw(fallback), '5h:50%(1h0m)')

  const expiredAndHuge = {
    model: { display_name: 'Gemini 4 Carbon (High)', effort: 'high' },
    quota: {
      'gemini-5h': { remaining_fraction: 0.4, reset_in_seconds: 0 },
      'gemini-weekly': { remaining_fraction: 0.3, reset_in_seconds: 1e15 },
      '3p-weekly': { remaining_fraction: 0.05, reset_time: '2026-11-14T00:59:59Z' },
    },
  }
  assert.equal(draw(expiredAndHuge), '7d:70%')
})


test('resolveTranscriptPath handles Antigravity 1.5.8 antigravity-vs-antigravity-cli path mismatch and rejects unsafe IDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-path-'))
  try {
    const id = '169d1dc1-ce47-41ff-a9d2-fdea529d3fd3'
    const cliTranscript = join(root, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(join(cliTranscript, '..'), { recursive: true })
    await writeFile(cliTranscript, '{"step_index":0}\n')

    // Pre-turn payload with empty conversation_id returns null.
    assert.equal(await resolveTranscriptPath({
      conversation_id: '',
      transcript_path: join(root, '.gemini', 'antigravity', 'brain', '.system_generated', 'logs', 'transcript.jsonl'),
    }, { home: root }), null)

    // Traversal IDs, unrelated paths, and dot-segment escapes out of `/brain/<id>/` are rejected.
    assert.equal(await resolveTranscriptPath({
      conversation_id: '../outside',
      transcript_path: cliTranscript,
    }, { home: root }), null)

    const outsideFile = join(root, 'secret.jsonl')
    await writeFile(outsideFile, '{"step_index":0}\n')
    const backslashFile = `${root}/evil\\brain\\${id}\\transcript.jsonl`
    await writeFile(backslashFile, '{"step_index":0}\n').catch(() => {})
    assert.equal(await resolveTranscriptPath({
      conversation_id: id,
      transcript_path: outsideFile,
    }, {}), null)
    // Pass raw unnormalized strings (not `path.join`) so dot-segment and backslash
    // escape attempts reach `resolveTranscriptPath` uncollapsed.
    assert.equal(await resolveTranscriptPath({
      conversation_id: id,
      transcript_path: `${root}/brain/${id}/../../secret.jsonl`,
    }, {}), null)
    assert.equal(await resolveTranscriptPath({
      conversation_id: id,
      transcript_path: `${root}/x\\brain\\${id}\\y/../secret.jsonl`,
    }, {}), null)
    assert.equal(await resolveTranscriptPath({
      conversation_id: id,
      transcript_path: backslashFile,
    }, {}), null)

    // Cross-platform unit checks on Windows drive & UNC containment rules.
    assert.equal(
      resolveContainedTranscriptCandidate(`C:\\Users\\alice\\brain\\${id}\\..\\..\\secret.jsonl`, id, 'win32'),
      null,
    )
    assert.equal(
      resolveContainedTranscriptCandidate(`\\\\brain\\${id}\\secret.jsonl`, id, 'win32'),
      null,
    )
    assert.equal(
      resolveContainedTranscriptCandidate(
        `C:/Users/alice/.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`,
        id,
        'win32',
      ),
      `C:\\Users\\alice\\.gemini\\antigravity\\brain\\${id}\\.system_generated\\logs\\transcript.jsonl`,
    )

    // Antigravity 1.5.8 sends `.gemini/antigravity/brain/<id>/...` while CLI writes `.gemini/antigravity-cli/brain/<id>/...`.
    const reportedIdePath = join(root, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
    assert.equal(await resolveTranscriptPath({
      conversation_id: id,
      transcript_path: reportedIdePath,
    }, { home: root }), cliTranscript)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('readTranscriptState incrementally counts uncached tokens, tools, agents and Antigravity skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-transcript-'))
  try {
    const cacheDir = join(root, 'cache')
    const home = join(root, 'home')
    const customAppData = join(root, 'custom-appdata')
    const workspace = join(root, 'repo')
    const subpkg = join(workspace, 'packages', 'web')
    await mkdir(join(workspace, '.agents'), { recursive: true })
    await mkdir(join(subpkg, '.agents'), { recursive: true })
    await mkdir(join(subpkg, 'local-skills'), { recursive: true })
    await writeFile(join(workspace, '.agents', 'skills.json'), JSON.stringify({
      entries: [{ path: 'tools/team-skills' }],
    }))
    // Subdirectory `.agents/skills.json` checks `declaringDir` first (`local-skills`),
    // falls back to `projectDir` (`root-fallback-skills`), expands `~//` under `home`,
    // and normalizes Windows drive paths without prepending POSIX `process.cwd()`.
    await writeFile(join(subpkg, '.agents', 'skills.json'), JSON.stringify({
      entries: [
        { path: 'local-skills' },
        { path: 'root-fallback-skills' },
        { path: '~//shared-skills' },
        { path: 'C:\\Team\\WinSkills\\..\\CustomSkills' },
      ],
    }))

    const id = 'conv-1'
    const transcript = join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(join(transcript, '..'), { recursive: true })

    const builtinSkill = join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'antigravity_guide', 'SKILL.md')
    const customPluginSkill = join(customAppData, 'builtin', 'plugins', 'core-pack', 'skills', 'helper', 'SKILL.md')
    const dotSkill = join(workspace, '.agents', 'skills', 'deploy', 'SKILL.md')
    const manifestSkill = join(workspace, 'tools', 'team-skills', 'lint', 'SKILL.md')
    const subpkgLocalSkill = join(subpkg, 'local-skills', 'ui', 'SKILL.md')
    const rootFallbackSkill = join(workspace, 'root-fallback-skills', 'ci', 'SKILL.md')
    const homeTildeSkill = join(home, 'shared-skills', 'ops', 'SKILL.md')
    const windowsCustomSkill = 'c:\\Team\\CustomSkills\\ps\\SKILL.md'
    const unrelatedRepoSkill = join(workspace, 'skills', 'claude-only', 'SKILL.md')

    const firstLine = JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-14T00:36:00Z' })
    const lines1 = [
      firstLine,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-14T00:36:02Z',
        input_tokens: 10000,
        cache_read_tokens: 50000,
        output_tokens: 500,
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(builtinSkill), StartLine: '1', EndLine: '50' } },
          // Second chunk read of the same skill in the same turn does not double-count `skills`.
          { name: 'read_file', args: { Path: JSON.stringify(builtinSkill), StartLine: '51', EndLine: '100' } },
          // Reading an ordinary repo file named SKILL.md outside Antigravity roots counts as a tool, not a skill.
          { name: 'read_file', args: { Path: JSON.stringify(unrelatedRepoSkill) } },
          { name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Explorer"', Prompt: '"Check"' } },
          { name: 'run_workflow', args: { Description: '"Fan out"' } },
        ],
      }),
    ].join('\n') + '\n'
    await writeFile(transcript, lines1)

    const ctx = { cwd: subpkg, projectDir: workspace, home, appDataDir: customAppData }
    const s1 = await readTranscriptState(transcript, cacheDir, ctx)
    assert.equal(s1.startedAt, Date.parse('2026-11-14T00:36:00Z'))
    assert.deepEqual(s1.counts, {
      tokens: 10500,
      tools: 5,
      agents: 1,
      skills: 1,
    })
    assert.equal(s1.mutatingToolsSeen, 0)

    // Resume a cache written by a version that tracked workflow runs.
    const cacheFile = cachePath(cacheDir, 'transcript', transcript)
    const cached = JSON.parse(await readFile(cacheFile, 'utf8'))
    cached.counts.workflows = 1
    await writeFile(cacheFile, JSON.stringify(cached))
    assert.deepEqual((await readTranscriptState(transcript, cacheDir, ctx)).counts, s1.counts)

    // Append an incomplete line without trailing newline: held back until `\n` arrives.
    const partialStep = JSON.stringify({
      step_index: 2,
      type: 'USER_INPUT',
      created_at: '2026-11-14T00:37:00Z',
    })
    await appendFile(transcript, partialStep.slice(0, 20))
    const sPartial = await readTranscriptState(transcript, cacheDir, ctx)
    assert.deepEqual(sPartial.counts, s1.counts)

    // Complete step 2 + add turn 2 with swarm add, compaction checkpoint, and declared/workspace/plugin skills.
    const rest = partialStep.slice(20) + '\n' + [
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-14T00:37:05Z',
        input_tokens: 2000,
        cache_read_tokens: 60000,
        output_tokens: 300,
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(builtinSkill) } },
          { name: 'read_file', args: { Path: JSON.stringify(customPluginSkill) } },
          { name: 'read_file', args: { Path: JSON.stringify(dotSkill) } },
          { name: 'read_file', args: { Path: JSON.stringify(manifestSkill) } },
          { name: 'read_file', args: { Path: JSON.stringify(subpkgLocalSkill) } },
          { name: 'read_file', args: { Path: JSON.stringify(rootFallbackSkill) } },
          { name: 'read_file', args: { Path: JSON.stringify(homeTildeSkill) } },
          { name: 'read_file', args: { Path: JSON.stringify(windowsCustomSkill) } },
          { name: 'swarm', args: { action: '"add"', tasks: '["a","b"]' } },
          { name: 'swarm', args: { action: '"status"' } },
          { name: 'write_file', args: { Path: JSON.stringify(join(workspace, 'out.txt')), Content: '"ok"' } },
        ],
      }),
      JSON.stringify({
        step_index: 4,
        type: 'CHECKPOINT',
        created_at: '2026-11-14T00:38:00Z',
        input_tokens: 1000,
        cache_read_tokens: 70000,
        output_tokens: 200,
      }),
    ].join('\n') + '\n'
    await appendFile(transcript, rest)

    const s2 = await readTranscriptState(transcript, cacheDir, ctx)
    assert.deepEqual(s2.counts, {
      tokens: 10500 + 2300 + 1200,
      tools: 5 + 11,
      agents: 1 + 2,
      skills: 1 + 8,
    })
    assert.equal(s2.mutatingToolsSeen, 1)

    // Mid-transcript `/rewind` rewrite: same line 1 and larger total byte length,
    // but modified bytes before `cached.size`. `tailHash` invalidates and replays from byte 0.
    const rewound = [
      firstLine,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-14T00:39:00Z',
        input_tokens: 800,
        output_tokens: 100,
        padding: 'x'.repeat(lines1.length + rest.length + 512),
      }),
    ].join('\n') + '\n'
    await writeFile(transcript, rewound)
    const sRewound = await readTranscriptState(transcript, cacheDir, ctx)
    assert.deepEqual(sRewound.counts, { tokens: 900, tools: 0, agents: 0, skills: 0 })
    assert.equal(sRewound.mutatingToolsSeen, 0)

    // Replacing the transcript with a new conversation resets from byte 0.
    await writeFile(transcript, JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-14T01:00:00Z' }) + '\n')
    const sReset = await readTranscriptState(transcript, cacheDir, ctx)
    assert.equal(sReset.startedAt, Date.parse('2026-11-14T01:00:00Z'))
    assert.deepEqual(sReset.counts, { tokens: 0, tools: 0, agents: 0, skills: 0 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('readCachedVcs honours 5s polling, mutating-tool invalidation, linked worktrees and detached refs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-git-'))
  try {
    const cacheDir = join(root, 'cache')
    const repoDir = join(root, 'repo')
    await mkdir(repoDir, { recursive: true })
    const git = (cwd: string, args: string[]) => exec('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })

    await git(repoDir, ['init', '-b', 'main'])
    await git(repoDir, ['remote', 'add', 'origin', 'https://github.com/zhoufanscut/VArgus.git'])
    await writeFile(join(repoDir, 'a.txt'), 'one\n')
    await git(repoDir, ['add', 'a.txt'])
    await git(repoDir, ['commit', '-m', 'init'])
    await git(repoDir, ['tag', 'v1.0.0'])

    const timing = async (cwd = repoDir): Promise<{ lastEnd: number; lastMs: number }> =>
      JSON.parse(await readFile(cachePath(cacheDir, 'vcs', cwd), 'utf8'))
    const pinShortDuration = async () => {
      const file = cachePath(cacheDir, 'vcs', repoDir)
      const saved = JSON.parse(await readFile(file, 'utf8'))
      await writeFile(file, JSON.stringify({ ...saved, lastMs: 50 }))
    }
    const nextPoll = async (mutating: boolean, cwd = repoDir): Promise<number> => {
      const { lastEnd, lastMs } = await timing(cwd)
      const hold = 10 * lastMs
      return lastEnd + (mutating ? hold : Math.max(POLL_MS, hold))
    }
    const t0 = 1_000_000
    const first = await readCachedVcs(repoDir, 'session-a', 0, cacheDir, t0)
    assert.equal(first.kind, 'git')
    assert.equal(first.repo, 'VArgus')
    assert.equal(first.branch, 'main')
    assert.equal(first.counts?.untracked, 0)
    await pinShortDuration()

    // Create an untracked file; within POLL_MS with no mutating tool, cached counts stay.
    await writeFile(join(repoDir, 'untracked.txt'), 'new\n')
    const toolDue = await nextPoll(true)
    const cachedHit = await readCachedVcs(repoDir, 'session-a', 0, cacheDir, toolDue)
    assert.equal(cachedHit.counts?.untracked, 0)

    // A mutating tool in the same session invalidates the poll window (past 10x lastMs).
    const beforeTool = await readCachedVcs(repoDir, 'session-a', 1, cacheDir, toolDue - 1)
    assert.equal(beforeTool.counts?.untracked, 0)
    const afterTool = await readCachedVcs(repoDir, 'session-a', 1, cacheDir, toolDue)
    assert.equal(afterTool.counts?.untracked, 1)

    // Past POLL_MS, external changes also show without a tool call.
    await rm(join(repoDir, 'untracked.txt'))
    const afterPoll = await readCachedVcs(repoDir, 'session-a', 1, cacheDir, await nextPoll(false))
    assert.equal(afterPoll.counts?.untracked, 0)
    await pinShortDuration()

    // Lowering `mutatingToolsSeen` (after `/rewind`) updates the baseline in cache so the
    // next mutating tool (`0 -> 1`) invalidates once the duration hold expires.
    await readCachedVcs(repoDir, 'session-a', 0, cacheDir, (await timing()).lastEnd)
    await writeFile(join(repoDir, 'after-rewind.txt'), 'new\n')
    const afterRewindTool = await readCachedVcs(repoDir, 'session-a', 1, cacheDir, await nextPoll(true))
    assert.equal(afterRewindTool.counts?.untracked, 1)

    // Backward wall-clock jump (`now < cached.lastEnd`) refreshes instead of freezing.
    await rm(join(repoDir, 'after-rewind.txt'))
    const afterClockJump = await readCachedVcs(repoDir, 'session-a', 1, cacheDir, t0)
    assert.equal(afterClockJump.counts?.untracked, 0)

    // Linked worktree + detached HEAD: worktree add --detach shows short SHA;
    // `git checkout v1.0.0` records the reflog entry and names `v1.0.0`.
    const wtDir = join(root, 'wt-feature')
    await git(repoDir, ['worktree', 'add', '--detach', wtDir, 'v1.0.0'])
    const detachedSha = await readCachedVcs(wtDir, 'session-b', 0, cacheDir, t0 + 20_000)
    assert.equal(detachedSha.worktree, 'wt-feature')
    assert.equal(detachedSha.branch, null)
    assert.match(detachedSha.detached?.name ?? '', /^[0-9a-f]{7}$/)

    await git(wtDir, ['checkout', '-B', 'temp-branch'])
    await git(wtDir, ['checkout', 'v1.0.0'])
    const detachedTag = await readCachedVcs(wtDir, 'session-b', 1, cacheDir, await nextPoll(true, wtDir))
    assert.deepEqual(detachedTag.detached, { name: 'v1.0.0', onBranch: false, operation: null, progress: '' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('readCachedVcs reads SVN working copies outside Git and honours cache invalidation', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-svn-'))
  const savedPath = process.env.PATH
  try {
    const cacheDir = join(root, 'cache')
    const bin = join(root, 'bin')
    const wc = join(root, 'wc')
    const stateFile = join(root, 'status.xml')
    await mkdir(bin, { recursive: true })
    await mkdir(join(wc, '.svn'), { recursive: true })
    await writeFile(stateFile, '<status><target path="."></target></status>')
    const shim = join(bin, 'svn')
    await writeFile(shim, [
      '#!/bin/sh',
      'if [ "$2" = "info" ]; then',
      '  printf \'%s\' \'<info><entry kind="dir" path="." revision="3"><url>https://h/r/agysvn/trunk</url><repository><root>https://h/r</root></repository></entry></info>\'',
      'elif [ "$2" = "status" ]; then',
      `  cat "${stateFile}"`,
      'else exit 1; fi',
    ].join('\n') + '\n')
    await chmod(shim, 0o755)
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`

    const t0 = 2_000_000
    // A legacy v1 VCS cache entry (within POLL_MS, non-backward clock) must be
    // invalidated and upgraded to v2 rather than returning stale kind: null.
    const vcsCacheFile = cachePath(cacheDir, 'vcs', wc)
    await mkdir(cacheDir, { recursive: true })
    await writeFile(vcsCacheFile, JSON.stringify({
      version: 1,
      cwd: wc,
      lastEnd: t0 - 100,
      lastMs: 5,
      mutatingBySession: { 'session-svn': 0 },
      vcs: { kind: null, repo: null, branch: null, detached: null, worktree: null, revision: null, counts: null },
    }))
    const first = await readCachedVcs(wc, 'session-svn', 0, cacheDir, t0)
    assert.equal(first.kind, 'svn')
    assert.equal(first.repo, 'agysvn')
    assert.equal(first.branch, 'trunk')
    assert.equal(first.counts?.modified, 0)
    assert.equal(JSON.parse(await readFile(vcsCacheFile, 'utf8')).version, 2)

    await writeFile(stateFile, '<status><target path="."><entry path="f"><wc-status item="modified" props="none"></wc-status></entry></target></status>')
    assert.equal((await readCachedVcs(wc, 'session-svn', 0, cacheDir, t0 + 500)).counts?.modified, 0)
    assert.equal((await readCachedVcs(wc, 'session-svn', 1, cacheDir, t0 + 2000)).counts?.modified, 1)
  } finally {
    if (savedPath === undefined) delete process.env.PATH
    else process.env.PATH = savedPath
    await rm(root, { recursive: true, force: true })
  }
})


test('parseTerminalWidth floors positive finite numbers >= 1 and rejects sub-1, non-finite, and non-numeric values', () => {
  assert.equal(parseTerminalWidth(80), 80)
  assert.equal(parseTerminalWidth(1), 1)
  assert.equal(parseTerminalWidth(20.7), 20)
  assert.equal(parseTerminalWidth(1.9), 1)
  for (const invalid of [0.5, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '80', null, undefined, true]) {
    assert.equal(parseTerminalWidth(invalid), undefined, `expected undefined for ${String(invalid)}`)
    assert.equal(collectAntigravityPayload({ terminal_width: invalid as unknown as number }).core.columns, undefined)
  }
  assert.equal(collectAntigravityPayload({ terminal_width: 20.7 }).core.columns, 20)
})

test('readTranscriptState handles multi-chunk (>512 KiB) records with split UTF-8 across 256 KiB and partial resumes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-long-'))
  try {
    const cacheDir = join(root, 'cache')
    const skillRoot = join(root, 'skills')
    const transcript = join(root, 'transcript.jsonl')
    const line1 = Buffer.from(JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T00:00:00Z' }) + '\n', 'utf8')
    const prefix = `{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-03T00:00:01Z","input_tokens":400,"output_tokens":75,"tool_calls":[{"name":"read_file","args":{"Path":${JSON.stringify(skillRoot + '/')}`
    // JSON.stringify(skillRoot + '/') ends with `"`, so strip the closing quote to keep building the string value.
    const openPrefix = prefix.slice(0, -1)
    const suffix = `/SKILL.md"}}],"content":"${'x'.repeat(270 * 1024)}"}\n`
    const chunkBytes = 256 * 1024
    const padLen = chunkBytes - Buffer.byteLength(openPrefix, 'utf8') - 1
    assert.ok(padLen > 0)
    const line2 = Buffer.from(openPrefix + 'a'.repeat(padLen) + '中文' + suffix, 'utf8')
    const line3 = Buffer.from(JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-03T00:00:02Z', input_tokens: 20, output_tokens: 5 }) + '\n', 'utf8')

    const prefixBuf = Buffer.concat([line1, line2])
    const splitAt = line1.length + chunkBytes - 1
    assert.equal(prefixBuf[splitAt], 0xe4)
    assert.equal(prefixBuf[splitAt + 1], 0xb8)
    assert.equal(prefixBuf[splitAt + 2], 0xad)

    await writeFile(transcript, prefixBuf.subarray(0, chunkBytes))
    const ctx = { customSkillRoots: [skillRoot] }
    const s1 = await readTranscriptState(transcript, cacheDir, ctx)
    assert.equal(s1.committedBytes, line1.length)
    assert.equal(s1.counts.tokens, 0)
    assert.equal(s1.counts.skills, 0)

    await appendFile(transcript, Buffer.concat([prefixBuf.subarray(chunkBytes), line3.subarray(0, 20)]))
    const s2 = await readTranscriptState(transcript, cacheDir, ctx)
    assert.equal(s2.committedBytes, line1.length + line2.length)
    assert.equal(s2.counts.tokens, 475)
    assert.equal(s2.counts.skills, 1)
    const cached = JSON.parse(await readFile(cachePath(cacheDir, 'transcript', transcript), 'utf8')) as { seenSkillsInTurn: string[] }
    const expectedSkill = normalizePathKey(join(skillRoot, 'a'.repeat(padLen) + '中文', 'SKILL.md'))
    assert.deepEqual(cached.seenSkillsInTurn, [expectedSkill])

    await appendFile(transcript, line3.subarray(20))
    const s3 = await readTranscriptState(transcript, cacheDir, ctx)
    assert.equal(s3.committedBytes, line1.length + line2.length + line3.length)
    assert.equal(s3.counts.tokens, 500)
    assert.equal(s3.counts.skills, 1)

    const s4 = await readTranscriptState(transcript, cacheDir, ctx)
    assert.deepEqual(s4.counts, s3.counts)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readTranscriptState normalizes raw Windows, UNC, root, and trailing-slash skill roots across all sources', async () => {
  assert.equal(normalizePathKey(''), '')
  assert.equal(normalizePathKey('   '), '')
  for (const [raw, expected] of [
    ['C:\\Users\\Demo\\custom-skills\\', 'c:/Users/Demo/custom-skills'],
    ['D:\\', 'd:/'],
    ['/', '/'],
    ['\\\\server\\share\\skills\\', '//server/share/skills'],
  ] as const) {
    assert.equal(normalizePathKey(raw), expected)
    assert.equal(normalizePathKey(expected), expected)
  }
  assert.equal(
    transcriptSkillContextKey({ customSkillRoots: ['', '   ', 'C:\\Users\\Demo\\custom-skills\\', '/opt/demo/custom-skills/'] }),
    transcriptSkillContextKey({ customSkillRoots: ['c:/Users/Demo/custom-skills', '/opt/demo/custom-skills'] }),
  )

  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-roots-'))
  try {
    const cacheDir = join(root, 'cache')
    const wsDir = join(root, 'ws')
    await mkdir(join(wsDir, '.agents'), { recursive: true })
    await writeFile(
      join(wsDir, '.agents', 'skills.json'),
      JSON.stringify({ entries: [{ path: 'D:\\' }, { path: '/' }, { path: '\\\\server\\share\\skills\\' }] }),
    )
    const transcript = join(root, 'transcript.jsonl')
    const lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T00:00:00Z' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T00:00:01Z',
        input_tokens: 100,
        output_tokens: 20,
        tool_calls: [
          { name: 'read_file', args: { Path: 'C:\\Users\\Demo\\custom-skills\\win-skill\\SKILL.md' } },
          { name: 'read_file', args: { Path: '/opt/demo/custom-skills/posix-skill/SKILL.md' } },
          { name: 'read_file', args: { Path: 'D:\\top-skill\\SKILL.md' } },
          { name: 'read_file', args: { Path: '\\\\server\\share\\skills\\unc-skill\\SKILL.md' } },
          { name: 'read_file', args: { Path: '/posix-root-skill/SKILL.md' } },
          { name: 'read_file', args: { Path: join(process.cwd(), 'cwd-unrelated', 'SKILL.md') } },
          { name: 'read_file', args: { Path: 'D:\\SKILL.md' } },
        ],
      }),
    ]
    await writeFile(transcript, lines.join('\n') + '\n', 'utf8')

    const rawRoots = ['', '   ', 'C:\\Users\\Demo\\custom-skills\\', '/opt/demo/custom-skills/', 'D:\\', '\\\\server\\share\\skills\\']
    const s1 = await readTranscriptState(transcript, join(cacheDir, 'direct'), { customSkillRoots: rawRoots })
    assert.equal(s1.counts.skills, 4)

    const s2 = await readTranscriptState(transcript, join(cacheDir, 'resolver'), {
      resolveSkillRoots: async () => rawRoots,
    })
    assert.equal(s2.counts.skills, 4)

    const s3 = await readTranscriptState(transcript, join(cacheDir, 'manifest-direct'), { cwd: wsDir, projectDir: wsDir })
    assert.equal(s3.counts.skills, 3)

    const s4 = await readTranscriptState(transcript, join(cacheDir, 'manifest-resolver'), {
      cwd: wsDir,
      projectDir: wsDir,
      resolveSkillRoots: () => collectDeclaredSkillRoots({ cwd: wsDir, projectDir: wsDir }),
    })
    assert.equal(s4.counts.skills, 3)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


