# VArgus maintenance

## Test process cleanup

These rules apply to every agent and subagent, test suite and throwaway probe, regardless of host CLI.

- Before launching a test, inspect its harness for these safeguards. If it lacks them, fix it or
  use an invocation-scoped runner that supplies them before running it.
- Use isolated test homes and tmux sockets. Record temporary paths and process handles, PIDs and
  start times; keep long commands in managed tool sessions and collect their exit status.
- In disposable Codex homes, use direct stdio app-server or `--no-daemon` unless managed-daemon
  behaviour is under test. Before starting a required daemon, set
  `app-server-daemon/settings.json` to `{"updater":{"autoUpdateEnabled":false}}`, merging into
  existing settings. Leave updates enabled only for updater tests;
  `check_for_update_on_startup = false` does not disable the daemon updater.
- Clean up in `finally`, including after failures: stop test-owned TUIs, tmux servers, daemons,
  helpers and providers. A successful daemon stop is not proof that `pid-update-loop` exited.
  Revalidate executable path, arguments, PID and start time against the recorded test home
  before signalling a remaining process. Never use broad `pkill -f` or stop normal user sessions.
- For tests that start background servers, daemons, or TUIs (`tmux`/`psmux`, Codex app-server,
  live TUIs), verify exit in a process namespace that can see the spawned processes, with a
  positive control. Wait for confirmed exit before deleting any test home; deleted executables
  can remain in use. If an owned process survives a bounded wait or visibility is insufficient,
  fail the cleanup check, retain its home and report the remaining process or verification gap
  before handing off.
- Short-lived synchronous CLI runners (such as `tests/run-claude.mts`) need a timeout, a
  process-tree stop on timeout or `SIGINT`/`SIGTERM` (`kill(-pid)` on POSIX,
  `taskkill /T /F` on Windows), and a bounded wait for confirmed child close.
  Propagate stop and wait failures without losing the original command error.
  Clean up the temporary directory in `finally`, but retain and report its path
  when tree stop fails, child exit is unconfirmed, or removal fails.

## Releases

Same release structure as VantageHUD, gated by CI before tagging:

1. **Pre-release CI gate**: Ensure all commits going into the release have already
   passed [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) on all three OSes
   (`ubuntu-latest`, `macos-latest`, `windows-latest`) — either push them to `main` first,
   or push to a branch and run `gh workflow run ci.yml --ref <branch>`. An OS-only failure
   found after the release commit puts fix commits between the release commit and the tag.
2. **Local host checks**: Run `npm test` (live tmux + Codex E2E) and `npm run test:claude`
   locally where host CLIs are installed (CI runs offline `npm run test:local` only).
3. **Version bump and changelog**: Bump `.claude-plugin/plugin.json` and `package.json`,
   keeping the top-level and root-package (`packages[""]`) versions in `package-lock.json`
   in sync. Compare `git log --oneline "$(git describe --tags --abbrev=0)"..HEAD` against
   `CHANGELOG.md`, add a dated `## [x.y.z] - YYYY-MM-DD` section below `## [Unreleased]`
   (Keep a Changelog: Added / Changed / Fixed / Removed; keep the `## [Unreleased]` heading
   even when empty, and update the compare links at the bottom). Review the diff and draft
   release notes, then commit as `chore(release): x.y.z`.
4. **Release-commit CI gate, then tag**: Push `main` (only on the maintainer's word) and
   wait until `ci.yml` passes on the release commit across all three OSes; only then create
   and push the annotated tag `vX.Y.Z` (`git tag -a vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`).
   Tagging while CI runs can land a public tag on a failing commit, and moving a published
   tag rewrites what others already fetched.
5. **GitHub release**: Publish with
   `gh release create vX.Y.Z --title vX.Y.Z --notes-file notes.md --latest --verify-tag`
   (use `--prerelease` instead of `--latest` for pre-releases). Notes style: one lead
   sentence, a `##` section per headline change with its measured numbers, an `## Also`
   list, an `## Upgrading` section when there are migration steps, then `---` and
   `**Full changelog**: <compare link>` (see VantageHUD's GitHub releases).

## Development checks

- Run `npm ci` for development tools. `npm run test:local` type-checks the
  Node source and runs the shared renderer, mocked output, local host, and
  Node-side Claude (`claude-setup`, `shared-config`, `manifest`) tests with Node
  and Git. Scoped scripts run a single host or tier: `test:shared`,
  `test:outputs`, `test:antigravity`, `test:omo`, `test:codex`, and
  `test:claude:node`.
- `npm test` adds live multiplexer (`test:tmux`, real tmux/psmux) and live Codex
  engine/TUI (`test:codex:e2e`) checks under `tests/outputs/tmux/` and
  `tests/codex/e2e/`.
- For Claude development, start `claude --plugin-dir .` interactively from the repository
  root on a fresh checkout or after upgrading Claude Code. Let Claude load the plugin and
  write its TypeScript declarations to `.claude-plugin/types/`, then exit the session.
  Run `npm run test:claude` for type-checking, staged plugin validation, engine tests,
  the reader shell check, and the staged `manifest.test.mts` check (`manifest.test.mts`
  also runs in `test:local` and `test:claude:node`). On Windows the reader shell check
  uses Git for Windows.
  If the runner reports a retained temporary directory after a cleanup failure, confirm fixture
  processes have exited before removing it.
  See [test and verification details](../DESIGN.md#tests).

## Add a host

Use [Antigravity's stdin command](../src/cli/antigravity.ts) as a starting point for
a command-based host, or [OmO's native registration](../src/hosts/omo/register.ts)
for an in-process extension.

- Add one adapter under `src/hosts/<host>` for readings and host lifecycle.
  For quotas, supply windows in display order using the [shared quota types](../src/core/limits.ts).
- Wire it to the shared renderer and output at a CLI or native entry point.
  Register any native entry's output import explicitly in the boundary test.
- Add a `.test.mts` file under `tests/<host>/` that exercises the entry with a
  representative payload or session. Run `npm run test:local`.
- Add a host setup guide covering verification and removal, and link it from
  [README.md](../README.md#choose-your-setup). Cover any shared checkout or launcher
  it uses. Keep user installs source-only.
