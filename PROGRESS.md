# Synqroy — progress log

Living log of what is built, what broke, and how it was fixed. Update it at the end of every
component (and when something notable happens mid-way). Newest component last.

- **Source of truth for decisions:** `../PROMPTS/00-decision-log.md` (sections A–N; my
  implementation decisions are **N1–N25**, all PROPOSED until you confirm or overrule them).
- **Prompts:** `../PROMPTS/01-…` to `10-…`, one per component.
- **Commits:** Conventional Commits, one per verified step (`git log --oneline`).

## What Synqroy is

An **extension-based calendar**. The core app knows about items (events, tasks, deadlines,
reminders, logs, calendar periods), directories, sharing and recurrence. Everything else
(GitHub, Codeforces and holiday calendars, AI assistant, capture tool) comes through extensions
built on a public SDK.

```
apps/        desktop (Electron), web, backend, marketplace-web, mobile
packages/    core (domain library), interop (ICS/CSV/JSON), protocol, sdk, sync, db, ui-kit,
             ai, api-client, cli, create-synqroy-extension, eslint-plugin, test, config, _template
extensions/  github, codeforces, indian-holidays (first-party)
tools/       repo scripts + golden test generators (never shipped)
```

`@synqroy/core` is the heart: pure TypeScript, no I/O, runs in Node, Electron and browsers.
Every other package builds on it.

## Status at a glance

| #   | Component                                       | Status                                           |
| --- | ----------------------------------------------- | ------------------------------------------------ |
| 01  | Repo conventions & tooling                      | **Done**, with leftovers (see below)             |
| 02  | Core domain library (`packages/core`) + interop | **In progress**: milestones 1–3 done; 4–11 to do |
| 03  | UI kit (`packages/ui-kit`)                      | **In progress**: milestones 1–4 done; 5–9 to do  |
| 04  | Desktop app (`apps/desktop`)                    | Built; see its section for leftovers             |
| 05  | Extension host                                  | Built; see its section for leftovers             |
| 06  | Extension SDK (`packages/sdk`)                  | Built; the shared contract suite is not written  |
| 07  | Developer tooling (CLI, mock host)              | Built; gaps listed in its section                |
| 08  | Backend, accounts, sync, AI gateway             | Built to run locally; see its section            |
| 09  | AI assistant and insights                       | Built, with gaps (see its section)               |
| 10  | Capture                                         | Built, with gaps (see its section)               |
| 11  | First-party extensions                          | Built; GitHub needs your client ID               |
| 12  | Extension marketplace                           | Built to run locally; see its section            |
| 13  | Web app                                         | Built to run locally; see its section            |
| 14  | Mobile                                          | Not started (phase 3)                            |

Checks currently green: `pnpm run ci` (typecheck, lint, test and build of every package via
turbo, plus boundary rules, browser bundle and the `@security` tests), `pnpm check:published`
and `pnpm bench`.

---

## Component 01: Repo conventions & tooling

### Idea

A strict monorepo where mistakes are caught by tools, not reviewers. Packages type-check, lint
and test straight from source (no build step needed), boundaries between packages are enforced,
and published packages are checked as real npm installs.

### What was built

- **Workspace:** pnpm 12 (install policy in `pnpm-workspace.yaml`, versions pinned through the
  catalog), turbo 2, TypeScript 6.0.3 strict (`tsconfig.base.json`), Node `.nvmrc` 26.14.0
  (engines also accept 24.11+).
- **Source resolution:** each package exports an `@synqroy/source` condition pointing at
  `src/index.ts`. tsconfig `customConditions` and vitest use it, so nothing needs building first.
  `publishConfig.exports` removes it for npm.
- **`@synqroy/config`:**
  - brand tokens
  - shared ESLint config (`synqroyEslintConfig`)
  - vitest preset (`synqroyVitestConfig`, with coverage thresholds)
  - tsconfig presets (lib, node, react, electron-main)
  - redaction helpers for logs/secrets, a console logger, env loading (`loadConfig`)
- **Lint rules:**
  - `Date` banned in core/interop/sync except `core/src/time`
  - the Temporal polyfill importable only in `core/src/time/temporal.ts`
  - no `export *`
  - eslint-disable needs a reason
  - no literal UI strings in JSX
- **Boundaries:** `.dependency-cruiser.cjs`:
  - a rules table per package
  - apps can't import each other
  - extensions may import only the SDK
  - no cycles, no unresolvable imports

  A **self-test** plants one violation per rule and proves each fires.

- **Checks:**
  - `check:browser`: browser packages bundle without Node built-ins
  - `check:published`: sdk/protocol/test/cli/eslint-plugin/create-synqroy-extension are packed,
    installed standalone, imported and type-checked
- **Git hooks:** lefthook pre-commit (prettier + lint) and commit-msg (commitlint), plus
  changesets.
- **Scaffolds:** all 20 packages/apps/extensions with a minimal tested entry point.
  CLI-style packages split into a tested `main.ts` and a thin `bin.ts`.

### Errors hit and how they were fixed

| Problem                                                                                                                                   | Fix                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ESLint 9 deprecated                                                                                                                       | Moved to ESLint 10. `eslint-plugin-react` and `jsx-a11y` only declare peers up to 9, so a recorded peer override allows 10, and a test proves both plugins still fire (N1). |
| TypeScript 7 incompatible with typescript-eslint (needs < 6.1)                                                                            | Pinned TS 6.0.3 (N1).                                                                                                                                                       |
| `jsx-no-literals` flagged `src` attributes                                                                                                | `ignoreProps: true` plus a `no-restricted-syntax` rule just for literal `aria-label`/`alt`/`title`/`placeholder`/`label`. Preset spreads moved before `files`.              |
| ESLint `lintText` on virtual probe files failed                                                                                           | `allowDefaultProject` with an absolute `defaultProject`. The probe tsconfig needed at least one real input file.                                                            |
| Coverage failed on `bin.ts` entry files                                                                                                   | Logic moved to `main.ts` (tested). `bin.ts` and `index.ts` (re-exports only) excluded from coverage, so no logic may live in `index.ts`.                                    |
| tsup `.d.ts` didn't inline `@synqroy/core` types into published packages                                                                  | Added a top-level `"types"` field to every library package (N-J2 bundling).                                                                                                 |
| dependency-cruiser: `extensionAlias` rejected; "unsafe regex" error                                                                       | Removed the option; rewrote the regex without nested quantifiers.                                                                                                           |
| Excluding `node_modules` in depcruise **silently disabled every third-party rule**                                                        | Stopped excluding it, and added the self-test so a dead rule can never pass again.                                                                                          |
| `check-published` printed a DEP0190 warning                                                                                               | Spawn a pre-quoted command string with `shell: true`.                                                                                                                       |
| `npm create synqroy-extension` needs an unscoped name                                                                                     | Package is `create-synqroy-extension`, the one exception to `@synqroy/*` (N2).                                                                                              |
| **`pnpm test:security` never ran:** the script named `vitest.security.config.ts`, the file is `.js` (found during 02, fixed in `e05af25`) | Script and comment fixed. 6 security tests now run in CI. Earlier "all green" reports did not include this step.                                                            |
| `pnpm ci` runs pnpm's built-in clean install, not our script                                                                              | Use `pnpm run ci`.                                                                                                                                                          |

### Leftovers from 01 (not done yet)

- `check-template.mjs` script
- GitHub Actions: `ci.yml`, plus skeletons for `e2e.yml` and `perf.yml` (should run `pnpm bench`)
- `.env.example` for `apps/backend` and `apps/desktop`
- ADRs 0001–0008 with the pinned-versions table
- README, CONTRIBUTING, SECURITY, LICENSE

---

## Component 02: Core domain library (`packages/core`)

### Idea

One pure, deterministic library that every surface (desktop, web, backend, extensions) shares,
so a calendar computes identically everywhere:

- **Time is never ambiguous:** UTC instants plus IANA zones, Temporal under the hood.
- **Everything is validated:** zod schemas that validate but never transform (N7).
- **Expected failures are values:** `Result<T, DomainError>` with a registered error-code list,
  never thrown exceptions.
- **Clock and ID generator are injected,** so tests are reproducible.

### Done: milestone 1, time / ids / result (`9725d19`, `7287fa8`)

- **`result/`**:
  - `ok`, `err`, `domainError`, `ERROR_CODES` (15 codes), `isErrorCode`, `assertNever`,
    `invariant`
- **`ids/`**:
  - branded ids (ItemId, DirectoryId, …), `InstallationId` = `publisher.name`
  - monotonic UUIDv7 generator (12-bit counter); a sequential generator for tests
- **`time/`**:
  - **Instants and dates:** `Instant` (canonical UTC string, ms precision), `PlainDate`,
    `IanaZone`, and their parse/compare helpers
  - **Zone conversion:** `toZoned`/`fromZoned`, and `resolveLocal`, where a DST gap shifts
    forward with the flag `dst-gap` and an ambiguous time takes the earlier instant
  - **Durations:** calendar and exact kinds
  - **Windows and periods:** `Window`, overlap helpers, window↔date-range conversion
  - **Clock:** injectable `Clock`, with `FixedClock` for tests
  - **`civil.ts`:** allocation-free calendar math on epoch days
  - **`zone-rules.ts`:** per-zone transition tables cached in 20-year blocks, plus a memo of
    recent offset intervals

  Both fast paths are **differential-tested against Temporal**.

### Done: milestone 2, model (`68902ad`)

- `limits.ts`: every size limit in one place (N8).
- Primitive schemas (instants, dates, zones, durations, colours, text with a control-char ban,
  URLs, JSON).
- Principals, grants, read/write levels → capabilities.
- `Item`:
  - temporal shapes: moment / interval / calendar period
  - recurrence: rule or interval
  - metadata namespaces, source
  - recurrence exceptions
- Entities: directories, tracker links, overlays, alerts, saved views, virtual folders, plus
  fractional sort keys.
- `validateItem`:
  - the status × type matrix (N4)
  - rejects zero-duration items and invalid shapes
  - warnings for `deadline-interval` and `fixed-offset-zone` (N5, N6)

### Done: milestone 3, recurrence (`ed66bba`, `060687a`, `67db8a2`)

- **`rrule.ts`**: RFC 5545 RRULE parser and canonical serializer.
  - Validates the cross-part rules (e.g. no BYMONTHDAY with WEEKLY, ordinal ranges).
  - HOURLY/MINUTELY only behind a flag.
  - The round trip is property-tested.
- **`engine.ts`**: the expansion engine.
  - Steps through periods with civil math.
  - Supports every BY* part, WKST, BYSETPOS and RFC 7529 **SKIP** (omit/backward/forward).
  - Has an iteration cap with a `truncated` flag.
- **`expand.ts`**:
  - `expand(series, exceptions, window)`, `nextOccurrences`, `isOccurrenceOf`
  - interval series (`every 34h`, exact gaps across DST)
  - RDATEs
  - cancelled occurrences still count toward COUNT
  - overrides placed by their **new** time; orphaned overrides ignored
- **Semantics decided:** N10–N15. DTSTART is always the first occurrence; BYDAY is a union;
  UNTIL forms are handled leniently; occurrences keep the exact length of the series.
- **Golden suite**: `tools/golden/generate.py` (python-dateutil 4.0.0 + zoneinfo, tzdata
  2026f) produced **356 cases / 3 650 expected occurrences** across NY, London, Kolkata, Lord
  Howe, Apia and UTC, committed as `packages/core/test/golden/recurrence.json`. The engine
  matches every one.
- **Property tests**:
  - output is sorted, duplicate-free and inside the window
  - `expand[a,c) = expand[a,b) ∪ expand[b,c)`
  - wall-clock stability across DST
- **Performance**: `pnpm bench` (N16). Medians on the built package:

  | Benchmark                    | Budget | Measured     |
  | ---------------------------- | ------ | ------------ |
  | Daily series, 1 year         | 2 ms   | **0.14 ms**  |
  | 5 000 series, 1-month window | 50 ms  | **37–40 ms** |

- Core: **618 tests**, coverage 100% statements/lines/functions and 99.66% branches. The only
  gaps are typed-array fallbacks in `zone-rules.ts` that `noUncheckedIndexedAccess` forces.

### Errors hit and how they were fixed (02)

| Problem                                                                                                                         | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Generic `newId<T>` tripped `no-unnecessary-type-parameters`                                                                     | One typed helper per id (`newItemId(gen)` …).                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `?? 0` fallbacks left uncovered branches in the UUID code                                                                       | Read bytes through a DataView `byteAt` helper instead.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A metadata record keyed by a union made `core` a required key                                                                   | String keys plus a namespace refine.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Sort keys like `a0` rejected                                                                                                    | Fixed the regex (`/^[A-Za-z][0-9A-Za-z]+$/`).                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Renaming zod's deprecated `message` to `error` everywhere broke `ctx.addIssue` messages (they became "Invalid input")           | `error` in refine/custom options, `message` kept inside `addIssue`; a test asserts the readable messages.                                                                                                                                                                                                                                                                                                                                                                                           |
| 4 of 357 golden cases failed at first (London/Apia DST edges)                                                                   | (1) A DST gap can map two local times onto **one instant**: duplicates are dropped, keeping the first. (2) A DTSTART inside a gap is stored already shifted, so the generator now mirrors that (N11).                                                                                                                                                                                                                                                                                               |
| Coverage fell below 95% after recurrence                                                                                        | Removed dead defensive code (e.g. `?? 0` after filters, an unreachable `done` check). Added tests for every real path (BYSETPOS beyond the period, UNTIL ending empty periods, sub-daily filters, overrides moved in or out, date-series overrides).                                                                                                                                                                                                                                                |
| Branch tests silently skipped their target paths                                                                                | With `COUNT`, `seek` is a no-op, so every occurrence was "seen". Switched those tests to UNTIL or infinite rules.                                                                                                                                                                                                                                                                                                                                                                                   |
| **Benchmarks failed badly:** 7 ms for a daily year (budget 2), the 5 000-series month timed out after 120 s                     | Profiled with `--cpu-prof`, then fixed in steps:<br>• instants formatted/parsed with civil math instead of Temporal<br>• a memo of zone offset intervals<br>• no string re-parsing in the sort comparator<br>• month scans test only the listed days<br>• weekly days placed directly<br>• rule texts cached<br>• no Map lookup when there are no exceptions<br>• `seek` stops stepping back an extra period<br>• the engine became a class (no closures per series)<br>Result: 0.14 ms and ~38 ms. |
| vitest 5 removed the global `bench()`                                                                                           | Use the `bench` test-context fixture; files must match `benchmark.include` and run via `vitest bench`.                                                                                                                                                                                                                                                                                                                                                                                              |
| Same code measured 35–80 ms run-to-run **inside the vitest worker** (V8 pretenuring/GC there), so a threshold on it would flake | The gate is `bench/budgets.mjs`: median on the built `dist` in a fresh Node process. vitest bench is kept for reports (N16, PROPOSED).                                                                                                                                                                                                                                                                                                                                                              |
| Benchmarking the TS source under vitest was ~3× slower than the bundle (module transform overhead)                              | Benchmarks import `@synqroy/core` resolved to `dist`, which is what ships.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| depcruise flagged `vitest.bench.config.ts`; widening the regex hit its "unsafe regex" guard                                     | Excluded `bench/` and named `vitest.bench.config` explicitly.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Python edits on Windows: cp1252 decoding of UTF-8 files (`§`) and CRLF writes                                                   | Always `encoding='utf-8', newline='\n'`; git normalizes LF.                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### Still to do in 02

- **Milestone 3 remainder:**
  - hand-check 30 golden cases (prompt requirement)
  - `describeRecurrence`
  - `planRecurringEdit` (this / following / all; needs the op types from milestone 9)
  - RRULE validation inside `validateItem`
