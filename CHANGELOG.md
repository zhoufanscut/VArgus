# Changelog

Notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Shared `rateLimitsPercent` (`"used"` or `"remaining"`, default `"used"`) and
  `rateLimitsTime` (`"countdown"` or `"elapsed"`, default `"countdown"`)
  display options across Claude Code (including `/config` picker sync and
  validation denials), OmO Native, Antigravity CLI, Codex CLI, and `vargus doctor`.
  `"remaining"` shows `100 - used` with `alert` at `≤ 20%` (mirroring `≥ 80%`
  used); `"elapsed"` shows elapsed time within windows with a known fixed
  duration (`durationMs`) and omits the parenthetical time for variable or
  unknown-length windows (such as Kimi `1mo`, Codex `1st`/`2nd`, and custom
  windows).

### Fixed

- Guarded quota window collection and rendering against non-finite percentages
  and reset times (`NaN`, `±Infinity`, and multiplication/subtraction
  overflows): `src/render/fragments/limits.ts` skips non-finite-percentage
  windows and omits parenthetical times when `resetsAt` or `resetsAt - now`
  is non-finite, `CodexCollector.window` drops non-finite `usedPercent` and
  normalizes non-finite `resetsAt` to `null`, and Claude's
  `claudeQuotaReadings` drops non-finite engine `five_hour` readings before
  checking Kimi `api.fiveHour` fallback.

## [1.1.1] - 2026-12-05

### Changed

- Folded Antigravity CLI `swarm` `action: "add"` worker transcripts
  (single-worker `conversation_id`/`workspace` and multi-worker
  `conversation_ids`/`workspaces`) recursively under `includeSubagents: true`,
  bumping the Antigravity transcript cache to v7 so cached logs replay cleanly
  while keeping `run_workflow` child transcripts excluded.
- Folded Codex CLI `guardian` review subagent tokens (`source.subagent.other === "guardian"`)
  into parent and subagent subtrees under `includeSubagents: true` when `tokens`
  is enabled, without adding `guardian` views to navigation/footer selection or
  folding their tool, agent, or skill counts (and skipping guardian polling when
  `tokens` is `false`).
- Included prompt cache-write tokens (`cache_creation_input_tokens` in Claude Code
  and `cacheWrite` in OmO Native, across both main sessions and subagents) in
  `token:` while keeping cache reads excluded.
- Raised the token alert from `4.00M` to `8.00M` (`7,995,000` tokens) by
  default, and from `1.00M` to `2.00M` (`1,995,000` tokens) with
  `includeSubagents: false`.

### Fixed

- Awaited async `SessionManager` reads (`reduceHistory` and `getEntry`) in OmO
  Native for OmO 5.1.92+ / Senpi 2026.11.29-2+ while keeping legacy synchronous
  hosts compatible, serialized and coalesced concurrent `update()` calls,
  guarded suspended lifecycle and command awaits against stale or disposed
  sessions (`SessionDisposedError`, `StaleExtensionContextError`), and handled
  fire-and-forget collector refresh rejections.
- Hardened Antigravity CLI transcript parsing against `PLANNER_RESPONSE`
  (`status: "ERROR"`) and `ERROR_MESSAGE` steps: kept billed tokens on errored
  planner attempts while ignoring discarded `tool_calls` and preserving prior
  `t/s` and skill deduplication, left `pendingTools` and subagent/`swarm`
  `add` batch state intact across `ERROR_MESSAGE` steps, and bumped the
  Antigravity transcript cache to v6 (subsequently bumped to v7 for `swarm`
  folding) so cached logs replay cleanly.
- Included Claude Code `session.compact` summarizer usage (`SessionCompacted.usage`:
  uncached input, cache writes, and output, excluding cache reads) in main and
  subagent `token:` totals (including `precompute` and subagent compactions)
  while preserving main-only reset rules.
- Preserved Codex CLI history, cumulative tokens, start time, and call/skill
  counts across live rollout stem rotations (`-<threadId>_<uuid>.jsonl`, such as
  after reverting a turn) by tracking continuation chains and replaying `history_base`
  prefix segments in `Views`, `RolloutReader`, `RolloutReaderCache`, and
  `findRollout`; follow-up fixes also preserve the displayed root or selected
  child's compressed `.jsonl.zst` `history_base` chain when `includeSubagents` is
  `false` (keeping unrelated compressed children unopened), expand `Views.refresh`
  date discovery to one day before the earliest retained root segment so
  reopening a rotated continuation on a later UTC day recovers earlier-day
  children and `guardian` reviews while keeping older unrelated archives pruned,
  evict out-of-window and vanished non-root views in `Views.refresh` while
  retaining stale-grace identity for the displayed child, keep verified
  in-window children selectable if compressed while another view is displayed
  under `includeSubagents: false`, narrow the family date window and evict
  out-of-window descendants after a full revert before Turn 1, and resolve
  compressed `.jsonl.zst` pending footer targets (and their compressed ancestors)
  during `restore` mode without opening unrelated archives.
- Recovered missing Codex CLI context-compaction tokens by reading cumulative
  `token_usage_record.payload.thread_token_usage` alongside
  `token_count.info.total_token_usage` when `token_count` omits compaction
  tokens.
- Recognized Codex CLI `0.174.0` column-0 bordered (`─`) composers, numbered
  `/btw` side-chat hints (`Side N/M from main|parent thread ... Agent`), and
  post-`/btw` `^/ for side` draft hints in `views.ts` while gating non-empty,
  non-draft `› ` prompts on a live bold un-dimmed un-reversed arrow, keeping
  hook activation, crowded/cleared subagent selection, and draft holding active
  across `0.174.0` and `<= 0.173.0`.
- Fixed Windows Antigravity `swarm` `action: "add"` extraction test failure by
  using `pathToFileURL()` for `workspaceUris` instead of a POSIX-only `file:///tmp/...` URI.

## [1.1.0] - 2026-12-03

### Added

