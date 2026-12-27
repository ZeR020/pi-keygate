# 🔑 pi-keygate

[![CI](https://github.com/ZeR020/pi-keygate/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeR020/pi-keygate/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ZeR020/pi-keygate)](https://github.com/ZeR020/pi-keygate/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6.svg)](./tsconfig.json)

**Unified credential pools for [pi](https://pi.dev) — native API-key and OAuth rotation without custom providers or fetch hacks.**

Multiple API keys **or multiple OAuth logins** per provider · configurable failure triggers ·
persistent credit-exhaustion tracking · 3-tab interactive TUI · bulk key import ·
no custom providers, no `globalThis.fetch` wrappers.

Built for **pi 1.11.0** (and compatible with the pi 1.0.0 credential APIs). The repository's locked
devDependency is `@earendil-works/pi-coding-agent` **1.0.0** (offline-safe lockfile), while typecheck
(`tsc --noEmit`) and the credential-store probe (`npm run test:probe`) were also run against **1.11.0**
in an isolated install; both pass, and the probe explicitly covers dual-auth `openai` alongside the
other dual-auth providers. Auth, retries, OAuth, refresh, storage, and headers stay entirely inside
pi; `pi-keygate` only chooses which credential pi resolves. Requests are byte-for-byte native except
for the credential.

> `pi-keygate` is an independent MIT-licensed fork of `@jeryjs/pi-keyrouter` v1.13.4.
> Original project by [prevmaintainer](https://github.com/prevmaintainer), maintained and improved by
> [jeryjs](https://github.com/jeryjs), with work also from
> [lowern1ght](https://github.com/lowern1ght). This fork is maintained by
> [ZeR020](https://github.com/ZeR020). See [LICENSE](./LICENSE) and [CHANGELOG.md](./CHANGELOG.md).

```bash
# Install from GitHub
pi install git:github.com/ZeR020/pi-keygate

# Or install a local checkout
pi install /path/to/pi-keygate

# Then reload pi and open the 3-tab TUI (auto-creates ~/.pi/agent/pi-keygate.json)
/reload
/keygate
```

---

## What it does

`~/.pi/agent/pi-keygate.json` declares a **pool** per provider id. There are two kinds:

- **`keys`** — several API keys. `pi-keygate` installs the active key through pi's native runtime
  credential overlay (`setRuntimeApiKey`), the same mechanism `pi --api-key` uses, so it wins over
  `auth.json` and environment variables.
- **`accounts`** — several stored OAuth logins. `pi-keygate` installs the active account through
  pi's own credential store (`runtime.credentials.modify`), preserving provider-specific fields
  such as `accountId`, `clientId`, and `scopes`. pi still owns the OAuth flow, refresh, storage, and
  headers.

Runtime state lives in a separate file: **`~/.pi/agent/pi-keygate-state.json`** (atomic `0600`).
It stores the last active entry per provider and persistent `exhausted` records for depleted API
keys. `~/.pi/agent/pi-keygate.json` stays clean for configuration and credentials, and hot-path key
swaps never rewrite it.

When a request fails, `pi-keygate` reads the error from the assistant message (`message_end`),
classifies it with the provider adapters, applies the configured triggers, marks the active
credential, and installs the next one. For error classes pi does not retry (401/403, billing/quota),
it asks for one extra request at `agent_before_settle` using pi's native context projection — no
synthetic user-visible message is injected when a clean context edit is possible.

**It never registers a provider, never wraps `fetch`, and never mutates request headers or bodies.**
Pools point at provider ids that already exist — built-ins like `fireworks`, `openai`,
`openai-codex`, `anthropic`, `google`; `models.json` ids; and ids owned by third-party extensions
such as `pi-river` and `@aliou/pi-neuralwatt`.

---

## Default trigger policy

Triggers can be set globally and overridden per provider. The defaults are chosen so common cases
work out of the box without surprising permanent exhaustion:

| Trigger | Default | Behavior |
|---|---|---|
| `quota` (credit/quota exhaustion) | **ON** | `keys`: mark persistently `exhausted` and rotate. `accounts`: temporary cooldown and rotate. |
| `rateLimit` (HTTP 429 / rate limits) | **OFF** | Enable globally or per provider when you want 429s to rotate (e.g. OAuth subscription pools). |
| `authError` (401/403) | **ON** | Cooldown and rotate. |
| `refreshFailed` (OAuth refresh failure) | **ON** | OAuth accounts only: cooldown and rotate away from a dead login. |

Exhausted API keys stay skipped across pi restarts until you re-enable them with
`/keygate enable <provider> [name|--all]` or `[r] Re-enable exhausted` in the TUI. Manual pinning of an
exhausted key is refused until it is re-enabled. Persistent records store a non-secret SHA-256 fingerprint
of the key: replacing a key's secret under the same name (even while pi is stopped) clears its exhaustion
record automatically on restart, while the exact same exhausted key stays skipped. OAuth quota limits use
temporary cooldowns because subscription windows reset.

`/keygate reset` hands providers back to pi's own credentials, clears active pointers/overlays,
and **pauses routing** until `/keygate reload` or the next session — while preserving persistent
`exhausted` records so paused routing never accidentally revives dead keys.

---

## Built-in provider adapters

Five small, source-verified adapters sit before the generic classifier (custom `rotationTriggers`
can still add matches):

| Provider | Adapter behavior |
|---|---|
| **`river`** (`pi-river`) | Allows API-key pooling even when `pi-river`'s `/login` stored a pseudo-OAuth API-key blob. `402` → quota; `429`/`503` → rate-limited; `401`/`403` → unauthorized. |
| **`neuralwatt`** (`@aliou/pi-neuralwatt`) | `402` + `economic_hold_exceeded` / `X-Economic-Hold-Exceeded: true` / `"reserved by in-flight requests"` / scoped session-allowance messages → ignored (temporary hold, not dead key). Other `402` balance depletion → quota. `429 tpm_uncached_request_too_large` (`retryable: false`) → ignored (never rotate or continue); `503 fleet_capacity` → overloaded (provider-wide cooldown, no key rotation). Other `429` (even with `concurrent_budget_exceeded`) / `503` → rate-limited. `401`/`403` → unauthorized. Works with `X-Allowance-Remaining-USD` as a free quota header. |
| **`fireworks`** (built-in) | `402` → quota; `412` + `Account … is suspended` → quota; other `412` (e.g. LoRA load failure) → ignored. `429` (even with `quota_exceeded`) / `503` → rate-limited; `401`/`403` → unauthorized. |
| **`openai-codex`** (built-in, OAuth-only) | Usage-limit `429`s (`usage_limit_reached`, `spend_limit_reached`, `usage_not_included`, `credit_balance_exhausted`, `organization_usage_limit_exceeded`, `"You have hit your ChatGPT usage limit"`) → quota, honoring `resets_at` / `"Try again in ~N min"`. Generic `429` → rate-limited. Refresh errors → refresh-failed. |
| **`openai`** (built-in, dual-auth) | ChatGPT subscription `429` codes (`subscription_sharing_usage_limit_exceeded` and workspace variant) → quota on accounts pools. OpenAI billing `insufficient_quota` / `"exceeded your current quota"` → quota (persistent on keys pools). Generic `429` → rate-limited; `401`/`403` → unauthorized; token-request failures → refresh-failed. |

The generic fallback preserves the same safe split: anchored HTTP statuses and strict billing depletion
(real `402` payment/balance exhaustion, `insufficient_quota`, `insufficient_credits`,
`credit_balance_exhausted`, explicit credit/available-balance depletion, `out of budget`, `payment required`,
explicit `billing depleted/exhausted/disabled` or `billing hard limit`) are quota; generic `402` temporary
economic holds are ignored. Recognizable RPM/TPM/rate-limit wording takes precedence over generic balance
advice and is **rate-limited** (so a mixed Gemini-style RPM `429` never permanently exhausts a funded key);
broad `quota exceeded`/`usage limit` wording on an API-key `429` is **rate-limited** (never permanent key
death); `429` / rate-limit wording is rate-limited; `401`/`403` is unauthorized.

> **Pi retry and custom-trigger caveats:** Pi's own retry classifier may skip retrying a `429` whose message
> contains a `billing` URL, such as Neuralwatt's `/billing/account-levels`; with the default `rateLimit: false`,
> keygate ignores ordinary `429`s too, so do not assume every `429` is retried automatically. Custom
> `rotationTriggers` matches intentionally bypass normal trigger gates and can override adapter `ignore`
> results, so use them only when another entry can succeed.
> **River cold-start catalog note:** `pi-river` may fetch its model catalog at startup with only a
> seed credential. If you use a `river` pool with no key in `auth.json` or `RIVER_API_KEY`, the initial
> cold-start `/v1/models` load may need one seed key; once the catalog is loaded, pooled keys can serve
> requests normally.

---

## Configuration

**`~/.pi/agent/pi-keygate.json` only** — user-level, never project-scoped, because API keys are
personal credentials that must not be overridable by a repository you clone.
`PI_KEYGATE_CONFIG` overrides the config path, `PI_KEYGATE_STATE` overrides the state path, and
`PI_KEYGATE_TRACE` logs credential **names** only (never secrets).

```json5
{
  "$schema": "https://raw.githubusercontent.com/ZeR020/pi-keygate/refs/heads/main/schema.json", // optional
  "providers": [
    {
      "name": "fireworks",        // provider id pi knows
      "keys": [
        { "name": "primary", "value": "$FIREWORKS_API_KEY" },
        { "name": "backup",  "value": "$FIREWORKS_API_KEY_2" }
      ],
      "triggers": { "rateLimit": true }, // optional per-provider override
      "strategy": "failover"      // failover | round-robin | stalest-first | random | quota-first
    },
    {
      "name": "openai",
      "accounts": [
        { "name": "personal", "credential": "$OPENAI_CHATGPT_OAUTH" },
        { "name": "work",     "credential": "@~/.pi/accounts/openai-work.json" }
      ],
      "identityPath": "access:email"
    }
  ],
  "triggers": { "quota": true, "rateLimit": false, "authError": true, "refreshFailed": true },
  "maxRetries": 3,
  "cooldownMs": 60000,
  "overloadedCooldownMs": 30000,
  "leases": true,
  "notifications": "all"          // "all" | "quiet" | "silent"
}
```

`$NAME` / `${NAME}` expand from the environment at load time (unresolved references drop the
entry). `credential` accepts an inline object, `$ENV` holding a JSON string, or `@file` (with `~`
expansion). A provider takes **either** `keys` **or** `accounts`, never both.

Every field, default, trigger/rotation rule, adapter, and lease caveat:
[docs/configuration.md](docs/configuration.md). Quota blocks and provider recipes:
[docs/provider-recipes.md](docs/provider-recipes.md). OAuth attribution and refresh handling:
[docs/oauth.md](docs/oauth.md).

---

## 3-tab TUI and bulk key import

Run bare **`/keygate`** in an interactive terminal to open the polished tabbed TUI. It shows only
providers you already have a `keygate` pool for or are logged into via `/login` (never a wall of
unused providers), and lets you edit everything without touching JSON:

- **Pools** — switch/pin entries, add a provider (`[a] Add provider` searchable picker or custom id),
  create a `keys` or `accounts` pool, capture the current `/login`, add a single key, **bulk add keys**
  via a multi-line paste box (`key` or `label=key` per line) **or import from a `.txt` file**, re-enable
  exhausted keys, and remove entries with confirmation.
- **Triggers** — toggle global defaults and per-provider `Inherit global` / `ON` / `OFF` overrides;
  changes persist immediately and apply live.
- **Settings** — edit `maxRetries`, `cooldownMs`, `overloadedCooldownMs`, `notifications`, `leases`,
  per-provider `strategy`, `takeoverOAuth`, and optional quota footer.

Use `Tab` / `Shift+Tab` to switch tabs. Every change writes atomically to `pi-keygate.json` and
applies live without `/reload`. In headless/print mode bare `/keygate` falls back to command help.

Bulk paste and `.txt` import accept `key` or `label=key` per line, trim blank lines and `#` comments,
skip duplicates with a summary, reject keys shorter than 8 characters, auto-create a `0600` config
when needed, and never print raw secrets.

---

## Commands

| Command | What it does |
|---|---|
| `/keygate` | Open the 3-tab TUI (headless: print command help). |
| `/keygate status [provider]` | Live pool state: active entry, install state, usage, triggers, cooldowns, exhaustion, expiries. |
| `/keygate account <provider> [name\|index]` | Pin/switch a credential; with no operand, list choices. |
| `/keygate add <provider> [name]` | Add/update a key or capture the current OAuth login. |
| `/keygate import <provider> <filePath>` | Bulk-import API keys from a `.txt` file. |
| `/keygate enable <provider> [name\|--all]` | Re-enable exhausted API-key entries. |
| `/keygate remove <provider> <name\|index>` | Remove a key or account from a pool. |
| `/keygate strategy <provider> [strategy]` | Show or set a pool's rotation strategy. |
| `/keygate triggers [provider] [key] [on\|off\|inherit]` | Show or set global/provider triggers. |
| `/keygate quota [provider] [--all]` | Show quota readings; `--all` probes every entry now. |
| `/keygate notifications [all\|quiet\|silent]` | Show or set notification volume. |
| `/keygate reset` | Hand providers back to pi, clear active state, and pause routing until `/keygate reload` or next session. |
| `/keygate reload` | Re-read config and resume routing. |
| `/keygate help` | Show command syntax. |

Full command reference and examples: [docs/commands.md](docs/commands.md).

---

## Strategies

Set `strategy` per provider. Turn-boundary strategies never select a cooled/benched/exhausted entry
or disturb a manual pin.

| `strategy` | Use it when |
|---|---|
| `"failover"` (default) | Stay on the current entry until it fails. |
| `"round-robin"` | Spread load and keep accounts exercised/refreshed. |
| `"stalest-first"` | Serve the account whose OAuth token expires soonest (`accounts` pools only). |
| `"random"` | No fixed pattern. |
| `"quota-first"` | Spend the allowance whose window resets soonest, keeping fresh quota. Needs a `quota` block; initializes with one read per entry, then refreshes the active entry only. |

---

## Documentation

| File | What is in it |
|---|---|
| [docs/configuration.md](docs/configuration.md) | Every provider field, trigger policy, adapters, rotation rules, `rotationTriggers`, leases, state file, Pi compatibility. |
| [docs/quota.md](docs/quota.md) | Quota sources and cost, every field, templates, `quota-first`, known limitations. |
| [docs/provider-recipes.md](docs/provider-recipes.md) | Copy-paste quota configs and provider adapter notes with traps. |
| [docs/oauth.md](docs/oauth.md) | Rotating OAuth logins, OpenAI ChatGPT OAuth / Codex, refresh attribution, resuming across sessions. |
| [docs/commands.md](docs/commands.md) | Full command reference. |
| [docs/development.md](docs/development.md) | Tests, architecture, and publishing. |
| [CHANGELOG.md](./CHANGELOG.md) | Release notes. |

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, hard invariants, adding provider
adapters, and reporting provider error formats safely (always mask keys and tokens).

## License

MIT. Original `pi-keyrouter` copyright and attribution to
[jeryjs](https://github.com/jeryjs) / [prevmaintainer](https://github.com/prevmaintainer) preserved
in [LICENSE](./LICENSE) and [package.json](./package.json).