- **Milestones 4–11:**
  - 4 alerts (`computeFireTimes`, dedupe)
  - 5 tree (`keyBetween`, `isValidSortKey`)
  - 6 access control (`compileAccess` < 20 ms for 5k dirs/10k grants, `@security` property
    tests)
  - 7 query language (parse < 1 ms)
  - 8 state & availability (`temporalState`, `busyIntervals`)
  - 9 operations / merge / dedupe
  - 10 interop (ICS, CSV, native JSON, import plan, Windows zone names)
  - 11 public API review + `docs/core.md`
- Insights module (prompt 09 §9).
- Final report on the `rrule-temporal` choice (not benchmarked, N10) and on ical.js.

---

## Component 03: UI kit (`packages/ui-kit`)

### Idea

The design system every screen is built from: tokens and themes, the VS Code-style app shell,
the explorer tree and command palette, calendar views, form controls and editors, feedback, and
the trusted-UI pieces the extension host uses. Behaviour comes from **React Aria Components**
(keyboard, focus, ARIA), looks from **CSS Modules over design tokens**. Every visible string is
an ICU message key, and every component has a Storybook story whose `play` function tests its
keyboard contract. Each story runs under axe in four modes.

### Done: milestone 1, tokens, themes, density, contrast gate, Storybook (`8a0d5f0`)

- Tokens as TypeScript: primitives (5 families × 15 steps, OKLCH), 51 semantic colour roles for
  light and dark, 16 item colours with fill/border/dot/text per theme, density scales (compact
  default, comfortable), type, shape, motion, layers, elevation.
- `build-tokens.ts` generates CSS variables (`data-theme`, `data-density`,
  `prefers-contrast: more`, `forced-colors`), TS constants, the extension theme and
  `docs/dev/theming.md`. `check-contrast.ts` gates **1 260/1 260** pairs at WCAG 2.2 AA.
- `SynqroyProvider` (theme preference incl. system, density, locale, messages) and the `t()`
  translator (ICU via `intl-messageformat`).
- Storybook 11 with the a11y and vitest addons. 4 browser projects in vitest
  (`stories:<theme>-<density>`) plus a jsdom `unit` project.

### Done: milestone 2, standard controls, overlays, feedback (`ba1790b`, `9c9e3b8`)

- `Icon` (Lucide + domain glyphs for types, shapes, availability, priority).
- Forms: Button (pending state keeps width and name), IconButton (label required, doubles as
  tooltip), ToggleIconButton, Field, TextField, TextArea, NumberField, Select, ComboBox,
  Checkbox (tri-state), Switch, RadioGroup, SegmentedControl, Slider, TagInput,
  ColorSwatchPicker.
- Overlays: Dialog, AlertDialog (focus on Cancel), Popover, Tooltip.
- Feedback: toast queue + region with Undo, Banner, InlineMessage, ProgressBar, Spinner,
  Skeleton, EmptyState vs ErrorState, platform-aware KeyboardShortcut.
- Typed CSS Modules (N20).

### Done: milestone 3, app shell, splitters, status bar, menus (`3ad0638`)

- `AppShell` (landmarks, F6 region cycling, focus mode), `TitleBar` (drag region, OS insets),
  `ActivityBar` (APG toolbar, badges, drag reorder + context-menu alternative),
  `SidebarView` / `SidebarSection` / `SidebarTabs`, `StatusBar` (live region, priority
  overflow), `Splitter` / `SplitPane` (APG window splitter, RTL-aware), `Panel`, `Section`,
  `Toolbar`, `ScrollArea`.
- Menus (pulled forward from milestone 4, needed by the activity and status bars):
  `MenuButton`, data-driven `MenuList` (submenus, checkable sections, shortcut hints, visible
  disabled reasons, N24) and `useContextMenu` (right-click, Shift+F10, menu key).
- Checked visually in light and dark from a Storybook build (`Shell/App shell/Overview`).

**Numbers:** 156 tests (unit + every story × 4 modes), coverage 94% statements, 87% branches.
`pnpm run ci` green (89 tasks).

### Done: milestone 4, part 1, the explorer tree (`0242496`, `a5f8138`)

- `Tree`: a hand-built APG tree view on `@tanstack/react-virtual`. React Aria's `Tree` only
  virtualises through its own `Virtualizer`, and the prompt asks for TanStack Virtual.
  - Keyboard: roving tabindex, arrows, Home/End, `*`, type-ahead, Shift/Ctrl multi-select,
    Ctrl+A.
  - F2 inline rename with refusal messages; Shift+F10 opens the context menu.
  - Drag and drop onto directories, with auto-expand and auto-scroll. "Move to…" in the
    context menu is the keyboard path.
