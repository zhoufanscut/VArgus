import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { Views, selectedView, footerThread, footerCandidates, readingHold, type View, type ViewScreen } from '../../src/hosts/codex/views.ts'
import { foldDescendantCounts, RolloutReaderCache } from '../../src/cli/codex/worker.ts'
import { codexComposer } from '../../src/hosts/codex/footer.ts'

const screen = (footer: string, composer = 'Viewing sub-agent — direct input is disabled'): ViewScreen => ({
  lines: ['old transcript mentions `/root/first`', '› ' + (['Ask Codex to do anything', 'Viewing sub-agent — direct input is disabled'].includes(composer)
    ? '\x1b[2m' + composer + '\x1b[0m' : composer), '', '  ' + footer], x: 2, y: 1, visible: true, command: 'codex',
})
test('view identity uses the contextual footer and known family, rejecting missing, truncated and ambiguous paths', async () => {
  const home = await mkdtemp(join(tmpdir(), 'vargus-views-'))
  await mkdir(join(home, 'sessions'))
  const write = async (id: string, parent?: string, path?: string) => writeFile(join(home, 'sessions', `rollout-${id}.jsonl`), JSON.stringify({
    type: 'session_meta', payload: { id, cwd: '/project', source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent, agent_path: path } } } : 'cli' },
  }) + '\n')
  try {
    const views = new Views(home, 'parent')
    await write('parent'); await views.refresh()
    assert.equal(views.selected(screen('? for shortcuts', 'Ask Codex to do anything'))?.thread, 'parent')
    await write('first', 'parent', '/root/first')
    await write('second', 'parent', '/root/second')
    await write('nested', 'first', '/root/first/nested')
    await write('foreign', 'other', '/root/first')
    await views.refresh()
    assert.equal(views.family().length, 4)
    assert.equal(views.selected(screen('? for shortcuts', 'Ask Codex to do anything'))?.thread, 'parent')
    assert.equal(views.selected(screen('`/root/first` · ← for agents'))?.thread, 'first')
    assert.equal(views.selected(screen('`/root/second` · ← for agents'))?.thread, 'second')
    assert.equal(views.selected(screen('`/root/first/nested` · ← for agents'))?.thread, 'nested')
    assert.equal(views.selected(screen('Main [default] · ← for agents', 'Ask Codex to do anything'))?.thread, 'parent')
    assert.equal(views.selected(screen('Main [default] · ← for agents', 'an existing draft'))?.thread, 'parent')
    assert.equal(views.selected(screen('`/root/first` · ← for agents', 'an existing draft'))?.thread, 'first')
    for (const footer of ['`/root/first…', '`/unknown`', 'for shortcuts', '']) assert.equal(views.selected(screen(footer)), undefined)
    assert.equal(views.selected({ ...screen('`/root/first`'), command: 'bash' }), undefined)
    assert.equal(views.selected({ ...screen('`/root/first`'), visible: false }), undefined)
    assert.equal(views.selected({ ...screen('`/root/first`'), lines: ['picker', 'not a composer'] }), undefined)
    await write('reused-path', 'parent', '/root/first'); await views.refresh()
    assert.equal(views.selected(screen('`/root/first` · ← for agents')), undefined)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('configured titles and branches cannot replace the contextual agent label', () => {
  const views = new Views('/unused', 'parent')
  views.known.set('parent', { thread: 'parent', file: '/parent', cwd: '/project' })
  views.known.set('first', { thread: 'first', parent: 'parent', path: '/root/first', file: '/first', cwd: '/project' })
  views.known.set('second', { thread: 'second', parent: 'parent', path: '/root/second', file: '/second', cwd: '/project' })
  for (const title of ['Fix `parser.ts` now', 'Review `/root/first` details', '`/root/first`', '`/unknown`']) {
    assert.equal(views.selected(screen(title + ' · Main [default] · ← for agents', 'Ask Codex to do anything'), 'none')?.thread, 'parent')
    assert.equal(views.selected(screen(title + ' · `/root/second` · ← for agents'), 'none')?.thread, 'second')
    const separate = screen(title, 'Ask Codex to do anything')
    separate.lines.push('  Main [default] · ← for agents')
    assert.equal(views.selected(separate, 'none')?.thread, 'parent')
  }
  assert.equal(views.selected(screen('`/root/first`', 'Ask Codex to do anything'), 'none')?.thread, 'parent',
    'a saved title alone cannot establish a child identity')
  assert.equal(views.selected(screen('Review `/root/first` details · `/unknown` · ← for agents'), 'none'), undefined)
})

test('right-aligned agent labels still identify the view after the native footer clears', () => {
  const parent = 'parent', child = 'child', foreign = '01a10000-0000-0000-0000-000000000000'
  const family = [{ thread: parent }, { thread: child, path: '/root/child' }]
  const footer = '← for agents · ? for shortcuts     `/root/child` · 100% context left'
  const current = screen(footer)
  assert.equal(codexComposer(current, ''), true)
  assert.equal(selectedView(current, family, parent, 'first')?.thread, child)
  assert.equal(selectedView(screen(footer.replace('     ', ' ')), family, parent, 'none')?.thread, child)
  assert.equal(selectedView(screen(footer.replace('/root/child', '/root/chi…')), family, parent), undefined)
  assert.equal(selectedView(screen('Review     `/root/child` · 100% context left'), family, parent), undefined)
  current.lines.splice(3, 0, '  ' + foreign + ' · model')
  assert.equal(selectedView(current, family, parent, 'first'), undefined)
})

test('side chat and its draft can keep readings without selecting a thread or admitting footer commands', () => {
  const parent = 'parent', child = '01a10000-0000-0000-0000-000000000000'
  const family = [{ thread: parent }, { thread: child, path: '/root/child' }]
  const arrow = '\x1b[1m›\x1b[0m '
  const side: ViewScreen = {
    lines: [arrow + '\x1b[2mAsk a follow-up question\x1b[0m', '', '  ' + child + ' · `/root/child` · ← for agents'],
    x: 2, y: 0, visible: true, command: 'codex',
  }
  const draft = { ...side, lines: [arrow + 'side draft', '', side.lines[2]!,
    '  ? for shortcuts · Side from main thread · ^/ to switch · ^c to close'] }
  for (const current of [side, draft]) {
    assert.equal(readingHold(current), 'side')
    assert.equal(selectedView(current, family, parent, 'first'), undefined)
    assert.equal(codexComposer(current, ''), false)
    assert.deepEqual(footerCandidates(current), [])
    assert.equal(readingHold({ ...current, visible: false }), undefined)
  }
  const typedPlaceholder = { ...side, lines: [arrow + 'Ask a follow-up question'] }
  assert.equal(readingHold(typedPlaceholder), undefined)
})

test('restoration uses full IDs across roots while path labels remain family-local', () => {
  const first = '01a1bdc7-7e98-7dd3-bfbf-0dd7710dcd91', foreign = '01a1bdc7-869e-78d0-a59c-bac2ec7bd0ae'
  const views = new Views('/unused', 'parent')
  views.known.set('parent', { thread: 'parent', file: '/parent', cwd: '/project' })
  views.known.set(first, { thread: first, parent: 'parent', path: '/root/first', file: '/first', cwd: '/project' })
  views.known.set(foreign, { thread: foreign, parent: 'other', path: '/root/first', file: '/foreign', cwd: '/project' })
  const candidates = views.restoreCandidates([first, foreign])
  assert.equal(selectedView(screen('`/root/first` · ← for agents'), candidates, views.root, 'none')?.thread, first)
  assert.equal(selectedView(screen(foreign + ' · model'), candidates, views.root)?.thread, foreign)
  assert.equal(selectedView(screen('`/root/first` · ← for agents'), views.restoreCandidates([foreign]), views.root, 'none'), undefined)
  assert.equal(views.known.get(foreign)?.path, '/root/first', 'candidate projection leaves saved metadata unchanged')
})


test('known first-item IDs survive clipping; tail IDs require a complete footer', () => {
  const parent = '01a1bdc7-7e98-7dd3-bfbf-0dd7710dcd91'
  const child = '01a1bdc7-869e-78d0-a59c-bac2ec7bd0ae'
  const other = '01a10000-0000-0000-0000-000000000000'
  const views = new Views('/unused', parent)
  views.known.set(parent, { thread: parent, file: '/parent', cwd: '/project' })
  views.known.set(child, { thread: child, parent, path: '/root/child', file: '/child', cwd: '/project' })
  views.known.set(other, { thread: other, file: '/foreign', cwd: '/project' })
  const current = (id: string): ViewScreen => ({ ...screen(id + ' · model · project'),
    lines: ['chat ' + parent, '› \x1b[2mViewing sub-agent — direct input is disabled\x1b[0m', '',
      '  ' + id + ' · model · project', '  ← for agents · ? for shortcuts'] })
  assert.equal(views.selected(current(child))?.thread, child)
  const tail = current(child)
  tail.lines[3] = '  Sol · project · ' + child
  assert.equal(views.selected(tail)?.thread, child)
  tail.lines[3] = '  ' + parent + ' · ' + child
  assert.equal(views.selected(tail), undefined, 'multiple UUID fields cannot fall back to the root')
  assert.equal(views.selected(current(other)), undefined, 'a full foreign ID must not fall back to a root or path')
  const collision = current(parent)
  collision.lines[3] = '  ' + parent + ' · Sol · ' + child.slice(0, 28) + '…'
  assert.equal(views.selected(collision), undefined, 'clipping cannot substitute a UUID branch for the selected view')
  collision.lines[3] = '  ' + child + ' · crowded…'
  assert.equal(views.selected(collision, 'first')?.thread, child)
  const unconfigured = current(parent)
  unconfigured.lines[3] = '  ' + parent + ' · `/root/child`'
  assert.equal(views.selected(unconfigured, 'none')?.thread, child, 'an unconfigured ID field cannot override the real agent path')
  assert.equal(views.selected(current(child.slice(0, 28) + '…')), undefined)
})


test('the reported root transcript is pinned when old and session-suffixed logs coexist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vargus-view-alias-'))
  try {
    await mkdir(join(dir, 'sessions'))
    const old = join(dir, 'sessions', 'rollout-z-parent.jsonl')
    const current = join(dir, 'sessions', 'rollout-a-parent_11111111-1111-1111-1111-111111111111.jsonl')
    const record = (cwd: string) => JSON.stringify({ type: 'session_meta', payload: { id: 'parent', cwd, source: 'cli' } }) + '\n'
    await writeFile(old, record('/old')); await writeFile(current, record('/current'))
    const views = new Views(dir, 'parent', current)
    await views.refresh(); assert.equal(views.known.get('parent')?.file, current)
    assert.equal(views.known.get('parent')?.cwd, '/current')
    await views.refresh(); assert.equal(views.known.get('parent')?.file, current)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('unlabelled drafts retain unknown identity while footer and startup readers require empty input', () => {
  const parent = '01a1bdc7-7e98-7dd3-bfbf-0dd7710dcd91'
  const child = '01a1bdc7-869e-78d0-a59c-bac2ec7bd0ae'
  const foreign = '01a10000-0000-0000-0000-000000000000'
  const views = new Views('/unused', parent)
  views.known.set(parent, { thread: parent, file: '/parent', cwd: '/project' })
  views.known.set(child, { thread: child, parent, path: '/root/child', file: '/child', cwd: '/project' })
  const draft = (text: string[], cursor = text.length - 1, footer = ['  82% context left'], prefix = '\x1b[1m›\x1b[0m '): ViewScreen => ({
    lines: ['old submitted prompt', prefix + text[0], ...text.slice(1).map(line => '  ' + line), '', ...footer, '', ''],
    x: 2 + text[cursor]!.length, y: 1 + cursor, visible: true, command: 'codex',
  })
  for (const text of [['normal draft'], ['Ask Codex to do anything'], ['first line', 'second line'],
    ['long wrapped first line', 'wrapped continuation', 'last line'],
    ['draft', '', '`/root/child` · ← for agents', child, '100% context left'], ['/stat']]) {
    for (let cursor = 0; cursor < text.length; cursor++) {
      const current = draft(text, cursor)
      assert.equal(views.selected(current), undefined)
      assert.equal(readingHold(current), 'draft')
      assert.equal(codexComposer(current, ''), false, 'display recognition must not admit footer keys')
      assert.equal(footerThread(current), undefined, 'startup identity must still require empty input')
      assert.deepEqual(footerCandidates(current), [])
      assert.equal(views.selected({ ...current, x: 2 }), undefined, 'caret position cannot establish view identity')
    }
  }
  for (const prefix of ['\x1b[1;38;5;214m›\x1b[0m ', '\x1b[1;38;2;246;197;67m›\x1b[0m ']) {
    assert.equal(readingHold(draft(['draft'], 0, undefined, prefix)), 'draft')
  }
  assert.equal(readingHold(draft(['printf draft'], 0, ['  Shell mode'], '\x1b[1;31m!\x1b[0m ')), 'draft')
  assert.equal(views.selected(draft(['draft'], 0, ['  Shell mode'])), undefined)
  assert.equal(views.selected(draft(['draft'], 0, undefined, '\x1b[1m!\x1b[0m ')), undefined)
  assert.equal(views.selected(draft(['draft'], 0, ['  ' + child, '  82% context left']))?.thread, child)
  assert.equal(views.selected(draft(['draft'], 0, ['  ' + foreign, '  82% context left'])), undefined)
  assert.equal(readingHold(draft(['draft'], 0, ['  ' + foreign, '  82% context left'])), undefined)
  const clipped = draft(['draft'], 0, ['  ' + parent + ' · model · ' + child.slice(0, 28) + '…', '  82% context left'])
  assert.equal(views.selected(clipped), undefined)
  assert.equal(readingHold(clipped), undefined)
  assert.equal(views.selected(clipped, 'first')?.thread, parent)
  for (const prefix of ['\x1b[1;2m› \x1b[0m', '\x1b[1;7m›\x1b[0m ', '› ']) {
    assert.equal(views.selected(draft(['draft'], 0, undefined, prefix)), undefined, 'history and modal selection arrows are not live editors')
    assert.equal(readingHold(draft(['draft'], 0, undefined, prefix)), undefined)
  }
  for (const placeholder of ['Ask Codex to d', 'Viewing sub-agent — d']) {
    const clipped = draft(['\x1b[2m' + placeholder + '\x1b[0m'])
    assert.equal(views.selected({ ...clipped, x: 2 }), undefined, 'a clipped dim placeholder is not a draft')
    assert.equal(readingHold({ ...clipped, x: 2 }), undefined)
  }
  const current = draft(['draft'])
  assert.equal(views.selected({ ...current, visible: false }), undefined)
  assert.equal(readingHold({ ...current, visible: false }), undefined)
  assert.equal(views.selected({ ...current, command: 'bash' }), undefined)
  assert.equal(readingHold({ ...current, command: 'bash' }), undefined)
  assert.equal(views.selected(draft(['draft'], 0, ['  unrelated dialog'])), undefined)
  assert.equal(views.selected(draft(['Ask Codex to do anything'], 0, ['  unrelated dialog'])), undefined,
    'typing placeholder words is not evidence of an empty primary editor, even without the draft hint')
})

test('native warning notices retain draft readings without admitting footer commands or startup identity', async () => {
  // Bottom of the official Codex 0.167.0 frame that blanked the row while typing.
  const captured: ViewScreen = JSON.parse(await readFile(new URL('./fixtures/codex-warning-draft.json', import.meta.url), 'utf8'))
  const parent = 'parent', foreign = '01a10000-0000-0000-0000-000000000000'
  for (const notice of ['', '⚠ 1 warning · \x1b[1mf2\x1b[0m to view', '⚠ 2 warnings · /warnings to view',
    '⚠ 3 · ctrl+w', '⚠ 4', '· ⚠ 1 warning · \x1b[1mf2\x1b[0m to view', '· ⚠ 2 warnings · /warnings to view', '· ⚠ 3 · ctrl+w', '· ⚠ 4']) {
    for (const shell of [false, true]) {
      const current = structuredClone(captured)
      current.lines[current.lines.length - 1] = current.lines.at(-1)!.replace(/⚠.*$/, notice)
      if (shell) {
        current.lines[current.y] = current.lines[current.y]!.replace('›', '!')
        current.lines[current.lines.length - 1] = current.lines.at(-1)!.replace('82% context left', 'Shell mode')
      }
      const detail = JSON.stringify({ notice, shell })
      assert.equal(readingHold(current), 'draft', detail)
      assert.equal(selectedView(current, [{ thread: parent }], parent), undefined, detail)
      assert.equal(codexComposer(current, ''), false, detail)
      assert.equal(footerThread(current), undefined, detail)
      assert.deepEqual(footerCandidates(current), [], detail)
      for (const metadata of [foreign, '`/root/child…']) {
        const explicit = structuredClone(current)
        explicit.lines.splice(explicit.lines.length - 1, 0, '  ' + metadata)
        assert.equal(readingHold(explicit), undefined, detail + ' ' + metadata)
        assert.equal(selectedView(explicit, [{ thread: parent }], parent), undefined, detail + ' ' + metadata)
      }
    }
  }
})


test('context percentages separated from an agent label retain draft identity', async () => {
  // Composer and footer captured from official Codex 0.169.0 before submission.
  const captured: ViewScreen = JSON.parse(await readFile(new URL('./fixtures/codex-main-draft.json', import.meta.url), 'utf8'))
  const parent = 'parent', child = 'child', foreign = '01a10000-0000-0000-0000-000000000000'
  const family = [{ thread: parent }, { thread: child, path: '/root/child' }]
  assert.equal(selectedView(captured, family, parent)?.thread, parent)
  assert.equal(readingHold(captured), undefined, 'a visible Main label selects current readings')
  assert.equal(codexComposer(captured, ''), false, 'recognizing a draft never admits footer commands')
  assert.equal(footerThread(captured), undefined)
  assert.deepEqual(footerCandidates(captured), [])
  for (const label of ['Main [default]', '`/root/child`']) {
    for (const separator of [' · ', '    ']) {
      for (const notice of ['', '    ⚠ 1 warning · f2 to view', ' · ⚠ 2 warnings · /warnings to view', ' · ⚠ 3 · ctrl+w', ' · ⚠ 4']) {
        const current = structuredClone(captured)
        current.lines[current.lines.length - 1] = '  ' + label + separator + '68% context left' + notice
        assert.equal(selectedView(current, family, parent)?.thread, label === 'Main [default]' ? parent : child)
        assert.equal(codexComposer(current, ''), false)
      }
    }
  }
  const titled = structuredClone(captured)
  titled.lines[titled.lines.length - 1] = '  `/root/child` · Main [default] · 68% context left'
  assert.equal(selectedView(titled, family, parent, 'none')?.thread, parent, 'the final label wins over a quoted title')
  const unknown = structuredClone(captured)
  unknown.lines[unknown.lines.length - 1] = '  `/root/unknown` · 68% context left'
  assert.equal(selectedView(unknown, family, parent), undefined)
  const clipped = structuredClone(captured)
  clipped.lines[clipped.lines.length - 1] = '  `/root/chi…` · 68% context left'
  assert.equal(selectedView(clipped, family, parent), undefined)
  const explicit = structuredClone(captured)
  explicit.lines[explicit.lines.length - 1] = '  ' + foreign + ' · Main [default] · 68% context left'
  assert.equal(selectedView(explicit, family, parent), undefined, 'a foreign ID still blocks Main fallback')
})

test('Shell mode drafts with contextual agent labels stay selected without admitting footer commands', () => {
  const parent = 'parent', child = 'child', foreign = '01a10000-0000-0000-0000-000000000000'
  const family = [{ thread: parent }, { thread: child, path: '/root/child' }]
  const shellScreen = (footer: string, command = 'echo hi'): ViewScreen => ({
    lines: ['', '\x1b[1;31m!\x1b[0m ' + command, '', '  ' + footer],
    x: 2 + command.length, y: 1, visible: true, command: 'codex',
  })
  for (const label of ['Main [default]', '`/root/child`']) {
    for (const separator of [' · ', '    ']) {
      for (const notice of ['', ' · ⚠ 1 warning · \x1b[1mf2\x1b[0m to view', '    ⚠ 2 warnings · /warnings to view', ' · ⚠ 3 · ctrl+w', ' · ⚠ 4']) {
        const current = shellScreen(label + separator + 'Shell mode' + notice)
        assert.equal(selectedView(current, family, parent)?.thread, label === 'Main [default]' ? parent : child)
        assert.equal(readingHold(current), undefined)
        assert.equal(codexComposer(current, ''), false)
        assert.equal(footerThread(current), undefined)
        assert.deepEqual(footerCandidates(current), [])
      }
    }
  }
  assert.equal(selectedView(shellScreen('`/root/child` · Main [default] · Shell mode'), family, parent, 'none')?.thread, parent)
  assert.equal(selectedView(shellScreen('`/root/unknown` · Shell mode'), family, parent), undefined)
  assert.equal(readingHold(shellScreen('`/root/unknown` · Shell mode')), undefined)
  assert.equal(selectedView(shellScreen('`/root/chi…` · Shell mode'), family, parent), undefined)
  assert.equal(readingHold(shellScreen('`/root/chi…` · Shell mode')), undefined)
  assert.equal(selectedView(shellScreen(foreign + ' · Main [default] · Shell mode'), family, parent), undefined)
  assert.equal(selectedView(shellScreen('Shell mode'), family, parent), undefined)
  assert.equal(readingHold(shellScreen('Shell mode')), 'draft')
  // Outside Shell mode, a title ending in "Shell mode" cannot spoof a contextual label.
  assert.equal(selectedView(screen('`/root/child` · Shell mode'), family, parent, 'none'), undefined)
  assert.equal(selectedView(screen('Main [default] · Shell mode', 'Viewing sub-agent — direct input is disabled'), family, parent, 'none'), undefined)
})

test('descendants returns proper subtree views with cycle safety and excludes foreign roots', () => {
  const views = new Views('/unused', 'root')
  // Insert out of topological order to verify fixed-point closure.
  views.known.set('deep', { thread: 'deep', parent: 'nested', path: '/root/first/nested/deep', file: '/deep', cwd: '/project' })
  views.known.set('nested', { thread: 'nested', parent: 'first', path: '/root/first/nested', file: '/nested', cwd: '/project' })
  views.known.set('first', { thread: 'first', parent: 'root', path: '/root/first', file: '/first', cwd: '/project' })
  views.known.set('second', { thread: 'second', parent: 'root', path: '/root/second', file: '/second', cwd: '/project' })
  views.known.set('root', { thread: 'root', file: '/root', cwd: '/project' })
  views.known.set('other', { thread: 'other', file: '/other', cwd: '/project' })
  views.known.set('foreign', { thread: 'foreign', parent: 'other', path: '/root/first', file: '/foreign', cwd: '/project' })

  const ids = (list: { thread: string }[]) => new Set(list.map(v => v.thread))
  assert.deepEqual(ids(views.descendants('root')), new Set(['first', 'second', 'nested', 'deep']))
  assert.deepEqual(ids(views.family()), new Set(['root', 'first', 'second', 'nested', 'deep']))
  assert.deepEqual(ids(views.descendants('first')), new Set(['nested', 'deep']))
  assert.deepEqual(ids(views.descendants('nested')), new Set(['deep']))
  assert.deepEqual(views.descendants('second'), [])
  assert.deepEqual(views.descendants('missing'), [])

  // Self-loop and mutual cycles terminate and never include the queried thread itself.
  const cyclic = new Views('/unused', 'root')
  cyclic.known.set('root', { thread: 'root', parent: 'child', file: '/root', cwd: '/project' })
  cyclic.known.set('child', { thread: 'child', parent: 'root', file: '/child', cwd: '/project' })
  cyclic.known.set('grand', { thread: 'grand', parent: 'child', file: '/grand', cwd: '/project' })
  cyclic.known.set('self', { thread: 'self', parent: 'self', file: '/self', cwd: '/project' })
  cyclic.known.set('cycA', { thread: 'cycA', parent: 'cycB', file: '/a', cwd: '/project' })
  cyclic.known.set('cycB', { thread: 'cycB', parent: 'cycA', file: '/b', cwd: '/project' })
  assert.deepEqual(ids(cyclic.descendants('root')), new Set(['child', 'grand']))
  assert.deepEqual(ids(cyclic.family()), new Set(['root', 'child', 'grand']))
  assert.deepEqual(ids(cyclic.descendants('child')), new Set(['root', 'grand']))
  assert.deepEqual(cyclic.descendants('self'), [])
  assert.deepEqual(ids(cyclic.descendants('cycA')), new Set(['cycB']))
})

test('Views discovers compressed .jsonl.zst logs, handles same-stem transitions and skips corrupt or disabled compressed logs', async t => {
  const home = await mkdtemp(join(tmpdir(), 'vargus-views-zst-'))
  const sessions = join(home, 'sessions')
  await mkdir(sessions)
  const metaLine = (id: string, parent?: string, path?: string) => JSON.stringify({
    type: 'session_meta',
    payload: { id, cwd: '/project', source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent, agent_path: path } } } : 'cli' },
  }) + '\n'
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
    const coldZst = join(sessions, 'rollout-cold.jsonl.zst')
    const corruptZst = join(sessions, 'rollout-corrupt.jsonl.zst')
    const corruptPayloadZst = join(sessions, 'rollout-corrupt-payload.jsonl.zst')

    await writeFile(parentFile, metaLine('parent'))
    await writeFile(childPlain, metaLine('child', 'parent', '/root/child'))
    await writeFile(coldZst, zlib.zstdCompressSync(Buffer.from(metaLine('cold', 'parent', '/root/cold'))))
    await writeFile(corruptZst, Buffer.from('not valid zstd bytes\n'))
    const badChecksumMeta = Buffer.from(zlib.zstdCompressSync(
      Buffer.from(metaLine('bad-checksum', 'parent', '/root/bad').trimEnd()),
      { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } },
    ))
    badChecksumMeta[badChecksumMeta.length - 1]! ^= 0xff
    await writeFile(corruptPayloadZst, badChecksumMeta)

    // 1. With includeCompressed = false, compressed files are neither discovered nor decompressed.
    const viewsOff = new Views(home, 'parent', parentFile)
    await viewsOff.refresh(false)
    assert.equal(decompressCalls, 0, 'refresh(false) must not decompress any .jsonl.zst file')
    assert.deepEqual(viewsOff.descendants('parent').map(v => v.thread), ['child'])

    // 2. Enabling compressed discovery on the same Views instance discovers cold.jsonl.zst once and skips corrupt.jsonl.zst.
    await viewsOff.refresh(true)
    const callsAfterFirstScan = decompressCalls
    assert.ok(callsAfterFirstScan >= 2, 'positive control: refresh(true) inspects compressed logs')
    assert.deepEqual(new Set(viewsOff.descendants('parent').map(v => v.thread)), new Set(['child', 'cold']))
    assert.equal(viewsOff.known.get('cold')?.file, coldZst)
    // Repeating refresh without file changes must not re-decompress either valid or corrupt .jsonl.zst.
    await viewsOff.refresh(true)
    assert.equal(decompressCalls, callsAfterFirstScan, 'unchanged valid and corrupt .jsonl.zst must not re-decompress')

    // 3. Coexisting same-stem .jsonl and .jsonl.zst counts once, prefers plain, and is not ambiguous.
    await writeFile(childZst, zlib.zstdCompressSync(Buffer.from(metaLine('child', 'parent', '/root/child'))))
    await viewsOff.refresh(true)
    assert.equal(decompressCalls, callsAfterFirstScan, 'coexisting .jsonl.zst is skipped while plain sibling exists')
    assert.equal(viewsOff.known.get('child')?.file, childPlain)

    // 4. Removing plain .jsonl transitions known child seamlessly to .jsonl.zst without ambiguity.
    await rm(childPlain)
    await viewsOff.refresh(true)
    assert.equal(viewsOff.known.get('child')?.file, childZst)
    assert.deepEqual(new Set(viewsOff.descendants('parent').map(v => v.thread)), new Set(['child', 'cold']))

    // 5. Coexist (.jsonl.zst already seen, then .jsonl appears, then .jsonl disappears): must re-adopt .jsonl.zst cleanly.
    await writeFile(childPlain, metaLine('child', 'parent', '/root/child'))
    await viewsOff.refresh(true)
    assert.equal(viewsOff.known.get('child')?.file, childPlain)
    await rm(childPlain)
    await viewsOff.refresh(true)
    assert.equal(viewsOff.known.get('child')?.file, childZst)

    // 6. Reverse transition (.jsonl.zst -> .jsonl with .zst removed) also updates cleanly without ambiguity.
    await writeFile(childPlain, metaLine('child', 'parent', '/root/child'))
    await rm(childZst)
    await viewsOff.refresh(true)
    assert.equal(viewsOff.known.get('child')?.file, childPlain)

    // 7. A different filename stem with the same thread ID IS ambiguous and removes the child.
    await writeFile(join(sessions, 'rollout-other-child.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from(metaLine('child', 'parent', '/root/child'))))
    await viewsOff.refresh(true)
    assert.equal(viewsOff.known.get('child'), undefined)
    assert.deepEqual(viewsOff.descendants('parent').map(v => v.thread), ['cold'])

    // 8. Under refresh(false), a live root .jsonl -> .jsonl.zst transition and a symlinked CODEX_HOME
    //    with a realpath-reported compressed root still resolve the root while skipping background children.
    const rootZst = join(sessions, 'rollout-parent.jsonl.zst')
    const liveOff = new Views(home, 'parent', await realpath(parentFile))
    await liveOff.refresh(false)
    assert.equal(liveOff.known.get('parent')?.file, parentFile)
    await writeFile(rootZst, zlib.zstdCompressSync(Buffer.from(metaLine('parent'))))
    await rm(parentFile)
    const callsBeforeRootLive = decompressCalls
    await liveOff.refresh(false)
    assert.equal(liveOff.known.get('parent')?.file, rootZst)
    assert.equal(liveOff.known.get('cold'), undefined)
    assert.equal(decompressCalls, callsBeforeRootLive + 1)

    if (process.platform !== 'win32') {
      const linkHome = join(home, 'link-home')
      await symlink(home, linkHome)
      const callsBeforeLink = decompressCalls
      const linkViews = new Views(linkHome, 'parent', await realpath(rootZst))
      await linkViews.refresh(false)
      assert.equal(linkViews.known.get('parent')?.file, join(linkHome, 'sessions', 'rollout-parent.jsonl.zst'))
      assert.equal(linkViews.known.get('cold'), undefined)
      assert.equal(decompressCalls, callsBeforeLink + 1)
    }
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
    await rm(home, { recursive: true, force: true })
  }
})

