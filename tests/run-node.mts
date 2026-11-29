import { readdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { sep } from 'node:path'

const testDir = 'tests'
const isCodexE2e = (name: string): boolean => name.startsWith('codex/e2e/')
const isLiveTmux = (name: string): boolean =>
  name === 'outputs/tmux/tmux.test.mts' || name === 'outputs/tmux/psmux-windows.test.mts'
const isNative = (name: string): boolean => isCodexE2e(name) || isLiveTmux(name)
// These rigs use POSIX executable shims, Unix signals/procfs, or real tmux.
const isPosixOnly = (name: string): boolean =>
  name === 'codex/hooks.test.mts' ||
  name === 'outputs/tmux/tmux.test.mts' ||
  (isCodexE2e(name) && name !== 'codex/e2e/windows-codex.test.mts')

const usage = 'Usage: node tests/run-node.mts [--local | --native] [--serial] [--list] [scope...]'

let localOnly = false
let nativeOnly = false
let forceSerial = false
let listOnly = false
const scopes: string[] = []

for (const arg of process.argv.slice(2)) {
  if (arg === '--local') localOnly = true
  else if (arg === '--native') nativeOnly = true
  else if (arg === '--serial') forceSerial = true
  else if (arg === '--list') listOnly = true
  else if (arg.startsWith('-')) {
    console.error(`Unknown flag: ${arg}\n${usage}`)
    process.exit(1)
  } else {
    scopes.push(arg.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^tests\//, '').replace(/\/+$/, ''))
  }
}

if (localOnly && nativeOnly) {
  console.error(`Cannot combine --local and --native\n${usage}`)
  process.exit(1)
}

const allFiles = readdirSync(testDir, { recursive: true, encoding: 'utf8' })
  .filter(name => name.endsWith('.test.mts'))
  .map(name => name.split(sep).join('/'))
  .sort()

for (const scope of scopes) {
  if (!allFiles.some(name => name === scope || name.startsWith(scope + '/'))) {
    console.error(`No test files matched scope: ${scope}`)
    process.exit(1)
  }
}

let files = scopes.length
  ? allFiles.filter(name => scopes.some(scope => name === scope || name.startsWith(scope + '/')))
  : allFiles

if (localOnly) files = files.filter(name => !isNative(name))
else if (nativeOnly) files = files.filter(isNative)

if (process.platform === 'win32') {
  const excluded = files.filter(isPosixOnly)
  if (excluded.length) {
    console.log('POSIX-specific rigs excluded on Windows:', excluded.join(', '))
  }
  files = files.filter(name => !isPosixOnly(name))
}

if (files.length === 0) {
  console.log('No test files to run after filtering.')
  process.exit(0)
}

const serial = forceSerial || files.some(isNative)

if (listOnly) {
  console.log(`mode: ${serial ? 'serial' : 'parallel'} (${files.length} files)`)
  for (const name of files) console.log(`${testDir}/${name}`)
  process.exit(0)
}

const args = ['--test', ...(serial ? ['--test-concurrency=1'] : []), ...files.map(name => `${testDir}/${name}`)]
const child = spawn(process.execPath, args, { stdio: 'inherit', windowsHide: true })
child.on('error', error => { console.error(error); process.exitCode = 1 })
child.on('exit', code => { process.exitCode = code ?? 1 })
