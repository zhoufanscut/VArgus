import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { fixtureCheckout } from '../checkout.mts'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { renderAntigravityStatusLine } from '../../src/cli/antigravity.ts'
import { type AntigravityPayload } from '../../src/hosts/antigravity/collect.ts'
import { cachePath } from '../../src/hosts/antigravity/cache.ts'
import { DEFAULTS } from '../../src/options.ts'
import { stringWidth } from '../../src/render/width.ts'
import { makeTheme } from '../../src/theme/index.ts'

const exec = promisify(execFile)
test('a failed Antigravity refresh retains the same conversation’s last row until recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-agy-stale-'))
  const cacheDir = join(dir, 'cache'), brain = join(dir, 'brain', 'alpha')
  const runtime = { cacheDir, home: dir, noColor: true, isWsl: false, givenOptions: { repo: false, branch: false, status: false } }
  const transcript = join(brain, 'transcript.jsonl')
  const payload = { conversation_id: 'alpha', model: 'gemini-4-carbon', cwd: '/repo', transcript_path: transcript }
  const transcriptCache = cachePath(cacheDir, 'transcript', transcript)
  try {
    await mkdir(brain, { recursive: true })
    await writeFile(transcript, '{}\n')
    const healthy = await renderAntigravityStatusLine(payload, runtime)
    const saved = await readFile(transcriptCache, 'utf8')
    // The next incremental read cannot restore this damaged skill list.
    await writeFile(transcriptCache, JSON.stringify({ ...JSON.parse(saved), seenSkillsInTurn: 42 }))
    await appendFile(transcript, '{}\n')
    assert.equal(await renderAntigravityStatusLine(payload, runtime), healthy + ' | ⌛stale')
    const other = await renderAntigravityStatusLine({ ...payload, conversation_id: 'beta', model: 'gemini-4-argon' }, runtime)
    assert.match(other, /argon/)
    assert.doesNotMatch(other, /carbon|stale/)
    assert.equal(await renderAntigravityStatusLine(payload, runtime), healthy + ' | ⌛stale')
    await writeFile(transcriptCache, saved)
    assert.equal(await renderAntigravityStatusLine(payload, runtime), healthy)
    // Styled and WSL stale rows carry the theme separator/label and `!:stale`.
    const wslRuntime = { ...runtime, noColor: false, isWsl: true }
    const healthyWsl = await renderAntigravityStatusLine(payload, wslRuntime)
    await writeFile(transcriptCache, JSON.stringify({ ...JSON.parse(saved), seenSkillsInTurn: 42 }))
    await appendFile(transcript, '{}\n')
    const theme = makeTheme('agy-tokyonight', false)
    assert.equal(
      await renderAntigravityStatusLine(payload, wslRuntime),
      healthyWsl + theme.paint('sep', ' | ') + theme.paint('label', '!:stale'),
    )
  } finally { await rm(dir, { recursive: true, force: true }) }
})