test('Views.refresh skips older date folders by default while scanning yesterday+today and supports includeOlder', async t => {
  const home = await mkdtemp(join(tmpdir(), 'vargus-views-date-prune-'))
  const oldDir = join(home, 'sessions', '2025', '01', '01')
  const yesterdayDir = join(home, 'sessions', '2026', '12', '01')
  const todayDir = join(home, 'sessions', '2026', '12', '02')
  await mkdir(oldDir, { recursive: true })
  await mkdir(yesterdayDir, { recursive: true })
  await mkdir(todayDir, { recursive: true })
  const metaLine = (id: string, parent?: string, path?: string) => JSON.stringify({
    type: 'session_meta',
    payload: { id, cwd: '/project', source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent, agent_path: path } } } : 'cli' },
  }) + '\n'
  const origZstd = zlib.createZstdDecompress
  let decompressCalls = 0
  const spy = t.mock.method(zlib, 'createZstdDecompress', (...args: Parameters<typeof origZstd>) => {
    decompressCalls++
    return Reflect.apply(origZstd, zlib, args)
  })
  syncBuiltinESMExports()
  try {
    const rootFile = join(todayDir, 'rollout-root.jsonl')
    const yesterdayFile = join(yesterdayDir, 'rollout-yesterday.jsonl')
    await writeFile(rootFile, metaLine('root'))
    await writeFile(yesterdayFile, metaLine('yesterday', 'root', '/root/yesterday'))
    await writeFile(join(oldDir, 'rollout-old.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(metaLine('old-restore'))))
    await writeFile(join(oldDir, 'rollout-old-guardian.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(JSON.stringify({
      type: 'session_meta',
      payload: { id: 'old-guardian', cwd: '/project', source: { subagent: { other: 'guardian' } }, parent_thread_id: 'root' },
    }) + '\n')))

    const views = new Views(home, 'root', rootFile)
    await views.refresh(true)
    assert.equal(decompressCalls, 0, 'older date directory must be skipped in default on mode')
    assert.deepEqual(new Set(views.family().map(v => v.thread)), new Set(['root', 'yesterday']))
    assert.equal(views.known.has('old-restore'), false)
    assert.equal(views.guardians.has('old-guardian'), false)

    await views.refresh(true, true)
    assert.equal(decompressCalls, 2, 'includeOlder=true must discover older compressed rollouts for restore')
    assert.equal(views.known.has('old-restore'), true)
    assert.equal(views.guardians.has('old-guardian'), true)
    assert.deepEqual(views.guardiansFor('root').map(v => v.thread), ['old-guardian'])
    assert.deepEqual(new Set(views.restoreCandidates(['root', 'old-restore', 'yesterday']).map(v => v.thread)),
      new Set(['root', 'old-restore', 'yesterday']))

    // Returning from restore (includeOlder=true) to on mode (includeOlder=false) evicts out-of-window
    // non-root views from known/guardians (even if currently displayed) while keeping root cached, and allows clean rediscovery.
    await views.refresh(true, false, 'old-restore')
    assert.equal(views.known.has('old-restore'), false)
    assert.equal(views.guardians.has('old-guardian'), false)
    assert.deepEqual(views.guardiansFor('root'), [])
    assert.deepEqual(new Set(views.restoreCandidates(['root', 'old-restore', 'yesterday']).map(v => v.thread)),
      new Set(['root', 'yesterday']))
    assert.deepEqual(new Set(views.family().map(v => v.thread)), new Set(['root', 'yesterday']))
    await views.refresh(true, true)
    assert.equal(decompressCalls, 4, 'out-of-window headers evicted from seen are rediscovered cleanly')
    assert.equal(views.known.has('old-restore'), true)
    assert.equal(views.guardians.has('old-guardian'), true)
    assert.deepEqual(views.guardiansFor('root').map(v => v.thread), ['old-guardian'])
    assert.deepEqual(new Set(views.restoreCandidates(['root', 'old-restore', 'yesterday']).map(v => v.thread)),
      new Set(['root', 'old-restore', 'yesterday']))

    // Deleting an in-window displayed child's file retains it in known for stale-row grace until switching away.
    await rm(yesterdayFile)
    await views.refresh(true, false, 'yesterday')
    assert.equal(views.known.has('yesterday'), true)
    assert.deepEqual(new Set(views.family().map(v => v.thread)), new Set(['root', 'yesterday']))
    await views.refresh(true, false, 'root')
    assert.equal(views.known.has('yesterday'), false)
    await writeFile(yesterdayFile, metaLine('yesterday', 'root', '/root/yesterday'))
    await views.refresh(true, false, 'root')
    assert.equal(views.known.has('yesterday'), true)

    if (process.platform !== 'win32') {
      const linkHome = join(home, 'link-home')
      await symlink(home, linkHome)
      const linkViews = new Views(linkHome, 'root', await realpath(rootFile))
      await linkViews.refresh(true, true)
      assert.equal(linkViews.known.has('old-restore'), true)
      await linkViews.refresh(true, false, 'old-restore')
      assert.equal(linkViews.known.has('old-restore'), false)
      await rm(yesterdayFile)
      await linkViews.refresh(true, false, 'yesterday')
      assert.equal(linkViews.known.has('yesterday'), true)
      await linkViews.refresh(true, false, 'root')
      assert.equal(linkViews.known.has('yesterday'), false)
      await writeFile(yesterdayFile, metaLine('yesterday', 'root', '/root/yesterday'))
    }

    await rm(yesterdayFile)
    await views.refresh(true, false, 'root')
    assert.equal(views.known.has('yesterday'), false)
    assert.equal(views.known.has('root'), true)
    await rm(rootFile)
    await views.refresh(true, false)
    assert.equal(views.known.has('root'), true)
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
    await rm(home, { recursive: true, force: true })
  }
})

