# Configuration

_See the [README](../README.md) for what pi-keygate is and how to install it._

Every provider field, the trigger and rotation rules they feed, separate runtime state, provider
adapters, and per-provider options. A minimal config is in the
[README](../README.md#configuration).

## Config and state files

| File | Env override | Purpose |
|---|---|---|
| `~/.pi/agent/pi-keygate.json` | `PI_KEYGATE_CONFIG` | User config and credential pools. Atomic writes use a temp file + rename with mode `0600`; a corrupt file is never overwritten. |
| `~/.pi/agent/pi-keygate-state.json` | `PI_KEYGATE_STATE` (defaults next to config) | Runtime state: per-provider `active` entry name and persistent `exhausted` records for API keys. Atomic `0600`; corrupt state warns once and is never overwritten. |

`PI_KEYGATE_TRACE=<file>` logs decisions to a file using credential **names** only — never key
values, tokens, or secrets. Both config and state are user-level only; they are never project-scoped.
Leases and the shared quota cache live in `~/.pi/agent/extensions/.pi-keygate-leases/`.

`$NAME` / `${NAME}` expand from the environment at load time; an unresolved reference drops that
entry (and an empty pool is reported), and `$$` is a literal `$`. Only a reference the substitution
pass could NOT resolve counts: a secret whose own value happens to contain `$word` is kept whole,
because the expanded result is never scanned again. `$schema` is optional, ignored at runtime, and
preserved on
write-back.

## Provider fields

A provider declares **one** pool kind: `keys` or `accounts`. The schema rejects the other kind's
fields. `identityPath` applies only to `accounts` pools; `takeoverOAuth` only to `keys` pools.

| Field | Default | Meaning |
|---|---|---|
| `name` | — | Provider id as pi knows it: a built-in (`fireworks`, `openai`, `openai-codex`, `anthropic`, `google`), a `models.json` id, or another extension's id (e.g. `river`, `neuralwatt`). Matched case-insensitively. **Required.** |
| `keys` | `[]` | API keys `{ name, value }`. Mutually exclusive with `accounts`; an empty list is allowed so the TUI or `/keygate add` can fill it. |
| `accounts` | `[]` | OAuth logins `{ name, credential }`. Mutually exclusive with `keys`. |
| `triggers` | inherit global | Per-provider trigger overrides: `quota`, `rateLimit`, `authError`, `refreshFailed` (booleans). Merged over top-level `triggers`; omit a key to inherit. |
| `takeoverOAuth` | `false` | `keys` pool only: inject pooled keys even when pi holds a stored OAuth login for that provider. On an `accounts` pool it is ignored with a warning, the TUI does not offer it, and `/keygate` refuses to set it. |
| `useStoredLoginFirst` | top-level `useStoredLoginFirst` (`true`) | `keys` pool only: spend pi's stored `auth.json` API key before the pool's own keys — see [`auth.json` first](#authjson-first). On an `accounts` pool it is ignored with a warning, the TUI does not offer it, and `/keygate` refuses to set it. |
| `rotateOnQuota` | — | Legacy alias for `triggers.quota` (boolean). Prefer `triggers`. It applies only while `triggers.quota` is absent for that provider: beside a modern value it is ignored with a warning, and setting or clearing `triggers.quota` through the TUI or `/keygate triggers` removes the legacy property. |
| `rotationTriggers` | — | Extra error regex patterns per reason — see [Custom triggers](#custom-triggers). |
| `strategy` | `"failover"` | Turn-boundary selection strategy — see [Strategies](#strategies). |
| `identityPath` | — | Where an OAuth account's identity lives inside a credential — see [oauth.md](oauth.md#attributing-a-refreshed-credential). |
| `leases` | top-level `leases` (`true`) | Cross-process entry leases for this provider. |
| `quota` | — | Optional quota sources and display rules — see [quota.md](quota.md). Zero cost when absent. |

Top-level fields:

| Field | Default | Meaning |
|---|---|---|
| `providers` | required | Array of provider pools. |
| `triggers` | `{ quota: true, rateLimit: false, authError: true, refreshFailed: true }` | Global trigger defaults. |
| `maxRetries` | `3` | Maximum continuations keygate may request per provider during one turn. A non-negative whole number; anything else (negative, fractional, not a number) falls back to the default with a warning and is never written. |
| `cooldownMs` | `60000` | Cooldown for temporary rate-limit / auth / OAuth quota failures. Non-negative whole number, as above. |
| `overloadedCooldownMs` | `30000` | Provider-wide pause on `529` / overloaded responses (no key change). Non-negative whole number, as above. |
| `leases` | `true` | Global default for cross-process entry leases. |
| `useStoredLoginFirst` | `true` | Global default for `keys` pools: spend pi's stored `auth.json` API key before the pool's own keys — see [`auth.json` first](#authjson-first). |
| `showFullKeys` | `false` | Reveal full API keys in the local TUI (Pools row and Provider Detail) and `/keygate status`. Long keys wrap onto continuation lines in the TUI instead of truncating; never affects trace logs, notifications, errors, or masked key entry. |
| `startupNotice` | `false` | Display the `keygate: active (...)` startup summary notification when keygate activates. |
| `promptKeyName` | `false` | Prompt for an optional label before entering a key when adding a single API key in the TUI (`[n]`). Leave blank to auto-assign `key-N`. |
| `notifications` | `"all"` | `"all"`, `"quiet"`, or `"silent"` — see [commands.md](commands.md#notifications). |

## `auth.json` first

With `useStoredLoginFirst` (default `true`, keys pools only), the API key pi itself stores for a
provider in `auth.json` (what `/login` writes) is the pool's **first** source. While it can serve,
keygate installs **no runtime overlay** and pi uses its own key directly. Nothing is copied into
`pi-keygate.json` or `pi-keygate-state.json`: `auth.json` is only ever read.

That stored key is not a pool entry. It is skipped when pi has none, when the value is the anonymous
`-` placeholder, or when the pool already holds that same key (no double counting). A manual pin
(`/keygate account`) wins over it until the pinned key fails, a reload, a reset or a new session.

When that key fails:

- **Credits exhausted** (the pool's quota trigger): it is recorded in `pi-keygate-state.json` under
  the virtual entry `__stored_login__` with `pool: "login"` and a non-secret SHA-256 fingerprint, and
  stays benched across restarts until re-enabled or until `/login` stores a **different** key (a
  fingerprint mismatch clears the record).
- **Temporary failure** (401/403, or 429 when the rate-limit trigger is on): it is benched for the
  rest of the session only.

Either way keygate goes straight to the pool's first live key. `/keygate enable <provider> auth.json`
(or `--all`) clears the bench and returns the `auth.json` key to first priority; the old `/login` and
`login` aliases still work internally. Setting `useStoredLoginFirst: false` (globally or on one pool)
restores pool-first routing.

## Runtime state (`pi-keygate-state.json`)

```json
{
  "version": 1,
  "providers": {
    "fireworks": {
      "active": "key-2",
      "exhausted": {
        "key-1": { "at": 1766670000000, "reason": "402 credits depleted", "status": 402 }
      }
    }
  }
}
```

- Only a file that IS keygate state is ever written: `version` must be `1` (the format this build
  knows) and `providers`, when present, an object. A file holding something else — an unrelated
  JSON document, or a newer state version — is refused with a warning and left byte-for-byte alone,
  exactly like corrupt JSON.

- Keyed by canonical provider id and entry **name** (not array position), so reordering/removing keys
  never misaligns state.
- `active` records the last active entry name so the next session resumes there (falling forward to
  the next available entry if it is unavailable).
- `exhausted` is used for **API-key pools** on credit/quota failure. Depleted keys stay skipped
  across restarts until `/keygate enable <provider> [name|--all]` or the TUI's
  `[r] Re-enable exhausted`.
- Replacing a key's value under the same name clears its `exhausted` record automatically.
- Windows sharing the state file pick up persistent failures and re-enables before selecting a
  credential and when refreshing the TUI. Each window keeps its own active credential, temporary
  cooldowns, and session-only login bench. Refreshing the TUI does not switch credentials.
- **OAuth account pools** use temporary cooldowns for quota/window limits (subscription windows
  reset) and do not use persistent exhaustion by default. Each `exhausted` record names the pool
  kind that wrote it, so replacing a `keys` pool with an `accounts` pool that reuses an entry name
  never benches the OAuth account with a historical API-key record.
- `/keygate reset` clears active pointers and pauses routing, but preserves `exhausted` records.
- Missing state starts fresh; corrupt state warns once and operates in memory without overwriting.
- Hot-path rotations/exhaustion write only this tiny state file — never `pi-keygate.json`.

## Triggers and classification

Every classification is gated by the effective trigger policy (`resolveTriggers(global, provider)`).
If a trigger is off, the failure is treated as `ignore` (no rotation, no exhaustion, no cooldown):

| Trigger | Default | Failure classes |
|---|---|---|
| `quota` | **ON** | Credit/balance/subscription exhaustion (`402` billing, `insufficient_quota`, `credit_balance_exhausted`, ChatGPT usage-limit codes, etc.). On `keys` pools: mark persistently exhausted and rotate. On `accounts` pools: cooldown and rotate. |
| `rateLimit` | **OFF** | HTTP `429` / rate-limit / too-many-requests errors. Never permanently exhausts an API key. |
| `authError` | **ON** | `401`/`403` / invalid API key / forbidden. |
| `refreshFailed` | **ON** | Terminal OAuth refresh failures (`OAuth refresh failed`, `invalid_grant`, `invalid_refresh_token`, `token_expired`, `invalid_client`, 401/403 rejections), OAuth pools only. Transient wrapped failures (`ECONN*`, `ETIMEDOUT`, timeouts, `fetch failed`, `network error`, 429, 5xx, `service unavailable`) are ignored so Pi can retry or keep the healthy login. |

Additional rules:

| Signal | Behavior |
|---|---|
| `529` / overloaded | Provider-wide cooldown (`overloadedCooldownMs`), **no rotation** and no failure count. Also matches underscored codes such as `overloaded_error`, `server_overloaded`, and `server_is_overloaded`. |
| `500` / `502` / `503` generic server error | Ignored by keygate; pi retries the same credential. (Adapters classify ordinary `503` for `neuralwatt`/`fireworks` as rate-limited, gated by `rateLimit`; `river`/`deepseek` `503` and Neuralwatt `503 fleet_capacity`/`model_overloaded` are provider-wide overloaded. DeepSeek `403` is ignored.) |
| Any 2xx | Active entry marked ok, cooldown cleared. |
| Custom `rotationTriggers` | If matched, rotate with that reason even when generic rules would ignore. Matches intentionally bypass normal trigger gates and can override an adapter `ignore`. |

Because "credit exhaustion" is ON by default and "rate limits" are OFF by default, a funded API key
hitting a routine 429 is never permanently killed by default. Enable `rateLimit: true` globally or
per provider when you want 429 failover (common for OAuth subscription pools).

### Built-in provider adapters

`adapters.ts` consults ten pure adapters before the generic fallback:

1. **`river`** (`pi-river` v0.3.1): `allowKeysOverStoredOAuth: true` (a `/login river` stores an API
   key in a pseudo-OAuth blob, which must not block key pooling). `402` → quota; `503` →
   **overloaded** (provider-wide capacity/backoff, no key rotation); `429` → rate-limited;
   `401`/`403` → unauthorized. Status-loss fallbacks: `insufficient_funds` → quota, `Invalid API key` /
   `Missing or invalid Authorization header` → unauthorized.
2. **`neuralwatt`** (`@aliou/pi-neuralwatt` v0.24.0): `402` + `economic_hold_exceeded`,
   `X-Economic-Hold-Exceeded: true`, `reserved by in-flight requests`, or scoped session/request
   allowance caps (`Session allowance exhausted`, `exceeds request allowance`) → **ignore** (temporary
   hold, not key death). Periodic/scoped caps (`API key allowance reached`, `Session spending cap`,
   `Monthly overage spending limit`) → non-persistent **rate-limited**; genuine balance depletion
   (`credit_balance_exhausted`, `Insufficient budget`, `payment required`) → quota.
   `429 tpm_uncached_request_too_large` (`retryable: false`) → **ignore** (never rotate or continue); `503 fleet_capacity` / `model_overloaded`
   → **overloaded** (provider-wide cooldown, no key rotation). Other `429` (even with
   `concurrent_budget_exceeded` or `quota` text) / `503` → rate-limited; `401`/`403` → unauthorized.
   `X-Allowance-Remaining-USD` works as a free header quota signal.
   **Caveat:** `@aliou/pi-neuralwatt` rewrites every 429 `message_end` error into `"429 rate limit: …"`,
   discarding the structured body (`tpm_uncached_request_too_large`, `retryable: false`, retry strategy).
   If it runs before `pi-keygate`, keygate sees the rewritten text and cannot classify the non-retryable
   request as **ignore**; load `pi-keygate` before `@aliou/pi-neuralwatt` to preserve the raw body.
3. **`fireworks`** (built-in): `402` with “balance is running low” or “requests are rate limited”
   → rate-limited (controlled by `rateLimit`, off by default), not persistent exhaustion. Explicit
   depletion and other `402` responses → quota; `412` + `/Account (?:\S+ )?is suspended/i` → quota;
   other `412` (e.g. LoRA load failure) → ignore; `429` (even with `quota_exceeded` / `insufficient
   credits`) / `503` → rate-limited; `401`/`403` → unauthorized.
4. **`openai-codex`** (built-in, OAuth-only): `429` matching `usage_limit_reached`,
   `spend_limit_reached`, `usage_not_included`, `credit_balance_exhausted`,
   `organization_usage_limit_exceeded`, `billing_not_active`, `billing_hard_limit_reached`,
   `insufficient_quota`, any `*_spend_limit_exceeded` code, or `"You have hit your ChatGPT usage limit"`
   → quota, honoring `resets_at` / `"Try again in ~N min"` for cooldown (parsed delays capped at 7 days). Generic `429` → rate-limited;
   policy/region/eligibility/route `403` codes (`subscription_sharing_user_not_eligible`,
   `subscription_sharing_route_not_supported`, `chatpass_v2_*`, unsupported country/region) → **ignore**;
   other `401`/`403` → unauthorized; terminal refresh errors → refresh-failed. `accountId` is preserved
   through credential store modify/write-back.
5. **`openai`** (built-in, dual-auth): scoped/periodic caps on `429` (`*_spend_limit_exceeded`,
   `organization_usage_limit_exceeded`, `billing_hard_limit_reached`, `subscription_sharing_*`) →
   non-persistent **rate-limited** with reset cooldown when present. Genuine billing depletion on
   `429` (`credit_balance_exhausted`, `billing_not_active`, `insufficient_quota`, or
   `"exceeded your current quota"`) → quota (persistent on keys pools). Generic `429`
   (`rate_limit_exceeded`) → rate-limited. Policy/region/route `403` codes → **ignore**; other
   `401`/`403` → unauthorized; terminal `OpenAI OAuth token request failed` → refresh-failed. On an
   `accounts` pool keygate clears any stale runtime API-key overlay and preserves `clientId` / `scopes`
   across install/capture/write-back.
6. **`deepseek`** (built-in): status-first adapter. `402` or status-less `insufficient_balance_error` /
   `Insufficient Balance` → quota (persistent on keys); `401` or status-less `Authentication Fails` /
   `authentication_error` → unauthorized; `429` or `rate_limit_reached` → rate-limited; `503` or
   `overloaded_error` / `server_overloaded` / `Server Overloaded` / `Server is busy` → **overloaded**
   (provider-wide, no rotation); `403` → **ignore** (Fetch security-policy / permission errors; invalid
   keys use `401`). `400`/`404`/`408`/`413`/`422`/`500`/`502`/`504` fall through to generic `ignore`.
7. **`anthropic`** (built-in, dual-auth): `429`/statusless `enforced_spend_limit_reached` /
   `contract_spend_limit_reached` and `400` `"You have reached your specified API usage limits"` /
   `"workspace API usage limits"` → non-persistent **rate-limited** (with a reset cooldown when a
   regain-access timestamp is present); `400` `"credit balance is too low"` and `402` → quota; `401` CORS
   organization restriction → **ignore**; other `401` or statusless `authentication_error` /
   `invalid x-api-key` → unauthorized; `403` linked-billing/policy/config codes (`linked_billing_required`,
   `user_profile_*`, `organization_media_urls_disabled`, `sandbox_egress_restricted`) → **ignore**, other
   `403` → unauthorized; other `429` → rate-limited; `529` / `overloaded_error` → overloaded; other
   statuses fall through. **Limitation:** subscription 5-hour/weekly usage-limit `429`s carry the same
   body as ordinary throttles and are distinguishable only through `anthropic-ratelimit-unified-*`
   headers, which Pi does not include in `errorMessage`; use the Anthropic quota recipes in
   [provider-recipes.md](provider-recipes.md#anthropic-oauth--the-endpoint).
8. **`openrouter`** (built-in): parses `error_type`, `limit_source`, `reason`, and `provider_code` fields
   safely from serialized JSON. `401` / authentication / exact 401 messages (including statusless) →
   unauthorized; `402` in-flight budget and request-affordability errors → **ignore**, other `402` →
   quota; `403` `openrouter_key_limit` with a reset (`resets_at` or prose such as `resets monthly` / `resets in 30 minutes`) → rate-limited with reset cooldown when parseable (capped at 7 days), without a
   reset → quota, all other `403` (moderation/policy/budget/routing) → **ignore** (never unauthorized);
   `429` with `X-Should-Retry: false` or request-too-large → **ignore**, upstream `provider_code` →
   overloaded, otherwise rate-limited without falling into generic billing-text depletion; `503`
   `provider_overloaded`/`overloaded_error` → overloaded, routing/no-provider → **ignore**; explicit
   **ignore** for `400`/`404`/`408`/`412`/`413`/`422`/`500`/`502`/`504`/`524`; statusless mid-stream
   fallbacks for auth/payment/rate/overload. **Limitation:** OpenAI-completions mid-stream errors lose
   status, code, and metadata in Pi (`errorMessage` carries only the message text), so only message text
   and the statusless fallback survive.
9. **`google`** (built-in; provider id `google`, no `gemini` alias): parses the Gemini JSON envelope and
   stream prefixes (`error.code`, `error.status`, `error.message`, `ErrorInfo.reason`,
   `QuotaFailure` `quotaId`/`quotaMetric`, `RetryInfo.retryDelay`). `400` `API_KEY_INVALID` /
   `API key not valid`, `401` / `UNAUTHENTICATED`, `403` leaked or blocked key → unauthorized; `402` /
   Prepay depletion wording → quota; `429` monthly spending cap → non-persistent **rate-limited** (with parsed retry cooldown when present); `FREE_TIER_VERIFICATION_REQUIRED` /
   `400` free tier unavailable in country / `429` `limit: 0` → **ignore**; `403` billing/project denial →
   **ignore**; `429` / `RESOURCE_EXHAUSTED` with `PerDay` or `daily quota` wording → rate-limited with
   cooldown until next midnight Pacific; other `429`/`RESOURCE_EXHAUSTED` (including a short
   `quota_exceeded` code without a daily reset) → rate-limited with `RetryInfo.retryDelay` /
   `Please retry in Xs` cooldown (falling back to the config default when absent);
   `503` / `UNAVAILABLE` / high-demand / overloaded → overloaded; `400` malformed / `404` / `409` / `499` /
   `500` / `501` / `504` → **ignore**. **Scope:** Gemini quotas and billing are per project/billing
   account, not per API key, so rotation only helps when pooled keys belong to distinct projects or
   billing accounts.
10. **`xai`** (built-in): strips negated billing wording before billing checks; genuine credit
    exhaustion (`used all available credits`, `run out of credits`, `free-usage-exhausted`, no credits)
    → quota; periodic/scoped caps (`monthly spending limit`, `personal-team-blocked:spending-limit`) →
    non-persistent **rate-limited** with reset cooldown when present; `400` incorrect/invalid API key →
    unauthorized 400; ordinary `401`/`403` → unauthorized; `429` `Requests per Minute (actual/limit):
    0/0` → rate-limited (not permanent `quota`), other `429` → rate-limited; other statuses fall
    through. **Notes:** credit limits can be team-scoped, so a keys pool on one exhausted team will
    bench each key as it is tried; Pi's OpenAI SDK path strips xAI's flat `code` field, so the adapter
    matches status plus human-readable message text.
Generic fallback for all other providers: anchored HTTP statuses (including `405`/`410`/`415`/`424`/`520`/`524`);
overload → overload; terminal OAuth refresh failure → refresh-failed (transient network/timeout/429/5xx refresh
failures are ignored); strict billing depletion (real `402` payment/balance exhaustion,
`insufficient_quota`, `insufficient_credits`, `credit_balance_exhausted`, explicit credit/available-balance
depletion, `out of budget`, `insufficient budget`, `payment required`, explicit billing depletion/hard limit)
→ quota on billing-plausible statuses (`0`/`402`/`429`), with negated/informational wording stripped;
temporary-hold `402`s and statusless request-size holds → ignore; on `429` with transient rate-limit wording,
prose depletion stays rate-limited unless a structured depletion code is present; broad `quota exceeded`/
`usage limit` on OAuth pools → quota, but on API-key `429` → rate-limited; `429`/rate-limit/too-many-requests →
rate-limited;
`401`/`403`/unauthorized/forbidden/invalid_api_key → unauthorized.
> **River cold-start catalog note:** a pool-only River setup with no seed key in `auth.json` or
> `RIVER_API_KEY` may need one seed key for `pi-river`'s initial cold-start `/v1/models` catalog load.
> Once the catalog is loaded, pooled keys serve requests normally.

### Pi retry interaction

- `429` and `5xx` are retryable by pi itself when pi decides to retry. keygate still asks for one
  settle continuation (`agent_before_settle`) after any rotation that lands on an entry which can
  serve — rate-limit failures included — so the request that just failed is sent again with the
  rotated credential; a rotation onto a cooling entry does not. Continuations are capped at
  `maxRetries`.
- Caveat: pi's built-in retry classifier may skip retrying a `429` whose message contains a `billing` URL
  (such as Neuralwatt's `/billing/account-levels`). With the default `rateLimit: false`, keygate also ignores
  ordinary `429`s; do not assume every `429` is retried automatically.
- `401`/`403` and billing/quota errors are **not** retryable by pi. For those, keygate uses
  `agent_before_settle` to omit the trailing errored assistant entry via `context_edit` and ask for
  one more request with the rotated credential — never injecting a synthetic `"Retrying."` user
  message (if no clean context edit can be produced, keygate skips auto-continuation and lets the
  original error surface). Continuations are capped at `maxRetries`.
- Failed requests never reach `after_provider_response` (the SDK throws), so errors are read from
  `message_end`; successful 2xx responses are used for header quota + clearing cooldowns.

## Custom triggers

`rotationTriggers` extends the built-in rules. Keys are existing rotation reasons
(`rate-limited`, `unauthorized`, `quota`) mapped to arrays of case-insensitive regex strings matched
against the assistant error message.

```jsonc
{
  "providers": [{
    "name": "my-provider",
    "keys": [
      { "name": "primary", "value": "$MY_PROVIDER_KEY" },
      { "name": "backup",  "value": "$MY_PROVIDER_KEY_2" }
    ],
    "rotationTriggers": {
      "quota": ["insufficient_credits", "Insufficient balance"]
    }
  }]
}
```

Invalid regexes or unknown reasons are ignored with warnings, and the rest of the pool keeps
working. A custom match intentionally bypasses ordinary trigger gates and can override an adapter `ignore`,
so use it only when another entry can succeed.

## Strategies

Set `strategy` per provider; change it live with `/keygate strategy` or the TUI. Failure rotation is
independent of strategy and still applies.

| `strategy` | Behavior |
|---|---|
| `"failover"` (default) | Stay on current entry until it fails. |
| `"round-robin"` | Advance to the next available entry at each turn boundary; keeps OAuth accounts exercised/refreshed. |
| `"stalest-first"` | Serve the available account whose OAuth token expires soonest. `accounts` pools only; on `keys` warns and behaves as `round-robin`. |
| `"random"` | Uniformly random available entry other than current. |
| `"quota-first"` | Serve the entry whose primary quota is most urgent to spend: soonest-resetting window, then fuller window, then largest balance. Needs a `quota` block; initializes with one probe per entry, then refreshes the active entry (and re-probes a spent balance reading after the staleness window). |

Rules that hold for every strategy:

- **Turn boundaries only.** No mid-turn swaps; all requests in a turn use the entry installed at
  turn start.
- **Only the provider in effect advances.** Inactive pools stay put. For virtual/router models, the
  single physical provider observed serving that model is resolved after a response names it; the
  first turn is unmanaged and a router seen using multiple physical providers is ambiguous (no
  attribution/probing/advancement). Per-response header capture and success/busy bookkeeping stay
  with non-virtual selected providers only.
- **Manual pins suspend the strategy.** `/keygate account <provider> [name|index]` pins the entry
  until a rotatable failure, another manual pick, reload/add/remove, reset, or a new session.
- **Benches still bind and wins:** a strategy never selects a cooled, overloaded, leased (unless all
  are leased), quota-exhausted, or persistently exhausted entry; failure rotation wins over strategy
  while a rotated-in replacement awaits its retry turn.
- **Strategy advancement respects notifications:** swap notices appear at `notifications: "all"`
  (routine), hidden in `quiet`/`silent`. Trace records `advance <provider> <from> -> <to> (<strategy>)`.

**Prompt caches:** `failover` holds the same credential until it fails, so provider prompt caches stay
intact. The rotating strategies (`round-robin`, `random`, `stalest-first`, `quota-first`) switch entries
at turn boundaries; providers scope prompt caches by API key, account, or project, so rotations may reset
the provider's prompt cache and increase latency and token cost. Prefer `failover` when prompt-cache
reuse matters.

## Leases — one credential per concurrent worker

A pool can be shared by concurrent pi processes on the machine. A **lease** is an exclusive claim on
one entry, stored as a file under `~/.pi/agent/extensions/.pi-keygate-leases/` created with
exclusive create (`wx`). Claims are keyed by **entry name** (percent-encoded safely), not position,
so reordering/removing entries never detaches a claim from its credential. A claim is released when
the entry is replaced, pools are reset/reloaded, or at shutdown; a dead owner's claim is stale and
taken over. In-process requests also hold the entry busy for the duration of the request.

A lease is a **preference, never a lock**: if every entry is leased, an available one is reused
rather than failing. `/keygate status` shows lease ownership. A manual `/keygate account` pin
overrides leases.

**OAuth pools do not use entry leases**: pi's auth store has exactly one credential per provider id
for all processes, so there is no per-account slot to lease. OAuth accounts coordinate across
processes only through Pi's own credential store lock/refresh handling.

**Disabling leases:** set `"leases": false` globally or per provider. That provider neither reads
nor writes entry leases. The shared quota cache in the same directory is independent and still
works when leases are off.

## Compatibility and safety

- **Pi v1.11.0 compatibility:** capability-checks `ModelRegistry.runtime`,
  `ModelRuntime.setRuntimeApiKey` / `removeRuntimeApiKey`, and `runtime.credentials.{read,modify}`.
  If a future pi build hides these internals, the affected pool kind reports once and degrades inert
  (keys and accounts degrade independently). Overlay detection uses
  `getProviderAuthStatus().source === "runtime"` or `runtime.credentials.hasRuntimeApiKey()` — never
  `getAuth().source === "runtime"`.
- **Byte-for-byte native requests:** no `globalThis.fetch` wrapper, no duplicate provider
  registration, no URL/header/body/prompt mutation.
- **Secret safety:** logs/notifications/traces use entry names and masked keys (`••••last4`), never
  raw secrets. Config/state writes are atomic (`<path>.<pid>.tmp` mode `0600` + rename) under a
  cross-process lock; corrupt files are never overwritten.
- **Removed upstream features:** legacy config migration, the deprecated `match` field, the
  unfinished `sweepRefresh` / sweep-lease subsystem, and maintainer sync-watch tooling are gone.
- `test/verify-runtime-credentials.mjs` is the executable probe for the pi runtime APIs both pool
  kinds depend on; run it when bumping pi.
