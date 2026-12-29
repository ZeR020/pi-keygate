#!/usr/bin/env node
// Focused regression tests: findings #1, #2, #3, #6, #7, #10, #11, #12.
// Run: node test/unit-regressions.mjs

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const baseDir = mkdtempSync(join(tmpdir(), "kg-unit-regressions-"));
const traceFile = join(baseDir, "trace.log");
process.env.PI_KEYGATE_TRACE = traceFile;

const { createKeyGateController } = await import("../src/index.ts");
const { keyFingerprint } = await import("../src/state.ts");

const { leaseDir } = await import("../src/config.ts");
const { readOwner, safeName } = await import("../src/lease.ts");
let checks = 0;
let failures = 0;
const check = (label, ok, detail) => {
	checks += 1;
	if (ok) console.log(`PASS  ${label}`);
	else {
		failures += 1;
		console.log(`FAIL  ${label}${detail !== undefined ? `  (${detail})` : ""}`);
	}
};

const savedEnv = {
	config: process.env.PI_KEYGATE_CONFIG,
	state: process.env.PI_KEYGATE_STATE,
	agent: process.env.PI_CODING_AGENT_DIR,
};
const clone = (value) => (value === undefined ? undefined : structuredClone(value));
const readConfig = (file) => JSON.parse(readFileSync(file, "utf8"));
const readState = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);

let scenarioCounter = 0;
function setupScenario(name, config, opts = {}) {
	scenarioCounter += 1;
	const dir = join(baseDir, `${String(scenarioCounter).padStart(2, "0")}-${name}`);
	mkdirSync(join(dir, "agent"), { recursive: true });
	const configFile = join(dir, "pi-keygate.json");
	const stateFile = join(dir, "pi-keygate-state.json");
	const agentDir = join(dir, "agent");
	writeFileSync(configFile, JSON.stringify(config, null, 2));
	if (opts.state !== undefined) writeFileSync(stateFile, JSON.stringify(opts.state, null, 2));
	process.env.PI_KEYGATE_CONFIG = configFile;
	process.env.PI_KEYGATE_STATE = stateFile;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	return { dir, configFile, stateFile, agentDir };
}

const defaultProvider = (id, auth = { apiKey: {} }) => ({ id, auth });

const makeOAuth = (overrides = {}) => ({
	type: "oauth",
	access: "access-1",
	refresh: "refresh-1",
	expires: 9_000_000_000_000,
	...overrides,
});

function makeMock(opts = {}) {
	const events = [];
	const setCalls = [];
	const removeCalls = [];
	const stored = new Map();
	for (const [id, credential] of Object.entries(opts.stored ?? {})) stored.set(id, clone(credential));
	const providers = new Map();
	for (const [id, value] of Object.entries(opts.providers ?? {})) providers.set(id, value ?? defaultProvider(id));
	const statuses = new Map(Object.entries(opts.statuses ?? {}));
	const runtime = {
		async setRuntimeApiKey(providerId, apiKey) {
			events.push({ type: "set", providerId, apiKey });
			setCalls.push({ providerId, apiKey });
			if (opts.setRuntimeThrows) throw opts.setRuntimeThrows(providerId, apiKey);
		},
		async removeRuntimeApiKey(providerId) {
			events.push({ type: "remove", providerId });
			removeCalls.push(providerId);
			if (opts.removeRuntimeThrows) throw opts.removeRuntimeThrows(providerId);
		},
		credentials: {
			async read(providerId) {
				events.push({ type: "read", providerId });
				return clone(stored.get(providerId));
			},
			async modify(providerId, fn) {
				events.push({ type: "modify", providerId });
				if (opts.modifyThrows) throw opts.modifyThrows(providerId);
				const current = clone(stored.get(providerId));
				const next = await fn(current);
				if (next !== undefined) stored.set(providerId, clone(next));
				return clone(next);
			},
		},
	};
	if (opts.omitRemoveRuntimeApiKey) delete runtime.removeRuntimeApiKey;
	const registry = {
		runtime,
		getProvider(providerId) {
			return providers.get(providerId);
		},
		getRegisteredProviderIds() {
			return [...providers.keys()];
		},
		getAll() {
			return [...providers.keys()].map((provider) => ({ provider, id: "m1" }));
		},
		getProviderAuthStatus(providerId) {
			return statuses.get(providerId) ?? { configured: false };
		},
	};
	const handlers = new Map();
	const pi = {
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand() {},
	};
	const controller = createKeyGateController(pi);
	const notifications = [];
	const ctx = {
		cwd: baseDir,
		model: { provider: opts.activeProvider ?? "fireworks", id: "m1" },
		modelRegistry: registry,
		ui: {
			notify(message, kind) {
				notifications.push({ message: String(message), kind: kind ?? "info" });
			},
			setStatus() {},
			theme: { fg: (_color, text) => text },
			async confirm() {
				return true;
			},
			async input() {
				return undefined;
			},
			async select() {
				return undefined;
			},
			async editor() {
				return undefined;
			},
			async custom() {
				return undefined;
			},
		},
	};
	const call = async (event, payload = { type: event }) => {
		let result;
		for (const handler of handlers.get(event) ?? []) {
			const next = await handler(payload, ctx);
			if (next !== undefined) result = next;
		}
		return result;
	};
	return {
		controller,
		ctx,
		stored,
		events,
		setCalls,
		removeCalls,
		notifications,
		call,
		setStored(id, credential) {
			stored.set(id, clone(credential));
		},
	};
}

