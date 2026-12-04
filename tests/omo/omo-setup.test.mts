import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, writeFile, readdir, rm, symlink } from 'node:fs/promises'
import { fixtureCheckout } from '../checkout.mts'
import { tmpdir } from 'node:os'
import { delimiter, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import vargus from '../../src/hosts/omo/register.ts'
import { main } from '../../src/cli.ts'
import { omo, resolveOmoAgentDir, resolveOmoInvocation } from '../../src/cli/omo.ts'
import { host } from './omo-host.mts'
test('portable OmO setup loads the real entry and removes only the owned loader', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-install-'))
  try {
    const unrelated = join(dir, 'other.ts')
    await writeFile(unrelated, 'export default function () {}')
    await assert.rejects(main(['omo', 'install', '--dir', dir]), /vargus install omo/)
    await main(['install', 'omo', '--dir', dir])
    const loader = await readFile(join(dir, 'vargus.ts'), 'utf8')
    const spec = /from ("[^"]+");/.exec(loader)?.[1]
    assert.ok(spec)
    const entry = await import(JSON.parse(spec))
    assert.equal(entry.default, vargus)
    const oldEntry = new URL('../../extensions/omo.ts', import.meta.url).href
    await writeFile(join(dir, 'vargus.ts'),
      `// VArgus OmO native extension loader.\nexport { default } from ${JSON.stringify(oldEntry)};\n`)
    await main(['install', 'omo', '--dir', dir])
    assert.equal(await readFile(join(dir, 'vargus.ts'), 'utf8'), loader)
    await assert.rejects(main(['omo', 'remove', '--dir', dir]), /vargus remove omo/)
    await main(['remove', 'omo', '--dir', dir])
    assert.deepEqual(await readdir(dir), ['other.ts'])
    assert.equal(await readFile(unrelated, 'utf8'), 'export default function () {}')
    await writeFile(join(dir, 'vargus.ts'), 'unrelated user extension')
    await assert.rejects(main(['install', 'omo', '--dir', dir]), /unrelated or modified/)
    await assert.rejects(main(['remove', 'omo', '--dir', dir]), /unrelated or modified/)
    assert.equal(await readFile(join(dir, 'vargus.ts'), 'utf8'), 'unrelated user extension')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('OmO reinstall updates a symlinked loader at its target', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-linked-'))
  const extensions = join(dir, 'extensions')
  const target = join(dir, 'vargus.ts')
  const link = join(extensions, 'vargus.ts')
  const config = join(dir, 'options.json')
  try {
    await main(['install', 'omo', '--dir', dir])
    await mkdir(extensions)
    await symlink(target, link)
    await writeFile(config, '{"model":false}')
    await main(['install', 'omo', '--dir', extensions, '--config', config])
    assert.ok((await lstat(link)).isSymbolicLink())
    const updated = await readFile(target, 'utf8')
    assert.match(updated, /export default configuredVargus\(/)
    await main(['remove', 'omo', '--dir', extensions])
    assert.deepEqual(await readdir(extensions), [])
    assert.equal(await readFile(target, 'utf8'), updated)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('OmO options file applies on reload and keeps session overrides', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-config-'))
  const first = host()
  const fresh = host()
  const config = join(dir, 'shared options.jsonc')
  const extensions = join(dir, 'extensions')
  const loader = join(extensions, 'vargus.ts')
  const readRow = (h: ReturnType<typeof host>) => h.row?.render(200).join('') ?? ''
  try {
    const checkout = await fixtureCheckout(dir)
    const { main } = await import(pathToFileURL(join(checkout, 'src/cli.ts')).href)
    await writeFile(join(checkout, 'vargus.jsonc'), '// checkout default\n{"model":false, "context":false}')
    await writeFile(config, '{/* from a shared file */ "model":false,"rateLimits":false}')
    await main(['install', 'omo', '--dir', extensions])
    const unconfigured = await import(pathToFileURL(loader).href + '?default')
    first.load(unconfigured.default); await first.event('session_start')
    assert.ok(readRow(first).includes('/repo'))
    assert.doesNotMatch(readRow(first), /sol|ctx:/)
    first.event('session_shutdown')
    await main(['install', 'omo', '--config', relative(process.cwd(), config), '--dir', extensions])
    const installed = await readFile(loader, 'utf8')
    await main(['install', 'omo', '--dir', extensions])
    assert.equal(await readFile(loader, 'utf8'), installed)
    const { default: factory } = await import(pathToFileURL(loader).href)

    first.load(factory); await first.event('session_start')
    assert.equal(first.hidden, true)
    assert.doesNotMatch(readRow(first), /sol/)
    assert.equal(first.listeners, 0)
    await first.command('config {"model":true}')
    assert.match(readRow(first), /sol/)
    assert.doesNotMatch(readRow(first), /ctx:/)
    assert.equal(first.listeners, 0)

    await writeFile(config, '{"model":false,"rateLimits":true}')
    first.event('session_shutdown')
    first.load(factory); await first.event('session_start')
    assert.match(readRow(first), /sol/)
    assert.equal(first.listeners, 1)
    fresh.load(factory); await fresh.event('session_start')
    assert.doesNotMatch(readRow(fresh), /sol/)
    assert.equal(fresh.listeners, 1)

    const invalid = join(dir, 'invalid.json')
    await writeFile(invalid, '[]')
    await assert.rejects(main(['install', 'omo', '--dir', extensions, '--config', invalid]), /JSON options object/)
    assert.equal(await readFile(loader, 'utf8'), installed)
    await main(['remove', 'omo', '--dir', extensions])
    assert.deepEqual(await readdir(extensions), [])
    assert.equal(await readFile(config, 'utf8'), '{"model":false,"rateLimits":true}')
  } finally {
    first.event('session_shutdown'); fresh.event('session_shutdown')
    await rm(dir, { recursive: true, force: true })
  }
})

test('OmO default agent-dir resolution handles valid, missing, and invalid CLI output cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-omo-default-'))
  try {
    const agentDir = join(dir, 'agent-dir')
    const logs: string[] = []
    t.mock.method(console, 'log', (msg: unknown) => logs.push(String(msg)))

    assert.equal(await omo(['install'], { resolveAgentDir: async () => agentDir }), 0)
    assert.match(logs[0]!, /VArgus loader installed/)
    assert.ok((await readFile(join(agentDir, 'extensions', 'vargus.ts'), 'utf8')).includes('register.ts'))

    logs.length = 0
    assert.equal(await omo(['install'], { resolveAgentDir: async () => agentDir }), 0)
    assert.match(logs[0]!, /already configured/)

    logs.length = 0
    assert.equal(await omo(['remove'], { resolveAgentDir: async () => agentDir }), 0)
    assert.match(logs[0]!, /VArgus loader removed/)

    logs.length = 0
    assert.equal(await omo(['remove'], { resolveAgentDir: async () => agentDir }), 0)
    assert.match(logs[0]!, /not configured/)

    await assert.rejects(
      resolveOmoAgentDir({ env: { PATH: join(dir, 'empty-bin') } }),
      /OmO CLI was not found on PATH/,
    )

    if (process.platform !== 'win32') {
      const binDir = join(dir, 'bin')
      await mkdir(binDir)
      const shim = join(binDir, 'omo')
      await writeFile(shim, `#!/usr/bin/env node\nconsole.log(process.env.OMO_REPLY)\n`, { mode: 0o700 })
      const baseEnv = { PATH: [binDir, join(process.execPath, '..')].join(delimiter) }
      assert.equal(
        await resolveOmoAgentDir({ env: { ...baseEnv, OMO_REPLY: JSON.stringify({ version: 1, ok: true, dir: agentDir }) } }),
        agentDir,
      )
      await assert.rejects(
        resolveOmoAgentDir({ env: { ...baseEnv, OMO_REPLY: 'not-json' } }),
        /OmO did not report its agent directory/,
      )
      await assert.rejects(
        resolveOmoAgentDir({ env: { ...baseEnv, OMO_REPLY: JSON.stringify({ version: 1, ok: false }) } }),
        /OmO did not report its agent directory/,
      )
    }

    // Windows invocation resolution: .cmd/.bat uses cmd /d /s /c with outer quotes + windowsVerbatimArguments
    const winCmdDir = join(dir, 'My Tools')
    const winBadDir = join(dir, 'bad%dir')
    const winExeDir = join(dir, 'exe-bin')
    await mkdir(winCmdDir)
    await mkdir(winBadDir)
    await mkdir(winExeDir)
    const cmdCandidate = join(winCmdDir, 'omo.cmd')
    const exeCandidate = join(winExeDir, 'omo.exe')
    await writeFile(cmdCandidate, '@echo off\r\n')
    await writeFile(join(winBadDir, 'omo.cmd'), '@echo off\r\n')
    await writeFile(exeCandidate, '')

    const cmdInv = await resolveOmoInvocation({ PATH: winCmdDir, PATHEXT: '.CMD;.EXE', ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, 'win32')
    assert.equal(cmdInv.file, 'C:\\Windows\\System32\\cmd.exe')
    assert.deepEqual(cmdInv.args, ['/d', '/s', '/c', `""${cmdCandidate}" config agent-dir --json"`])
    assert.equal(cmdInv.windowsVerbatimArguments, true)

    const exeInv = await resolveOmoInvocation({ PATH: winExeDir, PATHEXT: '.EXE;.CMD' }, 'win32')
    assert.equal(exeInv.file, exeCandidate)
    assert.deepEqual(exeInv.args, ['config', 'agent-dir', '--json'])
    assert.equal(exeInv.windowsVerbatimArguments, undefined)

    await assert.rejects(
      resolveOmoInvocation({ PATH: winBadDir, PATHEXT: '.CMD' }, 'win32'),
      /OmO CLI was not found on PATH/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