test('Antigravity row cache v3 trims stale rows in DROP_ORDER without splitting ` | `, falls back on v2/v1 caches, and rejects empty caches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-agy-pipe-'))
  try {
    const cacheDir = join(dir, 'cache')
    const home = join(dir, 'home')
    const folderCwd = join(home, 'a | b')
    const folderLabel = join('~', 'a | b')
    const folderTranscript = join(home, '.gemini', 'antigravity-cli', 'brain', 'folder', '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(join(folderTranscript, '..'), { recursive: true })
    await writeFile(folderTranscript, '{}\n')

    const folderOptions = { model: false, rateLimits: false, context: false, tokens: false, session: true, callCounts: false, repo: false, branch: false, status: false }
    const folderRuntime = { cacheDir, home, noColor: true, isWsl: false, givenOptions: folderOptions }
    const folderPayload: AntigravityPayload = {
      conversation_id: 'folder',
      model: 'claude-opus-5-5',
      cwd: folderCwd,
      transcript_path: folderTranscript,
      terminal_width: 17,
    }
    const healthyFolder = await renderAntigravityStatusLine(folderPayload, folderRuntime)
    assert.equal(healthyFolder, `  ${folderLabel}`)

    const folderKey = JSON.stringify([process.env.ANTIGRAVITY_APP_DATA_DIR, home, 'folder', folderCwd, { ...DEFAULTS, ...folderOptions }, true, false])
    const folderRowCache = cachePath(cacheDir, 'row', folderKey)
    assert.deepEqual(JSON.parse(await readFile(folderRowCache, 'utf8')), { version: 3, parts: [{ key: 'folder', text: folderLabel }] })

    const folderTranscriptCache = cachePath(cacheDir, 'transcript', folderTranscript)
    const savedFolderTranscript = await readFile(folderTranscriptCache, 'utf8')
    await writeFile(folderTranscriptCache, JSON.stringify({ ...JSON.parse(savedFolderTranscript), seenSkillsInTurn: 42 }))
    await appendFile(folderTranscript, '{}\n')
    assert.equal(await renderAntigravityStatusLine(folderPayload, folderRuntime), '  ⌛stale')

    const repoDir = join(home, 'repo')
    const repoName = 'alpha | beta_long_suffix'
    await mkdir(repoDir)
    await exec('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
    await exec('git', ['remote', 'add', 'origin', `https://example.invalid/${repoName}.git`], { cwd: repoDir })
    await writeFile(join(repoDir, 'dirty.txt'), 'x\n')

    const repoTranscript = join(home, '.gemini', 'antigravity-cli', 'brain', 'repo', '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(join(repoTranscript, '..'), { recursive: true })
    await writeFile(repoTranscript, '{}\n')
    const repoOptions = { rateLimits: false, tokens: true, session: false, callCounts: false, repo: true, branch: true, status: true }
    const repoRuntime = { ...folderRuntime, givenOptions: repoOptions }
    const repoPayload: AntigravityPayload = {
      conversation_id: 'repo',
      model: { display_name: 'Claude Opus 5.5 (High)', effort: 'high' },
      cwd: repoDir,
      transcript_path: repoTranscript,
      terminal_width: 120,
    }
    const beforeRepo = `  ${join('~', 'repo')} | opus:high | ctx:0%`
    const expectedRepo = `${beforeRepo} | repo:${repoName} | branch:main | ?1`
    assert.equal(await renderAntigravityStatusLine(repoPayload, repoRuntime), expectedRepo)

    const repoTranscriptCache = cachePath(cacheDir, 'transcript', repoTranscript)
    await writeFile(repoTranscriptCache, JSON.stringify({ ...JSON.parse(await readFile(repoTranscriptCache, 'utf8')), seenSkillsInTurn: 42 }))
    await appendFile(repoTranscript, '{}\n')
    // On stale overflow, DROP_ORDER drops repo first and keeps branch + status intact.
    assert.equal(
      await renderAntigravityStatusLine({ ...repoPayload, terminal_width: stringWidth(expectedRepo) }, repoRuntime),
      `${beforeRepo} | branch:main | ?1 | ⌛stale`,
    )

    // Legacy v2 string-array cache falls back on error and upgrades to v3 on recovery.
    await writeFile(folderRowCache, JSON.stringify({ version: 2, parts: ['~/x', 'opus'] }))
    assert.equal(await renderAntigravityStatusLine(folderPayload, folderRuntime), '  ~/x | ⌛stale')
    await writeFile(folderTranscriptCache, savedFolderTranscript)
    assert.equal(await renderAntigravityStatusLine(folderPayload, folderRuntime), healthyFolder)
    assert.deepEqual(JSON.parse(await readFile(folderRowCache, 'utf8')), { version: 3, parts: [{ key: 'folder', text: folderLabel }] })

    // Legacy v1 string row cache falls back on error and upgrades to v3 on recovery.
    await writeFile(folderRowCache, JSON.stringify('  ~/x | opus'))
    await writeFile(folderTranscriptCache, JSON.stringify({ ...JSON.parse(savedFolderTranscript), seenSkillsInTurn: 42 }))
    await appendFile(folderTranscript, '{}\n')
    assert.equal(await renderAntigravityStatusLine(folderPayload, folderRuntime), '  ~/x | ⌛stale')
    await writeFile(folderTranscriptCache, savedFolderTranscript)
    assert.equal(await renderAntigravityStatusLine(folderPayload, folderRuntime), healthyFolder)
    assert.deepEqual(JSON.parse(await readFile(folderRowCache, 'utf8')), { version: 3, parts: [{ key: 'folder', text: folderLabel }] })

    // Empty or malformed v3 caches rethrow on failure instead of returning blank or untyped rows.
    for (const bad of [
      { version: 3, parts: [] },
      { version: 3, parts: [{ key: 'bogus', text: '~/x' }] },
      { version: 3, parts: [{ key: 'folder', text: 123 }] },
      { version: 3, parts: ['~/x'] },
    ]) {
      await writeFile(folderRowCache, JSON.stringify(bad))
      await writeFile(folderTranscriptCache, JSON.stringify({ ...JSON.parse(savedFolderTranscript), seenSkillsInTurn: 42 }))
      await appendFile(folderTranscript, '{}\n')
      await assert.rejects(() => renderAntigravityStatusLine(folderPayload, folderRuntime))
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})


test('a real linked worktree with a separator cannot leave half a branch in a stale row', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'vargus-pipe-worktree-'))
  try {
    const name = 'alpha | beta_long_suffix'
    const base = join(dir, 'base'), linked = join(dir, name)
    await exec('git', ['init', '-q', '-b', 'main-base', base])
    await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '--no-gpg-sign', '-m', 'base'], { cwd: base })
    await exec('git', ['worktree', 'add', '-b', 'main', linked], { cwd: base })
    const oldAdmin = (await exec('git', ['rev-parse', '--absolute-git-dir'], { cwd: linked })).stdout.trimEnd()
    const adminRoot = join(base, '.git', 'worktrees'), admin = join(adminRoot, name)
    assert.equal(dirname(oldAdmin), adminRoot)
    if (oldAdmin !== admin) {
      await rename(oldAdmin, admin)
      await writeFile(join(linked, '.git'), `gitdir: ${admin}\n`)
    }
    const transcript = join(dir, '.gemini', 'antigravity-cli', 'brain', 'wt', '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(dirname(transcript), { recursive: true })
    await writeFile(transcript, '{}\n')
    const runtime = { home: dir, cacheDir: join(dir, 'cache'), isWsl: false, noColor: true, givenOptions: {
      folder: false, model: false, rateLimits: false, context: false, tokens: false, session: false, callCounts: false, repo: false, status: false,
    } }
    const branch = `branch:main(wt:${name})`
    const width = stringWidth(branch)
    const payload = { conversation_id: 'wt', cwd: linked, transcript_path: transcript, terminal_width: width + 2 }
    assert.equal(await renderAntigravityStatusLine(payload, runtime), `  ${branch}`)
    const cached = cachePath(runtime.cacheDir, 'transcript', transcript)
    await writeFile(cached, JSON.stringify({ ...JSON.parse(await readFile(cached, 'utf8')), seenSkillsInTurn: 42 }))
    await appendFile(transcript, '{}\n')
    assert.ok(stringWidth('branch:main(wt:alpha | ⌛stale') <= width)
    assert.equal(await renderAntigravityStatusLine(payload, runtime), '  ⌛stale')
  } finally { await rm(dir, { recursive: true, force: true }) }
})


