# Changelog

Notable changes to **pi-keygate**.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.5] — 2026-12-31

### Added

- **Pick-and-drop key reordering (`[m]`):** grab any movable entry with `m`, move with `↑`/`↓`
  (`Home`/`End`) with live insert/shift preview (`#20 → #5` shifts `#5 → #6`), and press `Enter`
  or `Space` to place (`Esc` cancels). `auth.json` stays pinned first.
- **Conditional `rate limited` / `cooldown` counts:** shared `classifyBench()` helper distinguishes
  `rate limited` (`429`) from `overloaded` (`529`), `quota`, and generic `cooldown`, shown in
  overview and detail views only when non-zero (wrapping cleanly at 80–88 columns).

### Changed

- **Minimalist TUI & header:** removed `[Tab] [Shift+Tab]` chips from the top bar, moved entry
  counts onto the `Pools` card top rail (dropping `N pools ·` and omitting zero counts), and
  renamed `Your pools` to `Pools`.
- **Clearer status & expiry wording:** renamed `ready` to `idle` (`○ idle`), showed `auto-refresh`
  instead of `expired` (in TUI and `/keygate status`) when an OAuth credential has a refresh
  token, and made exhausted `auth.json` rows match pool keys (lowercase `× exhausted`, `[r]` in
  the footer legend only).
- **Minimal, visible single-key add dialog:** removed verbose helper text and displayed the typed
  key visibly while adding (logs, traces, notifications, errors, and commits remain secret-free;
  CLI `/keygate add` and bulk previews remain masked).

### Fixed

- **Native retry transparency:** removed the synthetic `"Retrying."` `custom_message` fallback from
  `buildContinuationProposal()` so providers never receive a fake user message and session JSONL /
  prompt caches stay untouched (returns `undefined` and surfaces the original error without burning
  `maxRetries`).
- **Unpooled providers & no-op overlay clearing:** skipped per-turn reconciliation on
  `before_agent_start` for unpooled active providers, and guarded `ensureOverlayCleared()` so
  no-op `removeRuntimeApiKey()` calls do not trigger Pi's `models.refresh()`.

### Performance

- Cut redundant OAuth `store.read()` calls across `activate()`, `swapToEntry()`, and `pinEntry()`.
- Skipped back-to-back duplicate `loadState()` calls between `ensurePrepared()` and initial
  `activate()`, shared one lazy `auth.json` snapshot in `ensurePrepared()`, and reused
  `leasedIndices()` in `claimInstallIndex()`.
- Tied `!command` `auth.json` cache invalidation to `(mtimeMs, size)` (with 5 s fallback), cached
  OAuth `requestFingerprint()` hashes, and deduplicated `TRIGGER_KEYS`, `TriggerKey`, `isRecord`,
  `maskKey`, and `keyFingerprint`.

## [0.2.4] — 2026-12-30

### Added

- **Key naming & renaming:** press `[e]` in Pool Detail to rename pool entries (atomic locked
  `0600` writes, migrating active/exhausted state while keeping `auth.json` read-only).
- **Opt-in `promptKeyName` setting (default `false`):** keeps `[n]` single-key entry fast by
  default, or prompts for an optional label before masked key entry when enabled.
- **Key reordering:** press `[K]` / `[J]` (or `Shift+↑` / `Shift+↓`) in Pool Detail to reorder
  keys and control failover order after `auth.json`.
- **Opt-in `startupNotice` setting (default `false`):** hides the startup summary message unless
  enabled (with proper singular/plural wording when turned on).

### Changed

- **Cleaner Pool Detail & status wording:** replaced `Used first · auth.json` with
  `Primary source`, replaced `API keys · failover` with `Strategy: failover`, and renamed `live`
  / `LIVE` to `ready` / `READY` to clearly distinguish standby entries from `ACTIVE`.
- **Formal Settings & TUI copy:** renamed `Use auth.json first` to `Prioritize auth.json` and
  tightened Settings, Triggers, Strategy (preserving prompt-cache warnings), and bulk-import
  naming hints (`label=key` with automatic `key-N` fallback) so labels align cleanly without
  truncation.

