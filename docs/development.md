# Development

_See the [README](../README.md) for what pi-keygate is and how to install it._

```bash
bun install
bun x tsc --noEmit -p tsconfig.json          # strict + noUncheckedIndexedAccess
npm test                                     # all unit suites + fake-server selftest + e2e
npm run test:probe                           # probes pi's runtime credential-store behavior
npm pack --dry-run --json                    # verify publish contents (zero private docs)
```

`npm test` runs every unit suite in order:

```bash
node test/unit-state.mjs          # separate atomic state store, persistence, corrupt recovery
node test/unit-config.mjs         # config defaults, triggers, atomic writer, bulk key parser
node test/unit-adapters.mjs       # 5 provider adapters + generic fallback classification
node test/unit-rotation-lease.mjs # pure selection, wrap-around, leases
node test/unit-runtime.mjs        # extension lifecycle wiring, reconciliation, reset pause, settle
node test/unit-commands.mjs       # /keygate parsing, completions, planners, handlers
node test/unit-tui.mjs            # 3-tab TUI models, rendering, bulk paste/file import
node test/unit-oauth.mjs          # OAuth guards, schema, config/notifications, openai OAuth
node test/unit-identity.mjs       # credential -> account attribution, tripwire, incident replay
node test/unit-quota.mjs          # quota parsing/formatting/probing/cache
node test/fake-openai-server.mjs --selftest
node test/run.mjs                 # end-to-end against real pi + fake OpenAI server
```

Useful runner flags: `node test/run.mjs rotate` (filter), `oauth-` (OAuth cases), `--verbose`,
`--keep-open`. `node test/oauth-fixture-smoke.mjs` proves the OAuth fixture works without the
extension; `node test/verify-runtime-credentials.mjs` is the Pi runtime credential probe.

## End-to-end suite

`test/run.mjs` starts `test/fake-openai-server.mjs` on an OS-assigned free port, spawns real pi runs
against an **isolated** agent dir, config, and state file, and asserts on independent signals:

1. **server log** — which `Authorization` header each request carried (proof of rotation);
2. **extension trace** — decisions logged via `PI_KEYGATE_TRACE` (credential names only);
3. **pi output / RPC events** — recovery, notifications, UI status lines, handled commands;
4. **fixture files after the run** — `pi-keygate.json`, `pi-keygate-state.json`, `auth.json`, OAuth
   refresh logs, quota-cache files.

> Nothing touches `~/.pi`. The suite sha256s your real `~/.pi/agent/auth.json` before and after and
> **fails the run** if it changed.

API-key cases use the `krtest` provider (models.json api-key auth). OAuth cases load
`test/fixture/oauth-provider.ts`, which registers `kroauth` — an **OAuth-only** provider with no
`apiKey` auth method, mirroring `openai-codex`. An api-key overlay on such a provider would resolve
to nothing, so every request proves keygate used the credential store. The fixture models rotating
refresh tokens so a credential keygate failed to sync back fails as already-used instead of silently
working. The fake server is scriptable with `sequence` (per-request steps), `byKey` (per-key overrides
that do not bleed into sequence steps), string shorthands with full preset metadata, `hang`, `drop`,
`badJson`, header scripting, and `usage.byKey` for per-entry quota probes.

Multi-run cases (`runs: [...]`) reuse the same config/state across separate pi processes to test
persistence across restart (e.g. exhausted keys survive restart). Each run resets the server plan/log
and trace file while keeping the state file.

## Source layout

```
index.ts          extension entry: hooks, controller actions, hot-path failover, continuation
types.ts          shared config/state/adapter/quota types
config.ts         config load/normalize, triggers, unified locked atomic updateConfigFile, bulk keys
state.ts          separate atomic 0600 pi-keygate-state.json (active + persistent exhausted)
adapters.ts       5 source-verified provider adapters + generic fallback classifier
rotation.ts       pure entry selection, strategy, quota urgency, availability
oauth.ts          Pi credential-store install/capture/clearOverlay helpers
identity.ts       JWT/JSON/base64 identity attribution & overwrite tripwire
lease.ts          cross-process wx leases with pid/race checks
guard.ts          ownership-safe unique reclaim guards and PID liveness helpers
notification.ts   gated notifications (all/quiet/silent; exhaustion always shown)
quota.ts          quota parsing/merge/formatting; quota-probe.ts HTTP prober; quota-cache.ts shared cache
commands.ts       /keygate parsing, completions, planners, CLI handlers
tui.ts            3-tab interactive TUI (Pools / Triggers / Settings) + bulk import
schema.json       JSON Schema for pi-keygate.json
test/
  fake-openai-server.mjs  scriptable OpenAI-compatible test endpoint
  run.mjs                 e2e suite (API-key + quota + router + OAuth cases)
  fixture/                isolated agent dir, models, OAuth/router provider fixtures
  unit-*.mjs              focused unit suites listed above
```

## Notes for contributors

- Keep `/keygate` command handlers in `commands.ts` and TUI code in `tui.ts`; `index.ts` wires them
  and owns lifecycle/runtime state. Do not duplicate command handlers in `index.ts`.
- Hot path invariant: key swaps/exhaustion write only `pi-keygate-state.json`, never
  `pi-keygate.json`, and never wrap `globalThis.fetch` or mutate provider requests.
- Never log/notify/trace raw keys, tokens, or JSON parser messages that may quote secrets. Use
  masked `••••last4` and entry names only.
- Config/state/cache writes must remain atomic `0600` under a lock and never overwrite corrupt JSON.
- Keep `package.json` `files` explicit so only public runtime files and docs are packed (`npm pack --dry-run --json`).
- The runtime credential probe (`test/verify-runtime-credentials.mjs`) resolves pi's package install
  path (or `PI_PKG_ROOT` override) to reach the non-exported `ReadOnlyAuthStorage`; keep it green when
  bumping pi.

## Publishing

Releases verify on `.github/workflows/publish.yml` for every `v*` tag (typecheck and tag matches
`package.json`). Actual npm publishing uses npm Trusted Publishing / provenance and stays gated
behind the repository variable `ENABLE_NPM_PUBLISH=true` until configured on npmjs.com.
