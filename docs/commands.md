# Commands

_See the [README](../README.md) for what pi-keygate is and how to install it._

```
/keygate                        open the interactive 3-tab TUI (headless: help goes to ui.notify, which prints nothing under pi -p)
/keygate status [provider]      live pool state per provider (kind, entry in effect, install, usage)
/keygate account <provider> [name|index]    pin/switch a specific key or account
/keygate add <provider> [name]  add or update a key, or capture the current OAuth login
/keygate import <provider> <filePath> [--raw]   bulk-import API keys from a .txt file
/keygate enable <provider> [name|--all] re-enable persistently exhausted keys
/keygate remove <provider> <name|index> remove a key or account from a pool
/keygate strategy <provider> [strategy] show or set a pool's rotation strategy
/keygate triggers [provider] [key] [on|off|inherit] show or set triggers
/keygate quota [provider] [--all]       quota readings; --all probes every entry now
/keygate notifications [all|quiet|silent] show or set notification volume
/keygate reset                  hand providers back to pi and pause routing
/keygate reload                 re-read ~/.pi/agent/pi-keygate.json and resume routing
/keygate help                   print this list
```

`/keygate --help` / `/keygate help` always print command syntax. `/keygate` alone opens the TUI
when interactive (`ctx.mode === "tui"` and UI available) and falls back to help in headless runs.

## Interactive TUI

Bare `/keygate` opens the polished 3-tab TUI with `Tab` / `Shift+Tab` switching:

- **Pools** — list only existing pools plus providers logged in via `/login`; `[a] Add provider`
  opens a searchable picker (or custom id). The pool summary (`X idle · Y exhausted`, omitting zero
  counts; `rate limited` and `cooldown` appear only when present) sits on the **Pools** card
  border. Selecting a pool shows masked entries with consistent lowercase badges (`active`, `pinned`,
  `idle`, `rate limited · <time>`, `cooldown · <reason> · <time>`, `exhausted · <reason>`), and
  supports switch/pin, add single key / capture OAuth login, **bulk add keys** (multi-line paste box
  or `.txt` file import), rename (`[e]`), pick-and-drop reorder (`[m]` → `↑`/`↓` → `Enter`/`Space`,
  `Esc` cancels; `auth.json` stays pinned first), re-enable exhausted keys (`[r]` / `[R]`), and
  remove with confirmation (`[d]`). OAuth accounts whose access token is past expiry show
  `auto-refresh` when a refresh token is present (`expired` only when no refresh token is stored).
  The **Active** column names the source in effect and masks its key — `● auth.json ••••last4` for
  pi's stored `auth.json` key, `● pool: key-1 ••••last4` for a pool entry — and a pool with
  `useStoredLoginFirst` also lists a read-only `auth.json` row. At 80–88 columns the source and
  `••••last4` stay visible; a key too long for the column continues on an indented line beneath the row.
- **Triggers** — edit global defaults and per-provider `Inherit global` / `ON` / `OFF` overrides.
- **Settings** — edit `maxRetries`, `cooldownMs`, `overloadedCooldownMs`, `notifications`, `leases`,
  per-provider `strategy`, `takeoverOAuth`, and quota footer toggle. A row is offered only when the
  selected pool can use it: `takeoverOAuth` for `keys` pools only, and a strategy list that leaves out
  `stalest-first` on a `keys` pool and `quota-first` on a pool without a `quota` block, so a setting
  that would silently degrade is never one Enter away. The global **Show full keys** toggle
  (`Reveal keys in TUI & status`) is OFF by default; when ON it reveals full API keys only in the
  local Pools row, Provider Detail view, and `/keygate status`. Long full keys wrap onto continuation
  lines in the Pools row and Provider Detail instead of being truncated; OAuth tokens stay hidden and
  masked key entry stays masked.

**Use auth.json first** (`Spend auth.json before pool`) is a global toggle that is ON by default, with a
per-`keys`-pool `Inherit` / `ON` / `OFF` override.

