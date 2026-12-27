# TODO

Deferred polish items after the `pi-keygate` foundation. Each item explains the
remaining edge and what "done" looks like.

## Lease takeover: pid reuse

A claim is stale when its owner process is gone or the file passes the TTL. A dead
owner's pid can be reused by an unrelated process, which makes the claim look live
until the TTL expires. *Done when* a claim records something that outlives a pid
(a start time or per-process token) so a reused pid cannot keep a claim alive.

## Additional provider adapters

The built-in adapters cover `river`, `neuralwatt`, `fireworks`, `openai-codex`, and
`openai`. New provider quirks should be added as small pure adapters in `adapters.ts`
with focused unit coverage in `test/unit-adapters.mjs` rather than hardcoded branches
in `index.ts`.