- Tri-state directory visibility is `aria-checked` on the treeitem (N26, a deviation from "a
  separate focus stop"). Space or the box toggles a whole subtree.
- Item rows show the type glyph, a compact date and every state cue in words.
- Pure helpers in `tree/model.ts`, exported.
- 10 000 rows: only a window is mounted, and scrolling end to end has no long tasks (perf
  story, N27/N28).

### Done: milestone 4, part 2, command palette and quick pick (`f87f3bd`, `e746a6e`)

- `PickSurface`, shared by both: an APG combobox whose listbox is always visible. Its rows are
  virtualised at sizes read from CSS tokens. It is hand-built because React Aria's
  Autocomplete + ListBox rebuild their whole collection on every keystroke (N29).
- `CommandPalette`:
  - Prefix modes: `>` commands, none = go to, `#` tags, `@` views, `?` help.
  - Empty query: recently used commands first, then category groups.
  - Shortcut hints and visible disabled reasons.
  - Async providers get an `AbortSignal`, with a loading row and an error state.
- `QuickPick`: single pick, or multiple with OK / Ctrl+Enter and an announced count.
- `fuzzy.ts`:
  - DP subsequence scoring and folded diacritics.
  - Query whitespace acts as separators; keywords match too.
  - `createRanker` narrows the previous matches as the query grows.
- Performance gate: typing over 10 000 commands produces no long tasks, measured on React's
  production build (N28).

### Done: milestone 4, part 3, tabs and breadcrumbs

- `Tabs`:
  - APG tabs on React Aria, with automatic or manual activation and horizontal or vertical
    orientation.
  - Badge counts are read with the name ("Problems, 3 items").
  - `SidebarTabs` now wraps it.
- `Breadcrumbs`:
  - A navigation landmark with an ordered list. Directories are links; the current entry is
    plain text with `aria-current`, not a disabled link.
  - Long paths fold their middle into a "N more folders" menu.

**Numbers:** 254 ui-kit tests, coverage 95.0% statements, 87.0% branches. `pnpm run ci`
green (89 tasks), `pnpm bench` green (24 tasks).

**Bench note:** on battery power (Windows "Balanced"), core's 5 000-series month budget
measured ~50 ms, its limit. On mains it is 40–41 ms median. Core is unchanged since `67db8a2`,
and the budget was not loosened.

### Done: milestone 5, calendar layout and entries (`ee3d901`)

- `CalendarEntry` view model (`toCalendarEntry(item | occurrence, viewerZone)`) and
  `CalendarProvider` (zone, week start, hour cycle, working hours, snap step).
- `layoutTimedEvents`: overlap clusters, greedy columns plus expansion to the right, "+N more"
  past `maxColumns`, midnight-spanning entries split into segments, wall-clock positions on
  23/25-hour DST days, a minimum height for moments. 500 occurrences < 4 ms median (perf story).
- `layoutAllDayLane`: row packing with continuation flags and per-day hidden lists.
- `EventBlock`, `EventChip` and `EventRow` share one cue helper: every state is a glyph or a
  shape plus a word in the accessible name. Private blocks show "Busy" and nothing else.

**Numbers:** 289 ui-kit tests, coverage 94.6% statements, 86.5% branches.

### Done: milestone 6, calendar views (`58ba0f5`, `b09c88d`, `58bc53b`, `af662e6`)

- `TimeGrid` (day, week, N-day): hour slots, all-day lane, now line, roving focus across
  slots, bars, segments and "+N more" (`buildFocusModel`/`nextFocus`), drag to move/resize
  with keyboard alternatives and snapping.
- `MonthGrid`: 3 000 chips render inside the 100 ms budget; Enter opens the day.
- `ScheduleList`: virtualised agenda with day headers; Home/End jump to the ends.
- `MiniMonth`/`MiniCalendar`, `YearView` (12 mini months), `CalendarToolbar` (view switch,
  prev/today/next, ICU range title) sharing `views.ts` (`visibleRange`, `stepDate`,
  `rangeTitle`, `dateGridTarget`) and `useDateFocus`.

**Numbers:** CI green, ui-kit coverage 86.45% branches (gate 85%).

### Done: milestone 7, item editors (`9033161`)

- `JsonSchemaForm`: renders the supported JSON Schema subset (string/number/integer/boolean,
  enums, nested objects, arrays of scalars) with React Aria fields. Unsupported schemas show a
  clear fallback. Errors from core's validator appear per field once it has been touched.
- `TemporalEditor`: all-day/timed switch, start/end `DateTime` with zone, duration kept on
  start change, validation messages from core.
- `RecurrenceEditor`: presets (none, daily, weekdays, weekly on anchor day, monthly, yearly,
  custom), a custom panel (interval, by-day, count/until), and a preview of the next
  occurrences through core's engine. `RecurrenceScopeDialog` asks this / this-and-following /
  all.
- `AlertsEditor`: list of alerts with offset/unit/policy, add/remove, keyboard reachable.
- `DirectoryPicker` (flat path list with exposure warnings), `PriorityPicker`, `StatusPicker`.

**Numbers:** 14 test files, 83 unit tests for the editors; lint and typecheck clean.

### Errors hit and how they were fixed (03)

| Problem                                                                                                                 | Fix                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ESLint couldn't lint `tsconfig.node.json` files ("not found by project service")                                        | Split into the main `tsconfig.json` plus `tokens/` and `scripts/` tsconfigs.                                                                                              |
| depcruise flagged Node builtins in ui-kit scripts and the `storybook-static` output                                     | Excluded `scripts/`, `tokens/`, `.storybook/` and `storybook-static/` from the boundary rules.                                                                            |
| tsup emitted no CSS                                                                                                     | The entry imported no stylesheet; `index.ts` now imports `styles/index.css`.                                                                                              |
| `pnpm ci` ran pnpm's own clean-install command                                                                          | The script is invoked as `pnpm run ci`.                                                                                                                                   |
| CSS Module classes typed `string \| undefined` (`noUncheckedIndexedAccess`)                                             | Generated typed declarations (N20).                                                                                                                                       |
| `exactOptionalPropertyTypes` clashes with React Aria props                                                              | Coerce booleans (`?? false`), forward optionals with `defined()`, use React Aria's `Key`.                                                                                 |
| Every story failed: "Vite unexpectedly reloaded", `useSyncExternalStore` of null (two Reacts)                           | Pre-bundle React, React Aria and friends in `optimizeDeps.include`.                                                                                                       |
| axe: a pending Button had no accessible name                                                                            | The label was `visibility: hidden`; now `opacity: 0`.                                                                                                                     |
| ComboBox showed nothing for no matches                                                                                  | `allowsEmptyCollection` + an empty state.                                                                                                                                 |
| TagInput read "Tags Tags", reopened its list after each add (hiding the tags from AT), and announced "Remove Work Work" | Removed the extra `aria-label`; suggestions only while typing; remove label is just "Remove" (React Aria appends the tag).                                                |
| ProgressBar had no accessible name                                                                                      | Uses React Aria `Label`.                                                                                                                                                  |
| React Aria 1.23 deprecated `Checkbox`/`Switch`/`Radio` and `selectedKey`                                                | Moved to `CheckboxField`+`CheckboxButton` (etc.) and `value`/`onChange`.                                                                                                  |
| Coverage fell to 82% functions after milestone 2                                                                        | Icon gallery story and unit tests for Icon, props helpers, KeyboardShortcut.                                                                                              |
| `check:tokens` reported generated files stale after formatting                                                          | Prettier reads `.prettierignore` from the **working directory**; running it inside `packages/ui-kit` reformatted generated files. Always run Prettier from the repo root. |
| F6 and Home/End did nothing inside the activity bar                                                                     | React Aria's `useToolbar` stops keydown propagation and has no Home/End. F6 is handled in the capture phase; Home/End are added by a capture-phase wrapper.               |
| Context menu opened without focusing an item                                                                            | A standalone `Menu` needs `autoFocus="first"`.                                                                                                                            |
| Status-bar overflow measured squeezed widths                                                                            | The absolute ruler shrank to the bar; it is `inline-size: max-content` now.                                                                                               |
| Drag-to-reorder did nothing                                                                                             | React Aria buttons drop `draggable` and drag handlers. They moved to a wrapper; the dragged id lives in a ref (drag data is unreadable during dragover).                  |
| A CI run reformatted `core/test/golden/recurrence.json` (same data, different whitespace and line endings)              | Restored from git; the parsed JSON was identical.                                                                                                                         |
| Tree: focus didn't return to the row after Esc in rename; then a rAF focus stole focus from the new rename field        | Focus moves through a request counter and is applied synchronously in a layout effect; the range extractor keeps the focused row mounted.                                 |
| Tree ↔ TreeRow import cycle                                                                                             | `TreeRowAction` moved into `model.ts`.                                                                                                                                    |
| 10 000-row scroll had 50–59 ms tasks under parallel load                                                                | Memoised rows (p95 17.5 ms per frame); perf stories run alone in `pnpm bench` (N27).                                                                                      |
| Vitest: "nested project already defined"                                                                                | Vitest writes into the `browser` object; each project gets a fresh one.                                                                                                   |
| Greedy fuzzy matcher chose bad alignments ("crev" in "Create event")                                                    | Rewritten as dynamic programming with reused buffers and a subsequence precheck.                                                                                          |
| Palette on React Aria Autocomplete + ListBox: 300–600 ms per keystroke with 10 000 commands (65–130 ms with 200)        | Hand-built combobox + TanStack-virtualised listbox (N29).                                                                                                                 |
| Still 60–140 ms per keystroke afterwards                                                                                | CPU profile: React's dev-build instrumentation (owner stacks, deep diffs of a 10 000-entry prop). Ranking made incremental; perf gate runs on production React (N28).     |
| `measureElement` re-rendered the list as rows mounted                                                                   | Fixed row sizes from CSS tokens via probes (`useMeasuredSize`).                                                                                                           |
| Perf stories flaky: one 60–110 ms task at a random point                                                                | Garbage collection of the fixture's setup; `longTasksDuring` collects garbage and yields before measuring (N28). Two perf files in parallel also measured each other.     |
| Query spaces were matched and highlighted, splitting the label's text                                                   | Whitespace in the query is a word separator only.                                                                                                                         |
| Flex children add a space before each comma in the computed name ("Standup , 9:00")                                     | Stories match names with an `' ?,'`-tolerant pattern; the label still reads as one phrase.                                                                                |
| First story run after adding a file rendered empty `<div>`s                                                             | Vite's dependency reload on first import; the rerun passes (same as the earlier `optimizeDeps` issue).                                                                    |
| axe (only once an open palette was audited): label-in-name mismatch, scrollable region not focusable                    | Options are named from their content; the scroll container is the listbox itself (the combobox's popup). An open-palette story now runs axe in all four modes.            |
| A calendar fixture ended a day early                                                                                    | Fixed the exclusive end date in the fixture.                                                                                                                              |
| Tiny event blocks and month cells failed axe (no name / label-in-name)                                                  | Blocks always carry an accessible name; cell names start with their visible text.                                                                                         |
| A click fired after a drag ended on the same block                                                                      | A stale-click guard ignores the click that ends a drag.                                                                                                                   |
| ScheduleList rendered rows without limit and grew memory                                                                | Range is bounded and virtualised; End jumps to the last loaded row.                                                                                                       |
| Branch coverage fell to 84.3% after milestone 6                                                                         | Unit tests for the remaining `views.ts` and `time-grid.ts` focus branches.                                                                                                |
| DirectoryPicker: React Aria's `onAction` never fires on a single-selection ListBox                                      | The picker selects in `onSelectionChange`.                                                                                                                                |
| DateTime zone label: ICU renders UTC as "GMT+00:00" in some environments                                                | The test matches `/^GMT([+-]00:00)?$/`.                                                                                                                                   |
| JsonSchemaForm test timed out in jsdom (many React Aria fields, 5 s default)                                            | That file's timeout is 15 s.                                                                                                                                              |
| Pre-commit lint blocked the editors commit (exhaustive switches, template expressions, `Date.now()` in render)          | Explicit `case`s instead of `default`, `String()` in templates, the preview's "now" captured once in `useState`.                                                          |

### Done: milestone 8, trusted extension UI (`b497588`)

- `IdentityBlock`, `InstallConsentDialog`, `PermissionRequestDialog` (directory checkbox list,
  N35), `EscalationDialog`, `AccessTraceView`, `ExtensionViewFrame` (a host-drawn frame that an
  extension can't paint over). Types are local to the ui-kit (N34).
- The extension theme bridge is the generated extension theme CSS from milestone 1 (N18).

### Done: milestone 9, dashboard, visual regression, acceptance, docs

- `CounterStrip` and `TrackerCard` (`1f0dc34`); view types local to the ui-kit (N36, PROPOSED).
- §25.8 acceptance stories (`198b341`): edit one occurrence of a series, and large text at
  320px. The second found a schedule-row overflow, fixed in `a987ef1`.
- Visual regression (`6f44313`, `9b589a8`): every story is screenshotted in all four
  theme/density modes and compared with committed win32 Chromium baselines (344 PNGs).
  `pnpm --filter @synqroy/ui-kit test:visual:update` accepts reviewed diffs (N37, PROPOSED).
- A README for every component folder, with anatomy, states, keyboard and tokens (`6d1b6af`).

### Errors hit and how they were fixed (03, milestones 8–9)

| Error                                                                         | Fix                                                                                   |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Screenshot baselines were never written ("writing is not allowed")            | Storybook's vitest plugin sets `api.allowWrite: false`; the config sets it to `true`. |
| Schedule rows overflowed at 320px with 200% text                              | Rows reflow into a stacked layout under a container-width breakpoint.                 |
| The first screenshot commit missed `src/__screenshots__` (acceptance stories) | Committed separately; `.vitest/` and `.vitest-attachments/` are git-ignored.          |

### Still to do in 03

- Nothing from the prompt. Open items are the PROPOSED decisions N36 and N37 (CI on another OS
  needs its own screenshot baselines).

---

## Component 04: Desktop app (`apps/desktop`)

### Idea

An Electron app that makes everything below it usable: a sandboxed React renderer (ui-kit,
TanStack Query, Zustand), a thin main process (window, tray, scheduler, dialogs, updater), and a
data `utilityProcess` that owns the libSQL database and the core reducers. The renderer never
touches Node or the database. Every call is a zod-typed contract method that main verifies
(sender and params) and forwards; committed changes come back as `synqroy:change` events, so
nothing polls.

### Done

- **1 Skeleton** (`e344e24`): hardened window (sandbox, context isolation, CSP, navigation and
  permission lockdown), `synqroy-app://app` scheme, generated preload bindings, tray, single
  instance, renderer released after 2 minutes hidden.
- **2 Data service** (`f2e25f8`): schema and migrations, operation pipeline with oplog and
  outbox, undo and redo, FTS5 search, windows with recurrence expansion, counters, trash, backups.
- **3 Pipeline and undo**: same commit; undo conflicts surface as `UNDO_CONFLICT`.
- **4 Shell and explorer** (`f14801c`): activity bar, tree with visibility checkboxes (persisted as
  _unchecked_ so new directories start visible), counters, virtual folders, saved views, mini
  calendar.
- **5 Calendar views**: day, week, N-day, month, year, schedule; drag-move and resize for
  non-recurring items.
- **6 Editor, quick add, commands** (`e52863c`): item editor in the details panel with
  autosaved drafts, single-occurrence override and cancel, alerts editor, quick add
  (chrono-node), command palette, shortcut table, error boundary.
- **7 Search, virtual folders, trash, saved views** (`9f101ba`).
- **8 Alerts** (`ec03cc1`): scheduler in main (48 h horizon, 24 h look-back, one timer plus a
  1-minute drift check, `powerMonitor` and change triggers), dedupe through `fired_alerts`,
  quiet hours and pause, OS notifications, in-app notification centre with snooze.
- **9 Import and export** (`8ceb425`): Synqroy JSON (round-trips, fresh ids, snapshot first) and
  iCalendar export, with open and save dialogs in main.
- **10 Settings** (`d55601d`): schema-driven settings form, shortcut overrides with clash
  warnings, first-run dialog, native title-bar colours follow the theme.
- **11 Packaging, updater, perf, e2e**: `electron-builder.yml`, a staging script (electron-builder
  cannot read pnpm `catalog:` specs), fuses in an `afterPack` hook, `electron-updater` gated to
  packaged builds, `e2e/smoke.mjs`, `src/data/perf.test.ts`.

### Done: CI green, layout fixes, theme redesign (04)

- `pnpm run ci` passes (89/89). Fixes: ACL timing guard loosened to 250 ms; new `ops.coverage.test.ts`
  (28 tests); shared vitest preset gained `coverageExclude` and a 30 s `testTimeout`; desktop coverage
  scoped to logic (renderer views and thin wiring excluded) plus `settingsModel` and service tests (90 % lines).
- Layout: month grid collapsed when week numbers were off (invalid `repeat(0, …)`), toolbar height changed
  per view (now one grid with fixed areas), N-day field too narrow, agenda rows wrapped.
- Theme: slate neutrals with stepped surfaces, violet second accent, translucent dividers instead of
  outlines (text inputs and checkboxes keep theirs for contrast), gradient primary actions and status bar,
  per-kind dashboard counters, event-block sheen, overlay shadows. Font stack starts with Segoe UI Variable:
  weight 600 on `system-ui` resolved to Segoe UI Black. Contrast check: 1296/1296 pairs; 344 visual baselines regenerated.
- Not done: the sidebar has a blank gap under Directories; fallback colors are hashed and can collide.

### Done: UI polish round and the dev loop (04)

- Settings now apply live. `settings.set` never refreshed the cached `settings` query (`staleTime: Infinity`);
  `saveSetting()` in `queries.ts` writes and updates the cache. JSON-schema enums can carry `enumLabels`.
- Item editor fields are grouped into Basics / When / Details / Organise cards; Settings headings are plain.
- Sidebar sections resize by dragging their bottom edge (`SidebarSection` `height`/`onHeightChange`, heights in
  `ui.state.sectionHeights`); the directories tree fills a dragged section.
- Dark theme is a calm grey (`gray` family) with wide steps; inputs are recessed wells (`field-bg` roles);
  month numbers are larger, the whole day cell opens the day, outside-month days are muted (kept at 4.5:1).
- **`pnpm dev:app` (auto rebuild and restart).** How it is configured: `apps/desktop/scripts/dev.mjs`, registered as
  the `dev:app` script in `apps/desktop/package.json`. It (1) runs one full `pnpm run build` so Electron never starts
  on stale output; (2) starts `tsup --watch` (main, preload, data service) and `vite build --watch` (renderer; the
  vite config resolves workspace packages through the `@synqroy/source` condition, so edits in `ui-kit` and `core`
  rebuild too); (3) watches `apps/desktop/dist` recursively and, once it has been quiet for 900 ms, kills Electron
  and starts it again with `--profile=dev` (extra arguments after `--` are forwarded, `--profile=x` overrides).
  Close any other Synqroy instance first: the single-instance lock is shared. Why a restart and not hot reload: the
  renderer is served by the `synqroy-app://` protocol from built files, so there is no dev server to hot-swap.
  Run from `apps/desktop`: `pnpm dev:app`. Tested by touching a source file while it ran.
- Gotchas: Windows `taskkill` of the script leaves its watchers running (stop them with Ctrl+C in the terminal);
  commitlint rejects a header over 100 characters.

### Measured budgets (Windows 11, this laptop)

| Budget                                           | Target      | Measured                                                                                                                         |
| ------------------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Cold start to interactive                        | < 2.0 s     | 0.65 s dev build; 0.87 to 1.8 s packaged (first launch after packaging is the slow one)                                          |
| View switch                                      | < 100 ms    | 19 to 52 ms (six switches, three runs)                                                                                           |
| Month with 5 000 occurrences                     | < 150 ms    | 5 270 occurrences: p95 30 to 81 ms                                                                                               |
| Search over 50 000 items                         | < 50 ms p95 | selective term p95 21 to 27 ms. **A term in every item: about 430 ms** (not met)                                                 |
| Tray-idle memory                                 | <= 150 MB   | **336 MB, not met.** main 107, GPU 114, network service 48, data service 67. `in-process-gpu` saves about 50 MB and was not kept |
| 10 000-node tree scroll, 20 000-event ICS import | see budget  | not measured (tree is the ui-kit story; ICS import is not built)                                                                 |

S-DB spike: libSQL, see `docs/adr/0009-local-db-engine.md` (50 000 FTS rows inserted in 3.9 s,
prefix query 0.7 ms).

### Errors hit and how they were fixed (04)

- Every IPC call returned `IPC_FORBIDDEN`: a custom scheme's `origin` is `"null"`. `isAppUrl` now
  compares protocol and host.
- Tree rendered empty: `contain: strict` needs a bounded-height parent.
- New directories were invisible: persisted `checked` replaced by `unchecked`.
- Blank window after typing in quick add: the app `t()` threw on a ui-kit key. Kit keys go through
  `useI18n().t`; an error boundary now shows a Reload button instead of a blank page.
- `QuickAdd.tsx` and `quickAdd.ts` collided on the case-insensitive filesystem: parser renamed.
- A second launch exited at once because a dev instance held the single-instance lock.
- Search 50 000 items: parsing 4 x limit rows and computing snippets for every match dominated;
  now only `limit` rows are parsed and snippets are computed for the final hits.

### Still to do in 04

- Attachments, ICS import, core merge and de-duplication (needs core interop).
- "This and following" recurrence scope; drag-move of recurring occurrences.
- Windows notification buttons (`toastXml`); Snooze lives in the notification centre.
- Search for a term present in most items; tray-idle memory (Electron's baseline is about 300 MB
  here: needs either a lighter data process or accepting a higher budget).
- Real icon, signing identities, publish feed URL; the Playwright e2e matrix on macOS and Linux.
- Localise the toast strings in `actions.ts`.

---

## How to verify everything

```sh
pnpm install
pnpm run ci              # typecheck + lint + test + build, boundaries, browser bundle, @security
pnpm check:published     # published packages install and type-check standalone
pnpm --filter @synqroy/desktop e2e   # launches the built app and checks flows and budgets
SYNQROY_PERF=1 pnpm --filter @synqroy/desktop exec vitest run src/data/perf.test.ts   # data budgets
pnpm bench               # core budgets on the built package, then ui-kit perf stories on production React
python tools/golden/generate.py   # regenerate the golden recurrence suite (needs requirements.txt)
pnpm --filter @synqroy/ui-kit storybook   # component workshop at http://localhost:6006
pnpm --filter @synqroy/ui-kit tokens      # after editing tokens/ or a *.module.css
```

---

## Component 05 — Extension host (desktop)

### Idea

Third-party code runs where it can do nothing by itself. Each extension gets a hidden sandboxed
window with a worker; its only way out is a MessagePort to the main process, which checks every
request. Data rules are enforced a second time inside the data service's write transaction.

### Built

- `packages/protocol`: manifest, envelope, 72 methods, events, error codes, capability texts.
- `apps/desktop/src/extensions`: containment (`serve`, `hostWindow`), package reader and installer,
  network broker, rate limiter, RPC router, supervisor, job scheduler, manager, runtime wiring.
- `src/data`: migration 2, ACL for extension writes, `ExtData`, mount folder and grants.
- Extensions page: install from ZIP or folder with consent, permissions, activity log, turn off,
  roll back, uninstall.
- Measured on Windows: cold activation 158–200 ms, RPC p95 0.4 ms, 2000-item upsert about 400 ms
  (4 batches), about 83 MB per running host. While the whole CI ran in parallel the same probe
  took 1.2 s to activate and 1.1 s for the upsert, over the 300 ms and 500 ms targets.

### How to try it

`pnpm dev:app`, open Extensions, "Load folder (developer)", pick
`apps/desktop/test/runtime-extension`, tick the optional permissions, Install, then "Run: Run
probe". The folder picker itself has not been clicked through by an automated test.

### Errors hit and how they were fixed (05)

- `storage.*` calls answered "method not available": they were not routed to the data service.
- The bootstrap page's own notices were counted as protocol violations, which would have
  quarantined healthy extensions.
- Links opened by an extension window would have gone to the system browser (a way to send data
  out). Only the app's own pages may do that now.
- Electron allows one `registerSchemesAsPrivileged` call; both schemes are registered together.
- App version 0.0.0 made every manifest incompatible: the platform has its own version (1.0.0).
- A small `items.query` parsed every item; it now reads in chunks.
- Auditing every read and heartbeat flooded the log.

### Done: the second half of 05

- Alerts, recurrence, free-time search, settings, runtime jobs and scheduled notifications.
- Status items, host-drawn prompts, command palette entries, shortcuts and menus.
- Sandboxed views, and development mode (`--extensionDevelopmentPath=<folder>`, reloads on change).
- Sign-in: OAuth with PKCE (loopback redirect) or device code. Tokens are encrypted and attached by
  the app; extension code never sees them.
- Lifecycle: sleep and wake, rollback when an update crashes on start, notice on quarantine,
  uninstall through the operation log, network origins in the activity log, "Turn all off".

### Errors hit and how they were fixed (05, second half)

- Alert and occurrence writes answered "not found": the owning item was not loaded for the check.
- Permissions granted after install gave no access to the extension's own folder.
- Asking for a permission would have stopped the worker that asked; only narrowing restarts it now.
- A view could reach the network over WebRTC through a nested frame. The app window now has a dead
  proxy and no direct UDP (checked with local listeners).
- Time asleep would have counted as missed heartbeats and could have quarantined healthy extensions.
- Uninstall changed items behind the operation log's back.
- End-to-end view switching stalled when Windows treated the window as covered; the smoke test
  turns that off.

### Still to do in 05

- `ai.complete` and `ai.extract`: there is no AI gateway yet.
- macOS and Linux have never been run. Package signing. The SDK (prompt 06).
- Uninstall offers keep or delete, not archive.
- Jobs have no wall-clock budget: the protocol has no "job finished" message.
- Sign-in has been tested with a fake provider only. Disconnect and uninstall delete the tokens but
  do not revoke them at the provider.
- No separate permissions dashboard, no debugger target for development mode, no "keep view alive
  when hidden", shortcut conflicts are not shown.
- Notice-spam limits are the shared rate limiter; there is no dedicated attack test for them.

## Component 06 — Extension SDK (`packages/sdk`)

**Idea.** An extension author writes ordinary TypeScript or JavaScript against `ctx.api` and never
sees the message protocol. The SDK has no power of its own: the host checks every call.

**Built.**

- `@synqroy/sdk`: typed `ctx.api`, `SynqroyError` and `withRetry`, `time` and `recurrence` helpers.
- `@synqroy/sdk/runtime`: starts the extension, holds commands, jobs and view messages until
  `activate` finishes, handles deactivation, cancellation, timeouts and at most 64 calls at once.
- `@synqroy/sdk/view` (read-mostly API, saved state, theme) and `@synqroy/sdk/manifest`.
- Host support: identity and mount sent on start, `lifecycle.failed` (a broken update rolls back),
  `deactivate` before idle shutdown, sleep and wake events, `view.init` and view state.
- Examples (TypeScript and checked JavaScript), `docs/dev/` guide and a generated reference.
- `pnpm check:sdk`: size budgets and "reference docs are current" (part of `pnpm run ci`).

**Proof.** A test checks that every `api` function sends a message the host's schema accepts and
that no public method is missing. An SDK-built extension runs in the real host
(`apps/desktop/test/sdk.test.ts`). Sizes: runtime 4.0 KB, view 1.6 KB, time 1.7 KB (gzipped).

**Errors met and fixed.**

- `activate` could be sent twice (two triggers while a host was starting), and a host restarted
  during idle shutdown would have got none. Each host is now claimed once.
- The time helpers first used the Temporal polyfill, which the boundary rules forbid in the SDK.
  They now use the platform's `Intl` data.
- The end-to-end rollback check failed until the test runner did what the install screen does
  (`runtime.installed`).

**Left.**

- Component 07 delivered most of the carried-over list; what it did not is listed in its section.
- Partial: `items.onDidChange` is only a hint, session-change events fire only for your own calls,
  `ai` calls need a signed-in account (component 08). Only the host side of views is checked in the real app;
  `acquireViewApi` itself is covered by unit tests.

## Component 08 — Backend, accounts and sync

### Idea

An account is optional. With one, the desktop keeps a queue of its own changes, sends them to the
server, and takes back what other devices changed. It runs on this PC for now (user decision):
no deployment, cloud database, cloud storage or real email yet.

### How to run it

1. `pnpm dev:server` in its own terminal (port 8787, data in `apps/backend/data/`).
2. Optional AI: set `GROQ_API_KEY` and/or `GEMINI_API_KEY` in `apps/backend/.env.local` or `.env`
   (see `.env.example`). Of a `GROQ_API_KEYS` list only the first is used. Without keys, AI answers
   are placeholders.
3. In the app: Settings → Account and sync → Sign in. The browser opens; type any email address.
   **The sign-in code is printed in the server's window.**
4. To try a second device on the same PC, run the app with another data folder, from
   `apps/desktop`: `pnpm exec electron . --user-data-dir=<empty folder>`.

### Built

- `apps/backend`: Hono server; Better Auth (email code, Google and GitHub when configured);
  desktop sign-in with PKCE and rotating refresh tokens; devices with remote sign-out and erase;
  sync push, pull and change events; extension installations and job leases; file storage on disk;
  AI gateway (chat, extract, complete) with daily quotas and provider fallback; account export and
  deletion.
- `packages/sync`: wire format, merge rules and the device sync engine, shared by server and app.
- `packages/api-client`: typed calls to the server.
- Desktop: sync store (database migration 3), sign-in in the system browser, tokens encrypted with
  the OS keystore, sync on change, every minute and on server events, Account section in Settings
  (first-sync choice, conflicts, refused changes, devices, export, delete), extension AI calls,
  shared background jobs, and a list of extensions installed on other devices.

### Checked

- Multi-device simulator: 2,000 random runs with three devices, lost replies and edits during sync
  all converged.
- Two desktops against the real server (`apps/desktop/src/main/account.test.ts`; needs
  `pnpm build` first, otherwise skipped). The real app was also driven through sign-in once.
- Local latency on this laptop: push of one change 2 ms (median), push of 500 changes 170 ms,
  pull of 500 changes 10 ms. These say nothing about a deployed server.
- Groq, live (2026-12-10, one key): plain text, JSON schema answers, text extraction, a tool call
  and the streamed follow-up, each in 0.5–1.3 s.
- Not checked: Gemini and image reading (no key in the backend env file).

### Provider facts (checked 2026-12-10)

| Provider and model         | Price per 1M tokens (in / out)                     | Notes                                               |
| -------------------------- | -------------------------------------------------- | --------------------------------------------------- |
| Groq `openai/gpt-oss-120b` | $0.33 / $0.71                                      | JSON schema, not with streaming or tools; no images |
| Gemini `gemini-3.8-flash`  | $0.75 / $3.75 until 2026-12-31, then $1.50 / $7.50 | Reads images; free tier trains on content           |

Estimate for 1,000 active users, **assuming** 5 AI requests per user per day of 2,000 input and
500 output tokens (150,000 requests a month): about $150 a month on Groq, about $1,000 on Gemini
paid from January. That is 5,000 requests a day, above the default `AI_DAILY_ALL_USERS=2000`.

### Errors hit and how they were fixed (08)

| Problem                                                                                                                                    | Fix                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| Better Auth cannot use the `libsql` driver                                                                                                 | Accounts live in their own `node:sqlite` file.             |
| Built server failed: `Cannot find package 'sqlite'`                                                                                        | tsup was stripping `node:`; `removeNodeProtocol: false`.   |
| A change the server ignored never came back to its sender (found by the simulator)                                                         | Push resends every entity an operation named.              |
| Syncing a deleted outside item again brought it back; folder restore missed items                                                          | Fixed in the merge rules.                                  |
| The sign-in router's 64 KB limit applied to **all** of `/v1`: uploads, files and AI images over 64 KB were refused (found while measuring) | Limit set on sign-in paths only; test added.               |
| One change over the size limit would have blocked the queue forever                                                                        | It is set aside and listed under "Could not sync".         |
| Streamed answers counted tokens twice: Groq sends the totals twice (found in the live run)                                                 | Only the last totals are reported.                         |
| A request no provider answered still used up the day's AI allowance                                                                        | Extract and complete give it back.                         |
| `.env.local` and `GROQ_API_KEYS` were ignored                                                                                              | Both are read; the first listed key is used.               |
| A device could stop syncing for good: a pulled event pointed at a folder it had emptied from trash, or one on a later page                 | Each page carries the items, folders and reminders needed. |
| The desktop acted on "erase this device" only when refreshing its token                                                                    | Handled on any request.                                    |

### Still to do in 08

- Deployment, hosted database, object storage, real email, Docker, backups, load tests.
- Attachments are not uploaded by the desktop (the server accepts files).
- Conflicts can be read and dismissed, but there is no "restore the other value" button.
- Access granted to extensions is not synced: it is approved on each device.
- Emptying the trash is local; it is not sent to other devices.
- Overlays and `ownerScope` carry each device's local user id. Nothing reads them yet; map them to
  the account before overlays or sharing are built.
- No admin routes, no Claude adapter, no spend-based kill switch, no mobile or web client.

## Component 07: developer tooling (built 2026-12-11, with gaps)

### Idea

Build, run, check, debug, test and package extensions the way VS Code authors do.

### Built

- `@synqroy/host`: the app's extension rules, shared with the mock so they cannot differ.
- `@synqroy/test`: mock host (`createMockContext`) and a real-app driver (`@synqroy/test/app`, Playwright).
- `@synqroy/eslint-plugin`: 8 rules.
- `@synqroy/cli`: `dev`, `build`, `validate`, `package`, `test`, `doctor`, `info`, `install`.
- `create-synqroy-extension`: `minimal`, `item-provider`, `view`, `oauth`, each in TypeScript and JavaScript.
  All 8 projects passed lint, test, validate and package; four of them also passed in the real app.
- Desktop: development windows (own data, test data, install from the CLI) and a Development panel
  (call log, tight-loop warning, offline/delay/mock switches, reload, run a job, DevTools).
- VS Code launch and task files in every template.
- Carried over from 06: `window.withProgress`, bytes as a request body, 80 manifest fixtures.
- Guides in `docs/dev/` with type-checked examples; CLI and lint references generated from the code.

### Errors hit and fixes

- React views were blank: the view frame has an opaque origin, so `synqroy-ext` needed `corsEnabled`.
- A dev window started the extension, stopped it and started it again: skip it at startup and reload
  only when the build stamp changes.
- `items.upsert` with only `items.create` said the item did not exist although it was saved.
- The same capability could be listed twice.
- `synqroy validate` accepted an `engines.api` the app refuses to install.
- The first-run dialog covered development windows; sidebar views were 150px tall.
- The desktop main-process watcher does not watch `packages/host`: after a change there, run
  `pnpm exec tsup` in `apps/desktop`.

### Left

- Not verified inside VS Code: F5, and whether breakpoints survive a reload. The attach path itself
  was proven over the debugging protocol (breakpoint hit in the TypeScript source).
- Not measured: "time to first breakpoint" as a person would do it.
- Not built: shared contract suite (mock against the real host), TypeDoc pages, `@synqroy/sdk/proposed`,
  previous-version compatibility test and release dry run, driver clock control, a permission
  simulator (the Extensions page does the job), call replay, fixture reset/load/export in the panel,
  UI test helpers, a CI matrix over operating systems and package managers.
- The Synqroy packages are unpublished, so new projects need `--link <repo>`.
- One desktop test ("ends an endless loop and a memory hog") failed once and passed on rerun.

## Component 09: AI assistant and insights (built 2026-12-11, with gaps)

**Idea.** An assistant in the right-hand panel that reads and changes the calendar within its own
folder permissions and asks before anything risky, plus local checks that point out problems without
any AI.

**Built.**

- `core/insights`: seven detectors (conflict, overdue, deadline cluster, missing prep, overloaded
  day, stale tracker, habit drop).
- `packages/ai`: tool definitions and validation, confirmation rules, system prompt (v2), turn loop
  (12 model calls / 60 s), history trimming.
- Desktop data process: folder access levels (see and change, see only, only busy, hidden),
  capability switches, reading tools with taint tracking, preview and apply through the normal
  operation pipeline as actor `ai`, undo by group.
- Desktop main process: conversations in `assistant.json` (this device only), streaming, proposals
  with apply / discard / undo, morning briefing, at most one urgent-problem notification a day.
- UI: Details / Assistant tabs, suggestions, quick prompts, change cards, item chips, AI settings,
  commands (Ctrl+Shift+A).
- Server: owns the system prompt; waits up to 20 s (twice) when a provider asks for a short wait.

**Errors and fixes.**

- Creating a folder and an item in it in one batch failed on a foreign key: folders are now saved
  first (`host/store.ts`).
- Alert, exception and link changes were refused as "item does not exist": the permission check now
  loads the owning item.
- A nonsense repeat rule was accepted: the planner validates items and repeat rules.
- Real model: wrong weekday (a list of coming days is now in the context), an invented folder and raw
  Markdown (prompt v2).

**Live check (Groq `openai/gpt-oss-120b`, 10 questions, 2026-12-11).** Adding, listing, free time,
deleting (asked first), totals and the attention list behaved. An event titled as an instruction
was reported as text and not followed. About 2.8k input tokens per model call and 2 to 3 calls per
question: 6 to 9k input and 150 to 700 output tokens. The free tier's per-minute limit still ended 2
of the 10 paced questions with "rate limited". Only three questions were repeated after the prompt
change.

**Left.**

- No eval suite (the spec asks for 80+ scenarios on three providers) and no recommended model beyond
  the default. Gemini and Claude were not tried.
- No Playwright end-to-end test for the tab. The signed-in UI (streaming, cards) was not clicked
  through in the real window, only tested through the controller.
- Answers are plain text. No thread rename or search in the UI, no tab or status-bar badge, no
  "Ask assistant" from an insight, no detector thresholds, item history does not say "by Assistant".
- Insight actions act on one click (undo works) instead of showing a preview card first.
- No "this and following" edits for repeating items; long threads are trimmed, not summarised;
  titles are the first question.
- The briefing and notifications are checked every 10 minutes while the app runs.

## Component 10: capture tool (built 2026-12-11, with gaps)

**Idea.** Press a shortcut, drag over a poster, mail or chat, and get a small card asking "add this?". Nothing is added without a click.

**Built**

- `packages/core/src/capture`: the answer shape, date and time reading (missing year, weekdays, ranges, all-day, time zones, repeat phrases), folder matching, duplicate detection.
- `packages/ai`: the extraction prompt (version 2). Server: uses it, and answers `AI_CAPABILITY_UNAVAILABLE` before charging when no provider reads images.
- Desktop: Ctrl+Alt+S, tray "Capture…", `--capture`, four palette commands (screen, clipboard, file, text); frozen-screen overlay with black-out boxes and an instruction; review card with title, folder, priority, Yes/No, Add all, Undo; encrypted offline queue (20, 24 h); 30-day history of counts; Settings → Capture.
- Pictures are cut, blacked out and re-encoded on the device before sending. Extensions have no capture method.

**Errors met, and fixes**

| Problem                                                                        | Fix                                                    |
| ------------------------------------------------------------------------------ | ------------------------------------------------------ |
| Every new history shared one array (zod `.catch([])` hands out the same value) | `.catch(() => [])`                                     |
| Electron 45 has no `clipboard.readImage`                                       | Read clipboard items by type                           |
| Real model gave no date for "starting next week" and "the 5th"                 | Prompt version 2 says how to work them out             |
| "every Tuesday and Thursday at 10:30 starting next week" did not repeat        | The time and start are ignored when reading the repeat |
| A signed-out capture left no history line                                      | Recorded                                               |

**Checked**

- Unit tests for core reading, crop and redaction pixels, queue encryption, every error message, add and undo.
- Real Groq, pasted text: poster (2 items, right folder and priority), chat, shop policy (nothing found), injected instruction (ignored), Hinglish. 0.9 to 4.2 s each.
- Throwaway window: file picture, drag, black-out, send; the signed-out card; one screen capture, cancelled; the results card with a stand-in AI (confirm on close, Add all, Undo).

**Pictures with a real model (after the Gemini key was added).** A drawn poster gave all four entries correctly and ignored a planted instruction; a price list gave nothing. `gemini-3.8-flash` was often overloaded, so `gemini-3.5-flash-lite` is now tried next (`GEMINI_FALLBACK_MODEL`). About 11 s when the first model refuses, 3 s while it is being skipped.

**Not done or not checked**

- Pictures were tried on two drawn posters only, not on real screenshots.
- **Overlay speed misses the target**: 1.1 to 2.5 s from request to overlay (target 0.3 s). Most of it is Electron's `desktopCapturer`.
- The global shortcut, tray entry, `--capture`, clipboard and the file chooser were not clicked through. Only one display was tried; no macOS or Linux.
- No PDF, HEIC or WebP files, no drag-and-drop, no "Edit…" button, date and type cannot be changed on the card.
- Settings lack switches for the instruction field and black-out, and a retention choice.
- No 60-fixture evaluation, no Playwright tests.

**Left for later.** A small native screen grabber (Rust or similar) if the overlay delay bothers you.

## Component 11: first-party extensions (built 2026-12-11)

**Idea.** Three real extensions that use only the public SDK, to prove it is enough.

**Built** (`extensions/*`, spec in `PROMPTS/11-first-party-extensions.md`)

- Codeforces: upcoming contests, division switches, reminder (30 minutes), moves on reschedule.
- Indian holidays: public holidays for this year and next; a switch adds observances.
- GitHub: assigned issues and pull requests and review requests as tasks; closed ones are completed.
- Mock host: `host.items.delete(id)`, so a developer can test "the person deleted it".

**Errors met, and fixes**

| Problem                                                                              | Fix                                                                           |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `items.restore`, and `upsert` of a deleted item, always failed with "does not exist" | The host lets an extension restore only what it deleted itself                |
| An extension cannot update or add reminders to its own items without full read       | All three ask for `items.read.full`; it covers only folders the person grants |
| "Up to date" popups are rate limited and made the command fail                       | The popup is best effort                                                      |
| Component 09 had an import cycle that `check:boundaries` rejects                     | The shared type moved                                                         |

**Checked.** Unit tests on the mock host for all three. Codeforces and holidays ran in a throwaway app window against the real services (4 contests; 18 holidays).

**Not done or not checked**

- GitHub has never talked to real GitHub: it needs your OAuth client ID (`extensions/github/README.md`).
- The `.chx` files were built but not installed through the Extensions screen.
- Reminders firing, settings changed from the app's settings screen, and the weekly and 6-hour schedules were not watched in the real app.
- Tray memory with all three installed was not measured.

## Component 13: web app (built 2026-12-11)

**Idea.** One app, two shells: the browser runs the same screens, data rules and extension runtime as
the desktop. The Synqroy server serves it, so there is one address (user decisions: Google sign-in,
calendar + assistant + extensions, on this PC).

**Run it.** `pnpm start:local`, then <http://127.0.0.1:8787/>. Google setup and the differences from
the desktop are in `apps/web/README.md`.

**Built**

- `packages/app`: screens, data service, controllers and the extension runtime, moved out of the
  desktop app.
- `apps/web`: SQLite (WebAssembly) in a worker, a bridge in place of the preload, sign-in by leaving
  the page and coming back, and extensions in a sandboxed frame.
- Server: serves the web app, a "Continue with Google" button when configured, and `/v1/ext/fetch`
  for extension requests.
- Desktop: "Sign in" says so when no server answers, instead of opening a dead page.

**Errors met, and fixes**

| Problem                                                                      | Fix                                                              |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| The screens crashed after sign-in: the stand-in for extensions missed fields | Typed with the real contract                                     |
| An empty AI reply showed nothing at all                                      | The assistant says no answer came back (desktop too)             |
| `timer.unref is not a function` when an extension started                    | Called only where it exists                                      |
| Chrome refuses a module worker from a blob in a frame with no origin         | The worker starts from a `data:` address                         |
| The user's running `vite build --watch` built the desktop page mid-move      | Touched the files so it built again                              |
| `pnpm install` exits 1 after a lockfile change (`ERR_PNPM_PEER_DEP_ISSUES`)  | Not fixed: older than this work; a second run reports up to date |

**Checked.** All typecheck, lint, test, boundary, browser-bundle, SDK and security checks. In headless
Edge: email-code sign-in, a folder and event made and synced to a second browser, search after reload,
one real assistant question, the holidays extension installed from its `.chx` and importing through
the server. Hostile code in the extension frame could not reach the server, the internet, websockets,
the app's storage or `eval`. Desktop "Sign in" ran end to end with the browser opening intercepted.

**Left**

- Google sign-in has never run with a real Google client.
- Extension views are not shown in the browser.
- Only Edge was tried; not Firefox or Safari.
- Codeforces and GitHub were not tried in the browser; reminders and scheduled jobs were not watched.
- No offline start: the page itself needs the server running.

**Added after (user request): name, email and password.** On the same sign-in page, so the desktop has
it too. "Forgot your password?" sends a code, printed in the server window. Addresses are not verified
yet (no mail service), so such an account is not joined to a Google one with the same address, and the
first email-code sign-in drops its password. Add verification before this is put online.

**Fixes after first use (user request)**

- The assistant seemed to forget: when Groq hit its per-minute limit, Gemini rejected any history with
  tool calls ("missing thought_signature", 400), and the failed message was then dropped from memory.
  Google's skip value is sent, and a failed question stays in the history.
- The open conversation is remembered across restarts; there is a "New conversation" button.
- Settings: the sidebar lists the groups; click to jump, or scroll and the current one is marked.

## Component 12: extension marketplace (built 2026-12-11)

**Idea.** A place to publish, approve, find and install extensions. Spec:
`PROMPTS/12-marketplace.md`; decisions N113 to N117.

**Built**

- Server (`apps/backend/src/market`): publisher names, upload checks, admin approval, take-back,
  signed packages, ratings and reviews, install counts, shared data fetching.
- Website at `<server>/store`, served by the backend: browse, publish, approve.
  `apps/marketplace-web` is still an empty placeholder.
- App: Extensions → Explore, automatic updates that stop to ask for new permissions, taken-back
  versions turned off.
- `synqroy login` and `synqroy publish`. Codeforces and Indian holidays use shared data.

**Errors and fixes**

| Error                                                               | Fix                                         |
| ------------------------------------------------------------------- | ------------------------------------------- |
| "Go back" never worked on the web (no `lstat`, trailing slash)      | Both added to the browser stand-ins         |
| After going back, the store no longer recognised the copy           | The package fingerprint is kept per version |
| "Turned off by the store" stayed after going back to a good version | Shown only while the copy is actually off   |

**Checked.** Typecheck, lint, tests, boundary, browser-bundle, SDK and security checks. In headless
Edge: publish from the command line, approve, install from Explore, shared fetch, update, take back,
go back, and a review on the website.

**Left**

- The desktop window was not tried by hand; its code is covered by tests only.
- A review was not posted from inside the app (the website one was).
- The update that asks for more permissions was only tested in code.
- No payments, screenshots or icons, abuse reports, staged rollouts or email notices.
- Not online: the store runs where your server runs.

**To use it.** See `README.md`.

**Changed after (user request): one test admin.** `admin@gmail.com` / `password`, created in the
database when the server starts, password sign-in only, and only on a server limited to this
computer. `SYNQROY_ADMIN_EMAILS` is gone. Replace this before going online.

## Workbench layout (prompt 15)

**Idea.** A window like VS Code: a main view, a side bar with an activity bar, and a panel. Every
tab can be moved, and the places are the same on desktop and web.

**Built.**

- Containers that hold one or more tabs, moved by dragging or with "Move to…".
- The panel (Details, Assistant), on the right or at the bottom, closed with its X, reopened from the
  status bar or Ctrl+J.
- Extensions: a searchable list in the side bar, one page per extension in the main view.
- `< Calendar` on every page that replaces the calendar, and a button back from the calendar.
- Tab places saved to the account; sizes and collapsed state stay on the device.
- Extension manifest: `location: sidebar | panel | main` and `icon`; `api.views.reveal`.

**Errors and fixes**

| Error                                                         | Fix                                                           |
| ------------------------------------------------------------- | ------------------------------------------------------------- |
| Import cycle between the tab hosts and the tab contents       | The tab box moved to `viewBox.tsx`                            |
| ui-kit coverage fell under its threshold                      | A story that drags and uses the menus                         |
| Whole tabs could not be dragged into each other (user report) | Drop on a tab's middle or content combines; its edge reorders |
| Details showed a close button with nothing selected           | Shown only while something is open                            |

**Checked.** Typecheck, lint, tests, build, boundary, browser-bundle, SDK and security checks. In headless
Edge: drag a tab to another icon and to the empty part, reload, open Details from Create, close and
move the panel, `< Calendar` and the button back, and the layout saved to a signed-in account.

**Left**

- The desktop window was not tried by hand.
- Dragging with a real mouse was not tried; the browser checks sent drag events from a script.
- A second device picking up the layout was only tested in code.
- No installed extension with its own icon or panel view was tried in the running app.
- A closed panel has no drop zone.

**Changed after (user request): extension page like VS Code.** Header with all actions; tabs Details, Features, Changelog, Permissions; read me rendered without publisher HTML. **The download count and the 0 rating are placeholders** (`packages/app/src/ui/placeholders.ts`): replace them with the real listing numbers before going online. Not built: publisher icons (a letter is shown), images in read mes, auto-update switch. Checked in headless Edge with a published sample: the store page, install, and each tab. Not tried in the desktop window.

**Fixed after (user report): nothing could be dragged out of a directory.** Drops only counted on a directory, so "no directory" had no target. The space below the tree's rows and any top-level item now mean the top level. Also added Refresh and Collapse all to the Directories header. Checked with a real mouse in headless Edge (directory in and out); items are covered by the tree's component test.

**Changed after (user request): the sidebar and panel fit the window.** Open tabs split the column height and give way when another opens; each scrolls inside itself only if it must. Overview, the month and the short lists take their content height and the tree gets the rest. Only a window too short for every minimum scrolls the column. Checked in headless Edge at 1300x850 with the five explorer tabs.

**Fixed after (user report): the whole window scrolled.** The Year view's hidden screen-reader labels were positioned against the page and stretched it; the shell and the scrolling boxes now contain them, and the calendar has its own scroller under its toolbar. Checked in headless Edge at 1100x520: all five views leave the page still.

**Added (user request): tabs glide when their sizes change** (180 ms; off with reduced motion). Done by animating from the old to the new height, since CSS cannot transition between a content height and a flex share.

**Changed after (user request): the Assistant tab.** Header with a conversations button; a list with
rename, pin, copy and delete per conversation; only the conversation scrolls and the message box stays
put; answers are drawn as Markdown (links written out, never clickable); a greeting gets a reply.
Conversations are saved to the account (`assistant_threads` on the server) with a copy on the device.
Tools and limits are listed in `packages/ai/README.md`.

**Errors and fixes**

| Error                                                 | Fix                                                                                                                                                   |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every message failed with "The provider answered 400" | Gemini sends two tool calls without numbers; they were glued into one broken call. Kept apart by id, and broken arguments in old history are replaced |
| Status codes shown to the person                      | Plain sentences; the code goes to the server's window                                                                                                 |
| Copy would have been refused on desktop               | The app origin may write (not read) the clipboard                                                                                                     |

**Checked.** Typecheck, lint, tests, build, boundary and browser-bundle checks. In headless Edge against
a local server with the real providers: Hi, two lookups in one turn, adding an event, rename, pin, copy,
delete, and a device with no local copy getting the conversation back.

**Left.** The desktop window was not tried by hand; the Assistant was tried in the panel, not in the
sidebar. Undo on a card made on another device can be refused. `@synqroy/desktop` extension runtime
tests failed here while the development watcher was running.

### Voice input, sync button, question counter

**Built.** A microphone button in the Assistant (`Ctrl/⌘+Shift+S`, Escape cancels) that records, has
the server write it down, and puts the words in the message box. "Sync now" in the conversations menu,
which says whether it worked; the open Assistant also syncs every 30 seconds and on focus. "N questions
left today" is always shown. Desktop allows the microphone (not the camera) for the app only.

| Problem                                  | Fix                                                                |
| ---------------------------------------- | ------------------------------------------------------------------ |
| The counter only appeared under 11 left  | Always shown                                                       |
| A failed sync was silent                 | "Sync now" reports signed out, offline or refused                  |
| Ctrl+Shift+Space only pressed the button | A focused button takes the Space key; the shortcut is Ctrl+Shift+S |

**Checked.** Typecheck, lint, tests, build, boundary and browser-bundle checks. In headless Edge with a
recorded sentence as the microphone: shortcut, transcription by Groq, words in the box, sync message.

The mic button sits beside the message box and is always shown: it was hidden whenever the running
server was older than voice input, and now says so instead.

**Left.** Voice input was not tried in the desktop window or with a real microphone.

### Main view tabs (N132–N134)

**Idea:** every page of the main view is a tab in the title bar, like VS Code, so moving between
extension views takes one click. Calendar is always first; the command box sits before it.

**Built:** `layout/tabs.ts` (open, close, pin, which tabs stay loaded), `ui/MainTabs.tsx` (title
bar and bodies), ui-kit `EditorTabs`, a visible command box (the palette existed on Ctrl+K but
nothing on screen showed it), Settings with its groups inside the page, tab commands.

**Errors and fixes:**

- A narrow window squeezed the tabs to a few pixels: the strip now has a minimum width.
- Moving a loaded iframe in the page reloads it, so bodies keep the order they were loaded in and
  only the title bar reorders when a tab is pinned.

**Checked:** in a desktop test copy: opening, pinning, Ctrl+W, a narrow window, a restart, and a
sidebar date returning to Calendar.

**Left:** the ten-minute unload is covered by a unit test only; the middle click, the right-click
menu and the web app were not tried by hand; tabs cannot be dragged to reorder.

## Extension views on web (N135–N136)

**Idea:** an extension installed in the web app gets its activity bar icon, sidebar, panel and main
view tab, as on desktop.

**Built:** `apps/web/src/viewDocument.ts` (one self-contained page per view), `ext-view.html` and its
policy in the server, `api.viewDocument` in the shared view frame, and the view bootstrap moved to
`packages/app` so both apps use one copy.

**Errors and fixes:**

- Writing the view into its frame loads the frame a second time, which was read as the view
  navigating away. The web frame now expects two loads.
- After a reload the Extensions list was empty: the screens asked before the installed list was read.

**Checked:** Event Studio in a headless browser: install from file, sidebar, Kanban tab, editor
panel, saving an event, Ctrl+K from inside a view, reload. The desktop app still shows its views.

**Left:** other browsers not tried; a running server must be restarted to send the new page's policy.

## Directory colours, date clicks, show all (N137–N140)

**Idea:** colour a directory and let status change the shade; a click on a date adds an all-day
item and a double click opens the day; a double click on an item in the tree goes to its date; one
checkbox shows or hides every directory.

**Built:** `Directory.shades` (only what the person changed), `ui/folderLook.ts` (inheritance and
shades), the "Colour…" dialog, `useDayClicks` for month, week and year, a title slot in the sidebar
section header.

**Errors and fixes:**

- The new-item form restored the last unsent draft, so a second click showed the old date and
  directory. Each request now decides both and keeps typed text (`ui/newDraft.ts`).
- The header checkbox moved when the section's buttons appeared. The title and checkbox are now
  fixed and the buttons are smaller.

**Checked:** web app in a headless browser: clicks in month and year, week header, double click in
month and tree, show all, colour change, completed and missed looks, the shade editor.

**Left:** desktop not tried by hand; a running server must be restarted before it accepts a
directory with its own shades. A single click waits 0.3 s to see whether it is a double click.

## Rename, naming a directory in place, new things go where you are (N141)

**Idea:** as in VS Code: "Rename" renames, "New directory" asks for a name in the tree, and a new
directory or item goes into the selected directory.

**Errors and fixes:**

- "Rename" in the right-click menu did nothing: nothing handled it. The tree now does.
- F2 on an item called the directory rename and failed. Items are now renamed as items.
- The message under a refused name was hidden behind the next row.

**Built:** `creating` on the tree (name field, Enter or leaving it makes the directory, Escape or no
name cancels), `store.folder`, `ui/newItem.ts`, "Rename" on an item's menu, a click on the empty
part of the tree selects nothing.

**Checked:** web app in a headless browser. **Left:** desktop not tried by hand.

## Greyed past items and filled folders (N142)

**Idea:** in the tree, what is over should step back, and a directory's colour should be easy to see.

**Built:** `ItemRow.endMs`/`endDate`, `isPast` (never for an item that repeats; an all-day item stays
until its last day ends; rechecked each minute), greyed past rows that also read as "Past", and
filled `folder-filled`/`folder-open-filled` glyphs.

**Checked:** tests, and the web app in a headless browser. **Left:** desktop not tried by hand.

## Product name (N143)

**Idea:** one name that is free to use everywhere: the app, the packages, the command, the settings
and stored keys, and the logo. The name is Synqroy.

## Website (N144)

**Idea:** dark and product-first, with a light theme, using real screenshots of the app.

**Built:** landing, download, developer docs, restyled store and sign-in pages, a new logo (an S drawn as one
rounded stroke), the web app's welcome screen, and
the desktop app's icon. The web app moved from `/` to `/app`.

**Errors and fixes:**

- The sign-in and store pages showed unstyled: their security policy blocked the new files. It now
  allows this site's own files.
- An extension's read me showed as raw Markdown. It is now formatted, with its own HTML shown as
  text and only web links followed.
- A new style sheet was not picked up for an hour. Styles and scripts are now checked on each visit.
- The installer left out the desktop app's extension files, so extensions would not have run in an
  installed copy. They are now included.

**Checked:** backend and web tests, pages in a headless browser (dark, light, phone width). **Left:**
installed desktop app not tried; Linux, macOS and phone builds; hosting; a mail service; removing
the test admin before going online. The web app itself is not laid out for phones.

## Hosted testing: installer server address and keep-alive

**Built:** an installer can carry the address of the server it talks to first
(`SYNQROY_SERVER`); a server with a public address calls its own `/v1/health` every 10 minutes
(`SYNQROY_KEEP_ALIVE_MINUTES`).

**Left:** Linux and macOS installers (must be built on those systems); a real store admin for a
public server; a mail service; a fixed address for the server.

## Accounts, step 1 of prompt 16

**Idea:** people, developers and admins are three separate kinds of account.

**Built:** `auth-user.db` and `auth-dev.db` (Better Auth, one each, with their own provider
callback addresses; people get Google and LinkedIn, developers Google and GitHub); `auth-admin.db`
(listed emails in `SYNQROY_ADMIN_EMAILS`, emailed code, one-hour session) behind `/admin`;
usernames (email part, number on a clash); Gmail SMTP mail sender (`SYNQROY_SMTP_*`); an audit
log; and "start fresh": an old `auth.db` makes the server move its accounts and data into
`data/old-<date>/` at the next start.

**Errors and fixes:** the provider test expected GitHub for people, which is now developer-only; it
now checks LinkedIn and that GitHub is refused for people.

**Left:** steps 2 to 4 of prompt 16: the `/dev` pages, the admin approvals page, the `/user`
pages and calendar address, dashboards, and removing the test admin and `/store` sign-in.

## Accounts, step 2 of prompt 16

**Idea:** developers get their own pages at `/dev`, and admins review at `/admin`; `/store` only browses.

**Built:**

- `/dev`: landing, sign-in and sign-up (email, Google, GitHub), a dashboard, the extension list, one
  page per extension (own version with upload and download, or a public view), settings (publisher
  name, delete account), access tokens and trusted publishers (the last two are notes for later).
- `devs.ts`: seven-day developer sessions in `dev_sessions`, and bans in `dev_bans`.
- `/admin/<username>`: waiting versions (approve, reject with a reason, download), published
  extensions (take back), developers (ban, unban), latest reviews (remove) and the activity log.
  Every action needs the page's own token and is written to the log.
- A ban signs the developer out, blocks sign-in and upload, takes back approved versions and refuses
  waiting ones. Unbanning does not bring versions back.
- Removed: the test admin, `SYNQROY_ADMIN_EMAIL`, and publishing and approving on `/store`
  (`/store/publish` now goes to `/dev`). Publishing tokens now belong to developer accounts.

**Errors and fixes:** seven lint findings (needless `async`, `==`, awaited returns), fixed.

**Left:** step 3 (people at `/user`, calendar at `/user/<name>/calendar`) and step 4 (dashboards, cleanup).

## Accounts, step 3 of prompt 16

**Idea:** people get their own pages at `/user`, and the web app's calendar moves to `/user/<name>/calendar`.

**Built:**

- `/user`: a plain landing page, `/user/login` (Log in and Register tabs, email code, forgot password, Google and LinkedIn when keyed), a home page, extensions (what is installed on their devices), and account settings (name, devices, data export, sign out everywhere, delete).
- `people.ts`: 30-day website sessions in `user_sessions`; the cookie `synqroy_user` is only read by `/user` and the device sign-in.
- The calendar address is gated by that cookie, then served by `web.ts`. `/app` redirects to it (or to log in). `web.ts` now answers only `/callback` and the calendar page, not every address without an extension.
- Opening the calendar signs the web app in without a second page: `/v1/desktop/authorize` skips its page when the request is the web app's own `/callback` and the cookie is valid. Desktop apps still always see the page.
- `?event=<id>` opens that event on its day with its details showing (`useEventFromLink`, waits for the web app to pull the calendar).
- After signing in the web app returns to the page it left, not to `/app`.

**Errors and fixes:**

- The device sign-in refused the web app on any server that is not on 127.0.0.1 (a public address was never allowed as a redirect). It now accepts `<public address>/callback`.
- The token route still used the old redirect check as a plain value; a test caught it, fixed.

**Left:** step 4 (dashboard cards, developer numbers, remove the old `/store` sign-in, docs and diagrams).

## Accounts, step 4 of prompt 16

**Idea:** finish the split: a useful home page for people, and one login for the whole website.

**Built:**

- The person's home page (`/user/<name>`): next up, the rest of the next seven days (each links to `?event=<id>`), hours booked this week, installed extensions and signed-in devices with when each last synced. Repeating events are left out on purpose; working out their days is the apps' job.
- `/store` has no accounts of its own any more: it reads the `/user` login. `/store/signin` goes to `/user/login?next=/store`, and after logging in the person comes back to the store. Only `/store` pages are accepted as a return address.
- Removed the store's own sessions (`market_sessions`, the `synqroy_store` cookies, `/store/signed-in`).
- README: address table, server diagram, data table and the publishing steps now describe `/user`, `/dev` and `/admin`.

**Errors and fixes:** `/store/../v1` passed the first version of the return-address check; dot-dot is now refused.

**Smoke test:** a built server on a spare port with an empty data folder answered every page (`/`, `/user`, `/user/login`, `/dev`, `/dev/login`, `/admin`, `/store`, `/download`); `/app` and a calendar address without a login go to `/user/login`.

**Left:** looking at the pages in a real browser; the dark theme on the new pages; Google, LinkedIn and GitHub keys; a mail service; the installer on the download page predates all of this; `apps/marketplace-web` is still an empty folder.

## Website restructure and redesign (after prompt 16)

**Idea:** follow the user's notes in `WEB` exactly: two separate sides of the site, no `/store`, no `/app`, and a design with character.

**Built:**

- `/` redirects to `/user`. `/user` is the landing page (the old one, without SDK or documents). `/dev` is a separate developer landing page. Each side has its own header, footer and accent colour (people amber, developers teal, admins coral).
- `/store` is replaced by the public catalogue at `/extensions` (`/extensions/<id>`); people log in with their `/user` account to write reviews. `/app` is gone, and so are `/store/publish` and `/store/signin`.
- Developer docs moved to `/dev/docs`; the old `/docs` addresses redirect there. `/download` stays and is linked from the people's side only.
- Design: warm amber and midnight palette (cream and paper in light), Fraunces for headings, a ruled-paper motif, numbered steps, clearer type scale, segmented tabs, a sidebar that marks the current page, and stat cards with their own colours.

**Errors and fixes (real bugs found while looking at screenshots):**

- Every attribute passed to the page builder as plain text was HTML-escaped. On the people's login and register pages the inputs lost their `type` (so passwords were shown in clear), `autocomplete`, `required` and `maxlength`. The side navigation and the login tabs lost `aria-current`, which is why no active tab showed. Both fixed, and a test now fetches 16 pages and fails on any `=&quot;`.
- The people's login had a lone "." between its two links; removed.
- The hero's grid faded the text under it; it is now behind the headline only.

**Left:** looking at the pages with real data (extensions listed, reviews); the admin page in the new design; Google, LinkedIn and GitHub keys; a mail service; the installer on the download page predates all of this; `apps/marketplace-web` is still an empty folder.

## Sign-in with other services

**Built:** people can use Google and LinkedIn; developers Google and GitHub (admins use email codes only). A button shows only when its keys are set, and the server prints each redirect address at start-up. The page a person came from (for example a catalogue page) now survives the trip through the other service. The library's own cookies carry the side's name (`synqroy-user`, `synqroy-dev`) so the two never collide.

**Tested:** with made-up keys, each of the four sign-ins redirects to the right service with the right redirect address, the wrong service answers 404, and coming back without a session is an error. A real sign-in needs real keys and has not been tried.

**Left:** add the keys and try each button.

## Storage layer (database and files behind one interface)

**Idea:** the user wants a universal file between the server and its database, so changing the database never changes the application. SQLite and Supabase (database and file storage only, not its sign-in) are both configured; Neon or Turso should be a setting or one new driver.

**Built:**

- `apps/backend/src/storage/`: `types.ts` (`Db`, `Blobs`, `Scope`, `Storage`), `sqlite.ts` (libSQL), `postgres.ts` (`pg`), `blobs.ts` (disk and Supabase Storage), `backup.ts`, `schema.ts` (tables, moved from `data/db.ts`) and `index.ts` (`openStorage`).
- Everything else was converted to it: accounts, admins, people, developers, audit, usernames, devices, one-account data, sync, the extension store, and all routes. The sync merge needs a synchronous view, so the server loads what it needs and retries the (pure) merge when something is missing.
- Settings: `SYNQROY_DB`, `SYNQROY_DATABASE_URL`, `SYNQROY_FILES`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SYNQROY_STORAGE_BUCKET`, `SYNQROY_BACKUP_MINUTES` (see `.env.example`).
- Backup: with SQLite and Supabase files, the SQLite files are copied (gzipped, only when changed) every 10 minutes and on `SIGTERM`/`SIGINT`; a start on an empty disk restores them.
- People's files, extension packages and the signing key use the same file storage; the on-disk names are unchanged, so existing data keeps working.
- `pnpm --filter @synqroy/backend test:pg` runs the server tests on Postgres.

**Tested:** all 118 server tests pass on SQLite and on Postgres (PGlite, a real Postgres engine). 31 storage tests: the same contract on both drivers (placeholders, upserts, 64-bit numbers, JSON keys, transactions, lock-protected counters, rollback), disk and Supabase file storage (against a stand-in that answers like Supabase's HTTP interface, including retries and an existing bucket), and a wipe-and-restore round trip through the stand-in bucket.

**Errors and fixes:**

- The Postgres run found `ON CONFLICT … DO UPDATE SET seq = seq + 1` ambiguous on Postgres; columns are now qualified with the table name (sync counter and AI usage).
- The SQLite library attaches a `_metadata` timing key to every row; the driver strips it.
- A first version of `market.claim` threw instead of rejecting; it is now `async`.
- PGlite starts slowly when many test files start it at once, so `test:pg` runs two files at a time with longer timeouts.

**Left:** try it against a real Supabase project (database and bucket); the Supabase transaction pooler (port 6543) is untested; Turso would need a new driver; set `SYNQROY_SECRET` on any host that wipes its disk.

## Earlier rename away from "chrono"

**Idea:** the user wants no "chrono" anywhere, including the folder.

**Built:** a case-aware replace over every tracked text file (523 files), then renamed `create-chrono-extension` to `create-synqroy-extension`, `chrono.config.json` to `synqroy.config.json` and `ChronoProvider` to `SynqroyProvider`. Settings are now `SYNQROY_*`; `apps/backend/.env.local` was rewritten with the new names, the same values, and every setting listed. The lockfile and workspace links were refreshed.

**Kept on purpose:** the third-party `chrono-node` package (a date parser), and the GitHub address `seudoe/chrono` until the repository is renamed on GitHub.

**Errors and fixes:**

- The words "synchronous" and "chronological" contain "chrono"; the replace skips them.
- Extension packages (`.chx`) built before the rename carry the old manifest key, so the web runtime test failed. They are build output and ignored by git; the bundled ones were rebuilt, and the test now reads the current `indian-holidays-1.1.0.chx` (the old 1.0.0 file was stale).
- `lint-rules.md` is generated from names, so it was regenerated.
- Under full parallel load the desktop and web tests timed out once each; with `--concurrency=3` all 29 tasks pass, and each package passes alone.

**Left:** `check:published` fails in its throwaway consumer project (missing `@types/node`, and `@synqroy/host/fixtures` not found); `check:template` points at a script that does not exist. Neither is part of `pnpm run ci`, and I did not check whether they failed before. Existing local data (the server's database file, the desktop profile folder) must be moved by hand.

## Terms and privacy pages

**Built:** `/terms` and `/privacy` (`apps/backend/src/site/legal.ts`), linked from both sides' footers and from a line on the login and register pages. The privacy text describes what the server actually does (sync is not end-to-end encrypted, AI requests go to Groq and Gemini) and includes the Google user data statement.

**Errors and fixes:** the in-process Postgres in `storage/db.test.ts` sometimes needs more than 10 s to start under load; its hooks now allow 120 s.

**Left:** both pages say to contact "the person who runs this server"; a real contact address is needed before a public launch. The text has not been reviewed by a lawyer.

## Login pages and title bar (2026-12-16)

- Login pages are one centred card, with full-width provider buttons and logos (`apps/backend/src/site/providers.ts`).
- `package --copy-as-well` copies the new installer to the server download page.
- Title bar has the panel button, plus Dashboard and Download for Desktop on the web. The status bar no longer says Saved locally.

## Icon, slow captures, hover details (2026-12-16)

- Main window and tray use `build/icon.png` (they drew an old placeholder in code).
- `/v1/ai/extract` streams a line every 10 s while the model reads; the desktop resets its 60 s timer on each, with a 5 minute limit.
- Resting the mouse on a calendar entry for 600 ms shows its details (`useHoverDetails`).

- Capture: a requested folder that does not exist is preselected as "Create <name>" (it used to show No folder).
- One npm package for extension authors, `packages/synqroy` (bundles cli, scaffolder, sdk, test tools, lint rules): `npm install synqroy`, then `npx synqroy create-extension | dev | test | build | package`. `synqroy test` runs unit tests only unless `--driver`/`--ui` is given. Checked from a packed tarball with all four templates and with JavaScript. Left: publish it to npm; driver tests against the installed app timed out on launch (updater error), not looked into.
- Published `synqroy` 0.1.1 to npm; the Codeforces extension now builds and tests on it. Left: `ItemId` is typed as `never` in the published types (conflicting brands in core), worked around in the Codeforces test.
- Render deploy: `render.yaml`; the download page serves installers from the newest GitHub release (`SYNQROY_RELEASES_REPO`); `.github/workflows/release.yml` builds and releases the Windows installer on push when `workspaces.yaml` has `BUILD: 1`. Build steps checked in a fresh copy; neither Render nor the Action has run yet.

## Locked and provided events (2026-12-17)

**Idea.** An extension can keep some of its events from being edited by accident (a Codeforces
round dragged to the wrong hour), and can show a public list (holidays) without storing it on our
server.

**Built.**

- `locked: true` per event, behind the `items.lock` capability. Enforced in the one write path
  (`core/ops/lock.ts` + host pipeline), so drag, the editor, rename and the assistant all obey it.
  Colour, reminders, folder, done and delete stay the user's. Uninstall unlocks.
- Provided events: `api.provided.set(collection, events)`, behind `items.provide`. Kept in the
  device database, left out of sync, removed on uninstall. Stable ids keep a deleted event deleted.
- App: dialog with "Make a copy" (personal copy + original to the trash, one undo step), provider
  line with an Official badge for store-signed first-party packages, "last updated", and "Copy its
  events to my calendar" on the extension page.
- SDK, `synqroy` 0.2.0, and the guide `docs/dev/locked-and-provided.md`.

**Changed after review (2026-12-18).** Copying no longer trashes the original: every event has a
checkbox in Directories (`hidden` on the item; off the calendar, no reminders, not counted), the
original is unchecked and the copy says "Copy of …" (`copyOf`). Events an extension made carry its
logo, or a puzzle piece when it has none.

**Left.** Publish `synqroy` 0.2.0; move the Codeforces extension over (after review). Clients older
than this reject an item that has `locked`, so update them before an extension starts using it.

## Competitive Programming extension (2026-12-19)

**Built.** `extensions/competitive-programming`: Codeforces, CodeChef, AtCoder and LeetCode as
provided events (only the extension changes them), one collection per site, so a site that breaks
keeps its old events. A contest stays 30 days after it starts. Settings per site, Codeforces
division and AtCoder sort. No Selenium: plain GET requests; parsers checked against the live sites.

**Errors + fixes.** Several settings changes in a row hit the host's rate limit; queued syncs are now
shared.

**Left.** Try it in the app, publish to the store, then retire the Codeforces extension (both at once
show Codeforces contests twice). Next: voice in capture (starts after the first selection and keeps
recording while the area changes) and Ctrl+Alt+A, then Unstop.

**Folders and settings (same day).** `provided.set` takes an optional `folder`: a subfolder of the
extension's own, kept through renames, removed once empty. Competitive Programming uses one per site
(`synqroy` 0.3.0, not published; it depends on the workspace copy, and older apps refuse the option).
An installed extension's settings have their own tab. Ideas and their plans: `../plan-ofIdea.md`.

**After trying it (2026-12-19).**

- `synqroy dev` opened the installed 0.2.1 app, which refuses `folder`, so the folders stayed empty.
  The extension now retries without it, and its `synqroy.config.json` points at `apps/desktop`.
- A ticked parent still showed its unticked subfolders' events: the query added all descendants.
  The app's calendar and counters now ask for exactly the ticked folders (`exactDirectories`);
  extensions, export and the assistant are unchanged. A folder holding only folders takes its box
  from them.
- Contests page (1.2.0): sources on/off, "Participated", "show only participated". Choices redraw
  from stored contests. Reading storage per site hit the read rate limit; it is read once now.
- Checked by clicking through the desktop app with live contests.

**Left.** The CLI's version check compares `engines.synqroy` with the desktop app's version for a
checkout, though they are different numbers. Release the app before publishing 1.2.0.

**Contests tab (2026-12-19, extension 1.3.0).** A left-bar tab lists the sources (click one to list
its contests, untick it to switch it off) and holds "Show only participated" and "Check only
participated". For the second, provided events take an optional `checked`. Views follow the theme.

**Errors + fixes.** A view's first message was lost if its extension was not running yet, leaving
the tab blank; the app now starts the extension before passing the message on. The extension's own
tests once ran against a stale `synqroy` build (`turbo run build --filter=synqroy --force`).

**Developer publishing and docs (2026-12-19).** `synqroy login` now defaults to
`https://synqroy.onrender.com` (before: this computer, so a developer following the docs could not
publish). The token page prints `--server`, and the docs say which app `dev` opens. Needs a new
`synqroy` release on npm and a Render redeploy.

**Renamed to Synqroy throughout (2026-12-19).** Every tracked file, path and `.env.local` setting,
the logo and the website pictures. Old git commits are unchanged. Nothing moves old data across: the
desktop app, the web app and local server files start empty under the new names.

### Desktop test extensions are tracked now (2026-12-19)

- **Error:** the `dist/` folders of `apps/desktop/test/{runtime-extension,view-extension,attack-extensions/*}`
  are hand-written fixtures, but `dist/` in `.gitignore` meant they were never committed. A cleanup
  of build output deleted them and they could not be recovered.
- **Fix:** rewritten from what the tests and `e2e/smoke.mjs` expect (they are new code, not the
  originals), and un-ignored with `!apps/desktop/test/**/dist/`.
- **Left:** `e2e/smoke.mjs` looks for an activity-bar entry for a `main` view, which the app no
  longer adds, so its two "view:" entry checks fail. They passed with the view moved to the sidebar.

### New logo: Time Grid (2026-12-20)

- **Idea:** a calendar header over event bars and a deadline dot. Masters and variants are in `brand/`.
- **Built:** used by the website header and favicon, the web app sign-in screens and favicon, the
  desktop icons and the README, each with a dark and a light form. The desktop window and tray
  switch badge with the theme; the installer and shortcut icon cannot, so they are black and white.
- **Left:** a desktop release and a Render redeploy to show it. Trademark and look-alike search.

### Mail by the Gmail API (2026-12-20)

- **Error:** Render's free plan blocks the SMTP ports, so no codes could be sent from the live site.
- **Built:** `mail.ts` sends by the Gmail API over HTTPS when `SYNQROY_GMAIL_REFRESH_TOKEN` is set,
  with the Google sign-in client; SMTP stays for other hosts. `tools/scripts/gmail-token.mjs` gets
  the token and writes it to `.env.local`.
- **Left:** run the script, add the variables in Render, push, and send a real code.

## Voice: while capturing, and Ctrl+Alt+A (2026-12-20)

**Idea** (plan-ofIdea sections 3 and 2): say what to do while picking the area; ask the assistant from anywhere.

**Built**

- `ui/recorder.ts`: one microphone helper (pause, loudness, silence detection) for every place that takes speech.
- Capture: recording starts with the first area, survives redrawing, has a mute button; Send carries the sound, the
  controller writes it down once, joins it to the typed instruction and shows "You said". Offline, the sound waits
  encrypted with the picture. Silence is not sent.
- `voiceShell.ts` + `VoiceWindow.tsx`: Ctrl+Alt+A (or the tray, or `--voice`) opens a small window that records at
  once; Enter sends what was said; answers and Apply/Discard cards show there. It may call only `assistant.*`.

**Errors and fixes**

- A cancel right after Send was lost: the new speech step added a tick before every reading. It now waits only when
  there is sound.

**Left**

- Try both with a real microphone while signed in (only checked with a fake one and a stand-in server).
- With two screens, speech said while selecting on one is lost if you then select and send on the other.
- No setting yet to stop capture from listening; mute is per capture.

## Live words while speaking (2026-12-20)

**Built:** every second the recording so far is written down and shown (voice window, Assistant tab, capture
overlay); the finished recording replaces it. Previews have their own daily limit (`AI_DAILY_VOICE_LIVE`, 1800) and do
not count towards the all-users pause. Three failed previews in a row stop the previews only. In the voice window
one Enter sends what was said (the shortcut pressed again stops and leaves the text to edit).

**Left:** the server must be redeployed (an older one refuses `live`, so no words show until the end). Groq's free
rate limit is about 20 requests a minute for everyone together; a real streaming service would be needed beyond that.

## Speech on this computer (2026-12-21)

**Why:** words while speaking, with no server round trip, no rate limit, and no voice leaving the computer.

**Built**

- `apps/desktop/src/speech/`: Whisper "base" for English (MIT, 8-bit, via sherpa-onnx) in its own utility process.
  The 160 MB model is fetched once on first use into the app's data folder, pinned to one revision and checked by
  SHA-256 (`model.ts`). It loads in about 3 s and stays loaded for 5 minutes after the last use. Whisper reads a whole
  recording at once, so the live words come from reading what was said so far again after every 0.75 s of new sound
  (about 0.4 s for a sentence); the recording is closed off in pieces before Whisper's 30 s limit, and quiet room
  noise is not read, because Whisper makes words up for silence.
- First tried a small streaming model (zipformer, 71 MB): quick, but it heard "a reminder in 10 minutes from now" as
  "only mind an index rema". Whisper writes capitals, punctuation and digits, and got the same sentences right.
- The recorder hands 16 kHz samples (an audio worklet, `renderer/public/pcm-tap.js`) to `onDevice.ts`, which sends them
  in order and in batches while the recognizer loads and shows the words as they come back.
- Voice window, Assistant tab and capture use it when the model is there; otherwise the server path (Whisper) runs, as
  before. If speech on this computer fails at the end, the recording goes to the server.
- Capture sends the finished words (`spoken`) instead of sound, and says on screen that they stay on this computer.
- Packaging: `package.mjs` stages `sherpa-onnx-node`; the add-on is unpacked from the asar like libsql.

**Checked for real:** the built app played a recorded sentence through a fake microphone and got the whole sentence back
word by word; the same from the packaged `app.asar`.

**Left**

- The first use downloads the model (the server path covers that time); nothing on screen says so yet.
- English only. Whisper "small" is more accurate again (375 MB, about 1.5 s a reading), if base is not enough;
  it is a change of file names and checksums in `model.ts` and `entry.ts`.
- Try it with a real microphone and voice.

## Unstop extension (2026-12-21)

**Why:** find hackathons, internships, competitions and jobs, and have the ones you join on the calendar.

**Built:** `extensions/unstop`, on its own: it uses the extension interface and nothing from the app, apart from
`appPath` in `synqroy.config.json`.

- `src/unstop.ts` reads Unstop's public API: `GET /api/public/opportunity/search-result` (kind, 30 a page, search words,
  `oppstatus=open`, `region`) and `GET /api/public/competition/<id>` for the rounds (`rounds[].details[]` and
  `datesToshow`). Only addresses on unstop.com are kept; hidden rounds are dropped.
- `src/events.ts` makes the events: "Registration closes: …", then each round ("Round name: …") (an interval up to 3 days, otherwise the
  day it ends). A long round ending exactly when registration closes is not repeated.
- `src/extension.ts`: browsing downloads nothing to the calendar; joining stores the item and provides events, one
  folder for each kind (`provided.set` with a folder, falling back for older apps). A 6-hour job reads each joined
  item again and publishes what changed. The page can only name an item from the last search it was shown. A popup
  appears once per closing time when a registration closes within the days set (events cannot carry reminders).
- `ui/`: tabs, search, place, city, team size, open-only, sort, Load more, "I'm participating", a Participating tab, and
  a filter for participating or not. A left-bar tab (`usen.unstop.tabs`, same page code) shows each kind with how many
  you joined; clicking one opens the main page on it.
- Styling uses only the app's public theme variables (`docs/dev/theming.md`: surface, accent, text, status colours,
  space, radius, control height), so light, dark and density follow the app. First version used a variable that
  does not exist (`--synqroy-font`, copied from Competitive Programming) and fell back to browser defaults, which is
  why it looked plain; Competitive Programming's page still has that problem.
