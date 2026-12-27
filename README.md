<div align="center">

# pi-keygate

**Unified credential pools for [pi](https://pi.dev)** — native API-key and OAuth failover with configurable triggers, provider adapters, and a tabbed TUI.

[![CI](https://github.com/ZeR020/pi-keygate/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeR020/pi-keygate/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ZeR020/pi-keygate)](https://github.com/ZeR020/pi-keygate/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6.svg)](./tsconfig.json)

</div>

> **No custom providers. No `globalThis.fetch` wrappers.** Requests stay native to pi — `pi-keygate` only chooses which credential pi resolves.

---

## Install

```bash
pi install git:github.com/ZeR020/pi-keygate
```

<details>
<summary>Local checkout</summary>

```bash
pi install /path/to/pi-keygate
```

</details>

---

## Why pi-keygate?

- **One pool for API keys or OAuth** — switches credentials through pi's native `setRuntimeApiKey` and `runtime.credentials.modify`, preserving fields like `accountId`, `clientId`, and `scopes`.
- **Switch only when you want** — credit exhaustion rotates by default; HTTP `429` rate limits stay opt-in globally or per provider.
- **Persistent exhaustion state** — depleted API keys stay skipped across restarts in a separate state file until re-enabled or replaced, without touching your main config.
- **Built-in provider adapters** — handles non-standard errors for `river`, `neuralwatt`, `fireworks`, `openai-codex`, and `openai`, plus custom trigger rules for any provider.
- **Interactive 3-tab TUI** — run `/keygate` to manage **Pools**, **Triggers**, and **Settings** (`Tab` / `Shift+Tab`), with bulk key paste and `.txt` file import.
- **Safe by design** — masked keys (`••••last4`), sanitized errors and logs, cross-process file leases, and atomic `0600` writes that never overwrite corrupt JSON.

---

## Default Triggers

Set globally and override per provider:

| Trigger | Default | Behavior |
|---|:---:|---|
| `quota` | **ON** | `keys`: mark exhausted & rotate · `accounts`: cool down & rotate |
| `rateLimit` | **OFF** | Optional rotation on HTTP `429` / rate limits |
| `authError` | **ON** | Cool down & rotate on `401` / `403` |
| `refreshFailed` | **ON** | Cool down & rotate away from failed OAuth refreshes |

**Strategies:** `failover` *(default)* · `round-robin` · `stalest-first` · `random` · `quota-first`

---

## Configuration

User-level config lives at `~/.pi/agent/pi-keygate.json` *(runtime state at `~/.pi/agent/pi-keygate-state.json`)*.

```json5
{
  "$schema": "https://raw.githubusercontent.com/ZeR020/pi-keygate/refs/heads/main/schema.json",
  "providers": [
    {
      "name": "fireworks",
      "keys": [
        { "name": "primary", "value": "$FIREWORKS_API_KEY" },
        { "name": "backup",  "value": "$FIREWORKS_API_KEY_2" }
      ],
      "triggers": { "rateLimit": true },
      "strategy": "failover"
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
  "leases": true,
  "notifications": "all"
}
```

Override paths via `PI_KEYGATE_CONFIG` / `PI_KEYGATE_STATE`, and enable name-only trace logs with `PI_KEYGATE_TRACE`.

---

## Commands

| Command | Action |
|---|---|
| `/keygate` | Open the 3-tab TUI *(headless: print help)* |
| `/keygate status [provider]` | Show pool state, triggers, cooldowns, and exhaustion |
| `/keygate account <provider> [name\|index]` | Pin or switch an entry |
| `/keygate add <provider> [name]` | Add/update a key or capture the current OAuth login |
| `/keygate import <provider> <filePath>` | Bulk-import API keys from a `.txt` file |
| `/keygate enable <provider> [name\|--all]` | Re-enable exhausted API-key entries |
| `/keygate remove <provider> <name\|index>` | Remove an entry |
| `/keygate strategy <provider> [strategy]` | Show or set rotation strategy |
| `/keygate triggers [provider] [key] [on\|off\|inherit]` | Show or set trigger overrides |
| `/keygate quota [provider] [--all]` | Show quota readings *(`--all` probes now)* |
| `/keygate notifications [all\|quiet\|silent]` | Show or set notification level |
| `/keygate reset` | Hand providers back to pi and pause routing |
| `/keygate reload` | Re-read config and resume routing |

---

## Documentation

| Guide | Covers |
|---|---|
| [Configuration](docs/configuration.md) | Schema, triggers, adapters, leases, and state file |
| [Commands](docs/commands.md) | Full command reference and examples |
| [OAuth](docs/oauth.md) | OAuth pools, attribution, and refresh handling |
| [Quota](docs/quota.md) | Quota parsing, caching, and `quota-first` strategy |
| [Provider Recipes](docs/provider-recipes.md) | Ready-made provider configs and adapter notes |
| [Development](docs/development.md) | Project layout, testing, and publishing |

Built for **pi 1.11.0** and compatible with **pi 1.0.0** credential APIs. Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

---

## Credits & License

MIT License — see [LICENSE](LICENSE).

`pi-keygate` is built on the foundation of `@jeryjs/pi-keyrouter` v1.13.4 by
[jeryjs](https://github.com/jeryjs) and [prevmaintainer](https://github.com/prevmaintainer), with
contributions from [lowern1ght](https://github.com/lowern1ght). Maintained by
[ZeR020](https://github.com/ZeR020).