- Fixed-priority narrow-row fragment hiding (`DROP_ORDER`: `repo`, `branch`,
  `session`, `callCounts`, `status`, `tokens`, `rateLimits`, `folder`,
  `context`, `model`) across all four hosts, keeping remaining fragments in
  their left-to-right display order and retaining at least the highest-priority
  fragment on live rows. Stale rows trim in the same priority order, backed by
  an Antigravity v3 row cache (`{ version: 3, parts: RenderedPart[] }`) with
  legacy v2 and v1 fallbacks.
- Multi-session Windows `psmux` isolation for Codex CLI via `--session SESSION`
  and `--pane [SESSION:]%ID` across `!vargus on|off|status|reload` and startup
  hooks, scoping control/footer state keys and every `psmux` command per
  session while migrating pre-session Windows records, `.reload` files, footer
  backups, and `.off` markers automatically.
- Multi-provider model-family shortening and speed-suffix extraction in Claude
  Code (shared with OmO Native): strips trailing `[1m]` context suffixes,
  extracts `-fast`, `-ultrafast`, `-highspeed`, and Venice `kimi-k3-fast-api`
  into `(fast)` / `(ultrafast)` badges, shortens recognized gateway and Bedrock
  model families (and foundation-model ARNs while mapping opaque `arn:`
  inference profiles to their AWS service without inferring a speed marker),
  and preserves unrecognized IDs whole instead of truncating to the first word.

### Changed

- Enabled default `NODE_COMPILE_CACHE` under `TMPDIR`/`TEMP` in `bin/vargus`
  and `bin/vargus.cmd` (preserving explicit overrides) to cut CLI cold-start
  latency.
- Replaced Windows `psmux` `run-shell -b` (`pwsh.exe` → `node.exe`
  `select-rows.mjs`) window-switch hooks with synchronous in-server
  `if-shell -F` hooks gated on `@vargus_native_*` markers (zero subprocesses on
  window switches, retaining `selectNativeRows()` for pre-upgrade sessions),
  batched Windows `psmux` polling and setup/restore/`clearOwner` writes, paced
  per-window `show-options -w` checks to 10 s, added `TmuxOutput.reconcile()`
  for unhooked window routes, and kept inactive Windows Codex pane headers
  intact without renewing freshness deadlines.
- Unified 500 ms steady-state polling and 3 s unchanged-update skipping
  (`IDLE_RENEW_MS`) across POSIX and Windows Codex workers, exposed
  `#{window_width}` in POSIX `PaneInput.snapshot()` (and single-pane
  `layout.cols` on Windows), and batched POSIX `attach()`, `update()`
  `list-clients`, multi-client `refresh-client`, and cross-platform
  `clearOwner()` calls.
- Reduced host collection overhead across all four hosts: paced Codex worker
  `Views.refresh` calls to 3 s with `YYYY/MM/DD` date-directory pruning in
  `on` mode, `stat`-before-open rollout polling, and newline-gated
  `readFirstRolloutLine`;
  switched Codex (plain and `.jsonl.zst`), OmO child, and Antigravity
  transcript readers to single-pass newline-gated chunk buffering (eliminating
  quadratic partial-line carry); deferred OmO VCS refreshes on read-only `read`
  and `grep` tool completions to the 5 s poll and skipped redundant redraws;
  overlapped Antigravity row-cache reads and parallelized post-transcript
  subagent (concurrency 4), rate, and VCS reads; ran Claude `readGit` and
  `readSvn` probes concurrently; and hoisted `svnBucket()` regexes.
- Hardened `.github/workflows/ci.yml` (`pull_request` scoped to `main`,
  `workflow_dispatch`, read-only `permissions`, `concurrency` cancellation, and
  15-minute job timeout), added the 5-step CI-before-tag release checklist in
  `docs/maintenance.md`, added Windows CIM fixture process cleanup in
  `tests/native-fixture.mts`, and updated `DESIGN.md` with 2026-12-02/03
  Windows benchmarks and the Linux `agy` 1.5.23 wide-character redraw probe.

### Fixed

- Fixed `vargus tmux-reset` on Windows `psmux` by resolving the canonical
  `#{socket_path}|#{session_id}` via `tmux display-message -p` instead of using
  `$env:TMUX`'s synthetic path.
- Recognized `--session` in Codex `install`/`remove` hook detection and
  `vargus doctor`.
- Kept Codex readings visible in Shell mode (`! `) when subagents are present
  (`Main [default] · Shell mode` with a confirmed `! ` composer), and added a
  token-scoped `.stop` file for graceful Windows Codex worker shutdown (with
  PID/token re-verification before `SIGKILL` escalation and abandoned-row
  cleanup on startup failure).
- Isolated POSIX batched `list-clients` output with a per-call random prefix
  (preventing `after-set-option` hook collisions), scoped POSIX `attach()`
  pane-local option snapshots to the 5 `@vargus_*` options via `-p -q`
  (avoiding `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` on large unrelated options),
  and rolled back post-layout POSIX `attach()` failures while reconciling
  active window height when another owner remains.
- Deferred Windows `psmux` `@vargus_native_height` removal until after `status`
  restoration so interrupted `detach()` calls stay retryable, guarded empty
  `show-options -v status` reads on hidden bars, gated `@vargus_applied_header`
  cleanup on `hookToken` for pre-upgrade state files, and split `list-panes` /
  Windows hook listings on `/\r?\n/`.
- Unified Antigravity `terminal_width` parsing (`parseTerminalWidth`) across
  normal, `configError`, and stale fallback paths, and normalized
  `customSkillRoots`, `resolveSkillRoots`, and `.agents/skills.json` paths
  across Windows, POSIX, UNC, and drive/POSIX roots.
