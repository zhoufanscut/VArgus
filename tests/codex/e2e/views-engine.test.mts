import { fixtureCheckout } from '../../checkout.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm, utimes } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import zlib, { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { PaneInput } from '../../../src/outputs/tmux/input.ts'
import { codexComposer } from '../../../src/hosts/codex/footer.ts'
import { RolloutReader, findRollout } from '../../../src/hosts/codex/rollout.ts'
import { Views, selectedView } from '../../../src/hosts/codex/views.ts'
import { foldDescendantCounts, RolloutReaderCache } from '../../../src/cli/codex/worker.ts'
import { detectWsl } from '../../../src/node/wsl.ts'
import { nativeFixtureEnv, removeNativeFixture, startTestDaemon } from '../../native-fixture.mts'

const exec = promisify(execFile)
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
const pending = async (controlRoot: string, thread: string) => {
  for (const name of await readdir(join(controlRoot, 'footers'))) {
    try {
      if (JSON.parse(await readFile(join(controlRoot, 'footers', name), 'utf8')).thread === thread) return 'pending'
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return 'restored'
}

const crowdedSelection = ['current-dir', 'model-with-reasoning', 'five-hour-limit', 'weekly-limit', 'context-used', 'approval-mode', 'permissions', 'run-state', 'git-branch', 'branch-changes']
for (const fixture of [
  { initialPrompt: '', selection: ['session-id'], crowded: false },
  { initialPrompt: '', selection: crowdedSelection, crowded: true },
  { initialPrompt: '', selection: ['thread-id', ...crowdedSelection], crowded: true },
  { initialPrompt: '', selection: ['thread-name'], crowded: false },
]) test(`official Codex follows sibling views and restores them on visit${fixture.crowded ? ' (crowded fullscreen footer, cold config' + (fixture.selection[0] === 'thread-id' ? ', full ID' : '') + ')' : fixture.selection[0] === 'thread-name' ? ' (quoted title)' : ''}`, { timeout: 90000 }, async () => {
  const { initialPrompt, selection, crowded } = fixture
  const quotedTitle = !crowded && selection[0] === 'thread-name'
  const columns = crowded ? 177 : 157
  const dir = await mkdtemp(join(tmpdir(), 'vargus-standalone-test-'))
  const checkout = await fixtureCheckout(dir)
  const cfg = join(dir, 'codex'), project = join(dir, 'project'), temporary = join(dir, 'tmp')
  for (const folder of [cfg, project, temporary]) await mkdir(folder)
  const env = nativeFixtureEnv(dir, { CODEX_HOME: cfg, TMPDIR: temporary, VARGUS_LOCAL_TEST_KEY: 'local-test-only',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', TMUX: '', TMUX_PANE: '' })
  const configReads = join(dir, 'config-reads.log')
  const gitStatusReads = join(dir, 'git-status-reads.log')
  if (crowded) {
    const shim = join(dir, 'bin'); await mkdir(shim)
    const codex = (await exec('which', ['codex'])).stdout.trim()
    const git = (await exec('which', ['git'])).stdout.trim()
    await writeFile(join(shim, 'codex'), `#!/usr/bin/env python3
import sys,time,os
if sys.argv[1:3] == ['app-server','--stdio']:
    with open(${JSON.stringify(configReads)}, 'a') as f: f.write(str(time.monotonic())+'\\n')
    time.sleep(1)
os.execv(${JSON.stringify(codex)}, ['codex']+sys.argv[1:])
`, { mode: 0o700 })
    await writeFile(join(shim, 'git'), `#!/usr/bin/env python3
import sys,time,os
with open(${JSON.stringify(gitStatusReads)}, 'a') as f: f.write(' '.join(sys.argv[1:])+'\\n')
if sys.argv[1:4] == ['-c','core.fsmonitor=false','status']:
    time.sleep(0.7)
os.execv(${JSON.stringify(git)}, ['git']+sys.argv[1:])
`, { mode: 0o700 })
    Object.assign(env, { PATH: shim + ':' + process.env.PATH })
    await exec('git', ['init', '-q', '-b', 'main'], { cwd: project })
    await writeFile(join(project, 'lines.txt'), 'old\n'.repeat(327))
    const commit = () => exec('git', ['-c', 'user.name=Local fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qam', 'fixture'], { cwd: project })
    await exec('git', ['add', '.'], { cwd: project }); await commit()
    await exec('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: project })
    await exec('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], { cwd: project })
    await exec('git', ['checkout', '-qb', 'feat/codex-support'], { cwd: project })
    await writeFile(join(project, 'lines.txt'), 'new\n'.repeat(3958)); await commit()
  }
  const reads = async () => (await readFile(configReads, 'utf8')).trim().split('\n').filter(Boolean).length
  let posts = 0, spawned = false
  const provider = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.end('{}'); return }
    let text = ''; for await (const part of req) text += String(part)
    const request = JSON.parse(text)
    const title = request.text?.format !== undefined
    const id = `response_${++posts}`
    const call = !title && !spawned
    if (call) spawned = true
    const calls = ['first', 'second'].map(name => ({
      type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', id: `fc_${name}`, call_id: `call_${name}`,
      arguments: JSON.stringify({ message: `${name.toUpperCase()}_CHILD local response.`, agent_type: 'default', task_name: crowded ? 'follow_test_' + name : name, fork_turns: 'none' }),
    }))
    const first = text.includes('FIRST_CHILD'), second = text.includes('SECOND_CHILD')
    // Child requests contain their own task marker; the parent's tool history contains both.
    const child = first && !second ? 'first' : second && !first ? 'second' : undefined
    console.log('MOCK_USAGE', JSON.stringify({ title, child, first, second }))
    const events = call ? [
      { type: 'response.created', response: { id } },
      ...calls.flatMap((item, index) => [
        { type: 'response.output_item.added', output_index: index, item: { ...item, arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: index, delta: item.arguments },
        { type: 'response.function_call_arguments.done', item_id: item.id, output_index: index, arguments: item.arguments },
        { type: 'response.output_item.done', output_index: index, item },
      ]),
      { type: 'response.completed', response: { id, usage: { input_tokens: 1000, output_tokens: 10, total_tokens: 1010 } } },
    ] : [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${id}`,
        content: [{ type: 'output_text', text: title ? JSON.stringify({ title: quotedTitle ? 'Review `/root/first` details' : 'Local control test' }) : 'LOCAL CONTROL RESPONSE' }] } },
      { type: 'response.completed', response: { id, usage: { input_tokens: child === 'first' ? 8000 : child === 'second' ? 16000 : 42424, input_tokens_details: { cached_tokens: child ? 0 : 40000 },
        output_tokens: 777, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: child === 'first' ? 8777 : child === 'second' ? 16777 : 43201 } } },
    ]
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close',
      'x-codex-primary-used-percent': '27.5', 'x-codex-primary-window-minutes': '300',
      'x-codex-secondary-used-percent': '11', 'x-codex-secondary-window-minutes': '10080' })
    res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
  })
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening')
  const port = (provider.address() as { port: number }).port
  await writeFile(join(cfg, 'config.toml'), `model = "gpt-6.1-sol"
model_provider = "local_mock"
model_reasoning_effort = "${crowded ? 'xhigh' : 'low'}"
model_context_window = 200000
check_for_update_on_startup = false
[features]
plugins = false
[tui]
${selection === null ? '' : 'status_line = ' + JSON.stringify(selection)}
screen_reader_detection_done = true
fullscreen_transcript = ${crowded}
status_line_use_colors = true
[tui.model_availability_nux]
"gpt-6.1-sol" = 99
[model_providers.local_mock]
name = "Local test"
base_url = "http://127.0.0.1:${port}/v1"
env_key = "VARGUS_LOCAL_TEST_KEY"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = false
[projects.${JSON.stringify(project)}]
trust_level = "trusted"
`)
  const socket = join(dir, 'tmux')
  const tmux = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args], { env })).stdout.replace(/\n$/, '')
  let pane = '', before = ''
  let client: ReturnType<typeof spawn> | undefined
  const screen = () => tmux('capture-pane', '-p', '-t', pane)
  const row = async () => {
    try { return (await tmux('show-options', '-p', '-v', '-t', pane, '@vargus_line')).replace(/#\[[^\]]*\]/g, '') } catch { return '' }
  }
  const wait = async (read: () => Promise<string>, match: RegExp) => {
    let got = '', until = Date.now() + 12000
    do { got = await read(); if (match.test(got)) return got; await delay(100) } while (Date.now() < until)
    assert.match(got, match, await screen()); return got
  }
  let controls = 0
  const submit = async (text: string) => {
    const marker = text.startsWith('!') ? `VARGUS_CONTROL_DONE_${++controls}` : ''
    if (marker) text += `; printf '\\n${marker}\\n'`
    const buffer = `vargus-test-${process.pid}-${Date.now()}`
    await tmux('set-buffer', '-b', buffer, text)
    await tmux('paste-buffer', '-p', '-d', '-b', buffer, '-t', pane)
    if (text !== '/exit') {
      const literal = text.replace(/\s+/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      await wait(async () => (await screen()).replace(/\s+/g, ''), new RegExp(literal))
    }
    await delay(200)
    await tmux('send-keys', '-t', pane, 'Enter')
    if (marker) {
      await wait(screen, new RegExp('^\\s*(?:└ )?' + marker + '\\s*$', 'm'))
      const activity = async () => {
        const text = await screen()
        return text.slice(text.lastIndexOf(marker) + marker.length)
      }
      await wait(async () => {
        const value = await activity()
        return /^\s*Worked for /m.test(value) && !/^• (?:Running|Working) /m.test(value) ? 'idle' : 'busy'
      }, /^idle$/)
      assert.doesNotMatch(await activity(), /^• (?:Running|Working) /m)
    }
  }
  const command = (action: string, extra = '') => '!' + (crowded ? 'PATH=' + quote(env.PATH!) + ' ' : '') + 'COLUMNS=80 ' + quote(join(checkout, 'bin/vargus')) + ' ' + action + (extra ? ' ' + extra : '')
  try {
    // This daemon starts outside tmux: !command must not rely on inherited pane variables.
    await startTestDaemon(cfg, env)
    await tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'test', '-x', String(columns), '-y', '53', 'sleep 120')
    pane = await tmux('display-message', '-p', '#{pane_id}')
    await tmux('set-window-option', 'remain-on-exit', 'on')
    before = await tmux('show-options', '-t', 'test')
    client = spawn('script', ['-q', '-f', '-c', 'stty cols ' + columns + ' rows 53; exec tmux -S ' + quote(socket) + ' attach-session -t test', join(dir,'physical.log')], { env: { ...env, TERM:'xterm-256color' }, stdio:['pipe','ignore','ignore'] })
    await delay(300)

    const launch = ['env', `CODEX_HOME=${cfg}`, `TMPDIR=${temporary}`, 'VARGUS_LOCAL_TEST_KEY=local-test-only',
      'NO_PROXY=127.0.0.1,localhost', 'no_proxy=127.0.0.1,localhost', `PATH=${env.PATH}`, 'codex', ...(crowded ? [] : ['--no-alt-screen']), '-C', project].map(quote).join(' ')
    await tmux('respawn-pane', '-k', '-t', pane, launch + (initialPrompt ? ' ' + quote(initialPrompt) : ''))
    await wait(screen, /Ask Codex/)
    await delay(1000)
    const savedConfig = await readFile(join(cfg, 'config.toml'), 'utf8')
    const controlRoot = join(temporary, `vargus-control-${process.getuid?.() ?? 'user'}`)
    const records = async () => {
      const values: any[] = []
      for (const name of await readdir(controlRoot)) if (name.endsWith('.json')) {
        try { values.push(JSON.parse(await readFile(join(controlRoot, name), 'utf8'))) } catch (e) { if ((e as any).code !== 'ENOENT') throw e }
      }
      return values
    }
    const activation = '--socket ' + quote(socket)
    await submit(command('on', activation))
    await wait(row, /session:/)
    assert.equal(posts, 0)
    let active = (await records())[0]
    assert.equal(active.version, 8)
    if (!crowded) {
      const fake = join(dir, 'fake'), trace = join(dir, 'ps-trace.jsonl')
      await mkdir(fake)
      await writeFile(join(fake, 'ps'), `#!/usr/bin/env python3
import sys,time,os,pathlib,json
if '-p' in sys.argv:
    p=pathlib.Path(${JSON.stringify(controlRoot)})
    # Hold the request-loop liveness read until cleanup finishes. Startup
    # liveness reads have no request lock and must continue immediately.
    gated=bool(list(p.glob('*.request.lock')))
    until=time.monotonic()+5
    while gated and list(p.glob('*.json')) and time.monotonic()<until:
        time.sleep(0.02)
    with open(${JSON.stringify(trace)},'a') as f:
        f.write(json.dumps({'replies':[x.name for x in p.glob('*.reply')],'records':[x.name for x in p.glob('*.json')]})+'\\n')
os.execv('/usr/bin/ps',['ps']+sys.argv[1:])
  `, { mode: 0o700 })
      await exec(join(checkout, 'bin/vargus'), ['off'], { cwd: project, env: { ...env, CODEX_THREAD_ID: active.thread, PATH: fake + ':' + process.env.PATH } })
      const observations = (await readFile(trace, 'utf8')).trim().split('\n').map(l => JSON.parse(l))
      assert.ok(observations.some(o => o.replies.length > 0 && o.records.length === 0), 'reply must be present after helper exit in the forced acknowledgement race')
      await submit(command('on', activation))
      active = (await records())[0]
    }
    const readsBeforeVisits = crowded ? await reads() : 0
    await submit('Use two subagents for this local fixture.')
    await wait(screen, /LOCAL CONTROL RESPONSE/)
    await wait(row, /token:29\.8k/)
    assert.match(await wait(row, /🤖2/), /sol:/)
    assert.doesNotMatch(await row(), /gpt-6\.1-sol/)
    await delay(1000)
    const metas: any[] = []
    for (const name of await readdir(join(cfg, 'sessions'), { recursive: true })) if (name.endsWith('.jsonl')) {
      const first = (await readFile(join(cfg, 'sessions', name), 'utf8')).split('\n')[0]!
      metas.push(JSON.parse(first).payload)
    }
    const children = metas.filter(m => m.source?.subagent?.thread_spawn?.parent_thread_id === active.thread)
    assert.equal(children.length, 2)
    const expected = new Map(children.map(m => {
      const path = m.source.subagent.thread_spawn.agent_path
      return [path, { id: m.id, tokens: path.endsWith('first') ? '8.8k' : '16.8k' }]
    }))
    const afterTurns = posts
    // Footer commands temporarily hide the view label. Wait for completion
    // before navigating again; a fixed delay can cycle past the parent.
    const returnToParent = async () => {
      const family = [{ thread: active.thread }, ...children.map(child => ({
        thread: child.id, path: child.source.subagent.thread_spawn.agent_path,
      }))]
      const readyView = async (previous?: string) => {
        const snapshot = await new PaneInput(active.target).snapshot()
        const view = selectedView(snapshot, family, active.thread, 'first')
        const record = (await records())[0]
        return view && view.thread !== previous && codexComposer(snapshot, '')
          && record?.selected === view.thread && !record.error ? view.thread : ''
      }
      const id = /^[0-9a-f-]{36}$/
      let current = await wait(() => readyView(), id)
      for (let i = 0; i < children.length && current !== active.thread; i++) {
        await tmux('send-keys', '-t', pane, 'M-Right')
        current = await wait(() => readyView(current), id)
      }
      assert.equal(current, active.thread)
    }
    assert.ok(afterTurns > 0, 'positive control: real turns reached the same mock provider')
    if (quotedTitle) {
      for (let cycle = 0; cycle < 2; cycle++) {
        await submit(command('off'))
        await wait(async () => String((await records()).length), /^0$/)
        assert.deepEqual(await readdir(join(controlRoot, 'footers')), [])
        assert.match(await screen(), /Review `\/root\/first` details · Main \[default\]/)
        assert.equal(await row(), '')
        if (!cycle) {
          await submit(command('on', activation))
          await wait(row, /token:29\.8k/)
          assert.equal((await records())[0].selected, active.thread)
          assert.equal((await readdir(join(controlRoot, 'footers'))).length, 1, 'the title must not create a child backup')
        }
      }
      assert.equal(await readFile(join(cfg, 'config.toml'), 'utf8'), savedConfig)
      assert.equal(posts, afterTurns)
      return
    }
    const childFooter = async () => {
      const text = await screen(), at = text.lastIndexOf('Viewing sub-agent')
      return at < 0 ? '' : text.slice(at)
    }
    const physicalOffset = (await readFile(join(dir, 'physical.log'), 'utf8')).length
    const visited = new Set<string>()
    let lastPath = ''
    for (let i = 0; i < 2; i++) {
      await tmux('send-keys', '-t', pane, 'M-Left')
      if (crowded && i === 0) {
        await delay(1100)
        const gitCalls = (await readFile(gitStatusReads, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
        const delayedGitStatuses = gitCalls.filter(line => line.startsWith('-c core.fsmonitor=false status ')).length
        console.log('FIRST_CROWDED_SWITCH', JSON.stringify({ screen: await screen(), record: await records(), configReads: await reads(), delayedGitStatuses }))
        assert.ok(delayedGitStatuses > 0, 'the VArgus Git status delay must actually fire')
      }
      const childScreen = await wait(async () => {
        const value = await childFooter()
        return lastPath && value.includes('`' + lastPath + '`') ? '' : value
      }, /`(\/root\/(?:follow_test_)?(?:first|second))`/)
      const path = childScreen.match(/`(\/root\/(?:follow_test_)?(?:first|second))`/)![1]!
      lastPath = path
      const value = expected.get(path)!
      await wait(row, new RegExp('token:' + value.tokens.replace('.', '\\.')))
      assert.doesNotMatch(await row(), /🤖\d+/, 'a child view must not inherit the parent spawn count')
      await delay(300)
      assert.doesNotMatch((await screen()).slice((await screen()).lastIndexOf('Viewing sub-agent')), new RegExp(value.id))
      if (crowded) assert.doesNotMatch(await childFooter(), /GPT-6\.1-Sol|Context \d+% used/, 'configured native footer must be hidden on the first visit')
      assert.equal((await records())[0].selected, value.id)
      if (!crowded) {
        await tmux('send-keys', '-l', '-t', pane, 'a child draft')
        await delay(1400)
        const held = (await records())[0]
        const draft = await new PaneInput(active.target).snapshot()
        const labelled = draft.lines.slice(draft.y + 1).some(line => line.includes('`' + path + '`'))
        assert.equal(held.selected, labelled ? value.id : undefined, 'only a visible child label establishes current identity')
        assert.equal(held.paused?.thread, labelled ? undefined : value.id)
        assert.doesNotMatch(await row(), /(?:⌛|!:)stale/)
        assert.match(await row(), new RegExp('token:' + value.tokens.replace('.', '\\.')))
        assert.doesNotMatch(await row(), /🤖\d+/)
        await tmux('resize-window', '-t', 'test', '-x', '24', '-y', '53')
        await delay(1200)
        assert.equal((await records())[0].selected, undefined)
        assert.equal((await records())[0].paused.thread, value.id)
        assert.ok((await row()).trim())
        assert.doesNotMatch(await row(), /(?:⌛|!:)stale$/)
        await tmux('resize-window', '-t', 'test', '-x', String(columns), '-y', '53')
        await delay(1200)
        assert.match(await row(), new RegExp('token:' + value.tokens.replace('.', '\\.')))
        assert.equal(posts, afterTurns)
        console.log('PAUSED_CHILD', JSON.stringify({ child: value.id, path, tokens: value.tokens, held: held.paused,
          selected: held.selected, providerPosts: posts }))
        await tmux('send-keys', '-t', pane, 'C-e'); await delay(100)
        await tmux('send-keys', '-t', pane, 'C-u')
        await wait(async () => (await records())[0]?.selected ?? '', new RegExp('^' + value.id + '$'))
        await wait(row, new RegExp('token:' + value.tokens.replace('.', '\\.')))
        assert.equal((await records())[0].paused, undefined)
        assert.doesNotMatch(await row(), /(?:⌛|!:)stale/)
      }
      visited.add(path)
    }
    assert.equal(visited.size, 2)
    if (!crowded) {
      const previous = (await records())[0]
      const footerDir = join(controlRoot, 'footers')
      const saved = new Map(await Promise.all((await readdir(footerDir)).map(async name => [name, await readFile(join(footerDir, name), 'utf8')] as const)))
      const result = await exec(join(checkout, 'bin/vargus'), ['reload'], { cwd: project, env: { ...env, CODEX_THREAD_ID: active.thread } })
      assert.match(result.stdout, /helper reloaded/)
      const replacement = (await records())[0]
      assert.notEqual(replacement.pid, previous.pid)
      assert.deepEqual(replacement.target, previous.target)
      assert.equal(replacement.thread, active.thread)
      assert.equal(replacement.selected, expected.get(lastPath)!.id)
      await wait(row, new RegExp('token:' + expected.get(lastPath)!.tokens.replace('.', '\\.')))
      assert.doesNotMatch(await row(), /🤖\d+/)
      for (const [name, content] of saved) assert.equal(await readFile(join(footerDir, name), 'utf8'), content)
      assert.equal(posts, afterTurns)
      active = replacement
    }
    const physical = (await readFile(join(dir, 'physical.log'), 'utf8')).slice(physicalOffset)
      .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\([0-9A-B])/g, '')
    assert.match(physical, /session:0m/)
    if (crowded) {
      assert.ok(readsBeforeVisits > 0, 'positive control: config/read helper was observed during activation')
      assert.equal(await reads(), readsBeforeVisits, 'first visits must use the preloaded workspace selection')
      await returnToParent()
      await wait(row, /token:29\.8k/)
      await submit(command('off'))
      await wait(row, /^$/)
      await submit('/exit')
      await wait(() => tmux('display-message', '-p', '-t', pane, '#{pane_dead}'), /^1$/)
      await wait(async () => String((await records()).length), /^0$/)
      // The worker removes its runtime record before finishing backup cleanup.
      await wait(async () => String((await readdir(join(controlRoot, 'footers'))).length), /^0$/)
      assert.deepEqual(await readdir(join(controlRoot, 'footers')), [])
      assert.equal(await readFile(join(cfg, 'config.toml'), 'utf8'), savedConfig)
      assert.equal(posts, afterTurns)
      console.log(JSON.stringify({ crowdedFirstVisits: [...visited], configReadsBeforeVisits: readsBeforeVisits, configReadsAfterVisits: await reads(), providerCalls: posts }))
      return
    }
    // A known view keeps its own last readings when the saved log becomes unreadable.
    const missing = children.find(m => m.source.subagent.thread_spawn.agent_path === lastPath)!
    const relative = (await readdir(join(cfg, 'sessions'), { recursive: true })).find(n => n.endsWith('-' + missing.id + '.jsonl'))!
    const transcript = join(cfg, 'sessions', relative), held = join(dir, 'held.jsonl')
    const visibleRow = async () => (await tmux('display-message', '-p', '-t', pane, '#{E:status-format[0]}')).replace(/#\[[^\]]*\]/g, '')
    const healthy = await visibleRow()
    assert.match(healthy, new RegExp('token:' + expected.get(lastPath)!.tokens.replace('.', '\\.')))
    const staleMark = detectWsl() ? '!:stale' : '⌛stale'
    await rename(transcript, held)
    await wait(visibleRow, new RegExp(' \\| ' + staleMark + '$'))
    assert.equal(await visibleRow(), await row() + ' | ' + staleMark)
    await wait(async () => (await records())[0]?.error ?? '', /ENOENT/)
    await delay(400)
    assert.match((await records())[0].error, /ENOENT/)
    await rename(held, transcript)
    await wait(async () => (await visibleRow()).includes(staleMark) ? '' : 'fresh', /^fresh$/)
    await wait(row, new RegExp('token:' + expected.get(lastPath)!.tokens.replace('.', '\\.')))
    // A narrow pane that clips the contextual identity must blank rather than guess.
    await tmux('resize-window', '-t', 'test', '-x', '24', '-y', '40')
    await wait(row, /^$/)
    await wait(async () => (await records())[0]?.selected ?? '', /^$/)
    await tmux('resize-window', '-t', 'test', '-x', String(columns), '-y', '53')
    await wait(row, /token:/)
    // Return to the parent; its native override and its own metrics survive both children.
    await returnToParent()
    await wait(row, /token:29\.8k/)
    const parentFooter = (await screen()).slice((await screen()).lastIndexOf('Ask Codex'))
    assert.doesNotMatch(parentFooter, new RegExp(active.thread))
    // Leave a real draft in the parent. Off removes the row and defers restoration.
    await tmux('send-keys', '-l', '-t', pane, 'A preserved draft')
    await delay(1400)
    const draft = await new PaneInput(active.target).snapshot()
    assert.match(await row(), /token:29\.8k/, 'the Main draft keeps readings past the render interval')
    assert.equal((await records())[0].selected, active.thread)
    const control = (action: string) => exec(join(checkout, 'bin/vargus'), [action], { cwd: project, env: { ...env, CODEX_THREAD_ID: active.thread } })
    assert.match((await control('off')).stdout, /VArgus is off;.*pending restoration/)
    await wait(row, /^$/)
    const afterDraft = await new PaneInput(active.target).snapshot()
    assert.equal(afterDraft.lines[afterDraft.y], draft.lines[draft.y])
    assert.equal(afterDraft.x, draft.x)
    assert.equal((await records())[0].mode, 'restore')
    // Re-enable while restoration is pending; original per-view backups survive.
    await tmux('send-keys', '-t', pane, 'End', 'C-u')
    await control('on')
    await wait(row, /token:29\.8k/)
    assert.equal((await records())[0].pid, active.pid)
    assert.deepEqual(JSON.parse(await readFile(join(controlRoot, 'footers', (await readdir(join(controlRoot, 'footers')))[0]!), 'utf8')).selection, selection)
    await control('off')
    await wait(row, /^$/)
    await wait(screen, new RegExp(active.thread))
    await wait(() => pending(controlRoot, active.thread), /^restored$/)
    // Visiting each child restores only its own saved selection. The helper then exits.
    lastPath = ''
    for (let i = 0; i < 2; i++) {
      await tmux('send-keys', '-t', pane, 'M-Left')
      const childScreen = await wait(async () => {
        const value = await childFooter()
        return lastPath && value.includes('`' + lastPath + '`') ? '' : value
      }, /`(\/root\/(?:follow_test_)?(?:first|second))`/)
      const path = childScreen.match(/`(\/root\/(?:follow_test_)?(?:first|second))`/)![1]!
      lastPath = path
      await wait(screen, new RegExp(expected.get(path)!.id))
      await wait(() => pending(controlRoot, expected.get(path)!.id), /^restored$/)
      assert.equal(await row(), '')
    }
    await wait(async () => String((await records()).length), /^0$/)
    assert.deepEqual(await readdir(join(controlRoot, 'footers')), [])
    assert.equal(posts, afterTurns)
    assert.equal(await readFile(join(cfg, 'config.toml'), 'utf8'), savedConfig)
    assert.equal(await tmux('show-options', '-t', 'test'), before)
    console.log(JSON.stringify({ providerPostsBeforeControls: 0, providerPostsAfterTurns: afterTurns, finalProviderPosts: posts, visitedPaths: [...visited], helperExited: true }))
  } finally {
    await tmux('kill-server').catch(() => {})
    client?.kill('SIGTERM')
    await exec('codex', ['app-server', 'daemon', 'stop'], { env, timeout: 10000 }).catch(() => {})
    provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done()))
    await removeNativeFixture(dir)
  }
})

test('official Codex includeSubagents folds nested and paginated forked descendants per viewed subtree and reloads cleanly', { timeout: 120000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-subagents-engine-'))
  const checkout = await fixtureCheckout(dir)
  const cfg = join(dir, 'codex'), project = join(dir, 'project'), temporary = join(dir, 'tmp')
  for (const folder of [cfg, project, temporary]) await mkdir(folder)
  const skillDir = join(project, '.agents', 'skills', 'alpha')
  await mkdir(skillDir, { recursive: true })
  const skillFile = join(skillDir, 'SKILL.md')
  await writeFile(skillFile, '---\nname: alpha\ndescription: alpha fixture.\n---\nalpha body.\n')
  const sharedConfig = join(checkout, 'vargus.jsonc')

  const env = nativeFixtureEnv(dir, { CODEX_HOME: cfg, TMPDIR: temporary, VARGUS_LOCAL_TEST_KEY: 'local-test-only',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', TMUX: '', TMUX_PANE: '' })
  let posts = 0, parentSpawned = false, midSpawned = false, grandRead = false
  const provider = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.end('{}'); return }
    let text = ''; for await (const part of req) text += String(part)
    const request = JSON.parse(text)
    const title = request.text?.format !== undefined
    const task = request.input?.filter((i: any) => i.type === 'agent_message').at(-1)
    const recipient = task?.recipient
    const id = `response_${++posts}`
    let calls: any[] = []
    let usage = { input_tokens: 42424, input_tokens_details: { cached_tokens: 40000 }, output_tokens: 777, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 43201 }
    let reply = title ? JSON.stringify({ title: 'Subagent folding fixture' }) : 'ROOT FINAL RESPONSE'

    if (title) {
      usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 110 }
    } else if (recipient === '/root/mid/grand') {
      if (!grandRead) {
        grandRead = true
        calls = [{
          type: 'function_call', name: 'exec_command', namespace: 'functions', id: 'fc_grand_cat', call_id: 'call_grand_cat',
          arguments: JSON.stringify({ cmd: 'cat ' + JSON.stringify(skillFile), workdir: project, max_output_tokens: 1000 }),
        }]
        usage = { input_tokens: 4000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 4100 }
      } else {
        reply = 'GRANDCHILD DONE'
        usage = { input_tokens: 2000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2100 }
      }
    } else if (recipient === '/root/mid') {
      if (!midSpawned) {
        midSpawned = true
        calls = [{
          type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', id: 'fc_grand', call_id: 'call_grand',
          arguments: JSON.stringify({ message: 'GRANDCHILD task.', agent_type: 'default', task_name: 'grand', fork_turns: 'none' }),
        }]
        usage = { input_tokens: 5000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 5100 }
      } else {
        reply = 'MID CHILD DONE'
        usage = { input_tokens: 3000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 3100 }
      }
    } else if (recipient === '/root/forked') {
      reply = 'FORKED CHILD DONE'
      usage = { input_tokens: 10000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 200, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 10200 }
    } else if (!parentSpawned) {
      parentSpawned = true
      calls = [
        {
          type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', id: 'fc_mid', call_id: 'call_mid',
          arguments: JSON.stringify({ message: 'MID_CHILD task.', agent_type: 'default', task_name: 'mid', fork_turns: 'none' }),
        },
        {
          type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', id: 'fc_forked', call_id: 'call_forked',
          arguments: JSON.stringify({ message: 'FORKED_CHILD task.', agent_type: 'default', task_name: 'forked', fork_turns: 'all' }),
        },
      ]
      usage = { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1010 }
    }

    const events = calls.length ? [
      { type: 'response.created', response: { id } },
      ...calls.flatMap((item, index) => [
        { type: 'response.output_item.added', output_index: index, item: { ...item, arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: index, delta: item.arguments },
        { type: 'response.function_call_arguments.done', item_id: item.id, output_index: index, arguments: item.arguments },
        { type: 'response.output_item.done', output_index: index, item },
      ]),
      { type: 'response.completed', response: { id, usage } },
    ] : [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${id}`,
        content: [{ type: 'output_text', text: reply }] } },
      { type: 'response.completed', response: { id, usage } },
    ]
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close',
      'x-codex-primary-used-percent': '27.5', 'x-codex-primary-window-minutes': '300' })
    res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
  })
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening')
  const port = (provider.address() as { port: number }).port
  await writeFile(join(cfg, 'config.toml'), `model = "gpt-6.1-sol"
model_provider = "local_mock"
model_reasoning_effort = "low"
model_context_window = 200000
approval_policy = "never"
sandbox_mode = "danger-full-access"
check_for_update_on_startup = false
[agents]
max_depth = 3
[features]
plugins = false
[tui]
status_line = ["session-id"]
screen_reader_detection_done = true
fullscreen_transcript = false
status_line_use_colors = true
[tui.model_availability_nux]
"gpt-6.1-sol" = 99
[model_providers.local_mock]
name = "Local test"
base_url = "http://127.0.0.1:${port}/v1"
env_key = "VARGUS_LOCAL_TEST_KEY"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = false
[projects.${JSON.stringify(project)}]
trust_level = "trusted"
`)
  const socket = join(dir, 'tmux')
  const tmux = async (...args: string[]) => (await exec('tmux', ['-S', socket, ...args], { env })).stdout.replace(/\n$/, '')
  let pane = ''
  const screen = () => tmux('capture-pane', '-p', '-t', pane)
  const row = async () => {
    try { return (await tmux('show-options', '-p', '-v', '-t', pane, '@vargus_line')).replace(/#\[[^\]]*\]/g, '') } catch { return '' }
  }
  const wait = async (read: () => Promise<string>, match: RegExp, ms = 15000) => {
    let got = '', until = Date.now() + ms
    do { got = await read(); if (match.test(got)) return got; await delay(100) } while (Date.now() < until)
    assert.match(got, match, await screen()); return got
  }
  let controls = 0
  const submit = async (text: string) => {
    const marker = text.startsWith('!') ? `VARGUS_CONTROL_DONE_${++controls}` : ''
    if (marker) text += `; printf '\\n${marker}\\n'`
    const buffer = `vargus-sub-test-${process.pid}-${Date.now()}`
    await tmux('set-buffer', '-b', buffer, text)
    await tmux('paste-buffer', '-p', '-d', '-b', buffer, '-t', pane)
    const literal = text.replace(/\s+/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    await wait(async () => (await screen()).replace(/\s+/g, ''), new RegExp(literal))
    await delay(200)
    await tmux('send-keys', '-t', pane, 'Enter')
    if (marker) {
      await wait(screen, new RegExp('^\\s*(?:└ )?' + marker + '\\s*$', 'm'))
      const activity = async () => {
        const value = await screen()
        return value.slice(value.lastIndexOf(marker) + marker.length)
      }
      await wait(async () => {
        const value = await activity()
        return /^\s*Worked for /m.test(value) && !/^• (?:Running|Working) /m.test(value) ? 'idle' : 'busy'
      }, /^idle$/)
    }
  }
  const command = (action: string, extra = '') => '!PATH=' + quote(env.PATH!) + ' COLUMNS=80 ' + quote(join(checkout, 'bin/vargus')) + ' ' + action + (extra ? ' ' + extra : '')
  try {
    await startTestDaemon(cfg, env)
    await tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'test', '-x', '157', '-y', '53', 'sleep 120')
    pane = await tmux('display-message', '-p', '#{pane_id}')
    await tmux('set-window-option', 'remain-on-exit', 'on')
    const launch = ['env', `CODEX_HOME=${cfg}`, `TMPDIR=${temporary}`, 'VARGUS_LOCAL_TEST_KEY=local-test-only',
      'NO_PROXY=127.0.0.1,localhost', 'no_proxy=127.0.0.1,localhost', `PATH=${env.PATH}`, 'codex', '--no-alt-screen', '-C', project].map(quote).join(' ')
    await tmux('respawn-pane', '-k', '-t', pane, launch)
    await wait(screen, /Ask Codex/)
    await delay(1000)

    const controlRoot = join(temporary, `vargus-control-${process.getuid?.() ?? 'user'}`)
    const records = async () => {
      const values: any[] = []
      for (const name of await readdir(controlRoot)) if (name.endsWith('.json')) {
        try { values.push(JSON.parse(await readFile(join(controlRoot, name), 'utf8'))) } catch (e) { if ((e as any).code !== 'ENOENT') throw e }
      }
      return values
    }

    await submit(command('on', '--socket ' + quote(socket)))
    await wait(row, /session:/)
    const active = (await records())[0]

    await submit('Spawn mid and forked subagents.')
    await wait(screen, /ROOT FINAL RESPONSE/)
    // Root (4211, 0, 2, 0) + mid (8200, 0, 1, 0) + grand (6200, 1, 0, 1) + forked (10200, 0, 0, 0)
    // = 28811 (28.8k) tokens, 1 tool, 3 agents, 1 skill; cache hit remains root's 94.3%.
    const foldedMain = await wait(row, /token:28\.8k\(94\.3%\)/, 20000)
    assert.match(foldedMain, /🔧1 🤖3 ⚡1/)

    // Visit both direct children via Alt+Left and verify subtree-scoped folding:
    // /root/mid folds mid + grandchild; /root/forked (paginated forked leaf) shows self-only.
    const expectedByPath = new Map<string, { tokens: RegExp; calls: RegExp; absent?: RegExp }>([
      ['/root/mid', { tokens: /token:14\.4k\(0%\)/, calls: /🔧1 🤖1 ⚡1/ }],
      ['/root/forked', { tokens: /token:10\.2k\(0%\)/, calls: /.*/, absent: /🔧|🤖|⚡/ }],
    ])
    const childFooter = async () => {
      const text = await screen(), at = text.lastIndexOf('Viewing sub-agent')
      return at < 0 ? '' : text.slice(at)
    }
    const settled = async (target: typeof active.target, match: RegExp) => {
      let matched = ''
      await wait(async () => {
        const snapshot = await new PaneInput(target).snapshot()
        if (!codexComposer(snapshot, '')) return ''
        const text = await childFooter()
        const m = text.match(match)
        if (!m) return ''
        matched = m[1]!
        return matched
      }, /.+/)
      return matched
    }
    const visited = new Set<string>()
    let lastPath = ''
    for (let i = 0; i < 2; i++) {
      await tmux('send-keys', '-t', pane, 'M-Left')
      const path = await settled(active.target, lastPath
        ? new RegExp('`(' + (lastPath === '/root/mid' ? '/root/forked' : '/root/mid') + ')`')
        : /`(\/root\/(?:mid|forked))`/)
      lastPath = path
      const spec = expectedByPath.get(path)!
      const childRow = await wait(row, spec.tokens)
      assert.match(childRow, spec.calls, path)
      if (spec.absent) assert.doesNotMatch(childRow, spec.absent, path)
      // Wait for footer clear (/statusline --clear) to finish before navigating.
      await wait(async () => {
        const snapshot = await new PaneInput(active.target).snapshot()
        return codexComposer(snapshot, '') && !/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/.test(await childFooter()) ? 'ready' : ''
      }, /^ready$/)
      visited.add(path)
    }
    assert.equal(visited.size, 2)

    // Return to Main, verify worker WSL detection across reload, flip includeSubagents to false in vargus.jsonc, reload, and verify self-only counts.
    await tmux('send-keys', '-t', pane, 'M-Left')
    await wait(row, /token:28\.8k\(94\.3%\)/)
    const staleRow = async () => {
      try { return (await tmux('show-options', '-p', '-v', '-t', pane, '@vargus_stale')).replace(/#\[[^\]]*\]/g, '') } catch { return '' }
    }
    const beforePid = (await records())[0]?.pid
    await exec(join(checkout, 'bin/vargus'), ['reload'], {
      cwd: project,
      env: { ...env, CODEX_THREAD_ID: active.thread, WSLENV: 'WT_SESSION:WT_PROFILE_ID:', WSL_DISTRO_NAME: '', WSL_INTEROP: '' },
    })
    await wait(async () => {
      const pid = (await records())[0]?.pid
      return pid && pid !== beforePid ? String(pid) : ''
    }, /^\d+$/)
    await wait(async () => codexComposer(await new PaneInput(active.target).snapshot(), '') ? 'ready' : '', /^ready$/)
    const wslenvRow = await wait(row, /token:28\.8k\(94\.3%\)/)
    if (!detectWsl({ WSL_DISTRO_NAME: '', WSL_INTEROP: '' })) {
      assert.match(wslenvRow, /🔧1 🤖3 ⚡1/)
      assert.doesNotMatch(wslenvRow, /T:1/)
      assert.match(await staleRow(), /⌛stale/)
      assert.doesNotMatch(await staleRow(), /!:stale/)
    }
    const afterWslenvPid = (await records())[0]?.pid
    await exec(join(checkout, 'bin/vargus'), ['reload'], {
      cwd: project,
      env: { ...env, CODEX_THREAD_ID: active.thread, WSL_DISTRO_NAME: 'Ubuntu', WSLENV: '', WSL_INTEROP: '' },
    })
    await wait(async () => {
      const pid = (await records())[0]?.pid
      return pid && pid !== afterWslenvPid ? String(pid) : ''
    }, /^\d+$/)
    await wait(async () => codexComposer(await new PaneInput(active.target).snapshot(), '') ? 'ready' : '', /^ready$/)
    const wslRow = await wait(row, /T:1 A:3 S:1/)
    assert.doesNotMatch(wslRow, /🔧|🤖|⚡/)
    assert.match(await staleRow(), /!:stale/)
    assert.doesNotMatch(await staleRow(), /⌛stale/)
    await writeFile(sharedConfig, JSON.stringify({ includeSubagents: false }))
    await exec(join(checkout, 'bin/vargus'), ['reload'], { cwd: project, env: { ...env, CODEX_THREAD_ID: active.thread } })
    const reloaded = (await records())[0]
    const selfMain = await wait(row, /token:4\.2k\(94\.3%\)/)
    assert.match(selfMain, /🤖2/)
    assert.doesNotMatch(selfMain, /🔧|⚡/)
    await wait(async () => codexComposer(await new PaneInput(reloaded.target).snapshot(), '') ? 'ready' : '', /^ready$/)

    // Compress /root/mid while Main is displayed under includeSubagents: false and wait for a steady-state refresh tick.
    const childIdsByPath = new Map<string, { id: string; file: string }>()
    for (const rel of await readdir(join(cfg, 'sessions'), { recursive: true })) {
      if (!rel.endsWith('.jsonl')) continue
      const full = join(cfg, 'sessions', rel)
      const first = (await readFile(full, 'utf8')).split('\n', 1)[0]
      if (!first) continue
      const meta = JSON.parse(first)
      const agentPath = meta?.payload?.source?.subagent?.thread_spawn?.agent_path
      if (agentPath === '/root/mid' || agentPath === '/root/forked') {
        childIdsByPath.set(agentPath, { id: meta.payload.id, file: full })
      }
    }
    const midEntry = childIdsByPath.get('/root/mid')!
    const forkedEntry = childIdsByPath.get('/root/forked')!
    assert.ok(midEntry && forkedEntry, 'expected /root/mid and /root/forked rollouts on disk')
    await writeFile(midEntry.file + '.zst', zstdCompressSync(await readFile(midEntry.file)))
    await rm(midEntry.file)
    await delay(3400)
    assert.match(await row(), /token:4\.2k\(94\.3%\)/)

    // Visiting /root/mid under includeSubagents: false still identifies the compressed child, recovers 8.2k, and excludes its grandchild.
    let seen = ''
    for (let i = 0; i < 2; i++) {
      await tmux('send-keys', '-t', pane, 'M-Left')
      seen = await settled(reloaded.target, seen
        ? new RegExp('`(' + (seen === '/root/mid' ? '/root/forked' : '/root/mid') + ')`')
        : /`(\/root\/(?:mid|forked))`/)
      if (seen === '/root/mid') break
      // Wait for the reloaded worker to finish clearing the intermediate child's footer.
      await wait(row, /token:10\.2k\(0%\)/)
      await wait(async () => codexComposer(await new PaneInput(reloaded.target).snapshot(), '') ? 'ready' : '', /^ready$/)
    }
    assert.equal(seen, '/root/mid')
    const selfMid = await wait(row, /token:8\.2k\(0%\)/)
    assert.match(selfMid, /🤖1/)
    assert.doesNotMatch(selfMid, /🔧|⚡/)
    await wait(async () => {
      const snapshot = await new PaneInput(reloaded.target).snapshot()
      return codexComposer(snapshot, '') && !new RegExp(midEntry.id).test(await childFooter()) ? 'ready' : ''
    }, /^ready$/)

    // Return to Main while /root/mid stays .jsonl.zst-only, run off + reload (fresh restore worker with Main bound),
    // and verify both children restore their saved session-id footers on visit.
    for (let i = 0; i < 2; i++) {
      await tmux('send-keys', '-t', pane, 'M-Left')
      const matched = await wait(async () => {
        const snapshot = await new PaneInput(reloaded.target).snapshot()
        if (!codexComposer(snapshot, '')) return ''
        const text = await screen()
        if (text.slice(text.lastIndexOf('Ask Codex')).includes('Ask Codex to do anything') && !/Viewing sub-agent/.test(text.slice(-500))) {
          return 'main'
        }
        const m = (await childFooter()).match(/`(\/root\/(?:mid|forked))`/)
        return m ? m[1]! : ''
      }, /^(?:main|\/root\/(?:mid|forked))$/)
      if (matched === 'main') break
    }
    await wait(row, /token:4\.2k\(94\.3%\)/)
    const control = (action: string) => exec(join(checkout, 'bin/vargus'), [action], { cwd: project, env: { ...env, CODEX_THREAD_ID: active.thread } })
    await control('off')
    await wait(row, /^$/)
    await wait(screen, new RegExp(active.thread))
    await wait(() => pending(controlRoot, active.thread), /^restored$/)
    await wait(async () => (await records())[0]?.mode ?? '', /^restore$/)
    const beforeRestoreReloadPid = (await records())[0]?.pid
    await control('reload')
    await wait(async () => {
      const rec = (await records())[0]
      return rec && rec.pid !== beforeRestoreReloadPid && rec.mode === 'restore' ? String(rec.pid) : ''
    }, /^\d+$/)

    let restoredLast = ''
    const restoredPaths = new Set<string>()
    for (let i = 0; i < 2; i++) {
      await tmux('send-keys', '-t', pane, 'M-Left')
      const path = await settled(reloaded.target, restoredLast
        ? new RegExp('`(' + (restoredLast === '/root/mid' ? '/root/forked' : '/root/mid') + ')`')
        : /`(\/root\/(?:mid|forked))`/)
      restoredLast = path
      restoredPaths.add(path)
      const expectedId = path === '/root/mid' ? midEntry.id : forkedEntry.id
      await wait(screen, new RegExp(expectedId))
      await wait(() => pending(controlRoot, expectedId), /^restored$/)
      assert.equal(await row(), '')
    }
    assert.deepEqual(restoredPaths, new Set(['/root/mid', '/root/forked']))
    await wait(async () => String((await records()).length), /^0$/)
    assert.deepEqual(await readdir(join(controlRoot, 'footers')), [])
  } finally {
    await tmux('kill-server').catch(() => {})
    await exec('codex', ['app-server', 'daemon', 'stop'], { env, timeout: 10000 }).catch(() => {})
    provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done()))
    await removeNativeFixture(dir)
  }
})

test('official Codex includeSubagents retains compressed child rollouts after rollout/compress', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-codex-compress-test-'))
  const cfg = join(dir, 'codex')
  const sessionsDay = join(cfg, 'sessions', '2026', '11', '09')
  await mkdir(sessionsDay, { recursive: true })
  const parentId = '019a0000-0000-7000-8000-000000000001'
  const childId = '019a0000-0000-7000-8000-000000000002'
  const ts = '2026-11-09T10:00:00.000Z'
  const jsonl = (rows: Record<string, unknown>[]) => rows.map((r, i) => JSON.stringify({ ...r, timestamp: ts, ordinal: i }) + '\n').join('')
  const meta = (id: string, parent?: string) => ({
    type: 'session_meta',
    payload: {
      id, cwd: '/repo', timestamp: ts, originator: 'codex_cli_rs', cli_version: '0.171.0',
      model_provider: 'openai',
      source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_path: '/root/child' } } } : 'cli',
    },
  })
  const tok = (input: number) => ({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 0, total_tokens: input },
        last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 0, total_tokens: input },
        model_context_window: 200000,
      },
    },
  })
  const parentName = `rollout-2026-11-09T10-00-00-${parentId}.jsonl`
  const childName = `rollout-2026-11-09T10-00-00-${childId}.jsonl`
  const parentFile = join(sessionsDay, parentName)
  const childFile = join(sessionsDay, childName)
  const childBytes = Buffer.from(jsonl([meta(childId, parentId), tok(7000)]))
  await writeFile(parentFile, jsonl([meta(parentId), tok(2000)]))
  await writeFile(childFile, childBytes)
  const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000)
  await utimes(childFile, old, old)

  // Warm a running Views + RolloutReaderCache before compression -> 9,000 tokens.
  const liveViews = new Views(cfg, parentId, parentFile)
  const liveReaders = new RolloutReaderCache(cfg)
  await liveViews.refresh(true)
  const liveRoot = liveReaders.get(liveViews.known.get(parentId)!)
  await liveRoot.poll(false)
  const beforeExtra = await foldDescendantCounts(liveViews.descendants(parentId), v => liveReaders.get(v))
  assert.equal(liveRoot.collector.snapshot()!.session.counts.tokens + (beforeExtra?.tokens ?? 0), 9000)

  const child = spawn('codex', ['app-server', '--stdio'], {
    cwd: dir,
    env: nativeFixtureEnv(dir, { CODEX_HOME: cfg }),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: child.stdout })
  let errors = '', sequence = 0
  child.stderr.on('data', data => { errors = (errors + String(data)).slice(-4000) })
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  lines.on('line', line => {
    let message: any; try { message = JSON.parse(line) } catch { return }
    const request = pending.get(message.id)
    if (request) {
      pending.delete(message.id); clearTimeout(request.timer)
      if (message.error) request.reject(new Error(JSON.stringify(message.error)))
      else request.resolve(message.result)
    }
  })
  const rpc = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
    const id = ++sequence
    const timer = setTimeout(() => reject(new Error(method + ' timed out: ' + errors)), 12000)
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
  try {
    await rpc('initialize', { clientInfo: { name: 'vargus_compress_test', version: '0.1.0' }, capabilities: { experimentalApi: true } })
    await rpc('rollout/compress', {})
    const until = Date.now() + 10000
    let files: string[] = []
    while (Date.now() < until) {
      files = await readdir(sessionsDay)
      if (files.includes(childName + '.zst') && !files.includes(childName)) break
      await delay(100)
    }
    assert.ok(files.includes(childName + '.zst') && !files.includes(childName), `expected compressed child, got ${JSON.stringify(files)}`)
    assert.ok(zstdDecompressSync(await readFile(childFile + '.zst')).equals(childBytes))

    // Live transition after real compression keeps 9,000.
    await liveViews.refresh(true)
    const liveAfterExtra = await foldDescendantCounts(liveViews.descendants(parentId), v => liveReaders.get(v))
    assert.equal(liveViews.descendants(parentId).length, 1)
    assert.equal(liveRoot.collector.snapshot()!.session.counts.tokens + (liveAfterExtra?.tokens ?? 0), 9000)

    // Fresh discovery after real compression also calculates 9,000.
    const freshViews = new Views(cfg, parentId, parentFile)
    const freshReaders = new RolloutReaderCache(cfg)
    await freshViews.refresh(true)
    const freshRoot = freshReaders.get(freshViews.known.get(parentId)!)
    await freshRoot.poll(false)
    const freshExtra = await foldDescendantCounts(freshViews.descendants(parentId), v => freshReaders.get(v))
    assert.equal(freshViews.descendants(parentId).length, 1)
    assert.equal(freshRoot.collector.snapshot()!.session.counts.tokens + (freshExtra?.tokens ?? 0), 9000)

    // Folding off stays at 2,000 without discovering or decompressing the compressed child.
    const origZstd = zlib.createZstdDecompress
    let offDecompressCalls = 0
    const spy = t.mock.method(zlib, 'createZstdDecompress', (...args: Parameters<typeof origZstd>) => {
      offDecompressCalls += 1
      return Reflect.apply(origZstd, zlib, args)
    })
    syncBuiltinESMExports()
    try {
      const offViews = new Views(cfg, parentId, parentFile)
      await offViews.refresh(false)
      assert.equal(offViews.descendants(parentId).length, 0)
      const offRoot = new RolloutReader(parentFile, parentId, '/repo', cfg)
      await offRoot.poll(false)
      assert.equal(offRoot.collector.snapshot()!.session.counts.tokens, 2000)
      assert.equal(offDecompressCalls, 0)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
  } finally {
    for (const request of pending.values()) clearTimeout(request.timer)
    lines.close()
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit'); child.kill('SIGTERM')
      const kill = setTimeout(() => child.kill('SIGKILL'), 2000)
      try { await exit } finally { clearTimeout(kill) }
    }
    await removeNativeFixture(dir)
  }
})

