import { staleLine, staleParts } from '../../src/render/freshness.ts'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { FIVE_HOUR_MS, SEVEN_DAY_MS } from '../../src/core/limits.ts'
import type { Fragment, FragmentInput, Values } from '../../src/core/types.ts'
import { resolveLabels } from '../../src/i18n/index.ts'
import { en } from '../../src/i18n/en.ts'
import { DEFAULTS, resolveOptions, type Options } from '../../src/options.ts'
import { configErrorLine, DROP_ORDER, joinParts, ORDER, render, renderParts } from '../../src/render/index.ts'
import { stringWidth } from '../../src/render/width.ts'
import { limits } from '../../src/render/fragments/limits.ts'
import { initialSession } from '../../src/core/session.ts'
import { displaySession, shortModelName } from '../../src/render/session.ts'
import { initialVcs } from '../../src/core/vcs.ts'
import { makeTheme } from '../../src/theme/index.ts'

// The composer (DESIGN, "When the line is written", "Fragments", "Config").

function input(columns?: number, o: Partial<Options> = {}): FragmentInput {
  const v: Values = {
    core: { cwd: '/home/u/proj/x', home: '/home/u', columns, isWsl: false },
    session: initialSession(),
    limits: [],
    vcs: initialVcs(),
  }
  return { v, display: displaySession(v.session, shortModelName), o: { ...DEFAULTS, ...o }, l: en, t: makeTheme('graphite', true), now: 0 }
}

const text = (s: string): Fragment => () => s

