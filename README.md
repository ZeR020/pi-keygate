<div align="center">

# Pi-keygate

Manage multiple API keys and OAuth accounts per provider in [pi](https://pi.dev), with automatic failover when a credential runs out of credits or stops working.

[![CI](https://github.com/ZeR020/pi-keygate/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeR020/pi-keygate/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ZeR020/pi-keygate)](https://github.com/ZeR020/pi-keygate/releases)
[![npm version](https://img.shields.io/npm/v/pi-keygate)](https://www.npmjs.com/package/pi-keygate)
[![npm downloads](https://img.shields.io/npm/dm/pi-keygate)](https://www.npmjs.com/package/pi-keygate)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6.svg)](./tsconfig.json)

</div>

---

## Install

```bash
pi install npm:pi-keygate
```

<details>
<summary>Install from git or a local checkout</summary>

```bash
pi install git:github.com/ZeR020/pi-keygate
```

```bash
pi install /path/to/pi-keygate
```

</details>

## Overview

`pi-keygate` groups multiple credentials under a provider ID you already use in pi—built-ins, `models.json` entries, or provider extensions. When a request fails, it switches to the next usable credential and continues through pi's standard credential APIs.

- **API-key and OAuth pools** — keep separate lists of API keys (`keys`) or OAuth logins (`accounts`) for each provider.
- **Configurable failover triggers** — control whether quota exhaustion, rate limits (`429`), auth errors (`401`/`403`), and OAuth refresh failures rotate credentials, globally or per provider.
- **Persistent exhaustion tracking** — exhausted API keys are recorded in `~/.pi/agent/pi-keygate-state.json` so they stay skipped across restarts until you re-enable or replace them.
- **Provider adapters** — includes specific error handling for `river`, `neuralwatt`, `fireworks`, `openai-codex`, `openai`, `deepseek`, `anthropic`, `openrouter`, `google`, and `xai`, along with a conservative fallback and custom regex triggers for other providers.
- **Tabbed TUI (`/keygate`)** — manage pools, triggers, and settings in three tabs (`Pools`, `Triggers`, `Settings`), including renaming (`e`), reordering (`K`/`J` or `Shift+↑`/`Shift+↓`), single-key naming (`promptKeyName`, off by default), bulk key paste (`label=key` or bare keys), and `.txt` file import.
- **Rotation strategies** — `failover` (default), `round-robin`, `stalest-first`, `random`, and `quota-first`.
- **Credential handling** — keys are masked in the UI and notifications (`••••last4`), state and config files are written atomically with mode `0600`, and corrupt JSON files are never overwritten. The global `showFullKeys` setting (OFF by default) can reveal full API keys in the local TUI and `/keygate status` only; traces, notifications, errors, and masked key entry stay masked.

## Default Triggers

Defaults apply globally and can be overridden per provider:

| Trigger | Default | Behavior |
|---|:---:|---|
| `quota` | On | `keys`: mark exhausted and rotate. `accounts`: cool down and rotate. |
| `rateLimit` | Off | Rotate on HTTP `429` / rate-limit errors when enabled. |
| `authError` | On | Cool down and rotate on `401` / `403`. |
| `refreshFailed` | On | Cool down and rotate when OAuth token refresh fails. |

## Configuration

Configuration lives in `~/.pi/agent/pi-keygate.json`. Runtime state (the last active entry and exhausted API keys) is stored separately in `~/.pi/agent/pi-keygate-state.json`.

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

Environment variable references (`$VAR` / `${VAR}`) are expanded when the config loads. File paths can be overridden with `PI_KEYGATE_CONFIG` and `PI_KEYGATE_STATE`, and `PI_KEYGATE_TRACE` writes credential-name trace logs without secrets.

## Commands

| Command | Description |
|---|---|
| `/keygate` | Open the 3-tab TUI; without an interactive terminal it hands its help text to Pi's notification channel (silent under `pi -p`) |
| `/keygate status [provider]` | Show the credential in effect per pool, its entries' usage, cooldowns, and exhaustion |
| `/keygate account <provider> [name\|index]` | Pin or switch an entry |
| `/keygate add <provider> [name]` | Add or update a key, or capture the current OAuth login |
| `/keygate import <provider> <filePath> [--raw]` | Bulk-import API keys from a `.txt` file |
| `/keygate enable <provider> [name\|--all]` | Re-enable exhausted API keys |
| `/keygate remove <provider> <name\|index>` | Remove an entry |
| `/keygate strategy <provider> [strategy]` | Show or change the rotation strategy |
| `/keygate triggers [provider] [key] [on\|off\|inherit]` | Show or change trigger settings |
| `/keygate quota [provider] [--all]` | Show quota readings (`--all` probes immediately) |
| `/keygate notifications [all\|quiet\|silent]` | Show or change notification level |
| `/keygate reset` | Hand providers back to pi and pause routing |
| `/keygate reload` | Reload config and resume routing |
| `/keygate help` | Show the command list |

## Documentation

| Guide | Contents |
|---|---|
| [Configuration](docs/configuration.md) | Config fields, triggers, adapters, leases, and state file |
| [Commands](docs/commands.md) | Command syntax and examples |
| [OAuth](docs/oauth.md) | OAuth pools, account attribution, and token refresh |
| [Quota](docs/quota.md) | Quota parsing, caching, and `quota-first` selection |
| [Provider Recipes](docs/provider-recipes.md) | Example provider configs and adapter notes |
| [Development](docs/development.md) | Project structure, tests, and publishing |

Compatible with **pi 1.11.0** and **pi 1.0.0** credential APIs; the package's peer dependencies ask for that
1.x line (`>=1.0.0 <2`). See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md) for
contributor notes and release history.

## Credits & License

MIT License — see [LICENSE](LICENSE).

Based on `@jeryjs/pi-keyrouter` v1.13.4 by [jeryjs](https://github.com/jeryjs). 
Maintained by [ZeR020](https://github.com/ZeR020).