test('official Codex thread/revert rollout rotation preserves history across Views, RolloutReaderCache and findRollout', { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-codex-revert-e2e-'))
  const cfg = join(dir, 'codex'), project = join(dir, 'project'), temporary = join(dir, 'tmp')
  for (const folder of [cfg, project, temporary]) await mkdir(folder)

  let posts = 0
  const provider = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.end('{}'); return }
    for await (const _ of req) {}
    const id = `resp_${++posts}`
    const events = [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${id}`,
        content: [{ type: 'output_text', text: `REVERT_E2E_${posts}` }] } },
      { type: 'response.completed', response: { id, usage: {
        input_tokens: 1000 * posts, input_tokens_details: { cached_tokens: 0 },
        output_tokens: 100 * posts, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1100 * posts,
      } } },
    ]
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' })
    res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
  })
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening')
  const port = (provider.address() as { port: number }).port

  await writeFile(join(cfg, 'config.toml'), `model = "gpt-6.1-sol"
model_provider = "local_mock"
model_reasoning_effort = "low"
model_context_window = 200000
check_for_update_on_startup = false
[features]
plugins = false
[model_providers.local_mock]
name = "Local test"
base_url = "http://127.0.0.1:${port}/v1"
env_key = "VARGUS_LOCAL_TEST_KEY"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = false
[projects.${JSON.stringify(project)}]
trust_level = "trusted"
`)

  const env = nativeFixtureEnv(dir, {
    CODEX_HOME: cfg, TMPDIR: temporary, VARGUS_LOCAL_TEST_KEY: 'local-test-only',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  })
  const child = spawn('codex', ['app-server', '--stdio'], { cwd: project, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout })
  let errors = '', sequence = 0
  child.stderr.on('data', data => { errors = (errors + String(data)).slice(-4000) })
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const turnDone: Array<(params: any) => void> = []
  lines.on('line', line => {
    let message: any; try { message = JSON.parse(line) } catch { return }
    if (message.id && pending.has(message.id)) {
      const request = pending.get(message.id)!; pending.delete(message.id); clearTimeout(request.timer)
      if (message.error) request.reject(new Error(JSON.stringify(message.error)))
      else request.resolve(message.result)
    } else if (message.method === 'turn/completed') {
      const done = turnDone.shift()
      if (done) done(message.params)
    }
  })
  const rpc = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
    const id = ++sequence
    const timer = setTimeout(() => reject(new Error(`${method} timed out: ${errors}`)), 15000)
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
  const waitTurn = (): Promise<any> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`turn/completed timed out: ${errors}`)), 15000)
    turnDone.push(params => { clearTimeout(timer); resolve(params) })
  })

  try {
    await rpc('initialize', { clientInfo: { name: 'vargus_revert_test', version: '0.1.0' }, capabilities: { experimentalApi: true } })
    const started = await rpc('thread/start', { cwd: project })
    const threadId: string = started.thread.id
    const f0: string = started.thread.path

    const w1 = waitTurn()
    const t1 = await rpc('turn/start', { threadId, input: [{ type: 'text', text: 'turn one' }] })
    await w1
    const w2 = waitTurn()
    const t2 = await rpc('turn/start', { threadId, input: [{ type: 'text', text: 'turn two' }] })
    await w2

    const views = new Views(cfg, threadId, f0)
    const replaced: string[] = []
    const readers = new RolloutReaderCache(cfg, undefined, id => replaced.push(id))
    await views.refresh(false)
    const r0 = readers.get(views.known.get(threadId)!)
    await r0.poll(false)
    const startedAt = r0.collector.snapshot()!.session.startedAt
    assert.equal(r0.collector.snapshot()!.session.counts.tokens, 3300) // Turn 1 (1100) + Turn 2 (2200)

    // Revert before Turn 2: creates continuation F1 with history_base pointing to F0; immediately before Turn 3, Turn 1 totals remain intact.
    const rev1 = await rpc('thread/revert', { threadId, beforeTurnId: t2.turn.id })
    const f1: string = rev1.thread.path
    assert.notEqual(f1, f0)
    await views.refresh(false)
    assert.equal(views.known.get(threadId)?.file, f1)
    assert.equal(views.known.get(threadId)?.prefixes?.length, 1)
    const r1 = readers.get(views.known.get(threadId)!)
    assert.deepEqual(replaced, [threadId])
    await r1.poll(false)
    assert.equal(r1.collector.snapshot()!.session.startedAt, startedAt)
    assert.equal(r1.collector.snapshot()!.session.counts.tokens, 1100)

    // Turn 3 on F1 updates cumulative tokens cleanly without duplicating Turn 1.
    const w3 = waitTurn()
    const t3 = await rpc('turn/start', { threadId, input: [{ type: 'text', text: 'turn three' }] })
    await w3
    await r1.poll(false)
    assert.equal(r1.collector.snapshot()!.session.counts.tokens, 4400) // Turn 1 (1100) + Turn 3 (3300)

    // Turn 4 + second revert before Turn 4: produces 2-hop chain F0 -> F1 -> F2 and verifies findRollout fallback with codex off PATH.
    const w4 = waitTurn()
    const t4 = await rpc('turn/start', { threadId, input: [{ type: 'text', text: 'turn four' }] })
    await w4
    const rev2 = await rpc('thread/revert', { threadId, beforeTurnId: t4.turn.id })
    const f2: string = rev2.thread.path
    assert.notEqual(f2, f1)
    await views.refresh(false)
    assert.equal(views.known.get(threadId)?.file, f2)
    assert.equal(views.known.get(threadId)?.prefixes?.length, 2)
    const r2 = readers.get(views.known.get(threadId)!)
    await r2.poll(false)
    assert.equal(r2.collector.snapshot()!.session.counts.tokens, 4400)

    const emptyBin = join(dir, 'empty-bin')
    await mkdir(emptyBin)
    const priorPath = process.env.PATH
    process.env.PATH = emptyBin
    try {
      assert.equal(await findRollout(cfg, threadId), f2)
    } finally {
      if (priorPath === undefined) delete process.env.PATH
      else process.env.PATH = priorPath
    }
    void t1
    void t3
  } finally {
    for (const request of pending.values()) clearTimeout(request.timer)
    lines.close()
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit'); child.kill('SIGTERM')
      const kill = setTimeout(() => child.kill('SIGKILL'), 2000)
      try { await exit } finally { clearTimeout(kill) }
    }
    provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done()))
    await removeNativeFixture(dir)
  }
})