describe('render', () => {
  test('VantageHUD order, each behind its option', () => {
    assert.deepEqual(ORDER.map(([option]) => option), [
      'folder', 'model', 'rateLimits', 'context', 'tokens', 'session', 'callCounts', 'repo', 'branch', 'status',
    ])
    assert.equal(render(input(), [['folder', text('a')], ['model', text('b')]]), 'a | b')
    assert.equal(render(input(undefined, { model: false }), [['folder', text('a')], ['model', text('b')]]), 'a')
  })

  test('a fragment that throws or returns null is left out, not the line', () => {
    const boom: Fragment = () => {
      throw new Error('x')
    }
    assert.equal(render(input(), [['folder', text('a')], ['model', boom], ['context', () => null], ['tokens', text('d')]]), 'a | d')
  })

  test('too narrow: whole fragments drop monotonically in DROP_ORDER while preserving display order; no width: nothing dropped', () => {
    assert.deepEqual(DROP_ORDER, [
      'repo', 'branch', 'session', 'callCounts', 'status', 'tokens', 'rateLimits', 'folder', 'context', 'model',
    ])
    assert.deepEqual([...DROP_ORDER].sort(), ORDER.map(([key]) => key).sort())

    // Small 3-fragment check: folder drops before context and model, and model is the last survivor.
    const small = [['folder', text('aaaa')], ['model', text('bbbb')], ['context', text('cccc')]] as const
    assert.equal(render(input(undefined), small), 'aaaa | bbbb | cccc')
    assert.equal(render(input(18), small), 'aaaa | bbbb | cccc')
    assert.equal(render(input(17), small), 'bbbb | cccc')
    assert.equal(render(input(11), small), 'bbbb | cccc')
    assert.equal(render(input(10), small), 'bbbb')
    assert.equal(render(input(2), small), 'bbbb')

    // Full 10-fragment step-down: every step drops the next key in DROP_ORDER without popping back earlier drops.
    const full = [
      ['folder', text('~/proj/VArgus')],
      ['model', text('opus:high')],
      ['rateLimits', text('5h:4% 7d:39%')],
      ['context', text('ctx:20%')],
      ['tokens', text('token:69.5k(99.4%, 48t/s)')],
      ['session', text('session:24m')],
      ['callCounts', text('T:73 A:2 S:1')],
      ['repo', text('repo:VArgus')],
      ['branch', text('branch:main')],
      ['status', text('+2 !3')],
    ] as const
    const byKey = new Map(full.map(([key, fn]) => [key, fn(input())!]))
    const expectedLine = (dropped: Set<string>) =>
      full.filter(([key]) => !dropped.has(key)).map(([key]) => byKey.get(key)!).join(' | ')

    const dropped = new Set<string>()
    let prev = expectedLine(dropped)
    // Live row uses full width (does not reserve 10 cols for stale).
    assert.equal(render(input(stringWidth(prev)), full), prev)

    for (const key of DROP_ORDER.slice(0, -1)) {
      const tooTightForPrev = stringWidth(prev) - 1
      dropped.add(key)
      const next = expectedLine(dropped)
      assert.equal(render(input(tooTightForPrev), full), next, `dropping ${key} at ${tooTightForPrev} cols`)
      // Exact width of the next state also fits without dropping further.
      assert.equal(render(input(stringWidth(next)), full), next, `fitting after dropping ${key}`)
      prev = next
    }
    assert.equal(prev, 'opus:high')
    assert.equal(render(input(1), full), 'opus:high')

    // Monotonicity: dropping wide `tokens` leaves spare room that could fit `repo` or `session`,
    // yet previously dropped lower-priority fragments never pop back in.
    const withTokens = expectedLine(new Set(['repo', 'branch', 'session', 'callCounts', 'status']))
    const withoutTokens = expectedLine(new Set(['repo', 'branch', 'session', 'callCounts', 'status', 'tokens']))
    const spareWidth = stringWidth(withTokens) - 1
    assert.ok(spareWidth >= stringWidth(withoutTokens) + stringWidth(' | repo:VArgus'))
    assert.equal(render(input(spareWidth), full), withoutTokens)

    // Styled ANSI + wide CJK/emoji: escape sequences count 0 and wide chars count 2 during DROP_ORDER fitting.
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')
    const styledInput = (cols: number) => {
      const f = input(cols)
      f.t = makeTheme('graphite', false)
      return f
    }
    const wide: typeof ORDER = [
      ['folder', ({ t }) => t.bold(t.paint('text', '~/项目🚀'))],
      ['model', ({ t }) => t.paint('label', 'opus')],
      ['repo', ({ t }) => t.paint('label', 'repo:') + t.paint('text', '仓库')],
      ['status', ({ t }) => t.paint('add', '+1')],
    ]
    // Widths: '~/项目🚀' (8) | 'opus' (4) | 'repo:仓库' (9) | '+1' (2) + 3 seps (9) = 32 cols
    assert.equal(stripAnsi(render(styledInput(32), wide)), '~/项目🚀 | opus | repo:仓库 | +1')
    // Dropping 1 column hides `repo` first (not `status`), matching NO_COLOR parity.
    assert.equal(stripAnsi(render(styledInput(31), wide)), '~/项目🚀 | opus | +1')
    assert.equal(render(input(31), wide), '~/项目🚀 | opus | +1')
    // Dropping below '~/项目🚀 | opus' (15) hides `folder` and keeps `model`.
    assert.equal(stripAnsi(render(styledInput(14), wide)), 'opus')
  })

  test('the stub-free fragments run: folder', () => {
    assert.equal(render(input(), [['folder', ORDER[0]![1]]]), '~/proj/x')
  })

  test('folder folds after home shortening only when it omits an ancestor and shortens the label', () => {
    function label(cwd: string, width = 24, home = '/home/u') {
      const f = input(undefined, { folderFoldThreshold: width })
      Object.assign(f.v.core, { cwd, home })
      return render(f, [ORDER[0]!])
    }
    assert.equal(label('/home/u/abcdefghijklmnopqrst/x'), '~/abcdefghijklmnopqrst/x')
    assert.equal(label('/home/u/work/company/platform/services/payments/api/'), '.../payments/api')
    assert.equal(label('/home/u/projects/payments/api'), '~/projects/payments/api')
    assert.equal(label('/home/u/projects/payments/api', 16), '.../payments/api')
    assert.equal(label('/work/company/enterprise-payments/api-server'), '.../enterprise-payments/api-server')
    assert.equal(label('/abcdefghijklmnop', 8), '/abcdefghijklmnop')
    assert.equal(label('/a/very-long-second-part', 8), '/a/very-long-second-part')
    assert.equal(label('///a///b///', 2), '///a///b///')
    assert.equal(label('/ab/b/c', 2), '/ab/b/c')
    assert.equal(label('/abc/b/c', 2), '.../b/c')
    assert.equal(label('C:\\', 1), 'C:\\')
    assert.equal(label('/var/work/company/platform/services/billing/api'), '.../billing/api')
    assert.equal(label('/work/company/services/payments/api-server'), '.../payments/api-server')
    assert.equal(label('C:\\Users\\u\\company\\platform\\payments\\api', 16, 'C:\\Users\\u'), '.../payments/api')
    assert.equal(label('c:/users/u/proj', 24, 'C:\\Users\\u'), '~/proj')
    assert.equal(label('c:/users/u/company/platform/payments/api', 16, 'C:\\Users\\u'), '.../payments/api')
    assert.equal(label('\\\\server\\shared\\platform\\payments\\api', 16), '.../payments/api')
    assert.equal(label('/a/long/directory/a\\b/api', 16), '.../a\\b/api')
    assert.equal(label('/work/company/abcdefghijklmnop/api', 16), '.../abcdefghijklmnop/api')
    assert.equal(label('/work/company/p/abcdefghijklmnop', 16), '.../p/abcdefghijklmnop')
    assert.equal(label('/home/u/abcdefghijklmnop', 16), '~/abcdefghijklmnop')
    assert.equal(label('/company/projects/界界界界界/api', 16), '.../界界界界界/api')
    assert.equal(label('/home/u/界界界界界/api', 11), '~/界界界界界/api')
    assert.equal(label('/home/u/work/界界界界界/api', 11), '.../界界界界界/api')
    assert.equal(label('/company/projects/p/' + 'e\u0301'.repeat(20), 8), '.../p/' + 'e\u0301'.repeat(20))
  })
})