## [0.2.3] — 2026-12-29

### Performance

- **Leaner hot paths:** removed a redundant reclaim-guard cycle from quota-cache saves
  (pruning now skips records whose live save lock is held), scoped per-turn credential
  reconciliation and stored-login sync to the active provider while keeping full pool scans
  on session start, reload, and prepare, and skipped `auth.json` snapshots when no targeted
  pool needs the overlay view or OAuth takeover guard.
- **Leaner filesystem I/O:** removed a redundant `chmod` from atomic writes and consolidated
  cross-process locks, stale-lock recovery, exclusive `0600` temp-file writes, and PID
  liveness helpers into a shared module.

### Fixed

- **Exhaustion, attribution, and swapping hardening:** billing-depletion fallback wording now
  requires billing-plausible statuses, complete negation stripping, and structured evidence when
  a `429` also reports a transient rate limit; account/project/periodic caps classify as
  non-persistent rate limits with parsed reset cooldowns; Fireworks low-balance variants and xAI
  rate-limit upsells no longer bench funded keys; unattributed and virtual-router errors no
  longer charge the active credential; `quota-first` skips fresh-spent balances and forced
  refreshes re-probe them; foreign runtime overlays are not misread as stored logins; and a
  single-key temporary cooldown is reported as unavailable rather than exhausted.

### Changed

- **Install docs:** `pi install npm:pi-keygate` is now the primary install command; git and
  local-checkout installs are under collapsible alternatives.
- Removed unused compatibility exports, dead rendering wrappers, and stale comments.
- Trimmed historical changelog entries that belonged to a different package.

### Docs

- Documented the shared filesystem helper in the development layout.

## [0.2.2] — 2026-12-28

### Added

- **Five new built-in provider adapters (10 total):** `deepseek`, `anthropic`, `openrouter`,
  `google` (registered as `google`), and `xai`. Covers DeepSeek balance/auth/overload responses,
  Anthropic spend-cap codes and status-less SSE auth errors, OpenRouter transient `402` holds and
  non-rotatable `403`s (plus short-circuiting `429` before upstream metadata matching), Google JSON
  error envelopes and `RetryInfo` cooldowns, and xAI `400` invalid-key and team credit errors.
- **Expanded status parsing & overload matching:** added `405`, `410`, `415`, `424`, `520`, and
  `524` status recognition, underscore-safe overload matching (`overloaded_error`,
  `server_overloaded`, `server_is_overloaded`), River `503` provider-wide overload and status-less
  fallbacks, Neuralwatt `503` `fleet_capacity` / `model_overloaded`, and OpenAI / `openai-codex`
  billing/spend-limit `429` codes and policy/region `403` ignores.

### Fixed

- **Safer error classification & exhaustion:** transient `429` OAuth refresh failures are ignored;
  provider adapters run before generic overload and refresh regexes (preserving `529`
  short-circuiting); short Google `429`s with `quota_exceeded` use retry delay instead of a
  midnight-Pacific cooldown; xAI zero-RPM `429`s and non-billing statuses no longer permanently
  exhaust keys; Fireworks low-balance `402` throttles survive advisory wording and negated billing
  text; generic fallback gates `unauthorized` wording by status and ignores OpenRouter-style
  request-size `402`s; Codex/OpenRouter reset cooldowns are capped at 7 days.
- **Rotation, attribution & active-key clarity:** replaced `auth.json` keys persist exhaustion
  correctly by fingerprint; sequential same-credential SDK retries and missing
  `after_provider_response` events no longer poison request attribution; quota footer updates
  immediately on swaps, pins, and clears; toggling global `useStoredLoginFirst` takes effect
  immediately; `quota-first` re-probes stale spent balances; equal-expiry differing refresh tokens
  are no longer treated as mutually newer; `/keygate status` reports `installed: no` for stale
  `auth.json` pointers; `/keygate quota` keeps pool-level errors on the header row only.
