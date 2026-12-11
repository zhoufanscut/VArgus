import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Reads relative to process.cwd() so both repo-root runs (test:local) and
// staged runs from tests/run-claude.mts (with cwd set to the staged checkout)
// check the active manifest and source files.

type Manifest = {
  userConfig: Record<string, { default: unknown; options?: unknown[] }> & {
    rateLimitsPercent: { default: unknown; options: string[] }
    rateLimitsTime: { default: unknown; options: string[] }
    theme: { default: unknown; options: string[] }
  }
}

function readManifest(): Manifest {
  return JSON.parse(readFileSync('.claude-plugin/plugin.json', 'utf8')) as Manifest
}

test('plugin.json userConfig defaults match src/options.ts DEFAULTS', () => {
  const manifest = readManifest()
  const src = readFileSync('src/options.ts', 'utf8').replace(/\r\n/g, '\n')
  const open = 'export const DEFAULTS = {\n'
  const start = src.indexOf(open)
  assert.notEqual(start, -1, 'DEFAULTS block not found in src/options.ts')
  const end = src.indexOf('}', start)
  const block = src.slice(start + open.length, end)
  const line = /^\s+(\w+): (true|false|\d+|'[^']*'),$/
  const unread = block.split('\n').filter(l => l.trim() !== '' && !line.test(l))
  assert.deepEqual(unread, [], `options.ts DEFAULTS lines this test cannot read: ${JSON.stringify(unread)}`)
  const defaults = Object.fromEntries(
    [...block.matchAll(new RegExp(line.source, 'gm'))].map(([, k, v]) => [
      k!,
      v === 'true' ? true : v === 'false' ? false : /^\d+$/.test(v!) ? Number(v) : v!.slice(1, -1),
    ]),
  )
  const config = Object.fromEntries(Object.entries(manifest.userConfig).map(([k, f]) => [k, f.default]))
  assert.ok(Object.keys(defaults).length >= 10, `expected >= 10 options, got ${Object.keys(defaults).length}`)
  assert.deepEqual(config, defaults)
  assert.equal(JSON.stringify(config), JSON.stringify(defaults), 'option key order in plugin.json must match options.ts')
})

test('plugin.json picker options match src/options.ts and src/theme/palettes.ts', () => {
  const manifest = readManifest()
  const palettes = readFileSync('src/theme/palettes.ts', 'utf8').replace(/\r\n/g, '\n')
  const names = [...palettes.matchAll(/^  (?:'([a-z0-9-]+)'|(\w+)): \{$/gm)].map(m => m[1] ?? m[2]!)
  const picker = manifest.userConfig.theme.options
  assert.ok(names.length >= 5, `expected >= 5 palettes, got ${names.length}`)
  assert.deepEqual(picker, ['auto', ...names])
  const optionsSrc = readFileSync('src/options.ts', 'utf8').replace(/\r\n/g, '\n')
  const readConstList = (constName: string): string[] => {
    const match = optionsSrc.match(new RegExp(`export const ${constName} = \\[([^\\]]+)\\] as const`))
    assert.ok(match, `${constName} not found in src/options.ts`)
    return [...match[1]!.matchAll(/'([^']+)'/g)].map(m => m[1]!)
  }
  assert.deepEqual(manifest.userConfig.rateLimitsPercent.options, readConstList('RATE_LIMITS_PERCENT_VALUES'))
  assert.deepEqual(manifest.userConfig.rateLimitsTime.options, readConstList('RATE_LIMITS_TIME_VALUES'))
})