Every action persists atomically to `~/.pi/agent/pi-keygate.json` (creating it with mode `0600` if
missing) and applies live without `/reload`. Raw keys never leak in the rendered frame or notices
unless `showFullKeys` is enabled (local TUI/status only); every other output stays masked.

**Bulk key input** has two readings of a line, and the card says which one it uses:

- **Labeled** (paste box, `.txt` import) accepts `key` or `label=key` per line, trims blank lines
  and `#` comments, rejects keys shorter than 8 characters, deduplicates existing pool keys and
  duplicate input keys, and reports counts for added/duplicate/invalid rows.
  The paste preview prints a short human label before `=` in plaintext; token-like text before `=`
  is masked along with the value.
- **Raw** (the TUI's "Raw keys (no labels)" card, and `import --raw`) reads every non-empty line as
  one whole key: nothing is split at `=` and nothing is a comment. Use it for any credential that
  contains `=` — base64 padding at the end, or `=` inside the key. Labeled reading rejects a padded
  key and cuts a key with an internal `=` into a label and the wrong value, so it never
  silently stores half a secret.

Single-key entry is always whole-line (raw): whatever you type or paste is the key. Inside the
TUI's "Add a single key" dialog, the typed key is visible so you can verify what you are entering
while notifications, errors, traces, and stored entries remain masked (`••••last4`). The CLI
`/keygate add <provider> [name]` command continues to use a masked prompt (`MaskedKeyInput`).
`/keygate quota` displays entry names and readings, never keys.

## Commands reference

The completion menu fills subcommands, configured pool names, entry names (for `account`, `add`,
`remove`, `enable`), trigger names/values, notification levels, strategies valid for the pool, and
`--all` for `quota`/`enable`. Suggestions stop once the command is complete.

A name or path that contains spaces is one word when it is quoted (`"work west"`); completions
insert such names quoted. Unquoted extra words are refused with a usage warning — they are never
truncated, so `/keygate add <provider> work west` can never land on an entry called `work`.

### `account`

Switches a pool to a specific credential for either pool kind. Accepts exact name, unique
case-insensitive name, or 1-based index; an ambiguous case-insensitive match is refused with the
candidate names. With no operand, lists choices:

```
/keygate account cline         → cline (oauth) — active: work
                                 Choose one: /keygate account cline <work|home>
/keygate account cline home    → cline now using account home. Pinned until a failure, reload, reset, another manual pick or a new session.
/keygate account cline 1       → cline now using account work (pool default). Pinned until a failure, reload, reset, another manual pick or a new session.
```

A pin clears the chosen entry's cooldown, drops any pending retry, takes the entry lease (keys
pools), and uses the same install/capture path as automatic rotation. The pin is sticky across
strategies and is released by a rotatable failure, another manual pick, `/keygate reload` (including
add/remove), `/keygate reset`, or a new session. The pin also updates the saved `active` entry in
`pi-keygate-state.json`.

For keys pools, lease takeover happens before installing the key; if install fails the previous lease
is restored. For OAuth pools, pi's stored credential is reconciled first, so "already using" is only
reported when pi really holds that account; any stale runtime API-key overlay is cleared before
installing, and a login that lands in pi's store during the switch is kept (try again).

### `add` and `import`

`add` adds or updates one entry without editing JSON:

```
/keygate add tokenharbor backup    → prompts for the key, then:
                                     added backup to tokenharbor. It joins the pool on the next turn.
/keygate add tokenharbor           → generated name key-3
/keygate add tokenharbor old       → updates "old" in place
/keygate add cline                 → captures the account pi is holding (run /login first)
```

