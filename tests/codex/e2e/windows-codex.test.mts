import { fixtureCheckout } from '../../checkout.mts'
import { withIsolatedWindowsProfile } from '../../native-fixture.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { applicationProcesses } from '../../../src/outputs/tmux/process.ts'
import { applicationTargets } from '../../../src/outputs/tmux/target.ts'
import { PaneInput } from '../../../src/outputs/tmux/input.ts'
import { TmuxOutput } from '../../../src/outputs/tmux/client.ts'

const exec = promisify(execFile)
const windows = process.platform === 'win32'
const quote = (text: string) => "'" + text.replaceAll("'", "''") + "'"
async function waitForStatus(run: (...args: string[]) => Promise<string>, status: string): Promise<void> {
  const until = Date.now() + 8000
  while (await run('show-options', '-v', 'status') !== status && Date.now() < until) await delay(50)
  assert.equal(await run('show-options', '-v', 'status'), status)
}
test('Windows psmux preserves existing custom rows and renders, reloads and restores official Codex', { skip: !windows, timeout: 120000 }, async () => {
  await withIsolatedWindowsProfile('vargus-windows-test-', async ({ dir, tmp: temporary, onCleanup }) => {
  const checkout = await fixtureCheckout(dir)
  const home = join(dir, 'codex'), project = join(dir, 'project')
  for (const folder of [home, project]) await mkdir(folder)
  let posts = 0
  const provider = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.end('{}'); return }
    let body = ''; for await (const part of req) body += String(part)
    const title = JSON.parse(body).text?.format !== undefined
    const id = `windows_${++posts}`
    const events = [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${id}`,
        content: [{ type: 'output_text', text: title ? JSON.stringify({ title: 'Windows native test' }) : 'WINDOWS NATIVE RESPONSE' }] } },
      { type: 'response.completed', response: { id, usage: { input_tokens: 42424, input_tokens_details: { cached_tokens: 40000 },
        output_tokens: 777, total_tokens: 43201 } } },
    ]
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' })
    res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
  })
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening')
  onCleanup(async () => {
    provider.closeAllConnections()
    await new Promise<void>(done => provider.close(() => done()))
  })
  const port = (provider.address() as { port: number }).port
  const config = `model = "gpt-6.1-sol"
model_provider = "local_mock"
check_for_update_on_startup = false
[features]
hooks = true
[tui]
status_line = ["thread-id", "model-with-reasoning", "current-dir"]
screen_reader_detection_done = true
[tui.model_availability_nux]
"gpt-6.1-sol" = 99
[model_providers.local_mock]
name = "Windows local test"
base_url = "http://127.0.0.1:${port}/v1"
env_key = "VARGUS_LOCAL_TEST_KEY"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = false
[projects.${JSON.stringify(project)}]
trust_level = "trusted"
`
  await writeFile(join(home, 'config.toml'), config)
  const socket = join(dir, 'server')
  await mkdir(join(home, 'vargus', 'autostart'), { recursive: true })
  const callback = (action: string) => ({ type: 'command',
    command: `& ${quote(join(checkout, 'bin/vargus.cmd'))} hook ${action} --socket ${quote(socket)}`, async: true, timeout: 30 })
  await writeFile(join(home, 'hooks.json'), JSON.stringify({ hooks: {
    SessionStart: [{ matcher: '^(startup|resume|clear|fork)$', hooks: [callback('session-start')] }],
    UserPromptSubmit: [{ hooks: [callback('prompt')] }],
  } }))
  const env = { ...process.env, CODEX_HOME: home, TMP: temporary, TEMP: temporary, TMUX: '', TMUX_PANE: '', VARGUS_LOCAL_TEST_KEY: 'local-test-only' }
  const run = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args], { env, windowsHide: true })).stdout.replace(/\r?\n$/, '')
  let pane = '', thread = ''
  const screen = () => run('capture-pane', '-p', '-t', pane)
  const wait = async (read: () => Promise<string>, pattern: RegExp) => {
    let value = ''; const until = Date.now() + 20000
    do { value = await read(); if (pattern.test(value)) return value; await delay(150) } while (Date.now() < until)
    assert.match(value, pattern, await screen()); return value
  }
  const control = async (action: string) => exec(process.execPath, [join(checkout, 'src/cli.ts'), action, '--socket', socket, '--pane', pane],
    { cwd: project, windowsHide: true, env: { ...env, VARGUS_CLI_MAIN: '1', CODEX_THREAD_ID: thread }, timeout: 25000 })
  const rawRow = async () => { try { return await run('show-options', '-p', '-v', '-t', pane, '@vargus_line') } catch { return '' } }
  const row = async () => (await rawRow()).replace(/#\[[^\]]*\]/g, '')
  onCleanup(async () => { await run('kill-server') })
  onCleanup(async () => { if (thread) await control('off') })
    // Trust bypass is confined to this isolated home and these vetted test hooks.
    const script = `& codex --no-daemon --no-alt-screen --dangerously-bypass-hook-trust -C ${quote(project)}`
    await run('new-session', '-d', '-s', 'test', '-x', '180', '-y', '45',
      'pwsh -NoProfile -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64'))
    pane = await run('display-message', '-p', '#{pane_id}')
    await wait(screen, /Ask Codex to do anything/)
    const target = (await applicationTargets('codex', socket))[0]!
    assert.ok(target, JSON.stringify({ panes: await run('list-panes', '-a', '-F', '#{socket_path}|#{pane_id}|#{pane_pid}|#{pane_current_command}'),
      processes: (await applicationProcesses()).filter(p => ['codex', 'pwsh', 'node', 'cmd', 'tmux'].includes(p.command)) }))
    assert.equal(target.pane, pane)
    const snapshot = await new PaneInput(target).snapshot()
    assert.equal(snapshot.command, 'codex')
    assert.ok(Number.isFinite(snapshot.x) && Number.isFinite(snapshot.y) && snapshot.width === 180)
    // Preserve a custom first row without reading a raw status-format value.
    await run('set-option', 'status-format[0]', 'ORIGINAL WINDOWS ROW #{session_name}')
    const before = JSON.parse(await run('dump-state'))
    thread = (await wait(screen, /[0-9a-f]{8}-[0-9a-f-]{27}/)).match(/[0-9a-f]{8}-[0-9a-f-]{27}/)![0]
    await run('send-keys', '-l', '-t', pane, 'Windows local test prompt')
    await wait(screen, /Windows local test prompt/)
    await delay(250)
    await run('send-keys', '-t', pane, 'Enter')
    await wait(screen, /WINDOWS NATIVE RESPONSE/)
    await delay(500)
    const afterPrompt = posts
    assert.ok(afterPrompt > 0)
    const rendered = await wait(row, /token:3\.2k/)
    assert.match(rendered, /token:3\.2k\(94\.3%\)/)
    if (!process.env.NO_COLOR) {
      assert.match(await rawRow(), /#\[fg=#[0-9a-f]{6},nobold\]token:#\[fg=#[0-9a-f]{6},nobold\]3\.2k/)
    } else {
      assert.doesNotMatch(await rawRow(), /#\[fg=#/)
    }
    console.log('WINDOWS_HOOK_ACTIVATED', thread)
    assert.match((await control('on')).stdout, /VArgus is (?:already )?on/)
    await wait(row, /token:3\.2k/)
    assert.equal(await run('show-options', '-v', 'status'), '2')
    assert.equal(JSON.parse(await run('dump-state')).status_format[0], before.status_format[0])
    assert.match((await control('status')).stdout, /VArgus is on/)
    assert.match((await control('reload')).stdout, /reloaded/)
    await wait(row, /token:3\.2k/)
    assert.match((await control('off')).stdout, /VArgus is off/)
    await wait(rawRow, /^$/)
    await wait(screen, new RegExp(thread))
    assert.equal(await run('show-options', '-v', 'status'), 'on')
    assert.equal(JSON.parse(await run('dump-state')).status_format[0], before.status_format[0])
    assert.equal(await readFile(join(home, 'config.toml'), 'utf8'), config)
    assert.equal(posts, afterPrompt, 'controls must not contact the model; the prompt is the positive control')
    // Two owners share a row; one departing owner must not remove the other.
    const first = new TmuxOutput(socket, pane, join(dir, 'owners'))
    const other = await run('new-window', '-d', '-P', '-F', '#{pane_id}')
    const second = new TmuxOutput(socket, other, join(dir, 'owners'))
    onCleanup(() => first.detach())
    onCleanup(() => second.detach())
    await first.attach(); await second.attach(); await first.detach()
    assert.equal(await run('show-options', '-v', 'status'), 'on')
    const otherWindow = await run('display-message', '-p', '-t', other, '#{window_id}')
    await run('select-window', '-t', otherWindow)
    await waitForStatus(run, '2')
    assert.equal(await run('show-options', '-v', 'status'), '2')
    await second.detach()
    assert.equal(await run('show-options', '-v', 'status'), 'on')
    console.log(JSON.stringify({ windowsNative: true, thread, pane, postsBeforeControls: afterPrompt, postsAfterControls: posts, originalRow: before.status_format[0] }))
  })
})