describe('options and labels', () => {
  test('defaults as VantageHUD, theme auto; wrong types keep the default', () => {
    assert.deepEqual(resolveOptions({}), DEFAULTS)
    assert.deepEqual(resolveOptions({ effort: false, theme: 'codex-ink', folder: 'no' }), {
      ...DEFAULTS, effort: false, theme: 'codex-ink',
    })
    assert.equal(Object.hasOwn(resolveOptions({ spendLimit: true }), 'spendLimit'), false)
    assert.equal(resolveOptions({ folderFoldThreshold: 16 }).folderFoldThreshold, 16)
    for (const width of [0, -1, 16.5, Infinity, '16']) {
      assert.equal(resolveOptions({ folderFoldThreshold: width }).folderFoldThreshold, 24)
    }
    assert.equal(Object.hasOwn(resolveOptions({ workflowRuns: true }), 'workflowRuns'), false)
  })

  test('an unknown language tag, constructor included, falls back to English', () => {
    assert.equal(resolveLabels('en'), en)
    assert.equal(resolveLabels('constructor'), en)
    assert.equal(resolveLabels('xx'), en)
  })
})

test('quota windows retain labels, clamp percents, format reset times, and paint all API badges in alert', () => {
  const f = input()
  f.v.limits = [
    { label: 'account-a/5h', percent: 10, resetsAt: null },
    { label: 'account-b/5h', percent: 120, resetsAt: 3600000 },
    { label: 'provider/day\n', percent: 30, resetsAt: null },
    { label: 'expired', percent: 99, resetsAt: 0 },
  ]
  assert.equal(limits(f), 'account-a/5h:10% account-b/5h:100%(1h0m) provider/day?:30%')

  const styled = input()
  styled.t = makeTheme('graphite', false)
  styled.v.limits = ['rate_limited', 'auth', 'network']
  assert.equal(
    limits(styled),
    [
      styled.t.paint('alert', '[API 429]'),
      styled.t.paint('alert', '[API AUTH]'),
      styled.t.paint('alert', '[API ERR]'),
    ].join(' '),
  )
})

