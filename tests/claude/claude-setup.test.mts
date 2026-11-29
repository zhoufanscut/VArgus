import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { installClaude, isCurrentVargusReader, removeClaude, resolveClaudePaths } from '../../src/cli/claude-setup.ts'

const exec = promisify(execFile)
const entry = resolve('src/cli.ts')
const checkout = resolve('.')
const id = 'vargus@vargus'

// The shim records argv and saves the keys the Claude plugin command writes.
const claude = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.CLAUDE_CALLS, JSON.stringify(args) + '\\n')
if (process.env.CLAUDE_CALL_DETAILS) {
  fs.appendFileSync(process.env.CLAUDE_CALL_DETAILS, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')
}
const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json')
const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
const state = process.env.CLAUDE_STATE && fs.existsSync(process.env.CLAUDE_STATE)
  ? JSON.parse(fs.readFileSync(process.env.CLAUDE_STATE, 'utf8'))
  : {}
if (args[1] === 'marketplace' && args[2] === 'list') {
  const markets = state.marketplaces ?? Object.entries(settings.extraKnownMarketplaces ?? {}).map(([name, market]) => ({ name, ...market.source }))
  console.log(JSON.stringify(markets))
} else if (args[1] === 'marketplace' && args[2] === 'remove') {
  if (settings.extraKnownMarketplaces) delete settings.extraKnownMarketplaces[args[3]]
  fs.writeFileSync(file, JSON.stringify(settings) + '\\n')
  console.log(JSON.stringify({ command: 'marketplace-remove', outcome: 'ok', marketplace: args[3] }))
} else if (args[1] === 'list') {
  const plugins = [...(state.extraPlugins ?? [])]
  if (settings.enabledPlugins?.['vargus@vargus'] !== undefined) {
    plugins.unshift({ id: 'vargus@vargus', version: '0.9.0', scope: 'user', enabled: settings.enabledPlugins['vargus@vargus'] })
  }
  console.log(JSON.stringify(plugins))
} else if (args[1] === 'uninstall') {
  if (settings.enabledPlugins) delete settings.enabledPlugins[args[2]]
  fs.writeFileSync(file, JSON.stringify(settings) + '\\n')
  console.log(JSON.stringify({ command: 'uninstall', outcome: 'ok', pluginId: args[2], scope: 'user' }))
} else {
  require('node:assert/strict').equal(process.env.NPM_CONFIG_OMIT, 'dev')
  if (settings.model === 'fail-install') {
    console.error('Claude refused the plugin')
    process.exit(1)
  }
  if (settings.enabledPlugins?.['vargus@vargus'] === true) process.exit(0)
  settings.extraKnownMarketplaces ??= { vargus: { source: { source: 'directory', path: args[4] } } }
  settings.enabledPlugins = { ...settings.enabledPlugins, 'vargus@vargus': true }
  fs.writeFileSync(file, JSON.stringify(settings) + '\\n')
}
`

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'vargus-claude-setup-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const config = join(home, 'profile $with "spaces"')
  const settings = join(config, 'settings.json')
  const calls = join(home, 'calls.jsonl')
  const details = join(home, 'call-details.jsonl')
  const state = join(home, 'state.json')
  const bin = join(home, 'bin')
  await mkdir(bin)
  await mkdir(config)
  await writeFile(join(bin, 'claude'), claude, { mode: 0o700 })
  await writeFile(calls, '')
  await writeFile(details, '')
  const env = {
    PATH: [bin, dirname(process.execPath)].join(delimiter),
    HOME: home, CLAUDE_CONFIG_DIR: config, CLAUDE_CALLS: calls, CLAUDE_CALL_DETAILS: details, CLAUDE_STATE: state, VARGUS_CLI_MAIN: '1',
  }
  return { home, config, settings, calls, details, state,
    install: () => exec(process.execPath, [entry, 'install', 'claude'], { cwd: home, env, timeout: 10000, killSignal: 'SIGKILL' }),
    remove: (cwd = home) => exec(process.execPath, [entry, 'remove', 'claude'], { cwd, env, timeout: 10000, killSignal: 'SIGKILL' }),
    load: async () => JSON.parse(await readFile(settings, 'utf8')),
    readDetails: async () => (await readFile(details, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { args: string[]; cwd: string }),
  }
}

test('Claude installer preserves plugin settings and keeps an idle line visible on repeat install', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  await writeFile(f.settings, JSON.stringify({ model: 'fixture-model', enabledPlugins: { 'other@market': true } }))
  await f.install()
  const first = await f.load()
  assert.deepEqual(first.enabledPlugins, { 'other@market': true, [id]: true })
  assert.deepEqual(first.extraKnownMarketplaces.vargus.source, { source: 'directory', path: checkout })
  assert.equal(first.model, 'fixture-model')
  assert.equal(first.statusLine.refreshInterval, 1)

  const line = join(f.config, 'plugins', 'data', 'vargus-vargus', 'test-session', 'line')
  await mkdir(dirname(line), { recursive: true })
  await writeFile(line, 'VArgus reader canary\n')
  const read = (command: string) =>
    exec('sh', ['-c', command], { env: { PATH: process.env.PATH, CLAUDE_CODE_SESSION_ID: 'test-session' }, timeout: 3000 })
  assert.equal((await read(first.statusLine.command)).stdout, 'VArgus reader canary\n')

  first.statusLine.padding = 3
  first.pluginConfigs = { [id]: { options: { blankStopped: true } } }
  await writeFile(f.settings, JSON.stringify(first))
  await f.install()
  const { statusLine } = await f.load()
  assert.equal(statusLine.padding, 3)
  assert.equal((await read(statusLine.command)).stdout, 'VArgus reader canary\n')
  const stale = new Date(Date.now() - 180000)
  await utimes(line, stale, stale)
  assert.equal((await read(statusLine.command)).stdout, 'VArgus reader canary\n')
  const saved = await readFile(f.settings, 'utf8')
  await f.install()
  assert.equal(await readFile(f.settings, 'utf8'), saved)
  assert.deepEqual((await readFile(f.calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [
    ['plugin', 'marketplace', 'list', '--json'],
    ['plugin', 'install', 'vargus', '--marketplace', checkout, '--scope', 'user', '--json'],
    ['plugin', 'marketplace', 'list', '--json'],
    ['plugin', 'install', id, '--scope', 'user', '--json'],
    ['plugin', 'marketplace', 'list', '--json'],
    ['plugin', 'install', id, '--scope', 'user', '--json'],
  ])
})

test('Claude installer protects a custom reader and skips configuration if plugin installation fails', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  const commands = [
    'cat "$HOME/vargus-vargus/$CLAUDE_CODE_SESSION_ID/line" 2>/dev/null | sed s/x/y/',
    'cat "$HOME/.claude/plugins/data/other-plugin/$CLAUDE_CODE_SESSION_ID/line" 2>/dev/null',
  ]
  for (const command of commands) {
    const custom = JSON.stringify({ statusLine: { type: 'command', command } })
    await writeFile(f.settings, custom)
    await assert.rejects(f.install(), /A different statusLine is configured/)
    assert.equal(await readFile(f.calls, 'utf8'), '')
    assert.equal(await readFile(f.settings, 'utf8'), custom)
  }

  const before = '{"model":"fail-install"}'
  await writeFile(f.settings, before)
  await assert.rejects(f.install(), /Claude refused the plugin/)
  assert.equal(await readFile(f.settings, 'utf8'), before)
  assert.match(await readFile(f.calls, 'utf8'), /"install","vargus"/)
})

test('reinstall upgrades the old VArgus age-check readers in place', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  const path = '$HOME/.claude/plugins/data/vargus-vargus/$CLAUDE_CODE_SESSION_ID/line'
  const fresh = '[ -n "$(find "$f" -mmin -2 2>/dev/null)" ]'
  const oldCommands = [
    `f="${path}"; ${fresh} && cat "$f"`,
    `f="${path}"; { [ ! -s "$f.blank" ] || ${fresh}; } && cat "$f" 2>/dev/null`,
    `f="${path}"; { [ -f "$f.blank" ] && [ ! -s "$f.blank" ] || ${fresh}; } && cat "$f" 2>/dev/null`,
  ]
  const line = join(f.config, 'plugins/data/vargus-vargus/S1/line')
  await mkdir(dirname(line), { recursive: true })
  await writeFile(line, 'idle row')
  await writeFile(line + '.blank', '1')
  const stale = new Date(Date.now() - 180000)
  await utimes(line, stale, stale)

  for (const command of oldCommands) {
    await writeFile(f.settings, JSON.stringify({
      statusLine: { type: 'command', command, padding: 3 },
      pluginConfigs: { [id]: { options: { blankStopped: true } } },
    }))
    await f.install()
    const { statusLine } = await f.load()
    assert.equal(statusLine.padding, 3)
    const read = await exec('sh', ['-c', statusLine.command], {
      env: { PATH: process.env.PATH, CLAUDE_CODE_SESSION_ID: 'S1' },
    })
    assert.equal(read.stdout, 'idle row')
    await writeFile(line + '.live', '1\nidle row | ⌛stale\n')
    const expired = await exec('sh', ['-c', statusLine.command], {
      env: { PATH: process.env.PATH, CLAUDE_CODE_SESSION_ID: 'S1' },
    })
    assert.equal(expired.stdout, 'idle row | ⌛stale')
    await rm(line + '.live')
  }
})

test('Claude removal undoes user install cleanly and is idempotent', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  await writeFile(f.settings, JSON.stringify({ model: 'fixture-model', enabledPlugins: { 'other@market': true } }))
  await f.install()
  await writeFile(f.calls, '')
  await writeFile(f.details, '')

  const result = await f.remove()
  assert.match(result.stdout, /VArgus removed from user scope/)
  const after = await f.load()
  assert.deepEqual(after, {
    model: 'fixture-model',
    enabledPlugins: { 'other@market': true },
    extraKnownMarketplaces: {},
  })
  assert.deepEqual(await f.readDetails(), [
    { args: ['plugin', 'list', '--json'], cwd: f.home },
    { args: ['plugin', 'uninstall', id, '--scope', 'user', '--json'], cwd: f.home },
    { args: ['plugin', 'marketplace', 'list', '--json'], cwd: f.home },
    { args: ['plugin', 'marketplace', 'remove', 'vargus', '--json'], cwd: f.config },
  ])

  const saved = await readFile(f.settings, 'utf8')
  await writeFile(f.calls, '')
  const repeat = await f.remove()
  assert.match(repeat.stdout, /VArgus is not configured at user scope/)
  assert.equal(await readFile(f.settings, 'utf8'), saved)
  assert.deepEqual((await readFile(f.calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [
    ['plugin', 'list', '--json'],
    ['plugin', 'marketplace', 'list', '--json'],
  ])
})

test('Claude removal preserves marketplace used by another scope or a different source', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  await writeFile(f.settings, JSON.stringify({ model: 'fixture-model' }))
  await f.install()
  await writeFile(f.state, JSON.stringify({
    extraPlugins: [{ id, scope: 'project', projectPath: '/other/repo', enabled: true }],
  }))
  const projectKept = await f.remove()
  assert.match(projectKept.stdout, /another scope still uses it/)
  assert.equal((await f.load()).statusLine, undefined)
  assert.deepEqual((await f.load()).extraKnownMarketplaces.vargus.source, { source: 'directory', path: checkout })

  await rm(f.state)
  await writeFile(f.settings, JSON.stringify({
    enabledPlugins: { [id]: true },
    extraKnownMarketplaces: { vargus: { source: { source: 'github', repo: 'zhoufanscut/VArgus' } } },
  }))
  await f.install()
  const githubKept = await f.remove()
  assert.match(githubKept.stdout, /not registered from this checkout/)
  assert.equal((await f.load()).statusLine, undefined)
  assert.deepEqual((await f.load()).extraKnownMarketplaces.vargus.source, { source: 'github', repo: 'zhoufanscut/VArgus' })

  await writeFile(f.settings, JSON.stringify({
    enabledPlugins: { [id]: true },
    extraKnownMarketplaces: { vargus: { source: { source: 'directory', path: '/other/VArgus-clone' } } },
  }))
  await f.install()
  const otherDirKept = await f.remove()
  assert.match(otherDirKept.stdout, /not registered from this checkout/)
  assert.deepEqual((await f.load()).extraKnownMarketplaces.vargus.source, { source: 'directory', path: '/other/VArgus-clone' })

  // A malformed empty path must not resolve to process.cwd() and match checkout.
  await writeFile(f.state, JSON.stringify({
    marketplaces: [{ name: 'vargus', source: 'directory', path: '' }],
  }))
  await writeFile(f.settings, JSON.stringify({
    enabledPlugins: { [id]: true },
    extraKnownMarketplaces: { vargus: { source: { source: 'directory', path: '' } } },
  }))
  const emptyPath = await f.remove(checkout)
  assert.match(emptyPath.stdout, /not registered from this checkout/)
  assert.deepEqual((await f.load()).extraKnownMarketplaces.vargus.source, { source: 'directory', path: '' })

  // A marketplace entry identified via installLocation is matched and removed when unused.
  await writeFile(f.state, JSON.stringify({
    marketplaces: [{ name: 'vargus', source: 'directory', installLocation: checkout }],
  }))
  await writeFile(f.settings, JSON.stringify({
    enabledPlugins: { [id]: true },
    extraKnownMarketplaces: { vargus: { source: { source: 'directory', path: checkout } } },
  }))
  const viaInstallLocation = await f.remove()
  assert.match(viaInstallLocation.stdout, /VArgus removed from user scope/)
  assert.deepEqual((await f.load()).extraKnownMarketplaces, {})
})

test('Claude removal clears legacy VArgus readers, protects custom statusLine, and handles missing or invalid config', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  await writeFile(f.settings, JSON.stringify({
    enabledPlugins: { [id]: true },
    extraKnownMarketplaces: { vargus: { source: { source: 'directory', path: checkout } } },
    statusLine: { type: 'command', command: 'cat "$HOME/.claude/plugins/data/vargus-vargus/$CLAUDE_CODE_SESSION_ID/line" 2>/dev/null' },
  }))
  await f.remove()
  assert.equal((await f.load()).statusLine, undefined)
  assert.deepEqual((await f.load()).extraKnownMarketplaces, {})

  const customReader = 'cat "$HOME/.claude/plugins/data/other-plugin/$CLAUDE_CODE_SESSION_ID/line" 2>/dev/null'
  await writeFile(f.settings, JSON.stringify({
    enabledPlugins: { [id]: true },
    extraKnownMarketplaces: { vargus: { source: { source: 'directory', path: checkout } } },
    statusLine: { type: 'command', command: customReader },
  }))
  const customResult = await f.remove()
  assert.match(customResult.stdout, /Left the existing non-VArgus statusLine/)
  assert.deepEqual((await f.load()).statusLine, { type: 'command', command: customReader })
  assert.deepEqual((await f.load()).extraKnownMarketplaces, {})

  await writeFile(f.calls, '')
  await writeFile(f.settings, '{\n')
  await assert.rejects(f.remove(), /Could not parse JSON/)
  assert.equal(await readFile(f.calls, 'utf8'), '')

  await rm(f.config, { recursive: true, force: true })
  const missingResult = await f.remove()
  assert.match(missingResult.stdout, /VArgus is not configured/)
  assert.equal((await readdir(f.home)).includes('profile $with "spaces"'), false)
  assert.equal(await readFile(f.calls, 'utf8'), '')
})

test('Claude setup works cross-platform via injected runner and normalizes Windows paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-claude-xplat-'))
  try {
    const config = join(dir, 'Pat Lee .claude')
    const settingsPath = join(config, 'settings.json')
    await mkdir(config)
    const state = { installed: false, market: undefined as unknown }
    const calls: Array<{ args: string[]; cwd?: string }> = []
    const runPlugin = async (args: string[], cwd?: string) => {
      calls.push({ args, cwd })
      const current = JSON.parse(await readFile(settingsPath, 'utf8').catch(() => '{}')) as Record<string, any>
      if (args[0] === 'marketplace' && args[1] === 'list') {
        return JSON.stringify(state.market ? [state.market] : [])
      }
      if (args[0] === 'install') {
        state.installed = true
        state.market ??= { name: 'vargus', source: 'directory', path: checkout }
        current.enabledPlugins = { ...current.enabledPlugins, [id]: true }
        await writeFile(settingsPath, JSON.stringify(current))
        return '{}'
      }
      if (args[0] === 'list') {
        return JSON.stringify(state.installed ? [{ id, scope: 'user', enabled: true }] : [])
      }
      if (args[0] === 'uninstall') {
        state.installed = false
        delete current.enabledPlugins?.[id]
        await writeFile(settingsPath, JSON.stringify(current))
        return '{}'
      }
      if (args[0] === 'marketplace' && args[1] === 'remove') {
        state.market = undefined
        return '{}'
      }
      return '{}'
    }

    t.mock.method(console, 'log', () => {})
    const env = { HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: config }
    assert.equal(await installClaude({ env, checkout, runPlugin }), 0)
    const installed = JSON.parse(await readFile(settingsPath, 'utf8'))
    const { data } = resolveClaudePaths(env)
    assert.equal(isCurrentVargusReader(installed.statusLine.command, data, env), true)
    assert.equal(isCurrentVargusReader('cat "/x/vargus-vargus/$CLAUDE_CODE_SESSION_ID/line" 2>/dev/null', data, env), false)

    assert.equal(await removeClaude({ env, checkout, runPlugin }), 0)
    const removed = JSON.parse(await readFile(settingsPath, 'utf8'))
    assert.equal(removed.statusLine, undefined)
    assert.equal(calls.some(c => c.args[0] === 'marketplace' && c.args[1] === 'remove' && c.cwd === config), true)

    // Windows drive-path normalization (verified across platforms without executing cmd/git-bash)
    const winEnv = { HOME: '/home/ignored', USERPROFILE: 'C:\\Users\\Pat Lee', CLAUDE_CONFIG_DIR: 'C:\\Users\\Pat Lee\\.claude' }
    const winPaths = resolveClaudePaths(winEnv, 'win32')
    assert.equal(winPaths.data, 'C:/Users/Pat Lee/.claude/plugins/data/vargus-vargus')
    assert.equal(
      isCurrentVargusReader(
        'f="C:/Users/Pat Lee/.claude/plugins/data/vargus-vargus/$CLAUDE_CODE_SESSION_ID/line"; if [ -s "$f" ] && { IFS= read -r d && [ "$(date +%s)" -ge "$d" ] && IFS= read -r row; } 2>/dev/null < "$f.live"; then printf %s "$row"; else cat "$f" 2>/dev/null; fi',
        winPaths.data,
        winEnv,
        'win32',
      ),
      true,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