const errorMessage = (provider, text) => ({
	type: "message_end",
	message: {
		role: "assistant",
		provider,
		api: "openai-completions",
		stopReason: "error",
		errorMessage: text,
		content: [],
	},
});
const userMessageIn = () => ({
	sourceEntry: {
		id: "e-user",
		type: "message",
		message: { role: "user", content: [{ type: "text", text: "hello" }] },
	},
	messages: [{ role: "user" }],
});
const assistantErrorIn = (provider = "fireworks") => ({
	sourceEntry: {
		id: "e-error",
		type: "message",
		message: {
			role: "assistant",
			provider,
			stopReason: "error",
			errorMessage: "401 Unauthorized",
			content: [],
		},
	},
	messages: [{ role: "assistant", stopReason: "error" }],
});
const settleEvent = (contextEntries, canContinue = false, entries = []) => ({
	type: "agent_before_settle",
	entries,
	continue: false,
	outcome: "error",
	context: {
		contextEntries,
		contextMessages: [],
		llmMessages: [],
		pendingMessages: [],
		canContinue,
	},
});

const traceText = () => (existsSync(traceFile) ? readFileSync(traceFile, "utf8") : "");
const leakedMarkers = [];

try {
	// -----------------------------------------------------------------------
	// #1 OAuth identity values never leak into notifications, traces or names
	// -----------------------------------------------------------------------
	{
		const unknownRefresh = "UNKNOWN_REFRESH_SECRET_98765";
		leakedMarkers.push(unknownRefresh);
		setupScenario("w7-oauth-leak", {
			providers: [
				{
					name: "openai",
					identityPath: "refresh",
					accounts: [
						{ name: "A", credential: makeOAuth({ access: "opaque-a", refresh: "r-a", expires: 100 }) },
						{ name: "B", credential: makeOAuth({ access: "opaque-b", refresh: "r-b", expires: 200 }) },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			stored: { openai: makeOAuth({ access: "opaque-live", refresh: unknownRefresh, expires: 9_000_000_000_000 }) },
			activeProvider: "openai",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" });
		const all = JSON.stringify(mock.notifications);
		check(
			"#1 unknown identity warning never echoes the refresh token",
			mock.notifications.length > 0 && !all.includes(unknownRefresh) && /identity \(refresh\)/.test(all),
			all,
		);
		check(
			"#1 unknown identity trace never echoes the refresh token",
			!traceText().includes(unknownRefresh),
			"trace leaked marker",
		);

		const nameSecret = "ACCOUNT_NAME_SECRET_123456";
		leakedMarkers.push(nameSecret);
		mock.setStored("openai", makeOAuth({ access: "opaque-new", refresh: nameSecret, expires: 9_000_000_000_001 }));
		const added = await mock.controller.captureOAuthAccount(mock.ctx, "openai");
		check(
			"#1 generated OAuth account name never uses a sensitive identity field",
			added.ok === true && added.action === "added" && !added.name.includes(nameSecret) && /^account-\d+$/.test(added.name),
			JSON.stringify(added),
		);
	}

	// -----------------------------------------------------------------------
	// #2 drift attribution: shared clientId alone never attributes; refresh wins
	// -----------------------------------------------------------------------
	{
		const shared = "shared-client";
		const config = {
			providers: [
				{
					name: "openai",
					accounts: [
						{ name: "A", credential: makeOAuth({ access: "opaque-a", refresh: "r-a", expires: 100, clientId: shared }) },
						{ name: "B", credential: makeOAuth({ access: "opaque-b", refresh: "r-b", expires: 200, clientId: shared }) },
					],
				},
			],
		};
		const files = setupScenario("w7-drift-clientid", config);
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			stored: {
				openai: makeOAuth({ access: "opaque-b-new", refresh: "r-b", expires: 9_000_000_000_000, clientId: shared }),
			},
			activeProvider: "openai",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" });
		const saved = readConfig(files.configFile);
		check(
			"#2 shared clientId drift with exact refresh match writes the right account B, not A",
			saved.providers[0].accounts[0].credential.access === "opaque-a" &&
				saved.providers[0].accounts[1].credential.access === "opaque-b-new",
			JSON.stringify(saved.providers[0].accounts.map((a) => [a.name, a.credential.access])),
		);

		const files2 = setupScenario("w7-drift-unknown-clientid", config);
		const mock2 = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			stored: {
				openai: makeOAuth({ access: "opaque-x", refresh: "unmatched-refresh", expires: 9_000_000_000_000, clientId: shared }),
			},
			activeProvider: "openai",
		});
		await mock2.call("session_start", { type: "session_start", reason: "start" });
		const saved2 = readConfig(files2.configFile);
		check(
			"#2 shared clientId alone never overwrites any account on drift",
			saved2.providers[0].accounts[0].credential.access === "opaque-a" &&
				saved2.providers[0].accounts[1].credential.access === "opaque-b",
			JSON.stringify(saved2.providers[0].accounts.map((a) => [a.name, a.credential.access])),
		);
	}

	// -----------------------------------------------------------------------
	// #3 credential-bearing runtime exceptions are sanitized
	// -----------------------------------------------------------------------
	{
		const rawKey = "sk-secret-AAAA1111";
		leakedMarkers.push(rawKey);
		const files = setupScenario("w7-key-error", {
			providers: [{ name: "fireworks", keys: [{ name: "A", value: rawKey }] }],
		});
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			setRuntimeThrows: (_provider, key) =>
				new Error(`setRuntimeApiKey failed for ${key} at https://api.example/?key=${key}`),
			activeProvider: "fireworks",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" });
		const all = JSON.stringify(mock.notifications);
		check(
			"#3 failed key install notification never echoes the key or URL query",
			!all.includes(rawKey) && !all.includes("?key="),
			all,
		);
		check(
			"#3 failed key install trace never echoes the key",
			!traceText().includes(rawKey),
			"trace leaked key",
		);
		check(
			"#6 failed key install commits no active pointer",
			readState(files.stateFile)?.providers?.fireworks?.active === undefined &&
				mock.controller.getRuntimes().get("fireworks")?.currentIndex === -1,
			JSON.stringify({ state: readState(files.stateFile), rt: mock.controller.getRuntimes().get("fireworks")?.currentIndex }),
		);
		const attempts = mock.setCalls.length;
		await mock.call("before_agent_start", { type: "before_agent_start" });
		check(
			"#6 failed initial install is retried on a later activation pass",
			mock.setCalls.length === attempts + 1,
			String(mock.setCalls.length - attempts),
		);
	}

	{
		const access = "ACCESS_TOKEN_SECRET_1234";
		const refresh = "REFRESH_TOKEN_SECRET_5678";
		leakedMarkers.push(access, refresh);
		const files = setupScenario("w7-oauth-install-error", {
			providers: [
				{
					name: "openai",
					accounts: [
						{ name: "A", credential: makeOAuth({ access, refresh, expires: 9_000_000_000_000 }) },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			modifyThrows: () =>
				new Error(`cannot store ${access}/${refresh} via https://auth.example/cb?code=LEAK_CODE`),
			activeProvider: "openai",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" });
		const all = JSON.stringify(mock.notifications);
		check(
			"#3/#6 failed OAuth install is sanitized and leaves no active pointer",
			!all.includes(access) &&
				!all.includes(refresh) &&
				!all.includes("LEAK_CODE") &&
				!all.includes("?code=") &&
				readState(files.stateFile)?.providers?.openai?.active === undefined &&
				mock.controller.getRuntimes().get("openai")?.currentIndex === -1,
			all,
		);
		check(
			"#3 failed OAuth install trace never echoes credential values",
			!traceText().includes(access) && !traceText().includes(refresh),
			"trace leaked credential",
		);
	}

	// -----------------------------------------------------------------------
	// #6 OAuth install requires successful overlay clearance
	// -----------------------------------------------------------------------
	{
		const files = setupScenario("w7-overlay-fail", {
			providers: [
				{
					name: "openai",
					accounts: [
						{ name: "A", credential: makeOAuth({ access: "overlay-access", refresh: "overlay-refresh", expires: 9_000_000_000_000 }) },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			removeRuntimeThrows: () => new Error("remove failed for SECRET_TOKEN"),
			activeProvider: "openai",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" });
		check(
			"#6 failed API-key overlay clearance aborts OAuth installation",
			!mock.events.some((event) => event.type === "modify") &&
				mock.controller.getRuntimes().get("openai")?.currentIndex === -1 &&
				readState(files.stateFile)?.providers?.openai?.active === undefined &&
				mock.notifications.some((entry) => /cannot install OAuth credentials/.test(entry.message) && !/SECRET_TOKEN/.test(entry.message)),
			JSON.stringify({ events: mock.events, notifications: mock.notifications }),
		);

		setupScenario("w7-overlay-unavailable", {
			providers: [
				{
					name: "openai",
					accounts: [
						{ name: "A", credential: makeOAuth({ access: "no-overlay-access", refresh: "no-overlay-refresh", expires: 9_000_000_000_000 }) },
					],
				},
			],
		});
		const unavailable = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			omitRemoveRuntimeApiKey: true,
			activeProvider: "openai",
		});
		await unavailable.call("session_start", { type: "session_start", reason: "start" });
		check(
			"#6 unavailable overlay removal aborts OAuth installation with a sanitized error",
			!unavailable.events.some((event) => event.type === "modify") &&
				unavailable.controller.getRuntimes().get("openai")?.currentIndex === -1 &&
				unavailable.notifications.some((entry) => /cannot install OAuth credentials/.test(entry.message)),
			JSON.stringify(unavailable.notifications),
		);
	}

	// -----------------------------------------------------------------------
	// #7 exhausted pins refused; fingerprint clears stale exhaustion on restart
	// -----------------------------------------------------------------------
	{
		const secret = "sk-pin-exhausted-AAAA";
		leakedMarkers.push(secret);
		setupScenario(
			"w7-pin-exhausted",
			{
				providers: [
					{
						name: "fireworks",
						keys: [
							{ name: "A", value: secret },
							{ name: "B", value: "sk-pin-live-BBBB" },
						],
					},
				],
			},
			{
				state: {
					version: 1,
					providers: {
						fireworks: {
							active: "B",
							exhausted: { A: { at: 1, reason: "402 credits depleted", status: 402 } },
						},
					},
				},
			},
		);
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" });
		const setsBefore = mock.setCalls.length;
		const pinned = await mock.controller.pinEntry(mock.ctx, "fireworks", "A");
		check(
			"#7 manual pin refuses a persistently exhausted key with re-enable instructions",
			pinned.ok === false &&
				/keygate enable fireworks A/.test(pinned.error ?? "") &&
				mock.setCalls.length === setsBefore &&
				mock.controller.getRuntimes().get("fireworks")?.currentIndex === 1,
			JSON.stringify({ pinned, sets: mock.setCalls.slice(setsBefore) }),
		);
		const enabled = await mock.controller.enableExhausted(mock.ctx, "fireworks", "A");
		const pinnedAfter = await mock.controller.pinEntry(mock.ctx, "fireworks", "A");
		check(
			"#7 explicitly re-enabled exhausted key can then be pinned",
			enabled.ok === true && enabled.cleared === 1 && pinnedAfter.ok === true,
			JSON.stringify({ enabled, pinnedAfter }),
		);
	}

	{
		const oldKey = "sk-offline-old-1111";
		leakedMarkers.push(oldKey);
		const config = {
			providers: [
				{
					name: "fireworks",
					keys: [
						{ name: "A", value: oldKey },
						{ name: "B", value: "sk-offline-b-2222" },
					],
				},
			],
		};
		const files = setupScenario("w7-fingerprint", config);
		const first = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await first.call("session_start", { type: "session_start", reason: "start" });
		await first.call("before_provider_request", { type: "before_provider_request", payload: {} });
		await first.call("message_end", errorMessage("fireworks", "402 Payment Required"));
		const stateAfter = readState(files.stateFile);
		const record = stateAfter?.providers?.fireworks?.exhausted?.A;
		check(
			"#7 persistent exhaustion stores a non-secret SHA-256 fingerprint, never the key",
			record?.fingerprint === keyFingerprint(oldKey) &&
				/^[0-9a-f]{32}$/.test(record.fingerprint) &&
				!readFileSync(files.stateFile, "utf8").includes(oldKey),
			JSON.stringify(record),
		);

		// Restart with the exact same exhausted key: it must stay skipped.
		const sameRestart = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await sameRestart.call("session_start", { type: "session_start", reason: "start" });
		check(
			"#7 restart keeps an identical exhausted key skipped",
			sameRestart.controller.getRuntimes().get("fireworks")?.keys[0]?.exhausted !== undefined &&
				sameRestart.setCalls.at(-1)?.apiKey === "sk-offline-b-2222" &&
				!sameRestart.setCalls.some((callEntry) => callEntry.apiKey === oldKey),
			JSON.stringify(sameRestart.setCalls),
		);

		// Replace the key secret under the same name while Pi is stopped.
		const replaced = structuredClone(config);
		replaced.providers[0].keys[0].value = "sk-offline-new-3333";
		writeFileSync(files.configFile, JSON.stringify(replaced, null, 2));
		const afterReplace = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await afterReplace.call("session_start", { type: "session_start", reason: "start" });
		const stateAfterReplace = readState(files.stateFile);
		check(
			"#7 restart clears stale exhaustion when the key secret was replaced offline",
			afterReplace.controller.getRuntimes().get("fireworks")?.keys[0]?.exhausted === undefined &&
				stateAfterReplace?.providers?.fireworks?.exhausted?.A === undefined,
			JSON.stringify({ state: stateAfterReplace, keys: afterReplace.controller.getRuntimes().get("fireworks")?.keys.map((k) => ({ name: k.name, exhausted: k.exhausted })) }),
		);
	}

	// -----------------------------------------------------------------------
	// #10 continuation retry budget resets for a genuinely new user request
	// -----------------------------------------------------------------------
	{
		setupScenario("w7-retry-reset", {
			maxRetries: 1,
			providers: [
				{
					name: "fireworks",
					keys: [
						{ name: "A", value: "sk-retry-a-1111" },
						{ name: "B", value: "sk-retry-b-2222" },
						{ name: "C", value: "sk-retry-c-3333" },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" });
		await mock.call("before_provider_request", { type: "before_provider_request", payload: {} });
		await mock.call("message_end", errorMessage("fireworks", "401 Unauthorized"));
		const firstContinue = await mock.call(
			"agent_before_settle",
			settleEvent([userMessageIn(), assistantErrorIn()]),
		);
		check("#10 first turn gets its continuation", firstContinue?.continue === true, JSON.stringify(firstContinue));
		await mock.call("before_agent_start", { type: "before_agent_start" });
		await mock.call("before_provider_request", { type: "before_provider_request", payload: {} });
		await mock.call("message_end", errorMessage("fireworks", "401 Unauthorized"));
		const secondContinue = await mock.call(
			"agent_before_settle",
			settleEvent([userMessageIn(), assistantErrorIn()]),
		);
		check(
			"#10 a fresh user request resets the continuation budget instead of being starved",
			secondContinue?.continue === true,
			JSON.stringify(secondContinue),
		);
	}

	// -----------------------------------------------------------------------
	// #11 real controller reports authoritative bulk-write collisions
	// -----------------------------------------------------------------------
	{
		const files = setupScenario("w7-bulk-collision", {
			providers: [
				{
					name: "envpool",
					keys: [{ name: "key-1", value: "$UNRESOLVED_WAVE7_KEY" }],
				},
			],
		});
		const mock = makeMock({
			providers: { envpool: defaultProvider("envpool") },
			activeProvider: "envpool",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" });
		const result = await mock.controller.addKeysBulk(mock.ctx, "envpool", [
			{ name: "key-1", value: "sk-bulk-new-4444" },
		]);
		check(
			"#11 controller reports zero persisted keys and the skipped env-backed collision",
			result.ok === true &&
				result.added === 0 &&
				JSON.stringify(result.skipped) === JSON.stringify([{ name: "key-1", reason: "name" }]) &&
				readConfig(files.configFile).providers[0].keys[0].value === "$UNRESOLVED_WAVE7_KEY",
			JSON.stringify(result),
		);
	}

	// -----------------------------------------------------------------------
	// #12 lease inheritance: global changes recompute inheriting providers only
	// -----------------------------------------------------------------------
	{
		const files = setupScenario("w7-leases", {
			leases: true,
			providers: [
				{ name: "inherits", keys: [{ name: "A", value: "sk-lease-a-1111" }] },
				{ name: "off", leases: false, keys: [{ name: "B", value: "sk-lease-b-2222" }] },
				{ name: "on", leases: true, keys: [{ name: "C", value: "sk-lease-c-3333" }] },
			],
		});
		const mock = makeMock({
			providers: {
				inherits: defaultProvider("inherits"),
				off: defaultProvider("off"),
				on: defaultProvider("on"),
			},
			activeProvider: "inherits",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" });
		const runtimes = mock.controller.getRuntimes();
		check(
			"#12 initial effective leases resolve global default and explicit overrides",
			runtimes.get("inherits")?.leases === true &&
				runtimes.get("off")?.leases === false &&
				runtimes.get("on")?.leases === true,
			JSON.stringify([...runtimes].map(([id, rt]) => [id, rt.leases])),
		);
		const leasePath = (providerId, name) => join(leaseDir(), `${safeName(providerId)}.${safeName(name)}.lease`);
		const inheritsLease = leasePath("inherits", "A");
		const onLease = leasePath("on", "C");
		check(
			"#12 setup holds claims for inheriting and explicit-on runtimes only",
			readOwner(inheritsLease) === process.pid && readOwner(onLease) === process.pid && !existsSync(leasePath("off", "B")),
			JSON.stringify({ inherits: readOwner(inheritsLease), on: readOwner(onLease) }),
		);
		await mock.controller.setGlobalSetting(mock.ctx, { leases: false });
		check(
			"#12 changing global leases recomputes inheriting runtimes without clobbering explicit overrides",
			runtimes.get("inherits")?.leases === false &&
				runtimes.get("off")?.leases === false &&
				runtimes.get("on")?.leases === true,
			JSON.stringify([...runtimes].map(([id, rt]) => [id, rt.leases])),
		);
		check(
			"#12 disabling global leases immediately releases inherited claims but preserves explicit-on claims",
			!existsSync(inheritsLease) && runtimes.get("inherits")?.claimedName === undefined &&
				readOwner(onLease) === process.pid && runtimes.get("on")?.claimedName === "C",
			JSON.stringify({ inheritsExists: existsSync(inheritsLease), inheritedClaim: runtimes.get("inherits")?.claimedName, onOwner: readOwner(onLease), onClaim: runtimes.get("on")?.claimedName }),
		);
		const saved = readConfig(files.configFile);
		check(
			"#12 global leases change keeps explicit per-provider overrides in config",
			saved.leases === false &&
				saved.providers[0].leases === undefined &&
				saved.providers[1].leases === false &&
				saved.providers[2].leases === true,
			JSON.stringify(saved.providers.map((pool) => [pool.name, pool.leases])),
		);
		await mock.controller.setGlobalSetting(mock.ctx, { leases: true });
		check(
			"#12 toggling global leases back still honors explicit false override",
			runtimes.get("inherits")?.leases === true &&
				runtimes.get("off")?.leases === false &&
				runtimes.get("on")?.leases === true,
			JSON.stringify([...runtimes].map(([id, rt]) => [id, rt.leases])),
		);
		await mock.call("session_shutdown", { type: "session_shutdown" });
	}

	// -----------------------------------------------------------------------
	// Cross-cutting trace/notification invariants
	// -----------------------------------------------------------------------
	{
		const trace = traceText();
		const leaked = leakedMarkers.filter((marker) => trace.includes(marker));
		check("#1/#3 trace log contains zero raw secret markers", leaked.length === 0, leaked.join(","));
	}
} finally {
	if (savedEnv.config === undefined) delete process.env.PI_KEYGATE_CONFIG;
	else process.env.PI_KEYGATE_CONFIG = savedEnv.config;
	if (savedEnv.state === undefined) delete process.env.PI_KEYGATE_STATE;
	else process.env.PI_KEYGATE_STATE = savedEnv.state;
	if (savedEnv.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedEnv.agent;
	delete process.env.PI_KEYGATE_TRACE;
	rmSync(baseDir, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} regression checks pass`);
if (failures > 0) process.exit(1);
