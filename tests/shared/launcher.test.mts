import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { main } from '../../src/cli.ts'
import {
  expandLauncherPath, linkLauncher, parseWindowsForwarder, resolveLauncherToken,
  unlinkLauncher, unquoteLauncherToken, windowsForwarderContent,
} from '../../src/cli/launcher.ts'
import { DEFAULTS, resolveOptions } from '../../src/options.ts'
import { fixtureCheckout } from '../checkout.mts'

const exec = promisify(execFile)
const cli = resolve('src/cli.ts')

async function runCli(args: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd?: string) {
  return exec(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, ...extraEnv, VARGUS_CLI_MAIN: '1' },
    timeout: 10000,
    killSignal: 'SIGKILL',
  })
}

test('the Bash entry resolves an external symlink and runs from a different cwd', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus entry '))
  try {
    const install = join(dir, 'install')
    for (const name of ['src', 'bin', 'package.json']) await cp(resolve(name), join(install, name), { recursive: true })
    const link = join(dir, 'vargus')
    await symlink(join(install, 'bin/vargus'), link)
    const { stdout } = await promisify(execFile)(link, ['--help'], { cwd: dir })
    assert.match(stdout, /vargus on\|off\|status/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('removed Codex launcher directs users to standalone controls', async () => {
  await assert.rejects(main(['codex', '--tmux']), /Start Codex normally in tmux and run !vargus on/)
})

test('removed Claude launcher directs users to the inline plugin and ignores its old option', async () => {
  await assert.rejects(main(['claude', '--tmux']), /Start Claude normally.*vargus install claude.*vargus remove claude/)
  await assert.rejects(main(['install', 'claude', '--extra']), /vargus install claude/)
  await assert.rejects(main(['remove', 'claude', '--extra']), /vargus remove claude/)
  assert.deepEqual(resolveOptions({ tmuxOutput: true }), DEFAULTS)
})

test('antigravity and omo verbs direct users to install and remove commands', async () => {
  await assert.rejects(main(['antigravity']), /Usage: vargus install antigravity or vargus remove antigravity\..*\/statusline/)
  await assert.rejects(main(['install', 'antigravity', '--extra']), /vargus install antigravity/)
  await assert.rejects(main(['remove', 'antigravity', '--extra']), /vargus remove antigravity/)
  await assert.rejects(main(['omo']), /Usage: vargus install omo or vargus remove omo\./)
})

test('top-level help merges install and remove while subcommand help lists per-host options', async () => {
  const pkg = JSON.parse(await readFile('package.json', 'utf8')) as { version: string }
  for (const flag of ['--version', '-V'] as const) {
    const { stdout } = await runCli([flag])
    assert.equal(stdout.trim(), `vargus ${pkg.version}`)
  }

  for (const args of [[], ['--help'], ['-h']]) {
    const { stdout } = await runCli(args)
    assert.match(stdout, /^Usage:$/m)
    assert.match(stdout, /^  vargus install\|remove antigravity\|claude\|codex\|omo \[OPTIONS\]$/m)
    assert.match(stdout, /^  vargus link\|unlink \[--dir BIN_DIR\]$/m)
    assert.match(stdout, /^  vargus doctor \[--json\]$/m)
    assert.match(stdout, /^  vargus themes \[NAME\]$/m)
    assert.match(stdout, /^  vargus --version$/m)
    assert.match(stdout, /^Configuration:$/m)
    assert.match(stdout, /vargus\.sample\.jsonc/)
    assert.match(stdout, /^Runtime controls by host:$/m)
    assert.match(stdout, /!vargus on\|off\|status\|reload/)
    assert.match(stdout, /docs\/setup-<host>\.md/)
    assert.match(stdout, /For LLM agents: run `vargus agent-guide`/)
    assert.match(stdout, /Run `vargus install --help`, `vargus remove --help`, `vargus link --help`, `vargus doctor --help`, or `vargus themes --help` for options\./)
    assert.doesNotMatch(stdout, /vargus statusline/)
    assert.doesNotMatch(stdout, /vargus hook/)
    assert.doesNotMatch(stdout, /vargus tmux-reset/)
    assert.doesNotMatch(stdout, /Antigravity CLI only/)
    assert.doesNotMatch(stdout, /Codex CLI only/)
    assert.doesNotMatch(stdout, /Codex tmux details/)
    assert.doesNotMatch(stdout, /--config FILE/)
    assert.doesNotMatch(stdout, /^  vargus (?:install|remove) antigravity$/m)
  }

  for (const action of ['on', 'reload']) {
    for (const helpFlag of ['--help', '-h'] as const) {
      const { stdout } = await runCli([action, helpFlag])
      assert.match(stdout, /^Usage \(Codex CLI only\):$/m)
      assert.match(stdout, /--theme and\n--config FILE \(JSON or JSONC\) override vargus\.jsonc for this helper\./)
      assert.match(stdout, /OmO Native:.*\/vargus/)
      assert.match(stdout, /Claude Code:.*\/reload-plugins/)
      assert.match(stdout, /Antigravity CLI:.*\/statusline/)
    }
  }

  for (const [cmd, pattern] of [
    ['link', /^  vargus link \[--dir BIN_DIR\]$/m],
    ['unlink', /^  vargus unlink \[--dir BIN_DIR\]$/m],
    ['doctor', /^  vargus doctor \[--json\]$/m],
    ['themes', /^  vargus themes \[NAME\]$/m],
    ['agent-guide', /^  vargus agent-guide$/m],
    ['tmux-reset', /^  vargus tmux-reset$/m],
    ['statusline', /^  vargus statusline \[--theme NAME\] \[--config FILE\]$/m],
    ['hook', /^  vargus hook session-start\|prompt/m],
  ] as const) {
    for (const helpFlag of ['--help', '-h'] as const) {
      assert.match((await runCli([cmd, helpFlag])).stdout, pattern)
    }
  }
  await assert.rejects(runCli(['tmux-reset', 'extra']), /Usage \(Codex CLI only\):[\s\S]*vargus tmux-reset/)

  for (const helpFlag of ['--help', '-h'] as const) {
    const installHelp = (await runCli(['install', helpFlag])).stdout
    assert.match(installHelp, /^  vargus install antigravity$/m)
    assert.match(installHelp, /^  vargus install claude$/m)
    assert.match(installHelp, /^  vargus install codex \[--home CODEX_HOME\]$/m)
    assert.match(installHelp, /^  vargus install omo \[--dir EXTENSIONS_DIRECTORY\] \[--config FILE\]$/m)
    assert.match(installHelp, /Run `vargus install <host> --help` for host-specific details and options\./)
    assert.doesNotMatch(installHelp, /Sets `statusLine\.command`/)

    const removeHelp = (await runCli(['remove', helpFlag])).stdout
    assert.match(removeHelp, /^  vargus remove antigravity$/m)
    assert.match(removeHelp, /^  vargus remove claude$/m)
    assert.match(removeHelp, /^  vargus remove codex \[--home CODEX_HOME\]$/m)
    assert.match(removeHelp, /^  vargus remove omo \[--dir EXTENSIONS_DIRECTORY\]$/m)
    assert.match(removeHelp, /Run `vargus remove <host> --help` for host-specific details and options\./)
    assert.doesNotMatch(removeHelp, /vargus remove omo.*--config/)
    assert.doesNotMatch(removeHelp, /Clears the VArgus/)
  }

  const perHostExpectations: Array<[string, string, RegExp]> = [
    ['install', 'antigravity', /Sets `statusLine\.command` in \$ANTIGRAVITY_APP_DATA_DIR\/settings\.json/],
    ['install', 'claude', /Sets up the VArgus plugin and inline status line at user scope\./],
    ['install', 'codex', /--home CODEX_HOME[\s\S]*Adds the VArgus startup hooks to hooks\.json in CODEX_HOME/],
    ['install', 'omo', /--dir EXTENSIONS_DIRECTORY[\s\S]*--config FILE[\s\S]*Adds the VArgus extension loader/],
    ['remove', 'antigravity', /Clears the VArgus `statusLine` from \$ANTIGRAVITY_APP_DATA_DIR\/settings\.json/],
    ['remove', 'claude', /Uninstalls the user-scope plugin/],
    ['remove', 'codex', /--home CODEX_HOME[\s\S]*Removes the VArgus startup hooks and autostart state from CODEX_HOME/],
    ['remove', 'omo', /--dir EXTENSIONS_DIRECTORY[\s\S]*Removes the VArgus extension loader/],
  ]
  for (const [action, host, pattern] of perHostExpectations) {
    for (const helpFlag of ['--help', '-h'] as const) {
      const { stdout } = await runCli([action, host, helpFlag])
      assert.match(stdout, new RegExp(`^  vargus ${action} ${host}`, 'm'))
      assert.match(stdout, pattern)
    }
  }
  const removeOmoHelp = (await runCli(['remove', 'omo', '--help'])).stdout
  assert.doesNotMatch(removeOmoHelp, /--config/)

  await assert.rejects(runCli(['install', 'unknown', '--help']))
  await assert.rejects(runCli(['remove', 'toString', '--help']))
})

test('agent-guide prints resolved checkout paths from any working directory and handles --help', async () => {
  const checkout = resolve('.')
  const { stdout } = await runCli(['agent-guide'], {}, tmpdir())
  assert.match(stdout, /^# VArgus agent guide$/m)
  assert.ok(stdout.includes(`Checkout:        ${checkout}`))
  assert.ok(stdout.includes(join(checkout, 'vargus.jsonc')))
  for (const rel of [
    'vargus.sample.jsonc',
    'README.md',
    'DESIGN.md',
    join('docs', 'setup-antigravity.md'),
    join('docs', 'setup-claude.md'),
    join('docs', 'setup-codex.md'),
    join('docs', 'setup-omo.md'),
  ]) {
    const abs = join(checkout, rel)
    assert.ok(stdout.includes(abs), `expected ${abs} in agent-guide output`)
    assert.ok((await stat(abs)).isFile(), `expected ${abs} to exist`)
  }
  assert.match(stdout, /vargus link\|unlink/)
  assert.match(stdout, /vargus doctor/)
  assert.match(stdout, /Do not run `vargus statusline` or `vargus hook` interactively/)
  assert.match(stdout, /`vargus on\|off\|status\|reload` and `vargus tmux-reset` are Codex CLI only/)
  assert.match(stdout, /all four hosts pick up edits\s+automatically while running/)

  const help = (await runCli(['agent-guide', '--help'], {}, tmpdir())).stdout
  assert.match(help, /^  vargus agent-guide$/m)

  await assert.rejects(runCli(['agent-guide', 'extra'], {}, tmpdir()))
})

test('CLI dispatches install and remove for antigravity using default home and ANTIGRAVITY_APP_DATA_DIR', async () => {
  const home = await mkdtemp(join(tmpdir(), 'vargus-cli-agy-'))
  const settings = join(home, '.gemini', 'antigravity-cli', 'settings.json')
  const customDir = join(home, 'custom-agy-data')
  const customSettings = join(customDir, 'settings.json')
  try {
    const installed = await runCli(['install', 'antigravity'], {
      HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: '',
    })
    assert.match(installed.stdout, /VArgus status line installed/)
    assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), {
      statusLine: { type: 'command', command: 'vargus statusline', enabled: true },
    })

    const removed = await runCli(['remove', 'antigravity'], {
      HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: '',
    })
    assert.match(removed.stdout, /VArgus status line removed/)
    assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), {})

    await runCli(['install', 'antigravity'], {
      HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: customDir,
    })
    assert.deepEqual(JSON.parse(await readFile(customSettings, 'utf8')), {
      statusLine: { type: 'command', command: 'vargus statusline', enabled: true },
    })
    await runCli(['remove', 'antigravity'], {
      HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: customDir,
    })
    assert.deepEqual(JSON.parse(await readFile(customSettings, 'utf8')), {})

    await assert.rejects(
      runCli(['install', 'antigravity'], { HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: 'relative/dir' }),
      /Set ANTIGRAVITY_APP_DATA_DIR to an absolute path/,
    )
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Windows forwarder parser and generator handle CRLF, %USERPROFILE%, and reject unsafe targets', () => {
  const content = windowsForwarderContent('C:\\VArgus\\bin\\vargus.cmd')
  assert.equal(content, '@echo off\r\n"C:\\VArgus\\bin\\vargus.cmd" %*\r\n')
  assert.equal(parseWindowsForwarder(content), 'C:\\VArgus\\bin\\vargus.cmd')
  assert.equal(
    parseWindowsForwarder('@echo off\n"%USERPROFILE%\\.local\\share\\VArgus\\bin\\vargus.cmd" %*\n', { USERPROFILE: 'C:\\Users\\Pat' }),
    'C:\\Users\\Pat\\.local\\share\\VArgus\\bin\\vargus.cmd',
  )
  assert.equal(parseWindowsForwarder('@echo off\r\n"C:\\other\\tool.cmd" %*\r\n'), undefined)
  assert.equal(parseWindowsForwarder('@echo off\r\n"C:\\VArgus\\bin\\vargus.cmd" %*\r\necho extra\r\n'), undefined)
  assert.throws(() => windowsForwarderContent('C:\\bad"path\\bin\\vargus.cmd'), /Unsupported character/)
  assert.throws(() => windowsForwarderContent('C:\\%TMP%\\bin\\vargus.cmd'), /Unsupported character/)

  assert.equal(expandLauncherPath('$HOME/.local/bin/vargus', { HOME: '/home/a$&b' }, 'linux'), '/home/a$&b/.local/bin/vargus')
  assert.equal(expandLauncherPath('%USERPROFILE%\\bin\\vargus.cmd', { USERPROFILE: 'C:\\Users\\a$&b' }, 'win32'), 'C:\\Users\\a$&b\\bin\\vargus.cmd')

  assert.equal(unquoteLauncherToken('"/tmp/home\\$user/\\"q\\"/\\\\/\\`x/vargus"', 'linux'), '/tmp/home$user/"q"/\\/`x/vargus')
  assert.equal(unquoteLauncherToken("'C:\\O''Brien\\vargus.cmd'", 'win32', { powershell: true }), "C:\\O'Brien\\vargus.cmd")
  assert.equal(unquoteLauncherToken('"\\\\server\\share\\bin\\vargus.cmd"', 'win32'), '\\\\server\\share\\bin\\vargus.cmd')

  assert.equal(resolveLauncherToken('"/tmp/home\\$user/.local/bin/vargus"', { HOME: '/tmp/other' }, 'linux'), '/tmp/home$user/.local/bin/vargus')
  assert.equal(resolveLauncherToken('"$HOME/.local/bin/vargus"', { HOME: '/tmp/home\\$&user' }, 'linux'), '/tmp/home\\$&user/.local/bin/vargus')
  assert.equal(resolveLauncherToken('"\\$HOME/bin/vargus"', { HOME: '/tmp/home' }, 'linux'), '$HOME/bin/vargus')
  assert.equal(resolveLauncherToken('"~/.local/bin/vargus"', { HOME: '/tmp/home' }, 'linux'), '~/.local/bin/vargus')
  assert.equal(resolveLauncherToken("'C:\\O''Brien\\vargus.cmd'", { USERPROFILE: 'C:\\Users\\Pat' }, 'win32', { powershell: true }), "C:\\O'Brien\\vargus.cmd")
  assert.equal(resolveLauncherToken('"\\\\server\\share\\bin\\vargus.cmd"', {}, 'win32'), '\\\\server\\share\\bin\\vargus.cmd')
})

test('link and unlink manage POSIX symlinks safely and warn on PATH or shadowing', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'vargus-link-posix-'))
  try {
    const checkoutA = await fixtureCheckout(join(dir, 'a'))
    const checkoutB = await fixtureCheckout(join(dir, 'b'))
    const binDir = join(dir, 'bin')
    const earlyDir = join(dir, 'early')
    await mkdir(earlyDir)

    const envMissingPath = { HOME: dir, PATH: '/usr/bin' }
    const created = await linkLauncher({ dir: binDir, checkout: checkoutA, env: envMissingPath, platform: 'linux' })
    assert.equal(created.state, 'created')
    assert.equal(created.onPath, false)
    assert.equal(await readlink(join(binDir, 'vargus')), join(checkoutA, 'bin', 'vargus'))

    const envWithPath = { HOME: dir, PATH: `${binDir}:/usr/bin` }
    const again = await linkLauncher({ dir: binDir, checkout: checkoutA, env: envWithPath, platform: 'linux' })
    assert.equal(again.state, 'already')
    assert.equal(again.onPath, true)
    assert.equal(again.shadowing, undefined)

    // Shadowed by an earlier vargus on PATH
    await writeFile(join(earlyDir, 'vargus'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const shadowed = await linkLauncher({
      dir: binDir,
      checkout: checkoutA,
      env: { HOME: dir, PATH: `${earlyDir}:${binDir}` },
      platform: 'linux',
    })
    assert.equal(shadowed.shadowing?.path, join(earlyDir, 'vargus'))

    // Repointing over another checkout (and over a broken symlink) works
    const updated = await linkLauncher({ dir: binDir, checkout: checkoutB, env: envWithPath, platform: 'linux' })
    assert.equal(updated.state, 'updated')
    assert.equal(updated.previousTarget, join(checkoutA, 'bin', 'vargus'))
    assert.equal(await readlink(join(binDir, 'vargus')), join(checkoutB, 'bin', 'vargus'))

    await rm(checkoutB, { recursive: true, force: true })
    const repaired = await linkLauncher({ dir: binDir, checkout: checkoutA, env: envWithPath, platform: 'linux' })
    assert.equal(repaired.state, 'updated')

    // Unlink refuses another checkout's link, removes matching link, and is idempotent without creating absent dir
    await assert.rejects(
      unlinkLauncher({ dir: binDir, checkout: join(dir, 'other'), env: envWithPath, platform: 'linux' }),
      /points to another VArgus checkout/,
    )
    const removed = await unlinkLauncher({ dir: binDir, checkout: checkoutA, env: envWithPath, platform: 'linux' })
    assert.equal(removed.state, 'removed')
    assert.deepEqual(await readdir(binDir), [])
    const absentDir = join(dir, 'never-created')
    const absent = await unlinkLauncher({ dir: absentDir, checkout: checkoutA, env: envWithPath, platform: 'linux' })
    assert.equal(absent.state, 'absent')
    await assert.rejects(lstat(absentDir), { code: 'ENOENT' })

    // Unrelated file or checkout bin entry is never overwritten or unlinked
    await assert.rejects(
      unlinkLauncher({ dir: join(checkoutA, 'bin'), checkout: checkoutA, env: envWithPath, platform: 'linux' }),
      /checkout launcher/,
    )
    await writeFile(join(binDir, 'vargus'), 'custom command')
    await chmod(join(binDir, 'vargus'), 0o755)
    await assert.rejects(linkLauncher({ dir: binDir, checkout: checkoutA, env: envWithPath, platform: 'linux' }), /unrelated command/)
    await assert.rejects(unlinkLauncher({ dir: binDir, checkout: checkoutA, env: envWithPath, platform: 'linux' }), /unrelated command/)
    assert.equal(await readFile(join(binDir, 'vargus'), 'utf8'), 'custom command')

    // CLI link/unlink subcommands via bin/vargus
    const cliDir = join(dir, 'cli-bin')
    const cliOut = await exec(join(checkoutA, 'bin', 'vargus'), ['link', '--dir', cliDir], {
      env: { ...process.env, HOME: dir, PATH: `${cliDir}:${process.env.PATH}` },
    })
    assert.match(cliOut.stdout, /VArgus launcher linked/)
    const cliUnlink = await exec(join(checkoutA, 'bin', 'vargus'), ['unlink', '--dir', cliDir], {
      env: { ...process.env, HOME: dir },
    })
    assert.match(cliUnlink.stdout, /VArgus launcher removed/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('link and unlink manage Windows forwarding vargus.cmd safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-link-win32-'))
  try {
    const checkoutA = await fixtureCheckout(join(dir, 'a'))
    const checkoutB = await fixtureCheckout(join(dir, 'b'))
    const binDir = join(dir, 'bin')
    const env = { USERPROFILE: dir, PATH: binDir, PATHEXT: '.CMD;.EXE' }

    const created = await linkLauncher({ dir: binDir, checkout: checkoutA, env, platform: 'win32' })
    assert.equal(created.state, 'created')
    assert.equal(created.onPath, true)
    assert.equal(await readFile(join(binDir, 'vargus.cmd'), 'utf8'), windowsForwarderContent(join(checkoutA, 'bin', 'vargus.cmd')))

    const again = await linkLauncher({ dir: binDir, checkout: checkoutA, env, platform: 'win32' })
    assert.equal(again.state, 'already')

    if (process.platform === 'win32') {
      const execEnv = { ...env, PATH: [env.PATH, dirname(process.execPath)].join(delimiter) }
      const { stdout } = await exec(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', join(binDir, 'vargus.cmd'), '--help'], { env: execEnv })
      assert.match(stdout, /vargus install\|remove/)
    }

    const updated = await linkLauncher({ dir: binDir, checkout: checkoutB, env, platform: 'win32' })
    assert.equal(updated.state, 'updated')
    assert.equal(await readFile(join(binDir, 'vargus.cmd'), 'utf8'), windowsForwarderContent(join(checkoutB, 'bin', 'vargus.cmd')))

    await assert.rejects(
      unlinkLauncher({ dir: binDir, checkout: checkoutA, env, platform: 'win32' }),
      /points to another VArgus checkout/,
    )
    const removed = await unlinkLauncher({ dir: binDir, checkout: checkoutB, env, platform: 'win32' })
    assert.equal(removed.state, 'removed')
    assert.deepEqual(await readdir(binDir), [])

    await writeFile(join(binDir, 'vargus.cmd'), '@echo off\r\necho unrelated\r\n')
    await assert.rejects(linkLauncher({ dir: binDir, checkout: checkoutA, env, platform: 'win32' }), /unrelated command/)
    await assert.rejects(unlinkLauncher({ dir: binDir, checkout: checkoutA, env, platform: 'win32' }), /unrelated command/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Codex tmux controls fail outside Codex with host guidance and keep thread-bound off/status clean', async () => {
  const outsideEnv = { CODEX_THREAD_ID: '' }
  await assert.rejects(
    runCli(['reload'], outsideEnv),
    /vargus reload is for Codex CLI's tmux\/psmux helper only.*--pane \[SESSION:\]%ID \(or --session SESSION\) and --socket.*vargus\.jsonc apply automatically.*\/reload.*\/reload-plugins.*Antigravity/,
  )
  for (const action of ['status', 'off'] as const) {
    await assert.rejects(
      runCli([action], outsideEnv),
      new RegExp(`vargus ${action} is for Codex CLI's tmux/psmux helper only.*--pane \\[SESSION:\\]%ID \\(or --session SESSION\\) and --socket.*/vargus ${action}.*/statusline.*/config`),
    )
  }
  await assert.rejects(
    runCli(['on'], outsideEnv),
    /Inside Codex, run !vargus on.*Codex CLI only/,
  )

  const home = await mkdtemp(join(tmpdir(), 'vargus-cli-codex-off-'))
  try {
    for (const action of ['status', 'off'] as const) {
      const res = await runCli([action], { CODEX_THREAD_ID: '00000000-0000-0000-0000-000000000001', CODEX_HOME: home })
      assert.match(res.stdout, /^VArgus is off for this Codex thread\.$/m)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('POSIX bin/vargus defaults NODE_COMPILE_CACHE under TMPDIR and preserves explicit overrides', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-bin-cache-'))
  try {
    const unsetDir = join(dir, 'unset')
    const emptyDir = join(dir, 'empty')
    await mkdir(unsetDir)
    await mkdir(emptyDir)

    const envUnset: NodeJS.ProcessEnv = { ...process.env, TMPDIR: unsetDir }
    delete envUnset.NODE_COMPILE_CACHE
    const res1 = await exec(resolve('bin/vargus'), ['--version'], { env: envUnset, timeout: 10000 })
    assert.match(res1.stdout, /^vargus /)
    const created = await readdir(unsetDir)
    assert.ok(created.some(name => name.startsWith('vargus-node-cache-')), `expected default cache dir in ${JSON.stringify(created)}`)

    const res2 = await exec(resolve('bin/vargus'), ['--version'], {
      env: { ...process.env, TMPDIR: emptyDir, NODE_COMPILE_CACHE: '' },
      timeout: 10000,
    })
    assert.match(res2.stdout, /^vargus /)
    assert.deepEqual(await readdir(emptyDir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Windows bin/vargus.cmd defaults NODE_COMPILE_CACHE under TEMP and preserves explicit overrides', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-cmd-cache-'))
  try {
    const unsetTemp = join(dir, 'unset temp')
    const customTemp = join(dir, 'custom-temp')
    const customCache = join(dir, 'custom cache')
    const emptyTemp = join(dir, 'empty-temp')
    for (const folder of [unsetTemp, customTemp, emptyTemp]) await mkdir(folder)

    const comspec = process.env.ComSpec ?? 'cmd.exe'
    const cmdPath = resolve('bin/vargus.cmd')
    const baseEnv: NodeJS.ProcessEnv = { ...process.env }
    for (const key of Object.keys(baseEnv)) {
      if (/^(node_compile_cache|node_disable_compile_cache|temp|tmp)$/i.test(key)) delete baseEnv[key]
    }

    const res1 = await exec(comspec, ['/d', '/c', cmdPath, '--version'], {
      env: { ...baseEnv, TEMP: unsetTemp, TMP: unsetTemp },
      windowsHide: true,
      timeout: 10000,
    })
    assert.match(res1.stdout, /^vargus /)
    assert.ok((await readdir(unsetTemp)).includes('vargus-node-cache'))
    assert.ok((await readdir(join(unsetTemp, 'vargus-node-cache'))).length > 0)

    const res2 = await exec(comspec, ['/d', '/c', cmdPath, '--version'], {
      env: { ...baseEnv, TEMP: customTemp, TMP: customTemp, NODE_COMPILE_CACHE: customCache },
      windowsHide: true,
      timeout: 10000,
    })
    assert.match(res2.stdout, /^vargus /)
    assert.deepEqual(await readdir(customTemp), [])
    assert.ok((await readdir(customCache)).length > 0)

    // Windows cmd.exe `if not defined` treats an empty value as undefined.
    const res3 = await exec(comspec, ['/d', '/c', cmdPath, '--version'], {
      env: { ...baseEnv, TEMP: emptyTemp, TMP: emptyTemp, NODE_COMPILE_CACHE: '' },
      windowsHide: true,
      timeout: 10000,
    })
    assert.match(res3.stdout, /^vargus /)
    assert.ok((await readdir(emptyTemp)).includes('vargus-node-cache'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