- Matched Windows drive home prefixes (`^[A-Za-z]:`) case-insensitively across
  `/` and `\` in `shortenHome()`, raised Windows `windowsQuery` CIM timeout to
  30,000 ms for cold PowerShell startup under load, hardened Windows
  `codexRead` subprocess cleanup and offline rollout test `PATH` isolation, and
  resolved `tmpdir()` realpaths in POSIX setup/rollout/launcher tests for
  macOS.

## [1.0.0] - 2026-11-29

VArgus 1.0.0 stabilizes the user-facing CLI, `vargus.jsonc` configuration,
colour themes, and cross-host visual grammar across Claude Code, OmO Native,
Antigravity CLI, and Codex CLI. Host adapters continue tracking upstream host
builds, including Claude's early-access mod API and version-sensitive Codex
TUI/rollout formats.

### Added

- Live `vargus.jsonc` hot-reload across all four hosts: 1-second raw-content
  polling in Claude Code, Codex CLI, and OmO Native, and per-invocation reads in
  Antigravity CLI, while preserving explicit override layers (`--config` and
  `--theme`, OmO `/vargus config`, and Claude locked settings and `/config`
  picker edits).
- Partial or full `customTheme` overrides in `vargus.jsonc` (with optional
  `"polarity": "dark" | "light"` and per-token `#rrggbb` fallback to base
  `"theme"`), previewable via `vargus themes` and `vargus themes custom`, plus
  width-fitted `[CONFIG ERR] vargus.jsonc: <reason>` status-line error tips with
  automatic recovery on fix or deletion.
- `vargus link|unlink [--dir BIN_DIR]` PATH launcher management (atomic POSIX
  symlinks and Windows `@echo off` forwarding `vargus.cmd`, refusing unrelated
  commands and other checkouts on `unlink`).
- Read-only `vargus doctor [--json]` reporting VArgus version, Node
  (`>=24.12.0`), `vargus.jsonc` syntax errors and semantic warnings (unknown or
  retired options, unknown themes, invalid types or thresholds, and malformed
  `customTheme` entries), PATH launcher state, and setup health across all four
  hosts.
- Symmetric `vargus remove antigravity` and `vargus remove claude`, plus
  `<CODEX_HOME>/vargus/autostart` cleanup on `vargus remove codex`.
- `vargus agent-guide` for LLM-assisted setup, `vargus --version` / `-V`, `-h`
  help alias across subcommands, and per-host `vargus install|remove <host> --help`.
- Scoped per-host and tier npm test scripts (`test:shared`, `test:outputs`,
  `test:tmux`, `test:antigravity`, `test:omo`, `test:codex`, `test:codex:e2e`,
  `test:claude:node`) and cross-platform GitHub Actions CI
  (`.github/workflows/ci.yml`) running `npm run test:local` on Linux, macOS,
  and Windows.

### Changed

- Streamlined top-level `vargus --help` and added host-scoped guidance when
  Codex-only `on|off|status|reload` run outside Codex.
- Updated host installers: Antigravity follows absolute
  `ANTIGRAVITY_APP_DATA_DIR`, preserves `padding` and `stack_with_default`, and
  warns when bare `vargus` is missing or mismatched on `PATH`; Codex writes the
  resolved `PATH` launcher path when pointing to this checkout; OmO uses locked
  atomic writes with Windows `ComSpec` `.cmd` handling.
- Reorganized tests by tier and host (`tests/outputs/tmux/`, `tests/codex/e2e/`,
  split Antigravity and OmO suites, Node-based `tests/claude/manifest.test.mts`)
  and converted `tests/run-node.mts` and `tests/run-claude.mts` to strict
  TypeScript, leaving zero JavaScript files in the repository.
- Refreshed host setup guides, `DESIGN.md` live-evidence summary table, and
  package/plugin metadata.

### Fixed

- Guarded `vargus tmux-reset --help` / `-h` (and extra arguments) so help no
  longer invokes `reset()`, and added `--help` / `-h` usage output for
  `vargus statusline` and `vargus hook`.
- Included Codex `workerVersion` 7 in the legacy `!vargus off` live-request
  allowlist.
- Added the Node executable directory to the Windows launcher forwarder test
  subprocess so `cmd.exe` resolves `node`.

## [0.9.0] - 2026-11-28

### Added

- Automatic host-matched default theme (`theme: "auto"`) with four new dark
  palettes — `agy-tokyonight` (Antigravity CLI), `codex-ink` (Codex CLI),
  `claude-terracotta` (Claude Code) and `omo-violet` (OmO Native) — alongside
  rebuilt `graphite` (neutral dark; fallback for unknown or removed names) and
  `daylight` (light). All six palettes follow one 9-token, data-first 3-group
  OKLCH model (`text`, `calm`, `label`, `detail`, `sep`, `alert`, `add`, `del`,
  `track`) with WCAG AA contrast (`≥ 4.5:1` for readable tokens and `≥ 5.0:1`
  for `alert` against worst-case `#282828` / `#f6f8fa` backgrounds) and
  `OKLab ΔE ≥ 0.08` across 14 adjacent token pairs, plus case- and
  whitespace-insensitive theme lookup (for example `"agy tokyonight"`).
- `vargus themes [NAME]` CLI preview command grouping palettes into dark
  (`#181818`) and light (`#ffffff`) sections with forced reference backgrounds,
  9 token swatches, calm and alert sample rows, `vargus themes auto` (tagged
  `(auto: <Host>)`), and `NO_COLOR`/WSL support.