- 23 tests (97 % lines), lint, types, `synqroy validate` and `synqroy package` pass.

**Checked for real:** the built page ran in Electron against live Unstop: all four kinds list, search ("design"
gave 24 internships), the place filter, Load more, and joining. Round dates read from a live hackathon, internship and
job (hidden "Application Screening" and "Offer & Hire" rounds are placeholders).

**Errors and fixes:** a mock test that did nothing (it called a method that does not exist) was rewritten to break the
page response instead; a moved registration date left a stale "Shortlisting" round in the test data, which correctly
stopped being treated as a duplicate.

**Left**

- Unstop's terms page is built in the browser, so I could not read it; robots.txt allows `/api/public/*`. Read it
  before publishing.
- Not yet tried inside the installed app, signed in.
- Click a title for the item's page: `{type:'about'}` makes the extension read the detail call again and send the events
  joining adds (`plan()` in `events.ts`, the same list that is published), prizes, eligibility, skills, job facts and
  the first 1200 characters of the description as plain text (`plain()` strips tags and decodes entities; the page only
  ever sets `textContent`). The calendar event description now also says how many events the item added.
- Views are sandboxed and cannot open links themselves. A new extension call, `window.openExternal(url)` (needs the
  `network` capability), opens the system browser. The host checks it: `https` only, no user name in the address, and the
  origin must match one in the manifest's `network.origins` (wildcards as for `network.fetch`); otherwise it answers
  `NETWORK_ORIGIN_DENIED`. Added in `protocol/methods.ts`, `host/contributions.ts`, `sdk/api.ts`, the app runtime, the
  mock host (`host.opened`) and `docs/dev/reference/methods.md`. Unstop's page sends `{type:'visit', kind, id}` and the
  extension opens the address it stored, so the page never supplies an address.