test('quota windows support remaining percent (alert <=20%) and elapsed time (omitted when duration unknown)', () => {
  const MIN = 60_000
  const base = makeTheme('graphite', true)
  const tagged = {
    ...base,
    paint: (c: Parameters<typeof base.paint>[0], text: string) => `<${typeof c === 'string' ? c : 'rgb'}>${text}`,
  }
  const make = (o: Partial<Options>, limitList: Values['limits'], styled = false): FragmentInput => {
    const f = input(undefined, o)
    f.v.limits = limitList
    if (styled) f.t = tagged
    return f
  }

  const windows: Values['limits'] = [
    { label: '5h', percent: 4, resetsAt: 277 * MIN, durationMs: FIVE_HOUR_MS },
    { label: '7d', percent: 39.4, resetsAt: ((5 * 24 + 6) * 60 + 30) * MIN, durationMs: SEVEN_DAY_MS },
    { label: '1mo', percent: 11, resetsAt: 12 * 24 * 60 * MIN },
  ]
  assert.equal(limits(make({}, windows)), '5h:4%(4h37m) 7d:39%(5d6h) 1mo:11%(12d0h)')
  assert.equal(limits(make({ rateLimitsPercent: 'remaining' }, windows)), '5h:96%(4h37m) 7d:61%(5d6h) 1mo:89%(12d0h)')
  assert.equal(limits(make({ rateLimitsTime: 'elapsed' }, windows)), '5h:4%(23m) 7d:39%(1d17h) 1mo:11%')
  assert.equal(
    limits(make({ rateLimitsPercent: 'remaining', rateLimitsTime: 'elapsed' }, windows)),
    '5h:96%(23m) 7d:61%(1d17h) 1mo:89%',
  )

  // Boundary rounding and alert parity: 79.4 -> 79% used / 21% remaining (calm); 79.5 -> 80% used / 20% remaining (alert).
  const edges: Values['limits'] = [
    { label: 'a', percent: -5, resetsAt: null },
    { label: 'b', percent: 79.4, resetsAt: null },
    { label: 'c', percent: 79.5, resetsAt: null },
    { label: 'd', percent: 120, resetsAt: null },
  ]
  assert.equal(
    limits(make({ rateLimitsPercent: 'used' }, edges, true)),
    '<label>a:<calm>0% <label>b:<calm>79% <label>c:<alert>80% <label>d:<alert>100%',
  )
  assert.equal(
    limits(make({ rateLimitsPercent: 'remaining' }, edges, true)),
    '<label>a:<calm>100% <label>b:<calm>21% <label>c:<alert>20% <label>d:<alert>0%',
  )

  // Elapsed boundaries: just started (0m), just before reset (4h59m), clock skew (> durationMs -> 0m),
  // expired (omitted), null resetsAt (no time), and invalid durations (omitted time).
  const elapsedEdges: Values['limits'] = [
    { label: 'start', percent: 0, resetsAt: FIVE_HOUR_MS - 20_000, durationMs: FIVE_HOUR_MS },
    { label: 'end', percent: 90, resetsAt: 20_000, durationMs: FIVE_HOUR_MS },
    { label: 'skew', percent: 1, resetsAt: FIVE_HOUR_MS + 2 * MIN, durationMs: FIVE_HOUR_MS },
    { label: 'expired', percent: 50, resetsAt: 0, durationMs: FIVE_HOUR_MS },
    { label: 'noReset', percent: 10, resetsAt: null, durationMs: FIVE_HOUR_MS },
    { label: 'zeroDur', percent: 10, resetsAt: 10 * MIN, durationMs: 0 },
    { label: 'negDur', percent: 10, resetsAt: 10 * MIN, durationMs: -MIN },
    { label: 'nanDur', percent: 10, resetsAt: 10 * MIN, durationMs: Number.NaN },
    { label: 'infDur', percent: 10, resetsAt: 10 * MIN, durationMs: Number.POSITIVE_INFINITY },
    'rate_limited',
  ]
  assert.equal(
    limits(make({ rateLimitsPercent: 'remaining', rateLimitsTime: 'elapsed' }, elapsedEdges)),
    'start:100%(0m) end:10%(4h59m) skew:99%(0m) noReset:90% zeroDur:90% negDur:90% nanDur:90% infDur:90% [API 429]',
  )

  // Non-finite percents are skipped; non-finite reset times (and subtraction overflow) keep the window without a time.
  const nonFinite: Values['limits'] = [
    { label: 'nanPct', percent: Number.NaN, resetsAt: 10 * MIN, durationMs: FIVE_HOUR_MS },
    { label: 'infPct', percent: Number.POSITIVE_INFINITY, resetsAt: 10 * MIN, durationMs: FIVE_HOUR_MS },
    { label: 'negInfPct', percent: Number.NEGATIVE_INFINITY, resetsAt: 10 * MIN, durationMs: FIVE_HOUR_MS },
    { label: 'nanReset', percent: 4, resetsAt: Number.NaN, durationMs: FIVE_HOUR_MS },
    { label: 'infReset', percent: 4, resetsAt: Number.POSITIVE_INFINITY, durationMs: FIVE_HOUR_MS },
    { label: 'negInfReset', percent: 4, resetsAt: Number.NEGATIVE_INFINITY, durationMs: FIVE_HOUR_MS },
  ]
  assert.equal(limits(make({ rateLimitsPercent: 'used', rateLimitsTime: 'countdown' }, nonFinite)), 'nanReset:4% infReset:4% negInfReset:4%')
  assert.equal(limits(make({ rateLimitsPercent: 'remaining', rateLimitsTime: 'elapsed' }, nonFinite)), 'nanReset:96% infReset:96% negInfReset:96%')
  assert.equal(limits(make({}, nonFinite.slice(0, 3))), null)
  for (const rateLimitsTime of ['countdown', 'elapsed'] as const) {
    const overflowDiff = make({ rateLimitsTime }, [{ label: '5h', percent: 4, resetsAt: 1e308, durationMs: FIVE_HOUR_MS }])
    overflowDiff.now = -1e308
    assert.equal(limits(overflowDiff), '5h:4%')
  }
})