For a `keys` pool `add` asks for the API key through the masked prompt (only the last four
characters are ever shown; the whole line is the key, `=` included) and writes it atomically. Esc
cancels. Where no interactive terminal can host the prompt — a headless session — `add` does not
fall back to a plain input: it adds nothing and points at `/keygate import` instead.
`import <provider> <filePath>` reads a `.txt` file with one `key` or `label=key` per line using the
same bulk parser as the TUI; `import <provider> <filePath> --raw` reads every line as one whole key,
which is how a file of padded or `=`-containing credentials is imported.
For an `accounts` pool, `add` captures the credential pi currently holds via its credential store;
`/login <provider>` remains pi's flow. If pi is already holding one of the pool's accounts, keygate
matches by identity (`identityPath` or token/credential claims), not raw credential bytes, and
refuses to add a duplicate; an ambiguous identity match is refused. An entry backed by `$ENV` /
`@file` cannot be edited in place — the command points at its external source. Generated names get a
case-insensitively unique numeric suffix; names you type are kept as typed. Updating an OAuth entry
with a different account identity asks for confirmation.

### `enable`

Re-enables persistently exhausted API-key entries:

```
/keygate enable fireworks --all
/keygate enable fireworks key-1
```

Clears `exhausted` in `pi-keygate-state.json`, resets cooldown/status/failures, and reinstalls a
usable key immediately unless routing is paused. Replacing a key's secret also clears exhaustion.

For a `keys` pool with `useStoredLoginFirst`, naming the virtual entry — `/keygate enable fireworks
auth.json` (`/login` and `login` still work as aliases) — or `--all` clears the `auth.json` bench
(persistent or session-only) and returns that key to first priority.

### `remove`

Removes an entry after confirmation; if it was the active entry, the active pointer is cleared. The
pool continues managing the provider with remaining entries, and reload clears any manual pin.

### `strategy`

Shows or changes a pool's turn-boundary strategy:

```
/keygate strategy                  → strategies for every pool
/keygate strategy cline            → cline (oauth) — strategy: stalest-first
/keygate strategy cline random     → cline strategy: stalest-first -> random (applies from the next turn boundary).
```

Changes persist to `pi-keygate.json` and apply from the next turn boundary. Setting `failover`
removes the field. `stalest-first` is rejected/degraded on keys pools (warns and uses round-robin);
`quota-first` requires a `quota` block and otherwise warns/degrade to round-robin. The effective value
is stored.

### `triggers`

Shows or changes global/provider trigger policy:

```
/keygate triggers                              → show global + per-provider effective triggers
/keygate triggers fireworks                    → show one pool's triggers
/keygate triggers global rateLimit on          → enable 429 rotation globally
/keygate triggers fireworks rateLimit off      → disable for one pool
/keygate triggers fireworks rateLimit inherit  → remove provider override
```

Keys: `quota`, `rateLimit`, `authError`, `refreshFailed`. Values: `on`, `off`, `inherit`.
Defaults are `quota: true`, `rateLimit: false`, `authError: true`, `refreshFailed: true`. Changes are
persisted immediately and applied to existing runtimes. Setting or clearing a provider's `quota`
trigger also removes that provider's legacy `rotateOnQuota` property, so the choice survives the
next load instead of the old alias taking effect again.

### `status`

Prints per provider: pool kind, the credential in effect (`active`, marked `→` on its row; a
selection that is not installed is never shown as active), installed/source state, strategy when it
is not `failover`, pinned state, and each entry's `uses`, `fails`, status, cooldown, exhaustion,
expiry, and lease owner. Effective triggers are `/keygate triggers`, not part of this output.
Naming a provider filters to that pool:

```
cline (oauth, active: work, installed: yes, source: stored)
  → work  uses=4 fails=1 status=rate-limited (cooldown) expires=in 47m
    home  uses=2 fails=0 status=ok expires=in 12m
```

Counters, cooldowns and `active` are per-session: `active` is what keygate has installed right
now, and `(none)` means nothing is. `exhausted` carries over via `pi-keygate-state.json`, and so does
the entry a new session resumes from. For `accounts` pools, expiry is shown (`auto-refresh` when an
access token is past expiry and a refresh token is present; `expired` only without a refresh token),
and secrets/tokens never are.