- Shared `includeSubagents` option (default `true`) across all four hosts to
  fold attributable subagent tokens, tool calls, agents and skills into session
  totals while keeping context, cache-hit %, decode speed (`t/s`), model,
  effort, session age, rate limits and VCS on the active/main conversation;
  setting `includeSubagents: false` restricts totals to the active conversation
  without folding child totals (zero child-store or child-transcript I/O on OmO
  and Antigravity, and skipping descendant rollout reads and `.jsonl.zst`
  decompression on Codex):
  - **Claude Code**: splits main-loop and in-process subagent tokens and
    tool/agent/skill counts so toggling **Include subagents** reflects recorded
    session activity immediately.
  - **Codex CLI**: folds attributable saved descendant threads (including RFC
    8878-validated `.jsonl.zst` compressed rollouts and live `.jsonl` →
    `.jsonl.zst` transitions) into the displayed view's subtree, skipping
    ephemeral, ambiguous, corrupt, replaced and mixed-history logs.
  - **OmO Native**: asynchronously reads `senpi-task` state (honouring
    `omo.jsonc`/`omo.json` `task.state_dir`, profile overlays and legacy
    `.omo/senpi-task`) to fold subagent tokens, tools, deduplicated agent IDs
    and explicitly resolved child task skills (`skills.resolved` on accepted
    spawn receipts), excluding pre-launch and fallback-chain admission refusals
    (reconciling provisional receipts and remembering confirmed refusals across
    task-record expiry).
  - **Antigravity CLI**: recursively folds `invoke_subagent` child and nested
    descendant transcripts (bounded at depth 8, 64 child transcripts and 400 ms
    per refresh; resolving isolated-worktree children's custom skills against
    their recorded `workspaceUris`), excluding `swarm` and `run_workflow`
    children.
- Shared `folderFoldThreshold` option (default `24` terminal columns; Claude
  `/config` **Folder fold threshold**) folding deeper home-shortened paths to
  `.../<parent>/<leaf>` when folding omits at least one ancestor and strictly
  shortens the label, keeping both trailing folder names in full.
- Local SVN working-copy support on Codex CLI, OmO Native and Antigravity CLI
  (matching Claude Code; Git wins ties when nested), completing SVN support
  across all four hosts.

### Changed

- Replaced the three-tier gradient with two flat status tiers (`calm` and
  `alert`) and unified the visual grammar across all four hosts: only `folder`
  is bold `text` (`repo`, `branch` and detached refs use plain `text`);
  `<icon><text>` call counts and `⌛stale` paint in `label`; secondary
  parentheticals attach without a leading space in `detail` (including
  Antigravity `orchestrator(<variant>)`, `(wt:x)`, and Git operation
  parentheticals in `alert` such as `branch:feat(rebase 2/3)(wt:w)`); VCS
  conflicts (`✗`) paint in `del`.
- `ctx:` now defaults to `ctx:0%` across all four hosts when context usage is
  not yet reported, omits `COMPRESS?`/`CRITICAL` text suffixes, and flips from
  `calm` to `alert` at `80%`. Rate limits flip at `80%`, `session:` flips at
  `12h`, and `token:` flips at `4.00M` (`3,995,000` tokens) when
  `includeSubagents` is `true` (default) or `1.00M` (`999,950` tokens) when
  `includeSubagents` is `false`.
- Whole-row freshness warning changed from `| ⚠ stale` to `| ⌛stale`
  (`| !:stale` on WSL) with `sep`-coloured dividers. Codex `/btw` and `/side`
  side chats mark held snapshots `stale`, while ordinary typing drafts remain
  unmarked.
- Rate-limit labels and badges: Kimi Code's monthly window is now `1mo` (was
  `1m`), Codex's missing or non-positive window-duration fallbacks are
  `1st`/`2nd` (were `primary`/`secondary`), and API error badges are
  `[API AUTH]`, `[API ERR]` and `[API 429]` in `alert`. Quota failures retain
  the silent 15-minute grace cache without per-window `*` or `~` markers.
- Aligned OmO Native's `NO_COLOR` check with the other hosts so an empty
  `NO_COLOR=""` keeps ANSI colours.
- Claude Code: if you upgrade from VArgus 0.8.1 with `/reload-plugins`, the
  existing session totals retain any earlier subagent usage. New usage follows
  the **Include subagents** setting immediately. Starting a new session or using
  `/clear` starts fresh totals.
- Replaced the Claude test harness with a self-contained cross-platform staging
  runner (`tests/run-claude.mjs`) with process-tree cleanup and bounded close
  confirmation, and trimmed `README.md` to a concise overview.

### Fixed

- Ignored `WSLENV` and gated WSL text fallback (`T:`, `A:`, `S:`, `!:stale`) on
  Linux WSL signals (and non-drive-path checks in Claude Code) across all four
  hosts, fixing false text fallback on native Windows under Windows Terminal.
- Fitted stale rows by whole rendered fragment parts (`renderParts` /
  `staleParts`, Antigravity v2 row cache) so `NO_COLOR` trimming never splits
  inside folder, repo or worktree names containing ` | `.
- Mapped SVN deleted (`svn rm`) and replaced items to modified (`!`) instead of
  staged (`+`), reserving `+` for SVN added items.
- Guarded Claude Code `stepDone` usage reads with `sessionGeneration` so a
  response held across `/clear` or in-session resume cannot restore stale
  `ctx:` or `session:` readings.
- Latched corrupt and replaced JSONL errors in Codex rollout replay, guarded
  malformed or non-local `file://` skill URLs without losing attribution, and
  drained buffered/mixed `.jsonl` and `.jsonl.zst` records across polls.
- Escalated Codex worker shutdown (`stopWorker`) from `SIGTERM` (6 s timeout)
  to `SIGKILL` (2 s wait) after re-verifying the recorded PID and command-line
  token.
- Waited for parallel Git probes before returning after a failed `git status`,
  fixing Windows `EBUSY` locks when removing non-repository directories.

### Removed

- The `aurora`, `ember` and `nebula` palettes (replaced by the four host themes
  plus `graphite` and `daylight`; configs referencing removed names fall back to
  `graphite`).
- Claude Code's `extra:` dollar usage and Anthropic OAuth `/api/oauth/usage`
  polling (`$.session.authorize()`); engine `5h`/`7d` windows and direct Kimi
  Code usage polling remain.
- The `spend:` fragment and `spendLimit` option (legacy `vargus.jsonc` entries
  with `spendLimit` are ignored).
- Context text suffixes (`COMPRESS?`, `CRITICAL`) and per-window rate-limit
  staleness markers (`*`, `~`).

## [0.8.1] - 2026-11-22

### Added