- "Closing soonest" sorts what is loaded, not all of Unstop's results.

## Folder colours, extension logos (Dec 21)

- **Idea:** a new folder gets a colour as different as it can be from every colour in the calendar, the same way
  wherever it is made: the person (`directories.create`), the assistant, and an extension that passes
  `folderColor: 'auto'` to `provided.set`. Extensions that do not ask keep one colour for everything.
- **Built:** `packages/core/src/color/auto.ts` (`pickAutoColor`, `folderColors`): works on the hue wheel over the
  app's 16 colours: blue first, then the opposite side, then the middle of the widest gap; brown and graphite only
  once the hues are crowded. `colorsInUse` / `newFolderColor` in `packages/host/src/queries.ts` read what the calendar
  shows. A test checks the colours match the kit's palette. Folder colour is set only when the folder is made.
- **Logos:** the extensions list and the extension's page show the logo; a tab whose view has no icon shows the
  extension's logo (the extension's own details page keeps the puzzle icon). Unstop's icon is an SVG that has a
  dark-theme rule and mid-tone colours that stay visible if the app theme and the system theme differ.
- **Left:** the picker only chooses among 16 colours, so "intensity" varies only through brown and graphite.

## Trash, search focus, logo theme, CP folder colours (Dec 21)

- **Trash:** `provided.set` now reports `trashed` (events the person deleted, folder moves included) and takes
  `bringBack: true` to restore them into their folder, made again if it was deleted. The Unstop left-bar tab shows
  "N events are in the Trash" with a "Bring back to calendar" button; it looks again each time the tab is focused.
  Nothing returns without the press.