test('stale rows style the separator and marker, fit complete readings, handle WSL and leave empty rows empty', () => {
  const row = 'sol | ctx:7% | token:3.2k'
  assert.equal(staleLine(row), row + ' | ⌛stale')
  assert.equal(staleLine(row, 22), 'sol | ctx:7% | ⌛stale')
  assert.equal(staleLine(row, 8), '⌛stale')
  assert.equal(staleLine(''), '')
  const t = makeTheme('graphite', false)
  const sep = t.paint('sep', ' | ')
  assert.equal(
    staleLine('sol' + sep + 'ctx:7%' + sep + 'token:3.2k', 22, { t }),
    'sol' + sep + 'ctx:7%' + sep + t.paint('label', '⌛stale'),
  )
  assert.equal(
    staleLine('sol' + sep + 'ctx:7%' + sep + 'token:3.2k', 8, { t }),
    t.paint('label', '⌛stale'),
  )
  assert.equal(
    staleLine('sol' + sep + 'ctx:7%' + sep + 'token:3.2k', 22, { t, isWsl: true }),
    'sol' + sep + 'ctx:7%' + sep + t.paint('label', '!:stale'),
  )
  assert.equal(staleLine(row, 8, { isWsl: true }), '!:stale')

  // Coloured trimming matches only rendered sep tokens, never literal ` | ` inside names.
  const folderPipe = input()
  folderPipe.t = t
  folderPipe.v.core.cwd = '/home/u/a | b'
  folderPipe.v.session.model = 'claude-opus-5-5'
  folderPipe.v.session.effort = 'high'
  folderPipe.display = displaySession(folderPipe.v.session, shortModelName)
  const folderRow = render(folderPipe)
  assert.equal(staleLine(folderRow, 15, { t }), t.paint('label', '⌛stale'))

  const repoPipe = input()
  repoPipe.t = t
  repoPipe.v.core.cwd = '/home/u/x'
  repoPipe.v.session.model = 'claude-opus-5-5'
  repoPipe.v.session.effort = 'high'
  repoPipe.display = displaySession(repoPipe.v.session, shortModelName)
  repoPipe.v.vcs = { ...initialVcs(), kind: 'git', repo: ' | foo', branch: 'main' }
  const repoRow = render(repoPipe)
  const expectedPrefix = render({ ...repoPipe, o: { ...DEFAULTS, repo: false, branch: false } })
  assert.equal(staleLine(repoRow, 43, { t }), expectedPrefix + sep + t.paint('label', '⌛stale'))

  const wtPipe = input()
  wtPipe.t = t
  wtPipe.v.core.cwd = '/home/u/x'
  wtPipe.v.session.model = 'claude-opus-5-5'
  wtPipe.v.session.effort = 'high'
  wtPipe.display = displaySession(wtPipe.v.session, shortModelName)
  wtPipe.v.vcs = { ...initialVcs(), kind: 'git', repo: 'R', branch: 'main', worktree: 'wt | 2' }
  const wtRow = render(wtPipe)
  const beforeBranch = render({ ...wtPipe, o: { ...DEFAULTS, branch: false } })
  assert.equal(staleLine(wtRow, 64, { t }), beforeBranch + sep + t.paint('label', '⌛stale'))

  // Idempotent on rows that already end with the stale marker (including narrower refits).
  assert.equal(staleLine(staleLine(row)), row + ' | ⌛stale')
  assert.equal(staleLine(staleLine(row), 22), 'sol | ctx:7% | ⌛stale')
  assert.equal(staleLine('⌛stale', 20), '⌛stale')
  assert.equal(staleLine(' | ⌛stale', 20), '⌛stale')
  const styledStale = staleLine('sol' + sep + 'ctx:7%' + sep + 'token:3.2k', 22, { t })
  assert.equal(staleLine(styledStale, 22, { t }), styledStale)
  assert.equal(staleLine(t.paint('label', '⌛stale'), 20, { t }), t.paint('label', '⌛stale'))
  const wslStale = staleLine('sol' + sep + 'ctx:7%' + sep + 'token:3.2k', 22, { t, isWsl: true })
  assert.equal(staleLine(wslStale, 22, { t, isWsl: true }), wslStale)
})