- Live output decode speed (`t/s`) on Antigravity CLI (`agy`) under the existing
  `tokens` setting, completing `t/s` support across all four hosts, e.g.
  `token:17.7k(0%, 106t/s)`. Infers the decode window from live `statusLine`
  refreshes (ignoring per-second `quota.*.reset_in_seconds` countdowns,
  state/transcript transitions and trailing 300 ms throttle refreshes within
  450 ms, and compensating for Node startup latency via `process.uptime()`) to
  `transcript.jsonl`'s `PLANNER_RESPONSE` flush (`mtimeMs`), using the shared
  500 ms minimum window and formatting rules. Requires contiguous step
  numbering and fails closed when trailing steps are not bounded tool results
  within 2 s of `mtimeMs`. Preserves the previous rate across short bursts and
  aborted/errored turns; clears it on model switches (keeping effort changes on
  the same model), compaction (`CHECKPOINT`), `/rewind` and zero-output
  replies; starts hidden on cold-start resume until the next streamed reply.
- Version-3 Antigravity transcript cache with a durable replay `epoch` so
  mid-transcript `/rewind` rewrites clear `t/s` even across `tokens: false`
  toggles.

### Fixed

- Guard Antigravity `transcript.jsonl` replay against non-object JSONL lines
  and whitespace-only tool names.

## [0.8.0] - 2026-11-22

### Added

- Shared checkout configuration through an optional, gitignored `vargus.jsonc`
  in the checkout root, with a commented `vargus.sample.jsonc` template.
  All four hosts read checkout defaults while preserving explicit CLI flags,
  `--config` files and OmO session overrides. Claude Code syncs shared values
  into `/config`, saves picker edits back to `vargus.jsonc` while preserving
  comments and concurrent edits, and keeps previous native fallbacks in its
  plugin data directory. Codex rereads checkout defaults on `!vargus reload`
  for options not set explicitly.
- Latest prompt-cache hit rate appended in parentheses to `token:` across all
  four hosts under the existing `tokens` setting, e.g. `token:69.5k(99.4%)`.
  Shows up to one decimal place (omitting trailing `.0`), caps partial hits at
  `99.9%` so `100%` means a fully cached prompt, shows `(0%)` for reported
  zeros, and omits the rate when unavailable. Claude subagent replies and
  observed OmO edit copies keep the previous rate; Codex clears the rate on
  usage-less replies even when it repeats the prior usage snapshot.
- Output decode speed (`t/s`) appended to the `token:` suffix on Claude Code,
  Codex CLI and OmO Native under the existing `tokens` setting, e.g.
  `token:69.5k(99.4%, 48t/s)` or `token:69.5k(48t/s)`. Divides output tokens
  (including thinking/reasoning tokens) by the streamed output span from first
  output token to last, excluding time-to-first-token and tool execution, over
  at least 500 ms (and multiple chunks/events on Claude and OmO). Shows up to
  one decimal place below `9.95` (`4.3t/s`), whole integers from `9.95` up
  (`48t/s`), and omits values rounding to `0`. Omitted on Antigravity CLI,
  where neither `statusLine` stdin nor `transcript.jsonl` exposes response
  timing or incremental streaming output counts.
- Default whole-row stale warning (`| ⚠ stale`) after a missed or failed
  refresh (5 s grace period on live-checking hosts), keeping the last available
  readings, dropping trailing fragments to fit narrow rows and clearing on
  recovery. Claude's reader compares a companion `line.live` deadline
  (`vargus install claude` upgrades older plain and age-check VArgus readers),
  Codex publishes a pane-local deadline evaluated by tmux/psmux on redraw, OmO
  checks last successful collection age on draw, and Antigravity can reuse a
  same-conversation cached row after a collection failure on a later invocation.

### Changed

- `branch` now shows both attached and detached Git checkouts across hosts,
  including detached tags/refs, short commit IDs and in-progress operations
  such as rebase. Claude's SVN branch label omits the `@revision` suffix
  (for example `branch:trunk`).
- Codex uses the shared `callCounts` setting to control tool, agent and skill
  counts together, and keeps displayed call counts frozen with the confirmed
  row while a draft is held.
- Shared defaults, `vargus.sample.jsonc` and Claude's `/config` picker use a
  consistent option order with session display before rate limits and `theme`
  last.
- Documented why Codex `/btw` side chats can display Codex's own native footer
  alongside the VArgus tmux row on Codex 0.170.0.

### Removed

- The workflow run counter and its `workflowRuns` setting.
- The `otherModelWeekly` setting, Claude's per-model weekly readings (including
  Sonnet and Opus), and Antigravity's inactive-group weekly reading.
- The `detachedHead` setting (detached Git labels are now governed by `branch`;
  older `detachedHead` entries are ignored).
- The Codex-only `codexAgentCounts` and `codexSkillCounts` settings (replaced
  by `callCounts`).
- Claude's `blankStopped` setting (replaced by the default `| ⚠ stale` warning).

## [0.7.0] - 2026-11-19

### Added

- `vargus install antigravity` configures the native status line from a terminal
  and preserves any existing custom status line.
- `vargus install claude` installs the plugin at user scope and configures the
  inline status line from a terminal.
- `vargus install codex` adds automatic startup hooks to the selected Codex home.
- OmO setup accepts a JSON options file with `--config FILE`. Saved session
  overrides take precedence over values from the file.

### Changed

- Setup commands put the action first. Update scripts to use `vargus install HOST`
  and `vargus remove HOST`. Terminal removal is supported for Codex and OmO.
- Effort uses the theme's Calm colour at or above the model's default and Alert
  below it. When the model default is unavailable, `high` is the cutoff.
- OmO displays `deepseek-v4-flash` as `deepseek` and `deepseek-v4-pro` as
  `deepseek-pro`. It recognizes Bedrock prefixes and preserves unfamiliar model
  names, displaying recognized speed suffixes separately.

### Fixed

- OmO shows the `(fast)` marker for Venice's Kimi K3 Fast model ID.
- Codex side chats opened with `/btw` or `/side` keep the last confirmed readings
  visible. Live readings resume on return to a recognized saved conversation.