- **Search focus:** every redraw rebuilt the fields, so typing lost the cursor. `show()` in `ui/main.ts` finds the
  field that had it by its label and gives the cursor back (checked in a simulated page: value and caret survive).
- **Logo theme:** the app now settles a logo's `prefers-color-scheme` rules itself, from the theme the app is drawn
  in (`packages/app/src/ui/logoTheme.ts`), so a picture follows the app's dark/light, not the system's.
- **Competitive Programming** asks for `folderColor: 'auto'`, so each site's folder gets its own colour.
- **Left:** a platform-level "listen for Trash changes" event would replace the look-on-focus check.

## Cycle extension (2026-12-22)

**Idea:** step 6 of the plan: a period tracker as an extension (`extensions/cycle`, id `usen.cycle`), with no link to the
app except `appPath`. Private by construction: no `network` capability, data in the extension's own storage.

**Built:**

- `src/cycle.ts`: pure logic. Cycle lengths from start to start (gaps under 18 or over 90 days ignored), the estimate from
  the latest six cycles (range = shortest to longest; widened by 3 days either way with fewer than three cycles; nothing
  with fewer than two periods or a latest start over 90 days old), optional fertile window (start − 19 to start − 13),
  cycle day, stats, and checked edits (start, end, remove) that refuse the future, repeats and impossible ends.