test('Views isolates guardian subagents, preserves child subtrees with cycle safety, and rejects distinct-stem ambiguity', async t => {
  const home = await mkdtemp(join(tmpdir(), 'vargus-views-guardians-'))
  const sessions = join(home, 'sessions')
  await mkdir(sessions)
  const metaLine = (
    id: string,
    extra: Record<string, unknown> = {},
  ) => JSON.stringify({
    type: 'session_meta',
    payload: { id, cwd: '/project', timestamp: '2026-12-04T01:00:00Z', ...extra },
  }) + '\n'
  const origZstd = zlib.createZstdDecompress
  let decompressCalls = 0
  const spy = t.mock.method(zlib, 'createZstdDecompress', (...args: Parameters<typeof origZstd>) => {
    decompressCalls++
    return Reflect.apply(origZstd, zlib, args)
  })
  syncBuiltinESMExports()
  try {
    const rootFile = join(sessions, 'rollout-root.jsonl')
    const childFile = join(sessions, 'rollout-child.jsonl')
    const foreignFile = join(sessions, 'rollout-foreign.jsonl')
    const gRootPlain = join(sessions, 'rollout-g-root.jsonl')
    const gRootZst = join(sessions, 'rollout-g-root.jsonl.zst')
    const gChildZst = join(sessions, 'rollout-g-child.jsonl.zst')
    const gForeign = join(sessions, 'rollout-g-foreign.jsonl')
    const gOrphan = join(sessions, 'rollout-g-orphan.jsonl')
    const gNested = join(sessions, 'rollout-g-nested.jsonl')
    const gCycA = join(sessions, 'rollout-g-cyca.jsonl')
    const gCycB = join(sessions, 'rollout-g-cycb.jsonl')

    await writeFile(rootFile, metaLine('root', { source: 'cli' }))
    await writeFile(childFile, metaLine('child', { source: { subagent: { thread_spawn: { parent_thread_id: 'root', agent_path: '/root/child' } } } }))
    await writeFile(foreignFile, metaLine('foreign', { source: 'cli' }))
    await writeFile(gRootPlain, metaLine('g-root', { source: { subagent: { other: 'guardian' } }, parent_thread_id: 'root', thread_source: 'guardian_review' }))
    await writeFile(gChildZst, zlib.zstdCompressSync(Buffer.from(
      metaLine('g-child', { source: { subagent: { other: 'guardian' } }, parent_thread_id: 'child', thread_source: 'guardian_review' }),
    )))
    await writeFile(gForeign, metaLine('g-foreign', { source: { subagent: { other: 'guardian' } }, parent_thread_id: 'foreign', thread_source: 'guardian_review' }))
    await writeFile(gOrphan, metaLine('g-orphan', { source: { subagent: { other: 'guardian' } }, thread_source: 'guardian_review' }))
    await writeFile(gNested, metaLine('g-nested', { source: { subagent: { other: 'guardian' } }, parent_thread_id: 'g-root' }))
    await writeFile(gCycA, metaLine('g-cyca', { source: { subagent: { other: 'guardian' } }, parent_thread_id: 'g-cycb' }))
    await writeFile(gCycB, metaLine('g-cycb', { source: { subagent: { other: 'guardian' } }, parent_thread_id: 'g-cyca' }))

    // refresh(false) must not decompress g-child.jsonl.zst.
    const viewsOff = new Views(home, 'root', rootFile)
    await viewsOff.refresh(false)
    assert.equal(decompressCalls, 0)
    assert.deepEqual(new Set(viewsOff.guardiansFor('root').map(v => v.thread)), new Set(['g-root', 'g-nested']))

    // Full refresh discovers compressed guardians while keeping them strictly out of known/family/descendants/restoreCandidates/selected.
    const views = new Views(home, 'root', rootFile)
    await views.refresh(true)
    const ids = (list: { thread: string }[]) => new Set(list.map(v => v.thread))
    assert.deepEqual(ids([...views.known.values()]), new Set(['root', 'child', 'foreign']))
    assert.deepEqual(ids(views.family()), new Set(['root', 'child']))
    assert.deepEqual(ids(views.descendants('root')), new Set(['child']))
    assert.deepEqual(ids(views.restoreCandidates(['root', 'child', 'g-root', 'g-child'])), new Set(['root', 'child']))
    assert.equal(views.selected(screen('g-root · model')), undefined)
    assert.equal(views.guardians.get('g-root')?.path, undefined)
    assert.deepEqual(ids(views.guardiansFor('root')), new Set(['g-root', 'g-child', 'g-nested']))
    assert.deepEqual(ids(views.guardiansFor('child')), new Set(['g-child']))

    // Same-stem .jsonl -> .jsonl.zst transition on guardian is accepted seamlessly.
    await writeFile(gRootZst, zlib.zstdCompressSync(Buffer.from(
      metaLine('g-root', { source: { subagent: { other: 'guardian' } }, parent_thread_id: 'root' }),
    )))
    await rm(gRootPlain)
    await views.refresh(true)
    assert.equal(views.guardians.get('g-root')?.file, gRootZst)

    // Distinct stem on g-root marks it ambiguous and drops both g-root and its child g-nested from guardiansFor('root').
    await writeFile(join(sessions, 'rollout-other-g-root.jsonl'),
      metaLine('g-root', { source: { subagent: { other: 'guardian' } }, parent_thread_id: 'root' }))
    await views.refresh(true)
    assert.equal(views.guardians.has('g-root'), false)
    assert.deepEqual(ids(views.guardiansFor('root')), new Set(['g-child']))

    // Role conflict (guardian vs thread_spawn with the same thread ID) marks it ambiguous and removes it from both maps.
    await writeFile(join(sessions, 'rollout-conflict-g-child.jsonl'),
      metaLine('g-child', { source: { subagent: { thread_spawn: { parent_thread_id: 'root', agent_path: '/root/conflict' } } } }))
    await views.refresh(true)
    assert.equal(views.known.has('g-child'), false)
    assert.equal(views.guardians.has('g-child'), false)
    assert.deepEqual(views.guardiansFor('root'), [])
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
    await rm(home, { recursive: true, force: true })
  }
})