test('staleParts fits whole fragments under both coloured and NO_COLOR themes without splitting literal ` | `', () => {
  const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')
  const styled = makeTheme('graphite', false)
  const plain = makeTheme('graphite', true)

  assert.equal(staleParts([]), '')
  assert.equal(staleParts(['', '']), '')
  assert.equal(staleParts(['sol', 'ctx:7%', 'token:3.2k']), 'sol | ctx:7% | token:3.2k | ⌛stale')
  assert.equal(staleParts(['sol', 'ctx:7%', 'token:3.2k'], 22), 'sol | ctx:7% | ⌛stale')
  assert.equal(staleParts(['sol', 'ctx:7%', 'token:3.2k'], 8), '⌛stale')
  assert.equal(staleParts(['sol', 'ctx:7%', 'token:3.2k'], 8, { isWsl: true }), '!:stale')
  // A literal fragment equal to the stale marker is a reading, not stripped as a prior suffix.
  assert.equal(staleParts(['⌛stale'], 20), '⌛stale | ⌛stale')
  assert.equal(staleParts(['⌛stale'], 8), '⌛stale')

  const makeCaseInput = (theme: ReturnType<typeof makeTheme>, cwd: string, vcs: Partial<Values['vcs']>) => {
    const f = input()
    f.t = theme
    f.v.core.cwd = cwd
    f.v.session.model = 'claude-opus-5-5'
    f.v.session.effort = 'high'
    f.display = displaySession(f.v.session, shortModelName)
    f.v.vcs = { ...initialVcs(), ...vcs }
    return f
  }

  const cases = [
    ['folder', '/home/u/a | b', {}, 15, '⌛stale'],
    ['repo', '/home/u/x', { kind: 'git', repo: ' | foo', branch: 'main' }, 43, '~/x | opus:high | ctx:0% | ⌛stale'],
    ['worktree', '/home/u/x', { kind: 'git', repo: 'R', branch: 'main', worktree: 'alpha | beta_long_suffix' }, 67, '~/x | opus:high | ctx:0% | ⌛stale'],
    // Drops repo:R first so branch:main(wt:wt | 2) fits alongside ` | ⌛stale`.
    ['wt2', '/home/u/x', { kind: 'git', repo: 'R', branch: 'main', worktree: 'wt | 2' }, 64, '~/x | opus:high | ctx:0% | branch:main(wt:wt | 2) | ⌛stale'],
    // Drops repo then branch while keeping compact working-tree status.
    [
      'statusSurvivesRepoBranch',
      '/home/u/x',
      {
        kind: 'git',
        repo: 'my-repo',
        branch: 'feat/very-long-branch-name',
        counts: { conflicted: 0, staged: 1, modified: 2, untracked: 0, ahead: 0, behind: 0 },
      },
      48,
      '~/x | opus:high | ctx:0% | +1 !2 | ⌛stale',
    ],
  ] as const

  for (const [name, cwd, vcs, cols, expectedPlain] of cases) {
    const styledParts = renderParts(makeCaseInput(styled, cwd, vcs))
    const plainParts = renderParts(makeCaseInput(plain, cwd, vcs))
    assert.equal(stripAnsi(joinParts(styledParts, styled)), joinParts(plainParts, plain), `${name} healthy parity`)
    const styledStale = staleParts(styledParts, cols, { t: styled })
    const plainStale = staleParts(plainParts, cols, { t: plain })
    assert.equal(plainStale, expectedPlain, `${name} NO_COLOR stale`)
    assert.equal(stripAnsi(styledStale), plainStale, `${name} styled/NO_COLOR stale parity`)

    const styledWsl = staleParts(styledParts, cols, { t: styled, isWsl: true })
    const plainWsl = staleParts(plainParts, cols, { t: plain, isWsl: true })
    assert.equal(plainWsl, expectedPlain.replace('⌛stale', '!:stale'), `${name} NO_COLOR WSL stale`)
    assert.equal(stripAnsi(styledWsl), plainWsl, `${name} styled/NO_COLOR WSL stale parity`)
  }
})

