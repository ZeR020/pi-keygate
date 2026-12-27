# pi-keygate

[![CI](https://github.com/ZeR020/pi-keygate/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeR020/pi-keygate/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ZeR020/pi-keygate)](https://github.com/ZeR020/pi-keygate/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6.svg)](./tsconfig.json)

Unified credential pools for [pi](https://pi.dev) — native API-key and OAuth failover with
configurable triggers, persistent credit-exhaustion tracking, provider adapters, and a tabbed TUI.

No custom providers. No `globalThis.fetch` wrappers. Requests stay native to pi.

## Install

```bash
# From GitHub
pi install git:github.com/ZeR020/pi-keygate

# Or from a local checkout
pi install /path/to/pi-keygate
```

Reload pi and open the TUI:

```text
/reload
/keygate
```

## Features

- **API-key and OAuth pools** — rotates via pi's `setRuntimeApiKey` and `runtime.credentials.modify`,
  preserving provider fields such as `accountId`, `clientId`, and `scopes`.
- **Configurable triggers** — set globally or per provider:

  | Trigger | Default | Behavior |
  |---|---|---|
  | `quota` | **ON** | `keys`: mark `exhausted` and rotate. `accounts`: cool down and rotate. |
  | `rateLimit` | **OFF** | Optional rotation on HTTP `429` / rate limits. |
  | `authError` | **ON** | Cool down and rotate on `401`/`403`. |
  | `refreshFailed` | **ON** | Cool down and rotate away from failed OAuth refreshes. |

- **Separate runtime state** — `~/.pi/agent/pi-keygate-state.json` (atomic `0600`) tracks active
  entries and exhausted keys across restarts without rewriting `~/.pi/agent/pi-keygate.json`.
  Replacing a key under the same name clears its exhaustion record automatically.
- **Provider adapters** — built-in rules for `river`, `neuralwatt`, `fireworks`, `openai-codex`,
  and `openai`, plus a conservative generic fallback and custom `rotationTriggers`.
- **3-tab interactive TUI** — run `/keygate` to manage **Pools**, **Triggers**, and **Settings**
  (`Tab` / `Shift+Tab`), including bulk key paste and `.txt` file import.
- **Rotation strategies** — `failover` (default), `round-robin`, `stalest-first`, `random`, and
  `quota-first`.
- **Credential safety** — masked keys (`••••last4`), sanitized errors/traces, ownership-safe file
  locks, and atomic `0600` writes that never overwrite corrupt JSON.

## Configuration

User-level config lives at `~/.pi/agent/pi-keygate.json` (override with `PI_KEYGATE_CONFIG` and
`PI_KEYGATE_STATE`; optional name-only trace log via `PI_KEYGATE_TRACE`).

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
  "maxRetries": 3,
  "cooldownMs": 60000,
  "overloadedCooldownMs": 30000,
  "leases": true,
  "notifications": "all"
}
```

## Commands

| Command | Description |
|---|---|
| `/keygate` | Open the 3-tab TUI (headless: show help) |
| `/keygate status [provider]` | Show pool state, triggers, cooldowns, and exhaustion |
| `/keygate account <provider> [name\|index]` | Pin/switch an entry (no operand: list choices) |
| `/keygate add <provider> [name]` | Add/update a key or capture the current OAuth login |
| `/keygate import <provider> <filePath>` | Bulk-import API keys from a `.txt` file |
| `/keygate enable <provider> [name\|--all]` | Re-enable exhausted API-key entries |
| `/keygate remove <provider> <name\|index>` | Remove an entry |
| `/keygate strategy <provider> [strategy]` | Show or set rotation strategy |
| `/keygate triggers [provider] [key] [on\|off\|inherit]` | Show or set trigger overrides |
| `/keygate quota [provider] [--all]` | Show quota readings (`--all` probes now) |
| `/keygate notifications [all\|quiet\|silent]` | Show or set notification level |
| `/keygate reset` | Hand providers back to pi and pause routing |
| `/keygate reload` | Re-read config and resume routing |
| `/keygate help` | Show command syntax |

## Documentation

| Document | Contents |
|---|---|
| [docs/configuration.md](docs/configuration.md) | Config schema, triggers, adapters, leases, and state file |
| [docs/commands.md](docs/commands.md) | Command reference and examples |
| [docs/oauth.md](docs/oauth.md) | OAuth pools, attribution, and refresh handling |
| [docs/quota.md](docs/quota.md) | Quota parsing, caching, and `quota-first` strategy |
| [docs/provider-recipes.md](docs/provider-recipes.md) | Ready-made provider configs and adapter notes |
| [docs/development.md](docs/development.md) | Project layout, testing, and publishing |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contribution guidelines and adding adapters |
| [CHANGELOG.md](CHANGELOG.md) | Release notes |

## Compatibility

Built for **pi 1.11.0** and compatible with **pi 1.0.0** credential APIs.

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits & License

MIT License — see [LICENSE](LICENSE).

`pi-keygate` is built on the foundation of `@jeryjs/pi-keyrouter` v1.13.4 by
[jeryjs](https://github.com/jeryjs) and [prevmaintainer](https://github.com/prevmaintainer), with
contributions from [lowern1ght](https://github.com/lowern1ght). Maintained by
[ZeR020](https://github.com/ZeR020).