test('vargus statusline CLI renders end-to-end with themes, config, NO_COLOR, WSL labels and terminal_width', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vargus-agy-cli-'))
  try {
    const id = '39f30479-0e87-4a15-9bd3-b11ad9452046'
    const home = join(root, 'home')
    const workspace = join(home, 'proj', 'demo')
    const expectedPath = `  ${join('~', 'proj', 'demo')}`
    const givenOptions = { repo: false, branch: false, status: false }
    await mkdir(workspace, { recursive: true })
    const transcript = join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(join(transcript, '..'), { recursive: true })
    const startedIso = new Date(Date.now() - 24 * 60_000).toISOString()
    await writeFile(transcript, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: startedIso }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: startedIso,
        input_tokens: 12000,
        output_tokens: 400,
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"' } }],
      }),
    ].join('\n') + '\n')
    // Touch an old cache file to exercise cache pruning without error.
    const cacheDir = join(root, 'cache')
    await mkdir(cacheDir, { recursive: true })
    const staleFile = join(cacheDir, 'stale.json')
    await writeFile(staleFile, '{}')
    const oldTime = new Date(Date.now() - 48 * 3600_000)
    await utimes(staleFile, oldTime, oldTime)

    const payload: AntigravityPayload = {
      cwd: workspace,
      session_id: id,
      conversation_id: id,
      transcript_path: join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'),
      model: { id: 'Gemini 4 Carbon (High)', display_name: 'Gemini 4 Carbon (High)', effort: 'high' },
      workspace: { current_dir: workspace, project_dir: workspace },
      context_window: {
        total_input_tokens: 209715,
        total_output_tokens: 400,
        current_usage: { input_tokens: 2669, cache_read_input_tokens: 8113, cache_creation_input_tokens: 0, output_tokens: 1 },
        context_window_size: 1048576,
        used_percentage: 20,
      },
      quota: {
        'gemini-5h': { remaining_fraction: 0.96, reset_in_seconds: 16620 },
        'gemini-weekly': { remaining_fraction: 0.61, reset_in_seconds: 453600 },
      },
      terminal_width: 200,
    }

    const wslLine = await renderAntigravityStatusLine(payload, {
      home,
      isWsl: true,
      noColor: true,
      cacheDir,
      givenOptions,
    })
    const expectedReadings = `${expectedPath} | carbon:high | 5h:4%(4h37m) 7d:39%(5d6h) | ctx:20% | token:12.4k(75.2%)`
    assert.equal(wslLine, `${expectedReadings} | session:24m | T:1`)

    // At 32 columns (30 after leading padding), folder drops before model and context.
    const narrowLine = await renderAntigravityStatusLine({ ...payload, terminal_width: 32 }, {
      home,
      noColor: true,
      cacheDir,
      givenOptions,
    })
    assert.equal(narrowLine, '  carbon:high | ctx:20%')

    // `terminal_width` reserves 2 columns for leading padding (`22 - 2 = 20 < 21`),
    // dropping `ctx:20%` and keeping `model` as the last survivor so the indented row never wraps.
    const tightLine = await renderAntigravityStatusLine({ ...payload, terminal_width: 22 }, {
      home,
      noColor: true,
      cacheDir,
      givenOptions,
    })
    assert.equal(tightLine, '  carbon:high')

    // Subprocess check through bin/vargus statusline with --config and --theme.
    const configPath = join(root, 'explicit options.jsonc')
    await writeFile(configPath, '/* explicit file */ ' + JSON.stringify({ ...givenOptions, callCounts: false, session: false, model: true }))
    const install = await fixtureCheckout(root)
    const windows = process.platform === 'win32'
    const bin = join(install, 'bin', windows ? 'vargus.cmd' : 'vargus')
    const runStatusline = (args: string[], input: string | Buffer, extraEnv: NodeJS.ProcessEnv = {}) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
        const argv = ['statusline', ...args]
        const child = spawn(windows ? (process.env.ComSpec ?? 'cmd.exe') : bin,
          windows ? ['/d', '/s', '/c', `"${[bin, ...argv].map(arg => `"${arg}"`).join(' ')}"`] : argv, {
          env: { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: windows,
        })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', d => { stdout += d })
        child.stderr.on('data', d => { stderr += d })
        child.on('error', reject)
        child.on('close', code => resolvePromise({ code, stdout, stderr }))
        if (typeof input === 'string') child.stdin.end(input)
        else {
          for (let offset = 0; offset < input.length; offset += 2) child.stdin.write(input.subarray(offset, offset + 2))
          child.stdin.end()
        }
      })

    await writeFile(join(install, 'vargus.jsonc'), '// checkout default\n' + JSON.stringify({ ...givenOptions, model: false }))
    const fromCheckout = await runStatusline([], JSON.stringify(payload), { NO_COLOR: '1' })
    assert.equal(fromCheckout.code, 0, fromCheckout.stderr)
    assert.match(fromCheckout.stdout, /ctx:20%/)
    assert.doesNotMatch(fromCheckout.stdout, /carbon/)

    // Checkout customTheme applies by default; --theme overrides it; --config can supply customTheme and obeys flag order.
    await writeFile(join(install, 'vargus.jsonc'), JSON.stringify({ ...givenOptions, customTheme: { label: '#112233' } }))
    const customCheckout = await runStatusline([], JSON.stringify(payload), { NO_COLOR: '' })
    assert.equal(customCheckout.code, 0, customCheckout.stderr)
    assert.ok(customCheckout.stdout.includes('\x1b[38;2;17;34;51m'))

    const themeOverridesCustom = await runStatusline(['--theme', 'daylight'], JSON.stringify(payload), { NO_COLOR: '' })
    assert.equal(themeOverridesCustom.code, 0, themeOverridesCustom.stderr)
    assert.ok(!themeOverridesCustom.stdout.includes('\x1b[38;2;17;34;51m'))
    assert.ok(themeOverridesCustom.stdout.includes(makeTheme('daylight', false).paint('label', 'ctx:')))

    const customConfigPath = join(root, 'custom-theme.jsonc')
    await writeFile(customConfigPath, JSON.stringify({ ...givenOptions, theme: 'graphite', customTheme: { label: '#445566' } }))
    const configWithCustom = await runStatusline(['--config', customConfigPath], JSON.stringify(payload), { NO_COLOR: '' })
    assert.equal(configWithCustom.code, 0, configWithCustom.stderr)
    assert.ok(configWithCustom.stdout.includes('\x1b[38;2;68;85;102m'))

    const themeAfterConfig = await runStatusline(['--config', customConfigPath, '--theme', 'daylight'], JSON.stringify(payload), { NO_COLOR: '' })
    assert.equal(themeAfterConfig.code, 0, themeAfterConfig.stderr)
    assert.ok(!themeAfterConfig.stdout.includes('\x1b[38;2;68;85;102m'))
    assert.ok(themeAfterConfig.stdout.includes(makeTheme('daylight', false).paint('label', 'ctx:')))

    const configAfterTheme = await runStatusline(['--theme', 'daylight', '--config', customConfigPath], JSON.stringify(payload), { NO_COLOR: '' })
    assert.equal(configAfterTheme.code, 0, configAfterTheme.stderr)
    assert.ok(configAfterTheme.stdout.includes('\x1b[38;2;68;85;102m'))

    // Broken checkout vargus.jsonc renders [CONFIG ERR] in alert on stdout (exit 0), fits terminal_width, and recovers when fixed.
    await writeFile(join(install, 'vargus.jsonc'), '{broken')
    const brokenColored = await runStatusline([], JSON.stringify(payload), { NO_COLOR: '' })
    assert.equal(brokenColored.code, 0, brokenColored.stderr)
    assert.ok(brokenColored.stdout.includes('\x1b[38;2;247;118;142m[CONFIG ERR] vargus.jsonc:'))
    const brokenPlain = await runStatusline([], JSON.stringify(payload), { NO_COLOR: '1' })
    assert.equal(brokenPlain.code, 0, brokenPlain.stderr)
    assert.ok(!brokenPlain.stdout.includes('\x1b['))
    assert.match(brokenPlain.stdout, /^  \[CONFIG ERR\] vargus\.jsonc: /)
    const brokenNarrow = await runStatusline([], JSON.stringify({ ...payload, terminal_width: 24 }), { NO_COLOR: '1' })
    assert.equal(brokenNarrow.code, 0, brokenNarrow.stderr)
    assert.equal(brokenNarrow.stdout.replace(/\r?\n$/, ''), '  [CONFIG ERR] vargus...')

    await writeFile(join(install, 'vargus.jsonc'), '// checkout default\n' + JSON.stringify({ ...givenOptions, model: false }))
    const colored = await runStatusline(['--theme', 'agy-tokyonight', '--config', configPath], JSON.stringify(payload), { NO_COLOR: '' })
    assert.equal(colored.code, 0, colored.stderr)
    assert.match(colored.stdout, /carbon/)
    assert.ok(colored.stdout.includes('\x1b[38;2;'), 'expected 24-bit ANSI SGR output')
    assert.ok(!colored.stdout.includes('session:'), 'config should disable session fragment')
    assert.ok(!colored.stdout.includes('🔧'), 'config should disable callCounts fragment')

    const noColor = await runStatusline(['--config', configPath], JSON.stringify(payload), { NO_COLOR: '1' })
    assert.equal(noColor.code, 0, noColor.stderr)
    assert.ok(!noColor.stdout.includes('\x1b['), 'NO_COLOR must strip all ANSI codes')
    assert.equal(noColor.stdout.replace(/\r?\n$/, ''), expectedReadings)

    // Empty stdin and JSON array payloads exit 0 quietly so Antigravity never counts them as failures.
    const emptyRes = await runStatusline([], '')
    assert.equal(emptyRes.code, 0)
    assert.equal(emptyRes.stdout, '')
    const arrayRes = await runStatusline([], '[]')
    assert.equal(arrayRes.code, 0)
    assert.equal(arrayRes.stdout, '')

    // Multi-byte UTF-8 paths split mid-codepoint across stdin chunks decode cleanly without U+FFFD.
    const utf8Cwd = join(home, '项目🚀')
    const utf8Payload = Buffer.from(JSON.stringify({
      cwd: utf8Cwd,
      workspace: { current_dir: utf8Cwd, project_dir: utf8Cwd },
      model: { display_name: 'Gemini 4 Carbon (High)', effort: 'high' },
      terminal_width: 120,
    }), 'utf8')
    const chunkedUtf8 = await runStatusline(['--config', configPath], utf8Payload, { NO_COLOR: '1' })
    assert.equal(chunkedUtf8.code, 0, chunkedUtf8.stderr)
    assert.ok(chunkedUtf8.stdout.startsWith(`  ${join('~', '项目🚀')} | carbon:high`), `got: ${chunkedUtf8.stdout}`)
    assert.ok(!chunkedUtf8.stdout.includes('\ufffd'), 'must not corrupt split UTF-8 byte sequences')

    // Bad flag exits non-zero with a clear error.
    const badFlag = await runStatusline(['--bogus', '1'], '{}')
    assert.equal(badFlag.code, 1)
    assert.match(badFlag.stderr, /Unknown VArgus option: --bogus/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('Antigravity auto theme resolves to agy-tokyonight on healthy and stale rows, allows overrides, and falls back to graphite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-agy-auto-theme-'))
  const cacheDir = join(dir, 'cache'), brain = join(dir, 'brain', 'alpha')
  const transcript = join(brain, 'transcript.jsonl')
  const baseOpts = { model: true, folder: false, rateLimits: false, context: false, tokens: false, session: true, callCounts: false, repo: false, branch: false, status: false }
  const payload = { conversation_id: 'alpha', model: 'gemini-4-carbon', cwd: dir, transcript_path: transcript }
  try {
    await mkdir(brain, { recursive: true })
    await writeFile(transcript, '{}\n')
    const agy = makeTheme('agy-tokyonight', false)
    const graphite = makeTheme('graphite', false)

    const defaultRow = await renderAntigravityStatusLine(payload, { cacheDir, home: dir, noColor: false, isWsl: false, givenOptions: baseOpts })
    assert.equal(defaultRow, '  ' + agy.paint('label', 'carbon'))

    const autoRow = await renderAntigravityStatusLine(payload, { cacheDir, home: dir, noColor: false, isWsl: false, givenOptions: { ...baseOpts, theme: ' Auto ' } })
    assert.equal(autoRow, defaultRow)

    const transcriptCache = cachePath(cacheDir, 'transcript', transcript)
    const saved = await readFile(transcriptCache, 'utf8')
    await writeFile(transcriptCache, JSON.stringify({ ...JSON.parse(saved), seenSkillsInTurn: 42 }))
    await appendFile(transcript, '{}\n')
    const staleRow = await renderAntigravityStatusLine(payload, { cacheDir, home: dir, noColor: false, isWsl: false, givenOptions: baseOpts })
    assert.equal(staleRow, defaultRow + agy.paint('sep', ' | ') + agy.paint('label', '⌛stale'))

    await writeFile(transcriptCache, saved)
    const explicitRow = await renderAntigravityStatusLine(payload, { cacheDir, home: dir, noColor: false, isWsl: false, givenOptions: { ...baseOpts, theme: 'graphite' } })
    assert.equal(explicitRow, '  ' + graphite.paint('label', 'carbon'))

    const unknownRow = await renderAntigravityStatusLine(payload, { cacheDir, home: dir, noColor: false, isWsl: false, givenOptions: { ...baseOpts, theme: 'nope' } })
    assert.equal(unknownRow, explicitRow)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('Antigravity renders customTheme overlays, keeps stale fallback styled, and isolates row caches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-agy-custom-theme-'))
  const cacheDir = join(dir, 'cache'), brain = join(dir, 'brain', 'alpha')
  const transcript = join(brain, 'transcript.jsonl')
  const baseOpts = { model: true, folder: false, rateLimits: false, context: false, tokens: false, session: true, callCounts: false, repo: false, branch: false, status: false }
  const payload = { conversation_id: 'alpha', model: 'gemini-4-carbon', cwd: dir, transcript_path: transcript }
  try {
    await mkdir(brain, { recursive: true })
    await writeFile(transcript, '{}\n')

    const agy = makeTheme('agy-tokyonight', false)
    const custom = makeTheme('auto', false, 'agy-tokyonight', { label: '#112233', sep: '#445566' })

    const baseRow = await renderAntigravityStatusLine(payload, { cacheDir, home: dir, noColor: false, isWsl: false, givenOptions: baseOpts })
    assert.equal(baseRow, '  ' + agy.paint('label', 'carbon'))

    const customRow = await renderAntigravityStatusLine(payload, {
      cacheDir,
      home: dir,
      noColor: false,
      isWsl: false,
      givenOptions: { ...baseOpts, customTheme: { label: '#112233', sep: '#445566' } },
    })
    assert.equal(customRow, '  ' + custom.paint('label', 'carbon'))
    assert.notEqual(customRow, baseRow)

    const transcriptCache = cachePath(cacheDir, 'transcript', transcript)
    const saved = await readFile(transcriptCache, 'utf8')
    await writeFile(transcriptCache, JSON.stringify({ ...JSON.parse(saved), seenSkillsInTurn: 42 }))
    await appendFile(transcript, '{}\n')

    const staleCustom = await renderAntigravityStatusLine(payload, {
      cacheDir,
      home: dir,
      noColor: false,
      isWsl: false,
      givenOptions: { ...baseOpts, customTheme: { label: '#112233', sep: '#445566' } },
    })
    assert.equal(staleCustom, customRow + custom.paint('sep', ' | ') + custom.paint('label', '⌛stale'))
    const staleBase = await renderAntigravityStatusLine(payload, { cacheDir, home: dir, noColor: false, isWsl: false, givenOptions: baseOpts })
    assert.equal(staleBase, baseRow + agy.paint('sep', ' | ') + agy.paint('label', '⌛stale'))

    const errRow = await renderAntigravityStatusLine(payload, {
      cacheDir,
      home: dir,
      noColor: false,
      isWsl: false,
      configError: new SyntaxError('bad json'),
    })
    assert.equal(errRow, '  ' + agy.paint('alert', '[CONFIG ERR] vargus.jsonc: bad json'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('Antigravity parses fractional, non-finite, and string terminal_width identically across normal, configError, and stale paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-agy-width-'))
  try {
    const cacheDir = join(dir, 'cache')
    const home = join(dir, 'home')
    const cwd = join(home, 'demo')
    const expectedFolder = join('~', 'demo')
    const transcript = join(home, '.gemini', 'antigravity-cli', 'brain', 'width', '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(cwd, { recursive: true })
    await mkdir(dirname(transcript), { recursive: true })
    await writeFile(transcript, '{}\n')

    const givenOptions = {
      folder: true,
      model: true,
      rateLimits: false,
      context: true,
      tokens: false,
      session: true,
      callCounts: false,
      repo: false,
      branch: false,
      status: false,
    }
    const runtime = { cacheDir, home, noColor: true, isWsl: false, givenOptions }
    const basePayload: AntigravityPayload = {
      conversation_id: 'width',
      cwd,
      transcript_path: transcript,
      model: { display_name: 'Gemini 4 Carbon (High)', effort: 'high' },
      context_window: { context_window_size: 1000, used_percentage: 20 },
    }

    const fullNormal = `  ${expectedFolder} | carbon:high | ctx:20%`
    const fullError = '  [CONFIG ERR] vargus.jsonc: bad json'
    const fullStale = `${fullNormal} | ⌛stale`
    const errRuntime = { ...runtime, configError: new SyntaxError('bad json') }

    // Seed row + transcript caches and check normal render width parsing.
    assert.equal(await renderAntigravityStatusLine(basePayload, runtime), fullNormal)
    assert.equal(await renderAntigravityStatusLine({ ...basePayload, terminal_width: 25.7 }, runtime), '  carbon:high | ctx:20%')
    assert.equal(await renderAntigravityStatusLine({ ...basePayload, terminal_width: 22.7 }, runtime), '  carbon:high')
    for (const ignored of ['10', 0.5, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(
        await renderAntigravityStatusLine({ ...basePayload, terminal_width: ignored as unknown as number }, runtime),
        fullNormal,
        `normal path should ignore terminal_width=${String(ignored)}`,
      )
    }

    // configError path: floats floor before subtracting padding; strings, sub-1, and non-finite widths are unconstrained.
    assert.equal(
      await renderAntigravityStatusLine({ ...basePayload, terminal_width: 5.5 }, errRuntime),
      await renderAntigravityStatusLine({ ...basePayload, terminal_width: 5 }, errRuntime),
    )
    assert.equal(await renderAntigravityStatusLine({ ...basePayload, terminal_width: 5.5 }, errRuntime), '  [CO')
    assert.equal(await renderAntigravityStatusLine({ ...basePayload, terminal_width: 24.7 }, errRuntime), '  [CONFIG ERR] vargus...')
    assert.equal(await renderAntigravityStatusLine({ ...basePayload, terminal_width: 2.7 }, errRuntime), '')
    for (const ignored of ['24', 0.5, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(
        await renderAntigravityStatusLine({ ...basePayload, terminal_width: ignored as unknown as number }, errRuntime),
        fullError,
        `configError path should ignore terminal_width=${String(ignored)}`,
      )
    }

    // Stale fallback path: force collection failure after caching fullNormal.
    const transcriptCache = cachePath(cacheDir, 'transcript', transcript)
    const savedTranscript = await readFile(transcriptCache, 'utf8')
    await writeFile(transcriptCache, JSON.stringify({ ...JSON.parse(savedTranscript), seenSkillsInTurn: 42 }))
    await appendFile(transcript, '{}\n')

    assert.equal(
      await renderAntigravityStatusLine({ ...basePayload, terminal_width: 33.7 }, runtime),
      '  carbon:high | ctx:20% | ⌛stale',
    )
    assert.equal(
      await renderAntigravityStatusLine({ ...basePayload, terminal_width: 32.7 }, runtime),
      '  carbon:high | ⌛stale',
    )
    assert.equal(
      await renderAntigravityStatusLine({ ...basePayload, terminal_width: 2.7 }, runtime),
      '  ⌛stale',
    )
    for (const ignored of ['10', 0.5, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(
        await renderAntigravityStatusLine({ ...basePayload, terminal_width: ignored as unknown as number }, runtime),
        fullStale,
        `stale path should ignore terminal_width=${String(ignored)}`,
      )
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