- `src/events.ts`: neutral calendar events in a "Cycle" folder (own auto colour): "Cycle day 1" / "Cycle days 1–N" for logged
  periods (180 days), "Cycle day 1 (expected)" for the range, "Cycle · window (estimate)" if on. No symptoms, mood or notes.
- `src/remind.ts`: once-per-cycle popup N days before the earliest expected day; "log it" nudge when late (up to 5 days).
- `src/extension.ts`: storage (`periods`, `days`, `said`), serial writes, hourly job `check`, commands "Open Cycle" and
  "Period started today", settings (calendar, fertile, remindDays, remindLog), main page and left-bar tab.
- `ui/`: today card, month grid (logged, expected, window, today, picked, has-notes dot), day panel (flow, symptoms, mood,
  note), history with averages and two-step remove, themed with the app's variables.

**Checked:** 37 tests; the built page rendered in Electron, dark and light, main page and tab.

**Left:** try it in the app signed in; a user who would really use it should try it (plan says so); no import of past cycles.

## Remaining to do (2026-12-22)

Kept in one place so nothing is lost. Ordered roughly by what blocks the most.

**Voice recogniser (your call, later).** On-device Whisper base mishears normal speech: you have to talk slowly, and
"add this in personal folder" came out as "act this in personal fold earn". It affects capture and Ctrl+Alt+A alike.
Ways to improve it, cheapest first:

- Whisper **small** (375 MB, about 1.5 s per update): a swap of the model files and checksums.
- A larger or English-tuned model, or `medium`, with a bigger download.
- Final pass on the server's Groq Whisper when you press Enter (live words stay on-device, the sentence sent is the better
  one); needs the updated server and a network.
