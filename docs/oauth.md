# OAuth

_See the [README](../README.md) for what pi-keygate is and how to install it._

Handled entirely by pi — `pi-keygate` implements no auth flows, calls no refresh endpoint, and never
writes `auth.json` itself. It only copies credential blobs through pi's credential store
(`runtime.credentials.modify`) and reads Pi's live credential back into the pool.

There are two independent OAuth features:

## 1. Leaving your existing login alone (API-key pools)

- **Providers you signed into** (`/login anthropic`, subscription logins): keygate detects the
  stored OAuth credential via pi's `readStoredCredential()` and **leaves the provider alone**.
  Injecting an api-key would shadow your login, so the pool is skipped with a notice. Opt in per
  pool with `"takeoverOAuth": true` (the `river` adapter allows this automatically because
  `pi-river`'s pseudo-OAuth login stores an API key).
- **OAuth-only providers** (no api-key auth method): skipped permanently — an injected key would
  make requests fail.
- **On exhaustion or shutdown**, the runtime overlay is removed and pi falls back to your own
  credential (auth.json, env, OAuth).

pi's own `pi auth check <provider>` / `pi auth print-bearer-token` keep working.

> **Caveat:** the guard checks the stored credential under the **pool's provider id**. If a provider
> borrows auth from another id, the login may be invisible to this check. Only pool provider ids whose
> own credential is what you want rotated.

## 2. Rotating between several OAuth logins (`accounts` pools)

If you have several logins for the same provider, an `accounts` pool rotates between them on the
configured failure triggers. This is what pi itself cannot express: `auth.json` holds one credential
per provider id, so accounts 2..N have nowhere to live. `pi-keygate` stores them in
`~/.pi/agent/pi-keygate.json` and swaps them into pi's credential store.

```jsonc
{
  "providers": [
    {
      "name": "openai-codex",
      "accounts": [
        { "name": "personal", "credential": "$OPENAI_CODEX_PERSONAL" },
        { "name": "work",     "credential": "@~/.pi/accounts/codex-work.json" },
        {
          "name": "inline",
          "credential": {
            "type": "oauth",
            "access": "...",
            "refresh": "...",
            "expires": 1791056623000,
            "accountId": "acct-..."
          }
        }
      ],
      "triggers": { "rateLimit": true },
      "identityPath": "accountId"
    }
  ]
}
```

- `credential` accepts an inline object, `$ENV` holding a **JSON string**, or `@file` (JSON object;
  `~` expanded). Prefer `$ENV`/`@file` with mode `0600` to keep tokens out of the config.
- A credential is used only if it has `type: "oauth"`, non-empty `access`, a `refresh`, and a numeric
  `expires`. Anything else is dropped with a warning that names the account and the field that was
  wrong — never any value from the credential object, whatever field it sat in.
- `keys` and `accounts` are mutually exclusive for one provider.
- OAuth pools default to `triggers.quota: true`, `authError: true`, `refreshFailed: true`, and
  `rateLimit: false`. Enable `triggers.rateLimit: true` (globally or per provider) to rotate on 429s.
  Legacy `rotateOnQuota` is accepted as an alias for `triggers.quota` only while the pool has no
  `triggers.quota` of its own; setting or clearing the modern one removes the legacy property.
- `identityPath` is optional and says where this provider's account identity lives inside a
  credential (see [Attributing a refreshed credential](#attributing-a-refreshed-credential)).
- `leases` does not apply to OAuth entry rotation (pi has one credential slot per provider across
  processes); the setting is accepted for config symmetry.
- Idle-account sweeping (`sweepRefresh`) was removed from `pi-keygate`: the unfinished race-prone
  subsystem and its override flag are gone.

**How it works.** Keygate installs an account with pi's own credential store
(`runtime.credentials.modify`), so pi's file lock, cache, and revision counter stay coherent. Before
installing any account it clears any stale runtime API-key overlay
(`clearOverlay(removeRuntimeApiKey, providerId)`, skipped when no overlay is present) — essential
for dual-auth `openai`, where an overlay would shadow the OAuth credential and freeze pi's refresh. It never uses `setRuntimeApiKey` for an
`accounts` pool: on an OAuth-only provider an api-key overlay resolves to **no auth at all**, and on
a dual-auth provider it freezes refresh.

### OpenAI "Sign in with ChatGPT" (`openai`) and `openai-codex`

Pi has two distinct OpenAI OAuth flows under two provider ids:

- **`openai-codex`** (built-in, OAuth-only): credential `{ type: "oauth", access, refresh, expires,
  accountId }`. Usage-limit `429`s (`usage_limit_reached`, `spend_limit_reached`, `usage_not_included`,
  `credit_balance_exhausted`, `organization_usage_limit_exceeded`, or `"You have hit your ChatGPT usage
  limit"`) classify as quota (temporary cooldown + rotate on accounts pools, honoring `resets_at` /
  `"Try again in ~N min"`); generic `429` is rate-limited; refresh failures are refresh-failed.
  `accountId` is preserved through store modify and write-back.
- **`openai`** (built-in, dual-auth: API key + "Sign in with ChatGPT"): credential
  `{ type: "oauth", access, refresh, expires, clientId, scopes }` (no `accountId`). Keygate preserves
  `clientId` and `scopes` across validation, parse, credential-store install, capture, and config
  write-back; Pi remains the only issuer/refresher. ChatGPT subscription limit codes
  (`subscription_sharing_usage_limit_exceeded`, workspace variant) classify as quota; OpenAI billing
  `insufficient_quota` / `"exceeded your current quota"` is quota (persistent on keys pools); generic
  `429 rate_limit_exceeded` is rate-limited; token-request failures are refresh-failed. On the
  accounts pool keygate clears any stale api-key overlay first.

Do not configure an `openai` API-key pool and an `openai` accounts pool at the same time; a provider
has one pool entry. Switching pool kind replaces the provider's pool (and clears any overlay).

**Quota exhaustion behavior:** on API-key pools, billing/quota failure persists the key in
`pi-keygate-state.json` as `exhausted`. On OAuth account pools it applies a temporary cooldown
(or parsed reset duration when the adapter provides one) and rotates; subscription windows reset.

**Refresh stays pi's job, always.** Keygate never refreshes a token. Pi refreshes lazily and persists
the result to `auth.json`. Keygate reads the live credential back into the pool when it leaves an
account and after installing one, and **writes refreshed values back to `pi-keygate.json`**. This is
essential: pi holds one credential per provider, so installing account #2 overwrites whatever pi
refreshed; without write-back, keygate would keep presenting the access token from the account's last
login (~1h) and every account would read as dead. A dead refresh token is treated as a dead account
and the pool rotates away.

The write-back is scoped and conservative: only inline-object credentials are updated (`$ENV` and
`@file` references stay the user's), only credential fields change (extras such as `accountId`,
`clientId`, `scopes` are preserved), and identical values are a no-op so a normal run never rewrites
config. Writes are atomic (`0600`, temp + rename) under a cross-process lock. Under that lock the
entry is also checked against the credential keygate last saw in the slot: when another session
replaced it with a different account — or two entries on disk share the name — the write is
**refused** with a warning and nothing changes, instead of putting the old account back over the new
one. If a write fails for any other reason you get one warning and the session continues.

On `session_shutdown` and `/keygate reset`, keygate records whatever pi's credential store holds
into the pool account it belongs to, and **never writes to pi's store**. Keygate keeps no
session-start credential to put back: a `/logout`, a stored API key, a newer `/login`, an expired
credential or a store that cannot be read are all left exactly as they are.

## Attributing a refreshed credential

When pi hands back a refreshed credential, keygate decides **which pool account it belongs to**
before writing. It cannot simply trust the active pointer: pi holds one credential per provider, so
if you `/login` as account A while `active` names slot B, `auth.json` holds A's token while the file
says B. Writing it to B would alias B onto A, orphan B's refresh token, and make B fail with
`invalid_grant`.

The credential is matched strongest signal first:

| # | Signal | Notes |
|---|---|---|
| 1 | your `identityPath` | authoritative; beats every guess below |
| 2 | identity claim decoded from a token field | `email`, `preferred_username`, `sub`, … |
| 3 | known credential field | `accountId`, `projectId`, `userID`, `machineID` |
| 4 | exact `refresh`-token equality | works on opaque credentials; late because it rotates |
| 5 | the `active` pointer | only when keygate itself installed the credential |

A `clientId` field is deliberately **not** an identity signal: it names the OAuth client, which
every account of that application shares.

Levels 2 and 3 are best-effort: providers disagree where identity lives, and some credentials carry
none. `identityPath` handles those.

```json
{
  "name": "cline",
  "identityPath": "access:email",
  "accounts": [ /* ... */ ]
}
```

Format **`level1:level2`**:

- `level1` — key of the credential object: `access`, `refresh`, `accountId`, or dotted path for a
  nested field.
- `level2` — path into that value **after decoding**. Optional: with no colon, `level1`'s own value
  is compared as-is.

Decoding is automatic and best-effort (JWT → JSON → base64-wrapped JSON, stopping at first structure;
a plain opaque token that merely happens to be base64-ish is not decoded). Examples:

| `identityPath` | Meaning |
|---|---|
| `"refresh"` | compare the refresh token only |
| `"access:email"` | decode `access`, read `email` |
| `"access:user.email"` | nested claim |
| `"accountId"` | compare the credential's own `accountId` |
| `"accountId:sub"` | decode `accountId`, read `sub` |

A path resolving nowhere is reported once and detection falls back to automatic levels.

Safeguards:

- **Ambiguity is refused.** If two slots share the identity and nothing sharper separates them,
  nothing is written.
- **A mismatched slot is refused.** Before writing, the identity stored in the target slot is
  compared with the incoming one; different accounts mean the write is skipped with a warning,
  because a refresh token cannot be recovered. Only stable identifiers are compared (the rotating
  refresh token is excluded unless you explicitly chose it in `identityPath`).

- **Another writer is refused.** Under the config write lock, the on-disk credential is compared
  with the one keygate last saw in that slot; a different account (or two entries sharing the name)
  means nothing is written.

Routing follows pi's credential, not the other way round. When keygate finds pi signed in as
another pooled account — through `/login`, another window, or anything else writing `auth.json` —
the current entry, the saved `active` pointer and any pin all move to the account pi really holds,
instead of reinstalling the one keygate used to know about.
Every refusal is traced and surfaced as a warning naming the provider.

> **Security:** prefer `$ENV` / `@file` over inlining credentials, keep `0600`. Keygate logs account
> **names** and masked keys only; tokens are never printed.

## Resuming across sessions and `/keygate reset`

Runtime state lives in **`~/.pi/agent/pi-keygate-state.json`**, separate from config:

```json
{
  "version": 1,
  "providers": {
    "openai-codex": {
      "active": "work"
    }
  }
}
```

It stores the entry **name**, not an index, so reordering entries cannot misalign state; a renamed or
deleted entry is ignored and the pool resumes at its first available entry. The write is atomic,
skipped when unchanged, and never writes tokens or key values.

Keygate persists the active name on every switch and resumes there next session (falling forward
past cooled/exhausted entries). `/keygate reset` clears active pointers and API-key overlays,
records what pi holds for accounts pools (without writing to pi's credential store),
releases leases, and pauses routing; it also clears active pointers in state while **preserving**
exhausted records. A new session resumes routing and still skips exhausted keys. Re-enable depleted
keys explicitly with `/keygate enable <provider> [name|--all]` or the TUI.
