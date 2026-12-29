# Development

See the [README](../README.md) for installation and usage.

```bash
npm ci --ignore-scripts
npx tsc --noEmit -p tsconfig.json          # strict + noUncheckedIndexedAccess
npm test                                   # all unit suites + fake-server selftest + e2e
npm run test:unit                         # the eleven unit suites only (no selftest, no e2e)
PI_CODING_AGENT_DIR=/tmp/pi-probe npm run test:probe
npm pack --dry-run --json                  # verify publish contents
```

## Project Layout

```text
src/
  index.ts          extension entry: hooks, controller actions, failover, continuation
  types.ts          shared config, state, adapter, and quota types
  config.ts         config loading, triggers, atomic writer, bulk key parser
  state.ts          separate atomic 0600 pi-keygate-state.json store
  adapters.ts       provider adapters and generic error classifier
  rotation.ts       entry selection, strategies, and quota urgency
  oauth.ts          pi credential-store install/capture/clearOverlay helpers
  identity.ts       identity attribution and overwrite tripwire
  fs-lock.ts        shared PID liveness, atomic 0600 writes, and cross-process locks
  lease.ts          cross-process wx leases
  guard.ts          ownership-safe unique reclaim guards
  notification.ts   gated notifications (all/quiet/silent; exhaustion always shown)
  quota.ts          quota parsing, merging, and formatting
  quota-probe.ts    HTTP quota prober
  quota-cache.ts    shared cross-process quota cache
  commands.ts       /keygate CLI parsing, completions, and handlers
  tui.ts            3-tab interactive TUI (Pools / Triggers / Settings)
docs/               user and developer documentation
test/
  fake-openai-server.mjs          scriptable OpenAI-compatible test endpoint
  oauth-cases.mjs                 OAuth end-to-end test cases (loaded by run.mjs)
  oauth-fixture-smoke.mjs         standalone manual OAuth fixture smoke check
  verify-runtime-credentials.mjs  credential-store runtime probe
  run.mjs                         end-to-end test suite
  fixture/                        isolated agent dir and provider fixtures
  unit-*.mjs                      focused unit test suites
schema.json         JSON Schema for pi-keygate.json
```

## Test Suites

`npm test` runs all unit suites, the fake-server selftest, and the end-to-end suite in order:

- `test/unit-state.mjs` — separate atomic state store, persistence, corrupt recovery
- `test/unit-config.mjs` — config defaults, triggers, atomic writer, bulk parser
- `test/unit-adapters.mjs` — provider adapters and generic fallback classification
- `test/unit-rotation-lease.mjs` — selection logic, wrap-around, leases
- `test/unit-runtime.mjs` — lifecycle hooks, reconciliation, reset pause, continuation
- `test/unit-commands.mjs` — `/keygate` parsing, completions, handlers
- `test/unit-tui.mjs` — 3-tab TUI view models, rendering, bulk import
- `test/unit-oauth.mjs` — OAuth guards, schema, notifications, OpenAI OAuth
- `test/unit-identity.mjs` — credential attribution and tripwire
- `test/unit-quota.mjs` — quota parsing, formatting, probing, caching
- `test/unit-regressions.mjs` — security, concurrency, and edge-case regressions
- `test/fake-openai-server.mjs --selftest` — fake endpoint self-check
- `test/run.mjs` — end-to-end suite against real pi and `fake-openai-server.mjs`

Useful runner flags: `node test/run.mjs <filter>`, `--verbose`, `--keep-open`. Nothing in the suite
modifies `~/.pi/agent/auth.json` — `test/run.mjs` verifies its SHA-256 before and after every run.

## Contributor Notes

- Keep `/keygate` command handlers in `src/commands.ts` and TUI code in `src/tui.ts`;
  `src/index.ts` wires them and owns lifecycle/runtime state.
- Key swaps and credit exhaustion write only `pi-keygate-state.json`, never `pi-keygate.json`, and
  never wrap `globalThis.fetch` or mutate provider requests.
- Never log, notify, trace, or commit raw keys, tokens, or corrupt JSON contents (except when `showFullKeys` is enabled for the local TUI and `/keygate status`).
- Config, state, and cache writes must remain exclusive atomic `0600` files under locks and never
  overwrite corrupt JSON.
- Keep `package.json` `files` explicit so only runtime files and public docs are packed.

## Publishing

CI (`.github/workflows/ci.yml`) runs typecheck, `npm test`, and `npm run test:probe` on pushes and
pull requests. Tag pushes (`v*`) and manual `workflow_dispatch` runs (with optional `tag` input)
execute `.github/workflows/publish.yml`, which gates publishing on typecheck, `npm test`,
`test:probe`, `npm pack --dry-run --json`, and tag/version parity; npm publishing is gated behind
`ENABLE_NPM_PUBLISH=true` and supports both `NPM_TOKEN` and Trusted Publishing (OIDC).
