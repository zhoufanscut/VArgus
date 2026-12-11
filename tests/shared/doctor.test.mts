import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { reader } from '../../src/cli/claude-setup.ts'
import { codexSetup } from '../../src/cli/codex/setup.ts'
import { collectDoctorReport, formatDoctorReport } from '../../src/cli/doctor.ts'
import { linkLauncher } from '../../src/cli/launcher.ts'
import { DATA_FOLDER } from '../../src/hosts/claude/paths.ts'
import { fixtureCheckout } from '../checkout.mts'

const exec = promisify(execFile)
const cli = resolve('src/cli.ts')

async function runDoctorCli(args: string[], env: NodeJS.ProcessEnv) {
  return exec(process.execPath, [cli, 'doctor', ...args], {
    env: { ...process.env, ...env, VARGUS_CLI_MAIN: '1' },
    timeout: 10000,
    killSignal: 'SIGKILL',
  })
}

async function seedCheckout(dir: string) {
  const checkout = await fixtureCheckout(dir)
  await mkdir(join(checkout, 'src', 'hosts', 'omo'), { recursive: true })
  await writeFile(join(checkout, 'src', 'hosts', 'omo', 'register.ts'), 'export default function () {}\n')
  return checkout
}

test('doctor reports ok across healthy launcher, config, and all four hosts without mutating files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-doctor-ok-'))
  try {
    const checkout = await seedCheckout(join(dir, 'co'))
    const home = join(dir, 'home')
    const binDir = join(home, '.local', 'bin')
    const agyDir = join(home, '.gemini', 'antigravity-cli')
    const claudeDir = join(home, '.claude')
    const codexDir = join(home, '.codex')
    const omoAgentDir = join(home, '.omo', 'agent')
    await mkdir(agyDir, { recursive: true })
    await mkdir(claudeDir, { recursive: true })
    await mkdir(join(codexDir, 'vargus', 'autostart'), { recursive: true })
    await mkdir(join(omoAgentDir, 'extensions'), { recursive: true })

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      ANTIGRAVITY_APP_DATA_DIR: '',
      CLAUDE_CONFIG_DIR: '',
      CODEX_HOME: '',
    }
    if (process.platform === 'win32') env.PATHEXT = '.CMD;.EXE'
    await linkLauncher({ dir: binDir, checkout, env })

    const agyCommand = process.platform === 'win32' ? 'vargus statusline' : '"$HOME/.local/bin/vargus" statusline'
    await writeFile(join(agyDir, 'settings.json'), JSON.stringify({
      statusLine: { type: 'command', command: agyCommand, enabled: true, padding: 0 },
    }))

    await writeFile(join(claudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'vargus@vargus': true },
      extraKnownMarketplaces: { vargus: { source: { source: 'directory', path: checkout } } },
      statusLine: { type: 'command', command: reader(`$HOME/.claude/plugins/data/${DATA_FOLDER}/$CLAUDE_CODE_SESSION_ID/line`), refreshInterval: 1 },
    }))

    const hookBin = process.platform === 'win32'
      ? `& '${join(binDir, 'vargus.cmd')}'`
      : `"${join(binDir, 'vargus')}"`
    await writeFile(join(codexDir, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{ matcher: '^(startup|resume|clear|fork)$', hooks: [{ type: 'command', command: `${hookBin} hook session-start`, async: true }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${hookBin} hook prompt`, async: true }] }],
      },
    }))

    const omoConfig = join(dir, 'omo-custom.jsonc')
    await writeFile(omoConfig, '// comment\n{"theme":"omo-violet"}\n')
    const entryHref = pathToFileURL(join(checkout, 'src', 'hosts', 'omo', 'register.ts')).href
    await writeFile(
      join(omoAgentDir, 'extensions', 'vargus.ts'),
      `// VArgus OmO native extension loader.\nimport { configuredVargus } from ${JSON.stringify(entryHref)};\nexport default configuredVargus(${JSON.stringify(omoConfig)});\n`,
    )

    const pkg = JSON.parse(await readFile('package.json', 'utf8')) as { version: string }
    const report = await collectDoctorReport({
      checkout,
      env,
      resolveOmoDir: async () => omoAgentDir,
    })
    assert.equal(report.ok, true)
    assert.equal(report.version, pkg.version)
    assert.equal(report.node.status, 'ok')
    assert.equal(report.config.status, 'ok')
    assert.equal(report.launcher.status, 'ok')
    assert.equal(report.hosts.antigravity.status, 'ok')
    assert.equal(report.hosts.claude.status, 'ok')
    assert.equal(report.hosts.codex.status, 'ok')
    assert.equal(report.hosts.omo.status, 'ok')

    const text = formatDoctorReport(report)
    assert.match(text, new RegExp(`^VArgus doctor v${pkg.version.replaceAll('.', '\\.')} `))
    assert.match(text, /\[ok\]/)
    assert.doesNotMatch(text, /\[error\]|\[warn\]/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('doctor flags config errors, broken/shadowed launchers, outdated Claude readers, incomplete Codex hooks, and OmO config errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-doctor-warn-'))
  try {
    const checkout = await seedCheckout(join(dir, 'co'))
    const otherCheckout = await seedCheckout(join(dir, 'other'))
    const home = join(dir, 'home')
    const binDir = join(home, '.local', 'bin')
    const agyDir = join(home, '.gemini', 'antigravity-cli')
    const claudeDir = join(home, '.claude')
    const codexDir = join(home, '.codex')
    const omoExtDir = join(home, '.omo', 'agent', 'extensions')
    for (const folder of [binDir, agyDir, claudeDir, join(codexDir, 'vargus', 'autostart'), omoExtDir]) {
      await mkdir(folder, { recursive: true })
    }

    await writeFile(join(checkout, 'vargus.jsonc'), '{bad jsonc')
    if (process.platform !== 'win32') {
      await symlink(join(dir, 'deleted', 'bin', 'vargus'), join(binDir, 'vargus'))
    }
    await writeFile(join(agyDir, 'settings.json'), JSON.stringify({
      statusLine: { type: 'command', command: 'vargus statusline', enabled: false },
    }))
    await writeFile(join(claudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'vargus@vargus': true },
      extraKnownMarketplaces: { vargus: { source: { source: 'directory', path: otherCheckout } } },
      statusLine: { type: 'command', command: 'cat "$HOME/.claude/plugins/data/vargus-vargus/$CLAUDE_CODE_SESSION_ID/line" 2>/dev/null', refreshInterval: 1 },
    }))
    await writeFile(join(codexDir, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `"${join(otherCheckout, 'bin', 'vargus')}" hook session-start` }] }],
      },
    }))
    const otherHref = pathToFileURL(join(otherCheckout, 'src', 'hosts', 'omo', 'register.ts')).href
    await writeFile(
      join(omoExtDir, 'vargus.ts'),
      `// VArgus OmO native extension loader.\nimport { configuredVargus } from ${JSON.stringify(otherHref)};\nexport default configuredVargus(${JSON.stringify(join(dir, 'missing-omo.json'))});\n`,
    )

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      PATH: '/usr/bin',
      ANTIGRAVITY_APP_DATA_DIR: '',
      CLAUDE_CONFIG_DIR: '',
      CODEX_HOME: '',
    }
    const report = await collectDoctorReport({
      checkout,
      env,
      nodeVersion: '22.0.0',
      resolveOmoDir: async () => { throw new Error('omo unavailable') },
    })
    assert.equal(report.ok, false)
    assert.equal(report.node.status, 'error')
    assert.equal(report.config.status, 'error')
    assert.equal(report.launcher.status, process.platform === 'win32' ? 'warn' : 'error')
    assert.equal(report.hosts.antigravity.status, 'warn')
    assert.equal(report.hosts.claude.status, 'warn')
    assert.match(report.hosts.claude.summary, /outdated statusLine reader/)
    assert.equal(report.hosts.codex.status, 'warn')
    assert.match(report.hosts.codex.summary, /missing UserPromptSubmit hook/)
    assert.ok(report.hosts.codex.details?.some(line => /points to another checkout/.test(line)))
    assert.doesNotMatch(report.hosts.codex.details?.join('\n') ?? '', /bin\/vargus points to .*bin\/vargus/)
    assert.equal(report.hosts.omo.status, 'error')
    assert.match(report.hosts.omo.summary, /unreadable --config/)

    // Now test clean CLI `doctor --json` exit 0 when not-installed vs exit 1 when config is broken
    const cleanHome = join(dir, 'clean-home')
    await mkdir(cleanHome)
    await rm(join(checkout, 'vargus.jsonc'))
    const okCli = await runDoctorCli(['--json'], {
      HOME: cleanHome,
      USERPROFILE: cleanHome,
      PATH: '/usr/bin',
      ANTIGRAVITY_APP_DATA_DIR: '',
      CLAUDE_CONFIG_DIR: '',
      CODEX_HOME: join(cleanHome, '.codex'),
    })
    const parsedOk = JSON.parse(okCli.stdout)
    assert.equal(parsedOk.ok, true)
    assert.equal(typeof parsedOk.version, 'string')
    assert.equal(parsedOk.hosts.antigravity.status, 'not-installed')
    assert.equal(parsedOk.hosts.claude.status, 'not-installed')
    assert.equal(parsedOk.hosts.codex.status, 'not-installed')
    assert.equal(parsedOk.hosts.omo.status, 'not-installed')

    // Broken JSON in Antigravity settings causes CLI `doctor` to exit 1
    await mkdir(join(cleanHome, '.gemini', 'antigravity-cli'), { recursive: true })
    await writeFile(join(cleanHome, '.gemini', 'antigravity-cli', 'settings.json'), '{broken')
    await assert.rejects(
      runDoctorCli(['--json'], {
        HOME: cleanHome,
        USERPROFILE: cleanHome,
        PATH: '/usr/bin',
        ANTIGRAVITY_APP_DATA_DIR: '',
        CLAUDE_CONFIG_DIR: '',
        CODEX_HOME: join(cleanHome, '.codex'),
      }),
      error => {
        const failure = error as { code?: number; stdout?: string }
        assert.equal(failure.code, 1)
        const parsed = JSON.parse(failure.stdout ?? '{}')
        assert.equal(parsed.ok, false)
        assert.equal(parsed.hosts.antigravity.status, 'error')
        return true
      },
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('doctor resolves shell-escaped launcher paths when HOME contains $', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-doctor-dollar-'))
  try {
    const checkout = await seedCheckout(join(dir, 'co'))
    const home = join(dir, 'home$user')
    const binDir = join(home, '.local', 'bin')
    const agyDir = join(home, '.gemini', 'antigravity-cli')
    const codexDir = join(home, '.codex')
    await mkdir(agyDir, { recursive: true })
    await mkdir(codexDir, { recursive: true })

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      ANTIGRAVITY_APP_DATA_DIR: '',
      CLAUDE_CONFIG_DIR: '',
      CODEX_HOME: codexDir,
    }
    await linkLauncher({ dir: binDir, checkout, env, platform: 'linux' })
    await codexSetup(['install', '--home', codexDir], { checkout, env, platform: 'linux' })
    const escapedLauncher = join(binDir, 'vargus').replace(/["\\$`]/g, '\\$&')
    await writeFile(join(agyDir, 'settings.json'), JSON.stringify({
      statusLine: { type: 'command', command: `"${escapedLauncher}" statusline`, enabled: true },
    }))

    const report = await collectDoctorReport({
      checkout,
      env,
      platform: 'linux',
      resolveOmoDir: async () => { throw new Error('omo unavailable') },
    })
    assert.equal(report.ok, true)
    assert.equal(report.launcher.status, 'ok')
    assert.equal(report.hosts.codex.status, 'ok')
    assert.equal(report.hosts.antigravity.status, 'ok')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('doctor warns on unknown, retired, or invalid vargus.jsonc options while keeping valid configs ok', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-doctor-config-'))
  try {
    const checkout = await seedCheckout(join(dir, 'co'))
    const home = join(dir, 'home')
    await mkdir(home)
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      PATH: '/usr/bin',
      ANTIGRAVITY_APP_DATA_DIR: '',
      CLAUDE_CONFIG_DIR: '',
      CODEX_HOME: join(home, '.codex'),
    }

    await writeFile(join(checkout, 'vargus.jsonc'), JSON.stringify({
      theem: 'graphite',
      spendLimit: true,
      theme: 'aurora',
      folderFoldThreshold: 0,
      rateLimitsPercent: 'left',
      rateLimitsTime: 'clock',
      codexAutoStart: 'yes',
      customTheme: {
        polarity: 'sepia',
        text: 'red',
        unknownToken: '#112233',
      },
    }))

    const warnReport = await collectDoctorReport({
      checkout,
      env,
      resolveOmoDir: async () => { throw new Error('omo unavailable') },
    })
    assert.equal(warnReport.ok, true)
    assert.equal(warnReport.config.status, 'warn')
    assert.match(warnReport.config.summary, /config warnings/)
    const details = warnReport.config.details?.join('\n') ?? ''
    assert.match(details, /unknown option "theem"/)
    assert.match(details, /"spendLimit" was removed and is ignored/)
    assert.match(details, /unknown theme "aurora"/)
    assert.match(details, /"folderFoldThreshold" expects a positive integer/)
    assert.match(details, /"rateLimitsPercent" expects "used" or "remaining"/)
    assert.match(details, /"rateLimitsTime" expects "countdown" or "elapsed"/)
    assert.match(details, /"codexAutoStart" expects a boolean/)
    assert.match(details, /invalid customTheme\.polarity/)
    assert.match(details, /invalid customTheme\.text/)
    assert.match(details, /unknown customTheme key "unknownToken"/)
    assert.match(details, /"customTheme" has no valid #rrggbb token overrides/)

    // Non-object customTheme also warns cleanly.
    await writeFile(join(checkout, 'vargus.jsonc'), JSON.stringify({ customTheme: 'nope' }))
    const nonObj = await collectDoctorReport({
      checkout,
      env,
      resolveOmoDir: async () => { throw new Error('omo unavailable') },
    })
    assert.equal(nonObj.config.status, 'warn')
    assert.match(nonObj.config.details?.join('\n') ?? '', /"customTheme" must be an object/)

    // Valid configuration with codexAutoStart, rate-limit modes, spaced theme alias, and partial customTheme reports ok.
    await writeFile(join(checkout, 'vargus.jsonc'), JSON.stringify({
      codexAutoStart: false,
      folderFoldThreshold: 16,
      rateLimitsPercent: 'remaining',
      rateLimitsTime: 'elapsed',
      theme: 'agy tokyonight',
      customTheme: { polarity: 'dark', label: '#112233' },
    }))
    const okReport = await collectDoctorReport({
      checkout,
      env,
      resolveOmoDir: async () => { throw new Error('omo unavailable') },
    })
    assert.equal(okReport.config.status, 'ok')
    assert.match(okReport.config.summary, /valid \(6 overrides\)/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('doctor reports ok for Codex hooks configured with --session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-doctor-codex-session-'))
  try {
    const checkout = await seedCheckout(join(dir, 'co'))
    const home = join(dir, 'home')
    const binDir = join(home, '.local', 'bin')
    const codexDir = join(home, '.codex')
    await mkdir(join(codexDir, 'vargus', 'autostart'), { recursive: true })
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      ANTIGRAVITY_APP_DATA_DIR: '',
      CLAUDE_CONFIG_DIR: '',
      CODEX_HOME: codexDir,
    }
    if (process.platform === 'win32') env.PATHEXT = '.CMD;.EXE'
    await linkLauncher({ dir: binDir, checkout, env })

    const hookBin = process.platform === 'win32'
      ? `& '${join(binDir, 'vargus.cmd')}'`
      : `"${join(binDir, 'vargus')}"`
    await writeFile(join(codexDir, 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{ matcher: '^(startup|resume|clear|fork)$', hooks: [{ type: 'command', command: `${hookBin} hook session-start --session alpha`, async: true }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${hookBin} hook prompt --session alpha --pane %1`, async: true }] }],
      },
    }))

    const report = await collectDoctorReport({
      checkout,
      env,
      resolveOmoDir: async () => { throw new Error('omo unavailable') },
    })
    assert.equal(report.ok, true)
    assert.equal(report.hosts.codex.status, 'ok')
    assert.match(report.hosts.codex.summary, /startup hooks active/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
