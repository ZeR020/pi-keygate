# Contributing to pi-keygate

Thank you for contributing to **pi-keygate**. Contributions for bug fixes, provider adapters,
documentation, and tests are welcome.

## Development Setup

```bash
npm ci --ignore-scripts
npx tsc --noEmit -p tsconfig.json
npm test
PI_CODING_AGENT_DIR=/tmp/pi-keygate-probe npm run test:probe
```

See [docs/development.md](docs/development.md) for the module map and architecture notes.

## Core Invariants

Every pull request must preserve these invariants:

1. **No `globalThis.fetch` wrappers and no duplicate provider registrations.** Use pi's native
   `ModelRegistry.setRuntimeApiKey` and `runtime.credentials.modify` APIs.
2. **Hot-path safety:** key swaps and credit exhaustion write only `pi-keygate-state.json`, never
   `pi-keygate.json`.
3. **Credential safety:** never log, print, notify, or commit raw API keys, OAuth tokens, or
   corrupt JSON contents, unless `showFullKeys` is enabled (local TUI/status only): that opt-in
   reveals full API keys solely in the local TUI and `/keygate status`, never in traces,
   notifications, errors, or commits. Use masked `••••last4` values and entry names only
   everywhere else.
4. **Atomic persistence:** config, state, and cache writes use exclusive `0600` temp files under
   ownership-safe locks and never overwrite corrupt JSON.

## Adding a Provider Adapter

The built-in adapters live in `src/adapters.ts` (`river`, `neuralwatt`, `fireworks`, `openai-codex`,
`openai`, `deepseek`, `anthropic`, `openrouter`, `google`, `xai`). To support another provider with
non-standard error codes:

1. Add a small pure adapter entry in `src/adapters.ts`.
2. Add focused unit tests in `test/unit-adapters.mjs` covering both depletion and non-depletion
   errors (especially `429` rate limits that mention quota/budget/balance).
3. Update the adapter table in `docs/configuration.md`.

## Reporting Provider Errors

If a provider triggers the wrong behavior, please open an issue containing:

- Provider ID and pool kind (`keys` or `accounts`)
- HTTP status code and exact error message (**with all keys, tokens, emails, and account IDs masked**)
- Whether the error represents real credit exhaustion, a temporary hold, or a rate limit

In the meantime, you can handle custom patterns locally via `rotationTriggers` in
`~/.pi/agent/pi-keygate.json`.