- **TUI visibility & secret safety:** Pools keeps masked active keys visible at 80–88 columns and
  wraps overflow lines; Provider Detail and Pools wrap full keys when `showFullKeys` is enabled;
  bulk paste previews mask token-like labels; `!command` `auth.json` lookups use a 5 s TTL and
  never cache failures; token redaction adds `fw_`, `xai-`, `AIza`, and `gsk_` prefixes; redirect
  responses cancel unused 3xx bodies; cross-process lock wait raised to 250 ms.

### Performance

- **Faster startup & lower idle memory:** lazy-loads `src/commands.ts` and `src/tui.ts` on
  `/keygate` invocation and lazily initializes `Intl.DateTimeFormat` for Pacific midnight resets.
- **Lower per-turn overhead:** prunes dead `.reclaim.*` guard files older than 60 s, skips
  duplicate `syncExhaustion()` and fresh-cache loads on hot paths, caches key fingerprints per
  entry and `quotaConfigKey` per pool, hoists `leasedIndices()` out of retry loops, skips
  `loadState()` with zero pools, skips no-op `saveActive()` locks, deduplicates status footer
  updates, and caches `parseDuration` regexes / `splitPath` lookups.

### Docs

- Updated adapter documentation and caveats (including prompt-cache impact of rotating strategies,
  Google per-project quotas, xAI team scopes, Anthropic subscription headers, and OpenRouter
  mid-stream limits), clarified `showFullKeys` in contributor docs, and aligned lockfile metadata
  with `package.json`.

## [0.2.1] — 2026-12-28

### Fixed

- **Fireworks low-balance `402` throttling:** `402` responses indicating a low balance that is rate
  limited (`"Your account balance is running low. To prevent overspending, requests are rate
  limited."`) are now classified as `rate-limited` (`402 low balance — rate limited`) instead of
  permanently exhausting the key. Generic `402` responses, explicit credit depletion, and `412`
  account suspensions remain quota errors.
- **Cross-window exhaustion sync:** running pi windows now refresh persistent exhaustion records and
  re-enables from disk before credential selection and TUI refresh (also releasing stale pins and
  leases cleanly).
- **`auth.json` exhaustion reason in TUI:** displays the actual recorded reason (e.g.
  `EXHAUSTED · 412 account suspended`) instead of generic `Benched`.
- **OAuth ownership & pre-dispatch refresh attribution:** reconciles drift before shutdown capture
  so stale ownership cannot overwrite an account with an unmatched external login, refuses
  unattributable post-`modify()` replacements, distinguishes unanswered requests from historical
  `lastServed` across consecutive pre-dispatch refresh failures, and guards overlapping
  response/message lifecycles.
- **Secret redaction & override cleanup:** `installCredential()` returns fixed non-echoing store
  errors; failed `removeRuntimeApiKey()` calls reconcile actual runtime override presence.
- **Quota safety & cache fencing:** literal URL userinfo and credential-named query parameters now
  enforce HTTPS and same-origin redirects; `QuotaCacheStore.save()` rejects stale snapshots from
  expired claimants; workers release their own claims even after reload; footer/table/status all
  use `isBucketSpent()`.
- **TUI, CLI & release tooling:** queued TUI actions re-read current row state instead of repeating
  stale transitions; `/keygate quota` only advertises `--all` for endpoint-backed pools and completes
  unscoped `quota --all`; `schema.json` aligns numeric fields and clarifies inline vs external OAuth
  credentials; `npm run typecheck` uses local `tsc`; `.github/workflows/publish.yml` gates tags on
  the full test, probe, and pack suite.

## [0.2.0] — 2026-12-28

### Added

- **Use `auth.json` first (`useStoredLoginFirst`, default on):** for API-key pools, uses pi's stored
  `auth.json` key before rotating into the pool, benching it persistently on credit exhaustion by
  fingerprint without copying the secret into `pi-keygate.json`.
- **Clear active-source labels:** `Pools` rows, provider details, `/keygate status`, and rotation
  notifications clearly distinguish `auth.json` from `pool: <name>`.
- **`Show full keys` toggle (`showFullKeys`, default off):** reveals full API keys only inside the
  local `/keygate` TUI and `/keygate status`; notifications, traces, errors, and typing inputs stay
  masked.