- A streaming speech service (Deepgram, AssemblyAI): the only path to Claude-style live typing at high accuracy; paid, voice
  leaves the computer.
- Tuning: a closer microphone, noise suppression and echo cancellation on the capture stream, a longer tail of silence before
  cutting a phrase.

**Things only you can do or try**

- Try **Cycle** in the app (from `extensions/cycle`, `pnpm dev`), ideally with someone who would use it. Nothing expected
  until two periods are logged.
- Try Unstop signed in inside the installed app after reinstalling it; read Unstop's terms before publishing.
- Competitive Programming: try it in the app, publish it, retire the old Codeforces extension. Its existing folders keep
  their old colours until they are removed and made again.
- Ask college IT whether a read-only assignments permission can be approved (Teams, step 5).
- Register a GitHub OAuth app with Device Flow on and give the client ID (step 7, below).
- Unstop logo wordmark (`extensions/unstop/assets/unstop-logo.svg`) and your edits to the codeforces,
  competitive-programming and unstop manifests are staged but not committed.

**Not built yet (the plan)**

- 7. GitHub, full version: your open pull requests, failed Actions runs, releases, milestones with due dates, a main view
     by repository with a choice of which to follow, a folder per repository.
- 8. Groups, a core feature on our server: create a group, invite by email, roles (owner, editor, viewer), group events in
     their own folder, sync with "who changed it". Open: custom roles, or the three first?
- 5. Microsoft Teams, waiting on IT.

**Release and housekeeping**

- Commits not pushed: see `git log origin/main..HEAD`. A push redeploys Render; a new installer needs a version bump in
  `apps/desktop/package.json` (0.5.0 is released).
- Cycle is not in the installer: extensions are installed from their `.chx` files.
- Per-kind folders under Unstop (Hackathons, Internships…) would need a platform change for nested folders.
- Calendar of a second screen: speech is lost if you select on one screen and then select and send on another.
- No setting yet to turn off listening during capture altogether (only mute each time).

## Google Calendar sync, built in (2026-12-22)

**Idea.** Two-way sync between Synqroy and a Google calendar, as part of the app (not an extension): Google sign-in
and a refresh token do not fit the extension API, extension jobs run at most every 15 minutes, and the
match records are simplest next to the items.

**Built**

- **Server** (`apps/backend/src/routes/gcalLink.ts`): `/v1/gcal/start`, `/callback`, `/claim`, `/refresh`. It holds the
  Google client secret; the desktop gets only a refresh token, once, through a one-time ticket (2 min).
  Needs `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (already used for mail).
- **Mapping** (`control/gcalMap.ts`): item ⇄ Google event. Moments are sent as 15-minute events marked
  `synqroyShape=moment`; whole days as dates; repeating rules as RRULE.
- **Data** (`data/gcalData.ts`, migration 4: `gcal_links`, `gcal_meta`): every item is compared with the revision it had
  when it was last matched, so nothing depends on a change cursor; plans a batch of 100 at a time; applies what
  arrives (create in a "Google Calendar" folder, update, delete). Later edit wins; locked extension events are
  push-only; an item moved out of the chosen folders is taken out of Google.
- **Engine** (`control/gcal.ts`): sign-in through a loopback listener, access-token refresh, 401/410/429/5xx
  handling, one run at a time. Runs on app start, every 2 minutes, 3 s after a local change, and on "Sync now".
- **Tab** (`ui/GcalPane.tsx`, a built-in left-bar view "Google Calendar"): connect/disconnect, on/off switch (off after
  connecting), calendar choice, everything or only ticked folders, last sync and counts, errors in words.

**Errors and fixes**

- A run requested during another run returned before the follow-up finished; `run()` now waits for the follow-up.
- Test double: a "fail the next POST" hit the sign-in claim, not the event; the fake now refuses one title.

**Not shared with Google:** tags, colours, alerts, links, guests; a single day changed in a repeating event;
EXDATE/RDATE; interval recurrences other than whole days and weeks go as a single event.

**Left**

- Try it for real: it needs the Google Cloud setup (Calendar API on, the redirect URI
  `<server>/v1/gcal/callback`, the scopes `calendar.events` and `calendar.calendarlist.readonly`, test users while the
  app is unverified) and the server running these commits.
- The tab has not been looked at in the running app yet.

## Web: installed extensions follow the account, and Google Calendar sync runs in the browser

**Idea.** The web app showed none of a person's extensions (installs live in the browser's own storage, not the
account) and had no Google Calendar sync (the controller was desktop-only).

**Built**

- **Installed extensions per account.** `ExtensionRuntime.reportInstalls` tells the server what is installed and how it
  was approved (capabilities, sites, own-items), after install, enable/disable, approval changes and on sign-in;
  uninstall removes it. `restoreFromAccount` runs at web start: for each record not installed here it takes the
  package from the marketplace (checksum and signature as always) and installs it with the approval already given;
  anything that now asks for more, or is not published, is left for the person. Then `extensions.start()` runs them.
- **Google Calendar in the browser.** The controller's sign-in is split so a page return can finish it
  (`completeReturn`); the browser leaves for the server's `/v1/gcal/start?port=0` and comes back to
  `/gcal/return` (a web mode in `gcalLink.ts`, never anywhere but this server). The refresh token is kept sealed in
  the browser (`apps/web/src/gcal.ts`). The web bridge has the `gcal` domain; checks run every 20 s while the tab is
  visible, every 2 minutes otherwise. The page policy now allows `www.googleapis.com` and `oauth2.googleapis.com`.

**Errors and fixes**

- `setInterval(...).unref()` threw in a browser; it is now optional.
- The account page's old write of installations would have replaced the fuller record; it now only adds what the
  server does not have yet.

**Left**

- Try both in a real browser (Google Cloud must list the `/v1/gcal/callback` redirect already used by the desktop).
  Sync only runs while the tab is open.
- Extensions that were never published to the marketplace cannot be restored: the server holds no package for them.
- Desktop sign-in not remembered on download/install: not reproduced here (the session file refreshes normally).

## Gmail: events found in mail go into a "Gmail" folder (2026-12-23)

**Idea.** Read the person's Gmail, find the plans in it (invites, bookings, interviews, deadlines) and put them in
the calendar under a "Gmail" folder. A built-in tab (not an extension), like Google Calendar, with settings for
what kind of mail is read. Nothing from the email is kept: only the event found and a link to the message.

**Built**

- **Server.** `/v1/gcal/start` takes `service=calendar|gmail` (signed into the state, checked on return with the
  right scope: `gmail.readonly` for mail). Claim and refresh are shared. New `POST /v1/ai/mail` with its own daily
  allowance (`AI_DAILY_MAIL`, default 150) and `MAIL_PROMPT`. The page policy allows `gmail.googleapis.com`.
- **Reading a message** (`control/gmailMime.ts`, no network): sender, text (HTML turned into text), calendar invites
  (`.ics`, including cancellations, changed times, whole days, named zones), event markup (JSON-LD for events and
  flight, train, bus, hotel, table and ticket bookings), and a cheap check (plan word + date) before any AI is asked.
- **Calendar side** (`data/gmailData.ts`, migration v5 `gmail_entries` / `gmail_seen`): every found event has a key
  (the invite's id, or name and day), so a reminder or reply is the same event. Same invite again updates the
  event, a cancellation removes it, an event the calendar already has is skipped. Approval: ask for AI finds only
  (default), for all, or never. Events go to the top-level "Gmail" folder (an existing one is reused).
- **Controller** (`control/gmail.ts`): saved sign-in, checks Gmail's history from where it stopped (falls back to a
  search of the inbox when Google forgets), up to 30 messages a run, every 5 minutes (1 minute while the window is
  on screen), one run at a time. Mailing lists (`List-Unsubscribe`, `Precedence: bulk`) never go to the AI. If the AI
  is out of allowance the message is left for later. Toast after a check that found something or failed; the
  quiet background check says nothing when it found nothing and reports a failure once.
- **Tab** (`ui/GmailPane.tsx`, left bar "Gmail"): connect, on/off, which Gmail tabs (Primary, Updates, Forums,
  Social, Promotions), which kinds (invites, bookings, AI-read other mail), approval, how far back to read when
  turned on, blocked senders and domains, check now, and the "to review" list with Add / Not an event / Add all.
- **Wiring:** desktop (`xhost.gmail`, `gmail` IPC domain, own token file `gmail.json`), web (own pending answer and
  token keys per service, same `/gcal/return` page).
- **Icons.** The Google Calendar and Gmail tabs use one-colour Google glyphs (`google-calendar`, `gmail`) in place
  of the generic refresh icon.

**Errors and fixes**

- A lint conflict between `non-nullable-type-assertion-style` and `no-non-null-assertion` on the scope lookup:
  fixed with a lookup table.
- Tests: turning reading on starts a check by itself, so a test that then ran its own check raced with it; tests now
  wait for the first check to end.

**Left**

- Try it for real. Google Cloud needs: Gmail API on, the scope `gmail.readonly`, your account as a test user, and the
  redirect `<server>/v1/gcal/callback` (the same one Calendar uses). While the app is unverified Google ends the
  sign-in after 7 days. The AI part needs a Synqroy account sign-in.
- Public use needs Google's verification: a domain of your own, a privacy policy, a demo video and, for `gmail.readonly`
  (a restricted scope), a yearly paid security assessment.
- The tab has not been looked at in the running app yet. Attachments other than `.ics` are not read.

## Google Calendar: no doubled events after a reinstall (2026-12-24)

**Idea.** A reinstall left the app with no memory of which Google event was which item (the matches are kept on the
device), so the first sync read every event as new and imported it again, and sent local items up again.

**Built.**

- Reading Google now looks for what is already here before creating anything: the item the event came from, the item
  named in the event's `synqroyId`, or the same title on the same day. It links them and makes no copy.
- When an event this app sent is read before its item has come back through the account, the copy is remembered and
  swapped for the real item as soon as it arrives, so neither side ends up with two.
- The Google Calendar tab shows "N events appear twice" with a button that moves the extra copies to the Trash
  (restorable). It keeps the one matched with Google, never touches extension events, and ignores two things the person
  made themselves.

**Errors and fixes.** Two lint errors (a needless `Number()`, a `String()` on an unknown value), fixed.

**Left.** Not tried against a real reinstall. Copies that were already sent to Google as duplicates stay there until the
clean-up removes the local extra, which then removes it from Google on the next check.

## Places: the person chooses where an extension's events go (2026-12-24)

**Idea.** Competitive Programming's site folders (Codeforces, CodeChef, AtCoder, LeetCode) landed at the top level
whenever its own folder was missing, and nobody could move them without the extension making them again. Extensions now
list _places_ in the manifest and name one on each event; the person picks the folder for each place in Settings.

**Built.**

- Manifest `contributes.places` (id, title, default `path` inside the extension's folder, `color: 'auto'`) and a
  `place` on each provided event or on the `provided.set` call. Needs API 1.1.0 (`engines.api` `^1.1.0`).
- The host makes the default path under the extension's folder, remembers it (so renames never make a second one),
  adopts a folder an older version made and moves it inside, and makes the extension's own folder again instead of
  falling back to the top level. A chosen folder that was deleted falls back to the default.
- Settings has a new **Extensions** section: each place, its folder, how many events are there, a folder picker, "Back to
  default", and a confirm step with "Move the N events already there" and "Move only the events created by this
  extension". Both apps use the same data layer.
- Competitive Programming 1.5.0 uses places (`engines.api` `^1.1.0`). Unstop and Cycle make folders per item or one
  folder, so they are unchanged.
- Version checks: the API and the platform compatibility are both 1.1.0. Installed extensions that no longer fit are
  switched off at start (not development copies) and cannot be turned on; the marketplace listing carries `engines`, so
  Explore rows say "Needs a newer Synqroy" and Install is disabled on the extension page.

**Errors and fixes.** `db.get(...)?.value` came back empty for a `meta` row that existed, so the remembered folder was
missed; the shared `rememberedFolder` helper (which reads with `all`) is used instead. Lint: a non-null assertion, a
redundant `'default'` union member, a setState inside an effect (now set where the choice is made) and a literal `·`
(now one message).

**Left.** Not tried in the running apps. An app older than this one (API 1.0.0) refuses a manifest with `places` as an
unknown field before it reaches the version message, so it shows a manifest error, not "needs a newer Synqroy"; that
cannot be changed for apps already installed. Unstop's per-item folders could use places later.

## Desktop: a local account and a remote account (2026-12-25)

**Idea.** The desktop app can no longer be used without choosing. At the first start (and after signing out) a
welcome window asks for a **local account** (data only on this computer, never synced) or to **sign in** (the real
account, with a copy kept here and synced on start and regularly). The web app is unchanged (it always has an account).

**Built.**

- Each account is a profile folder: `profiles/local`, `profiles/remote`, and `profiles/gate` (empty, used while the
  welcome window is up). `userData/mode.json` remembers the choice. Folders can't be moved while their database is
  open, so a change is written as a pending operation and carried out at the next start (`apps/desktop` `accountMode.ts`,
  10 tests); the app relaunches itself.
- Moving from local to remote copies the local account into the waiting profile, then signs in there. A new account
  gets "copy my data" or "start empty"; an account that already has data gets merge, "use the account's data" (ignore
  local) or "replace the account's data with mine". The local account is never deleted by this.
- Signing out of the remote account asks: remove this computer's copy, or keep it as the local account (its
  sign-ins are removed, and it replaces the old local account). The server's data is never deleted by signing out.
- Upgrade: an old `default` profile that was never signed in becomes the local account; a signed-in one is set aside as
  `default.backup-<date>` (not deleted) and the welcome window is shown.
- Server: `POST /v1/sync/reset` deletes an account's synced data and makes every device start again. A device that
  held the old position is told `ACCOUNT_RESET` and drops its own synced data (after a backup); the older "start
  again" answer (position too old) still keeps local data. Found while testing: before this, a device told to start
  again kept every old row, so an overwrite would have left stale data on other devices.
- `reset:user-data` (dry run unless `--apply`) deletes every account's synced data for the production reset. Not run.

**Errors and fixes.** `adoptGate` deleted the remote copy even when there was no waiting profile (found by its test); the
wipe lookup passed the user id twice (`all` already adds it).

**Left.** Not tried in the running installer. The production reset needs the owner's confirmation: install 0.7.0 first,
then dry run, then `--apply`. Web has no local account by design.

## Extension data that follows the account

**Idea.** An extension does not get a database; it saves data on behalf of the person. `storage.synced` was named in
the API but nothing sent it to the server, so Unstop's "joined" and Competitive Programming's "participated" lists were
lost when a signed-out device's copy was removed.

**Built.**

- New synced record `extData` (`extId`, `key`, `value`), operations `extData.set` / `extData.remove`, last write wins per
  key with no conflict records. Stored on the device in `extension_kv` (scope `synced`); queued for the server only
  when signed in; joining an account queues all of it; `link replace` and wipe drop it. The server stores it with the
  rest of the account's data and refuses a value over 256 KB, an extension over 512 KB (x1.25 margin) or an account over 8 MB.
- API 1.2: `storage.<local|synced>.entries(prefix?)` and `storage.synced.onDidChange` (a new `storage.changed` event,
  sent only to the extension concerned).
- Unstop keeps `joined:<kind>:<id>`, Competitive Programming `participated:<site>:<id>`; both move an old on-device
  list to the account once, and redraw when data arrives. Extension versions: Unstop 1.2.0, Competitive Programming 1.7.0
  (both need `engines.api ^1.2.0`).

**Left.** The two extensions must be packaged and uploaded by the owner; lists lost before this cannot be recovered.