For a `keys` pool the `source` is written in words: `pool (pi-keygate.json)` while a pool key is
installed, `auth.json` while pi's stored `auth.json` key is in effect (with a masked `auth.json` row),
and pi's own source when keygate installs nothing.

### `quota`

Prints what each entry of every pool with a `quota` block reads, one row per entry, the credential in effect marked `▶` (for a keys pool with pi's stored `auth.json` key in effect, that key gets its own `auth.json` row):

```
/keygate quota        → 🔑 keygate: quota
                        anthropic (oauth)
                        ▶ personal █████████░░░░░  62%  seven_day 41%  resets in 3h12m  [headers]
                          work     ██░░░░░░░░░░░░  14%  seven_day 9%  resets in 6d4h  [endpoint]
                          spare    ERR: HTTP 401
                        cached readings only — /keygate quota --all fetches fresh ones.
```

Plain `quota` is read-only: it never rotates/installs/probes; it seeds from the shared quota cache
(even for an inactive pool) and shows what is already known. `--all` is the form that spends requests:
it probes every entry of every pool with an `endpoint` source and waits. Naming a provider filters the
output. A pool with a failed probe names the reason on its pool line; per-entry failures show `ERR: …`.

Rows rank best-first whenever at least two rows carry a rankable reading (unspent, with a remaining
balance or a future reset) — soonest reset first, then fuller window, then largest balance; below that
the pool's config order stands. The order is a ranking, not a prediction (it cannot see cooldowns,
leases, or quota benches), and ranked rows no longer match 1-based `account` ordinals (which use
config order). `[headers]` / `[endpoint]` shows the most recent source for the headline reading.

### `notifications`

```
/keygate notifications                → show current level
/keygate notifications quiet          → set to all | quiet | silent
```

Writes the level to `pi-keygate.json` and applies live. Gating:

| Event | `all` | `quiet` | `silent` |
|---|---|---|---|
| rate-limit rotation (entry cools and rejoins) | shown | silent | silent |
| provider overload (no key change) | shown | silent | silent |
| unauthorized / quota / refresh-failed rotation | shown | shown | silent |
| strategy swap (no failure) | shown | silent | silent |
| pool exhaustion (request fails) | shown | shown | shown |

Pool exhaustion is never silenced. All notifications use the `🔑 keygate:` prefix.

### `reset` and `reload`

`/keygate reset` hands providers back to pi immediately: clears runtime API-key overlays, releases
leases, clears `active` pointers in state, and sets a **paused** flag. For an `accounts` pool it
records whatever pi's credential store holds into the pool account it belongs to, and never writes
to that store — keygate keeps no session-start credential to restore, so a `/logout`, a stored API
key, a newer `/login` or an expired credential stay exactly as you left them. While paused,
`message_end` / `before_agent_start` errors or turns do not reinstall overlays or rotate. Persistent
`exhausted` records are preserved.
Routing stays paused until `/keygate reload` (or a new session), which re-reads config, clears the
pause, re-applies pools while still skipping exhausted keys. Nothing else resumes it: adding or
removing entries and changing settings refresh the config in place and leave keygate off, and
`/keygate account` refuses to pin while paused.

### Headless tracing

There is no UI in print/RPC mode. Set `PI_KEYGATE_TRACE=<file>` to log decisions (credential names
only, never values):

```
2026-... persist active tokenharbor -> primary
2026-... bootstrap tokenharbor -> primary
2026-... rotate tokenharbor primary -> backup (429 rate-limited)
2026-... continue tokenharbor (retry with the rotated key, 1/3)
2026-... success tokenharbor key=backup (cooldown cleared)
2026-... persist active tokenharbor -> backup
2026-... clear tokenharbor (override removed)
```