- Codex keeps showing the active conversation's readings when its agent label
  is right-aligned beside the native shortcut hints or followed by the context
  percentage while typing a draft.
- On Linux, `!vargus off` can clear an abandoned tmux row even while the exited
  helper is still listed in the process table.

### Removed

- Claude Code's optional Detail view and its `/vargus` command. VArgus ignores
  the old `detailView` setting and keeps the saved status-line options.
- The bundled `vargus-setup` skill. Use `vargus install claude` for user-scope
  setup or follow the [Claude guide](docs/setup-claude.md) for manual setup and removal.

## [0.6.0] - 2026-11-14

### Added

- Native OmO TUI support through a widget below the editor, enabled by default.
  `vargus omo install|remove` manages the checkout loader without an npm install,
  SDK package or build. `/vargus on|off|status|config JSON` saves controls and
  configuration in the current session across reload and resume.
- OmO context, session age, persisted main-session input plus output tokens,
  outer tool calls, accepted task IDs and optional persisted workflow notices.
  Cache and child usage are excluded; observed native assistant edits carry
  receipts so copied usage does not increase the token total. Skill counts
  remain unavailable and are omitted.
- OmO Claude and ChatGPT subscription windows filtered by the selected provider,
  with window labels, percentages and reset countdowns but no account names.
  Kimi Coding collects five-hour and monthly plan limits through its regional
  usage endpoint using credentials resolved by OmO.
- OmO versionless model families and speed labels after effort, including
  `sol:high(fast)`, `sol:high(ultrafast)` and Kimi highspeed as `(fast)`.
- Cached OmO Git collection with 5-second polling and a ten-times-duration
  hold-off, directory-change invalidation and optional detached-HEAD display.

### Changed

- While enabled, OmO replaces the entire native footer, including lifecycle and
  extension statuses. Disabling VArgus restores the built-in footer; separate
  task/todo widgets, questions and the working indicator remain owned by OmO.
- Share the Node Git reader between Antigravity and OmO, and share the Kimi usage
  parser between Claude and OmO without importing one host collector into another.
- Ignore local agent configuration and evidence directories.

## [0.5.0] - 2026-11-14

### Added

- Native inline `statusLine` support for Antigravity CLI (`agy`) through
  `vargus statusline [--theme NAME] [--config FILE]`, running TypeScript source
  directly with Node.js 24.12 or later and no tmux, npm install or build step.
  Nonempty rows include a two-space left indent and reserve 2 columns from
  `terminal_width` so narrow terminals drop trailing fragments without wrapping.
- Antigravity model-category quota selection (`gemini-5h` and `gemini-weekly`
  for Gemini and Orchestrator models, `3p-5h` and `3p-weekly` for Claude and
  GPT models), with the non-active group's weekly bucket (`3p` or `gm`) shown
  from 80% when `otherModelWeekly` is on.
- Antigravity short model names (`Gemini 4 Carbon (High)` → `carbon:high`,
  `Orchestrator (Carbon)` → `orchestrator(carbon)`, `Claude Opus 5.5 (High)` →
  `opus:high`, gateway IDs preserved whole) and startup effort inference before
  `model.effort` is populated.
- Incremental Antigravity `transcript.jsonl` replay (cached by byte offset plus
  first-line and trailing SHA-256 digests across `/rewind`) for session age,
  uncached input plus output tokens, and tool, subagent (`invoke_subagent`,
  `swarm` `add`), workflow (`run_workflow`) and Antigravity skill (`SKILL.md`
  reads) counts, including resolution of `agy` 1.5.8's `.gemini/antigravity` vs
  `.gemini/antigravity-cli` transcript path mismatch under `/brain/<id>/`
  containment.
- Cached Antigravity Git collection with VArgus's 5-second and `10×` slow-walk
  poll hold-off, immediate refresh after mutating tools, linked-worktree and
  opt-in `detachedHead` support, and a 4-second Git timeout under `agy`'s
  5-second `statusLine` limit.

### Changed

- Load CLI subcommands lazily in `src/cli.ts` so `vargus statusline` never
  imports the Codex or tmux module graph.

## [0.4.4] - 2026-11-13

### Fixed

- Scope Codex's extra status row to windows with a VArgus owner on POSIX tmux
  and native Windows psmux. Windows without VArgus use their original height
  and bar formats; with the default bar, this means one row in a plain window
  and two in a VArgus window. The behavior is enabled by default.
- Preserve user hooks, custom and hidden bars, window-local formats and styles,
  asynchronous shell formatters, and later user settings across window switches
  and cleanup. Native hook writes use separate requests, and callbacks retained
  after ambiguous user edits become inert when their attachment ends.

### Changed

- Synchronize live Codex navigation tests with the confirmed visible view and
  completed footer work instead of fixed delays, including crowded footers.
- Wait for complete tmux option restoration after Codex `/new` before checking
  cleanup in the live regression. Give standalone integration fixtures a
  120-second overall deadline while keeping their existing per-step waits.
- Existing shared attachments need every VArgus helper in the session stopped
  once, or a tmux/psmux session restart, before activation installs the new layout.

## [0.4.3] - 2026-11-11

### Fixed

- Codex releases its empty tmux row at an empty composer, including after an
  identified `/new` transition. The last owner restores the original bar height;
  readings returning reattach the row. Typing in the new conversation cannot
  revive the previous snapshot, while transient shell and popup frames preserve
  existing draft readings.
- Codex clears stale Git readings when its recorded working directory changes,
  including the snapshot kept while typing, and discards Git results for the old
  directory.
- Claude discards usage responses from before `/clear` or an in-session resume.
  Worktree changes clear old repository readings and invalidate pending Git walks
  and their polling hold.

### Changed

- Stop Git collection when its display consumers are disabled. Claude also stops
  rate-limit API collection when both the inline fragment and detail view are off;
  the detail view keeps its readings when only inline fragments are hidden.
