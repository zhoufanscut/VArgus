# VArgus design

VArgus collects readings from four hosts and renders one status row. This document
describes the current contracts and the reasons for them. Use the
[setup guides](README.md#choose-your-setup) for commands and
[CHANGELOG.md](CHANGELOG.md) for release history.

- [Architecture and setup ownership](#hosts-and-outputs)
- [Shared rendering, options and repository readings](#fragments)
- [Codex](#codex-cli), [OmO Native](#omo-native),
  [Antigravity CLI](#antigravity-cli-native-statusline), [Claude Code](#claude-code)
- [VantageHUD rules](#rules-carried-over-from-vantagehud),
  [unsettled behavior](#unsettled), [tests and live evidence](#tests)

## Hosts and outputs

### How it works

| Host | Collection and wiring | Output |
|---|---|---|
| Claude Code | [Mod registration](src/hosts/claude/register.ts) observes engine events and reads usage. | The mod writes a line file. The native `statusLine` command reads it. |
| Codex CLI | [CLI controls and worker](src/cli/codex/) follow the displayed thread's saved session log. | A pane-owned row in tmux or native Windows psmux. |
| OmO Native | [Extension registration](src/hosts/omo/register.ts) reads session history, active model and subscription limits. | A widget below the editor that replaces the built-in footer. |
| Antigravity CLI | [Command entry](src/cli/antigravity.ts) reads the host's JSON payload and the active conversation's transcript. | One ANSI row on stdout for the native `statusLine` surface. |

Hosts own collection and the lifetime of readings. They pass
[shared values](src/core/types.ts) and display inputs to the renderer. Model
names, speed markers and count visibility are prepared per host, with the
original identifiers retained for lookup. Options, fragment ordering, text
formatting and themes live in shared code.

- `src/core`, `src/render`, `src/theme`, `src/i18n` and `src/options.ts` stay
  independent of hosts, outputs, CLI and Node APIs.
- Hosts collect independently. CLI entries wire Node hosts to outputs. OmO's
  registration module is the only host entry that imports an output adapter.
  Output adapters stay independent of collectors and CLI wiring.
- `src/node` holds reusable Node I/O such as the Git and SVN readers. It depends on
  Node and shared code. The Claude mod graph uses local modules and the
  `claude-code` API.
- The Node launcher runs the checkout's TypeScript directly on Node 24.12 or
  later, defaulting `NODE_COMPILE_CACHE` under the temporary directory when
  unset (while respecting explicit overrides, including empty strings on POSIX). Its
  explicit `.ts` imports and erasable syntax are checked by
  [tsconfig.node.json](tsconfig.node.json). npm packages are development and
  test dependencies.

[Boundary tests](tests/shared/boundaries.test.mts) resolve literal imports
before checking ownership, including the reachable Claude mod graph.

### User-facing setup paths

The [shared checkout and launcher](README.md#shared-checkout-and-launcher)
can serve several hosts. `vargus link|unlink [--dir BIN_DIR]` manages the PATH
launcher (POSIX symlink or Windows `@echo off` forwarding `.cmd`) under locks
while refusing unrelated files and another checkout's link on `unlink`, and
read-only `vargus doctor [--json]` reports the checkout version and inspects
Node, `vargus.jsonc` (flagging unknown, removed, or invalid options as warnings
and syntax/read errors as failures), the PATH launcher, and all four hosts' setup
state (`vargus --version` / `-V` prints the version and `-h` aliases `--help`). Setup ownership follows the artifact
it writes, and `vargus install|remove <host>` is symmetric across all four
hosts.

- [Claude](docs/setup-claude.md) and [Antigravity](docs/setup-antigravity.md)
  manage their own `statusLine` entries. Both installers refuse a different custom
  configured reader, and both removers clear only VArgus's `statusLine` entry.
  Antigravity setup follows an absolute `ANTIGRAVITY_APP_DATA_DIR` when set,
  preserves display options (`padding`, `stack_with_default`), and warns when
  `vargus` is missing from `PATH` or points to another checkout.
  [Settings I/O](src/cli/settings.ts) follows symlinks, locks the target, checks
  for intervening edits and replaces it atomically.
- [Codex](docs/setup-codex.md) installs and removes callbacks and its
  `vargus/autostart` state in the selected Codex home using the same locked
  settings I/O. Hook commands resolve the `vargus` PATH launcher when it points
  to this checkout and fall back to `<checkout>/bin/vargus` otherwise. Hook
  review and the saved Thread ID selection happen in Codex.
- The [OmO loader](docs/setup-omo.md) resolves the active agent directory (with
  `PATHEXT`/`.cmd` handling on Windows and `ENOENT` guidance) and imports its
  checkout by file URL under the settings lock. Loader updates preserve symlink
  targets while removal unlinks only the link itself, and both require an exact
  match to VArgus's generated format.

Finish host-specific removal and restoration before removing a launcher or
checkout that those integrations still use.

## Fragments

[The renderer](src/render/index.ts) displays fragments in a fixed left-to-right
order: folder, model and effort, limits, context, tokens, session age, call
counts, repository, branch and working-tree status. Empty or failed fragments
are omitted. When the row exceeds the terminal width, [the fitter](src/render/parts.ts)
hides whole fragments monotonically in a fixed built-in drop priority
(`DROP_ORDER`: `repo`, `branch`, `session`, `callCounts`, `status`, `tokens`,
`rateLimits`, `folder`, `context`, `model`) while keeping remaining fragments in
their display order, retaining at least the highest-priority remaining fragment
on a live row. Width counts terminal columns. A host output can fit the result
further, as OmO does at grapheme boundaries.

The [folder fragment](src/render/fragments/folder.ts) measures the sanitized,
home-shortened path before styling (for Windows drive homes, prefix matching is
case-insensitive across `/` and `\`, preserving the remainder's separators and
casing). Above `folderFoldThreshold` it folds to
`.../` and the last two components in full only when that drops at least one
ancestor and is strictly shorter than the home-shortened path. The folded label
can still exceed the threshold. At 16 columns `~/projects/payments/api` folds.
The 24-column default keeps that 23-column path intact.

The [token fragment](src/render/fragments/tokens.ts) keeps the session's non-cache-read
prompt input plus output total (including `cache_creation_input_tokens` in Claude Code
and `cacheWrite` in OmO Native) and appends a `detail` parenthesized suffix with the latest request's
cache-read share of prompt input and its output speed (`t/s`), separated by `, `
when both are present.
Cache-hit share rounds to one decimal place with trailing zeros omitted, and a
partial hit displays at most `99.9%` so `100%` means every input token was
cached. Zero cache reads in the host's usage show `(0%)` (or `(0%, 48t/s)`).
Output speed divides `output_tokens` (including thinking/reasoning tokens) by
the streamed decode duration from first output token to last, requiring a
minimum 500 ms window (`outputTokensPerSecond` in
[session.ts](src/core/session.ts)) to filter single-chunk bursts and tiny
replies; rates under `10` show up to one decimal place (`4.3t/s`), rates from
`10` up round to whole integers (`48t/s`), and values rounding to `0` are
omitted. Either value is omitted when unavailable, and the existing `tokens`
switch governs the whole fragment.

Hosts produce ordered [quota readings](src/core/limits.ts), including labels,
optional fixed window durations (`durationMs`), and error badges. The
[limits fragment](src/render/fragments/limits.ts) rounds and colours
percentages, formats countdown or elapsed times via
[`formatDuration`](src/render/format.ts) (floored minutes under a day,
floored hours from a day up), skips
expired or non-finite-percentage windows, and keeps windows whose reset time
is missing or non-finite without a parenthetical time. By default it shows
used percentage (`rateLimitsPercent: "used"`, `0%`→`100%`, `alert` at `≥ 80%`)
and time remaining until reset (`rateLimitsTime: "countdown"`). Setting
`rateLimitsPercent: "remaining"` displays `100 - used` (`100%`→`0%`, `alert`
at `≤ 20%`, derived from the same rounded used percentage so both modes flip
at the same usage point). Setting `rateLimitsTime: "elapsed"` displays
`clamp(durationMs - (resetsAt - now), 0, durationMs)` (`0m` up to `4h59m`
for `5h` and `6d23h` for `7d`)
and omits the parenthetical time for windows without a known fixed duration
(such as Kimi's monthly `1mo` window or fallback/custom windows lacking a
duration). Each host decides which readings are current or absent.

The [context fragment](src/render/fragments/context.ts) rounds the percentage
with no text suffixes and defaults unknown context readings to `ctx:0%` across
all hosts.

A whole-row freshness warning appends ` | ⌛stale` (` | !:stale` on WSL) to the
last available readings, using `sep` for the divider and `label` for the marker and text. Live rows use the full width without reserving space for the warning; when stale, the [formatter](src/render/freshness.ts) drops whole readings in the same `DROP_ORDER` priority to fit the warning (falling back to right-to-left trimming for untagged strings, and to the bare stale marker if even one reading cannot fit alongside it). Its structured entry (`renderParts` / `staleParts`) operates directly on rendered `{ key, text }` fragments so literal ` | ` inside external names is never split even under `NO_COLOR`. Missing individual metrics retain their
own display rules.

### Config

[Shared defaults](src/options.ts) and the Claude manifest agree on picker keys
and defaults. Both follow the shared key order in [the sample](vargus.sample.jsonc).
The shared `callCounts` setting controls the tool, agent and skill counts together.
The shared `includeSubagents` setting defaults to `true`, folding attributable
subagent tokens and call counts into session totals; setting it to `false` keeps
counts on the active conversation only.
The shared `rateLimitsPercent` (`"used"` or `"remaining"`, default `"used"`)
and `rateLimitsTime` (`"countdown"` or `"elapsed"`, default `"countdown"`)
options control rate-limit direction across all four hosts; invalid values keep
the defaults and trigger warnings in `vargus doctor` (and denials on direct
`/config` edits in Claude Code).
Codex's [startup hook option](src/hosts/codex/options.ts) defaults on.
Explicit activation or hook installation enables its tmux integration.

The recommended install runs from one checkout. Its optional
[`vargus.jsonc`](README.md#shared-configuration) supplies shared values, with
only the keys present overriding built-in defaults. The Node reader resolves
the path from its own module. Looking in the session's working directory
would select a different file when the user changes projects. Explicit option
files use the same comment-aware parser. Flags keep their argument order, and
OmO's saved session overrides remain the top layer for that session. Layer
merging ([`mergeOptionLayers`](src/options.ts)) lets an explicit higher-layer
`theme` override any lower-layer `customTheme` unless that layer also specifies
`customTheme`.

All four hosts apply edits and deletions to `vargus.jsonc` automatically while
running: Antigravity reads it on each subprocess invocation, and Codex, OmO
Native, and Claude Code poll raw file contents on their 1-second tick without
forcing a restart. Comparing raw file contents avoids coarse-mtime and equal-length
overwrite misses and follows symlinks. Invalid JSONC syntax in `vargus.jsonc`
(at startup or mid-edit) replaces the status line across all four hosts with a
width-fitted `[CONFIG ERR] vargus.jsonc: <reason>` tip in `alert` while
retaining the last valid options in memory (or defaults on cold load), logging
once per broken content in Claude, and automatically restoring the normal row
once fixed or deleted; explicit `--config FILE` CLI flags still fail fast. Each host
keeps its override layer (`--config`/`--theme` in Codex, `--config` and
`/vargus config` in OmO, locked rows and picker rewrites in Claude).

The Claude Code 2.1.323 `PluginOptions` declaration describes registration
values as “defaults filled in.” Its `ConfigKind` includes `'number'` for
settings such as the folder fold threshold. Its `config.set` declaration says
“`next(e)` resolves to `{ value }` once written.” In the 2.1.323 TUI,
overriding `config.list` changed the API result while the native panel still
displayed the saved choice. The built-in `config` and `reload-plugins`
commands both raised `command.run` in a throwaway plugin. VArgus synchronizes
unlocked file choices through `$.config.set` before opening the native panel.
It records prior native choices by checkout and key in `picker-backups.json`
in Claude's VArgus plugin data directory. Updates compare the original bytes
before publishing so sessions editing different keys preserve each other's choices.
The shell writer preserves literal backslashes in POSIX paths and converts
Windows drive separators for Git Bash. A Linux profile named `profile\west`
kept its backup and restored the previous theme after the shared key was removed.
Removing that key restores the fallback. A deliberate picker edit replaces
the fallback. The renderer reads the file at startup, on the 1-second poll (guarded by
`savingDepth` and `$.state` `saving` so it never races an in-flight `/config`
picker edit and leaves native picker rows untouched until `/config` opens), and
on the reload command, including when Claude keeps the loaded module. A picker edit stages a change beside
the destination, passes the event to Claude, and publishes the accepted value
after checking the original bytes. It changes one top-level value and preserves
unrelated settings and comments. A file edit from another session between
staging and publication requires a fresh read and merge. The native settings
supply the fallback for omitted keys. [Claude mod reference](https://code.claude.com/docs/en/plugins/mods/reference)

In a 2.1.323 throwaway directory plugin the native save reloaded the mod while
the setting hook was still running. The pending key in `$.state` lets the new
copy use Claude's accepted value during that handoff. Saving a value already
stored in Claude can also change the shared file without reloading the mod.
The running copy then updates its renderer and affected collectors directly.

Removing the VArgus marketplace in Claude Code 2.1.323 erased the plugin
data directory and native options while a `$.store` entry survived. With the
backup in the data directory, reinstalling the same checkout without the shared
file left the default Graphite theme in the picker. In a live two-plugin check,
a second plugin rewrote a shared Ember request to Daylight. The picker and row
used Daylight through a reload. VArgus remembers a rewrite with the shared value
that requested it and retires that association when the file value changes.

### Visual grammar

The row uses one compact layout across all four hosts:

```
~/proj/VArgus | opus:high(fast) | 5h:4%(4h37m) 7d:39%(5d6h) | ctx:20% | token:69.5k(99.4%, 48t/s) | session:24m | 🔧73 🤖2 ⚡1 | repo:VArgus | branch:main(wt:x) | ✗1 +2 !3 ?4 ⇡1 ⇣2 | ⌛stale
```

- **Dividers and spacing**: ` | ` (`sep`) separates fragments; a single space
  separates peer items inside one fragment (`5h:… 7d:…`, `🔧73 🤖2 ⚡1`,
  `+2 !3 ?4`).
- **Weight**: only `folder` is bold (`bold text`); every other fragment is
  regular weight.
- **Parentheticals**: attach directly to their value with no leading space
  (`opus:high(fast)`, `orchestrator(carbon)`, `5h:4%(4h37m)`,
  `token:69.5k(99.4%, 48t/s)`, `branch:main(wt:x)`,
  `branch:feat(rebase 2/3)(wt:w)`). Multiple `detail` items in one suffix join
  with `, ` (`(99.4%, 48t/s)`, `(carbon, fast)`).

| Pattern | Form | Tokens | Examples |
|---|---|---|---|
| Location anchor | path | bold `text` | `~/proj/VArgus`, `.../parent/leaf` |
| Key : identity | `key:value` | `label` prefix + plain `text` (detached `@` in `label`) | `repo:VArgus`, `branch:main`, `branch:@v1.0` |
| Key : reading | `key:value` | `label` prefix + `calm` or `alert` | `opus:high`, `5h:4%`, `ctx:20%`, `token:69.5k`, `session:24m` |
| Model without effort | `name` | `label` | `opus`, `orchestrator` |
| Secondary parenthetical | `(info)` attached | `detail` | `(carbon)`, `(argon)`, `(fast)`, `(ultrafast)`, `(4h37m)`, `(99.4%, 48t/s)`, `(wt:x)` |
| Git operation parenthetical | `(op)` attached | `alert` | `(rebase 2/3)`, `(merge)`, `(bisect)` |
| Icon prefix | `<icon><text>` (WSL `<char>:<text>`, see below) | `label` | `🔧73 🤖2 ⚡1` / `T:73 A:2 S:1`, `⌛stale` / `!:stale` |
| API error badge | `[API CODE]` | `alert` (in the rate-limit slot) | `[API 429]`, `[API AUTH]`, `[API ERR]` |
| Config syntax error | `[CONFIG ERR] file: reason` | `alert` (replaces row) | `[CONFIG ERR] vargus.jsonc: Expected ',' or '}'` |
| VCS status | `<mark><count>` | `add` (`+`, `⇡`), `del` (`✗`, `!`, `⇣`), `track` (`?`) | `✗1 +2 !3 ?4 ⇡1 ⇣2` |

All hosts select the WSL text fallback (`T:`, `A:`, `S:`, `!:stale`) only on WSL and ignore `WSLENV`: native Windows processes launched from Windows Terminal inherit `WSLENV` (such as `WT_SESSION:WT_PROFILE_ID:`) to forward variables into `wsl.exe`, which previously forced false text fallback on native Windows (`win32`) with PowerShell and `psmux` (clearing only `WSLENV` in the same native Windows process switched the preview from `T:73` to `🔧73`). The Node hosts ([`detectWsl`](src/node/wsl.ts), shared by Codex, OmO, Antigravity and `vargus themes`) require Linux (`process.platform === 'linux'`) plus `WSL_DISTRO_NAME`, `WSL_INTEROP`, or a `/microsoft/i` `os.release()` kernel string. The Claude mod ([`isWsl`](src/hosts/claude/register.ts)), which has no `process.platform` API, returns `false` on drive-path Windows environments (`USERPROFILE` a drive path without a `/` `HOME`, or a drive-path working directory) and otherwise checks `WSL_DISTRO_NAME`, `WSL_INTEROP`, or `/proc/version` matching `/microsoft/i`.

### Colours

[Themes](src/theme/index.ts) use 24-bit SGR styles and default to `auto`
(`agy-tokyonight` in Antigravity CLI, `codex-ink` in Codex CLI,
`claude-terracotta` in Claude Code, `omo-violet` in OmO Native).
Each palette in [palettes.ts](src/theme/palettes.ts) defines 9 tokens: `text`,
`label`, `detail`, `sep`, `calm`, `alert`, `add`, `del` and `track`, and
`PALETTE_POLARITY` (surfaced via `resolvePalette`) tags each bundled palette as
`dark` or `light`.
Every bundled palette follows the same 3-group data-first OKLCH rules, checked in
[theme.test.mts](tests/shared/theme.test.mts) across dark (`#181818`–`#282828`)
and light (`#ffffff`–`#f6f8fa`) background ranges:

- **5-step data-first tonal ramp (`text > calm > label > detail > sep`)**:
  strictly ordered by contrast against the worst-case background and sharing one
  theme hue family (hue spread `≤ 35°`; achromatic `C = 0` in `graphite`). In
  the coloured themes, `text` and `sep` stay near-neutral (`OKLCH C ≤ 0.03`),
  `calm` and `detail` carry a light highlight / soft shadow tint (`C ≤ 0.06`),
  and `label` carries the signature theme colour (`0.08 ≤ C ≤ 0.11`).
- **Contrast floors & polarity**: every dark-theme token is brighter than
  `#282828` and every `daylight` token is darker than `#f6f8fa`; on the
  worst-case background, every readable token (`text`, `calm`, `label`, `detail`,
  `add`, `del`, `track`) `≥ 4.5:1`, `alert ≥ 5.0:1` (and contrast `≥ del`), and
  `sep` stays between `1.4:1` (worst-case) and `2.5:1` (typical).
- **Alarm isolation**: `alert` is vivid red and the highest-chroma token on
  the row, with OKLCH chroma at least `2×` `del` and `1.5×` `label`.
- **Balanced VCS triad**: `add` (green), `del` (muted red) and `track` (distinct
  3rd hue) sit between `label` and `detail` in lightness and worst-case contrast
  with matched lightness (`spread ≤ 0.03`) and chroma (`spread ≤ 0.015`);
  conflicts (`✗`) stay on `del` ([vcs.test.mts](tests/shared/vcs.test.mts)).
- **Adjacent-pair separation**: 14 side-by-side token pairs (`text`–`calm`,
  `text`–`label`, `label`–`calm`, `calm`–`detail`, `label`–`detail`,
  `text`–`detail`, `label`–`alert`, `calm`–`alert`, `alert`–`detail`,
  `text`–`alert`, `del`–`alert`, `add`–`del`, `add`–`track`, `del`–`track`) meet
  `OKLab ΔE ≥ 0.08`.

The Codex TUI uses the terminal foreground for primary text, green for additions
and red for errors. The dark `codex-ink` palette uses cool gray for primary
text and follows those green and red roles. Its blue label (`#74a8e6`) takes its hue
from ChatGPT Blue 200 (`#63a8f8`), with OKLCH chroma reduced from 0.137 to
0.107 to fit the VArgus label range.
[Codex TUI style guide](https://github.com/openai/codex/blob/afe555b9d3e95b4f58b247212565070f1555bc5d/codex-rs/tui/styles.md) · [Codex accent definition](https://github.com/openai/codex/blob/afe555b9d3e95b4f58b247212565070f1555bc5d/codex-rs/tui/src/style.rs#L26-L30)

The dark `claude-terracotta` palette follows Claude Code's documented brand-accent,
text, success and error roles. Its `alert` uses the dark-theme error
`rgb(255,107,128)` (`#ff6b80`) reported by a third-party theme guide; `add` keeps
that guide's success hue, while `track` keeps Anthropic Blue's hue. Both VCS colors
are muted to the balanced VCS chroma band. The label starts from Anthropic Orange
`#d97757`, whose measured OKLCH lightness/chroma are 0.672/0.131; it is adjusted to
`#dd947d` (0.734/0.095) to fit the label band. The warm neutral ramp is hue-aligned
with terracotta rather than using Anthropic's Light and Mid Gray unchanged: their
measured hues are about 56–58° from the orange, beyond the 35° ramp limit.
[Claude Code colour tokens](https://code.claude.com/docs/en/terminal-config#create-a-custom-theme) · [Anthropic brand colours](https://github.com/anthropics/skills/blob/e4bb5d960d87126ff3b3a8af1a104b7db67560ba/skills/brand-guidelines/SKILL.md) · [Claude Code theme measurements (third party)](https://blog.vincentqiao.com/en/posts/claude-code-theme/)

The dark `omo-violet` palette follows the OmO / Senpi `dark` theme inspected in
the local source on 2026-11-28. In Senpi's
`packages/coding-agent/src/modes/interactive/theme/dark.json`, `"accent": "violet"`
resolves to `okhsl(295 50% 67%)` (`#a798d7`); success and error use
`okhsl(159 59% 67%)` and `okhsl(20 72% 67%)`. OmO's
`packages/omo-senpi/src/components/lsp/adapter/renderers-diagnostics.ts` combines
bold `toolTitle`, `accent` filenames and `muted` details. This supports a violet
signature rather than the blue accent of Senpi's separate `grok-night` theme.
The VArgus label is adjusted to `#ac9be0` (OKLCH 0.730/0.100/295°), with a
violet-tinted neutral ramp and a brighter coral alarm. The faintest readable
ramp token (`detail`) has 4.51:1 contrast against `#282828`. VCS colors keep
the source's green/red roles with balanced muted chroma; the blue `track` hue
is shifted from 232° to about 242° so its OKLab distance from `add` is 0.086,
above the 0.08 floor (the 232° candidate measured 0.077).

The palette registry uses own-property lookup (case-insensitive, collapsing
internal whitespace to hyphens so `agy tokyonight` resolves to `agy-tokyonight`).
`auto` resolves to the running host's palette (`graphite` when no host palette
is given), `resolveThemeOption` keeps `"auto"` canonical in Claude's `/config`
picker, and unknown names fall back to `graphite`.

An optional `customTheme` object in `vargus.jsonc` (parsed by
[`parseCustomTheme`](src/theme/index.ts)) overlays any subset of the 9 hex
tokens (`#rrggbb`, validated per token with malformed or missing entries falling
back to the resolved `theme`) and an optional `polarity` (`"dark"` or `"light"`,
defaulting to the base theme's polarity). Setting at least one valid hex token
resolves `resolvePalette` / `makeTheme` to `"custom"`, and `customTheme` is kept
outside `DEFAULTS` and `.claude-plugin/plugin.json` so Claude's `/config` picker
stays static while locked managed `theme` settings override checkout
`customTheme` and picker edits preserve it.

When a host sees a non-empty `NO_COLOR`, the theme returns plain text. Run
`vargus themes [NAME]` ([themes.ts](src/cli/themes.ts)) to preview bundled palettes
(`vargus themes auto` previews the four host palettes, tagged `(auto: <Host>)`;
when `customTheme` is configured in `vargus.jsonc`, `vargus themes` includes it
and `vargus themes custom` previews it alone)
in the terminal through the shared renderer; it separates palettes into dark and
light sections, forces each polarity's typical reference background (`#181818` for
dark, `#ffffff` for light) on swatch and sample rows with per-line SGR resets
when colour is enabled, and omits all escapes and padding under `NO_COLOR`. External
text passes through [control-character sanitization](src/render/text.ts) before
styling. The tmux output translates the renderer's styles without recursively
expanding content from paths or branches.

Element-to-token mappings follow the [visual grammar](#visual-grammar).
Readings with a threshold use two flat tiers (`calm` / `alert`):

- `ctx` flips at 80%; rate-limit percentages flip at `≥ 80%` in `"used"` mode
  and `≤ 20%` in `"remaining"` mode.
- `tokens` flips at `8.00M` (7,995,000 tokens, matching two-decimal `M` rounding
  from `7.99M` to `8.00M`) by default (`includeSubagents: true`) and at `2.00M`
  (1,995,000 tokens, rounding from `1.99M`) when `includeSubagents` is `false`.
- `session` age flips at 12 hours.
- Effort uses `calm` at or above the model's default and `alert` below it. An
  absent default uses `high`. An exact match to the baseline is `calm` even for
  an unfamiliar named level. Unranked or numeric values that cannot be compared
  use `alert`. The host supplies the baseline separately from the model's
  display name. [Model fragment and comparison](src/render/fragments/model.ts)

### Languages

[English labels](src/i18n/en.ts) define the keys used by fragments. Register a
complete label table in [src/i18n/index.ts](src/i18n/index.ts) to add a language.
The null-prototype registry and own-property lookup fall back to English for
unknown names. The [labels test](tests/shared/labels.test.mts) checks for
display text written directly into fragments.

### Repository readings

[Node VCS I/O](src/node/vcs.ts) ([Git](src/node/git.ts) and [SVN](src/node/svn.ts))
is shared by Codex, OmO and Antigravity. Claude uses its own
[Git and SVN collector](src/hosts/claude/collect/vcs.ts) through the mod API.
Pure Git porcelain and SVN XML/URL parsers live in [src/core/vcs.ts](src/core/vcs.ts).
Both Git readers use porcelain status with `GIT_OPTIONAL_LOCKS=0` and
`core.fsmonitor=false` to avoid rewriting the user's index or invoking its
filesystem monitor. The Node reader runs status, directory and remote checks in
parallel and waits for each before returning, even when status fails outside
Git. A Windows regression checks that the non-repository working directory can
then be removed immediately. When porcelain reports `# branch.head (detached)`, the
branch fragment uses the actual worktree's metadata to name the checkout and
show any in-progress operation. The `branch` switch controls this fragment
for both attached and detached checkouts. Older `detachedHead` settings are
ignored. The folder fragment keeps the session's working directory.

Hosts gate polling on the repository, branch and status switches. They poll
on a five-second baseline and hold off a slow walk by ten times its duration.
Claude, OmO (excluding `read` and `grep` tool completions) and Antigravity can
request earlier work after relevant tools subject to that hold. A directory or
worktree change invalidates old readings.
All four hosts fall back to local SVN XML in a working copy outside Git (Git
wins ties when nested), counting property as well as item status across the
four local marks (`✗`, `+`, `!`, `?`):

- `conflicted` (`✗`): `conflicted` and `obstructed` items, `props="conflicted"`,
  and `tree-conflicted="true"`.
- `staged` (`+`): `added` items only (SVN has no index, so `deleted` and
  `replaced` do not show in green `+`).
- `modified` (`!`): `modified`, `deleted`, `replaced`, `merged`, `missing`, and
  `incomplete` items, and property-only modifications (`props="modified"`),
  counted once per path.
- `untracked` (`?`): `unversioned` items.

The SVN branch label shows the name from the repository URL without a revision
suffix, for example `branch:trunk`.

## Codex CLI

- [Controls](#standalone-controls-in-official-codex)
- [Transcripts, views and drafts](#codex-transcripts-views-and-drafts)
- [Startup hooks](#codex-startup-hooks) and [footer control](#native-footer-control)
- [tmux ownership](#opt-in-tmux-row) and [Windows psmux](#native-windows-codex-and-psmux)

### Standalone controls in official Codex

Codex's shell-mode `!vargus` commands run the launcher against the stock TUI.
[Controls](src/cli/codex/control.ts) bind the shell's `CODEX_THREAD_ID` and a
specific Codex TUI to a background [worker](src/cli/codex/worker.ts). The
[pane resolver](src/outputs/tmux/target.ts) checks the process tree and
foreground application. A shared daemon can inherit another terminal's
environment, so `TMUX_PANE` alone is insufficient. Ambiguous manual targets
require `--pane` (with `SESSION:%ID` or `--session SESSION` when multiple
sessions share pane IDs, as in Windows psmux), and a non-default server
requires `--socket`.

A per-pane lock serializes controls. [State records](src/cli/codex/state.ts)
hold the target, worker identity and recovery data under the OS temporary
directory. Before stopping a worker, the control checks its PID and the
private token in its command line. Stopping a worker requests graceful exit
(`SIGTERM` on POSIX, or a token-scoped `.stop` file on Windows because
`process.kill(..., 'SIGTERM')` calls `TerminateProcess` without running the
worker's `finally` detach/cleanup), waits up to 6 s, and — after rechecking the
same PID and token — escalates to `SIGKILL` (waiting up to 2 s) if it does not
exit. A worker that times out during startup uses the same graceful stop path
(waiting up to 2 s before `SIGKILL` and cleaning up the `.stop` file in
`finally`), and failed startup runs `cleanupAbandoned()` (ignoring cleanup
errors so the original startup error is preserved) when the helper attached or
had to be terminated. Attachment ends through `off` or when the bound TUI exits.

`reload` validates and replays the root transcript before replacing the worker.
A recovery record retains the root, options and mode. Flags override retained
options in command order, and the original footer backups remain separate.
Workers also record which option keys were explicit. Both live 1-second
`vargus.jsonc` polling (via [`OptionsPoller`](src/node/options.ts)) and `reload`
reread checkout defaults for the remaining keys without clearing explicit
overrides. Live polling reconfigures `codexLine`, theme, VCS polling, and
subagent folding in place without restarting the worker or discarding paused
draft snapshots. Older snapshots retain their effective values because they
contain no record of which keys were explicit.
An interrupted manual `off` still suppresses reactivation. A worker without
reload metadata needs an `off` and `on` with the original options.

### Codex transcripts, views and drafts

[Transcript resolution](src/hosts/codex/rollout.ts) prefers the path reported
by read-only `thread/read`. It checks the real path under the selected home's
`sessions` directory and the first record's thread ID. Filename lookup is a
fallback when the RPC fails and either one candidate matches or a rotated
continuation chain (`-<threadId>_<uuid>.jsonl`) resolves unambiguously by
`history_base`, header timestamps, or UUIDv7 ordering, without picking an older
same-thread file by name or mtime alone. A reported path that fails validation
fails activation.

[View selection](src/hosts/codex/views.ts) considers the bound root and its
known children (keeping internal `guardian` review rollouts in a separate map
outside `known`, `family()`, footer settings preloading, and restoration
candidates). An exact visible UUID can select a known log. The first-field
exception for clipped footers requires a saved Thread ID in that position and
a complete ID. Other positions require an unclipped footer with one UUID.
`session-id` is the legacy alias of `thread-id`. Otherwise selection uses the
complete contextual Main or agent-path label (including alongside `Shell mode`
when the composer is in `! ` shell mode), with an empty primary composer
as the root fallback. Labels in titles, ambiguous agent paths and clipped or
foreign identifiers cannot establish a different thread.

An unidentified ordinary draft or a side chat (`/btw` or `/side`) may hold
the last confirmed snapshot. Readings and time stay frozen while the row reflows
using the normal width rules.
Empty-composer footer reading requires a leading separator row (blank line on
Codex `<= 0.173.0` or column-0 `─` horizontal border on `0.174.0`) and collects
up to 3 contiguous footer rows while rejecting indented draft rules; draft
recognition accepts column-0 separator borders, unnumbered and numbered
`/btw` side-chat hints (`Side [N/M ]from main|parent thread ...` with optional
trailing mode badge such as `Agent`), and post-`/btw` main- and subagent-composer
hints (`^/ for side`). Non-empty, non-draft `› ` prompts require a live bold,
un-dimmed, un-reversed arrow.
An ordinary draft shows the normal row unless the last read of its source failed.
A side chat marks the held readings stale because they belong to another view.
The current view remains unknown and
`status` identifies the source of the held readings. An unrecognized popup,
foreign ID or clipped ordinary draft blanks the row. At an empty composer,
a blank row releases ownership and discards the snapshot. Reload also needs
a new confirmed view. View selection for display and admission for changing
the footer are separate checks.

### Codex saved-log collector

Each visible thread has a JSONL reader and collector. The reader gates line
scanning on newline arrival per chunk (both in `RolloutReader` and in plain or
zstd first-line header reads via `readFirstRolloutLine`) and keeps partial UTF-8 and incomplete
records between polls. It uses the saved
`subagent_history_start_ordinal` in paginated child histories to skip inherited
activity while retaining inherited skill catalogs for later reads. A
paginated reader with a valid boundary stops if a later ordinal is invalid, and
a replaced transcript (`size < offset`) or a corrupt or malformed complete
JSONL record latches its error so later polls or file growth cannot resume past
broken framing. Unsupported mixed histories can yield an identity error and lose
attributed agent and skill counts; later polls still drain any complete buffered
records even when file size has not changed. The row only replays data the
engine saved.

With `includeSubagents: false`, or when both `tokens` and `callCounts`
are `false`, the worker polls only the displayed thread and skips `.jsonl.zst`
discovery for unrelated background children so they are not decompressed, while
still resolving the displayed thread's own compressed segments and
`history_base` chain (passing the active `selected` thread to `Views.refresh`,
retaining verified in-window children in `known` via `deferredCompressed` when
their `.jsonl` compresses while another view is active, and triggering an
immediate refresh via `hasUnresolvedHistory` when switching to a child with an
unresolved `history_base` or deferred `.jsonl.zst`). With
`includeSubagents: true` (default) and `tokens` or `callCounts` enabled, the worker also
discovers and polls saved descendant threads of the viewed thread
(`Views.descendants`), plus subtree `guardian` review rollouts (`Views.guardiansFor`
when `tokens` is enabled), including zstd-compressed `.jsonl.zst` rollouts produced
by Codex compression, without creating per-descendant VCS pollers or resolving
descendant model defaults. Across a 2026-12-04 audit of all 413 local Codex
rollouts (`0.142.3`–`0.173.0`), 283 were `source: { subagent: { other: "guardian" } }`
reviews carrying top-level `parent_thread_id` (37 under `thread_spawn` children,
257 compressed `.jsonl.zst`, 46 with `subagent_history_start_ordinal > 0`, 283/283
attributable through `RolloutReader` totaling `18,446,336` uncached+output
tokens), with no other `source.subagent.other` kind present. Guardians keep the
same `.jsonl`/`.jsonl.zst`, rotation, and distinct-stem ambiguity rules as
descendant views, fold `tokens` only (zeroing `tools`, `agents`, and `skills`) in
`foldDescendantCounts`, stay excluded from `Views.known`/`family()`/`restoreCandidates()`,
and are skipped by `worker.ts` (avoiding full-file polling and decompression
when `options.tokens` is `false`, while `Views.refresh(true)` still reads the
first-line header of new `.jsonl.zst` files once to classify them; `includeSubagents: false`
or setting both `tokens` and `callCounts` to `false` skips `.jsonl.zst` discovery
for unrelated background children and guardians while still resolving the bound
root, a selected child, and `restore`-mode pending backup targets). `Views.refresh` treats `<stem>.jsonl` and
`<stem>.jsonl.zst` as one logical history (preferring `.jsonl` while both
coexist and switching to `.jsonl.zst` once the plain file disappears, without
marking it ambiguous) while still rejecting genuinely distinct stems, role
conflicts (guardian vs `thread_spawn`), or unorderable continuations for the same
non-root thread ID. Across the 413 audited rollouts, all 3 multi-file threads
(`01a1edd5` on `0.169.1`, `01a1f232` on `0.170.0`, `01a20796` on `0.171.0`) and
all 3 `-<threadId>_<uuid>` continuation files carried `payload.history_base`; live
`codex 0.173.0` `app-server --stdio` `thread/revert` probes further established
that reverting before Turn 2+ emits a timestamped `-<threadId>_<uuidv7>.jsonl`
continuation whose `session_meta` sits at `ordinal = end_ordinal_exclusive` with
`payload.history_base = { thread_id: <prevSegmentKey>, end_ordinal_exclusive, end_byte_offset }`,
whereas reverting before Turn 1 starts at `ordinal: 0` with no `history_base`
and a newer timestamp, and continuation files carry cumulative token totals
forward without repeating earlier `startedAt`, `item_completed` tool/agent
events, or skill catalogs/injections. `Views.refresh` collects segments
order-independently and updates active root (`activeRootRealStem`, preserving
initial pinned-root matching and `refresh(false)` `.jsonl.zst` tracking) as well
as child and guardian views along unambiguous `history_base`/timestamp/UUIDv7
chains; `RolloutReader` replays `history_base` prefixes (`ordinal < endOrdinalExclusive`)
across plain and `.jsonl.zst` segments (sharing chunked plain/zstd streaming and
UTF-8/JSONL line parsing via `LineDecoder`, `readPlainChunks`, and
`streamZstdFrame`) before tailing the active file. During normal `on`-mode
refreshes, when the reported root rollout sits under a `YYYY/MM/DD/` session
subfolder, `Views.refresh` starts from one day before the active root's folder
date, resolves filename-matched `-<threadId>` / `-<threadId>_<uuid>` segments
for active `history_base` chains (admitting compressed segments only for the
root, currently displayed thread, or pending restore targets when
`includeCompressed` is `false`, keyed per thread/compression allowance in
`checkedOlderChains`), and recomputes `familyCutoff` to one day before the
earliest retained active root segment's folder date whenever that chain
changes (updating `activeRootRealStem` first). Older continuations expand the
window so earlier children and `guardian` reviews are discovered while keeping
older unrelated archives pruned; a full revert before Turn 1 (`ordinal: 0`, no
`history_base`) narrows the window, evicts out-of-window family members and
header cache entries (preserving older `history_base` prefixes still referenced
by in-window active threads), and scopes chain resolution to active segments so
obsolete continuations do not re-pull evicted bases. `restore` mode scans all
dates, resets refresh pacing on transition, passes pending footer backup IDs as
`extraTargets` to `Views.refresh` so compressed pending children (and any
missing compressed ancestor views needed for family-local `path` labels) are
filename-matched and header-verified without opening unrelated `.jsonl.zst`
archives, and returning from `restore` (`includeOlder: true`) to date-bounded
`on` mode—or removing a non-root log—evicts out-of-window/vanished non-root
entries from `known` and `guardians` while keeping `this.root`, an in-window
`displayedThread` (stale-reading retention until switching away or falling out
of window), and any in-window child whose matching `.jsonl.zst` remains present
under `includeCompressed: false` until visited or removed.
`RolloutReader`
(with worker `Views.refresh` pacing every 3 s in steady state and immediately on
an unidentified view after 1 s) validates RFC 8878 frame, block and checksum spans on the
open descriptor and streams each validated data frame through
`zlib.createZstdDecompress` into the existing JSONL and paginated ordinal parser
(covering multi-frame and skippable-frame files and catching premature EOF and
trailing non-zstd bytes that Node 24's single-frame `node:zlib` zstd stream
otherwise stops on or ignores), caches completed replay by `(ino, mtimeMs, size)` so
unchanged cold children are not re-decompressed on later polls, preserves
remaining decompressed records after a foreign `session_meta` so a directly
viewed mixed `.jsonl.zst` drains them on the next poll without re-decompressing
(matching plain JSONL while keeping `attributable: false` for descendant folding),
and latches replacement or decompression/JSONL errors. The worker's `RolloutReaderCache` replaces a cached
reader (and its view line closure) when `view.file` changes, an unresolved
(`!prefixesReady`) prefix changes, or `view.prefixes` introduces a previously
unreplayed prefix segment (while leaving already-replayed readers intact and
avoiding re-decompression if a replayed prefix later compresses to `.jsonl.zst`
or disappears). Each attributable descendant's tokens, tools, agents
and skills fold into the rendered row and paused draft snapshot without mutating
the viewed collector (with subtree `guardian` reviews contributing tokens only when `tokens` is enabled). Ephemeral, ambiguous, unreadable, corrupt, replaced and
unpaginated mixed-history descendants are skipped so inherited parent activity
is never double-counted. Context, cache hit %, output speed (`t/s`), model,
effort, Fast mode, session age, rate limits and VCS remain on the viewed thread.

[The collector](src/hosts/codex/collect.ts) takes cumulative uncached input
plus output as the maximum of `event_msg: token_count.info.total_token_usage`
and `token_usage_record.payload.thread_token_usage` (respecting the owning
`thread_id` and paginated `ordinal >= subagent_history_start_ordinal` guards
while keeping legacy `token_count`-only rollouts intact). A 2026-12-04 audit of
all 413 local Codex rollouts measured that on `0.171.0` compacted rollout
`01a20796` (and its rotated continuation), compaction wrote `276,939`
uncached+output tokens (`281,922` input, `7,168` cached, `2,185` output) into
`token_usage_record.payload.thread_token_usage` that
`token_count.info.total_token_usage` permanently omitted (`1,107,577` vs
`830,638` at end of `01a20796` and `1,501,265` vs `1,224,326` after rotation),
while across the 396 rollouts with `token_usage_record` (`0` missing or
non-monotonic `thread_token_usage`), `thread_token_usage` matched
`total_token_usage` with `0` mismatches outside `01a20796` and its rotated
continuation. Across 107 audited paginated rollouts (`0.142.3`–`0.172.0`: 102
with post-`historyStart` `token_usage_record`, 1 `0.156.1` with pre-`historyStart`
records only, 3 `0.142.3`–`0.144.1` `token_count`-only, and 1 with zero usage
records), `thread_token_usage` matched `total_token_usage` on all 102
post-`historyStart` `token_usage_record` rollouts with `0` mismatches (`0`
pre-`historyStart` usage records across all 63 `0.169.0`–`0.172.0` rollouts,
and `0` mismatches against summed post-`historyStart` step `usage` outside 5
`0.167.0` rollouts whose inherited pre-`historyStart` `token_count` is skipped by
`ordinal < historyStart`). `cacheHitPercent`, `contextPercent`,
`last_token_usage`, and fallback rate detection remain driven by `token_count`:
it divides `last_token_usage.cached_input_tokens` by `last_token_usage.input_tokens`
in the selected log. A Codex 0.170.0 localhost probe recorded zero for
missing cache details and repeated the preceding counters when a response
omitted usage entirely. After new model output, a repeated cumulative input
count cannot establish a fresh cache reading. For output decode speed (`t/s`),
a Codex 0.171.0 localhost probe verified that `item_completed` records for
`Reasoning` and `AgentMessage` carry millisecond `started_at_ms` and
`completed_at_ms` excluding TTFT, while `token_usage_record` carries
per-response `usage.output_tokens` (including `reasoning_output_tokens`) before
tool execution. [The rollout reader](src/hosts/codex/rollout.ts) spans
`Reasoning`, `AgentMessage` and `Plan` `item_completed` timestamps, extends the
end to any trailing client tool-call `response_item` timestamp
(`function_call`, `custom_tool_call`, `local_shell_call`) when an earlier item
established the stream start, and pairs that window with `token_usage_record`
(falling back to fresh cumulative `token_count` output when no
`token_usage_record` appears). Pure tool-call-only steps have no recorded
stream-start timestamp and single-chunk bursts record 0 ms, so both preserve
the previous rate; responses without usage, compaction, model switches and Fast
tier toggles clear it. The context gauge uses the last context
reading with Codex's baseline allowance, and compaction clears that reading.
Quota selection prefers the active model's exact recorded slug, then the
general Codex bucket. Labels follow the recorded window duration, falling back
to `1st`/`2nd` when missing or non-positive.

### Codex startup hooks

[Setup](src/cli/codex/setup.ts) adds `SessionStart` and `UserPromptSubmit`
callbacks in `hooks.json` using the resolved `vargus` PATH launcher when it
points to this checkout (falling back to `<checkout>/bin/vargus` otherwise). It
retains existing callbacks and their arguments.
Removal preserves retained callbacks' positions, refuses a mixed group when
removal would shift one, and removes `<CODEX_HOME>/vargus/autostart` (plus empty
`<CODEX_HOME>/vargus`) once hook removal succeeds. Codex 0.169.1 marked an
unchanged command as modified after a position shift. Trust belongs to Codex's
review UI.

In a live Linux probe on Codex 0.172.0 with tmux 3.5a (shared-daemon and
`--no-daemon` modes, 2026-11-28), removing `hooks.json` entries and
`vargus/autostart` while a TUI stayed open kept no permanent error or lost
history: if another prompt was sent before exit, the open TUI's cached
`UserPromptSubmit` hook reactivated VArgus once and recreated empty
`vargus/autostart`, whereas `/exit` (even without `!vargus off`) restored the
tmux bar and `codex resume` restored the conversation history and native footer
with VArgus off.

The [hook](src/cli/codex/hooks.ts) requires an event transcript that matches
the engine's current path and one matching footer below an empty composer.
`SessionStart` retries within a fixed deadline.
`UserPromptSubmit` covers loaded-thread resumes and skips early for a hidden ID
or a manual-off marker. Admission rechecks the footer and TUI identity under
the pane lock. The callback captures control stdout so it stays out of model
context. In the checked TUI, activation occurs after the first normal prompt.

Manual `off` records suppression per thread and TUI, including before a
first callback. `on` clears it. The [startup state directory](src/cli/codex/startup.ts)
enables this coordination. The callback owns the bounded scan.

### Native footer control

[Saved footer settings](src/hosts/codex/footer.ts) come from the effective
workspace config through read-only `config/read`. The worker preloads known
workspaces and retains each thread's original selection before clearing its
footer. Unset settings restore the built-in layout. Explicit empty settings
stay empty. Restoration uses saved settings because session-only changes
and startup overrides cannot be read back reliably.

The worker uses session-only `/statusline` commands. It requires a recognized
empty composer, checks the bound view and TUI process, and verifies the exact
command and cursor before Enter. A command that would wrap is refused before
keys are sent. A visible native error makes delivery inconclusive and keeps
the backup. The [input adapter](src/outputs/tmux/input.ts) sends neither
navigation nor erase keys. Concurrent typing and navigation can race the
observations. Saved `config.toml` stays outside this path.

`off` detaches the row immediately. The worker restores backed-up views as
they are visited with an empty composer, including earlier roots in the same
TUI. It exits when the backups are done or the TUI closes. A crash can leave
backups. If the transcript becomes unreadable, `off` can clean up abandoned
row ownership while leaving footer restoration pending.

### Codex model names and call counts

Known GPT families use [short labels](src/hosts/codex/display.ts). The
[model default lookup](src/hosts/codex/model-defaults.ts) matches the raw
slug for OpenAI threads using the workspace's configured model catalog, or
the home cache when no catalog is configured. Fast is the saved thread's
`priority` or legacy `fast` tier, displayed after effort. This describes
the saved selection.

Tools count completed visible items and exclude user-shell controls. Agents
count recorded starts. [Skill counting](src/hosts/codex/skills.ts) uses marked
instruction injections or successful recognised reads of catalogued
`SKILL.md` files, deduplicated by path and turn. Replay interprets `file://`
paths on the current platform, including UNC paths on Windows. By default
(`includeSubagents: true`), the viewed thread sums attributable descendants
(Main shows the whole saved family; a child view shows its own subtree; internal
`guardian` review sidecars contribute tokens only under `tokens: true` without
adding tools, agents, skills, or view entries);
`includeSubagents: false` keeps parent and child counts separate.

### Opt-in tmux row

[The tmux adapter](src/outputs/tmux/client.ts) stores a row per pane and uses
the active pane for content. Ownership includes every pane in the selected
window. On POSIX, the adapter adds a row ahead of the original status rows,
preserves the status position, and switches the height on window and pane
changes. Unowned windows use their original layout. Nonempty rows reserve
two leading spaces in the width budget.

A session lock serializes owner changes and remembers original overrides,
including inherited settings. Cleanup restores settings still owned by
VArgus and preserves later user changes. The last owner releases the added
layout. Dead-owner pruning on subsequent controls recovers abandoned rows.
The adapter refuses to overwrite a full status bar or reset a live owner.

On POSIX, `PaneInput.snapshot()` also captures `#{window_width}` and the worker
applies the same 500 ms steady-state polling (once the active view's footer is
suppressed) and 3 s unchanged-update skipping (clamped to keep renewals within
`REFRESH_GRACE_MS`), while `TmuxOutput` batches POSIX setup, client refreshes,
and `clearOwner` writes into single `;`-separated invocations, appends a
uniquely prefixed `list-clients` query to POSIX `update()` pane-option writes
(parsing only those prefixed records so option-hook stdout is ignored, while
still listing and refreshing attached clients when no options changed), and
queries only the five VArgus pane-local option names (`@vargus_line` and
freshness options) via one batched `show-options -p -q` invocation in
`attach()` before modifying the session layout, fetching raw `-v` values only
for present overrides and rolling back the session layout if a post-layout
attach step fails. Each successful row update publishes a pane-local deadline five seconds ahead,
rounded up to the next Unix second, and a width-fitted stale row. The status
format compares that deadline with the multiplexer’s clock on redraw. Held
draft readings renew the deadline. A read error for the same identified view
leaves its existing deadline to expire. Empty rows clear it. The bar keeps its
existing redraw interval. The Windows scalar header and appended layout have
separate deadline fields so only the VArgus row can select the stale text.

### Native Windows Codex and psmux

Windows uses CIM process ancestry and psmux `dump-state` for pane and cursor
observations. Because psmux 3.4.0 runs a separate server per session with
independent `%1`/`@1` IDs while reporting one shared default `#{socket_path}`,
Windows targets carry `session` (`#{session_id}`) in their control/footer
state keys and route every psmux option, hook, `dump-state`, `display-message`,
`list-windows`, and `refresh-client` call explicitly with `-t <session>`,
`-t <session>:<pane>`, or `-t <session>:<window>` (`display-message` uses
`-t <session>` because `-t <session>:<pane>` fails in psmux 3.4.0); `send-keys`
targets `-t <session>:<window>.<pane>` using the active window ID reported by
`dump-state`. Inside a psmux pane `$env:TMUX` carries a synthetic
`/tmp/psmux-<pid>/default,...` path rather than `#{socket_path}`, so
`vargus tmux-reset` resolves the canonical socket and session via
`tmux display-message -p '#{socket_path}|#{session_id}'` before resetting.
The built-in bar supports VArgus as a scalar header with
native information below. Existing custom rows, window-local styles and
asynchronous formatters keep their native layout with VArgus appended.

psmux 3.4.0 cannot read back every raw status format. The adapter validates
its own slot before reuse and keeps unknown slots intact. It restores only
owned scalar values and row heights. In-server window hooks adjust height
synchronously while `update()`, `reconcile()`, and legacy `select-rows.mjs`
callbacks reconcile drift under the lifecycle lock. This preserves user hooks
and handles window changes that bypass a callback (in psmux 3.4.0 `20aa1d7`,
pane-targeted `select-window -t %pane` routes through `FocusPane` without
firing `after-select-window`). Because each `tmux.exe`
spawn and `;` subcommand on Windows psmux incurs process and IPC overhead,
the adapter batches session/global-window/window-list/metadata reads (adding
`show-options -v status` because psmux's `show-options` listing flattens
numeric heights `2`..`5` to `on`, and parsing `show-options -p` unquoted
because psmux 3.4.0 emits unquoted pane-local options only, whereas session
`show-options` wraps string values in outer `"`), paces per-window
`show-options -w` local-override checks in `update()` to every 10 s unless the
window list changes (while still checking global `#(...)` shell formatters in
memory on every update) with a per-window fallback if a window closes mid-check,
registers only the 9 window/ownership-changing hooks (`after-select-window`,
`after-new-window`, `after-kill-pane`, `after-break-pane`, `after-join-pane`,
`after-swap-pane`, `window-unlinked`, `pane-exited`, `client-attached`) using
in-server `if-shell -F` commands (zero subprocesses on window switches, replacing
the earlier `run-shell -b` → `pwsh.exe` → `node.exe` `select-rows.mjs` callback),
batches setup/restore/`clearOwner` option writes, and skips lock acquisition in
`update()` when the snapshot shows height and scalar options already
reconciled. Each in-server hook is gated on `@vargus_native_hooks` (cleared first
in `restore()` so any hook retained after late literal-name ambiguity becomes an
instant no-op, while `@vargus_native_height` is cleared only after `status` is
restored so interrupted cleanups remain retryable) and switches via `#{m/r:[^ ],#{P:#{@vargus_owner}}}`: in scalar
mode it guards `status-left` live with `@vargus_native_layout` and exact raw
matches against `@vargus_original_left` / `@vargus_applied_header` (preserving
user `status-left` edits immediately and stopping scalar writes automatically
after `nativeAppendFallback()`), and non-hidden layouts guard `#{status}` == `on`
live (preserving user `status off` edits immediately). Because psmux 3.4.0
`format.rs` reports `#{status}` only as `on`/`off` (flattening `2`..`5`) and omits
`#{status-left-length}`/`#{status-right-length}`, numeric height and length edits
are guarded by `@vargus_native_height`, `@vargus_native_llen`, and
`@vargus_native_rlen`, which `update()` and `reconcile()` release once observed
(and `detach()` checks `show-options -v status` directly; an immediate switch
before the next tick can still revert a manual `status 4`, a manual `status on`
from a hidden bar, or a length change). On
Windows, `PaneInput.snapshot()` also exposes single-pane `dump-state`
`layout.cols` as `windowWidth` (falling back to `output.width()` on splits) and
marks `inactive: true` when `dump-state` omits the target pane (an inactive
window); while `inactive`, the Codex worker holds 500 ms steady polling, skips
`views.refresh()` and blanking `@vargus_header` (keeping the pane's last row
intact without renewing its freshness deadline), calls lightweight
`output.reconcile()` on entry and every 3 s for unhooked routes, and forces an
immediate render/deadline renewal on return. Otherwise the Codex worker skips
redundant unchanged `output.update()` calls for up to 3 s (clamped within
`REFRESH_GRACE_MS = 5000 ms`) while relaxing steady-state `dump-state` polling
to 500 ms (keeping 250 ms during footer suppression/restoration and 50 ms
IPC/stop checks). On a 3-window Windows psmux 3.4.0 scalar bar (2026-12-02,
Windows 10.0.26300, Node 24.21.0), batching, 10 s window-check pacing, and the
9-hook trim reduced `attach()` from 3,709 ms / 50 spawns (~2.2 s / 22 spawns
after initial batching) to 2,108 ms median (1,928–2,227 ms, 3 runs) / 19 spawns,
and steady-state scalar `update()` (+1 s) from 1,108 ms / 17 spawns (~450 ms / 4
spawns after initial batching) to 334 ms median / 3 spawns within the 10 s hold
and 480 ms median / 4 spawns across a >10 s window check (176 ms median / 2
spawns in appended mode, 0 locks when reconciled), with `detach()` at 1,922 ms
median / 22 spawns (including 1 batched `clearOwner` write), and defaulting
`NODE_COMPILE_CACHE` in `bin/vargus.cmd` cut minimal `vargus statusline` startup
(interleaved medians of 7 runs) from 261–275 ms to 218–227 ms (196 ms to 132 ms
invoking `node src/cli.ts statusline` directly). On a 2-window Windows psmux
3.4.0 (`20aa1d7`) scalar bar (2026-12-03, Node 24.21.0), replacing `run-shell -b`
`select-rows.mjs` (which spent 363.1 ms median in `pwsh.exe` startup alone) with
in-server `if-shell -F` hooks reduced window-switch reconciliation from
756–820 ms (`codex -> agy`, 3 rounds) and 671–771 ms (`agy -> codex`, 3 rounds)
to 127 ms median (121–128 ms, 5 rounds) and 123 ms median (121–126 ms, 5 rounds)
including the two `tmux.exe` CLI calls (`select-window` + `dump-state`), vs
122 ms median (122–127 ms, 5 rounds) with no hooks (~1–5 ms server-side hook
overhead, 0 subprocesses). The platform-independent
[psmux contract tests](tests/outputs/tmux/psmux-mock.test.mts) exercise these
branches through fixtures. [Windows psmux](tests/outputs/tmux/psmux-windows.test.mts)
and [Codex](tests/codex/e2e/windows-codex.test.mts) tests exercise the real
adapter when native tools are available.

## OmO Native

[Registration](src/hosts/omo/register.ts) mounts only in the native TUI.
[Output](src/outputs/omo.ts) owns the below-editor widget and replaces the
entire native footer, including extension statuses. Disabling or disposing
the extension restores the built-in footer and stops its timers and
subscriptions. Other native widgets and dialogs still belong to OmO.

In OmO 5.1.92 (Senpi `2026.11.29-2+`, and guarded against synchronous access
by `SessionReadNotAwaitedError` in Senpi `2026.12.1-2+`), `SessionManager` body
reads (`reduceHistory`, `getEntry`) return Promises, while `getHeader` and
`getSessionId` stay synchronous; Senpi also guards retired `ctx` getters and
`pi` actions with `StaleExtensionContextError`. [Contracts](src/hosts/omo/contracts.ts),
[collect.ts](src/hosts/omo/collect.ts) (`collectOmo`, `collectOmoHistory`,
`collectOmoAgents`, `collectOmoSubagentSkills`, `collectOmoSpawns`), and
[register.ts](src/hosts/omo/register.ts) plain-`await` `reduceHistory` and
`getEntry` so both Promise-returning and legacy synchronous hosts/mocks work
without version detection. `session_shutdown` stays synchronous to satisfy
Senpi's retirement sequence, incrementing lifecycle and session generation
counters before teardown so suspended `start()`, `session_tree`, and `/vargus`
continuations discard stale completions. `instance.update()` serializes
overlapping refreshes and OR-coalesces `forceVcs`/`forceSubagents` flags into a
single follow-up pass; structural `SessionDisposedError` and
`StaleExtensionContextError` checks (`error.name`, preserving the dependency-free
source-only loader) retire the mounted instance cleanly without unhandled
rejections, while async `OmoKimi`, `OmoSubagents`, and `OmoVcs` chains attach
`.catch(() => {})` and recheck collector identity plus cached `currentProvider`.

[History reducers](src/hosts/omo/collect.ts) fold persisted main-session
assistant entries across branches and compaction history. Tokens sum
uncached input, cache writes (`cacheWrite`) and output across both main sessions
and child JSONLs (excluding `cacheRead` and embedded tool-result usage), matching
OpenAI, Gemini and direct Kimi non-cache-read prompt accounting. The latest
assistant request supplies cache reads
divided by the sum of input, cache reads and cache writes. Removing an observed
edit copy also removes its cache reading. For output decode speed (`t/s`),
[registration](src/hosts/omo/register.ts) observes live `message_start`,
`message_update` and `message_end` events with `performance.now()`, timing from
the first content stream event (`thinking_start`/`thinking_delta`,
`text_start`/`text_delta`, `toolcall_start`/`toolcall_delta`) to the last
(`*_delta`/`*_end`) so pre-TTFT time after `message_start` is excluded. A
2026-11-22 localhost probe on OmO 5.1.61 verified that `message_start` precedes
TTFT on `openai-responses`, that both `anthropic-messages` and
`openai-responses` bracket the decode window accurately through
`message_update`, and that `usage.output` already includes `usage.reasoning`
(matching `totalTokens`). Because persisted JSONL records only
`ThinkingContent` start/end times and not text or tool stream starts, `t/s` is
live-only and starts omitted after `/reload` or `/resume` until the next
streamed reply. Observed assistant edits keep the prior rate; model switches,
compaction and non-edit tree navigation clear it. Tool counts use outer calls, and
agent counts use distinct task IDs from accepted spawns, excluding confirmed
pre-launch refusals (`status: "error"` with a pre-launch `failure_kind` such as
`model_unavailable`, `tools_unavailable`, `depth-exceeded`,
`session-create-failed`, `host_unavailable`, `session_unavailable` or
`isolation_unavailable`, or `model_chain_exhausted` carrying an explicit
model-admission `failure_reason` from `MODEL_START_FAILURE_REASONS` —
`model_not_in_child_profile`, `catalog_probe_timed_out` or
`catalog_probe_failed` — and no `child_session_id`, `run_stats`,
`effective_model`, `host_session`, `pid` or positive `prior_runs_cost_usd`)
while preserving tasks that ran and later failed (bare `status: "error"`,
`child-unresponsive`, mid-turn `model_chain_exhausted` without an admission
`failure_reason`, or an earlier accepted run under a reused task ID).
Main-session skills lack a canonical load receipt (`SKILL.md`
reads and skill catalogs do not establish a skill load); accepted `task` spawn
receipts carrying `skills.resolved` (single `details.skills.resolved` or
per-item `details.items[].skills.resolved`) are attributed to the accepted child
in `subagentSkills` and `spawnReceipts` (keyed by `(task_id, skill_name)` so
replayed receipts or repeated names on the same child cannot increment twice,
separating provisional receipts without launch facts — `status: "pending"`,
`"running"`, `"paused"`, or bare `"error"` without `failure_kind` — by
`run_epoch` from confirmed runs while failing closed on malformed `run_epoch`,
excluding `skills.missing`, `skills.rejected`, confirmed pre-launch refusals
and older receipts without `skills`) and folded only when
`includeSubagents` is enabled.
For a native assistant edit that copies usage,
registration writes a receipt naming the new entry. Older unobserved copies
remain in the total, and equal usage amounts alone do not identify copies.

With `includeSubagents: false`, or when both `tokens` and `callCounts`
are `false`, OmO performs no task-store disk I/O and keeps tokens, tools and
agents on the main session. With `includeSubagents: true` (default) and `tokens` or
`callCounts` enabled, [subagents.ts](src/hosts/omo/subagents.ts) asynchronously
reads OmO's on-disk `senpi-task` store (`tasks/*.json` for session-tree links and
`children/<taskId>/sessions/<taskId>/*.jsonl` across live and revived runs).
Store resolution mirrors OmO's config and state-directory rules: it reads user
(`$HOME/.omo`) and farthest-to-nearest non-symlinked project `.omo`
`omo.jsonc`/`omo.json` layers up to the home and account-home boundaries (with a
self-contained comment and trailing-comma JSONC parser, per-layer `[senpi]` to
`[native]` canonicalization, and `profiles` overlays from `OMO_PROFILE`,
`OCX_PROFILE` or `OPENCODE_CONFIG_DIR`) for an explicit `task.state_dir`;
otherwise it adopts a populated legacy `<cwd>/.omo/senpi-task` read-only without
writing `.in-project`, or falls back to
`<agentDir>/projects/<projectStateKey(cwd)>/senpi-task` (`OMO_CODING_AGENT_DIR`,
`SENPI_CODING_AGENT_DIR` or `PI_CODING_AGENT_DIR`, else `~/.omo/agent`).
Task records are cached by `(ino, mtimeMs, size)`, skipping `*.json.expunging`
tombstones and invalid `task_id` values; fixed-point session-tree closure admits
direct children, nested descendants, DAG nodes, team members and workpool tasks
matching `parent_session_id` or `root_session_id`, excluding confirmed
pre-launch refused task records from `taskIds` unless recorded child work
exists (matching the same narrow predicate used for spawn receipts) and
carrying each confirmed refusal's `[run_start_epoch, notification.run_epoch]`
fence in `SubagentSnapshot.refusedTasks` so provisional spawn receipts without
launch facts (queued `pending`, slow-admission `running`, held `paused`, or
bare foreground-batch `error` without `failure_kind`, in parent history or
nested child JSONLs) for the same task and
run are reconciled away along with their provisional skills while retaining
previously launched runs under a reused task ID. The collector remembers observed
refusal ranges in memory for the current mounted widget, session, working
directory and task store (clearing them on `/reload`, `/resume`, or `/vargus`
remounts). When OmO expires a record, its provisional receipts stay excluded. A
new record for the same task ID can revise the counts for its own run.
Child JSONLs are read
incrementally with chunk-buffered `Buffer` line carry so multi-byte UTF-8 and
partial lines are never split or repeatedly copied across chunks, resetting from
offset 0 on inode change or shrink and pruning
removed/expunged caches. Polling uses a 1-second floor when any matched task is
non-terminal (`pending`, `running` or `paused`) or forced (`message_end`,
`tool_execution_end`), a 5-second idle floor when all matched children are
terminal, and a 10x slow-scan holdoff, preserving the previous snapshot
reference on unchanged scans so throttled or unchanged refreshes skip redundant
redraws (matching VCS and Kimi). On `tool_execution_end`, `read` and `grep`
completions defer VCS refreshes to the regular 5-second poll in both Git and SVN
workspaces, while other tools request an early VCS refresh subject to the 10x
slow-scan hold. At render time, registration reconciles
main provisional spawn receipts against `refusedTasks`, folds
subagent tokens, tools and explicitly resolved child task skills (set union of
`(task_id, skill_name)` pairs across reconciled main-session and child-JSONL
spawn receipts) and computes agent count as the set union of reconciled main
`task_id`s and subagent `task_id`s without mutating main counts,
`history.agents`, `history.subagentSkills` or `history.spawnReceipts`. Cache-hit percentage, output speed (`t/s`), context,
model, effort, session age, quotas and VCS stay on the main session. Other
skill-loading paths outside `skills.resolved` on accepted spawn receipts remain
uncounted, expunged tasks' tokens, tools and nested child-JSONL skill receipts
drop once removed from disk (while accepted spawn `task_id`s and resolved task
skills already recorded in surviving transcripts remain counted), and background
memory sidecars outside `senpi-task` are excluded.

Model, effective effort, default effort and context come from the current
OmO context. Known [model aliases](src/hosts/omo/display.ts) reuse the
[shared multi-provider family matcher and speed-suffix parser](src/render/session.ts)
to preserve significant family and speed
distinctions. Subscription readings follow the
selected provider. Account windows remain separate and omit account names,
as the account list does not establish which account served a request.

Kimi Coding uses a [separate collector](src/hosts/omo/kimi.ts) with credentials
and region resolved by OmO. It restricts requests to its regional HTTPS
endpoint, rejects gateway overrides and redirects, and cancels the request
and clears readings on provider switch or dispose. Its cache and backoff
belong to the mounted extension instance.

[The loader](src/cli/omo.ts) can store an absolute JSON options path. The
extension resolves saved session overrides over explicit `--config` file values,
checkout `vargus.jsonc` defaults, and built-in defaults. On each 1-second tick it
polls `vargus.jsonc` and reconfigures theme, VCS polling, rate limits, and
subagent collection in place without tearing down the mounted widget or clearing
live `t/s` state (leaving `mainSpawns` unset until the following async
`update()` hydrates it so enabling `includeSubagents` in place never flickers
agent counts to zero). It persists enabled state and explicit overrides, so changes
to other file keys still apply live and after reload. Legacy full snapshots
retain their saved values.

The OmO widget compares its last successful collection time on each draw. A
failed collection retains the readings and requests a redraw, including on the
one-second timer. A blocked UI needs a later host redraw to show the marker.

## Antigravity CLI native statusLine

The [command](src/cli/antigravity.ts) runs once per host refresh. It reads
stdin JSON and emits one ANSI line with two leading spaces, included in the
width budget. Empty or invalid input can exit successfully with no row.
Successful rendered fragment parts (cache version 3 `{ key, text }` entries, with legacy v2 string-array and v1 string fallbacks) for identified conversations are cached alongside the transcript
and VCS caches so stale trimming on collection failure follows `DROP_ORDER` and preserves whole fragments under `NO_COLOR`. A collection exception can reuse that conversation’s row for
the same workspace, profile, options and colour mode. With no further invocation
there is no observer to draw a warning. Lazy dispatch keeps this path
independent of the Codex and tmux modules.
The `agy` 1.5.8 Linux probe on 2026-11-14 observed roughly 300 ms streaming
refreshes, which is why transcript and VCS state are cached across invocations.

[Payload collection](src/hosts/antigravity/collect.ts) uses host context,
model, terminal width and quota. The model label can supply effort before the
explicit field arrives. Gemini and Orchestrator models use the Gemini quota
group. Claude and GPT models use the third-party group. An unknown model uses
a suffix fallback only if the matching bucket is unique. Switching groups changes
the displayed five-hour and weekly windows.

[Transcript lookup](src/hosts/antigravity/transcript.ts) scopes supplied paths
to a normalized `brain/<id>` segment and has a CLI-directory fallback for
paths reported under the IDE directory. Replay tracks a byte
offset (cache version 7) together with a normalized workspace/skill-context
fingerprint (`skillContextKey`), advancing through complete newline-delimited
records across chunks with buffered partial-line carry, upgrading older v3/v4/v5/v6
caches on read and replaying when
evaluated under a different workspace so a child transcript cached under one
workspace cannot poison another while preserving `epoch` when underlying bytes
have not changed. It restarts from byte 0 with a new `epoch` when the file
shrinks or the first-line or trailing digest changes, dropping any rewound
subagent links alongside counts.
Session age, uncached tokens and call counts come from the active log (a
2026-12-04 two-turn Linux `agy` 1.5.23 probe on `claude-sonnet-5-5-low` confirmed
`PLANNER_RESPONSE` emits only `input_tokens`, `cache_read_tokens`, and
`output_tokens` as token fields — identical keys across `transcript.jsonl` and
`transcript_full.jsonl`, with no separate `cache_creation_tokens` field; turn 1
`15,491` input / `8,749` cache read / `7` output and turn 2 `578` input /
`23,958` cache read / `5` output, matching `agy`'s cumulative `usage.total_tokens`
of `16,081` with turn 2's `23,958` cache reads covering turn 1's cached prompt —
confirming `input_tokens + output_tokens` already captures non-cache-read
Claude-model prompt input, cache writes included, alongside output).
Context's input tokens measure the live window. Skill counts require known
skill roots and deduplicate within a turn. A 2026-12-04 audit of 283 local
transcripts established that discarded `PLANNER_RESPONSE` attempts carry
`status: "ERROR"` alongside billed `input_tokens`/`output_tokens` and unexecuted
`tool_calls`, while API retry notices emit `ERROR_MESSAGE` steps (including
mid-batch). `PLANNER_RESPONSE` steps with `status: "ERROR"` still count billed
tokens, skip `tool_calls` (so discarded tools, mutating-tool counts, agents and
skills are untouched and `seenSkills` is not polluted), clear pending
tool/subagent-batch state, set `awaitingModel` for retries, leave `lastPlanner`
and `plannerStepsSeen` untouched (preserving prior `t/s`), and set
`unboundedTrailingStep` when following an earlier planner step. `ERROR_MESSAGE`
steps leave `pendingTools`, `batchHasSubagentSpawn`, and `batchHasSwarmAdd`
intact (preventing mid-batch error notices from consuming a pending tool slot
or dropping an `invoke_subagent` or `swarm` `add` `GENERIC` receipt), set
`awaitingModel` when `pendingTools`
is zero, and set `unboundedTrailingStep` while clearing
`firstToolAfterPlannerCreatedAt` when following a planner step.

[transcript.ts](src/hosts/antigravity/transcript.ts) tracks both `invoke_subagent`
and `swarm` `action: "add"` spawn batches separately (`batchHasSubagentSpawn`
and `batchHasSwarmAdd`) and records validated `{ id, workspaceDirs? }` entries
in cache v7 on root reads so toggling `includeSubagents` takes effect
immediately on a cache hit: after stripping leading `Created At:` /
`Completed At:` wrapper lines on non-error (`status !== "ERROR"`) pending
`GENERIC` tool results, `invoke_subagent` batches require an anchored
`Created the following subagent:\n{` header with `conversationId` and
optional `file://` `workspaceUris` (verified against `agy` 1.5.14 on
2026-11-23, with isolated-worktree `workspaceUris` receipts checked on `agy`
1.5.15 on 2026-11-23; capped at 16 unique local directories), scanning the
leading balanced JSON object so trailing prose and parallel standard tool
outputs (such as `read_file` and `run_command`, which emit their own headers)
do not produce false positives, while `swarm` `add` batches require a standalone
`{"status":"added",...}` JSON object (no trailing text), extracting
single-worker (`conversation_id`, optional local `workspace` path) and
multi-worker (`conversation_ids`, paired local `workspaces` array — verified on
`agy` 1.5.23 on 2026-12-04 for both `workspace: "inherit"` and `tasks` +
`workspace: "share"`). Unpaired, relative, non-file, malformed, or UNC/network
URIs and paths are ignored without dropping a valid worker `conversationId`/`conversation_id`,
and when `swarm` `kill` deletes a worker's isolated worktree while leaving its
transcript on disk, child skill resolution falls back safely without failing
the parent row.
With `includeSubagents: false`, or when both `tokens` and `callCounts`
are `false`, Antigravity performs no child transcript I/O. With
`includeSubagents: true` (default) and `tokens` or `callCounts` enabled,
[subagents.ts](src/hosts/antigravity/subagents.ts) extracts the normalized
`brain` directory directly containing the parent's
`<id>/.system_generated/logs/transcript.jsonl`, resolves declared skill roots
lazily at most once per unique workspace context (sharing the parent promise for
same-workspace children and skipping manifest reads on cache hits), carries each
child's verified `workspaceDirs` (or inherits its spawning parent's workspace
when `workspaceUris`/`workspace`/`workspaces` is absent) into child skill resolution and cache reuse, and
performs cycle-safe breadth-first traversal (in bounded waves of 4) over sibling
`<brainDir>/<childId>/.system_generated/logs/transcript.jsonl` files verified
through `resolveContainedTranscriptCandidate` (never following raw `file://`
log URIs from tool text), isolating per-child read/cache errors so a damaged
child cache cannot trigger `| ⌛stale` on the parent row, while running
subagent traversal, rate updates, and cached VCS reads concurrently after root
transcript state is read. Traversal is capped at
depth 8, 64 child transcripts, and a 400 ms budget to stay within `agy`'s
refresh and command-timeout limits. Tokens, tools, agents and skills fold
recursively across `invoke_subagent` and `swarm` trees; context, cache hit %, output speed
(`t/s`), session age, model, effort, quotas and VCS/mutating-tool triggers stay
strictly on the root conversation. `run_workflow` child transcripts are
excluded: 2026-12-04 Linux `agy` 1.5.23 live probes established that
backgrounded `run_workflow` leaves the parent `GENERIC` step at
`status: "RUNNING"` with only `<parentId>/task-<step>` and surfaces child IDs
only later in a `SYSTEM_MESSAGE` log line (`- [agent:self] <role>: done (<childId>): ...`),
while synchronous `WaitMsBeforeAsync: 10000` writes that same free-form log
line inside `GENERIC` (`status: "DONE"`), with no structured receipt object or
`.system_generated/subagents/<childId>.json` metadata on either path.

The status-line payload supplies the cache reading in `context_window.current_usage`.
A saved Linux 1.5.8 payload reported 2,669 uncached input tokens, 8,113 cache
reads and zero cache writes for the request. Its enclosing `total_input_tokens`
was 15,295, so that field would give a different denominator. Output decode
speed (`t/s`) is inferred live in [rate.ts](src/hosts/antigravity/rate.ts) from
`statusLine` refresh timing and `transcript.jsonl`: two 2026-11-22 live Linux
`agy` 1.5.14 PTY probes (with `--settings` and `--log-file`) confirmed zero
timing/duration keys in the payload (`cost` was `null`), `agent_state` staying
`"working"` through both fast and 5 s tool runs, `transcript.jsonl` flushing
`PLANNER_RESPONSE` immediately on model completion before tools execute (with
only 1-second `created_at` and no duration field), and `statusLine` staying
silent through 3.5–8.6 s of pre-TTFT wait before firing 23–24 ms after the first
`streamGenerateContent` SSE chunk. While `agent_state` is `"working"` and
transcript step counts show a model call in flight (not pending tool results),
[rate.ts](src/hosts/antigravity/rate.ts) hashes payload fields excluding
`quota.*.reset_in_seconds` countdowns, skips state/transcript transitions and
any trailing 300 ms throttle refresh within 450 ms, latches the first remaining
no-op refresh as stream start using the estimated invocation time
(`Date.now() - Math.round(process.uptime() * 1000)` to remove ~160 ms of Node
startup latency), and pairs `PLANNER_RESPONSE.output_tokens` with
`transcript.jsonl`'s `mtimeMs` (requiring `lastPlanner.stepCount === prev.stepCount + 1`
so an intervening prompt or aborted turn cannot reuse an earlier stream start,
and failing closed on trailing steps unless every trailing step is a tool result
with a valid `created_at` within 2 s of `mtimeMs`). A durable transcript replay
`epoch` in the transcript cache invalidates the rate cache across mid-transcript
`/rewind` rewrites even when `tokens` is temporarily disabled. Across the five probed
steps this matched `--log-file` ground truth within 24 ms (`123t/s` vs `123t/s`,
`117t/s` vs `116t/s`) and filtered three single-chunk bursts (`0`–`39 ms`) under
the 500 ms floor; a live two-turn check running `./bin/vargus statusline` inside
`agy` 1.5.14 rendered `token:17.7k(0%, 106t/s)` on a 2,244-token first-turn
reply (where the new conversation's one-time background title request triggered
an earlier no-op refresh ~4 s before the main stream's `132t/s` decode) and
preserved `106t/s` across a 22-token follow-up burst (`token:20.1k(87%, 106t/s)`).
Typing in the composer during pre-TTFT wait also triggers a no-op refresh (~25 ms
later), pulling that step toward end-to-end speed; very fast TTFT (<450 ms) after
a transition can skip one ~300 ms tick; and a future `agy` build that adds a
periodic pre-TTFT status timer would degrade toward end-to-end speed. Like OmO
Native, `t/s` is live-only (omitted on a cold-start resume until the next
streamed reply); bursts and aborted/errored turns preserve the previous rate,
while model switches (ignoring effort changes), compaction (`CHECKPOINT`),
`/rewind` and zero-output steps clear it.
[Google status-line payload](https://antigravity.google/docs/cli/statusline)

[VCS cache](src/hosts/antigravity/vcs.ts) is scoped to the working directory.
Mutating tools can trigger a refresh after the slow-walk hold. Git and any SVN
fallback share a four-second timeout budget to leave room inside the host's
status command budget.

A 2026-12-03 Linux `agy` 1.5.23 PTY probe (180×40, wrapping `./bin/vargus statusline`
via `--settings`) verified monotonic VArgus output across a live turn (33/33 exit `0`,
0 drops or overlaps), while `agy`'s TUI renderer (0 DEC 2026 `?2026h`/`l` sync frames)
switched from targeted updates (`1/99` full row redraws before `🔧1`) to full-row
erase-and-repaint (`\x1b[?7l ... \x1b[K ... \x1b[?7h`) on every ~100 ms spinner tick
(`293/308` PTY chunks) and keystroke once any display-width-2 character appeared. A
one-variable A/B check confirmed `0` full `\x1b[K` redraws for width-1 ASCII or
width-1 VCS marks (`✗`, `⇡`, `⇣`), and full `\x1b[K` redraws on every keystroke frame
for width-2 glyphs (`🔧`, `🤖`, `⚡`, `⌛`, or plain unstyled `  🔧1` / CJK `  中1`)
in both altscreen and `altScreenMode: "never"`; replaying the captured stream through
`tmux 3.5a` forwarded `\x1b[K` and full-row repaints on every tick. Because the redraw
loop reproduces in `agy` on plain wide characters without VArgus, VArgus keeps its
default icons unchanged (`"callCounts": false` in `vargus.jsonc` avoids the call-count
icons when desired).

Setup in the agent sandbox hands the final change to the user. The Linux
`agy` 1.5.8 probe was denied a read of the protected settings file. The host's
own `/statusline` command applied the row in the running TUI. Outside `agy`,
`vargus install|remove antigravity` follows an absolute `ANTIGRAVITY_APP_DATA_DIR`
when set (defaulting to `~/.gemini/antigravity-cli/settings.json`), preserves
display options, warns on install if `vargus` is missing from `PATH` or points
to another checkout, and removes only VArgus's `statusLine` entry atomically
without creating missing directories, refusing unrelated commands. See
[live evidence](#live-evidence-and-limits) for platform coverage.

## Claude Code

### Scope

VArgus uses Claude Code's terminal `statusLine` row. The interactive mod
observes engine events and maintains a line file per session. A shell command
reads the file. The [setup guide](docs/setup-claude.md) covers scope, settings
precedence, Windows Git Bash, and platform-specific paths.

The line reports what the mod collects from engine events and supported usage
sources. Teammates in their own panes, PR state, lines changed and prompt-cache
lifetime are outside that collection.

### The host

The [marketplace](.claude-plugin/marketplace.json) points to this repository.
The [manifest](.claude-plugin/plugin.json) names the
[hook descriptor](src/hosts/claude/hooks.json) and the
[state contract](src/hosts/claude/state.d.ts). The descriptor loads
[register.ts](src/hosts/claude/register.ts) directly. Hooks observe events and
pass on the original input with `next(e)`. `turn.step` is a streaming hook.
Keep shared event wiring in that entry point.

The bundled Claude Code 2.1.323 declarations (rechecked against generated 2.1.332 declarations on 2026-12-04) mark the API “EARLY ACCESS.”
They describe `$.state` as data that “survives a hot reload of the plugin's
code” and `$.process.run` as taking an “argument vector (no shell).”
On reload, module state is recreated and the mod restores its counts from
`$.state`. `$.store` keeps the usage cache across sessions. Check the
installed build's `plugin-authoring` types when changing hooks or their
state shapes. [Mod reference](https://code.claude.com/docs/en/plugins/mods/reference)

### Data sources

- [Session collector](src/hosts/claude/collect/session.ts) sums uncached
  input, cache writes (`cache_creation_input_tokens`) and output from `turn.step`
  usage and `session.compact` summarizer requests (`SessionCompacted.usage`) (deliberately departing from VantageHUD 0.6.0's cache-creation exclusion
  so newly cached prompt input counts alongside uncached input, matching OpenAI,
  Gemini and direct Kimi, while keeping `cache_read_input_tokens` excluded) and counts `tool.call` starts (with
  `Agent` and `Skill` also incrementing their own totals), storing main-loop
  (`e.agentId` absent) and in-process subagent (`e.agentId` present) counts
  separately in memory and in `$.state` (top-level main fields plus optional
  nested `subagents` inside `counts`, omitted when all four subagent counts are
  zero). With `includeSubagents: true` (default),
  [register.ts](src/hosts/claude/register.ts) adds the recorded subagent counts
  at render time; with `includeSubagents: false`, the row displays main-loop
  counts only, so toggling the option reflects prior session activity
  immediately without mutating main counts.
  The cache reading follows completed main-loop requests. Claude Code 2.1.323's
  `ModelUsage` describes `input_tokens` as “the part of the
  prompt neither read from nor written to the prompt cache.” The denominator
  therefore includes uncached input, cache reads and cache creation. In
  `ModelUsage`, “a count the response left out reads as zero.”
  For output decode speed (`t/s`), [register.ts](src/hosts/claude/register.ts)
  iterates main-loop `turn.step` chunks transparently, stamping `$.clock.now()`
  once on the first output chunk (`thinking`, `text`, `tool`, `input`) and once
  on `stop` (or completion), subtracting merged `serverToolUses` execution
  intervals (`startedAt`–`endedAt`) and requiring at least two output chunks
  over 500 ms. Opaque `engine` chunks do not distinguish a mid-step retry
  marker, which is an accepted API limit. Subagent steps keep direct
  `yield* next(e)` and do not replace the main rate or cache reading. The
  latest rate persists in `$.state` across hot reloads and clears on model
  switch, compaction, `/clear`, resume and usage-less responses.
  Claude Code 2.1.323 describes `AgentLoop.agentId` as “absent on the main loop.”
  Generated Claude Code 2.1.332 declarations (checked 2026-12-04 against 2.1.319) keep `ModelUsage`'s four token fields, `AgentLoop`, `TurnStepResult` (with `TurnUsage` adding optional `ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens` sub-parts within `cache_creation_input_tokens`), `SessionCompactInput`, and `SessionCompacted` unchanged, update `TurnStepInput.agentId` so “Every hook sees its steps, the spawner's too” (except “the hook whose `$` call ran a skill or command as this fork”), and extend `AgentSpawnInput` for forks with an empty `tool_use_id` (“Empty for a fork no tool call starts (`/subtask`, say)”). On 2026-12-04, Linux 2.1.332 localhost-mock hook probes confirmed both `Agent` (`subagent_type: "fork"`) and plugin `$.agent.spawn({ subagentType: "fork" })` emit `agent.spawn` (`fork: true`, `background: true`, `agentId`) and child `turn.step` with that `e.agentId` and all four `ModelUsage` fields without parent double-counting (only the `Agent` tool call emits `tool.call`, whereas `$.agent.spawn` is plugin-initiated); `/subtask` via `claude -p ... --resume` exited `0` with `num_turns: 0` and zero hook events (interactive `/subtask` remains unverified).
- `session.measure` supplies live context and engine limits. The collector
  reads `$.session.usage()` after main-loop steps for context. Main-thread
  compaction clears the old context until the next step. Clear and in-session
  resume reset counts and session readings, and a generation check discards
  earlier asynchronous session-read results.
  In 2.1.332 declarations, `SessionCompacted.usage` carries optional `ModelUsage` for core summarizer requests and `SessionUsage.cost` notes that `/cost` totals include mod `$.model` calls as an estimate; 2026-12-04 Linux 2.1.332 `/compact` probes confirmed compaction emits zero `turn.step` events (preventing subagent-count leakage or double-counting) and populates `session.compact` `r.usage` from `message_delta.usage` (a localhost-mock SSE A/B returned `{ input_tokens: 0, output_tokens: 88, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }` when `message_delta.usage` carried only `output_tokens` versus `{ input_tokens: 77, output_tokens: 88, cache_read_input_tokens: 444, cache_creation_input_tokens: 3333 }` when `message_delta.usage` carried all four fields, and a live `/compact` probe against the configured `kimi-for-coding[1m]` endpoint returned `{ input_tokens: 1413, output_tokens: 1085, cache_read_input_tokens: 25537, cache_creation_input_tokens: 0 }` with `tokensBefore: 25648`, `tokensAfter: 4313`, and zero `turn.step` events; first-party Anthropic-model compaction with non-zero `cache_creation_input_tokens` remains unverified separately). `compacted` adds any `SessionCompacted.usage` (`input_tokens + cache_creation_input_tokens + output_tokens`, excluding `cache_read_input_tokens`) to main or subagent tokens (including `precompute` and subagent compactions, with no double-counting when a later compaction reuses a precomputed summary and omits `usage`) while resetting context, cache-hit, and rate readings only on installed main-loop compactions.
- Displayed model and working directory are read from the session.
  [Claude display](src/hosts/claude/display.ts) strips any trailing `[1m]`
  context suffix (case-insensitive), extracts trailing speed suffixes
  (`-fast`, `-ultrafast`, `-highspeed`, and Venice's `kimi-k3-fast-api` alias)
  via the [shared parser](src/render/session.ts) so speed variants show
  `(fast)` or `(ultrafast)` after effort (or directly after the model when
  effort is absent or hidden), shortens recognized Claude and third-party
  families through the [shared multi-provider slug matcher](src/render/session.ts)
  (stripping slash-separated gateway paths and Bedrock region/vendor
  qualifiers), maps opaque `arn:` inference profiles to their AWS service
  without inferring a speed marker while extracting known foundation-model
  families from ARNs, and preserves unrecognized model IDs whole (without
  `[1m]` or the extracted speed suffix).
  Effective effort and its model-specific baseline come from the main step.
  The 2.1.323 `TurnStepInput.model` declaration describes the model “as the
  engine resolved it for this step,” which can differ from the display model.
  That wording is unchanged in 2.1.332, which expands `TurnStepInput.effort` precedence to include loop, `CLAUDE_CODE_EFFORT_LEVEL`, turn, session, and model defaults.
- [Claude quota assembly](src/hosts/claude/quota.ts) combines engine windows
  with direct provider results. The engine's five-hour and seven-day
  windows take precedence; gateway `spend_limit` windows are omitted. Claude
  Code 2.1.323 describes `SessionRateLimit.kind` as “`five_hour`, `seven_day`,
  or a Claude gateway's `spend_limit`.” (2.1.332 clarifies that `spend_limit` comes from the gateway's own estimate from token counts, not a billed amount.) Direct Kimi usage supplies five-hour
  and monthly (`1mo`) windows. Shared formatting consumes those readings while
  the persisted cache keeps its host-specific shape.

### Usage cache and staleness

[The usage collector](src/hosts/claude/collect/limits.ts) polls only matched
direct third-party usage providers; Anthropic OAuth usage is not polled and
`$.session.authorize()` is not called. Engine `five_hour` and `seven_day`
windows are separate.

[Direct Kimi usage](src/hosts/claude/collect/usage-providers.ts) requires a
matching normalized coding base URL and keys its cache in `$.store` by provider
and Claude config directory. It uses the existing environment credential for
the fixed HTTPS destination, independently of
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`; the credential stays out of the
cache. The collector checks the store every 15 seconds and refreshes after 90
seconds on success. Failures back off and honour bounded numeric `Retry-After`
on 429. Recent cached windows stay displayed without a stale mark on failure,
then switch to an error badge (`[API 429]`, `[API AUTH]`, or `[API ERR]`) after
15 minutes without a successful reading.

### When the line is written

Interactive sessions start the writer, enabled collectors and a one-second
render timer. The first render starts without blocking prompt startup.
A `PromptHint` hook observes the viewport width. Identical text for the
same session ID skips rewriting the line. A completed refresh renews a
companion `line.live` file on text or width changes and every two seconds
during healthy idle ticks.
It holds the deadline and width-fitted stale text on separate terminated lines.

### The line file

[The writer](src/hosts/claude/write.ts) publishes
`<config>/plugins/data/vargus-vargus/<session-id>/line`. The config path is
resolved by [paths.ts](src/hosts/claude/paths.ts), with Windows drive paths
normalized. The writer re-reads the ID for each write because clear and resume
can replace it within a running process.

Each loaded copy serializes and coalesces writes. It writes a sibling
temporary file and moves it into place so readers get a whole line. A refused
move or unsafe Windows path falls back to an in-place write, which can be
read partway through. On Windows the mod uses `cmd /d /c` with guarded paths
because Git Bash's utilities may be missing from the engine's PATH.

Session end waits for in-flight writes and removes its safe session folder.
Interactive startup prunes old folders after 14 idle days, preserving the
current ID and skipping symlinks. Two processes using the same session ID
share the file and can overwrite or remove each other's row.

### The reader

The reader prints the per-session file with `cat` until the deadline expires,
then prints the complete stale row from `line.live`. An absent or incomplete
check-in falls back to the ordinary line. The
`CLAUDE_CODE_SESSION_ID` supplied to the reader matches the writer's ID in
the Claude Code 2.1.300 probe. Reinstalling upgrades the earlier plain and
age-check VArgus readers. The
[setup guide](docs/setup-claude.md#set-up-the-status-line) owns the commands.
[Reader tests](tests/claude/reader.test.sh) cover a present, missing and stale
file and an empty session ID.

### Setup

[The Claude installer](src/cli/claude-setup.ts) delegates user-scope plugin
registration to Claude Code, reads the settings back, and configures the
matching reader. It reuses the registered VArgus marketplace. In the
2.1.323 installer probe, setting `NPM_CONFIG_OMIT=dev` for the Claude
subprocess let the plugin cache from a checkout with its development-only
lockfile and an empty npm cache.

Its counterpart `vargus remove claude` reverses those user-scope steps under the
same `settings.json` lock: it checks `claude plugin list --json` (verified on
Linux Claude Code 2.1.332 on 2026-11-28 to return `project`- and `local`-scope
installs across all projects globally, independent of `cwd`), uninstalls
`vargus@vargus` at user scope if present, removes the `vargus` directory
marketplace with `cwd` set to `CLAUDE_CONFIG_DIR` only when it points to this
checkout and no other scope or plugin under `@vargus` remains installed (omitting
`--scope` so Claude clears both `known_marketplaces.json` and user
`settings.json` without touching project settings), and removes VArgus's own
`statusLine` entry while leaving any non-VArgus `statusLine` untouched. The
[Claude guide](docs/setup-claude.md) covers manual scopes and preserving the
reader that preceded VArgus.

## Rules carried over from VantageHUD

VantageHUD 0.6.0 is the read-only reference for these rules.

| Rule | Why it matters in VArgus |
|---|---|
| Preserve display fragment order, label text and terminal-column width measurement. | A narrow row keeps the higher-priority fragments (via `DROP_ORDER`) and handles wide characters. See [Fragments](#fragments) and [Languages](#languages). |
| Use a palette registry with safe lookup and flat status tiers. | Unexpected names fall back to a known palette; VArgus uses two flat tiers (`calm` and `alert`). See [Colours](#colours). |
| Omit expired quota readings and keep Claude's usage cache separate by provider and config directory. | After an account switch in the same directory, the previous account's cached reading can still appear. See [Usage cache and staleness](#usage-cache-and-staleness). |
| Pace repository status, resolve the actual worktree and count SVN item and property changes. | Reading status stays bounded and the branch reflects the session's repository. See [Repository readings](#repository-readings). |

The [shared renderer tests](tests/shared/render.test.mts) and
[Claude collector tests](tests/claude/) exercise the carried-over rules.
Preserve each rule and its coverage when extending VArgus. Keep the
implementations independent.

## Unsettled

Whether Claude's `$.state` survives a lost worker as it does on a hot reload.
Verify with a disposable mod before relying on it.

## Tests

Use the [maintenance guide](docs/maintenance.md#development-checks) for
commands and [process cleanup](docs/maintenance.md#test-process-cleanup).

- `npm run test:local` type-checks the Node graph and runs all non-native
  `.test.mts` suites in parallel via the [platform-aware runner](tests/run-node.mts),
  covering `tests/shared/`, `tests/outputs/` (mocked/unit), `tests/antigravity/`,
  `tests/omo/`, `tests/codex/` (local collectors, rollouts, views, hooks, setup)
  and `tests/claude/` Node checks (`claude-setup`, `shared-config`, and
  [manifest.test.mts](tests/claude/manifest.test.mts)). Scoped scripts
  (`test:shared`, `test:outputs`, `test:antigravity`, `test:omo`, `test:codex`,
  `test:claude:node`) filter the same runner by directory. The Codex replay fixtures
  check which counters belong to each thread, attribution gating (`attributable`),
  replaced-file and corrupt/malformed JSONL error latching, malformed skill URLs
  without loss of attribution, Windows UNC reads, unchanged-size
  buffered draining, `Views.descendants` subtree closure, `.jsonl.zst`
  compressed rollout discovery/replay/stat-caching/transition handling,
  fresh-attach portable fixtures (compressed root and selected-child
  `history_base` chains with folding off and unrelated compressed children kept
  unopened in [subagents.test.mts](tests/codex/subagents.test.mts), and multi-day
  Dec 1/4 continuation attach recovering older children and guardians via
  `foldDescendantCounts` with Nov 29 pruning and header-cache reuse in
  [views.test.mts](tests/codex/views.test.mts)), and
  multi-level descendant folding. Display fixtures cover legacy
  counter settings, the shared `callCounts` switch, folded paths on a working
  directory change, folded descendant counts and counts held while typing.
  The collector fixture distinguishes per-request cache reads from cumulative
  usage, an explicit miss, a context-only estimate and compaction-inclusive
  `thread_token_usage` totals above a lagging `token_count`.
  A separate Codex row test checks
  out a tag in a real linked worktree and renders it with defaults and with
  the former `detachedHead: false` setting. A POSIX Antigravity fixture awaits
  the Git reading and fits a stale row from a worktree whose name contains the
  literal fragment separator.
  A controlled Git test holds each sibling probe open after `status` fails,
  independently of the native Windows directory-removal check. The suite also checks the psmux
  command contract, [launcher.test.mts](tests/shared/launcher.test.mts) and
  [doctor.test.mts](tests/shared/doctor.test.mts) cover `link`/`unlink`,
  Windows forwarders, `doctor`, and cross-platform setup/CLI dispatch, and
  [wsl.test.mts](tests/shared/wsl.test.mts) covers
  `detectWsl` and the Node entry points (`vargus themes`, Antigravity, OmO) for
  native Windows with `WSLENV` set and for real WSL signals.
- `npm test` adds live multiplexer (`tests/outputs/tmux/`) and Codex engine/TUI
  (`tests/codex/e2e/`) integration tests through the
  [platform-aware runner](tests/run-node.mts), running serially when any native
  suite is included (`test:tmux` and `test:codex:e2e` target those tiers directly).
  Codex tests with a localhost
  provider exercise the stock engine, saved events and TUI. The supplied
  responses test handling of provider data and tool calls. On Linux with Codex
  0.171.0, the Fast-mode fixture supplied 285 cached tokens in a 1,000-token
  prompt, verified a 700 ms streamed reply rendered `(28.5%, <rate>t/s)` on both
  live polling and fresh rollout replay, preserved both suffixes across a
  subsequent 0 ms fast burst, and cleared both suffixes when a response omitted
  usage. The standalone
  fixture observed `token:3.2k(94.3%)` in the tmux row. On Linux it also checked
  ordinary, multiline and shell drafts with an unmarked row, a `/btw` prompt
  and draft with the stale badge, and a draft entered after a transcript read failure.
  The native skill
  test checks a child thread's token, tool, agent and skill totals. The native
  `views-engine` `includeSubagents` fixture (Linux, Codex 0.171.0, tmux 3.5a)
  exercised a parent spawning both a paginated forked child (`fork_turns: "all"`)
  and a mid child spawning a tool/skill-running grandchild, verifying subtree
  folding under default `includeSubagents: true` on Main (`token:28.8k(94.3%)`,
  `🔧1 🤖3 ⚡1`), `/root/mid` (`token:14.4k(0%)`, `🔧1 🤖1 ⚡1`), and `/root/forked`
  (`token:10.2k(0%)`), plus reload to `includeSubagents: false` (`token:4.2k(94.3%)`
  / `🤖2` on Main and `token:8.2k(0%)` / `🤖1` on `/root/mid`), and a separate stdio
  `rollout/compress` fixture (Linux, Codex 0.171.0) verified that a 15-day-old
  child compressed to `.jsonl.zst` preserves the 9,000-token total across both
  live reader transition and fresh discovery while keeping folding-off at 2,000
  without decompressing compressed children. On Linux with Codex 0.173.0, a
  separate stdio `thread/revert` fixture verified live rollout stem rotation across
  two reverts (pre-next-turn Turn 1 history preservation, Turn 3 accumulation, and
  2-hop `history_base` chain resolution in `Views`, `RolloutReaderCache`, and
  `findRollout` fallback). A later run in the `includeSubagents`
  fixture (Linux, Codex 0.172.0, tmux 3.5a) also reloaded the Codex worker under
  `WSLENV` vs `WSL_DISTRO_NAME` to check icons/text counts and stale markers in
  tmux. Both POSIX and Windows native suites verify process exit before deleting
  temporary fixture directories via [tests/native-fixture.mts](tests/native-fixture.mts):
  POSIX inspects `ps xeww` for `VARGUS_NATIVE_FIXTURE`, while Windows isolates
  `USERPROFILE`/`HOME`/`TEMP` (preserving `VOLTA_HOME`) and inspects CIM
  `Win32_Process` with a self-PID command-line positive control, matching
  fixture paths (including JSON-escaped `\\` backslashes), `<home>\.psmux\*.pid`
  FILETIMEs (within 1 ms WMI rounding tolerance, failing closed on missing
  timestamps and rejecting `.pid` files missing `:filetime`), and live
  descendants before removing `dir`, propagating both the primary test error and
  any cleanup failure via `AggregateError`. Model choice,
  billing and different provider timing need their own evidence.
- `npm run test:claude` type-checks against generated types. The
  [runner](tests/run-claude.mts) stages the plugin manifests, sources, README,
  launchers, Claude engine fixtures and reader guide in a temporary directory.
  This keeps the checkout's `tmp/` out of engine discovery; Node-only `.test.mts`
  files stay in the Node suite. On Windows with Claude
  Code 2.1.332, normal validation listed both launchers and still warned about
  `.ts` import extensions; passing the separate type-check is not strict validation.
  Pointing Claude Code 2.1.332 at `tests/claude` directly reports “no hooks module to load,”
  so the stage keeps the plugin manifest. The engine fixtures mock filesystem
  hooks; [reader.test.sh](tests/claude/reader.test.sh) exercises the documented
  reader shell command and [manifest.test.mts](tests/claude/manifest.test.mts)
  checks `plugin.json` defaults and theme picker options via `node --test` against
  the staged checkout (and also runs locally in `test:local` / `test:claude:node`).
  Each staged command runs with a 120 s timeout (`claude` via `ComSpec` and the
  reader shell check via Git for Windows on Windows; directly on POSIX;
  `manifest.test.mts` via Node). On timeout or
  `SIGINT`/`SIGTERM`, the runner stops its child tree (`taskkill.exe /PID <pid> /T /F`
  on Windows, `process.kill(-pid, 'SIGKILL')` on POSIX) and waits up to 5 s for
  the child to close. Stop and close-wait failures are propagated without losing
  the original command error; a non-128 `taskkill` failure remains visible after
  the root-kill fallback. The staged directory is removed in `finally` after a
  successful tree stop (when needed) and confirmed child exit. Tree-stop
  failures or unconfirmed exit retain the directory; retained paths and removal
  failures are reported and make the run non-zero.

### Live evidence and limits

On Linux, an attached tmux client with `status-interval 1` displayed
`⚠ stale` after the writer stopped checking in. The probe supplied no keys
or redraw commands while waiting. Publishing the identical reading again
cleared the marker in the expanded status format. The reported Windows
psmux 3.4.0 test observed automatic expiry and recovery in the appended row;
with `status-interval 0`, expiry became visible on manual redraw. A 2026-11-26
detached Windows smoke test with psmux 3.4.0 covered the scalar header:
`dump-state` showed the stale row after setting an expired deadline, and
detach restored the original bar height and `status-left`. That smoke test
did not start Codex.

Separately, on 2026-11-26 the [native Windows fixture](tests/codex/e2e/windows-codex.test.mts)
ran Codex 0.172.0 with a localhost provider and its executable first on `PATH`.
Hook activation, row rendering, reload and restoration passed under an isolated
profile. On 2026-12-02 on Windows 10.0.26300 (PowerShell 7.6.10, Node 24.21.0,
psmux 3.4.0, Codex 0.172.0 with `--no-daemon`), both the full
[Windows psmux](tests/outputs/tmux/psmux-windows.test.mts) (17 cases, including
9-hook reconciliation and 10 s window-check pacing) and
[Windows Codex](tests/codex/e2e/windows-codex.test.mts) suites passed with
CIM-verified cleanup, and live isolated scalar-bar probes covered
`includeSubagents` folding, subagent switching (`Alt+Right`), ordinary drafts,
Shell mode (`!`) with a spawned subagent (`/root/first`), `/btw` side chats
(`| ⌛stale`), graceful `.stop` reloads, concurrent multi-session isolation
(`alpha` `$0:%1` + `beta` `$1:%1`), and `vargus tmux-reset` inside a default
psmux pane. Shared-daemon mode could not start from an elevated Windows
terminal (`start the Windows daemon from a non-elevated terminal`) and still
needs a non-elevated live check. Also on 2026-12-02, live Windows `agy` 1.5.21
verified in-session `vargus statusline` rendering (`row`, `transcript`, `rate`,
and `vcs` caches updating cleanly) and verbatim `cmd.exe` `--config` path
forwarding with spaces, and `npm run test:claude` on Windows 10.0.26300 with
Claude Code 2.1.333 passed `tsc -p .`, staged plugin validation, 160/160 engine
tests, the Git Bash reader check, and 2/2 manifest tests.

On Linux on 2026-11-20, a checkout installed with `vargus install claude`
ran in Claude Code 2.1.323 with a saved native `model: true` and a shared
`model: false`. Both the Claude line and the Antigravity status-line command
omitted the model initially, showed it after `/config vargus.model=true`,
and omitted it after `/config vargus.model=false`. The probe used the native
Claude TUI and supplied Antigravity's stdin payload. The checkout-file case
in the Linux Codex standalone suite used the stock TUI, removed a checkout
setting, and observed the built-in value on reload.
The native Claude panel and open-session reload were also exercised with
conflicting native and checkout values, including a case in which Claude
reported a successful plugin reload while keeping the current module.
The OmO Native 5.1.61 TUI with Senpi 2026.11.3-3 and the older
Senpi 2026.10.25-2 TUI loaded checkout settings, applied an OmO session
override, and reread a hand edit on `/reload`. The older loader supplied
`import.meta.url` and failed checkout path resolution using `import.meta.dirname`.

| Surface | Recorded evidence | Coverage boundary |
|---|---|---|
| Claude | Linux installer and rendered row with a mock reply on 2.1.323, 2026-11-18; Linux 2.1.332 `install`/`remove` and plugin-test checks on 2026-11-28. Windows reader and writer checks on Windows 11 with Claude Code 2.1.300 and Git 2.56.0, 2026-10-17; Windows 10.0.26300 `npm run test:claude` (validation, 160 engine tests, Git Bash reader, manifests) on Claude Code 2.1.333, 2026-12-02. Linux 2.1.332 on 2026-12-04 verified generated types against 2.1.319, passed `tsc -p .` and `npm run test:claude` (validation, 162 engine tests, reader, 2 manifest tests) plus `npm run test:claude:node` (10 tests), ran localhost-mock hook probes confirming default, `run_in_background: true`, and `fork: true` subagents (`Agent` `subagent_type: "fork"` and `$.agent.spawn({ subagentType: "fork" })`) fire `turn.step` with `e.agentId` and all four `ModelUsage` fields while `/compact` emits zero `turn.step` events and reads `session.compact` `r.usage` from `message_delta.usage` (verified via SSE A/B), and ran a live `kimi-for-coding[1m]` `/compact` probe confirming zero `turn.step` events with populated `r.usage` (`input_tokens: 1413`, `output_tokens: 1085`, `cache_read_input_tokens: 25537`, `cache_creation_input_tokens: 0`). | Engine fixtures cover later logic separately from those host probes; live-API `fork: true` subagents (only localhost-mock probed), interactive `/subtask` forks (no-op in `-p` mode), and live first-party Anthropic-model `session.compact` usage (with non-zero `cache_creation_input_tokens`) remain unverified. |
| Codex on tmux | Linux 0.167.0 engine and TUI probes with a localhost mock covered hook trust, footer restore and recorded usage. Linux 0.169.1 with tmux 3.5a covered side chats, aligned footer labels and abandoned row recovery on 2026-11-18; Linux 0.171.0–0.172.0 with tmux 3.5a (2026-11-22–2026-11-28) covered `t/s`, `includeSubagents`, `.jsonl.zst`, WSL markers and hook removal; Linux `0.174.0` with `tmux 3.5a` on 2026-12-05 passed host `test:codex:e2e` (`16/16` Linux tests, `1` Windows-only skipped; unsandboxed) covering bordered (`─`) composers, wrapped crowded footers, hooks, standalone drafts, numbered `/btw` side chats (`Side 1/1 ... Agent`), and post-`/btw` `^/ for side` drafts. | Host layout and transcript formats are version-sensitive. No billed turns or macOS TUI checks in these probes. |
| Codex on psmux | Native Windows Codex 0.167.0 with psmux 3.4.0 and Node 24.21.0 checked row and footer lifecycle with `--no-daemon` on 2026-11-10; attached-client checks exercised window switching and a new window on 2026-11-13. Native Windows Codex 0.172.0 with psmux 3.4.0 and Node 24.21.0 (`--no-daemon`) on 2026-12-02 passed the full psmux and Windows Codex suites (CIM-verified cleanup) and live probes for `includeSubagents`, `Alt+Right` navigation, drafts, Shell mode (`!`) with subagents, `/btw` side chats, graceful `.stop` reloads, multi-session isolation, and `tmux-reset`. | Windows shared-daemon mode still needs a non-elevated live check. |
| OmO | OmO 5.1.61 on Linux on 2026-11-14 covered widget lifecycle, model and quota selection, and assistant-edit accounting (with a localhost provider supplying usage); on 2026-12-04, an isolated-`HOME`/`OMO_CODING_AGENT_DIR` Linux tmux probe on OmO 5.1.92 (`engine: senpi 2026.12.1-6`) verified `vargus install omo --dir`, startup widget activation, `/vargus status`, `/vargus off` native-footer restoration, `/vargus on` widget recreation, `/reload` preserving both off and on states, and zero `SessionReadNotAwaitedError`/`SessionDisposedError`/`StaleExtensionContextError`/unhandled rejections across scrollback and 6 agent log files. | File-option reload was checked with the Senpi 2026.10.25-2 TUI. Live history compaction, account failover, and macOS/Windows OmO 5.1.92 TUI checks remain fixture, source-level, or unverified here. |
| Antigravity | Linux `agy` 1.5.8 on 2026-11-14 checked native rendering and transcript and quota readings. macOS `agy` 1.5.9 on 2026-11-16 checked the sandbox's setup and launcher access. Linux `agy` 1.5.14 on 2026-11-22 probed `statusLine` refresh cadence and ran `./bin/vargus statusline` live for two turns to verify `t/s` rendering and burst preservation; `agy` 1.5.14–1.5.15 on 2026-11-23 checked subagent and worktree receipt formats. Windows `agy` 1.5.21 on 2026-12-02 verified live in-session `vargus statusline` rendering and `cmd.exe` `--config` path forwarding with spaces. Linux `agy` 1.5.23 on 2026-12-03 verified monotonic `vargus statusline` output across a live turn and isolated `agy`'s width-2 character full-row `\x1b[K` redraw behavior across altscreen, inline, and `tmux 3.5a` replay; on 2026-12-04, a 283-transcript audit covered errored `PLANNER_RESPONSE`/`ERROR_MESSAGE` steps, a 290-transcript scan confirmed zero `swarm` `action: "add"` hits alongside 1 `action: "models"` hit, a two-turn `claude-sonnet-5-5-low` probe confirmed no separate `cache_creation_tokens` field, live background and synchronous `WaitMsBeforeAsync: 10000` `run_workflow` probes captured child log formatting, and live single-worker (`inherit`) plus multi-worker (`tasks` + `share`) `/swarm` `action: "add"` probes verified worker receipt formats and folded counts across `./bin/vargus statusline`. | Live macOS rendering needs its own check; `run_workflow` child transcripts remain excluded (no structured receipt or `.system_generated/subagents/` link on `agy` 1.5.23). |

Keep evidence with its host build, platform and scope when revising these
contracts.