test('Views tracks live rollout stem rotations, diamond branches, order independence and ambiguity bounds', async t => {
  const home = await mkdtemp(join(tmpdir(), 'vargus-views-rotation-'))
  const sessions = join(home, 'sessions')
  await mkdir(sessions)
  const root = '019a0000-0000-7000-8000-000000000001'
  const u1 = '019a0000-0001-7000-8000-000000000002'
  const u2 = '019a0000-0002-7000-8000-000000000003'
  const metaLine = (
    id: string,
    ts: string,
    extra: Record<string, unknown> = {},
  ) => JSON.stringify({
    type: 'session_meta',
    timestamp: ts,
    payload: { id, cwd: '/project', timestamp: ts, source: 'cli', ...extra },
  }) + '\n'
  const origZstd = zlib.createZstdDecompress
  let decompressCalls = 0
  const spy = t.mock.method(zlib, 'createZstdDecompress', (...args: Parameters<typeof origZstd>) => {
    decompressCalls++
    return Reflect.apply(origZstd, zlib, args)
  })
  syncBuiltinESMExports()
  try {
    // 1. Live root rotation F0 -> F1 -> F2 and compression of F2 under refresh(false).
    const f0 = join(sessions, `rollout-2026-12-04T01-00-00-${root}.jsonl`)
    const f1 = join(sessions, `rollout-2026-12-04T02-00-00-${root}_${u1}.jsonl`)
    const f2 = join(sessions, `rollout-2026-12-04T03-00-00-${root}_${u2}.jsonl`)
    const f2Zst = `${f2}.zst`
    const f1Zst = `${f1}.zst`
    await writeFile(f0, metaLine(root, '2026-12-04T01:00:00Z'))
    const views = new Views(home, root, f0)
    await views.refresh(false)
    assert.equal(views.known.get(root)?.file, f0)
    assert.equal(views.known.get(root)?.prefixes, undefined)

    await writeFile(f1, metaLine(root, '2026-12-04T02:00:00Z', {
      history_base: { thread_id: root, end_ordinal_exclusive: 10 },
    }))
    await views.refresh(false)
    assert.equal(views.known.get(root)?.file, f1)
    assert.deepEqual(views.known.get(root)?.prefixes, [{ file: f0, endOrdinalExclusive: 10 }])

    await writeFile(f2, metaLine(root, '2026-12-04T03:00:00Z', {
      history_base: { thread_id: u1, end_ordinal_exclusive: 20 },
    }))
    await views.refresh(false)
    assert.equal(views.known.get(root)?.file, f2)
    assert.deepEqual(views.known.get(root)?.prefixes, [
      { file: f0, endOrdinalExclusive: 10 },
      { file: f1, endOrdinalExclusive: 20 },
    ])

    // Compressing active rotated root F2 + an unrelated file while refresh(false) runs: adopts F2.zst with 1 decompress only.
    await writeFile(f2Zst, zlib.zstdCompressSync(Buffer.from(
      metaLine(root, '2026-12-04T03:00:00Z', { history_base: { thread_id: u1, end_ordinal_exclusive: 20 } }),
    )))
    await writeFile(f1Zst, zlib.zstdCompressSync(Buffer.from(
      metaLine(root, '2026-12-04T02:00:00Z', { history_base: { thread_id: root, end_ordinal_exclusive: 10 } }),
    )))
    await rm(f2)
    await views.refresh(false)
    assert.equal(views.known.get(root)?.file, f2Zst)
    assert.equal(decompressCalls, 1)

    // 2. Diamond branch (F0 -> A at 02:00, F0 -> B at 04:00) and order-independence when B sorts before A/F0.
    const rDiamond = '019a0000-0000-7000-8000-000000000010'
    const uEarly = '019a0000-0003-7000-8000-000000000011'
    const uLate = '019a0000-0004-7000-8000-000000000012'
    const d0 = join(sessions, `rollout-z-${rDiamond}.jsonl`)
    const dEarly = join(sessions, `rollout-m-${rDiamond}_${uEarly}.jsonl`)
    const dLate = join(sessions, `rollout-a-${rDiamond}_${uLate}.jsonl`)
    await writeFile(d0, metaLine(rDiamond, '2026-12-04T01:00:00Z'))
    await writeFile(dEarly, metaLine(rDiamond, '2026-12-04T02:00:00Z', {
      history_base: { thread_id: rDiamond, end_ordinal_exclusive: 5 },
    }))
    await writeFile(dLate, metaLine(rDiamond, '2026-12-04T04:00:00Z', {
      history_base: { thread_id: rDiamond, end_ordinal_exclusive: 5 },
    }))
    const diamondViews = new Views(home, rDiamond, d0)
    await diamondViews.refresh(false)
    assert.equal(diamondViews.known.get(rDiamond)?.file, dLate)
    assert.deepEqual(diamondViews.known.get(rDiamond)?.prefixes, [{ file: d0, endOrdinalExclusive: 5 }])

    // 3. Revert before Turn 1 (no history_base, newer timestamp): updates file with prefixes === undefined.
    const rTurn0 = '019a0000-0000-7000-8000-000000000020'
    const uRev0 = '019a0000-0005-7000-8000-000000000021'
    const t0a = join(sessions, `rollout-2026-12-04T01-00-00-${rTurn0}.jsonl`)
    const t0b = join(sessions, `rollout-2026-12-04T02-00-00-${rTurn0}_${uRev0}.jsonl`)
    await writeFile(t0a, metaLine(rTurn0, '2026-12-04T01:00:00Z'))
    const turn0Views = new Views(home, rTurn0, t0a)
    await turn0Views.refresh(false)
    await writeFile(t0b, metaLine(rTurn0, '2026-12-04T02:00:00Z'))
    await turn0Views.refresh(false)
    assert.equal(turn0Views.known.get(rTurn0)?.file, t0b)
    assert.equal(turn0Views.known.get(rTurn0)?.prefixes, undefined)

    // 4. Child and guardian live rotation + vanished prefix pruning + ambiguity on unorderable/non-standard stems.
    const childId = '019a0000-0000-7000-8000-000000000030'
    const cU = '019a0000-0006-7000-8000-000000000031'
    const c0 = join(sessions, `rollout-2026-12-04T01-00-00-${childId}.jsonl`)
    const c1 = join(sessions, `rollout-2026-12-04T02-00-00-${childId}_${cU}.jsonl`)
    const gId = '019a0000-0000-7000-8000-000000000040'
    const gU = '019a0000-0007-7000-8000-000000000041'
    const g0 = join(sessions, `rollout-2026-12-04T01-00-00-${gId}.jsonl`)
    const g1 = join(sessions, `rollout-2026-12-04T02-00-00-${gId}_${gU}.jsonl`)
    const cAmb = '019a0000-0000-7000-8000-000000000050'
    await writeFile(c0, metaLine(childId, '2026-12-04T01:00:00Z', {
      source: { subagent: { thread_spawn: { parent_thread_id: root, agent_path: '/root/c' } } },
    }))
    await writeFile(g0, metaLine(gId, '2026-12-04T01:00:00Z', {
      source: { subagent: { other: 'guardian' } }, parent_thread_id: root,
    }))
    await writeFile(join(sessions, `rollout-a-${cAmb}_11111111-1111-1111-1111-111111111111.jsonl`), JSON.stringify({
      type: 'session_meta', payload: { id: cAmb, cwd: '/project', source: { subagent: { thread_spawn: { parent_thread_id: root, agent_path: '/root/amb' } } } },
    }) + '\n')
    await writeFile(join(sessions, `rollout-b-${cAmb}_22222222-2222-2222-2222-222222222222.jsonl`), JSON.stringify({
      type: 'session_meta', payload: { id: cAmb, cwd: '/project', source: { subagent: { thread_spawn: { parent_thread_id: root, agent_path: '/root/amb' } } } },
    }) + '\n')
    await views.refresh(false)
    assert.equal(views.known.get(childId)?.file, c0)
    assert.equal(views.guardians.get(gId)?.file, g0)
    assert.equal(views.known.has(cAmb), false, 'unorderable non-v7 continuations without timestamps or history_base are ambiguous')

    await writeFile(c1, metaLine(childId, '2026-12-04T02:00:00Z', {
      source: { subagent: { thread_spawn: { parent_thread_id: root, agent_path: '/root/c' } } },
      history_base: { thread_id: childId, end_ordinal_exclusive: 5 },
    }))
    await writeFile(g1, metaLine(gId, '2026-12-04T02:00:00Z', {
      source: { subagent: { other: 'guardian' } }, parent_thread_id: root,
      history_base: { thread_id: gId, end_ordinal_exclusive: 8 },
    }))
    await views.refresh(false)
    assert.equal(views.known.get(childId)?.file, c1)
    assert.deepEqual(views.known.get(childId)?.prefixes, [{ file: c0, endOrdinalExclusive: 5 }])
    assert.equal(views.guardians.get(gId)?.file, g1)
    assert.deepEqual(views.guardians.get(gId)?.prefixes, [{ file: g0, endOrdinalExclusive: 8 }])

    // Removing prefix C0 updates child prefixes cleanly without marking ambiguous.
    await rm(c0)
    await views.refresh(false)
    assert.equal(views.known.get(childId)?.file, c1)
    assert.equal(views.known.get(childId)?.prefixes, undefined)

    // 5. Multi-day cutoff: attaching directly on a continuation >= 2 UTC days newer recovers older-date
    //    history_base prefixes AND older children/guardians without decompressing older pruned archives,
    //    and preserves a compressed root base under refresh(false).
    const multiHome = join(home, 'multi-day')
    const prunedDay = join(multiHome, 'sessions', '2026', '11', '29')
    const oldDay = join(multiHome, 'sessions', '2026', '12', '01')
    const newDay = join(multiHome, 'sessions', '2026', '12', '04')
    await mkdir(prunedDay, { recursive: true })
    await mkdir(oldDay, { recursive: true })
    await mkdir(newDay, { recursive: true })
    const mRoot = '019a0000-0000-7000-8000-000000000060'
    const mU1 = '019a0000-0001-7000-8000-000000000061'
    const mChild = '019a0000-0000-7000-8000-000000000062'
    const mGuard = '019a0000-0000-7000-8000-000000000063'
    const m0 = join(oldDay, `rollout-2026-12-01T01-00-00-${mRoot}.jsonl`)
    const m0Zst = `${m0}.zst`
    const m1 = join(newDay, `rollout-2026-12-04T01-00-00-${mRoot}_${mU1}.jsonl`)
    const mChildFile = join(oldDay, `rollout-2026-12-01T01-05-00-${mChild}.jsonl`)
    const mGuardFile = join(oldDay, `rollout-2026-12-01T01-06-00-${mGuard}.jsonl`)
    const mUnrelated = join(oldDay, 'rollout-2026-12-01T00-00-00-unrelated.jsonl.zst')
    const mPruned = join(prunedDay, 'rollout-2026-11-29T00-00-00-pruned.jsonl.zst')
    const jsonl = (rows: unknown[]) => rows.map(r => JSON.stringify(r) + '\n').join('')
    const tc = (n: number) => ({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: n, cached_input_tokens: 0, output_tokens: 0, total_tokens: n },
          last_token_usage: { input_tokens: n, cached_input_tokens: 0, output_tokens: 0, total_tokens: n },
          model_context_window: 200000,
        },
      },
    })
    const m0Bytes = jsonl([
      { ordinal: 0, type: 'session_meta', timestamp: '2026-12-01T01:00:00Z', payload: { id: mRoot, cwd: '/project', timestamp: '2026-12-01T01:00:00Z', source: 'cli' } },
      { ordinal: 1, ...tc(1000) },
      { ordinal: 2, type: 'event_msg', payload: { type: 'item_completed', thread_id: mRoot, item: { type: 'SubAgentActivity', id: 'm-sa-1', kind: 'started' } } },
    ])
    await writeFile(m0, m0Bytes)
    await writeFile(m1, jsonl([
      { ordinal: 3, type: 'session_meta', timestamp: '2026-12-04T01:00:00Z', payload: { id: mRoot, cwd: '/project', timestamp: '2026-12-04T01:00:00Z', source: 'cli', history_base: { thread_id: mRoot, end_ordinal_exclusive: 3 } } },
    ]))
    await writeFile(mChildFile, jsonl([
      { ordinal: 0, type: 'session_meta', timestamp: '2026-12-01T01:05:00Z', payload: { id: mChild, cwd: '/project', timestamp: '2026-12-01T01:05:00Z', source: { subagent: { thread_spawn: { parent_thread_id: mRoot, agent_path: '/root/worker' } } } } },
      { ordinal: 1, ...tc(600) },
    ]))
    await writeFile(mGuardFile, jsonl([
      { ordinal: 0, type: 'session_meta', timestamp: '2026-12-01T01:06:00Z', payload: { id: mGuard, cwd: '/project', timestamp: '2026-12-01T01:06:00Z', source: { subagent: { other: 'guardian' } }, parent_thread_id: mRoot } },
      { ordinal: 1, ...tc(100) },
      { ordinal: 2, type: 'event_msg', payload: { type: 'item_completed', thread_id: mGuard, item: { type: 'CommandExecution', id: 'g-cmd-1', status: 'completed', exit_code: 0 } } },
    ]))
    await writeFile(mUnrelated, zlib.zstdCompressSync(Buffer.from(metaLine('unrelated', '2026-12-01T00:00:00Z'))))
    await writeFile(mPruned, zlib.zstdCompressSync(Buffer.from(metaLine('pruned', '2026-11-29T00:00:00Z'))))

    // Compare fresh (Views, RolloutReaderCache) pairs attached to the Dec 1 original vs Dec 4 continuation.
    for (const attach of [m0, m1]) {
      const callsBefore: number = decompressCalls
      const viewsPair = new Views(multiHome, mRoot, attach)
      const readersPair = new RolloutReaderCache(multiHome)
      const getPairReader = (v: View) => readersPair.get(v)
      await viewsPair.refresh(true)
      assert.equal(viewsPair.known.get(mRoot)?.file, m1)
      assert.deepEqual(viewsPair.known.get(mRoot)?.prefixes, [{ file: m0, endOrdinalExclusive: 3 }])
      assert.deepEqual(viewsPair.descendants(mRoot).map(v => v.thread), [mChild])
      assert.deepEqual(viewsPair.guardiansFor(mRoot).map(v => v.thread), [mGuard])
      assert.deepEqual(new Set(viewsPair.family().map(v => v.thread)), new Set([mRoot, mChild]))
      assert.equal(viewsPair.known.has('pruned'), false)
      assert.equal(decompressCalls, callsBefore + 1, 'expanded window inspects Dec 1 unrelated header once and prunes Nov 29')

      const rootReader = getPairReader(viewsPair.known.get(mRoot)!)
      await rootReader.poll(false)
      const extra = await foldDescendantCounts(viewsPair.descendants(mRoot), getPairReader, viewsPair.guardiansFor(mRoot))
      const baseCounts = rootReader.collector.snapshot()!.session.counts
      assert.equal(baseCounts.tokens + (extra?.tokens ?? 0), 1700)
      assert.equal(baseCounts.tools + (extra?.tools ?? 0), 0, 'guardian tool calls must not fold')
      assert.equal(baseCounts.agents + (extra?.agents ?? 0), 1)

      // Repeat refresh reuses Dec 1 headers without re-decompressing and preserves 1,700 tokens.
      const callsAfterFirst: number = decompressCalls
      await viewsPair.refresh(true)
      assert.equal(decompressCalls, callsAfterFirst, 'repeat refresh must reuse Dec 1 headers')
      const extra2 = await foldDescendantCounts(viewsPair.descendants(mRoot), getPairReader, viewsPair.guardiansFor(mRoot))
      assert.equal(rootReader.collector.snapshot()!.session.counts.tokens + (extra2?.tokens ?? 0), 1700)
    }

    const callsBeforeMulti = decompressCalls
    const multiPlainViews = new Views(multiHome, mRoot, m1)
    await multiPlainViews.refresh(true)
    assert.equal(multiPlainViews.known.get(mRoot)?.file, m1)
    assert.deepEqual(multiPlainViews.known.get(mRoot)?.prefixes, [{ file: m0, endOrdinalExclusive: 3 }])
    assert.equal(decompressCalls, callsBeforeMulti + 1, 'Dec 1 unrelated .jsonl.zst is inside expanded window while Nov 29 stays pruned')
    assert.equal(multiPlainViews.known.has('pruned'), false)

    // Compressed older prefix recovers across refresh(false) -> refresh(true) and follows .jsonl <-> .jsonl.zst transitions across steady-state ticks.
    await writeFile(m0Zst, zlib.zstdCompressSync(Buffer.from(m0Bytes)))
    await rm(m0)
    await multiPlainViews.refresh(true)
    assert.deepEqual(multiPlainViews.known.get(mRoot)?.prefixes, [{ file: m0Zst, endOrdinalExclusive: 3 }])
    await multiPlainViews.refresh(true)
    assert.deepEqual(multiPlainViews.known.get(mRoot)?.prefixes, [{ file: m0Zst, endOrdinalExclusive: 3 }],
      'steady-state refresh after .jsonl -> .jsonl.zst compression must retain older prefix')
    await writeFile(m0, m0Bytes)
    await rm(m0Zst)
    await multiPlainViews.refresh(false)
    assert.deepEqual(multiPlainViews.known.get(mRoot)?.prefixes, [{ file: m0, endOrdinalExclusive: 3 }],
      'reverse .jsonl.zst -> .jsonl transition restores plain older prefix')
    await writeFile(m0Zst, zlib.zstdCompressSync(Buffer.from(m0Bytes)))
    await rm(m0)
    const callsBeforeZstOff = decompressCalls
    const multiZstViews = new Views(multiHome, mRoot, m1)
    await multiZstViews.refresh(false)
    assert.deepEqual(multiZstViews.known.get(mRoot)?.prefixes, [{ file: m0Zst, endOrdinalExclusive: 3 }],
      'fresh refresh(false) must resolve older compressed root base')
    assert.equal(decompressCalls, callsBeforeZstOff + 1, 'refresh(false) decompresses only the root compressed base, not unrelated Dec 1 or Nov 29 archives')
    await multiZstViews.refresh(true)
    assert.deepEqual(multiZstViews.known.get(mRoot)?.prefixes, [{ file: m0Zst, endOrdinalExclusive: 3 }])
    assert.equal(decompressCalls, callsBeforeZstOff + 2, 'refresh(true) inspects Dec 1 unrelated header once and skips Nov 29')
    assert.equal(multiZstViews.known.has('pruned'), false)
    await multiZstViews.refresh(true)
    assert.deepEqual(multiZstViews.known.get(mRoot)?.prefixes, [{ file: m0Zst, endOrdinalExclusive: 3 }])
    assert.equal(decompressCalls, callsBeforeZstOff + 2)

    // Dated YYYY/MM/DD child compressed base: stays unresolved under refresh(false) while viewing root
    // (recording allowCompressed=false in checkedOlderChains) and resolves once that child is displayed.
    const datedChildHome = join(home, 'dated-child')
    const datedOldDay = join(datedChildHome, 'sessions', '2026', '12', '01')
    const datedNewDay = join(datedChildHome, 'sessions', '2026', '12', '04')
    await mkdir(datedOldDay, { recursive: true })
    await mkdir(datedNewDay, { recursive: true })
    const dRoot = '019a0000-0000-7000-8000-000000000070'
    const dChild = '019a0000-0000-7000-8000-000000000071'
    const dChildU = '019a0000-0001-7000-8000-000000000072'
    const dRootFile = join(datedNewDay, `rollout-2026-12-04T01-00-00-${dRoot}.jsonl`)
    const dChild0Zst = join(datedOldDay, `rollout-2026-12-01T01-00-00-${dChild}.jsonl.zst`)
    const dChild1 = join(datedNewDay, `rollout-2026-12-04T02-00-00-${dChild}_${dChildU}.jsonl`)
    const dUnrelatedZst = join(datedOldDay, 'rollout-2026-12-01T00-00-00-unrelated.jsonl.zst')
    await writeFile(dRootFile, metaLine(dRoot, '2026-12-04T01:00:00Z'))
    await writeFile(dChild0Zst, zlib.zstdCompressSync(Buffer.from(metaLine(dChild, '2026-12-01T01:00:00Z', {
      source: { subagent: { thread_spawn: { parent_thread_id: dRoot, agent_path: '/root/dated-child' } } },
    }))))
    await writeFile(dChild1, metaLine(dChild, '2026-12-04T02:00:00Z', {
      source: { subagent: { thread_spawn: { parent_thread_id: dRoot, agent_path: '/root/dated-child' } } },
      history_base: { thread_id: dChild, end_ordinal_exclusive: 2 },
    }))
    await writeFile(dUnrelatedZst, zlib.zstdCompressSync(Buffer.from(metaLine('dated-unrelated', '2026-12-01T00:00:00Z'))))
    const callsBeforeDatedChild = decompressCalls
    const datedChildViews = new Views(datedChildHome, dRoot, dRootFile)
    await datedChildViews.refresh(false)
    assert.equal(datedChildViews.hasUnresolvedHistory(dChild), true)
    assert.equal(datedChildViews.known.get(dChild)?.prefixes, undefined)
    assert.equal(decompressCalls, callsBeforeDatedChild, 'refresh(false) on root must not open older compressed child base')
    await datedChildViews.refresh(false, false, dChild)
    assert.equal(datedChildViews.hasUnresolvedHistory(dChild), false)
    assert.deepEqual(datedChildViews.known.get(dChild)?.prefixes, [{ file: dChild0Zst, endOrdinalExclusive: 2 }])
    assert.equal(decompressCalls, callsBeforeDatedChild + 1, 'selecting child must resolve its older compressed base via per-thread checkedOlderChains key')
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
    await rm(home, { recursive: true, force: true })
  }
})