test('configErrorLine unwraps cause, cleans control characters, styles in alert, respects NO_COLOR, and fits columns', () => {
  const styled = makeTheme('graphite', false)
  const plain = makeTheme('graphite', true)
  const cause = new SyntaxError('Expected\nproperty\x1b[31m\tname')
  const wrapped = new Error('Expected a VArgus JSON options object in /abs/path/vargus.jsonc. ' + cause.message, { cause })

  const fullPlain = configErrorLine(wrapped, { t: plain })
  assert.equal(fullPlain, '[CONFIG ERR] vargus.jsonc: Expected property?[31m name')
  assert.equal(configErrorLine(wrapped, { t: styled }), styled.paint('alert', fullPlain))

  assert.equal(configErrorLine(wrapped, { t: plain, columns: 0 }), '')
  assert.equal(configErrorLine(wrapped, { t: plain, columns: 8 }), '[CONF...')
  assert.equal(configErrorLine(wrapped, { t: plain, columns: 12 }), '[CONFIG ERR]')
  assert.equal(configErrorLine(wrapped, { t: plain, columns: 15 }), '[CONFIG ERR]')
  assert.equal(configErrorLine(wrapped, { t: plain, columns: 25 }), '[CONFIG ERR] vargus.js...')
  assert.equal(configErrorLine(wrapped, { t: plain, columns: 3 }), '[CO')
})