- Resolve Codex's reported transcript before falling back to a filename scan, and
  collect aggregate Git status without parsing unused changed-file details.
- Simplify Claude's per-agent state by removing unused classification and request
  counters. Strengthen tests for the main, subagent and total token columns and
  restored readings after reload.

## [0.4.2] - 2026-11-10

### Added

- Claude Code with Kimi Code shows the rolling five-hour and membership monthly
  total quotas as `5h` and `1m`, using Kimi's direct usage endpoint. Direct
  third-party usage providers bypass `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.
- Codex Fast-mode selection appears beside the model and effort as
  `sol:max(fast)`, or `sol(fast)` when effort is hidden.

### Changed

- Codex always uses short names for recognized model families, matching Claude's
  display rule. The `codexShortModel` switch is removed; existing values are ignored.

### Removed

- Claude Code's `vargus claude --tmux` launcher and its `tmuxOutput` publisher
  option. Start Claude normally and use the VArgus inline plugin instead.

## [0.4.1] - 2026-11-10

### Added

- Native Windows Codex support through psmux, with `bin/vargus.cmd`, PowerShell
  startup hooks and CIM process discovery. The CLI and helpers run with Windows
  Node directly, without Bash, an npm install or a build. README includes setup
  and verification limits.
- A Windows status row that preserves psmux's original bar. With the built-in
  bar, VArgus appears above the session/window/right-side information; custom
  formats and asynchronous shell formatters retain their native layout.

### Fixed

- Native Windows attachment rolls back bar settings and owner registration on
  failure, allowing retry without leaving the original bar hidden.
- Windows formatter detection reads global window options, preserving asynchronous
  shell commands in separators and flag styles. Window-local bar formats and
  styles retain psmux's native rendering, including overrides added while active.

## [0.4.0] - 2026-11-10

### Added

- Standalone `!vargus on|off|status|reload` controls inside official Codex, using a repo-local
  Bash entry, one PATH symlink and a background log reader. Explicit pane/socket
  selection handles multiple panes and custom tmux servers; TUI exit restores the bar.
- Opt-in tmux output for Claude Code through `bin/vargus claude --tmux`, sharing
  row lifecycle with standalone Codex. The active pane supplies the row; the last
  owner restores the original tmux bar.
- Claude `tmuxOutput` option (off by default), publishing a launch-local line for the wrapper.
- Codex automatic startup through trusted `SessionStart` and `UserPromptSubmit`
  hooks, including shared-daemon resumes. `codexAutoStart` defaults to true;
  activation waits for the first normal prompt on checked
  Codex 0.167.0. Manual off suppresses later callbacks for that thread and TUI.
- Standalone `!vargus reload` replaces the helper from the updated clone without
  restarting Codex or its daemon. It replays recorded readings and retains options,
  footer backups and on/off mode; command-line options can override retained values.
- Codex short model names, subagent-start counts and observed skill-load counts,
  enabled by default with separate switches. Counts belong to the displayed
  conversation; supported paginated child logs skip inherited parent activity.

### Changed

- Present VArgus as a status line for Claude Code and Codex CLI, with separate
  setup, configuration, update and removal instructions for each host.
- Standalone Codex keeps the last confirmed readings frozen while typing hides
  the view label, without an extra row label. `status` reports the pause; the
  historical snapshot can belong to a previously displayed view.
- Nonempty tmux rows start with two spaces, reserved from the renderer's width.
- Run the Node CLI, hooks and background helpers directly from `.ts` source with
  Node.js 24.12 or later. User commands need no npm install, `node_modules` folder
  or build; after updating, use `!vargus reload`. npm dependencies are for
  development/tests only.
- Standalone Codex `on` hides the native footer through tmux; `off` restores its
  saved layout. Backups survive helper crashes, and composer checks block delivery
  into an existing draft. Inconclusive native commands retain recovery state. Saved
  Codex config is not rewritten.
- Separate Claude and Codex host code from shared readings/rendering and tmux output. The
  existing Claude manifest loads `src/hosts/claude/register.ts` directly.

### Fixed

- Keep Codex's last-confirmed readings visible while typing when a native warning
  notice follows the context or shell-mode hint.
- Keep the Codex contextual agent label identifiable when earlier footer items
  contain backtick-quoted text, fixing the quoted-title restoration failure.
- Incomplete temporary footer-backup writes no longer break ordinary `on`, `off`
  or `status` discovery.
- Footer restoration includes backups from earlier root conversations in the
  same TUI. Explicit `off` in an older primary conversation rebinds restoration
  when its saved footer has no full thread ID, retaining the helper's display
  options. `on` also preserves those options when restoration finishes before
  its request can be acknowledged.
- Codex automatic startup accepts the statusline picker's `thread-id` item as well
  as the older `session-id` alias, including first-item view recognition.
- Preload Codex footer settings per workspace before pane observation, removing a
  config read from the first-subagent switch. Existing restore backups remain intact;
  the UI uses the same footer commands without extra cards or menus.
- Standalone Codex follows parent/subagent navigation with per-view readings and
  footer suppression. `off` removes the tmux row immediately and restores affected
  views on their next visit; a helper remains until restoration completes or Codex
  exits. Unknown view identities pause automation instead of selecting by log activity.
- Claude `ctx:` could keep the pre-compact fill until the next turn ended, which a long turn could
  stretch for minutes. The collector drops that fill when a compaction stands (`/compact`,
  auto-compact or a plugin's), then reads `$.session.usage()` after every main-loop `turn.step`.
  Every main response now updates `ctx:` while the turn is running; a fresh session, `/clear` or
  an in-session resume starts at `ctx:0%`, and a measure just after a compaction cannot restore
  the old fill. The one-second usage poll is gone.

### Removed

- Experimental `vargus codex --tmux` transport launcher and its RPC observer. Start
  ordinary Codex in tmux and use `!vargus on` instead.

## [0.3.0] - 2026-10-17

### Added

- Windows, with Git for Windows (no option: there was no Windows support to turn off). The mod
  takes `C:\...` and `C:/...` paths and its home from `USERPROFILE`, where Claude Code keeps its
  config even with `HOME` set to another folder; before, it wrote nothing there. It moves and
  removes files through `cmd.exe`, since Git's `mv` and `rm` are not on the `PATH` of a Claude
  Code started from PowerShell, and never hands cmd a path holding a character cmd acts on (`&`,
  `,`, `^`, `%` and others). The setup skill stops, settings unchanged, when the session has no
  Bash tool (no Git Bash: Claude Code would run the status line through PowerShell, where the
  reader fails). On drive paths the folder shortens to `~` with `\` separators, svn is found above
  the folder, and a detached HEAD in a linked worktree is named (these three unit-tested only).
  Tested live on one Windows 11 machine (Git 2.56.0, Claude Code 2.1.300), started from PowerShell
  and from Git Bash.

## [0.2.0] - 2026-10-16

### Added

- **Detail view** option (`detailView`, off by default): `/vargus` opens a live pane with every
  rate limit (gauge, local reset time and countdown), the context window in tokens, tokens by
  agent (input, output, cache read and write; the main conversation and each subagent, teammate
  or workflow agent) and git or svn detail (branch, counts, the first changed paths). It redraws
  every second while open; `/vargus` again or Esc closes it.

## [0.1.3] - 2026-10-15

### Added

- **Blank a stopped line** option (`blankStopped`, off by default): if the plugin stops
  mid-session, the status line goes blank within about two minutes instead of showing frozen
  numbers. After turning it on or off, ask Claude to set up the VArgus status line again.

### Fixed

- Each session's folder in the plugin's data folder is removed when the session ends (`/exit`,
  `/clear`, a resume, a closed terminal); they were all left behind. A folder left by a session
  that crashed is removed by a later session once it has been idle 14 days.

## [0.1.2] - 2026-10-15

### Fixed

- Setting up a one-project install now offers to remove a VArgus status-line command an earlier
  setup left in your user settings, which blanked the row in every other project; 0.1.1 wrote
  the project's `.claude/settings.local.json` but left that one in place.

## [0.1.1] - 2026-10-15

### Fixed

- **A one-project install no longer blanks the status line in every other project.** The
  `vargus-setup` skill put the status-line command in your user settings whatever scope the
  plugin was installed at; installed for one project only, the mod writes no line elsewhere, so
  every other project's row stayed blank. The skill now reads the install scope (`claude plugin
  list --json`): at user scope it writes your user settings as before; at project or local scope
  it offers a user-scope install, or puts the command in that project's
  `.claude/settings.local.json`. It also stops when the plugin came from a marketplace not named
  `vargus` (the line would stay blank), and its uninstall step names the scope.
- README: install at user scope; the uninstall command with its scope.

### Added

- README: **install from a clone**, updated with `git pull` and `/reload-plugins` (a folder
  marketplace is read from the folder, also across a version change).

## [0.1.0] - 2026-10-15

The first release: VantageHUD 0.6.0's status line, rebuilt as a Claude Code mod. The mod keeps the
numbers in memory, renders the line and writes it to a file; the `statusLine` command is one
`cat` of that file (2-3 ms), so the line refreshes every second, also while the session is idle
or subagents work. Needs Claude Code 2.1.299 or later.

### Added

- **The line**, VantageHUD's fragments in its order, each with a `/config` switch and
  VantageHUD's default: folder, `model:effort`, rate limits (`5h:`/`7d:` with countdowns; `sn:`
  from 80 %, `op:`, `extra:` from the usage API; other models' weekly and a gateway's `spend:`
  off by default), `ctx:` (`COMPRESS?` from 80 %, `CRITICAL` from 85 %), `token:`, `session:`,
  call counts (`🔧` `🤖` `⚡`, workflow runs off by default; `T:`/`A:`/`S:` on WSL), and
  `repo:`/`branch:`/status for git, or svn outside a git worktree (a named detached HEAD off by
  default).
- **Token counts from each API request**, main conversation and subagents together, counted
  since the mod loaded or the last `/clear` or resume; no transcript parsing and no `~` lower
  bound.
- **Themes**: VantageHUD's five palettes (`aurora`, `ember`, `nebula`, `graphite`, `daylight`) in
  24-bit colour, default `graphite`; `NO_COLOR` turns colour off.
- **Fits the row**: when the row is too narrow, whole fragments are dropped from the end.
- **One line file per session**, replaced whole by a temp file and `mv`, so the status line never
  shows a half-written line (0 wrong reads in 740,432 while it was rewritten 4,300 times).
- **`vargus-setup` skill**: Claude writes (or removes) the `statusLine` entry for you.

### Not carried over from VantageHUD

- `cache:` (no mod event reports the prompt cache's lifetime outside a model switch), the spend
  limit's dollars, 256/16-colour conversion, bar gauges, custom themes, label overrides and the
  zh-CN labels.

[Unreleased]: https://github.com/zhoufanscut/VArgus/compare/v1.1.1...HEAD
[1.1.1]: https://github.com/zhoufanscut/VArgus/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/zhoufanscut/VArgus/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/zhoufanscut/VArgus/compare/v0.9.0...v1.0.0
[0.9.0]: https://github.com/zhoufanscut/VArgus/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/zhoufanscut/VArgus/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/zhoufanscut/VArgus/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/zhoufanscut/VArgus/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/zhoufanscut/VArgus/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/zhoufanscut/VArgus/compare/v0.4.4...v0.5.0
[0.4.4]: https://github.com/zhoufanscut/VArgus/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/zhoufanscut/VArgus/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/zhoufanscut/VArgus/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/zhoufanscut/VArgus/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/zhoufanscut/VArgus/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/zhoufanscut/VArgus/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/zhoufanscut/VArgus/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/zhoufanscut/VArgus/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/zhoufanscut/VArgus/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/zhoufanscut/VArgus/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/zhoufanscut/VArgus/releases/tag/v0.1.0