- **Inline rounded dialogs in `/keygate`:** import mode selection, bulk paste, `.txt` file path,
  single-key entry, and removal confirmation now stay inside the same rounded shell.
- **Provider-scoped `/keygate quota <provider> --all`:** probes only the requested pool.

### Changed

- Matching description columns across both **Global settings** and **Per-provider settings** cards,
  with clearer hints and adaptive vertical spacing.
- Fixed bullet mask while typing API keys (no rolling last-4 reveal across keystrokes).
- Config write locks now sit beside `PI_KEYGATE_CONFIG`; relative `@file` OAuth credential paths
  resolve relative to the config directory.
- Quote-aware CLI argument parsing and completions for entry names containing spaces.

### Fixed

- Exhausting `auth.json` when `key-1` was previously active (`currentIndex === 0`) now switches to
  `key-1` instead of reporting the pool exhausted.
- Empty `keys: []` pools now track and bench `auth.json` when exhausted.
- Overlapping requests fail conservatively instead of charging a failure to a newer credential.
- Hardened OAuth identity matching, drift attribution, reload reconciliation, shutdown capture for
  rotated opaque refresh tokens, and foreign runtime overlay preservation.
- Closed credential-disclosure paths in invalid quota `authFrom`, static secret headers, cleanup
  trace logs, malformed config warnings, POST body env values, and cached quota origins.
- Fixed stale lock/lease/cache races, prototype-safe state validation, retired quota probes across
  retry sleeps and reload, `wait` cooldown handling, mixed-case `Global` pool trigger collisions,
  and `auth.json` quota-row error attribution.
- `schema.json` now disallows `endpoint.body` on `GET` requests or without `method: "POST"`.

## [0.1.0] — 2026-12-27

Initial release of `pi-keygate`.

### Added

- **3-tab interactive TUI** via `/keygate` (**Pools**, **Triggers**, **Settings**) with
  `Tab`/`Shift+Tab`, provider picker, bulk key paste and `.txt` import, masked keys (`••••last4`),
  and live configuration updates.
- **Separate atomic `0600` state store** (`~/.pi/agent/pi-keygate-state.json`) tracking active
  entries and persistent `exhausted` API keys with non-secret SHA-256 fingerprints so offline key
  replacements auto-clear stale exhaustion records.
- **Configurable triggers** globally and per provider: `quota` (**ON**), `rateLimit` (**OFF**),
  `authError` (**ON**), and `refreshFailed` (**ON**).
- **Five built-in provider adapters** (`river`, `neuralwatt`, `fireworks`, `openai-codex`,
  `openai`) plus a conservative generic fallback and custom `rotationTriggers`.
- **CLI subcommands and completions**: `import`, `enable`, `triggers`, and `help` alongside
  `status`, `account`, `add`, `remove`, `strategy`, `quota`, `notifications`, `reset`, and `reload`.
- **OpenAI ChatGPT OAuth support** on the dual-auth `openai` provider, preserving `clientId`/`scopes`
  and clearing stale runtime API-key overlays on accounts pools.
- **Clean settle continuation** using pi's `agent_before_settle` context projection.
- **Modular `src/` layout** with ownership-safe unique reclaim guards (`src/guard.ts`), exclusive
  `wx` `0600` temp writes, and live-PID lock protection.

### Changed

- Hot-path failover writes only `pi-keygate-state.json`, never `pi-keygate.json`.
- `/keygate reset` restores provider defaults, releases leases, and pauses routing until
  `/keygate reload` or the next session while preserving `exhausted` records.
- Compatible with pi `1.11.0` and `1.0.0` credential APIs.

### Fixed

- Unambiguous OAuth drift attribution and preservation of unmatched newer opaque logins.
- Strict credential sanitization across notifications, traces, errors, identity names, and
  interpolated quota headers.
- Anchored HTTP status parsing, explicit billing-depletion matching, and negated-billing exclusions.
- Stale lease/lock recovery races, rotation wrap-around, spent-balance fallback, and retry-budget
  isolation across user turns.
