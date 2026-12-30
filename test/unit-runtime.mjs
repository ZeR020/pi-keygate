#!/usr/bin/env node
// Focused runtime wiring tests for Task 6 (index.ts).
// Run: node test/unit-runtime.mjs

import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const baseDir = mkdtempSync(join(tmpdir(), "keygate-runtime-"));
const traceFile = join(baseDir, "trace.log");
process.env.PI_KEYGATE_TRACE = traceFile;

const mod = await import("../src/index.ts");
const { createKeyGateController, resolveProviderId, sameCredential, listAllRegisteredProviders } = mod;
const { keyFingerprint } = await import("../src/state.ts");
let checks = 0;
let failures = 0;
const check = (label, ok, detail) => {
	checks += 1;
	if (ok) {
		console.log(`PASS  ${label}`);
	} else {
		failures += 1;
		console.log(`FAIL  ${label}${detail !== undefined ? `  (${detail})` : ""}`);
	}
};
const clone = (value) => (value === undefined ? undefined : structuredClone(value));
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const savedEnv = {
	config: process.env.PI_KEYGATE_CONFIG,
	state: process.env.PI_KEYGATE_STATE,
	agent: process.env.PI_CODING_AGENT_DIR,
};
const restoreEnv = () => {
	for (const [key, value] of [
		["PI_KEYGATE_CONFIG", savedEnv.config],
		["PI_KEYGATE_STATE", savedEnv.state],
		["PI_CODING_AGENT_DIR", savedEnv.agent],
	]) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
};

let scenarioCounter = 0;
const scenario = (name, config, opts = {}) => {
	scenarioCounter += 1;
	const dir = mkdtempSync(join(baseDir, `${String(scenarioCounter).padStart(2, "0")}-${name}-`));
	const configFile = join(dir, "pi-keygate.json");
	const stateFile = join(dir, "pi-keygate-state.json");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(configFile, JSON.stringify(config, null, 2));
	if (opts.state !== undefined) writeFileSync(stateFile, JSON.stringify(opts.state, null, 2));
	process.env.PI_KEYGATE_CONFIG = configFile;
	process.env.PI_KEYGATE_STATE = stateFile;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	return { dir, configFile, stateFile, agentDir };
};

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
	const storeCalls = { reads: 0, modifies: 0 };
	const stored = new Map();
	for (const [id, credential] of Object.entries(opts.stored ?? {})) {
		stored.set(id, clone(credential));
	}
	const providers = new Map();
	for (const [id, value] of Object.entries(opts.providers ?? {})) {
		providers.set(id, value ?? defaultProvider(id));
	}
	const statuses = new Map(Object.entries(opts.statuses ?? {}));
	// pi's runtime overlay lives beside the stored credentials (see RuntimeCredentials).
	const overlay = new Map();
	const runtime = {
		async setRuntimeApiKey(providerId, apiKey) {
			events.push({ type: "set", providerId, apiKey });
			overlay.set(providerId, apiKey);
			setCalls.push({ providerId, apiKey });
		},
		async removeRuntimeApiKey(providerId) {
			events.push({ type: "remove", providerId });
			overlay.delete(providerId);
			removeCalls.push(providerId);
		},
		credentials: {
			hasRuntimeApiKey(providerId) {
				return overlay.has(providerId);
			},
			async read(providerId) {
				events.push({ type: "read", providerId });
				storeCalls.reads += 1;
				// RuntimeCredentials.read answers with the OVERRIDE while one is installed.
				const override = overlay.get(providerId);
				return override !== undefined ? { type: "api_key", key: override } : clone(stored.get(providerId));
			},
			async modify(providerId, fn) {
				events.push({ type: "modify", providerId });
				storeCalls.modifies += 1;
				// A hook that stands in for "another window changed pi's credential" just before the write.
				if (opts.beforeModify) opts.beforeModify(providerId);
				const current = clone(stored.get(providerId));
				const next = await fn(current);
				if (next !== undefined) {
					stored.set(providerId, clone(next));
					// A hook that stands in for a credential replacement immediately after the write.
					if (opts.afterModify) opts.afterModify(providerId);
				}
				events.push({ type: "modified", providerId });
				return clone(next);
			},
		},
	};
	const registry = {
		runtime,
		getProvider(providerId) {
			if (opts.getProvider) return opts.getProvider(providerId);
			return providers.get(providerId);
		},
		getRegisteredProviderIds() {
			if (opts.throwRegistered) throw new Error("getRegisteredProviderIds should not be called");
			return opts.registeredIds ?? [...providers.keys()];
		},
		getAll() {
			if (opts.throwGetAll) throw new Error("getAll should not be called");
			return opts.allModels ?? [...providers.keys()].map((provider) => ({ provider, id: "m1" }));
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
	const statusesWritten = [];
	const ctx = {
		cwd: opts.cwd ?? baseDir,
		model: opts.model ?? { provider: opts.activeProvider ?? "fireworks", id: "m1" },
		modelRegistry: registry,
		ui: {
			notify(message, kind) {
				notifications.push({ message: String(message), kind: kind ?? "info" });
			},
			setStatus(key, text) {
				statusesWritten.push([key, text]);
			},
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
	const call = async (event, payload, overrideCtx = ctx) => {
		const list = handlers.get(event) ?? [];
		let result;
		for (const handler of list) {
			const next = await handler(payload, overrideCtx);
			if (next !== undefined) result = next;
		}
		return result;
	};
	return {
		controller,
		ctx,
		registry,
		stored,
		events,
		setCalls,
		removeCalls,
		storeCalls,
		notifications,
		statusesWritten,
		call,
		setStored(providerId, credential) {
			stored.set(providerId, clone(credential));
		},
	};
}

const readConfig = (file) => JSON.parse(readFileSync(file, "utf8"));
const readState = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
const requestCtxFor = (mock, provider) =>
	provider === undefined ? mock.ctx : { ...mock.ctx, model: { ...(mock.ctx.model ?? {}), provider } };
const sendRequest = (mock, provider) =>
	mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, requestCtxFor(mock, provider));
const errorMessage = (provider, text, extra = {}) => ({
	type: "message_end",
	message: {
		role: "assistant",
		provider,
		api: "openai-completions",
		stopReason: "error",
		errorMessage: text,
		content: [],
		...extra,
	},
});
const successMessage = (provider) => ({
	type: "message_end",
	message: {
		role: "assistant",
		provider,
		api: "openai-completions",
		stopReason: "stop",
		content: [{ type: "text", text: "ok" }],
	},
});
const userMessageIn = (id = "e-user") => ({
	sourceEntry: {
		id,
		type: "message",
		message: { role: "user", content: [{ type: "text", text: "hello" }] },
	},
	messages: [{ role: "user" }],
});
const assistantErrorIn = (id = "e-error", provider = "fireworks") => ({
	sourceEntry: {
		id,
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

try {
	// -----------------------------------------------------------------------
	// 1. Review Focus #3 + session_start reconciliation order
	// -----------------------------------------------------------------------
	{
		const files = scenario("oauth-reconcile", {
			providers: [
				{
					name: "openai",
					accounts: [
						{
							name: "acct-a",
							credential: makeOAuth({
								access: "old-access",
								refresh: "old-refresh",
								expires: 1_000,
								clientId: "issued-client",
								scopes: ["openid"],
							}),
						},
					],
				},
			],
		});
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			activeProvider: "openai",
			stored: {
				openai: makeOAuth({
					access: "live-access",
					refresh: "live-refresh",
					expires: 9_000_000_000_000,
					clientId: "issued-client",
					scopes: ["openid", "chatgpt.tokens.use.direct"],
				}),
			},
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);

		const firstRead = mock.events.findIndex((event) => event.type === "read");
		const firstRemove = mock.events.findIndex((event) => event.type === "remove");
		check("session_start: reconcile reads pi store without redundant overlay removal", firstRead >= 0 && (firstRemove < 0 || firstRemove > firstRead), JSON.stringify(mock.events.slice(0, 6)));
		check("session_start: preserves an unmatched newer opaque OAuth login without installing over it", mock.storeCalls.modifies === 0 && firstRead >= 0, `modifies=${mock.storeCalls.modifies}`);
		const installed = mock.stored.get("openai");
		check("session_start: unmatched live credential remains byte-for-byte installed", installed?.access === "live-access" && installed?.refresh === "live-refresh" && installed?.expires === 9_000_000_000_000 && installed?.clientId === "issued-client" && deepEqual(installed?.scopes, ["openid", "chatgpt.tokens.use.direct"]), JSON.stringify(installed));
		const config = readConfig(files.configFile);
		const account = config.providers[0].accounts[0];
		check("session_start: unmatched live login is not written back to account A", account.credential.access === "old-access" && account.credential.refresh === "old-refresh" && account.credential.expires === 1_000 && deepEqual(account.credential.scopes, ["openid"]), JSON.stringify(account.credential));
		const runtime = mock.controller.getRuntimes().get("openai");
		check("session_start: preserved unmatched login leaves the pool inactive", runtime?.currentIndex === -1 && runtime?.injecting === false, JSON.stringify({ currentIndex: runtime?.currentIndex, injecting: runtime?.injecting }));
		check("session_start: unmatched-login warning contains no raw live credential", mock.notifications.some((entry) => entry.kind === "warning" && /no pool account matches/.test(entry.message)) && !JSON.stringify(mock.notifications).includes("live-refresh"), JSON.stringify(mock.notifications));

		mock.setStored("openai", makeOAuth({ access: "live-matched-a", refresh: "old-refresh", expires: 9_000_000_000_005, clientId: "issued-client", scopes: ["openid"] }));
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		const resolved = readConfig(files.configFile).providers[0].accounts[0];
		check(
			"session_start: preservation clears once the live login is unambiguously attributed (adopted, never rewritten)",
			mock.storeCalls.modifies === 0 &&
				runtime?.currentIndex === 0 &&
				runtime?.injecting === false &&
				resolved.credential.access === "live-matched-a" &&
				mock.stored.get("openai")?.access === "live-matched-a",
			JSON.stringify({ modifies: mock.storeCalls.modifies, currentIndex: runtime?.currentIndex, injecting: runtime?.injecting, access: resolved.credential.access }),
		);
	}

	// An older unmatched credential is stale, not a newer login to preserve.
	{
		scenario("oauth-older-unmatched", {
			providers: [{
				name: "openai",
				accounts: [{ name: "A", credential: makeOAuth({ access: "opaque-a", refresh: "r-a", expires: 9_000_000_000_000 }) }],
			}],
		});
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			stored: { openai: makeOAuth({ access: "stale-live", refresh: "r-unmatched", expires: 1_000 }) },
			activeProvider: "openai",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const runtime = mock.controller.getRuntimes().get("openai");
		check(
			"session_start: older unmatched OAuth credentials do not block pool activation",
			mock.storeCalls.modifies === 1 && mock.stored.get("openai")?.access === "opaque-a" && runtime?.currentIndex === 0,
			JSON.stringify({ modifies: mock.storeCalls.modifies, stored: mock.stored.get("openai"), currentIndex: runtime?.currentIndex }),
		);
	}

	// Wave 8 #1: shutdown attributes a live OAuth credential before any active-slot fallback.
	{
		const files = scenario("oauth-shutdown-attribution", {
			providers: [{
				name: "openai",
				accounts: [
					{ name: "A", credential: makeOAuth({ access: "opaque-a", refresh: "r-a", expires: 9_000_000_000_000 }) },
					{ name: "B", credential: makeOAuth({ access: "opaque-b", refresh: "r-b", expires: 9_000_000_000_500 }) },
				],
			}],
		});
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			stored: { openai: makeOAuth({ access: "opaque-a", refresh: "r-a", expires: 9_000_000_000_000 }) },
			activeProvider: "openai",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		mock.setStored("openai", makeOAuth({ access: "opaque-b-live", refresh: "r-b", expires: 9_000_000_000_002 }));
		await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
		const accounts = readConfig(files.configFile).providers[0].accounts;
		check(
			"session_shutdown: live B credential never overwrites active account A and is captured into B",
			accounts[0].credential.access === "opaque-a" && accounts[0].credential.refresh === "r-a" &&
				accounts[1].credential.access === "opaque-b-live" && accounts[1].credential.refresh === "r-b",
			JSON.stringify(accounts.map((account) => [account.name, account.credential.access, account.credential.refresh])),
		);
		check("session_shutdown: B-vs-A attribution emits no raw refresh credential", !JSON.stringify(mock.notifications).includes("r-b"), JSON.stringify(mock.notifications));
	}

	// Ambiguous opaque shutdown drift is preserved rather than assigned to the active slot.
	{
		const files = scenario("oauth-shutdown-ambiguous", {
			providers: [{
				name: "openai",
				identityPath: "clientId",
				accounts: [
					{ name: "A", credential: makeOAuth({ access: "opaque-a", refresh: "r-a", clientId: "shared-client" }) },
					{ name: "B", credential: makeOAuth({ access: "opaque-b", refresh: "r-b", clientId: "shared-client" }) },
				],
			}],
		});
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			stored: { openai: makeOAuth({ access: "opaque-a", refresh: "r-a", clientId: "shared-client" }) },
			activeProvider: "openai",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		mock.setStored("openai", makeOAuth({ access: "opaque-live-unknown", refresh: "r-unknown", clientId: "shared-client", expires: 9_000_000_000_002 }));
		await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
		const accounts = readConfig(files.configFile).providers[0].accounts;
		check(
			"session_shutdown: ambiguous live credential leaves both configured accounts untouched",
			accounts[0].credential.access === "opaque-a" && accounts[0].credential.refresh === "r-a" &&
				accounts[1].credential.access === "opaque-b" && accounts[1].credential.refresh === "r-b" &&
				mock.stored.get("openai")?.refresh === "r-unknown",
			JSON.stringify(accounts.map((account) => [account.name, account.credential.access])),
		);
		check("session_shutdown: ambiguity warning emits no raw unknown refresh credential", mock.notifications.some((entry) => /ambiguous/.test(entry.message)) && !JSON.stringify(mock.notifications).includes("r-unknown"), JSON.stringify(mock.notifications));
	}

	// Wave 9 #1: an unmatched opaque login must not use the active-slot fallback when ownership is unproven.
	{
		const files = scenario("oauth-shutdown-unmatched-opaque", {
			providers: [{
				name: "openai",
				accounts: [
					{ name: "A", credential: makeOAuth({ access: "opaque-a", refresh: "r-a" }) },
					{ name: "B", credential: makeOAuth({ access: "opaque-b", refresh: "r-b" }) },
				],
			}],
		});
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			stored: { openai: makeOAuth({ access: "opaque-a", refresh: "r-a" }) },
			activeProvider: "openai",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const unownedRuntime = mock.controller.getRuntimes().get("openai");
		if (unownedRuntime?.installed) unownedRuntime.installed.owned = false;
		mock.setStored("openai", makeOAuth({ access: "opaque-unmatched-live", refresh: "r-unmatched", expires: 9_000_000_000_002 }));
		await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
		const accounts = readConfig(files.configFile).providers[0].accounts;
		check(
			"session_shutdown: unmatched opaque login leaves active A and every other account untouched",
			accounts[0].credential.access === "opaque-a" && accounts[0].credential.refresh === "r-a" &&
				accounts[1].credential.access === "opaque-b" && accounts[1].credential.refresh === "r-b" &&
				mock.stored.get("openai")?.refresh === "r-unmatched",
			JSON.stringify(accounts.map((account) => [account.name, account.credential.access, account.credential.refresh])),
		);
		check(
			"session_shutdown: unmatched opaque skip warns without exposing credentials",
			mock.notifications.some((entry) => entry.kind === "warning" && /not saving|unmatched|no attributable|no pool account matches/.test(entry.message)) &&
				!JSON.stringify(mock.notifications).includes("r-unmatched") && !JSON.stringify(mock.notifications).includes("opaque-unmatched-live"),
			JSON.stringify(mock.notifications),
		);
	}

	// -----------------------------------------------------------------------
	// 2. identityPath precedence in captureDrift and captureAccount
	// -----------------------------------------------------------------------
	{
		const sharedCredential = (access, refresh, expires) =>
			makeOAuth({ access, refresh, expires, clientId: "shared-client", scopes: ["s"] });
		const config = {
			providers: [
				{
					name: "dual",
					identityPath: "refresh",
					accounts: [
						{ name: "A", credential: sharedCredential("acct-a", "r-a", 100) },
						{ name: "B", credential: sharedCredential("acct-b", "r-b", 200) },
					],
				},
			],
		};
		const files = scenario("identity-path-drift", config);
		const liveB = makeOAuth({ access: "live-b", refresh: "r-b", expires: 9_000_000_000_000, clientId: "shared-client", scopes: ["live"] });
		const mock = makeMock({
			providers: { dual: defaultProvider("dual", { apiKey: {}, oauth: {} }) },
			stored: { dual: liveB },
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const saved = readConfig(files.configFile);
		check(
			"captureDrift: explicit identityPath routes live credential to refresh-matched slot B, not auto-detected A",
			saved.providers[0].accounts[1].credential.access === "live-b" &&
				saved.providers[0].accounts[0].credential.access === "acct-a",
			JSON.stringify(saved.providers[0].accounts.map((a) => [a.name, a.credential.access])),
		);
		const runtime = mock.controller.getRuntimes().get("dual");
		check(
			"captureDrift: updated pre-install slot is what activate installs",
			runtime?.keys[1]?.credential?.access === "live-b",
			JSON.stringify(runtime?.keys.map((k) => k.credential?.access)),
		);
	}
	{
		const sharedCredential = (access, refresh, expires) =>
			makeOAuth({ access, refresh, expires, clientId: "shared-client", scopes: ["s"] });
		const files = scenario("identity-path-capture", {
			providers: [
				{
					name: "dual",
					identityPath: "refresh",
					accounts: [
						{ name: "A", credential: sharedCredential("acct-a", "r-a", 9_000_000_000_000) },
						{ name: "B", credential: sharedCredential("acct-b", "r-b", 9_000_000_000_000) },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { dual: defaultProvider("dual", { apiKey: {}, oauth: {} }) },
			stored: { dual: sharedCredential("acct-a", "r-a", 9_000_000_000_000) },
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		// Pi now holds B's login, but its auto identity (shared clientId) collides with A.
		// The explicit identityPath (refresh) is the only way to attribute it to B.
		mock.setStored(
			"dual",
			makeOAuth({
				access: "live-b2",
				refresh: "r-b",
				expires: 9_000_000_000_001,
				clientId: "shared-client",
				scopes: ["s"],
			}),
		);
		const result = await mock.controller.pinEntry(mock.ctx, "dual", "B");
		check("captureAccount: pinEntry to B succeeds", result.ok === true, JSON.stringify(result));
		const saved = readConfig(files.configFile);
		check(
			"captureAccount: explicit identityPath attributes live refresh r-b to B, not auto-detected A",
			saved.providers[0].accounts[1].credential.access === "live-b2" &&
				saved.providers[0].accounts[0].credential.access === "acct-a",
			JSON.stringify(saved.providers[0].accounts.map((a) => [a.name, a.credential.access])),
		);
	}

	// -----------------------------------------------------------------------
	// 3. reloadAll OAuth credential comparison (sameCredential)
	// -----------------------------------------------------------------------
	{
		const credential1 = makeOAuth({ access: "acc-1", refresh: "ref-1", expires: 9_000_000_000_000, clientId: "c1", scopes: ["s"] });
		const files = scenario("reload-oauth", {
			providers: [{ name: "openai", accounts: [{ name: "A", credential: credential1 }] }],
		});
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			stored: { openai: credential1 },
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		await sendRequest(mock, "openai");
		await mock.call("message_end", errorMessage("openai", "401 Unauthorized"), mock.ctx);
		let runtime = mock.controller.getRuntimes().get("openai");
		check("reloadAll setup: failure marks OAuth account cooldown/failures", runtime?.keys[0]?.failures === 1 && runtime?.keys[0]?.cooldownUntil > 0, JSON.stringify({ failures: runtime?.keys[0]?.failures, cooldown: runtime?.keys[0]?.cooldownUntil }));

		await mock.controller.reloadAll(mock.ctx);
		runtime = mock.controller.getRuntimes().get("openai");
		check("reloadAll: unchanged OAuth credential carries learned failure/cooldown", runtime?.keys[0]?.failures === 1 && runtime?.keys[0]?.cooldownUntil > 0, JSON.stringify({ failures: runtime?.keys[0]?.failures, cooldown: runtime?.keys[0]?.cooldownUntil }));

		const credential2 = makeOAuth({ access: "acc-2", refresh: "ref-2", expires: 9_000_000_000_001, clientId: "c1", scopes: ["s"] });
		writeFileSync(
			files.configFile,
			JSON.stringify({ providers: [{ name: "openai", accounts: [{ name: "A", credential: credential2 }] }] }, null, 2),
		);
		await mock.controller.reloadAll(mock.ctx);
		runtime = mock.controller.getRuntimes().get("openai");
		check(
			"reloadAll: changed OAuth credential drops stale failures/cooldown (sameCredential, not value)",
			runtime?.keys[0]?.failures === 0 &&
				runtime?.keys[0]?.cooldownUntil === 0 &&
				runtime?.keys[0]?.lastStatus === "untried",
			JSON.stringify({ failures: runtime?.keys[0]?.failures, cooldown: runtime?.keys[0]?.cooldownUntil, status: runtime?.keys[0]?.lastStatus }),
		);
		check("reloadAll: new OAuth credential installed", mock.stored.get("openai")?.access === "acc-2", String(mock.stored.get("openai")?.access));
		check("sameCredential helper compares secrets+expiry", sameCredential(credential1, credential2) === false && sameCredential(credential1, { ...credential1 }) === true);
	}

	// -----------------------------------------------------------------------
	// 4. resetAll paused flag, preserve exhausted state, no silent reactivation
	// -----------------------------------------------------------------------
	{
		const files = scenario(
			"reset-paused",
			{
				providers: [
					{
						name: "fireworks",
						keys: [
							{ name: "A", value: "sk-aaaaaaaa" },
							{ name: "B", value: "sk-bbbbbbbb" },
						],
					},
				],
			},
			{
				state: {
					version: 1,
					providers: { fireworks: { exhausted: { A: { at: 123, reason: "402 credits depleted", status: 402 } } } },
				},
			},
		);
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		let runtime = mock.controller.getRuntimes().get("fireworks");
		check("reset setup: exhausted A skipped, active B installed", runtime?.currentIndex === 1 && mock.setCalls.at(-1)?.apiKey === "sk-bbbbbbbb", JSON.stringify({ currentIndex: runtime?.currentIndex, last: mock.setCalls.at(-1) }));

		const configBefore = readFileSync(files.configFile, "utf8");
		await mock.controller.resetAll(mock.ctx);
		check("resetAll: controller reports paused", mock.controller.isPaused() === true);
		check("resetAll: clears runtime overlay", mock.removeCalls.includes("fireworks"));
		runtime = mock.controller.getRuntimes().get("fireworks");
		check("resetAll: runtime currentIndex reset and unpinned", runtime?.currentIndex === -1 && runtime?.pinned === false, JSON.stringify({ currentIndex: runtime?.currentIndex, pinned: runtime?.pinned }));
		const stateAfterReset = readState(files.stateFile);
		check(
			"resetAll: clearAllActive removes active but preserves exhausted state",
			stateAfterReset?.providers?.fireworks?.active === undefined &&
				stateAfterReset?.providers?.fireworks?.exhausted?.A?.reason === "402 credits depleted",
			JSON.stringify(stateAfterReset),
		);
		const setsAfterReset = mock.setCalls.length;
		await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
		await mock.call("agent_before_settle", settleEvent([userMessageIn(), assistantErrorIn()]), mock.ctx);
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		check("paused: message_end/before_agent_start do not reinstall overlay", mock.setCalls.length === setsAfterReset, JSON.stringify(mock.setCalls.slice(setsAfterReset)));
		check("paused: error does not mutate runtime failure counts", runtime?.keys[1]?.failures === 0, String(runtime?.keys[1]?.failures));
		check("paused: config file untouched", readFileSync(files.configFile, "utf8") === configBefore);

		await mock.controller.reloadAll(mock.ctx, { resume: true });
		check("reloadAll: an explicit reload unpauses routing", mock.controller.isPaused() === false);
		check("reloadAll: reactivates available key B, still skipping exhausted A", mock.setCalls.at(-1)?.apiKey === "sk-bbbbbbbb", JSON.stringify(mock.setCalls.at(-1)));
		const stateAfterReload = readState(files.stateFile);
		check(
			"reloadAll: exhausted state still preserved after unpause",
			stateAfterReload?.providers?.fireworks?.exhausted?.A?.reason === "402 credits depleted" &&
				stateAfterReload?.providers?.fireworks?.active === "B",
			JSON.stringify(stateAfterReload),
		);
	}

	// -----------------------------------------------------------------------
	// 5. Review Focus #4: wrap-around and all-exhausted behavior
	// -----------------------------------------------------------------------
	{
		const files = scenario("wrap-around", {
			providers: [
				{
					name: "fireworks",
					keys: [
						{ name: "A", value: "sk-aaaaaaaa" },
						{ name: "B", value: "sk-bbbbbbbb" },
						{ name: "C", value: "sk-cccccccc" },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const pinned = await mock.controller.pinEntry(mock.ctx, "fireworks", "C");
		check("wrap-around setup: pinned C", pinned.ok === true && mock.setCalls.at(-1)?.apiKey === "sk-cccccccc", JSON.stringify(pinned));
		const configSnapshot = readFileSync(files.configFile, "utf8");
		await sendRequest(mock, "fireworks");
		await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
		check(
			"wrap-around: failing last entry C wraps to index 0 (A), skipping index 1 (B)",
			mock.setCalls.at(-1)?.apiKey === "sk-aaaaaaaa",
			JSON.stringify(mock.setCalls.slice(-3)),
		);
		const runtime = mock.controller.getRuntimes().get("fireworks");
		check("wrap-around: active pointer moved to A", runtime?.currentIndex === 0 && readState(files.stateFile)?.providers?.fireworks?.active === "A", JSON.stringify({ idx: runtime?.currentIndex, state: readState(files.stateFile) }));
		check("wrap-around: failing C persisted exhausted in state", readState(files.stateFile)?.providers?.fireworks?.exhausted?.C?.status === 402, JSON.stringify(readState(files.stateFile)));
		check("wrap-around: swap/exhaustion never rewrites pi-keygate.json", readFileSync(files.configFile, "utf8") === configSnapshot);
	}
	{
		const files = scenario("all-exhausted", {
			providers: [
				{
					name: "fireworks",
					keys: [
						{ name: "A", value: "sk-aaaaaaaa" },
						{ name: "B", value: "sk-bbbbbbbb" },
						{ name: "C", value: "sk-cccccccc" },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		const configSnapshot = readFileSync(files.configFile, "utf8");
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		await sendRequest(mock, "fireworks");
		await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
		await sendRequest(mock, "fireworks");
		await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
		await sendRequest(mock, "fireworks");
		await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
		const runtime = mock.controller.getRuntimes().get("fireworks");
		check(
			"all-exhausted: each failure rotates once then stops (A -> B -> C)",
			deepEqual(mock.setCalls.map((c) => c.apiKey), ["sk-aaaaaaaa", "sk-bbbbbbbb", "sk-cccccccc"]),
			JSON.stringify(mock.setCalls),
		);
		check("all-exhausted: clears runtime overlay when no key remains", mock.removeCalls.includes("fireworks"), JSON.stringify(mock.removeCalls));
		check("all-exhausted: never selects an exhausted key as fallback", mock.setCalls.length === 3, JSON.stringify(mock.setCalls));
		check("all-exhausted: no pending continuation", runtime?.pendingContinue === false);
		const settle = await mock.call("agent_before_settle", settleEvent([userMessageIn(), assistantErrorIn()]), mock.ctx);
		check("all-exhausted: agent_before_settle does not continue", settle === undefined, JSON.stringify(settle));
		const state = readState(files.stateFile);
		check(
			"all-exhausted: all three keys persisted exhausted",
			["A", "B", "C"].every((name) => state?.providers?.fireworks?.exhausted?.[name]?.status === 402),
			JSON.stringify(state),
		);
		check("all-exhausted: exhaustion/rotation never rewrites pi-keygate.json", readFileSync(files.configFile, "utf8") === configSnapshot);
		check("all-exhausted: exhaustion notification emitted", mock.notifications.some((n) => n.kind === "error" && n.message.includes("exhausted")), JSON.stringify(mock.notifications));

		const enabledOne = await mock.controller.enableExhausted(mock.ctx, "fireworks", "A");
		check("enableExhausted: clears single key and installs it", enabledOne.ok === true && enabledOne.cleared === 1 && mock.setCalls.at(-1)?.apiKey === "sk-aaaaaaaa", JSON.stringify({ enabledOne, last: mock.setCalls.at(-1) }));
		const stateAfterOne = readState(files.stateFile);
		check(
			"enableExhausted: only A cleared, B/C exhausted remain",
			stateAfterOne?.providers?.fireworks?.exhausted?.A === undefined &&
				stateAfterOne?.providers?.fireworks?.exhausted?.B !== undefined &&
				stateAfterOne?.providers?.fireworks?.exhausted?.C !== undefined,
			JSON.stringify(stateAfterOne),
		);
		const enabledAll = await mock.controller.enableExhausted(mock.ctx, "fireworks");
		check("enableExhausted: clears all exhausted keys", enabledAll.ok === true && enabledAll.cleared === 2, JSON.stringify(enabledAll));
		const stateAfterAll = readState(files.stateFile);
		check("enableExhausted: exhausted map removed when all cleared", stateAfterAll?.providers?.fireworks?.exhausted === undefined, JSON.stringify(stateAfterAll));
	}

	// Wave 9 #7: suppressed rotations do not even read statistics for their payload.
	{
		const runRotation = async (name, notifications, text, providerExtra = {}) => {
			scenario(`notification-stats-${name}`, {
				notifications,
				leases: false,
				providers: [{
					name: "fireworks",
					...providerExtra,
					keys: [
						{ name: "A", value: "sk-aaaaaaaa" },
						{ name: "B", value: "sk-bbbbbbbb" },
						{ name: "C", value: "sk-cccccccc" },
					],
				}],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			if (!runtime) throw new Error("missing fireworks runtime");
			let armed = false;
			const reads = { failures: 0, exhausted: 0 };
			for (const key of runtime.keys) {
				for (const property of ["failures", "exhausted"]) {
					let value = key[property];
					Object.defineProperty(key, property, {
						configurable: true,
						enumerable: true,
						get() {
							if (armed) reads[property] += 1;
							return value;
						},
						set(next) { value = next; },
					});
				}
			}
			const originalSet = mock.registry.runtime.setRuntimeApiKey.bind(mock.registry.runtime);
			mock.registry.runtime.setRuntimeApiKey = async (...args) => {
				await originalSet(...args);
				armed = true;
			};
			await sendRequest(mock, "fireworks");
			await mock.call("message_end", errorMessage("fireworks", text), mock.ctx);
			return { mock, reads };
		};

		const silent = await runRotation("silent", "silent", "401 Unauthorized");
		check(
			"notifications silent: failover rotates without computing suppressed stats or payload notification",
			silent.mock.setCalls.at(-1)?.apiKey === "sk-bbbbbbbb" && silent.reads.failures === 0 && silent.reads.exhausted === 0 &&
				!silent.mock.notifications.some((entry) => entry.message.includes("fireworks A → B")),
			JSON.stringify({ reads: silent.reads, calls: silent.mock.setCalls, notifications: silent.mock.notifications }),
		);
		const quiet = await runRotation("quiet", "quiet", "429 Too Many Requests", { triggers: { rateLimit: true } });
		check(
			"notifications quiet: suppressed rate-limit failover skips stats while still rotating",
			quiet.mock.setCalls.at(-1)?.apiKey === "sk-bbbbbbbb" && quiet.reads.failures === 0 && quiet.reads.exhausted === 0 &&
				!quiet.mock.notifications.some((entry) => entry.message.includes("fireworks A → B")),
			JSON.stringify({ reads: quiet.reads, calls: quiet.mock.setCalls, notifications: quiet.mock.notifications }),
		);
		const enabled = await runRotation("all", "all", "401 Unauthorized");
		check(
			"notifications all: enabled failover still computes stats and emits the existing payload",
			enabled.mock.setCalls.at(-1)?.apiKey === "sk-bbbbbbbb" && enabled.reads.failures > 0 && enabled.reads.exhausted > 0 &&
				enabled.mock.notifications.some((entry) => entry.message.includes("fireworks A → B (unauthorized, 2 left)")),
			JSON.stringify({ reads: enabled.reads, notifications: enabled.mock.notifications }),
		);
	}

	// Wave 10 #1: a later non-rotating failure cancels an earlier rotation's continuation.
	{
		const runStaleContinuation = async (name, secondError) => {
			scenario(`stale-continuation-${name}`, {
				leases: false,
				providers: [{
					name: "neuralwatt",
					keys: [
						{ name: "A", value: "sk-aaaaaaaa" },
						{ name: "B", value: "sk-bbbbbbbb" },
					],
				}],
			});
			const mock = makeMock({ providers: { neuralwatt: defaultProvider("neuralwatt") }, activeProvider: "neuralwatt" });
			await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
			await sendRequest(mock, "neuralwatt");
			await mock.call("message_end", errorMessage("neuralwatt", "401 Unauthorized"), mock.ctx);
			const runtime = mock.controller.getRuntimes().get("neuralwatt");
			const rotations = mock.setCalls.length;
			await sendRequest(mock, "neuralwatt");
			await mock.call("message_end", errorMessage("neuralwatt", secondError), mock.ctx);
			const settle = await mock.call(
				"agent_before_settle",
				settleEvent([userMessageIn(), assistantErrorIn("e-error", "neuralwatt")], false, []),
				mock.ctx,
			);
			return { mock, runtime, rotations, settle };
		};

		for (const [name, secondError] of [
			["ignore", "429 tpm_uncached_request_too_large"],
			["overloaded", "503 fleet_capacity"],
		]) {
			const stale = await runStaleContinuation(name, secondError);
			check(
				`stale continuation: a later ${name} failure cancels the earlier rotation's retry continuation`,
				stale.runtime?.pendingContinue === false && stale.settle === undefined && stale.mock.setCalls.length === stale.rotations,
				JSON.stringify({
					pendingContinue: stale.runtime?.pendingContinue,
					settle: stale.settle,
					calls: stale.mock.setCalls.map((entry) => entry.apiKey),
				}),
			);
		}
	}

	// -----------------------------------------------------------------------
	// 6. agent_before_settle clean context_edit path + fallback
	// -----------------------------------------------------------------------
	{
		scenario("settle-clean", {
			providers: [
				{
					name: "fireworks",
					keys: [
						{ name: "A", value: "sk-aaaaaaaa" },
						{ name: "B", value: "sk-bbbbbbbb" },
						{ name: "C", value: "sk-cccccccc" },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		await sendRequest(mock, "fireworks");
		await mock.call("message_end", errorMessage("fireworks", "401 Unauthorized"), mock.ctx);
		const clean = await mock.call(
			"agent_before_settle",
			settleEvent([userMessageIn("e-user"), assistantErrorIn("e-error", "fireworks")], false, []),
			mock.ctx,
		);
		check("agent_before_settle: requests clean continuation", clean?.continue === true, JSON.stringify(clean));
		const drafts = clean?.entries ?? [];
		check(
			"agent_before_settle: omits failed assistant error via context_edit draft",
			drafts.some((entry) => entry.type === "context_edit" && entry.targetId === "e-error" && entry.replacement === null),
			JSON.stringify(drafts),
		);
		check(
			"agent_before_settle: no synthetic Retrying custom_message on clean path",
			!drafts.some((entry) => entry.type === "custom_message" && entry.content === "Retrying."),
			JSON.stringify(drafts),
		);
		const second = await mock.call("agent_before_settle", settleEvent([userMessageIn(), assistantErrorIn()]), mock.ctx);
		check("agent_before_settle: pending continuation consumed once", second === undefined, JSON.stringify(second));

		// Trigger another rotation, then an event whose target cannot be resolved.
		await sendRequest(mock, "fireworks");
		await mock.call("message_end", errorMessage("fireworks", "401 Unauthorized"), mock.ctx);
		const fallback = await mock.call("agent_before_settle", settleEvent([], false, []), mock.ctx);
		check("agent_before_settle fallback: returns undefined instead of injecting synthetic Retrying user message", fallback === undefined, JSON.stringify(fallback));
	}

	// -----------------------------------------------------------------------
	// 7. Hot path: before_agent_start fast exits, strategy advance, triggers
	// -----------------------------------------------------------------------
	{
		scenario("before-agent-fast", {
			useStoredLoginFirst: false,
			providers: [
				{
					name: "fireworks",
					keys: [
						{ name: "A", value: "sk-aaaaaaaa" },
						{ name: "B", value: "sk-bbbbbbbb" },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const setsBefore = mock.setCalls.length;
		const removesBefore = mock.removeCalls.length;
		const readsBefore = mock.storeCalls.reads;
		const statusesBefore = mock.statusesWritten.length;
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		check("before_agent_start fast exit: no credential swap for failover", mock.setCalls.length === setsBefore && mock.removeCalls.length === removesBefore, JSON.stringify({ set: mock.setCalls.length, remove: mock.removeCalls.length }));
		check("before_agent_start fast exit: no store reads without OAuth pools or /login-first", mock.storeCalls.reads === readsBefore);
		check("before_agent_start fast exit: no quota/footer work when no endpoint quota", mock.statusesWritten.length === statusesBefore, JSON.stringify(mock.statusesWritten));
	}
	{
		scenario("strategy-advance", {
			providers: [
				{
					name: "fireworks",
					strategy: "round-robin",
					keys: [
						{ name: "A", value: "sk-aaaaaaaa" },
						{ name: "B", value: "sk-bbbbbbbb" },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		check("strategy setup: A active", mock.setCalls.at(-1)?.apiKey === "sk-aaaaaaaa", JSON.stringify(mock.setCalls));
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		check("before_agent_start: non-failover strategy advances on turn boundary", mock.setCalls.at(-1)?.apiKey === "sk-bbbbbbbb", JSON.stringify(mock.setCalls));
	}
	{
		const files = scenario("rate-limit-trigger", {
			providers: [
				{
					name: "fireworks",
					keys: [
						{ name: "A", value: "sk-aaaaaaaa" },
						{ name: "B", value: "sk-bbbbbbbb" },
					],
				},
			],
		});
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const setsBefore = mock.setCalls.length;
		await sendRequest(mock, "fireworks");
		await mock.call("message_end", errorMessage("fireworks", "429 rate limited"), mock.ctx);
		check("message_end: rate limit ignored by default (trigger OFF)", mock.setCalls.length === setsBefore, JSON.stringify(mock.setCalls.slice(setsBefore)));
		const runtime = mock.controller.getRuntimes().get("fireworks");
		check("message_end: ignored rate limit does not mark failure/exhaust", runtime?.keys[0]?.failures === 0 && runtime?.keys[0]?.exhausted === undefined, JSON.stringify({ failures: runtime?.keys[0]?.failures, exhausted: runtime?.keys[0]?.exhausted }));
		const setTrigger = await mock.controller.setTrigger(mock.ctx, "fireworks", "rateLimit", true);
		check("setTrigger: persists provider override and returns ok", setTrigger.ok === true && readConfig(files.configFile).providers[0].triggers?.rateLimit === true, JSON.stringify({ setTrigger, config: readConfig(files.configFile).providers[0].triggers }));
		await sendRequest(mock, "fireworks");
		await mock.call("message_end", errorMessage("fireworks", "429 rate limited"), mock.ctx);
		check("message_end: enabled rateLimit trigger rotates to B", mock.setCalls.at(-1)?.apiKey === "sk-bbbbbbbb", JSON.stringify(mock.setCalls));
	}

	// -----------------------------------------------------------------------
	// 8. resolveProviderId O(1) fast path + discoverProviders filtering
	// -----------------------------------------------------------------------
	{
		const fastRegistry = {
			getProvider(id) {
				return id === "fireworks" ? { id: "fireworks", auth: { apiKey: {} } } : undefined;
			},
			getRegisteredProviderIds() {
				throw new Error("should not scan registered ids on getProvider hit");
			},
			getAll() {
				throw new Error("should not scan models on getProvider hit");
			},
		};
		check("resolveProviderId: uses registry.getProvider first (O(1))", resolveProviderId(fastRegistry, "fireworks") === "fireworks");
		const canonicalRegistry = {
			getProvider() {
				return undefined;
			},
			getRegisteredProviderIds() {
				return ["fireworks"];
			},
			getAll() {
				throw new Error("should not scan models when registered ids resolve case-insensitively");
			},
		};
		check("resolveProviderId: case-insensitive registered-id fallback still works", resolveProviderId(canonicalRegistry, "FIREWORKS") === "fireworks");
	}
	{
		scenario("discover", {
			providers: [
				{
					name: "river",
					keys: [{ name: "A", value: "sk-aaaaaaaa" }],
				},
			],
		});
		const mock = makeMock({
			providers: {
				river: defaultProvider("river"),
				fireworks: defaultProvider("fireworks"),
				openai: defaultProvider("openai", { apiKey: {}, oauth: {} }),
				neuralwatt: defaultProvider("neuralwatt"),
				bare: defaultProvider("bare"),
			},
			registeredIds: ["river", "fireworks", "openai", "neuralwatt", "bare"],
			statuses: {
				fireworks: { configured: true, source: "stored" },
				openai: { configured: true, source: "runtime" },
				neuralwatt: { configured: true, source: "fallback", label: "-" },
				bare: { configured: false },
			},
			activeProvider: "river",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const discovered = mock.controller.discoverProviders(mock.ctx);
		const ids = discovered.map((item) => item.providerId).sort();
		check(
			"discoverProviders: includes existing pools and live logged-in providers only",
			deepEqual(ids, ["fireworks", "openai", "river"]),
			JSON.stringify(ids),
		);
		const river = discovered.find((item) => item.providerId === "river");
		const openai = discovered.find((item) => item.providerId === "openai");
		const fireworks = discovered.find((item) => item.providerId === "fireworks");
		check(
			"discoverProviders: pool metadata and auth kinds",
			river?.hasPool === true &&
				river?.poolKind === "keys" &&
				river?.liveCount === 1 &&
				river?.exhaustedCount === 0 &&
				river?.activeName === "A" &&
				openai?.authKind === "dual" &&
				fireworks?.authKind === "api_key",
			JSON.stringify(discovered),
		);
		check("discoverProviders: excludes anonymous fallback placeholder", !ids.includes("neuralwatt") && !ids.includes("bare"), JSON.stringify(ids));
		const all = listAllRegisteredProviders(mock.ctx);
		check(
			"listAllRegisteredProviders: exposes every registered provider for + Add provider",
			deepEqual(all, ["bare", "fireworks", "neuralwatt", "openai", "river"]),
			JSON.stringify(all),
		);
	}

	// -----------------------------------------------------------------------
	// 9. captureOAuthAccount preserves clientId/scopes in write-back
	// -----------------------------------------------------------------------
	{
		const files = scenario("capture-oauth", {
			providers: [{ name: "openai", accounts: [] }],
		});
		const live = makeOAuth({
			access: "chatgpt-access",
			refresh: "chatgpt-refresh",
			expires: 9_000_000_000_000,
			clientId: "issued-client",
			scopes: ["openid", "chatgpt.tokens.use.direct"],
		});
		const mock = makeMock({
			providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
			stored: { openai: live },
			activeProvider: "openai",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const result = await mock.controller.captureOAuthAccount(mock.ctx, "openai", "main");
		check("captureOAuthAccount: adds named account", result.ok === true && result.action === "added" && result.name === "main", JSON.stringify(result));
		const saved = readConfig(files.configFile);
		const savedCredential = saved.providers[0].accounts[0]?.credential;
		check(
			"captureOAuthAccount: preserves clientId/scopes in pi-keygate.json",
			saved.providers[0].accounts[0]?.name === "main" &&
				savedCredential?.clientId === "issued-client" &&
				deepEqual(savedCredential?.scopes, ["openid", "chatgpt.tokens.use.direct"]),
			JSON.stringify(saved.providers[0].accounts),
		);
		const installed = mock.stored.get("openai");
		check("captureOAuthAccount: installed credential keeps clientId/scopes", installed?.clientId === "issued-client" && deepEqual(installed?.scopes, ["openid", "chatgpt.tokens.use.direct"]), JSON.stringify(installed));
	}

	// -----------------------------------------------------------------------
	// 9b. reloadAll clears exhausted record when an API key is replaced
	// -----------------------------------------------------------------------
	{
		const files = scenario(
			"reload-key-replaced",
			{
				providers: [
					{
						name: "fireworks",
						keys: [
							{ name: "A", value: "sk-oldoldold" },
							{ name: "B", value: "sk-bbbbbbbb" },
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
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		check(
			"reload-key setup: exhausted A skipped",
			mock.controller.getRuntimes().get("fireworks")?.keys[0]?.exhausted?.status === 402,
		);
		writeFileSync(
			files.configFile,
			JSON.stringify(
				{
					providers: [
						{
							name: "fireworks",
							keys: [
								{ name: "A", value: "sk-newnewnew" },
								{ name: "B", value: "sk-bbbbbbbb" },
							],
						},
					],
				},
				null,
				2,
			),
		);
		await mock.controller.reloadAll(mock.ctx);
		const runtime = mock.controller.getRuntimes().get("fireworks");
		check(
			"reloadAll: replacing a key value clears its exhausted state",
			runtime?.keys[0]?.exhausted === undefined &&
				readState(files.stateFile)?.providers?.fireworks?.exhausted?.A === undefined,
			JSON.stringify({
				runtimeExhausted: runtime?.keys[0]?.exhausted,
				state: readState(files.stateFile),
			}),
		);
	}

	// -----------------------------------------------------------------------
	// 10. Controller helpers: bulk add, strategy, notifications, settings, remove, pin ambiguity
	// -----------------------------------------------------------------------
	{
		const files = scenario("controller-actions", {
			providers: [
				{
					name: "fireworks",
					keys: [{ name: "A", value: "sk-aaaaaaaa" }],
				},
			],
		});
		const mock = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const added = await mock.controller.addKeysBulk(mock.ctx, "fireworks", [
			{ name: "B", value: "sk-bbbbbbbb" },
			{ name: "C", value: "sk-cccccccc" },
		]);
		check("addKeysBulk: persists keys and reloads runtime", added.ok === true && added.added === 2 && mock.controller.getRuntimes().get("fireworks")?.keys.length === 3, JSON.stringify({ added, keys: mock.controller.getRuntimes().get("fireworks")?.keys.map((k) => k.name) }));
		const strategy = await mock.controller.setStrategy(mock.ctx, "fireworks", "round-robin");
		check(
			"setStrategy: saves and applies live",
			strategy.ok === true &&
				strategy.effective === "round-robin" &&
				readConfig(files.configFile).providers[0].strategy === "round-robin" &&
				mock.controller.getRuntimes().get("fireworks")?.strategy === "round-robin",
			JSON.stringify(strategy),
		);
		const badStrategy = await mock.controller.setStrategy(mock.ctx, "fireworks", "nope");
		check("setStrategy: rejects invalid strategy", badStrategy.ok === false && typeof badStrategy.error === "string", JSON.stringify(badStrategy));
		const notes = await mock.controller.setNotifications(mock.ctx, "quiet");
		check("setNotifications: saves and applies live", notes.ok === true && readConfig(files.configFile).notifications === "quiet" && mock.controller.getConfig()?.notifications === "quiet", JSON.stringify(notes));
		const settings = await mock.controller.setGlobalSetting(mock.ctx, { cooldownMs: 12345 });
		check("setGlobalSetting: saves and applies live", settings.ok === true && readConfig(files.configFile).cooldownMs === 12345 && mock.controller.getConfig()?.cooldownMs === 12345, JSON.stringify(settings));
		const removed = await mock.controller.removeEntry(mock.ctx, "fireworks", "C");
		check("removeEntry: removes matching entry and reloads", removed.ok === true && readConfig(files.configFile).providers[0].keys.length === 2, JSON.stringify(removed));

		// pinEntry refuses ambiguous case-insensitive names instead of picking the first match.
		const files2 = scenario("pin-ambiguous", {
			providers: [
				{
					name: "fireworks",
					keys: [
						{ name: "Key", value: "sk-11111111" },
						{ name: "KEY", value: "sk-22222222" },
					],
				},
			],
		});
		const mock2 = makeMock({
			providers: { fireworks: defaultProvider("fireworks") },
			activeProvider: "fireworks",
		});
		await mock2.call("session_start", { type: "session_start", reason: "start" }, mock2.ctx);
		const before = mock2.setCalls.length;
		const ambiguous = await mock2.controller.pinEntry(mock2.ctx, "fireworks", "key");
		check(
			"pinEntry: refuses ambiguous case-insensitive match and changes nothing",
			ambiguous.ok === false &&
				mock2.setCalls.length === before &&
				readFileSync(files2.configFile, "utf8") === JSON.stringify(readConfig(files2.configFile), null, 2),
			JSON.stringify({ ambiguous, before, after: mock2.setCalls.length }),
		);
	}

	// -----------------------------------------------------------------------
	// -----------------------------------------------------------------------
	// 12. v0.2 H1–H4: account ownership, drift routing, logout and reload
	// -----------------------------------------------------------------------
	const poolAccount = (name, overrides = {}) => ({
		name,
		credential: makeOAuth({
			access: `access-${name}`,
			refresh: `refresh-${name}`,
			expires: 9_000_000_000_000,
			accountId: name,
			...overrides,
		}),
	});
	const oauthRegistry = () => ({ openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) });
	const accountsOf = (file) => readConfig(file).providers[0].accounts;
	const liveOf = (account) => ({ ...account.credential });

	// H1: two sessions, one named entry. The other session replaces it; this session's later
	// refresh must not put its own account back.
	{
		const alice = poolAccount("work", { accountId: "alice" });
		const bob = poolAccount("work", { accountId: "bob", access: "bob-access", refresh: "bob-refresh" });
		const files = scenario("h1-two-sessions", { providers: [{ name: "openai", accounts: [alice] }] });
		const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(alice) }, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		writeFileSync(files.configFile, JSON.stringify({ providers: [{ name: "openai", accounts: [bob] }] }, null, 2));
		mock.setStored(
			"openai",
			makeOAuth({ ...alice.credential, access: "alice-access-2", refresh: "alice-refresh-2", expires: 9_000_000_000_500 }),
		);
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		const saved = accountsOf(files.configFile)[0].credential;
		check(
			"H1: a refresh from a stale session never overwrites the account another session installed",
			saved.accountId === "bob" && saved.access === "bob-access" && saved.refresh === "bob-refresh",
			JSON.stringify(saved),
		);
		check(
			"H1: the refusal is reported without any credential value",
			mock.notifications.some((entry) => /refused/i.test(entry.message) && /work/.test(entry.message)) &&
				!JSON.stringify(mock.notifications).includes("alice-access-2") &&
				!JSON.stringify(mock.notifications).includes("alice-refresh-2"),
			JSON.stringify(mock.notifications),
		);
	}

	// H1: a duplicate entry name is rejected at load and can never be written back over.
	{
		const alice = poolAccount("work", { accountId: "alice" });
		const bob = poolAccount("work", { accountId: "bob", access: "bob-access", refresh: "bob-refresh" });
		const files = scenario("h1-duplicate-names", { providers: [{ name: "openai", accounts: [alice, bob] }] });
		const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(alice) }, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const runtime = mock.controller.getRuntimes().get("openai");
		check(
			"H1: a duplicate account name loads one slot and says so",
			runtime?.keys.length === 1 && runtime.keys[0].name === "work" && mock.notifications.some((entry) => /duplicate account name/.test(entry.message)),
			JSON.stringify({ keys: runtime?.keys.map((key) => key.name), notifications: mock.notifications }),
		);
		const before = readFileSync(files.configFile, "utf8");
		mock.setStored("openai", makeOAuth({ ...alice.credential, access: "alice-access-2", expires: 9_000_000_000_500 }));
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		check(
			"H1: a refresh is never written into a config that still has two entries with that name",
			readFileSync(files.configFile, "utf8") === before,
			readFileSync(files.configFile, "utf8"),
		);
	}

	// H2: /login as another pooled account while keygate believes a different one is in use.
	{
		const files = scenario(
			"h2-drift-routing",
			{ providers: [{ name: "openai", accounts: [poolAccount("A"), poolAccount("B")] }] },
			{ state: { version: 1, providers: { openai: { active: "A" } } } },
		);
		const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(poolAccount("A")) }, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const runtime = mock.controller.getRuntimes().get("openai");
		const pinned = await mock.controller.pinEntry(mock.ctx, "openai", "A");
		check(
			"H2 setup: A is active and pinned",
			pinned.ok === true && pinned.alreadyUsing === true && runtime?.currentIndex === 0 && runtime?.pinned === true,
			JSON.stringify({ pinned, currentIndex: runtime?.currentIndex }),
		);
		mock.setStored(
			"openai",
			makeOAuth({ access: "login-b", refresh: "login-b-refresh", expires: 9_000_000_000_900, accountId: "B" }),
		);
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		check(
			"H2: drift moves routing to the account pi actually holds",
			runtime?.currentIndex === 1 &&
				runtime?.pinned === false &&
				readState(files.stateFile)?.providers?.openai?.active === "B" &&
				runtime?.keys[1]?.credential?.access === "login-b",
			JSON.stringify({ currentIndex: runtime?.currentIndex, pinned: runtime?.pinned, state: readState(files.stateFile) }),
		);
		check(
			"H2: the login is written to the account it belongs to, not the one keygate believed was active",
			accountsOf(files.configFile)[1].credential.access === "login-b" && accountsOf(files.configFile)[0].credential.access === "access-A",
			JSON.stringify(accountsOf(files.configFile).map((account) => [account.name, account.credential.access])),
		);
		await sendRequest(mock, "openai");
		await mock.call("message_end", errorMessage("openai", "401 Unauthorized"), mock.ctx);
		check(
			"H2: the next failure is attributed to the account that served it",
			runtime?.keys[1]?.failures === 1 && runtime?.keys[0]?.failures === 0,
			JSON.stringify(runtime?.keys.map((key) => [key.name, key.failures])),
		);
	}

	// H2: the pin fast path must verify that pi holds the requested account.
	{
		const files = scenario(
			"h2-pin-verifies-installed",
			{ providers: [{ name: "openai", accounts: [poolAccount("A"), poolAccount("B")] }] },
			{ state: { version: 1, providers: { openai: { active: "A" } } } },
		);
		const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(poolAccount("A")) }, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const runtime = mock.controller.getRuntimes().get("openai");
		mock.setStored(
			"openai",
			makeOAuth({ access: "login-b", refresh: "login-b-refresh", expires: 9_000_000_000_900, accountId: "B" }),
		);
		const result = await mock.controller.pinEntry(mock.ctx, "openai", "A");
		check(
			"H2: pinning A while pi holds B installs A instead of reporting it already in use",
			result.ok === true &&
				result.alreadyUsing === false &&
				mock.stored.get("openai")?.access === "access-A" &&
				runtime?.currentIndex === 0 &&
				runtime?.pinned === true,
			JSON.stringify({ result, stored: mock.stored.get("openai")?.access, currentIndex: runtime?.currentIndex }),
		);
		check(
			"H2: the login pi held was captured into its own slot before A was installed",
			accountsOf(files.configFile)[1].credential.access === "login-b" && accountsOf(files.configFile)[0].credential.access === "access-A",
			JSON.stringify(accountsOf(files.configFile).map((account) => [account.name, account.credential.access])),
		);
		await sendRequest(mock, "openai");
		await mock.call("message_end", errorMessage("openai", "401 Unauthorized"), mock.ctx);
		check(
			"H2: after a verified pin the next request is attributed to A",
			runtime?.keys[0]?.failures === 1 && runtime?.keys[1]?.failures === 0,
			JSON.stringify({ failures: runtime?.keys.map((key) => [key.name, key.failures]) }),
		);
	}

	// H3: /logout followed by shutdown.
	{
		scenario("h3-logout-shutdown", { providers: [{ name: "openai", accounts: [poolAccount("A")] }] });
		const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(poolAccount("A")) }, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		mock.stored.delete("openai");
		await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
		check(
			"H3: /logout survives shutdown — keygate never reinstalls a pool account",
			mock.stored.has("openai") === false && mock.storeCalls.modifies === 0,
			JSON.stringify({ stored: mock.stored.get("openai"), modifies: mock.storeCalls.modifies }),
		);
	}

	// H3: a stored API key, a read error and an expired login are all left exactly as they are.
	{
		scenario("h3-api-key-shutdown", { providers: [{ name: "openai", accounts: [poolAccount("A")] }] });
		const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(poolAccount("A")) }, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		mock.setStored("openai", { type: "api_key", key: "opaque-stored-key" });
		await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
		check(
			"H3: switching to a stored API key survives shutdown",
			mock.stored.get("openai")?.type === "api_key" && mock.stored.get("openai")?.key === "opaque-stored-key" && mock.storeCalls.modifies === 0,
			JSON.stringify({ stored: mock.stored.get("openai"), modifies: mock.storeCalls.modifies }),
		);
	}
	{
		scenario("h3-read-error-shutdown", { providers: [{ name: "openai", accounts: [poolAccount("A")] }] });
		const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(poolAccount("A")) }, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		mock.registry.runtime.credentials.read = async () => {
			throw new Error("transient read failure");
		};
		await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
		check(
			"H3: a credential read error at shutdown writes nothing",
			mock.storeCalls.modifies === 0 && mock.stored.get("openai")?.access === "access-A",
			JSON.stringify({ modifies: mock.storeCalls.modifies, stored: mock.stored.get("openai") }),
		);
	}
	{
		const files = scenario("h3-expired-login", { providers: [{ name: "openai", accounts: [poolAccount("A"), poolAccount("B")] }] });
		const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(poolAccount("A")) }, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		// pi now holds an expired login for B; the active account A would still be installable.
		mock.setStored("openai", makeOAuth({ access: "b-expired", refresh: "b-refresh", expires: 1_000, accountId: "B" }));
		await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
		check(
			"H3: an expired login is never replaced with the active pool account",
			mock.stored.get("openai")?.access === "b-expired" && mock.storeCalls.modifies === 0,
			JSON.stringify({ stored: mock.stored.get("openai"), modifies: mock.storeCalls.modifies }),
		);
		check(
			"H3: shutdown records what pi actually holds",
			accountsOf(files.configFile)[1].credential.access === "b-expired" && accountsOf(files.configFile)[0].credential.access === "access-A",
			JSON.stringify(accountsOf(files.configFile).map((account) => [account.name, account.credential.access])),
		);
	}

	// H3: a login that lands between keygate's read and its write is never overwritten.
	{
		scenario("h3-concurrent-login", { providers: [{ name: "openai", accounts: [poolAccount("A"), poolAccount("B")] }] });
		const laterLogin = makeOAuth({ access: "login-x", refresh: "login-x-refresh", expires: 9_000_000_000_900 });
		let mock;
		mock = makeMock({
			providers: oauthRegistry(),
			stored: { openai: liveOf(poolAccount("A")) },
			activeProvider: "openai",
			beforeModify(providerId) {
				mock.setStored(providerId, laterLogin);
			},
		});
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const result = await mock.controller.pinEntry(mock.ctx, "openai", "B");
		check(
			"H3: a login that lands during a switch is kept, and the switch reports failure",
			result.ok === false && mock.stored.get("openai")?.access === "login-x" && !/login-x/.test(result.error ?? ""),
			JSON.stringify({ result, stored: mock.stored.get("openai")?.access }),
		);
	}

	// H4: reset, external login or refresh, reload.
	{
		const files = scenario("h4-reload-keeps-newer", { providers: [{ name: "openai", accounts: [poolAccount("A")] }] });
		const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(poolAccount("A")) }, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		await mock.controller.resetAll(mock.ctx);
		mock.setStored(
			"openai",
			makeOAuth({ access: "a2-access", refresh: "a2-refresh", expires: 9_000_000_000_900, accountId: "A" }),
		);
		await mock.controller.reloadAll(mock.ctx, { resume: true });
		const runtime = mock.controller.getRuntimes().get("openai");
		check(
			"H4: reload keeps pi's newer credential for the account pi already holds",
			mock.stored.get("openai")?.access === "a2-access" &&
				runtime?.keys[0]?.credential?.access === "a2-access" &&
				accountsOf(files.configFile)[0].credential.access === "a2-access",
			JSON.stringify({ stored: mock.stored.get("openai")?.access, runtime: runtime?.keys[0]?.credential?.access }),
		);
	}
	{
		const files = scenario(
			"h4-reload-keeps-other-account",
			{ providers: [{ name: "openai", accounts: [poolAccount("A"), poolAccount("B")] }] },
			{ state: { version: 1, providers: { openai: { active: "A" } } } },
		);
		const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(poolAccount("A")) }, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		await mock.controller.resetAll(mock.ctx);
		mock.setStored(
			"openai",
			makeOAuth({ access: "login-b", refresh: "login-b-refresh", expires: 9_000_000_000_900, accountId: "B" }),
		);
		await mock.controller.reloadAll(mock.ctx, { resume: true });
		const runtime = mock.controller.getRuntimes().get("openai");
		check(
			"H4: reload keeps a login to another pooled account and routes to it",
			mock.stored.get("openai")?.access === "login-b" &&
				runtime?.currentIndex === 1 &&
				readState(files.stateFile)?.providers?.openai?.active === "B",
			JSON.stringify({ stored: mock.stored.get("openai")?.access, currentIndex: runtime?.currentIndex, state: readState(files.stateFile) }),
		);
	}
	{
		// An externally backed account ($ENV / @file) cannot be written back, so the pool copy is
		// always "old" the moment pi refreshes it.
		process.env.KG_H4_ENV = JSON.stringify(poolAccount("A").credential);
		try {
			scenario("h4-externally-backed", { providers: [{ name: "openai", accounts: [{ name: "A", credential: "$KG_H4_ENV" }] }] });
			const mock = makeMock({ providers: oauthRegistry(), stored: {}, activeProvider: "openai" });
			await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
			check("H4 setup: the environment-backed account is installed", mock.stored.get("openai")?.access === "access-A", JSON.stringify(mock.stored.get("openai")));
			mock.setStored(
				"openai",
				makeOAuth({ access: "a2-access", refresh: "a2-refresh", expires: 9_000_000_000_900, accountId: "A" }),
			);
			await mock.controller.reloadAll(mock.ctx);
			check(
				"H4: an externally backed account never overwrites pi's newer live credential",
				mock.stored.get("openai")?.access === "a2-access",
				JSON.stringify(mock.stored.get("openai")),
			);
		} finally {
			delete process.env.KG_H4_ENV;
		}
	}
	{
		// Config mutations go through the same reconcile-and-activate path as reload. The account
		// is externally backed, so a mutation can never "fix" the pool copy behind keygate's back.
		process.env.KG_H4_ENV = JSON.stringify(poolAccount("A").credential);
		try {
			const files = scenario("h4-mutation-path", {
				providers: [{ name: "openai", accounts: [{ name: "A", credential: "$KG_H4_ENV" }, poolAccount("B")] }],
			});
			const mock = makeMock({ providers: oauthRegistry(), stored: { openai: liveOf(poolAccount("A")) }, activeProvider: "openai" });
			await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
			mock.setStored(
				"openai",
				makeOAuth({ access: "a2-access", refresh: "a2-refresh", expires: 9_000_000_000_900, accountId: "A" }),
			);
			const removed = await mock.controller.removeEntry(mock.ctx, "openai", "B");
			check(
				"H4: a config mutation does not install an older pool copy over pi's newer credential",
				removed.ok === true &&
					mock.stored.get("openai")?.access === "a2-access" &&
					accountsOf(files.configFile).length === 1,
				JSON.stringify({ removed, stored: mock.stored.get("openai")?.access, config: accountsOf(files.configFile).map((account) => account.credential.access) }),
			);
		} finally {
			delete process.env.KG_H4_ENV;
		}
	}

	// -----------------------------------------------------------------------
	// 13. v0.2 H5 H6 M1 M2 M9: what keygate owns, what served a request, what stays paused
	// -----------------------------------------------------------------------
	const keysPool = (keys, extra = {}) => ({ leases: false, providers: [{ name: "fireworks", keys, ...extra }] });
	const keysOf = (runtime) => runtime?.keys ?? [];
	const keyFailures = (runtime) => keysOf(runtime).map((key) => [key.name, key.failures]);

	// M9: a keys pool replaced by an accounts pool that reuses the entry name.
	{
		const files = scenario(
			"m9-pool-kind-switch",
			{ providers: [{ name: "openai", accounts: [poolAccount("A")] }] },
			{
				state: {
					version: 1,
					providers: {
						openai: {
							exhausted: {
								A: { at: 1, reason: "402 credits depleted", status: 402, fingerprint: keyFingerprint("sk-old-api-key") },
							},
						},
					},
				},
			},
		);
		const mock = makeMock({ providers: oauthRegistry(), stored: {}, activeProvider: "openai" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const runtime = mock.controller.getRuntimes().get("openai");
		check(
			"M9: an API-key exhaustion record is never inherited by an OAuth account of the same name",
			runtime?.keys[0]?.exhausted === undefined && runtime?.currentIndex === 0 && mock.stored.get("openai")?.access === "access-A",
			JSON.stringify({ exhausted: runtime?.keys[0]?.exhausted, currentIndex: runtime?.currentIndex, stored: mock.stored.get("openai")?.access }),
		);
		check(
			"M9: the API-key record stays in state for the keys pool it describes",
			readState(files.stateFile)?.providers?.openai?.exhausted?.A?.fingerprint === keyFingerprint("sk-old-api-key"),
			JSON.stringify(readState(files.stateFile)),
		);
	}

	// H5: one key, a temporary failure, the overlay is relinquished — and pi's own fallback
	// credential serves from then on.
	{
		const files = scenario("h5-fallback-and-rejoin", keysPool([{ name: "A", value: "sk-aaaaaaaa" }]));
		const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const runtime = mock.controller.getRuntimes().get("fireworks");
		await sendRequest(mock, "fireworks");
		await mock.call("message_end", errorMessage("fireworks", "401 Unauthorized"), mock.ctx);
		check(
			"H5: the overlay is relinquished when no other key remains",
			mock.removeCalls.includes("fireworks") && runtime?.keys[0]?.failures === 1 && runtime?.currentIndex === 0,
			JSON.stringify({ removes: mock.removeCalls, failures: keyFailures(runtime), currentIndex: runtime?.currentIndex }),
		);
		await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
		check(
			"H5: a billing error from pi's fallback credential never exhausts the pooled key",
			runtime?.keys[0]?.exhausted === undefined &&
				readState(files.stateFile)?.providers?.fireworks?.exhausted === undefined &&
				mock.setCalls.length === 1 &&
				runtime?.keys[0]?.failures === 1,
			JSON.stringify({ exhausted: runtime?.keys[0]?.exhausted, state: readState(files.stateFile), sets: mock.setCalls.length }),
		);
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		check(
			"H5: a key still in cooldown is not reinstalled early",
			mock.setCalls.length === 1 && runtime?.keys[0]?.cooldownUntil > Date.now(),
			JSON.stringify({ sets: mock.setCalls.length, cooldownUntil: runtime?.keys[0]?.cooldownUntil }),
		);
		runtime.keys[0].cooldownUntil = Date.now() - 1;
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		check(
			"H5: the cooled-down key rejoins routing on its own",
			mock.setCalls.at(-1)?.apiKey === "sk-aaaaaaaa" && mock.setCalls.length === 2,
			JSON.stringify(mock.setCalls),
		);
	}

	// H6: the credential that served a request is the one its result is attributed to.
	{
		const files = scenario("h6-pin-mid-request", keysPool([{ name: "A", value: "sk-aaaaaaaa" }, { name: "B", value: "sk-bbbbbbbb" }]));
		const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const runtime = mock.controller.getRuntimes().get("fireworks");
		await mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
		const pinned = await mock.controller.pinEntry(mock.ctx, "fireworks", "B");
		await mock.call("after_provider_response", { type: "after_provider_response", status: 402, headers: {} }, mock.ctx);
		await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
		const state = readState(files.stateFile);
		check(
			"H6: a switch mid-request never exhausts the newly pinned key",
			pinned.ok === true &&
				runtime?.keys[0]?.exhausted !== undefined &&
				runtime?.keys[1]?.exhausted === undefined &&
				state?.providers?.fireworks?.exhausted?.A !== undefined &&
				state?.providers?.fireworks?.exhausted?.B === undefined &&
				runtime?.currentIndex === 1,
			JSON.stringify({ exhausted: keysOf(runtime).map((key) => [key.name, key.exhausted !== undefined]), state, currentIndex: runtime?.currentIndex }),
		);
	}
	{
		scenario(
			"h6-headers-mid-request",
			keysPool(
				[{ name: "A", value: "sk-aaaaaaaa" }, { name: "B", value: "sk-bbbbbbbb" }],
				{ quota: { from: "headers", headers: { used: "x-used" }, quotas: [{ id: "w", primary: true, usedPct: "used" }] } },
			),
		);
		const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const runtime = mock.controller.getRuntimes().get("fireworks");
		await mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
		await mock.controller.pinEntry(mock.ctx, "fireworks", "B");
		await mock.call(
			"after_provider_response",
			{ type: "after_provider_response", status: 200, headers: { "x-used": "42" } },
			mock.ctx,
		);
		check(
			"H6: quota headers land on the key that served the response, not the one pinned meanwhile",
			runtime?.keys[0]?.quota?.buckets[0]?.usedPct === 42 && runtime?.keys[1]?.quota === undefined,
			JSON.stringify(keysOf(runtime).map((key) => [key.name, key.quota?.buckets[0]?.usedPct])),
		);
	}
	{
		scenario("h6-reload-mid-request", keysPool([{ name: "A", value: "sk-aaaaaaaa" }, { name: "B", value: "sk-bbbbbbbb" }]));
		const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const runtime = mock.controller.getRuntimes().get("fireworks");
		await mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
		await mock.controller.reloadAll(mock.ctx, { resume: true });
		const setsAfterReload = mock.setCalls.length;
		const reloaded = mock.controller.getRuntimes().get("fireworks");
		await mock.call("after_provider_response", { type: "after_provider_response", status: 402, headers: {} }, mock.ctx);
		await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
		check(
			"H6: a reload mid-request attributes the failure to the key that served it and rotates nothing",
			reloaded?.keys[0]?.exhausted !== undefined && reloaded?.keys[1]?.exhausted === undefined && mock.setCalls.length === setsAfterReload,
			JSON.stringify({ exhausted: keysOf(reloaded).map((key) => [key.name, key.exhausted !== undefined]), sets: mock.setCalls.length, before: setsAfterReload }),
		);
	}
	{
		scenario("h6-remove-mid-request", keysPool([{ name: "A", value: "sk-aaaaaaaa" }, { name: "B", value: "sk-bbbbbbbb" }]));
		const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const runtime = mock.controller.getRuntimes().get("fireworks");
		await mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
		const removed = await mock.controller.removeEntry(mock.ctx, "fireworks", "A");
		const remaining = mock.controller.getRuntimes().get("fireworks");
		await mock.call("after_provider_response", { type: "after_provider_response", status: 402, headers: {} }, mock.ctx);
		await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
		check(
			"H6: a key removed mid-request is never blamed on the key that replaced it",
			removed.ok === true &&
				keysOf(remaining).length === 1 &&
				remaining?.keys[0]?.name === "B" &&
				remaining?.keys[0]?.exhausted === undefined &&
				remaining?.keys[0]?.failures === 0 &&
				mock.setCalls.at(-1)?.apiKey === "sk-bbbbbbbb",
			JSON.stringify({ removed, keys: keysOf(remaining).map((key) => [key.name, key.exhausted !== undefined, key.failures]), last: mock.setCalls.at(-1) }),
		);
	}

	// M1: reset pauses; mutations refresh config without resuming; only an explicit reload resumes.
	{
		scenario("m1-paused-mutations", keysPool([{ name: "A", value: "sk-aaaaaaaa" }, { name: "B", value: "sk-bbbbbbbb" }]));
		const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		await mock.controller.resetAll(mock.ctx);
		const setsAfterReset = mock.setCalls.length;
		const added = await mock.controller.addKeysBulk(mock.ctx, "fireworks", [{ name: "C", value: "sk-cccccccc" }]);
		const removed = await mock.controller.removeEntry(mock.ctx, "fireworks", "B");
		const setting = await mock.controller.setProviderSetting(mock.ctx, "fireworks", { strategy: "round-robin" });
		check(
			"M1: config mutations refresh without resuming routing",
			added.ok === true && removed.ok === true && setting.ok === true && mock.controller.isPaused() === true && mock.setCalls.length === setsAfterReset,
			JSON.stringify({ added, removed, setting, paused: mock.controller.isPaused(), sets: mock.setCalls.length }),
		);
		const pinned = await mock.controller.pinEntry(mock.ctx, "fireworks", "A");
		check(
			"M1: pinning while paused is refused and installs nothing",
			pinned.ok === false && /paused/.test(pinned.error ?? "") && mock.setCalls.length === setsAfterReset && mock.controller.isPaused() === true,
			JSON.stringify({ pinned, sets: mock.setCalls.length }),
		);
		await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		check("M1: a turn while paused installs nothing", mock.setCalls.length === setsAfterReset, JSON.stringify(mock.setCalls.slice(setsAfterReset)));
		await mock.controller.reloadAll(mock.ctx);
		check(
			"M1: an internal refresh is not a resume",
			mock.controller.isPaused() === true && mock.setCalls.length === setsAfterReset,
			JSON.stringify({ paused: mock.controller.isPaused(), sets: mock.setCalls.length }),
		);
		await mock.controller.reloadAll(mock.ctx, { resume: true });
		check(
			"M1: an explicit reload resumes routing",
			mock.controller.isPaused() === false && mock.setCalls.length === setsAfterReset + 1 && mock.controller.getRuntimes().get("fireworks")?.keys.length === 2,
			JSON.stringify({ paused: mock.controller.isPaused(), sets: mock.setCalls.length }),
		);
	}

	// M2: pi sets the overlay before it synchronizes, so a rejected install may already have
	// switched the credential.
	{
		scenario("m2-partial-install", keysPool([{ name: "A", value: "sk-aaaaaaaa" }, { name: "B", value: "sk-bbbbbbbb" }]));
		const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
		const overlay = new Map();
		const originalSet = mock.registry.runtime.setRuntimeApiKey.bind(mock.registry.runtime);
		const originalRemove = mock.registry.runtime.removeRuntimeApiKey.bind(mock.registry.runtime);
		let failNextSet = false;
		mock.registry.runtime.credentials.hasRuntimeApiKey = (providerId) => overlay.has(providerId);
		mock.registry.runtime.setRuntimeApiKey = async (providerId, apiKey) => {
			overlay.set(providerId, apiKey);
			await originalSet(providerId, apiKey);
			if (failNextSet) {
				failNextSet = false;
				throw new Error("credential synchronization failed");
			}
		};
		mock.registry.runtime.removeRuntimeApiKey = async (providerId) => {
			overlay.delete(providerId);
			await originalRemove(providerId);
		};
		await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		check("M2 setup: A is installed", overlay.get("fireworks") === "sk-aaaaaaaa", JSON.stringify([...overlay]));
		failNextSet = true;
		await sendRequest(mock, "fireworks");
		await mock.call("message_end", errorMessage("fireworks", "401 Unauthorized"), mock.ctx);
		const runtime = mock.controller.getRuntimes().get("fireworks");
		check(
			"M2: a rejected switch that pi had already applied is rolled back to the previous key",
			overlay.get("fireworks") === "sk-aaaaaaaa" && runtime?.currentIndex === 0 && runtime?.injecting === true,
			JSON.stringify({ overlay: [...overlay], currentIndex: runtime?.currentIndex, injecting: runtime?.injecting }),
		);

		// First activation fails after pi already installed the key: nothing may stay behind.
		scenario("m2-partial-activation", keysPool([{ name: "A", value: "sk-aaaaaaaa" }]));
		const fresh = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
		const freshOverlay = new Map();
		const freshSet = fresh.registry.runtime.setRuntimeApiKey.bind(fresh.registry.runtime);
		const freshRemove = fresh.registry.runtime.removeRuntimeApiKey.bind(fresh.registry.runtime);
		fresh.registry.runtime.credentials.hasRuntimeApiKey = (providerId) => freshOverlay.has(providerId);
		fresh.registry.runtime.setRuntimeApiKey = async (providerId, apiKey) => {
			freshOverlay.set(providerId, apiKey);
			await freshSet(providerId, apiKey);
			throw new Error("credential synchronization failed");
		};
		fresh.registry.runtime.removeRuntimeApiKey = async (providerId) => {
			freshOverlay.delete(providerId);
			await freshRemove(providerId);
		};
		await fresh.call("session_start", { type: "session_start", reason: "start" }, fresh.ctx);
		const removesAfterStart = fresh.removeCalls.length;
		await fresh.controller.resetAll(fresh.ctx);
		check(
			"M2: a rejected first install leaves no key behind and nothing for reset to clean up",
			freshOverlay.size === 0 && removesAfterStart === 1 && fresh.removeCalls.length === removesAfterStart,
			JSON.stringify({ overlay: [...freshOverlay], removesAfterStart, removes: fresh.removeCalls.length }),
		);

		// Compensation itself fails: keygate must still know the overlay may be there.
		scenario("m2-unrecoverable-overlay", keysPool([{ name: "A", value: "sk-aaaaaaaa" }]));
		const stuck = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
		const stuckOverlay = new Map();
		const stuckSet = stuck.registry.runtime.setRuntimeApiKey.bind(stuck.registry.runtime);
		const stuckRemove = stuck.registry.runtime.removeRuntimeApiKey.bind(stuck.registry.runtime);
		let failRemove = true;
		let removeAttempts = 0;
		stuck.registry.runtime.credentials.hasRuntimeApiKey = (providerId) => stuckOverlay.has(providerId);
		stuck.registry.runtime.setRuntimeApiKey = async (providerId, apiKey) => {
			stuckOverlay.set(providerId, apiKey);
			await stuckSet(providerId, apiKey);
			throw new Error("credential synchronization failed");
		};
		stuck.registry.runtime.removeRuntimeApiKey = async (providerId) => {
			removeAttempts += 1;
			if (failRemove) {
				failRemove = false;
				throw new Error("could not remove");
			}
			stuckOverlay.delete(providerId);
			await stuckRemove(providerId);
		};
		await stuck.call("session_start", { type: "session_start", reason: "start" }, stuck.ctx);
		const attemptsAfterStart2 = removeAttempts;
		await stuck.controller.resetAll(stuck.ctx);
		check(
			"M2: an overlay keygate could not remove is retried at reset",
			attemptsAfterStart2 === 1 && removeAttempts === 2 && stuckOverlay.size === 0,
			JSON.stringify({ attemptsAfterStart2, attempts: removeAttempts, overlay: [...stuckOverlay] }),
		);
	}
	// 11. Removed sweep subsystem exports
	// -----------------------------------------------------------------------
	check("index.ts: startupSweepEnabled removed", !("startupSweepEnabled" in mod));
	check("index.ts: no storedCredentialIsOAuth duplicate export", !("storedCredentialIsOAuth" in mod));


	// L5: a provider setting that only exists for one pool kind is refused for the other.
	{
		const files = scenario("l5-takeover-oauth", {
			leases: false,
			providers: [
				{ name: "fireworks", keys: [{ name: "A", value: "sk-aaaaaaaa" }] },
				{
					name: "openai",
					accounts: [{ name: "a1", credential: { type: "oauth", access: "x", refresh: "y", expires: Date.now() + 3_600_000 } }],
				},
			],
		});
		const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks"), openai: defaultProvider("openai") } });
		const rejected = await mock.controller.setProviderSetting(mock.ctx, "openai", { takeoverOAuth: true });
		check(
			"L5: takeoverOAuth is refused on an accounts pool and never written",
			rejected.ok === false &&
				/takeoverOAuth/.test(rejected.error ?? "") &&
				readConfig(files.configFile).providers[1].takeoverOAuth === undefined,
			JSON.stringify({ rejected, pool: readConfig(files.configFile).providers[1] }),
		);
		const accepted = await mock.controller.setProviderSetting(mock.ctx, "fireworks", { takeoverOAuth: true });
		check(
			"L5: ...and still saved on a keys pool",
			accepted.ok === true && readConfig(files.configFile).providers[0].takeoverOAuth === true,
			JSON.stringify({ accepted, pool: readConfig(files.configFile).providers[0] }),
		);
	}

	// -----------------------------------------------------------------------
	// 14. useStoredLoginFirst: pi's stored /login API key is the first source
	// -----------------------------------------------------------------------
	{
		const LOGIN_KEY = "opaque-login-key-9f3a";
		const LOGIN_KEY_2 = "opaque-login-key-7c1d";
		const poolKeys = [
			{ name: "A", value: "opaque-pool-aaaa" },
			{ name: "B", value: "opaque-pool-bbbb" },
		];
		const loginPool = (keys, extra = {}) => ({
			leases: false,
			providers: [{ name: "fireworks", keys, ...extra }],
		});
		/** pi's own auth.json for the fixture agent dir — what /login writes for this provider. */
		const writePiAuth = (credential) => {
			const agentDir = process.env.PI_CODING_AGENT_DIR;
			if (!agentDir) throw new Error("no fixture agent dir");
			const authFile = join(agentDir, "auth.json");
			if (credential === undefined) rmSync(authFile, { force: true });
			else writeFileSync(authFile, JSON.stringify({ fireworks: credential }, null, 2));
		};
		const loginMock = (credential) => {
			writePiAuth(credential);
			return makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: credential === undefined ? {} : { fireworks: credential },
			});
		};
		/** The user ran /login (or /logout) in pi: both the store and auth.json change. */
		const setLogin = (mock, credential) => {
			mock.setStored("fireworks", credential);
			writePiAuth(credential);
		};
		/** A state file left by an earlier session in which pi's /login key ran out of credits. */
		const benchedState = (key) => ({
			version: 1,
			providers: {
				fireworks: {
					exhausted: {
						__stored_login__: {
							at: 1,
							reason: "402 credits depleted",
							pool: "login",
							status: 402,
							fingerprint: keyFingerprint(key),
						},
					},
				},
			},
		});
		const start = (mock) => mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const turn = (mock) => mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		const request = (mock) => mock.call("before_provider_request", { type: "before_provider_request" }, mock.ctx);
		const fail = async (mock, text) => {
			await sendRequest(mock, "fireworks");
			return mock.call("message_end", errorMessage("fireworks", text), mock.ctx);
		};
		const rtOf = (mock) => mock.controller.getRuntimes().get("fireworks");
		const installedValues = (mock) => mock.setCalls.map((call) => call.apiKey);
		const poolOf = (mock) => mock.controller.discoverProviders(mock.ctx).find((item) => item.hasPool);
		/** Failure details never print the /login fixture keys, even when a leak is what failed. */
		const redact = (value) =>
			String(value).replaceAll(LOGIN_KEY, "<redacted>").replaceAll(LOGIN_KEY_2, "<redacted>");

		// Two independent controllers, same state file. TUI refresh must not itself switch credentials.
		{
			const { KeyGateTuiSession, buildEntryViews } = await import("../src/tui.ts");
			const files = scenario("cross-window-login", loginPool(poolKeys));
			const credential = { type: "api_key", key: LOGIN_KEY };
			const writer = loginMock(credential);
			const reader = loginMock(credential);
			await start(writer);
			await start(reader);
			const session = new KeyGateTuiSession(reader.controller);
			const rows = () => buildEntryViews(session.refresh(reader.ctx), "fireworks", Date.now());
			await fail(writer, "412 Account is suspended");
			await fail(writer, "402 Payment Required");
			const first = rows();
			check("shared TUI: imports login and pool benches without changing the installed credential",
				first[0]?.reason === "412 account suspended" && first[1]?.reason === "402 credits depleted" &&
				session.snapshot.pools[0]?.exhaustedCount === 2 && reader.setCalls.length === 0);
			await turn(reader);
			check("shared activation: skips externally exhausted login and A", rtOf(reader).installed?.name === "B");
			await writer.controller.enableExhausted(writer.ctx, "fireworks", "A");
			await writer.controller.pinEntry(writer.ctx, "fireworks", "A");
			await fail(writer, "412 Account is suspended");
			check("shared TUI: newer reason replaces cached reason", rows()[1]?.reason === "412 account suspended");
			await writer.controller.enableExhausted(writer.ctx, "fireworks");
			check("shared TUI: external re-enable removes both benches", rows().every((row) => row.state === "live"));
			await turn(reader);
			check("shared activation: re-enabled login takes priority again", rtOf(reader).installed?.name === "__stored_login__");
			const foreign = benchedState(LOGIN_KEY_2);
			foreign.providers.fireworks.exhausted.A = { at: 5, reason: "other credential", pool: "keys", fingerprint: keyFingerprint("replacement") };
			writeFileSync(files.stateFile, JSON.stringify(foreign));
			check("shared TUI: a differently fingerprinted record cannot bench the old value or be erased by refresh",
				rows().every((row) => row.state === "live") && !!readState(files.stateFile).providers.fireworks.exhausted.A);
		}

		{
			const files = scenario("unsaved-login", loginPool(poolKeys));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			writeFileSync(`${files.stateFile}.lock`, `${process.pid}\n`);
			await fail(mock, "412 Account is suspended");
			rmSync(`${files.stateFile}.lock`);
			check("shared sync: discovery keeps unsaved login exhaustion after a failed write",
				poolOf(mock)?.exhaustedCount === 1 && rtOf(mock).storedLogin?.exhausted?.status === 412);
		}

		{
			scenario("shared-pinned", loginPool(poolKeys));
			const reader = loginMock({ type: "api_key", key: LOGIN_KEY });
			const writer = loginMock({ type: "api_key", key: LOGIN_KEY });
			for (const mock of [reader, writer]) {
				await start(mock);
				await mock.controller.pinEntry(mock.ctx, "fireworks", "A");
			}
			await fail(writer, "402 Payment Required");
			await turn(reader);
			check("shared activation: an exhausted pin cannot transfer to B and bypass a live login",
				!rtOf(reader).pinned && rtOf(reader).installed?.name === "__stored_login__");
		}

		// 14.1: funded /login key is in effect, with no overlay at all.
		{
			const files = scenario("login-first", loginPool(poolKeys));
			const configSnapshot = readFileSync(files.configFile, "utf8");
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			const rt = rtOf(mock);
			check(
				"login: pi's stored /login key is in effect and no runtime overlay is installed",
				mock.setCalls.length === 0 &&
					mock.removeCalls.length === 0 &&
					rt?.installed?.name === "__stored_login__" &&
					rt.installed.owned === false &&
					rt.currentIndex === -1 &&
					rt.storedLogin?.value === LOGIN_KEY &&
					rt.storedLogin.exhausted === undefined,
				JSON.stringify({ sets: mock.setCalls, removes: mock.removeCalls, installed: rt?.installed, currentIndex: rt?.currentIndex }),
			);
			check(
				"login: pi's credential store is only read, never written",
				mock.storeCalls.reads > 0 && mock.storeCalls.modifies === 0,
				JSON.stringify(mock.storeCalls),
			);
			const stateText = existsSync(files.stateFile) ? readFileSync(files.stateFile, "utf8") : "";
			check(
				"login: neither pi-keygate.json nor the state file nor a notice ever holds the /login key",
				readFileSync(files.configFile, "utf8") === configSnapshot &&
					!stateText.includes(LOGIN_KEY) &&
					!JSON.stringify(mock.notifications).includes(LOGIN_KEY),
				redact(JSON.stringify({ stateText, notifications: mock.notifications })),
			);
			const discovered = poolOf(mock);
			check(
				"login: discovery reports the /login source, its masked key and a live count that includes it",
				discovered?.activeSource === "login" &&
					discovered.activeMasked === "••••9f3a" &&
					discovered.activeName === "auth.json" &&
					discovered.liveCount === 3 &&
					discovered.exhaustedCount === 0,
				JSON.stringify(discovered),
			);
		}

		// 14.2: credit exhaustion -> fingerprint record -> pool key #1.
		{
			const files = scenario("login-exhausts", loginPool(poolKeys));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			await fail(mock, "402 Payment Required");
			const stateText = readFileSync(files.stateFile, "utf8");
			const record = readState(files.stateFile)?.providers?.fireworks?.exhausted?.__stored_login__;
			check(
				"login: credit exhaustion is recorded under the virtual entry, by fingerprint only",
				record?.pool === "login" &&
					record.fingerprint === keyFingerprint(LOGIN_KEY) &&
					record.status === 402 &&
					!/opaque-login/.test(stateText),
				JSON.stringify({ record, stateText }),
			);
			check(
				"login: ...and keygate switches straight to pool key #1",
				deepEqual(installedValues(mock), ["opaque-pool-aaaa"]) && rtOf(mock)?.installed?.name === "A",
				JSON.stringify(mock.setCalls),
			);
			check(
				"login: the rotation notice names the switch from /login into the pool",
				mock.notifications.some((entry) => entry.message.includes("fireworks auth.json → A (quota, 2 left)")),
				JSON.stringify(mock.notifications),
			);
			check(
				"login: the benched /login key is not counted as live, and is counted as exhausted",
				poolOf(mock)?.liveCount === 2 && poolOf(mock)?.exhaustedCount === 1 && poolOf(mock)?.activeSource === "pool",
				JSON.stringify(poolOf(mock)),
			);
		}

		// 14.3: restart keeps it benched forever; a different /login key auto-clears it.
		{
			const files = scenario("login-restart", loginPool(poolKeys));
			const first = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(first);
			await fail(first, "402 Payment Required");
			const restored = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(restored);
			check(
				"login: a restart keeps the /login key benched and uses the pool",
				deepEqual(installedValues(restored), ["opaque-pool-aaaa"]) && rtOf(restored)?.installed?.name === "A",
				JSON.stringify({ sets: restored.setCalls, installed: rtOf(restored)?.installed }),
			);
			const replaced = loginMock({ type: "api_key", key: LOGIN_KEY_2 });
			await start(replaced);
			check(
				"login: a different /login key auto-clears the old exhaustion and is used first",
				replaced.setCalls.length === 0 &&
					rtOf(replaced)?.installed?.name === "__stored_login__" &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted?.__stored_login__ === undefined,
				JSON.stringify({ sets: replaced.setCalls, state: readState(files.stateFile) }),
			);
		}

		// 14.4: a /login key that is already in the pool is not a second source.
		{
			scenario("login-duplicate", loginPool([{ name: "A", value: LOGIN_KEY }, { name: "B", value: "opaque-pool-bbbb" }]));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			const discovered = poolOf(mock);
			check(
				"login: a /login key that is already in the pool is not counted twice",
				deepEqual(installedValues(mock), [LOGIN_KEY]) && discovered?.activeSource === "pool" && discovered.liveCount === 2,
				JSON.stringify({ sets: mock.setCalls, discovered }),
			);
		}

		// 14.5: no usable /login key (or an unreadable store) is simply pool-first.
		{
			scenario("login-absent", loginPool(poolKeys));
			for (const [label, credential] of [
				["no /login key", undefined],
				["the anonymous placeholder", { type: "api_key", key: "-" }],
				["an empty key", { type: "api_key", key: "" }],
			]) {
				const mock = loginMock(credential);
				await start(mock);
				check(
					`login: ${label} falls back to pool key #1 without an error`,
					deepEqual(installedValues(mock), ["opaque-pool-aaaa"]) &&
						rtOf(mock)?.installed?.name === "A" &&
						rtOf(mock)?.storedLogin === undefined &&
						!mock.notifications.some((entry) => entry.kind === "error"),
					JSON.stringify({ sets: mock.setCalls, notifications: mock.notifications }),
				);
			}
			// A stored OAuth login is not a key, and a keys pool must not take it over by default.
			writePiAuth(undefined);
			const withOAuth = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: makeOAuth() },
			});
			await start(withOAuth);
			check(
				"login: a stored OAuth login is never taken as a /login API key or overwritten without takeoverOAuth",
				installedValues(withOAuth).length === 0 &&
					rtOf(withOAuth)?.storedLogin === undefined &&
					rtOf(withOAuth)?.installed === undefined &&
					withOAuth.stored.get("fireworks")?.type === "oauth",
				JSON.stringify({ sets: withOAuth.setCalls, installed: rtOf(withOAuth)?.installed, stored: withOAuth.stored.get("fireworks") }),
			);
			scenario("login-oauth-takeover", { leases: false, providers: [{ name: "fireworks", keys: poolKeys, takeoverOAuth: true }] });
			writePiAuth(undefined);
			const takeover = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: makeOAuth() },
			});
			await start(takeover);
			check(
				"login: takeoverOAuth: true still lets a keys pool install over a stored OAuth login",
				deepEqual(installedValues(takeover), ["opaque-pool-aaaa"]) && rtOf(takeover)?.storedLogin === undefined,
				JSON.stringify({ sets: takeover.setCalls, installed: rtOf(takeover)?.installed }),
			);
			const unreadable = loginMock({ type: "api_key", key: LOGIN_KEY });
			unreadable.registry.runtime.credentials.read = async () => {
				throw new Error("store unreadable");
			};
			await start(unreadable);
			check(
				"login: an unreadable credential store falls back to pool key #1",
				deepEqual(installedValues(unreadable), ["opaque-pool-aaaa"]) && rtOf(unreadable)?.installed?.name === "A",
				JSON.stringify(unreadable.setCalls),
			);
		}

		// 14.6: useStoredLoginFirst false is the classic pool-first behaviour.
		{
			scenario("login-off-global", { ...loginPool(poolKeys), useStoredLoginFirst: false });
			const globally = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(globally);
			check(
				"login: useStoredLoginFirst false installs pool key #1 immediately and never reads pi's store",
				deepEqual(installedValues(globally), ["opaque-pool-aaaa"]) && globally.storeCalls.reads === 0,
				JSON.stringify({ sets: globally.setCalls, store: globally.storeCalls }),
			);
			scenario("login-off-pool", loginPool(poolKeys, { useStoredLoginFirst: false }));
			const perPool = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(perPool);
			check(
				"login: a per-provider override of false does the same",
				deepEqual(installedValues(perPool), ["opaque-pool-aaaa"]) && perPool.storeCalls.reads === 0,
				JSON.stringify({ sets: perPool.setCalls, store: perPool.storeCalls }),
			);
		}

		// 14.7: re-enabling returns the /login key to first priority.
		{
			const files = scenario("login-reenable", loginPool(poolKeys));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			await fail(mock, "402 Payment Required");
			const enabled = await mock.controller.enableExhausted(mock.ctx, "fireworks", "/login");
			check(
				"login: naming the /login entry re-enables it and hands pi back to its own key",
				enabled.ok === true &&
					enabled.cleared === 1 &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted?.__stored_login__ === undefined &&
					mock.removeCalls.length === 1 &&
					rtOf(mock)?.installed?.name === "__stored_login__",
				JSON.stringify({ enabled, removes: mock.removeCalls, installed: rtOf(mock)?.installed }),
			);
		}
		{
			const files = scenario("login-reenable-all", loginPool(poolKeys));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			await fail(mock, "402 Payment Required");
			const enabled = await mock.controller.enableExhausted(mock.ctx, "fireworks");
			check(
				"login: --all clears the /login record too and returns it to first priority",
				enabled.ok === true &&
					enabled.cleared === 1 &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted?.__stored_login__ === undefined &&
					rtOf(mock)?.installed?.name === "__stored_login__",
				JSON.stringify({ enabled, installed: rtOf(mock)?.installed }),
			);
		}

		// 14.8: a temporary failure benches the /login key for the session only.
		{
			const files = scenario("login-temporary", loginPool(poolKeys));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			await fail(mock, "401 Unauthorized");
			check(
				"login: a temporary auth failure rotates into pool key #1 and writes no state record",
				deepEqual(installedValues(mock), ["opaque-pool-aaaa"]) &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted === undefined,
				JSON.stringify({ sets: mock.setCalls, state: readState(files.stateFile) }),
			);
			await turn(mock);
			check(
				"login: ...and the /login key stays benched for the rest of the session",
				mock.removeCalls.length === 0 && mock.setCalls.length === 1 && rtOf(mock)?.installed?.name === "A",
				JSON.stringify({ removes: mock.removeCalls, sets: mock.setCalls, installed: rtOf(mock)?.installed }),
			);
			await mock.controller.reloadAll(mock.ctx, { resume: true });
			check(
				"login: ...including across an explicit reload",
				mock.setCalls.at(-1)?.apiKey === "opaque-pool-aaaa" && rtOf(mock)?.installed?.name === "A" && rtOf(mock)?.storedLogin?.exhausted !== undefined,
				JSON.stringify({ sets: mock.setCalls, installed: rtOf(mock)?.installed }),
			);
			const removesBefore = mock.removeCalls.length;
			const enabled = await mock.controller.enableExhausted(mock.ctx, "fireworks", "/login");
			check(
				"login: re-enabling brings the /login key back within the session",
				enabled.ok === true && enabled.cleared === 1 && mock.removeCalls.length === removesBefore + 1 && rtOf(mock)?.installed?.name === "__stored_login__",
				JSON.stringify({ enabled, removes: mock.removeCalls, installed: rtOf(mock)?.installed }),
			);
		}
		{
			scenario("login-temporary-new-key", loginPool(poolKeys));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			await fail(mock, "401 Unauthorized");
			setLogin(mock, { type: "api_key", key: LOGIN_KEY_2 });
			await turn(mock);
			check(
				"login: a session bench is keyed to the key that failed, so a new /login key is used at once",
				mock.removeCalls.length === 1 && rtOf(mock)?.installed?.name === "__stored_login__" && rtOf(mock)?.storedLogin?.value === LOGIN_KEY_2,
				JSON.stringify({ removes: mock.removeCalls, installed: rtOf(mock)?.installed }),
			);
		}

		// 14.9: a manual pin wins until it fails.
		{
			scenario("login-pin", loginPool(poolKeys));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			const refused = await mock.controller.pinEntry(mock.ctx, "fireworks", "/login");
			check(
				"login: pinning the /login key is refused",
				refused.ok === false && /auth\.json/.test(refused.error ?? "") && mock.setCalls.length === 0,
				JSON.stringify({ refused, sets: mock.setCalls }),
			);
			const pinned = await mock.controller.pinEntry(mock.ctx, "fireworks", "B");
			await turn(mock);
			check(
				"login: a manual pin installs the pool key and survives a turn boundary",
				pinned.ok === true &&
					mock.setCalls.at(-1)?.apiKey === "opaque-pool-bbbb" &&
					rtOf(mock)?.installed?.name === "B" &&
					rtOf(mock)?.pinned === true &&
					mock.removeCalls.length === 0,
				JSON.stringify({ pinned, removes: mock.removeCalls, installed: rtOf(mock)?.installed }),
			);
			await fail(mock, "401 Unauthorized");
			check(
				"login: a failure releases the pin and the /login key is first again",
				rtOf(mock)?.pinned === false &&
					rtOf(mock)?.installed?.name === "__stored_login__" &&
					mock.removeCalls.length === 1 &&
					mock.notifications.some((entry) => entry.message.includes("fireworks B → auth.json (unauthorized, 2 left)")),
				JSON.stringify({ removes: mock.removeCalls, installed: rtOf(mock)?.installed, notifications: mock.notifications }),
			);
		}

		// 14.10: /logout mid-session, and re-reading pi's store every turn.
		{
			scenario("login-logout", loginPool(poolKeys));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			const readsBefore = mock.storeCalls.reads;
			await turn(mock);
			check(
				"login: each turn re-reads pi's store, so a changed /login key needs no restart",
				mock.storeCalls.reads > readsBefore && mock.removeCalls.length === 0 && mock.setCalls.length === 0,
				JSON.stringify({ reads: mock.storeCalls.reads, readsBefore }),
			);
			setLogin(mock, undefined);
			await turn(mock);
			check(
				"login: a /logout mid-session seamlessly switches to pool key #1",
				deepEqual(installedValues(mock), ["opaque-pool-aaaa"]) && rtOf(mock)?.installed?.name === "A" && rtOf(mock)?.storedLogin === undefined,
				JSON.stringify({ sets: mock.setCalls, installed: rtOf(mock)?.installed }),
			);
		}

		// 14.11: everything exhausted leaves no overlay behind and names /login.
		{
			const files = scenario("login-all-exhausted", loginPool([{ name: "A", value: "opaque-pool-aaaa" }]));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			await fail(mock, "402 Payment Required");
			await fail(mock, "402 Payment Required");
			const state = readState(files.stateFile);
			check(
				"login: with /login and every pool key exhausted, no overlay stays and the error is surfaced",
				mock.removeCalls.includes("fireworks") &&
					rtOf(mock)?.installed === undefined &&
					state?.providers?.fireworks?.exhausted?.__stored_login__ !== undefined &&
					state?.providers?.fireworks?.exhausted?.A !== undefined &&
					mock.notifications.some((entry) => entry.kind === "error" && entry.message.includes("exhausted") && entry.message.includes("auth.json")),
				JSON.stringify({ removes: mock.removeCalls, state, notifications: mock.notifications }),
			);
		}


		// 14.12: the setting itself — keys pools only, inherit by removing it.
		{
			const files = scenario("login-settings", {
				leases: false,
				providers: [
					{ name: "fireworks", keys: poolKeys },
					{
						name: "openai",
						accounts: [{ name: "a1", credential: { type: "oauth", access: "a", refresh: "r", expires: 9_000_000_000_000 } }],
					},
				],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks"), openai: defaultProvider("openai") } });
			const refused = await mock.controller.setProviderSetting(mock.ctx, "openai", { useStoredLoginFirst: true });
			check(
				"login settings: useStoredLoginFirst is refused on an accounts pool and never written",
				refused.ok === false &&
					/useStoredLoginFirst/.test(refused.error ?? "") &&
					readConfig(files.configFile).providers[1].useStoredLoginFirst === undefined,
				JSON.stringify({ refused, pool: readConfig(files.configFile).providers[1] }),
			);
			const off = await mock.controller.setProviderSetting(mock.ctx, "fireworks", { useStoredLoginFirst: false });
			check(
				"login settings: a keys pool saves the override",
				off.ok === true && readConfig(files.configFile).providers[0].useStoredLoginFirst === false,
				JSON.stringify({ off, pool: readConfig(files.configFile).providers[0] }),
			);
			const inherit = await mock.controller.setProviderSetting(mock.ctx, "fireworks", { useStoredLoginFirst: undefined });
			check(
				"login settings: undefined removes the override so the pool inherits again",
				inherit.ok === true && readConfig(files.configFile).providers[0].useStoredLoginFirst === undefined,
				JSON.stringify({ inherit, pool: readConfig(files.configFile).providers[0] }),
			);
			const invalid = await mock.controller.setProviderSetting(mock.ctx, "fireworks", { useStoredLoginFirst: "yes" });
			check(
				"login settings: a non-boolean override is refused",
				invalid.ok === false && /useStoredLoginFirst/.test(invalid.error ?? "") && readConfig(files.configFile).providers[0].useStoredLoginFirst === undefined,
				JSON.stringify({ invalid, pool: readConfig(files.configFile).providers[0] }),
			);
			const global = await mock.controller.setGlobalSetting(mock.ctx, { useStoredLoginFirst: false });
			check(
				"login settings: the global toggle is saved and mirrored into the live config",
				global.ok === true &&
					readConfig(files.configFile).useStoredLoginFirst === false &&
					mock.controller.getConfig()?.useStoredLoginFirst === false,
				JSON.stringify({ global, config: readConfig(files.configFile) }),
			);
		}


		// 14.13: while a pool key is installed, pi's store answers with the OVERRIDE — keygate
		// must still see pi's stored /login key (and notice a new one).
		{
			const files = scenario("login-overlay-hides-stored-key", loginPool(poolKeys), { state: benchedState(LOGIN_KEY) });
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			check(
				"login: a pool overlay in place does not hide a benched /login key",
				rtOf(mock)?.installed?.name === "A" &&
					rtOf(mock)?.storedLogin?.value === LOGIN_KEY &&
					rtOf(mock)?.storedLogin.exhausted !== undefined &&
					poolOf(mock)?.exhaustedCount === 1 &&
					poolOf(mock)?.activeSource === "pool",
				JSON.stringify({ installed: rtOf(mock)?.installed, login: rtOf(mock)?.storedLogin?.exhausted, pool: poolOf(mock) }),
			);
		}
		{
			const files = scenario("login-new-key-under-overlay", loginPool(poolKeys), { state: benchedState(LOGIN_KEY) });
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			setLogin(mock, { type: "api_key", key: LOGIN_KEY_2 });
			await turn(mock);
			check(
				"login: a new /login key is noticed while a pool key is installed, and is used at once",
				mock.removeCalls.length === 1 &&
					rtOf(mock)?.installed?.name === "__stored_login__" &&
					rtOf(mock)?.storedLogin?.value === LOGIN_KEY_2 &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted?.__stored_login__ === undefined,
				JSON.stringify({ removes: mock.removeCalls, installed: rtOf(mock)?.installed, state: readState(files.stateFile) }),
			);
		}


		// 14.14: recovery after a rejected switch must hand pi back to its own key — never
		// install the /login secret as an overlay.
		{
			scenario("login-recover-switch", loginPool(poolKeys));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			const originalSet = mock.registry.runtime.setRuntimeApiKey.bind(mock.registry.runtime);
			let failNext = false;
			mock.registry.runtime.setRuntimeApiKey = async (providerId, apiKey) => {
				// pi switches the overlay BEFORE it synchronizes, then the switch is rejected.
				await originalSet(providerId, apiKey);
				if (failNext) {
					failNext = false;
					throw new Error("credential synchronization failed");
				}
			};
			await start(mock);
			failNext = true;
			await fail(mock, "401 Unauthorized");
			check(
				"login: a rejected switch away from /login never installs the /login secret as an overlay",
				!mock.setCalls.some((call) => call.apiKey === LOGIN_KEY) &&
					mock.removeCalls.includes("fireworks") &&
					rtOf(mock)?.installed === undefined,
				redact(JSON.stringify({ sets: installedValues(mock), removes: mock.removeCalls, installed: rtOf(mock)?.installed })),
			);
			await turn(mock);
			check(
				"login: ...and the next turn follows the bench onto pool key A, still without the /login secret in an overlay",
				rtOf(mock)?.installed?.name === "A" && !mock.setCalls.some((call) => call.apiKey === LOGIN_KEY),
				redact(JSON.stringify({ sets: installedValues(mock), installed: rtOf(mock)?.installed })),
			);
		}

		// 14.15: re-enabling /login touches the /login bench only.
		{
			const state = benchedState(LOGIN_KEY);
			state.providers.fireworks.exhausted.B = { at: 1, reason: "402 credits depleted", pool: "keys", status: 402 };
			const files = scenario("login-enable-scope", loginPool(poolKeys), { state });
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			const enabled = await mock.controller.enableExhausted(mock.ctx, "fireworks", "/login");
			check(
				"login: re-enabling /login leaves every pool bench alone",
				enabled.ok === true &&
					enabled.cleared === 1 &&
					rtOf(mock)?.keys[1]?.exhausted?.status === 402 &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted?.B?.status === 402 &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted?.__stored_login__ === undefined &&
					rtOf(mock)?.installed?.name === "__stored_login__",
				JSON.stringify({ enabled, b: rtOf(mock)?.keys[1]?.exhausted, state: readState(files.stateFile) }),
			);
		}

		// 14.16: handing back to /login gives the pool key's lease up.
		{
			scenario("login-lease-release", { leases: true, providers: [{ name: "fireworks", keys: poolKeys }] });
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			const pinned = await mock.controller.pinEntry(mock.ctx, "fireworks", "B");
			const leased = rtOf(mock)?.claimedName;
			await fail(mock, "401 Unauthorized");
			check(
				"login: handing back to /login releases the pool key's lease",
				pinned.ok === true &&
					leased === "B" &&
					rtOf(mock)?.installed?.name === "__stored_login__" &&
					rtOf(mock)?.claimedName === undefined,
				JSON.stringify({ pinned, leased, installed: rtOf(mock)?.installed, claimed: rtOf(mock)?.claimedName }),
			);
		}

		// 14.17: a session-only bench ends with its session.
		{
			scenario("login-session-boundary", loginPool(poolKeys));
			const mock = loginMock({ type: "api_key", key: LOGIN_KEY });
			await start(mock);
			await fail(mock, "401 Unauthorized");
			await start(mock);
			check(
				"login: a session bench does not outlive its session",
				rtOf(mock)?.installed?.name === "__stored_login__" && mock.removeCalls.length === 1,
				JSON.stringify({ removes: mock.removeCalls, installed: rtOf(mock)?.installed }),
			);
		}
	}

	// -----------------------------------------------------------------------
	// 15. Runtime review fixes (H1-H8, M1-M8, lower severity)
	// -----------------------------------------------------------------------
	{
		const POOL_A = "opaque-pool-aaaa";
		const POOL_B = "opaque-pool-bbbb";
		const OPAQUE_LOGIN = "opaque-login-key-9f3a";
		const oauthProvider = (id = "openai") => ({ id, auth: { apiKey: {}, oauth: {} } });
		const poolConfig = (keys, poolExtra = {}, topExtra = {}) => ({
			leases: false,
			...topExtra,
			providers: [{ name: "fireworks", keys, ...poolExtra }],
		});
		const writeAuth = (credential, agentDir = process.env.PI_CODING_AGENT_DIR) => {
			if (!agentDir) throw new Error("no fixture agent dir");
			const authFile = join(agentDir, "auth.json");
			if (credential === undefined) rmSync(authFile, { force: true });
			else writeFileSync(authFile, JSON.stringify({ fireworks: credential, openai: credential }, null, 2));
		};
		const startSession = (mock) => mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const startTurn = (mock) => mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);

		// H1: concurrent API-key login must survive the OAuth modify guard.
		{
			scenario("h1-concurrent-api-key", {
				providers: [{ name: "openai", accounts: [{ name: "A", credential: makeOAuth({ accountId: "A", access: "opaque-a", refresh: "r-a" }) }] }],
			});
			let mock;
			mock = makeMock({
				providers: { openai: oauthProvider() },
				stored: {},
				activeProvider: "openai",
				beforeModify(providerId) {
					mock.setStored(providerId, { type: "api_key", key: "opaque-concurrent-api-key" });
				},
			});
			await startSession(mock);
			const stored = mock.stored.get("openai");
			check(
				"H1: OAuth install keeps a concurrent API-key login",
				stored?.type === "api_key" && stored.key === "opaque-concurrent-api-key" && mock.controller.getRuntimes().get("openai")?.installed === undefined,
				JSON.stringify({ stored, installed: mock.controller.getRuntimes().get("openai")?.installed }),
			);
		}

		// H2: mid-session switch to OAuth is not overwritten by a keys pool without takeoverOAuth.
		{
			scenario("h2-mid-session-oauth", poolConfig([{ name: "A", value: POOL_A }]));
			writeAuth({ type: "api_key", key: OPAQUE_LOGIN });
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: { type: "api_key", key: OPAQUE_LOGIN } },
			});
			await startSession(mock);
			const liveOAuth = makeOAuth({ access: "opaque-oauth-access", refresh: "opaque-oauth-refresh", accountId: "oauth-acct" });
			mock.setStored("fireworks", liveOAuth);
			writeAuth(liveOAuth);
			await startTurn(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			check(
				"H2: mid-session OAuth login is not overwritten by the keys pool",
				mock.setCalls.length === 0 && runtime?.installed === undefined && mock.stored.get("fireworks")?.type === "oauth",
				JSON.stringify({ sets: mock.setCalls, installed: runtime?.installed, stored: mock.stored.get("fireworks") }),
			);
		}
		{
			scenario("h2-oauth-over-pool-overlay", poolConfig([{ name: "A", value: POOL_A }], {}, { useStoredLoginFirst: false }));
			writeAuth({ type: "api_key", key: OPAQUE_LOGIN });
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: { type: "api_key", key: OPAQUE_LOGIN } },
			});
			await startSession(mock);
			const liveOAuth = makeOAuth({ access: "opaque-oauth-access", refresh: "opaque-oauth-refresh", accountId: "oauth-acct" });
			mock.setStored("fireworks", liveOAuth);
			writeAuth(liveOAuth);
			await startTurn(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			check(
				"H2: an installed keys-pool overlay is relinquished when pi changes to OAuth",
				mock.setCalls.length === 1 && mock.removeCalls.includes("fireworks") && runtime?.installed === undefined && mock.stored.get("fireworks")?.type === "oauth",
				JSON.stringify({ sets: mock.setCalls, removes: mock.removeCalls, installed: runtime?.installed }),
			);
		}

		// H3: an env-backed /login key keeps its fingerprint when the reader switches to auth.json.
		{
			const ENV_NAME = "KG_RT_LOGIN_ENV_KEY";
			const ENV_KEY = "opaque-env-login-5c2e";
			process.env[ENV_NAME] = ENV_KEY;
			try {
				const files = scenario("h3-env-backed-login", poolConfig([{ name: "A", value: POOL_A }]));
				writeAuth({ type: "api_key", key: `$${ENV_NAME}` });
				const mock = makeMock({
					providers: { fireworks: defaultProvider("fireworks") },
					activeProvider: "fireworks",
					stored: { fireworks: { type: "api_key", key: ENV_KEY } },
				});
				await startSession(mock);
				await mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
				await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
				await startTurn(mock);
				const runtime = mock.controller.getRuntimes().get("fireworks");
				const state = readState(files.stateFile);
				check(
					"H3: env-backed /login exhaustion survives the auth.json reader switch",
					state?.providers?.fireworks?.exhausted?.__stored_login__?.fingerprint === keyFingerprint(ENV_KEY) &&
						runtime?.installed?.name === "A" &&
						runtime?.storedLogin?.exhausted?.fingerprint === keyFingerprint(ENV_KEY),
					JSON.stringify({ state, installed: runtime?.installed, storedLogin: runtime?.storedLogin }),
				);
			} finally {
				delete process.env[ENV_NAME];
			}
		}

		// H4: pi's /login secret is not forwarded to a configured quota endpoint.
		{
			scenario(
				"h4-login-secret-quota",
				poolConfig(
					[{ name: "A", value: POOL_A }],
					{
						quota: {
							from: ["endpoint"],
							endpoint: { url: "https://quota.example.test/usage", authFrom: "key" },
							quotas: [{ id: "w", usedPct: "p" }],
						},
					},
				),
			);
			writeAuth({ type: "api_key", key: OPAQUE_LOGIN });
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: { type: "api_key", key: OPAQUE_LOGIN } },
			});
			const originalFetch = globalThis.fetch;
			const requests = [];
			globalThis.fetch = async (url, init) => {
				requests.push({ url: String(url), headers: init?.headers ?? {} });
				return {
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({ p: 10 }),
					text: async () => JSON.stringify({ p: 10 }),
				};
			};
			try {
				await startSession(mock);
				await new Promise((resolve) => setTimeout(resolve, 10));
				await mock.controller.refreshQuota(mock.ctx, { force: true });
				check(
					"H4: stored /login secret is never sent to a quota endpoint",
					requests.length === 0,
					JSON.stringify(requests.map((entry) => entry.headers)),
				);
				await mock.controller.setGlobalSetting(mock.ctx, { useStoredLoginFirst: false });
				await startTurn(mock);
				await mock.controller.refreshQuota(mock.ctx, { force: true });
				check(
					"H4: ...while the matching pool key is still probed",
					requests.length > 0 &&
						requests.some((entry) => JSON.stringify(entry.headers).includes(POOL_A)) &&
						requests.every((entry) => !JSON.stringify(entry.headers).includes(OPAQUE_LOGIN)),
					JSON.stringify(requests.map((entry) => entry.headers)),
				);
			} finally {
				globalThis.fetch = originalFetch;
			}
		}

		// H6: an unmatched live OAuth login invalidates stale attribution.
		{
			scenario("h6-unmatched-invalidates", {
				providers: [
					{
						name: "openai",
						accounts: [
							{ name: "A", credential: makeOAuth({ accountId: "A", access: "opaque-a", refresh: "r-a", expires: 9_000_000_000_000 }) },
							{ name: "B", credential: makeOAuth({ accountId: "B", access: "opaque-b", refresh: "r-b", expires: 9_000_000_000_001 }) },
						],
					},
				],
			});
			const mock = makeMock({
				providers: { openai: oauthProvider() },
				stored: { openai: makeOAuth({ accountId: "A", access: "opaque-a", refresh: "r-a", expires: 9_000_000_000_000 }) },
				activeProvider: "openai",
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("openai");
			const installedBefore = runtime?.installed?.name;
			mock.setStored("openai", makeOAuth({ accountId: "X", access: "opaque-x", refresh: "r-x", expires: 9_000_000_000_500 }));
			await startTurn(mock);
			check(
				"H6: unmatched live OAuth login invalidates the installed identity",
				installedBefore === "A" && runtime?.installed === undefined && mock.stored.get("openai")?.accountId === "X",
				JSON.stringify({ installedBefore, installed: runtime?.installed, stored: mock.stored.get("openai") }),
			);
			await mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
			await mock.call("message_end", errorMessage("openai", "402 Payment Required"), mock.ctx);
			check(
				"H6: unknown-account failures are not charged to A or failed over",
				runtime?.keys[0]?.exhausted === undefined &&
					runtime?.keys[0]?.failures === 0 &&
					mock.setCalls.length === 0 &&
					mock.stored.get("openai")?.accountId === "X",
				JSON.stringify({ keys: runtime?.keys.map((key) => [key.name, key.exhausted, key.failures]), sets: mock.setCalls, stored: mock.stored.get("openai") }),
			);
		}

		// H7: an owned:false adopted account still captures a final refresh at shutdown.
		{
			const files = scenario("h7-owned-false-shutdown", {
				providers: [{ name: "openai", accounts: [{ name: "A", credential: makeOAuth({ accountId: "A", access: "opaque-old", refresh: "r-old", expires: 100 }) }] }],
			});
			const mock = makeMock({
				providers: { openai: oauthProvider() },
				stored: { openai: makeOAuth({ accountId: "A", access: "opaque-live1", refresh: "r-live1", expires: 9_000_000_000_000 }) },
				activeProvider: "openai",
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("openai");
			const adoptedOwned = runtime?.installed?.owned;
			mock.setStored("openai", makeOAuth({ accountId: "A", access: "opaque-live2", refresh: "r-live2", expires: 9_000_000_000_001 }));
			await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
			const saved = readConfig(files.configFile).providers[0].accounts[0];
			check(
				"H7: shutdown captures a rotated refresh token even when the installed login was not owned",
				adoptedOwned === false && saved.credential.refresh === "r-live2" && saved.credential.access === "opaque-live2",
				JSON.stringify({ adoptedOwned, saved: saved.credential }),
			);
		}

		// H8: a foreign runtime overlay is neither overwritten nor removed.
		{
			scenario("h8-foreign-overlay", poolConfig([{ name: "A", value: POOL_A }]));
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.registry.runtime.setRuntimeApiKey("fireworks", "opaque-foreign-key");
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const untouched = mock.setCalls.length === 1 && runtime?.installed === undefined;
			const reset = await mock.controller.resetAll(mock.ctx);
			await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
			check(
				"H8: foreign runtime overlay survives activation, reset and shutdown",
				untouched &&
					reset.ok === true &&
					mock.setCalls.length === 1 &&
					mock.removeCalls.length === 0 &&
					mock.registry.runtime.credentials.hasRuntimeApiKey("fireworks"),
				JSON.stringify({ sets: mock.setCalls, removes: mock.removeCalls, reset, installed: runtime?.installed }),
			);
		}

		// M1: failed cleanup makes reset fail and leaves the overlay tracked for shutdown.
		{
			scenario("m1-reset-remove-failure", poolConfig([{ name: "A", value: POOL_A }]));
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			const originalRemove = mock.registry.runtime.removeRuntimeApiKey.bind(mock.registry.runtime);
			let failRemove = true;
			let attempts = 0;
			mock.registry.runtime.removeRuntimeApiKey = async (providerId) => {
				attempts += 1;
				if (failRemove) {
					failRemove = false;
					throw new Error("remove failed");
				}
				await originalRemove(providerId);
			};
			await startSession(mock);
			const reset = await mock.controller.resetAll(mock.ctx);
			const overlayStill = mock.registry.runtime.credentials.hasRuntimeApiKey("fireworks");
			const attemptsAfterReset = attempts;
			await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
			check(
				"M1: reset reports failure on removal error and shutdown retries it",
				reset.ok === false &&
					/could not remove/.test(reset.error ?? "") &&
					overlayStill &&
					attemptsAfterReset === 1 &&
					attempts === 2 &&
					!mock.registry.runtime.credentials.hasRuntimeApiKey("fireworks"),
				JSON.stringify({ reset, overlayStill, attempts, removes: mock.removeCalls }),
			);
		}
		// M1: an async install resolving after reset must be discarded.
		{
			scenario("m1-inflight-install", poolConfig([{ name: "A", value: POOL_A }]));
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			const originalSet = mock.registry.runtime.setRuntimeApiKey.bind(mock.registry.runtime);
			let releaseSet;
			let entered = false;
			mock.registry.runtime.setRuntimeApiKey = async (providerId, apiKey) => {
				await originalSet(providerId, apiKey);
				entered = true;
				await new Promise((resolve) => {
					releaseSet = resolve;
				});
			};
			const startPromise = startSession(mock);
			for (let i = 0; i < 100 && !releaseSet; i++) await new Promise((resolve) => setTimeout(resolve, 1));
			const reset = await mock.controller.resetAll(mock.ctx);
			releaseSet?.();
			await startPromise;
			const runtime = mock.controller.getRuntimes().get("fireworks");
			check(
				"M1: an in-flight installation cannot stick after reset",
				entered &&
					reset.ok === true &&
					!mock.registry.runtime.credentials.hasRuntimeApiKey("fireworks") &&
					mock.removeCalls.includes("fireworks") &&
					runtime?.installed === undefined,
				JSON.stringify({ reset, removes: mock.removeCalls, installed: runtime?.installed }),
			);
		}

		// M2: an old OAuth response cannot exhaust a reloaded keys pool's replacement key.
		{
			const files = scenario("m2-stale-oauth-response", {
				providers: [{ name: "openai", accounts: [{ name: "A", credential: makeOAuth({ accountId: "A", access: "opaque-oa", refresh: "r-oa", expires: 9_000_000_000_000 }) }] }],
			});
			const mock = makeMock({
				providers: { openai: oauthProvider() },
				stored: { openai: makeOAuth({ accountId: "A", access: "opaque-oa", refresh: "r-oa", expires: 9_000_000_000_000 }) },
				activeProvider: "openai",
			});
			await startSession(mock);
			await mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
			writeFileSync(
				files.configFile,
				JSON.stringify({ providers: [{ name: "openai", takeoverOAuth: true, keys: [{ name: "A", value: "opaque-new-pool-key" }] }] }, null, 2),
			);
			await mock.controller.reloadAll(mock.ctx, { resume: true });
			const reloaded = mock.controller.getRuntimes().get("openai");
			await mock.call("message_end", errorMessage("openai", "402 Payment Required"), mock.ctx);
			const state = readState(files.stateFile);
			check(
				"M2: stale OAuth response never exhausts the replacement API key",
				reloaded?.kind === "keys" &&
					reloaded.keys[0]?.exhausted === undefined &&
					reloaded.keys[0]?.failures === 0 &&
					state?.providers?.openai?.exhausted === undefined,
				JSON.stringify({ key: reloaded?.keys[0], state }),
			);
		}

		// M3: failed rotation off an exhausted key does not strand routing on it.
		{
			scenario("m3-failed-rotation", poolConfig([{ name: "A", value: POOL_A }, { name: "B", value: POOL_B }], {}, { useStoredLoginFirst: false }));
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			const originalSet = mock.registry.runtime.setRuntimeApiKey.bind(mock.registry.runtime);
			let failB = true;
			mock.registry.runtime.setRuntimeApiKey = async (providerId, apiKey) => {
				if (failB && apiKey === POOL_B) {
					failB = false;
					throw new Error("credential synchronization failed");
				}
				return originalSet(providerId, apiKey);
			};
			await startSession(mock);
			await sendRequest(mock, "fireworks");
			await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			check(
				"M3: failed rotation releases the exhausted key",
				runtime?.keys[0]?.exhausted !== undefined && runtime?.installed === undefined && mock.removeCalls.includes("fireworks") && mock.setCalls.at(-1)?.apiKey === POOL_A,
				JSON.stringify({ keys: runtime?.keys.map((key) => [key.name, key.exhausted !== undefined]), installed: runtime?.installed, sets: mock.setCalls }),
			);
			await startTurn(mock);
			check(
				"M3: next activation installs available B instead of stranding on A",
				runtime?.installed?.name === "B" && mock.setCalls.at(-1)?.apiKey === POOL_B,
				JSON.stringify({ installed: runtime?.installed, sets: mock.setCalls }),
			);
		}

		// M4: cooldown fallback never installs an entry before its cooldown clears.
		{
			scenario("m4-cooling-fallback", poolConfig([{ name: "A", value: POOL_A }, { name: "B", value: POOL_B }], {}, { useStoredLoginFirst: false }));
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			runtime.keys[1].cooldownUntil = Date.now() + 60_000;
			runtime.keys[1].failures = 1;
			await sendRequest(mock, "fireworks");
			await mock.call("message_end", errorMessage("fireworks", "401 Unauthorized"), mock.ctx);
			check(
				"M4: a cooled entry is not installed by cooldown fallback",
				mock.setCalls.length === 1 &&
					runtime?.installed === undefined &&
					runtime?.keys[1]?.cooldownUntil > Date.now() &&
					mock.removeCalls.includes("fireworks"),
				JSON.stringify({ sets: mock.setCalls, installed: runtime?.installed, cooldown: runtime?.keys[1]?.cooldownUntil, removes: mock.removeCalls }),
			);
		}

		// M5: enabling useStoredLoginFirst live acquires the credential store capability.
		{
			scenario("m5-live-login-enable", poolConfig([{ name: "A", value: POOL_A }], {}, { useStoredLoginFirst: false }));
			writeAuth({ type: "api_key", key: OPAQUE_LOGIN });
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: { type: "api_key", key: OPAQUE_LOGIN } },
			});
			await startSession(mock);
			const setting = await mock.controller.setGlobalSetting(mock.ctx, { useStoredLoginFirst: true });
			await startTurn(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			check(
				"M5: enabling global useStoredLoginFirst live switches to /login",
				setting.ok === true &&
					runtime?.storedLogin?.value === OPAQUE_LOGIN &&
					runtime?.installed?.name === "__stored_login__" &&
					mock.setCalls.length === 1 &&
					mock.removeCalls.includes("fireworks"),
				JSON.stringify({ setting, installed: runtime?.installed, storedLogin: runtime?.storedLogin, sets: mock.setCalls, removes: mock.removeCalls }),
			);
		}

		// M7: capture read errors never echo an opaque refresh token.
		{
			scenario("m7-capture-read-error", {
				providers: [{ name: "openai", accounts: [{ name: "A", credential: makeOAuth({ accountId: "A", access: "opaque-a", refresh: "r-a" }) }] }],
			});
			const mock = makeMock({ providers: { openai: oauthProvider() }, activeProvider: "openai" });
			mock.registry.runtime.credentials.read = async () => {
				throw new Error("could not read opaque-refresh-secret-m7");
			};
			const result = await mock.controller.captureOAuthAccount(mock.ctx, "openai");
			check(
				"M7: OAuth capture read error never echoes an arbitrary opaque secret",
				result.ok === false && !JSON.stringify(result).includes("opaque-refresh-secret-m7") && /could not read/.test(result.error ?? ""),
				JSON.stringify(result),
			);
		}

		// M8: reload drops learned quota when the quota configuration changed.
		{
			const files = scenario("m8-reload-quota-config", {
				providers: [
					{
						name: "fireworks",
						keys: [{ name: "A", value: POOL_A }],
						quota: {
							from: ["endpoint"],
							endpoint: { url: "https://quota-one.example.test/usage" },
							quotas: [{ id: "w", primary: true, usedPct: "p" }],
						},
					},
				],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.controller.prepare(mock.ctx);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const now = Date.now();
			runtime.keys[0].quota = {
				buckets: [{ id: "w", kind: "window", unit: "percent", usedPct: 100, resetAt: now + 60_000, observedAt: now, exhausted: true }],
				primary: "w",
				source: "endpoint",
				fetchedAt: now,
			};
			runtime.keys[0].quotaExhaustedUntil = now + 60_000;
			writeFileSync(
				files.configFile,
				JSON.stringify(
					{
						providers: [
							{
								name: "fireworks",
								keys: [{ name: "A", value: POOL_A }],
								quota: {
									from: ["endpoint"],
									endpoint: { url: "https://quota-two.example.test/usage" },
									quotas: [{ id: "w2", primary: true, usedPct: "p" }],
								},
							},
						],
					},
					null,
					2,
				),
			);
			await mock.controller.reloadAll(mock.ctx, { resume: true });
			const changed = mock.controller.getRuntimes().get("fireworks");
			check(
				"M8: reload drops learned quota when endpoint/bucket config changed",
				changed?.keys[0]?.quota === undefined && changed?.keys[0]?.quotaExhaustedUntil === undefined,
				JSON.stringify({ quota: changed?.keys[0]?.quota, until: changed?.keys[0]?.quotaExhaustedUntil }),
			);
			changed.keys[0].quota = {
				buckets: [{ id: "w2", kind: "window", unit: "percent", usedPct: 42, resetAt: now + 60_000, observedAt: now }],
				primary: "w2",
				source: "endpoint",
				fetchedAt: now,
			};
			changed.keys[0].quotaExhaustedUntil = now + 30_000;
			await mock.controller.reloadAll(mock.ctx, { resume: true });
			const unchanged = mock.controller.getRuntimes().get("fireworks");
			check(
				"M8: reload keeps learned quota when the quota config is unchanged",
				unchanged?.keys[0]?.quota?.buckets[0]?.usedPct === 42 && unchanged?.keys[0]?.quotaExhaustedUntil === now + 30_000,
				JSON.stringify({ quota: unchanged?.keys[0]?.quota, until: unchanged?.keys[0]?.quotaExhaustedUntil }),
			);
		}
		// M8/storage: reload must not erase exhaustion another window recorded for the replacement key.
		{
			const files = scenario("m8-reload-replacement-exhausted", {
				providers: [{ name: "fireworks", keys: [{ name: "A", value: POOL_A }] }],
			});
			const replacement = "opaque-pool-replacement-new";
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.controller.prepare(mock.ctx);
			writeFileSync(
				files.configFile,
				JSON.stringify({ providers: [{ name: "fireworks", keys: [{ name: "A", value: replacement }] }] }, null, 2),
			);
			writeFileSync(
				files.stateFile,
				JSON.stringify(
					{
						version: 1,
						providers: {
							fireworks: {
								exhausted: {
									A: { at: 1, reason: "402 credits depleted", status: 402, pool: "keys", fingerprint: keyFingerprint(replacement) },
								},
							},
						},
					},
					null,
					2,
				),
			);
			await mock.controller.reloadAll(mock.ctx, { resume: true });
			const reloaded = mock.controller.getRuntimes().get("fireworks");
			const state = readState(files.stateFile);
			check(
				"reload keeps exhaustion another window recorded for the replacement key",
				reloaded?.keys[0]?.exhausted?.fingerprint === keyFingerprint(replacement) &&
					state?.providers?.fireworks?.exhausted?.A?.fingerprint === keyFingerprint(replacement),
				JSON.stringify({ ended: reloaded?.keys[0]?.exhausted, state }),
			);
		}

		// Quota merging: a newer narrow header snapshot must not block older shared endpoint buckets.
		{
			scenario("quota-merge-narrow-header", {
				providers: [
					{
						name: "fireworks",
						keys: [{ name: "A", value: POOL_A }],
						quota: {
							from: ["headers", "endpoint"],
							headers: { used: "x-used" },
							endpoint: { url: "https://quota.example.test/usage" },
							quotas: [
								{ id: "w", primary: true, usedPct: "p" },
								{ id: "d", usedPct: "q" },
							],
						},
					},
				],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.controller.prepare(mock.ctx);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const now = Date.now();
			runtime.keys[0].quota = {
				buckets: [{ id: "w", kind: "window", unit: "percent", usedPct: 11, resetAt: now + 60_000, observedAt: now, source: "headers" }],
				primary: "w",
				source: "headers",
				fetchedAt: now,
			};
			const { leaseDir } = await import("../src/config.ts");
			const { QuotaCacheStore, probeIdentity, endpointOrigin } = await import("../src/quota-cache.ts");
			const cfg = runtime.quota;
			const entry = { value: POOL_A };
			const identity = probeIdentity(cfg, entry, runtime.kind);
			const store = new QuotaCacheStore(leaseDir());
			store.save({
				v: 2,
				providerId: "fireworks",
				entry: "A",
				origin: endpointOrigin(cfg.endpoint.url),
				credential: identity.credential,
				config: identity.config,
				attemptedAt: now - 1000,
				snapshot: {
					buckets: [
						{ id: "w", kind: "window", unit: "percent", usedPct: 88, resetAt: now + 60_000, observedAt: now - 1000, source: "endpoint" },
						{ id: "d", kind: "window", unit: "percent", usedPct: 77, resetAt: now + 120_000, observedAt: now - 1000, source: "endpoint" },
					],
					primary: "w",
					source: "endpoint",
					fetchedAt: now - 1000,
				},
			});
			const seeded = await mock.controller.seedQuotaFromCache("fireworks");
			const merged = runtime.keys[0].quota;
			check(
				"quota merge adopts missing buckets from an older shared endpoint snapshot",
				seeded === true &&
					merged?.buckets.find((bucket) => bucket.id === "w")?.usedPct === 11 &&
					merged?.buckets.find((bucket) => bucket.id === "d")?.usedPct === 77,
				JSON.stringify(merged),
			);
		}

		// Lower severity: real pool entries named login/auth.json win over virtual aliases.
		{
			const loginPoolKey = "opaque-pool-named-login";
			const authPoolKey = "opaque-pool-named-auth";
			const state = {
				version: 1,
				providers: {
					fireworks: {
						exhausted: {
							__stored_login__: { at: 1, reason: "402 credits depleted", status: 402, pool: "login", fingerprint: keyFingerprint(OPAQUE_LOGIN) },
							login: { at: 1, reason: "402 credits depleted", status: 402, pool: "keys", fingerprint: keyFingerprint(loginPoolKey) },
							"auth.json": { at: 1, reason: "402 credits depleted", status: 402, pool: "keys", fingerprint: keyFingerprint(authPoolKey) },
						},
					},
				},
			};
			const files = scenario(
				"alias-collision",
				{ leases: false, providers: [{ name: "fireworks", keys: [{ name: "login", value: loginPoolKey }, { name: "auth.json", value: authPoolKey }] }] },
				{ state },
			);
			writeAuth({ type: "api_key", key: OPAQUE_LOGIN });
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: { type: "api_key", key: OPAQUE_LOGIN } },
			});
			await startSession(mock);
			const enabledLogin = await mock.controller.enableExhausted(mock.ctx, "fireworks", "login");
			let after = readState(files.stateFile);
			const loginCleared =
				enabledLogin.ok === true &&
				enabledLogin.cleared === 1 &&
				after?.providers?.fireworks?.exhausted?.login === undefined &&
				after?.providers?.fireworks?.exhausted?.__stored_login__ !== undefined;
			const enabledAuth = await mock.controller.enableExhausted(mock.ctx, "fireworks", "auth.json");
			after = readState(files.stateFile);
			check(
				"enable matches real pool entries named login/auth.json before virtual aliases",
				loginCleared &&
					enabledAuth.ok === true &&
					enabledAuth.cleared === 1 &&
					after?.providers?.fireworks?.exhausted?.["auth.json"] === undefined &&
					after?.providers?.fireworks?.exhausted?.__stored_login__ !== undefined,
				JSON.stringify({ enabledLogin, enabledAuth, state: after }),
			);
		}

		// Lower severity: malformed-config warnings never leak nested secret-bearing values.
		{
			scenario("malformed-warning-secret", {
				version: 1,
				notifications: { headers: { Authorization: "opaque-config-secret-4d1e" } },
				providers: [],
			});
			const mock = makeMock({ providers: {} });
			await startSession(mock);
			check(
				"malformed config warning redacts nested secret-bearing values",
				!JSON.stringify(mock.notifications).includes("opaque-config-secret-4d1e") &&
					mock.notifications.some((entry) => /config/.test(entry.message)),
				JSON.stringify(mock.notifications),
			);
		}
	}

	// -----------------------------------------------------------------------
	// 16. Final polish pass: auth.json rotation at index 0 and retired quota workers
	// -----------------------------------------------------------------------
	{
		// 16.1: active=key-1 (currentIndex 0) + auth.json serving 402 must rotate to key-1,
		// never report the whole pool exhausted.
		{
			const LOGIN_KEY = "opaque-login-key-9f3a";
			const POOL_KEY = "opaque-pool-key-aaaa";
			const files = scenario(
				"polish-login-current-index-zero",
				{ leases: false, providers: [{ name: "fireworks", keys: [{ name: "key-1", value: POOL_KEY }] }] },
				{ state: { version: 1, providers: { fireworks: { active: "key-1" } } } },
			);
			const agentDir = process.env.PI_CODING_AGENT_DIR;
			const authFile = join(agentDir, "auth.json");
			// Start on pool key-1 so selectedIndex/currentIndex is 0 and active=key-1.
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: {},
			});
			await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
			// pi's /login lands mid-session: auth.json and the credential store now hold the key.
			writeFileSync(authFile, JSON.stringify({ fireworks: { type: "api_key", key: LOGIN_KEY } }, null, 2));
			mock.setStored("fireworks", { type: "api_key", key: LOGIN_KEY });
			await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
			const rt = mock.controller.getRuntimes().get("fireworks");
			const setup =
				rt?.currentIndex === 0 &&
				rt.installed?.name === "__stored_login__" &&
				rt.storedLogin?.value === LOGIN_KEY &&
				readState(files.stateFile)?.providers?.fireworks?.active === "key-1";
			await mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
			await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
			check(
				"polish: auth.json 402 with currentIndex 0 rotates cleanly to funded key-1 instead of notifying exhausted",
				setup &&
					rt?.installed?.name === "key-1" &&
					mock.setCalls.at(-1)?.apiKey === POOL_KEY &&
					rt?.storedLogin?.exhausted !== undefined &&
					!mock.notifications.some((entry) => entry.kind === "error" && /exhausted/.test(entry.message)) &&
					mock.notifications.some((entry) => entry.message.includes("→ key-1 (quota")),
				JSON.stringify({
					setup,
					installed: rt?.installed,
					storedLoginExhausted: rt?.storedLogin?.exhausted !== undefined,
					sets: mock.setCalls,
					notifications: mock.notifications,
				}),
			);
		}

		// 16.2: a quota worker retired by reload cannot dispatch queued entries, overwrite a newer
		// cache record, or release a newer claim.
		{
			const POOL_A = "opaque-pool-key-aaaa";
			const POOL_B = "opaque-pool-key-bbbb";
			const endpoint = (url) => ({
				url,
				authFrom: "key",
				concurrency: 1,
				timeoutMs: 5_000,
			});
			const provider = (url) => ({
				name: "fireworks",
				keys: [
					{ name: "A", value: POOL_A },
					{ name: "B", value: POOL_B },
				],
				quota: {
					from: ["endpoint"],
					endpoint: endpoint(url),
					quotas: [{ id: "w", primary: true, usedPct: "p" }],
				},
			});
			const files = scenario("polish-quota-worker-retired", {
				providers: [provider("https://quota-old.example.test/usage")],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.controller.prepare(mock.ctx);
			const oldRuntime = mock.controller.getRuntimes().get("fireworks");
			const originalFetch = globalThis.fetch;
			const requests = [];
			let releaseFirst;
			let firstReached;
			const firstSeen = new Promise((resolve) => {
				firstReached = resolve;
			});
			globalThis.fetch = async (url, init) => {
				requests.push({ url: String(url), headers: init?.headers ?? {} });
				if (requests.length === 1) {
					await new Promise((resolve) => {
						releaseFirst = resolve;
						firstReached();
					});
				}
				return {
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({ p: 40 }),
					text: async () => JSON.stringify({ p: 40 }),
				};
			};
			try {
				const refreshPromise = mock.controller.refreshQuota(mock.ctx, { force: true, all: true });
				await firstSeen;
				// A reload replaces the runtime generation and endpoint while A's probe is in flight.
				writeFileSync(
					files.configFile,
					JSON.stringify({ providers: [provider("https://quota-new.example.test/usage")] }, null, 2),
				);
				await mock.controller.reloadAll(mock.ctx);
				const newRuntime = mock.controller.getRuntimes().get("fireworks");
				const newCfg = newRuntime?.quota;
				const { leaseDir } = await import("../src/config.ts");
				const { QuotaCacheStore, probeIdentity, endpointOrigin } = await import("../src/quota-cache.ts");
				const store = new QuotaCacheStore(leaseDir());
				const newEntry = { value: POOL_A };
				const newIdentity = probeIdentity(newCfg, newEntry, newRuntime.kind);
				const newerAt = Date.now();
				const newerRecord = {
					v: 2,
					providerId: "fireworks",
					entry: "A",
					origin: endpointOrigin(newCfg.endpoint.url),
					credential: newIdentity.credential,
					config: newIdentity.config,
					attemptedAt: newerAt,
					snapshot: {
						buckets: [
							{
								id: "w",
								kind: "window",
								unit: "percent",
								usedPct: 55,
								observedAt: newerAt,
								source: "endpoint",
							},
						],
						primary: "w",
						source: "endpoint",
						fetchedAt: newerAt,
					},
					error: "newer-record-sentinel",
				};
				store.save(newerRecord);
				const claimFile = store.claimFile("fireworks", "A");
				// The claim now belongs to another live process; release must leave it alone.
				const otherPid = process.ppid !== process.pid ? process.ppid : process.pid + 1;
				writeFileSync(claimFile, `${otherPid}\n`, { mode: 0o600 });
				releaseFirst();
				await refreshPromise;
				const persistedRaw = JSON.parse(readFileSync(store.recordFile("fireworks", "A"), "utf8"));
				const persisted = store.load(
					"fireworks",
					"A",
					endpointOrigin(newCfg.endpoint.url),
					newIdentity,
					Date.now(),
				);
				check(
					"polish: quota worker retired by reload dispatches no queued entry and leaves newer cache and another process's claim intact",
					requests.length === 1 &&
						persisted?.snapshot?.buckets?.[0]?.usedPct === 55 &&
						persisted?.error === "newer-record-sentinel" &&
						persistedRaw.error === "newer-record-sentinel" &&
						existsSync(claimFile) &&
						oldRuntime?.keys[0]?.quota === undefined &&
						newRuntime?.keys[0]?.quota === undefined,
					JSON.stringify({
						requests: requests.map((request) => request.url),
						persisted,
						claimStill: existsSync(claimFile),
						oldQuota: oldRuntime?.keys[0]?.quota?.buckets?.[0]?.usedPct,
						newQuota: newRuntime?.keys[0]?.quota?.buckets?.[0]?.usedPct,
					}),
				);
			} finally {
				globalThis.fetch = originalFetch;
			}
		}

		// 16.3: showFullKeys persists through setGlobalSetting and applies live to discovery.
		{
			const KEY = "sk-pool-visible-1234";
			const files = scenario("polish-show-full-keys", {
				providers: [{ name: "fireworks", keys: [{ name: "A", value: KEY }] }],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
			const masked = mock.controller.discoverProviders(mock.ctx).find((item) => item.hasPool)?.activeMasked;
			const on = await mock.controller.setGlobalSetting(mock.ctx, { showFullKeys: true });
			const onFile = readConfig(files.configFile);
			const liveOn = mock.controller.getConfig()?.showFullKeys;
			const full = mock.controller.discoverProviders(mock.ctx).find((item) => item.hasPool)?.activeMasked;
			const off = await mock.controller.setGlobalSetting(mock.ctx, { showFullKeys: false });
			const offFile = readConfig(files.configFile);
			const maskedAgain = mock.controller.discoverProviders(mock.ctx).find((item) => item.hasPool)?.activeMasked;
			check(
				"polish: showFullKeys persists, applies live to discovery, and never reaches notifications",
				masked === "••••1234" &&
					on.ok === true &&
					onFile.showFullKeys === true &&
					liveOn === true &&
					full === KEY &&
					off.ok === true &&
					offFile.showFullKeys === false &&
					maskedAgain === "••••1234" &&
					!JSON.stringify(mock.notifications).includes(KEY),
				JSON.stringify({ masked, on, onFile, liveOn, full, off, offFile, maskedAgain, notifications: mock.notifications }),
			);
		}
	}
	// -----------------------------------------------------------------------
	// 17. Final v0.2 core fixes
	// -----------------------------------------------------------------------
	{
		const readTrace = () => (existsSync(traceFile) ? readFileSync(traceFile, "utf8") : "");
		const startSession = (mock) => mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const request = (mock) => mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
		const fail = async (mock, text) => {
			await sendRequest(mock, "fireworks");
			return mock.call("message_end", errorMessage("fireworks", text), mock.ctx);
		};

		const fireworksMock = () => makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
		const sharedKeys = ["A", "B", "C"].map((name) => ({ name, value: `fixture-${name}` }));
		{
			const files = scenario("cross-window-selection", keysPool(sharedKeys));
			const writer = fireworksMock(), reader = fireworksMock(), rotating = fireworksMock();
			for (const mock of [writer, reader, rotating]) await startSession(mock);
			await writer.controller.pinEntry(writer.ctx, "fireworks", "B");
			await fail(writer, "402 Payment Required");
			check("shared pin: cannot pin a newly exhausted key", !(await reader.controller.pinEntry(reader.ctx, "fireworks", "B")).ok);
			await fail(rotating, "402 Payment Required");
			const rt = rotating.controller.getRuntimes().get("fireworks");
			check("shared failover: skip another tab's exhausted B while rotating away from A", rt.installed?.name === "C");
			const saved = readState(files.stateFile);
			writeFileSync(files.stateFile, "not JSON");
			rotating.controller.discoverProviders(rotating.ctx);
			check("shared sync: unreadable state never acts like an external clear", rt.keys[0].exhausted?.status === 402);
			writeFileSync(files.stateFile, JSON.stringify(saved));
			await writer.controller.enableExhausted(writer.ctx, "fireworks", "A");
			await rotating.call("before_agent_start", {}, rotating.ctx);
			check("shared re-enable clears persistent failure cooldown, not local selection",
				rt.keys[0].exhausted === undefined && rt.keys[0].cooldownUntil === 0 && rt.installed?.name === "C");
		}
		{
			const files = scenario("cross-window-activation", keysPool(sharedKeys));
			const writer = fireworksMock(), reader = fireworksMock();
			await startSession(writer);
			await startSession(reader);
			await fail(writer, "402 Payment Required");
			await reader.call("before_agent_start", {}, reader.ctx);
			check("shared activation: drop externally exhausted installed A without opening TUI", reader.setCalls.at(-1)?.apiKey === "fixture-B");
			writeFileSync(`${files.stateFile}.lock`, `${process.pid}\n`);
			await fail(reader, "412 Account is suspended");
			rmSync(`${files.stateFile}.lock`);
			reader.controller.discoverProviders(reader.ctx);
			check("shared sync: a failed state write keeps the local bench", reader.controller.getRuntimes().get("fireworks").keys[1].exhausted?.status === 412);
		}
		{
			const files = scenario("response-before-overlap", keysPool(sharedKeys));
			const mock = fireworksMock();
			await startSession(mock);
			await request(mock);
			await mock.call("after_provider_response", { status: 402, headers: {} }, mock.ctx);
			await mock.controller.pinEntry(mock.ctx, "fireworks", "B");
			await fail(mock, "402 Payment Required");
			const rt = mock.controller.getRuntimes().get("fireworks");
			check("unconsumed response A followed by request B: no guessed failure or rotation",
				rt.installed?.name === "B" && rt.keys.every((key) => !key.exhausted && !key.failures) && !readState(files.stateFile).providers.fireworks.exhausted);
			await mock.call("turn_end", {}, mock.ctx);
			await fail(mock, "412 Account is suspended");
			check("response ambiguity expires at turn end", rt.keys[1].exhausted?.status === 412 && rt.installed?.name === "C");
		}
		{
			const files = scenario("partial-removal", keysPool(sharedKeys.slice(0, 1), { useStoredLoginFirst: false }));
			const mock = fireworksMock();
			await startSession(mock);
			const remove = mock.registry.runtime.removeRuntimeApiKey.bind(mock.registry.runtime);
			mock.registry.runtime.removeRuntimeApiKey = async (id) => {
				await remove(id);
				throw new Error("credential synchronization failed after deletion");
			};
			await fail(mock, "402 Payment Required");
			const rt = mock.controller.getRuntimes().get("fireworks");
			check("late removal error: no longer claims the removed override", !rt.injecting && rt.installed === undefined);
			await fail(mock, "412 Account is suspended");
			await mock.call("session_shutdown", {}, mock.ctx);
			check("late removal error: fallback cannot overwrite A or cause a redundant cleanup",
				readState(files.stateFile).providers.fireworks.exhausted.A.status === 402 && mock.removeCalls.length === 1);
		}

		{
			scenario("shared-last-lease", { leases: true, providers: [{ name: "fireworks", keys: sharedKeys.slice(0, 1) }] });
			const reader = fireworksMock();
			await startSession(reader);
			const rt = reader.controller.getRuntimes().get("fireworks");
			const { markExhausted } = await import("../src/state.ts");
			check("shared activation: initially owns A", rt.claimedName === "A");
			markExhausted("fireworks", "A", { at: Date.now(), pool: "keys", status: 402, reason: "402 credits depleted" });
			await reader.call("before_agent_start", {}, reader.ctx);
			check("shared activation: releases the last lease when all keys become exhausted",
				rt.installed === undefined && rt.claimedName === undefined);
		}

		// #1: overlapping requests must fail conservatively instead of charging a guessed key.
		{
			scenario("v02-overlap-attribution", {
				leases: false,
				useStoredLoginFirst: false,
				providers: [
					{
						name: "fireworks",
						keys: [
							{ name: "A", value: "opaque-overlap-a" },
							{ name: "B", value: "opaque-overlap-b" },
						],
					},
				],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			await request(mock); // R1 goes out on A.
			const pinned = await mock.controller.pinEntry(mock.ctx, "fireworks", "B");
			await request(mock); // R2 goes out on B while R1 is still pending.
			const setsBefore = mock.setCalls.length;
			await mock.call("after_provider_response", { type: "after_provider_response", status: 402, headers: {} }, mock.ctx);
			await fail(mock, "402 Payment Required"); // R1's response belongs to neither proven key.
			check(
				"#1: overlapping requests never exhaust the other pending key",
				pinned.ok === true &&
					runtime?.keys[0]?.exhausted === undefined &&
					runtime?.keys[1]?.exhausted === undefined &&
					runtime?.keys[0]?.failures === 0 &&
					runtime?.keys[1]?.failures === 0 &&
					mock.setCalls.length === setsBefore &&
					runtime?.installed?.name === "B",
				JSON.stringify({
					pinned,
					keys: runtime?.keys.map((key) => [key.name, key.exhausted, key.failures]),
					sets: mock.setCalls.length,
					installed: runtime?.installed,
				}),
			);
		}

		// #2: cleanup errors never disclose an opaque non-prefixed API key in the trace.
		{
			const OPAQUE_CLEANUP = "opaque-cleanup-secret-9f3a";
			scenario("v02-clear-error-trace", {
				leases: false,
				providers: [{ name: "fireworks", keys: [{ name: "A", value: OPAQUE_CLEANUP }] }],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			mock.registry.runtime.removeRuntimeApiKey = async () => {
				throw new Error(`could not remove runtime key ${OPAQUE_CLEANUP}`);
			};
			const reset = await mock.controller.resetAll(mock.ctx);
			const trace = readTrace();
			check(
				"#2: clearKey failure is traced without leaking an opaque non-prefixed API key",
				reset.ok === false && trace.includes("clear fireworks failed") && !trace.includes(OPAQUE_CLEANUP),
				JSON.stringify({ reset, leaked: trace.includes(OPAQUE_CLEANUP), hasClearFailure: trace.includes("clear fireworks failed") }),
			);
		}

		// v0.2.1 #1: an unattributable opaque replacement is never assigned to the active
		// slot merely because installed.owned was previously true.
		{
			const files = scenario("v021-unattributable-shutdown", {
				providers: [
					{
						name: "openai",
						accounts: [
							{ name: "A", credential: makeOAuth({ access: "opaque-a", refresh: "r-a", expires: 9_000_000_000_000 }) },
							{ name: "B", credential: makeOAuth({ access: "opaque-b", refresh: "r-b", expires: 9_000_000_000_500 }) },
						],
					},
				],
			});
			const mock = makeMock({
				providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
				stored: { openai: makeOAuth({ access: "opaque-a", refresh: "r-a", expires: 9_000_000_000_000 }) },
				activeProvider: "openai",
			});
			await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
			const runtime = mock.controller.getRuntimes().get("openai");
			const configBeforeShutdown = readFileSync(files.configFile, "utf8");
			mock.setStored(
				"openai",
				makeOAuth({ access: "opaque-a-rotated", refresh: "r-a-rotated", expires: 9_000_000_000_900 }),
			);
			const ownedBefore = runtime?.installed?.owned;
			await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
			const accounts = readConfig(files.configFile).providers[0].accounts;
			check(
				"#3: shutdown refuses an unattributable opaque replacement even when owned was true",
				ownedBefore === true &&
					accounts[0].credential.access === "opaque-a" &&
					accounts[0].credential.refresh === "r-a" &&
					accounts[0].credential.expires === 9_000_000_000_000 &&
					accounts[1].credential.access === "opaque-b" &&
					accounts[1].credential.refresh === "r-b" &&
					mock.stored.get("openai")?.refresh === "r-a-rotated" &&
					readFileSync(files.configFile, "utf8") === configBeforeShutdown &&
					mock.notifications.some((entry) => entry.kind === "warning" && /no pool account matches|not saving/.test(entry.message)) &&
					!JSON.stringify(mock.notifications).includes("r-a-rotated"),
				JSON.stringify({
					owned: ownedBefore,
					accounts: accounts.map((account) => [account.name, account.credential.access, account.credential.refresh]),
					configChanged: readFileSync(files.configFile, "utf8") !== configBeforeShutdown,
					notifications: mock.notifications,
				}),
			);
		}
		{
			const files = scenario("v021-drift-refuses-replacement", {
				providers: [
					{
						name: "openai",
						identityPath: "clientId",
						accounts: [
							{
								name: "A",
								credential: makeOAuth({
									access: "opaque-a",
									refresh: "r-a",
									clientId: "client-old",
									expires: 9_000_000_000_000,
								}),
							},
							{
								name: "B",
								credential: makeOAuth({
									access: "opaque-b",
									refresh: "r-b",
									clientId: "client-b",
									expires: 9_000_000_000_500,
								}),
							},
						],
					},
				],
			});
			const mock = makeMock({
				providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
				stored: {
					openai: makeOAuth({
						access: "opaque-a",
						refresh: "r-a",
						clientId: "client-old",
						expires: 9_000_000_000_000,
					}),
				},
				activeProvider: "openai",
			});
			await mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
			mock.setStored(
				"openai",
				makeOAuth({
					access: "opaque-a-rotated",
					refresh: "r-a-rotated",
					clientId: "client-new",
					expires: 9_000_000_000_900,
				}),
			);
			await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
			const accounts = readConfig(files.configFile).providers[0].accounts;
			check(
				"#3: drift reconciliation refuses a conflicting replacement before capturing",
				accounts[0].credential.access === "opaque-a" &&
					accounts[0].credential.refresh === "r-a" &&
					accounts[0].credential.clientId === "client-old" &&
					mock.notifications.some((entry) => entry.kind === "warning" && /no pool account matches/.test(entry.message)) &&
					!mock.notifications.some((entry) => /refused to save/.test(entry.message)),
				JSON.stringify({
					accounts: accounts.map((account) => [account.name, account.credential.access, account.credential.clientId]),
					notifications: mock.notifications,
				}),
			);
		}

		// #4: enableExhausted reports persisted clearing failure instead of claiming success.
		{
			const ENABLE_KEY = "opaque-enable-locked-key";
			const state = {
				version: 1,
				providers: {
					fireworks: {
						exhausted: {
							A: { at: 1, reason: "402 credits depleted", status: 402, pool: "keys", fingerprint: keyFingerprint(ENABLE_KEY) },
						},
					},
				},
			};
			const files = scenario(
				"v02-enable-locked-state",
				{ leases: false, providers: [{ name: "fireworks", keys: [{ name: "A", value: ENABLE_KEY }] }] },
				{ state },
			);
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			writeFileSync(`${files.stateFile}.lock`, `${process.pid}\n`, "utf8");
			const locked = await mock.controller.enableExhausted(mock.ctx, "fireworks", "A");
			const diskAfterLocked = readState(files.stateFile)?.providers?.fireworks?.exhausted?.A;
			check(
				"#4: enableExhausted fails honestly when the state file is locked",
				locked.ok === false &&
					typeof locked.error === "string" &&
					locked.cleared === 0 &&
					runtime?.keys[0]?.exhausted !== undefined &&
					diskAfterLocked?.status === 402,
				JSON.stringify({ locked, memoryExhausted: runtime?.keys[0]?.exhausted, diskAfterLocked }),
			);
			rmSync(`${files.stateFile}.lock`, { force: true });
			const unlocked = await mock.controller.enableExhausted(mock.ctx, "fireworks", "A");
			check(
				"#4: ...and succeeds once the lock is released",
				unlocked.ok === true &&
					unlocked.cleared === 1 &&
					runtime?.keys[0]?.exhausted === undefined &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted === undefined,
				JSON.stringify({ unlocked, key: runtime?.keys[0], state: readState(files.stateFile) }),
			);
		}

		// #5: an explicit empty keys pool still manages pi's auth.json key.
		{
			const LOGIN_KEY = "opaque-empty-pool-login";
			const files = scenario("v02-empty-pool-login", {
				leases: false,
				providers: [{ name: "fireworks", keys: [] }],
			});
			const agentDir = process.env.PI_CODING_AGENT_DIR;
			if (!agentDir) throw new Error("no fixture agent dir");
			writeFileSync(
				join(agentDir, "auth.json"),
				JSON.stringify({ fireworks: { type: "api_key", key: LOGIN_KEY } }, null, 2),
			);
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: { type: "api_key", key: LOGIN_KEY } },
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const setup =
				runtime?.keys.length === 0 &&
				runtime?.storedLogin?.value === LOGIN_KEY &&
				runtime?.installed?.name === "__stored_login__";
			await fail(mock, "402 Payment Required");
			const record = readState(files.stateFile)?.providers?.fireworks?.exhausted?.__stored_login__;
			check(
				"#5: an empty keys pool with useStoredLoginFirst tracks auth.json and benches a 402 persistently",
				setup &&
					record?.pool === "login" &&
					record?.status === 402 &&
					record?.fingerprint === keyFingerprint(LOGIN_KEY) &&
					runtime?.storedLogin?.exhausted !== undefined &&
					mock.setCalls.length === 0,
				JSON.stringify({ setup, record, storedLogin: runtime?.storedLogin?.exhausted, sets: mock.setCalls }),
			);
		}

		// #6: rotation notification names the entry actually installed after losing a lease race.
		{
			scenario("v02-rotation-swapped-name", {
				leases: true,
				useStoredLoginFirst: false,
				providers: [
					{
						name: "fireworks",
						keys: [
							{ name: "A", value: "opaque-swap-a" },
							{ name: "B", value: "opaque-swap-b" },
							{ name: "C", value: "opaque-swap-c" },
						],
					},
				],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const { safeName } = await import("../src/lease.ts");
			const blockedLeaseSuffix = `${safeName("fireworks")}.${safeName("B")}.lease`;
			const originalWriteFileSync = fs.writeFileSync;
			fs.writeFileSync = (target, ...args) => {
				if (String(target).endsWith(blockedLeaseSuffix)) {
					throw Object.assign(new Error("lease held"), { code: "EEXIST" });
				}
				return originalWriteFileSync(target, ...args);
			};
			syncBuiltinESMExports();
			try {
				await fail(mock, "402 Payment Required");
			} finally {
				fs.writeFileSync = originalWriteFileSync;
				syncBuiltinESMExports();
			}
			const notification = mock.notifications.find((entry) => /fireworks A →/.test(entry.message));
			check(
				"#6: rotation notification names swapped.name instead of the originally picked entry",
				runtime?.installed?.name === "C" &&
					runtime?.claimedName === "C" &&
					runtime?.keys[0]?.exhausted !== undefined &&
					notification?.message.includes("fireworks A → C (quota") === true &&
					!mock.notifications.some((entry) => entry.message.includes("fireworks A → B")),
				JSON.stringify({ installed: runtime?.installed, claimed: runtime?.claimedName, notifications: mock.notifications }),
			);
		}

		// #7: refreshQuota accepts a provider filter and probes only that runtime.
		{
			const FIREWORKS_ENDPOINT = "https://quota-one.example.test/usage";
			const OPENAI_ENDPOINT = "https://quota-two.example.test/usage";
			const quotaBlock = (url) => ({
				from: ["endpoint"],
				endpoint: { url, authFrom: "key" },
				quotas: [{ id: "w", primary: true, usedPct: "p" }],
			});
			scenario("v02-refresh-provider-filter", {
				leases: false,
				useStoredLoginFirst: false,
				providers: [
					{ name: "fireworks", keys: [{ name: "A", value: "opaque-filter-a" }], quota: quotaBlock(FIREWORKS_ENDPOINT) },
					{ name: "openai", keys: [{ name: "B", value: "opaque-filter-b" }], quota: quotaBlock(OPENAI_ENDPOINT) },
				],
			});
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks"), openai: defaultProvider("openai") },
				activeProvider: "fireworks",
			});
			await mock.controller.prepare(mock.ctx);
			const originalFetch = globalThis.fetch;
			const requests = [];
			globalThis.fetch = async (url) => {
				requests.push(String(url));
				return {
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({ p: 40 }),
					text: async () => JSON.stringify({ p: 40 }),
				};
			};
			try {
				await mock.controller.refreshQuota(mock.ctx, { force: true, all: true, provider: "fireworks" });
				const runtime = mock.controller.getRuntimes().get("fireworks");
				const other = mock.controller.getRuntimes().get("openai");
				check(
					"#7: refreshQuota(provider) probes only the named provider runtime",
					requests.length > 0 &&
						requests.every((url) => url === FIREWORKS_ENDPOINT) &&
						runtime?.keys[0]?.quota?.buckets[0]?.usedPct === 40 &&
						other?.keys[0]?.quota === undefined,
					JSON.stringify({
						requests,
						quota: runtime?.keys[0]?.quota?.buckets[0]?.usedPct,
						other: other?.keys[0]?.quota,
					}),
				);
			} finally {
				globalThis.fetch = originalFetch;
			}
		}
	}

	// -----------------------------------------------------------------------
	// 18. v0.2.1 core review fixes
	// -----------------------------------------------------------------------
	{
		const oauthRegistry = () => ({ openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) });
		const startSession = (mock) => mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const account = (name, overrides = {}) => ({
			name,
			credential: makeOAuth({
				accountId: name,
				access: `opaque-${name.toLowerCase()}`,
				refresh: `r-${name.toLowerCase()}`,
				expires: 9_000_000_000_000,
				...overrides,
			}),
		});

		// #1: stale installed.owned must not overwrite account A with an unmatched external login at shutdown.
		{
			const files = scenario("v021-stale-owned-shutdown", {
				providers: [{ name: "openai", accounts: [account("A"), account("B")] }],
			});
			const mock = makeMock({
				providers: oauthRegistry(),
				stored: { openai: makeOAuth(account("A").credential) },
				activeProvider: "openai",
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("openai");
			const ownedBefore = runtime?.installed?.owned;
			const configBeforeShutdown = readFileSync(files.configFile, "utf8");
			mock.setStored(
				"openai",
				makeOAuth({ access: "external-live", refresh: "external-refresh", expires: 9_000_000_000_999 }),
			);
			await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
			const accounts = readConfig(files.configFile).providers[0].accounts;
			check(
				"v021 stale-owned shutdown: unmatched external login never overwrites account A",
				ownedBefore === true &&
					accounts[0].credential.access === "opaque-a" &&
					accounts[0].credential.refresh === "r-a" &&
					accounts[1].credential.access === "opaque-b" &&
					accounts[1].credential.refresh === "r-b" &&
					mock.stored.get("openai")?.refresh === "external-refresh" &&
					readFileSync(files.configFile, "utf8") === configBeforeShutdown &&
					!JSON.stringify(mock.notifications).includes("external-refresh") &&
					!JSON.stringify(mock.notifications).includes("external-live"),
				JSON.stringify({
					ownedBefore,
					accounts: accounts.map((entry) => [entry.name, entry.credential.access, entry.credential.refresh]),
					configChanged: readFileSync(files.configFile, "utf8") !== configBeforeShutdown,
					notifications: mock.notifications,
				}),
			);
		}

		// #1: immediate post-modify() capture must not alias a changed, unattributable replacement to A.
		{
			const files = scenario("v021-post-modify-replacement", {
				providers: [{ name: "openai", accounts: [account("A"), account("B")] }],
			});
			let mock;
			mock = makeMock({
				providers: oauthRegistry(),
				stored: {},
				activeProvider: "openai",
				afterModify(providerId) {
					if (providerId === "openai") {
						mock.setStored(
							providerId,
							makeOAuth({
								access: "replacement-access",
								refresh: "replacement-refresh",
								expires: 9_000_000_000_999,
							}),
						);
					}
				},
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("openai");
			const accounts = readConfig(files.configFile).providers[0].accounts;
			const readsAfterStart = mock.storeCalls.reads;
			await mock.call("session_shutdown", { type: "session_shutdown" }, mock.ctx);
			check(
				"v021 post-modify replacement: changed unattributable credential does not overwrite installed A",
				runtime?.installed === undefined &&
					accounts[0].credential.access === "opaque-a" &&
					accounts[0].credential.refresh === "r-a" &&
					accounts[1].credential.access === "opaque-b" &&
					mock.stored.get("openai")?.refresh === "replacement-refresh" &&
					mock.storeCalls.modifies === 1 &&
					readsAfterStart === 2 &&
					mock.notifications.some((entry) => entry.kind === "warning" && /not saving|does not match|no pool account matches/.test(entry.message)) &&
					!JSON.stringify(mock.notifications).includes("replacement-refresh") &&
					!JSON.stringify(mock.notifications).includes("replacement-access"),
				JSON.stringify({
					installed: runtime?.installed,
					readsAfterStart,
					accounts: accounts.map((entry) => [entry.name, entry.credential.access, entry.credential.refresh]),
					account: accounts[0].credential,
					storedRefresh: mock.stored.get("openai")?.refresh,
					modifies: mock.storeCalls.modifies,
					notifications: mock.notifications,
				}),
			);
		}

		// #2: consecutive pre-dispatch refresh failures charge the installed account and rotate cleanly.
		{
			scenario("v021-refresh-failures", {
				providers: [{ name: "openai", accounts: [account("A"), account("B"), account("C")] }],
			});
			const mock = makeMock({
				providers: oauthRegistry(),
				stored: { openai: makeOAuth(account("A").credential) },
				activeProvider: "openai",
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("openai");
			await mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
			await mock.call("after_provider_response", { type: "after_provider_response", status: 200, headers: {} }, mock.ctx);
			await mock.call("message_end", successMessage("openai"), mock.ctx);
			await mock.call("message_end", errorMessage("openai", "OAuth refresh failed: invalid_grant"), mock.ctx);
			const afterFirst = {
				installed: runtime?.installed?.name,
				keys: runtime?.keys.map((key) => [key.name, key.failures]),
			};
			await mock.call("message_end", errorMessage("openai", "OAuth refresh failed: invalid_grant"), mock.ctx);
			const keys = runtime?.keys.map((key) => [key.name, key.failures]);
			check(
				"v021 pre-dispatch refresh failures: A success -> A failure -> B failure rotates to C (A=1, B=1, C=0)",
				afterFirst.installed === "B" &&
					JSON.stringify(afterFirst.keys) === JSON.stringify([["A", 1], ["B", 0], ["C", 0]]) &&
					runtime?.installed?.name === "C" &&
					JSON.stringify(keys) === JSON.stringify([["A", 1], ["B", 1], ["C", 0]]),
				JSON.stringify({ afterFirst, installed: runtime?.installed, keys }),
			);
		}

		// #4: a quota worker retired by reload still releases its own claim.
		{
			const POOL_A = "opaque-pool-key-claim-a";
			const endpoint = (url) => ({ url, authFrom: "key", concurrency: 1, timeoutMs: 5_000 });
			const provider = (url) => ({
				name: "fireworks",
				keys: [{ name: "A", value: POOL_A }],
				quota: {
					from: ["endpoint"],
					endpoint: endpoint(url),
					quotas: [{ id: "w", primary: true, usedPct: "p" }],
				},
			});
			const files = scenario("v021-quota-claim-release", {
				providers: [provider("https://quota-claim-old.example.test/usage")],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.controller.prepare(mock.ctx);
			const originalFetch = globalThis.fetch;
			let releaseProbe;
			let probeStarted;
			const seen = new Promise((resolve) => {
				probeStarted = resolve;
			});
			globalThis.fetch = async () => {
				await new Promise((resolve) => {
					releaseProbe = resolve;
					probeStarted();
				});
				return {
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({ p: 30 }),
					text: async () => JSON.stringify({ p: 30 }),
				};
			};
			try {
				const refreshPromise = mock.controller.refreshQuota(mock.ctx, { force: true, all: true });
				await seen;
				const { leaseDir } = await import("../src/config.ts");
				const { QuotaCacheStore } = await import("../src/quota-cache.ts");
				const store = new QuotaCacheStore(leaseDir());
				const claimFile = store.claimFile("fireworks", "A");
				const claimedByUs =
					existsSync(claimFile) && readFileSync(claimFile, "utf8").trim() === String(process.pid);
				writeFileSync(
					files.configFile,
					JSON.stringify({ providers: [provider("https://quota-claim-new.example.test/usage")] }, null, 2),
				);
				await mock.controller.reloadAll(mock.ctx);
				releaseProbe();
				await refreshPromise;
				check(
					"v021 quota claim release: a worker retired by reload releases its own claim",
					claimedByUs && !existsSync(claimFile),
					JSON.stringify({ claimedByUs, claimStill: existsSync(claimFile) }),
				);
			} finally {
				globalThis.fetch = originalFetch;
			}
		}
	}
	// -----------------------------------------------------------------------
	// 19. v0.2.2 runtime fixes (H1, H5, M6, M7, M9, L3, L4, L10, perf)
	// -----------------------------------------------------------------------
	{
		const writeAuth = (providerId, credential) => {
			const agentDir = process.env.PI_CODING_AGENT_DIR;
			if (!agentDir) throw new Error("no fixture agent dir");
			const authFile = join(agentDir, "auth.json");
			if (credential === undefined) rmSync(authFile, { force: true });
			else writeFileSync(authFile, JSON.stringify({ [providerId]: credential }, null, 2));
		};
		const startSession = (mock) => mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const request = (mock) => mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
		const fail = async (mock, text) => {
			await sendRequest(mock, "fireworks");
			return mock.call("message_end", errorMessage("fireworks", text), mock.ctx);
		};
		const loginPool = (keys, extra = {}) => ({
			leases: false,
			providers: [{ name: "fireworks", keys, ...extra }],
		});

		// H1: a replaced auth.json key that hits 402 must be benched and persisted.
		{
			const LOGIN_OLD = "opaque-h1-login-old";
			const LOGIN_NEW = "opaque-h1-login-new";
			const files = scenario(
				"v022-h1-login-replaced",
				loginPool([
					{ name: "A", value: "opaque-h1-a" },
					{ name: "B", value: "opaque-h1-b" },
				]),
			);
			writeAuth("fireworks", { type: "api_key", key: LOGIN_NEW });
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: { type: "api_key", key: LOGIN_NEW } },
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			writeFileSync(
				files.stateFile,
				JSON.stringify(
					{
						version: 1,
						providers: {
							fireworks: {
								exhausted: {
									__stored_login__: {
										at: 1,
										reason: "402 credits depleted",
										pool: "login",
										status: 402,
										fingerprint: keyFingerprint(LOGIN_OLD),
									},
								},
							},
						},
					},
					null,
					2,
				),
			);
			await fail(mock, "402 Payment Required");
			const state = readState(files.stateFile);
			check(
				"v022 H1: replaced auth.json key hitting 402 is benched and persisted",
				state?.providers?.fireworks?.exhausted?.__stored_login__?.fingerprint === keyFingerprint(LOGIN_NEW) &&
					state?.providers?.fireworks?.exhausted?.__stored_login__?.status === 402 &&
					runtime?.storedLogin?.exhausted?.fingerprint === keyFingerprint(LOGIN_NEW) &&
					runtime?.installed?.name === "A",
				JSON.stringify({ state, installed: runtime?.installed, login: runtime?.storedLogin }),
			);
		}

		// H5: sequential SDK retries and missing after_provider_response are attributed, not poisoned.
		{
			const files = scenario(
				"v022-h5-sdk-retry",
				{
					leases: false,
					useStoredLoginFirst: false,
					providers: [
						{
							name: "fireworks",
							keys: [
								{ name: "A", value: "opaque-h5-a" },
								{ name: "B", value: "opaque-h5-b" },
							],
						},
					],
				},
			);
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			await request(mock);
			await mock.call("after_provider_response", { type: "after_provider_response", status: 429, headers: {} }, mock.ctx);
			await request(mock);
			await mock.call("after_provider_response", { type: "after_provider_response", status: 402, headers: {} }, mock.ctx);
			await fail(mock, "402 Payment Required");
			check(
				"v022 H5: sequential internal SDK retry still attributes the final 402 and rotates",
				runtime?.keys[0]?.exhausted?.status === 402 &&
					runtime?.installed?.name === "B" &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted?.A?.status === 402,
				JSON.stringify({ keys: runtime?.keys.map((key) => [key.name, key.exhausted, key.failures]), installed: runtime?.installed }),
			);
		}
		{
			const files = scenario(
				"v022-h5-missing-response",
				{
					leases: false,
					useStoredLoginFirst: false,
					providers: [
						{
							name: "fireworks",
							keys: [
								{ name: "A", value: "opaque-h5-c" },
								{ name: "B", value: "opaque-h5-d" },
							],
						},
					],
				},
			);
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			await fail(mock, "402 Payment Required");
			await fail(mock, "412 Account is suspended");
			check(
				"v022 H5: missing after_provider_response does not poison later request attribution",
				runtime?.keys[0]?.exhausted?.status === 402 &&
					runtime?.keys[1]?.exhausted?.status === 412 &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted?.B?.status === 412,
				JSON.stringify({ keys: runtime?.keys.map((key) => [key.name, key.exhausted]), state: readState(files.stateFile) }),
			);
		}
		{
			scenario(
				"v022-h5-success-missing-response",
				{
					leases: false,
					useStoredLoginFirst: false,
					providers: [
						{
							name: "fireworks",
							keys: [
								{ name: "A", value: "opaque-h5-e" },
								{ name: "B", value: "opaque-h5-f" },
							],
						},
					],
				},
			);
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			await request(mock);
			await mock.call("message_end", successMessage("fireworks"), mock.ctx);
			await fail(mock, "402 Payment Required");
			check(
				"v022 H5: a successful message_end consumes its pending request entry",
				runtime?.keys[0]?.exhausted?.status === 402 && runtime?.installed?.name === "B",
				JSON.stringify({ keys: runtime?.keys.map((key) => [key.name, key.exhausted]), installed: runtime?.installed }),
			);
		}

		// M6 + perf L4: footer refresh on pin/clear and dedupe of identical status writes.
		{
			const quota = {
				from: ["headers"],
				headers: { used: "x-used" },
				status: "{{primary.usedPct}}%",
				footer: true,
				quotas: [{ id: "w", primary: true, usedPct: "used" }],
			};
			scenario(
				"v022-m6-footer-pin",
				{
					leases: false,
					useStoredLoginFirst: false,
					providers: [
						{
							name: "fireworks",
							keys: [
								{ name: "A", value: "opaque-footer-a" },
								{ name: "B", value: "opaque-footer-b" },
							],
							quota,
						},
					],
				},
			);
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			await request(mock);
			await mock.call(
				"after_provider_response",
				{ type: "after_provider_response", status: 200, headers: { "x-used": "10" } },
				mock.ctx,
			);
			const firstCount = mock.statusesWritten.length;
			const firstText = mock.statusesWritten.at(-1)?.[1];
			await mock.call("turn_end", {}, mock.ctx);
			await request(mock);
			await mock.call(
				"after_provider_response",
				{ type: "after_provider_response", status: 200, headers: { "x-used": "10" } },
				mock.ctx,
			);
			check(
				"v022 M6/perf L4: unchanged quota footer skips duplicate setStatus",
				firstText === "10%" && mock.statusesWritten.length === firstCount,
				JSON.stringify({ firstText, statuses: mock.statusesWritten }),
			);
			const now = Date.now();
			runtime.keys[1].quota = {
				buckets: [{ id: "w", kind: "window", unit: "percent", usedPct: 80, observedAt: now }],
				primary: "w",
				source: "headers",
				fetchedAt: now,
			};
			const beforePin = mock.statusesWritten.length;
			await mock.controller.pinEntry(mock.ctx, "fireworks", "B");
			check(
				"v022 M6: pinEntry refreshes the quota footer immediately",
				mock.statusesWritten.length === beforePin + 1 && mock.statusesWritten.at(-1)?.[1] === "80%",
				JSON.stringify({ statuses: mock.statusesWritten, installed: runtime?.installed }),
			);
		}
		{
			scenario(
				"v022-m6-footer-clear",
				{
					leases: false,
					useStoredLoginFirst: false,
					providers: [
						{
							name: "fireworks",
							keys: [{ name: "A", value: "opaque-footer-clear" }],
							quota: {
								from: ["headers"],
								headers: { used: "x-used" },
								status: "{{primary.usedPct}}%",
								footer: true,
								quotas: [{ id: "w", primary: true, usedPct: "used" }],
							},
						},
					],
				},
			);
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			await request(mock);
			await mock.call(
				"after_provider_response",
				{ type: "after_provider_response", status: 200, headers: { "x-used": "10" } },
				mock.ctx,
			);
			const beforeFail = mock.statusesWritten.length;
			await fail(mock, "402 Payment Required");
			check(
				"v022 M6: clearKey clears the quota footer when no credential remains",
				mock.statusesWritten.length === beforeFail + 1 && mock.statusesWritten.at(-1)?.[1] === undefined,
				JSON.stringify({ statuses: mock.statusesWritten }),
			);
		}

		// M7: global useStoredLoginFirst toggle updates live routing immediately.
		{
			const POOL_A = "opaque-m7-a";
			const LOGIN_KEY = "opaque-m7-login";
			scenario(
				"v022-m7-global-toggle",
				{
					leases: false,
					useStoredLoginFirst: false,
					providers: [{ name: "fireworks", keys: [{ name: "A", value: POOL_A }] }],
				},
			);
			writeAuth("fireworks", { type: "api_key", key: LOGIN_KEY });
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: { type: "api_key", key: LOGIN_KEY } },
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const on = await mock.controller.setGlobalSetting(mock.ctx, { useStoredLoginFirst: true });
			const switchedOn =
				on.ok === true &&
				runtime?.storedLogin?.value === LOGIN_KEY &&
				runtime?.installed?.name === "__stored_login__" &&
				mock.removeCalls.includes("fireworks");
			const off = await mock.controller.setGlobalSetting(mock.ctx, { useStoredLoginFirst: false });
			check(
				"v022 M7: toggling global useStoredLoginFirst updates live routing without waiting for a turn",
				switchedOn &&
					off.ok === true &&
					runtime?.storedLogin === undefined &&
					runtime?.installed?.name === "A" &&
					mock.setCalls.at(-1)?.apiKey === POOL_A,
				JSON.stringify({
					switchedOn,
					on,
					off,
					installed: runtime?.installed,
					storedLogin: runtime?.storedLogin,
					sets: mock.setCalls,
					removes: mock.removeCalls,
				}),
			);
		}

		// M9: stale spent balance readings stop excluding keys under quota-first.
		{
			const rotation = await import("../src/rotation.ts");
			const { EXHAUSTION_CAP_MS } = await import("../src/quota.ts");
			const now = Date.now();
			const stale = now - EXHAUSTION_CAP_MS - 1_000;
			const states = rotation.initKeyStates([
				{ name: "stale-a", value: "opaque-stale-a" },
				{ name: "stale-b", value: "opaque-stale-b" },
			]);
			for (const state of states) {
				state.quota = {
					buckets: [{ id: "bal", kind: "balance", unit: "usd", remaining: 0, observedAt: stale }],
					primary: "bal",
					source: "endpoint",
					fetchedAt: stale,
				};
			}
			check(
				"v022 M9: stale spent balance readings re-enter quota-first rotation",
				rotation.pickStrategyNext(states, 0, "quota-first", now) === 1,
				String(rotation.pickStrategyNext(states, 0, "quota-first", now)),
			);
		}
		{
			const POOL_A = "opaque-m9-a";
			const POOL_B = "opaque-m9-b";
			scenario("v022-m9-balance-reprobe", {
				leases: false,
				useStoredLoginFirst: false,
				providers: [
					{
						name: "fireworks",
						strategy: "quota-first",
						keys: [
							{ name: "A", value: POOL_A },
							{ name: "B", value: POOL_B },
						],
						quota: {
							from: ["endpoint"],
							endpoint: { url: "https://quota-balance.example.test/usage", authFrom: "key" },
							quotas: [{ id: "bal", kind: "balance", remaining: "p" }],
						},
					},
				],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.controller.prepare(mock.ctx);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const { EXHAUSTION_CAP_MS } = await import("../src/quota.ts");
			const stale = Date.now() - EXHAUSTION_CAP_MS - 1_000;
			runtime.keys[1].quota = {
				buckets: [{ id: "bal", kind: "balance", unit: "usd", remaining: 0, observedAt: stale }],
				primary: "bal",
				source: "endpoint",
				fetchedAt: stale,
			};
			const originalFetch = globalThis.fetch;
			const requests = [];
			globalThis.fetch = async (url, init) => {
				requests.push({ url: String(url), headers: init?.headers ?? {} });
				return {
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({ p: 12 }),
					text: async () => JSON.stringify({ p: 12 }),
				};
			};
			try {
				await mock.controller.refreshQuota(mock.ctx, { force: true });
			} finally {
				globalThis.fetch = originalFetch;
			}
			check(
				"v022 M9: refreshQuota re-probes a stale spent balance entry under quota-first",
				requests.some((entry) => JSON.stringify(entry.headers).includes(POOL_B)) &&
					runtime.keys[1].quota?.buckets[0]?.remaining === 12,
				JSON.stringify({ requests: requests.map((entry) => entry.headers), quota: runtime.keys[1].quota }),
			);
		}

		// L3: equal-expiry credentials with different refresh tokens are not mutually newer.
		{
			const files = scenario("v022-l3-equal-expiry", {
				providers: [
					{
						name: "openai",
						accounts: [
							{
								name: "A",
								credential: makeOAuth({
									accountId: "A",
									access: "opaque-l3-old",
									refresh: "r-l3-old",
									expires: 9_000_000_000_000,
								}),
							},
						],
					},
				],
			});
			const mock = makeMock({
				providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
				stored: {
					openai: makeOAuth({
						accountId: "A",
						access: "opaque-l3-live",
						refresh: "r-l3-live",
						expires: 9_000_000_000_000,
					}),
				},
				activeProvider: "openai",
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("openai");
			const account = readConfig(files.configFile).providers[0].accounts[0];
			check(
				"v022 L3: equal-expiry differing refresh tokens are not treated as newer",
				account.credential.refresh === "r-l3-old" &&
					account.credential.access === "opaque-l3-old" &&
					runtime?.installed?.name === "A" &&
					mock.stored.get("openai")?.refresh === "r-l3-live",
				JSON.stringify({ account: account.credential, installed: runtime?.installed, stored: mock.stored.get("openai") }),
			);
		}

		// L4: refreshStoredLogin falls back to injected overlay tracking when hasRuntimeApiKey is absent.
		{
			const LOGIN_KEY = "opaque-l4-login";
			const POOL_A = "opaque-l4-a";
			scenario(
				"v022-l4-overlay-fallback",
				loginPool([{ name: "A", value: POOL_A }, { name: "B", value: "opaque-l4-b" }]),
				{
					state: {
						version: 1,
						providers: {
							fireworks: {
								exhausted: {
									__stored_login__: {
										at: 1,
										reason: "402 credits depleted",
										pool: "login",
										status: 402,
										fingerprint: keyFingerprint(LOGIN_KEY),
									},
								},
							},
						},
					},
				},
			);
			writeAuth("fireworks", { type: "api_key", key: LOGIN_KEY });
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				stored: { fireworks: { type: "api_key", key: LOGIN_KEY } },
			});
			delete mock.registry.runtime.credentials.hasRuntimeApiKey;
			await startSession(mock);
			await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			check(
				"v022 L4: refreshStoredLogin uses injected overlay tracking when hasRuntimeApiKey is absent",
				runtime?.storedLogin?.value === LOGIN_KEY &&
					runtime?.storedLogin?.exhausted?.fingerprint === keyFingerprint(LOGIN_KEY) &&
					runtime?.installed?.name === "A",
				JSON.stringify({ storedLogin: runtime?.storedLogin, installed: runtime?.installed }),
			);
		}

		// L10: all-OAuth-cooldown keeps rt.installed like the exhausted-all path.
		{
			scenario("v022-l10-oauth-cooldown", {
				providers: [
					{
						name: "openai",
						accounts: [
							{
								name: "A",
								credential: makeOAuth({ accountId: "A", access: "opaque-l10-a", refresh: "r-l10-a", expires: 9_000_000_000_000 }),
							},
							{
								name: "B",
								credential: makeOAuth({ accountId: "B", access: "opaque-l10-b", refresh: "r-l10-b", expires: 9_000_000_000_001 }),
							},
						],
					},
				],
			});
			const mock = makeMock({
				providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
				stored: {
					openai: makeOAuth({ accountId: "A", access: "opaque-l10-a", refresh: "r-l10-a", expires: 9_000_000_000_000 }),
				},
				activeProvider: "openai",
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("openai");
			runtime.keys[1].cooldownUntil = Date.now() + 1_000;
			await sendRequest(mock, "openai");
			await mock.call("message_end", errorMessage("openai", "401 Unauthorized"), mock.ctx);
			check(
				"v022 L10: OAuth cooldown-all keeps the installed account tracked",
				runtime?.installed?.name === "A",
				JSON.stringify({ installed: runtime?.installed, keys: runtime?.keys.map((key) => [key.name, key.cooldownUntil]) }),
			);
		}

		// Perf H4: no duplicate syncExhaustion in before_agent_start, and freshness gates cache reads.
		{
			const files = scenario(
				"v022-perf-h4-sync",
				{
					leases: false,
					useStoredLoginFirst: false,
					providers: [
						{
							name: "fireworks",
							strategy: "round-robin",
							keys: [
								{ name: "A", value: "opaque-h4-a" },
								{ name: "B", value: "opaque-h4-b" },
							],
						},
					],
				},
				{
					state: {
						version: 1,
						providers: {
							fireworks: {
								exhausted: {
									B: { at: 1, reason: "402 credits depleted", pool: "keys", status: 402, fingerprint: keyFingerprint("opaque-h4-b") },
								},
							},
						},
					},
				},
			);
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const originalRead = fs.readFileSync;
			let stateReads = 0;
			fs.readFileSync = (file, ...args) => {
				if (String(file) === files.stateFile) stateReads += 1;
				return originalRead.call(fs, file, ...args);
			};
			syncBuiltinESMExports();
			try {
				await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
			} finally {
				fs.readFileSync = originalRead;
				syncBuiltinESMExports();
			}
			check(
				"v022 perf H4: advanceForStrategy reuses activate's exhaustion sync",
				stateReads === 1,
				JSON.stringify({ stateReads }),
			);
		}
		{
			scenario("v022-perf-h4-seed-fresh", {
				leases: false,
				useStoredLoginFirst: false,
				providers: [
					{
						name: "fireworks",
						keys: [{ name: "A", value: "opaque-h4-c" }],
						quota: {
							from: ["endpoint"],
							endpoint: { url: "https://quota-fresh-seed.example.test/usage" },
							quotas: [{ id: "w", primary: true, usedPct: "p" }],
						},
					},
				],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.controller.prepare(mock.ctx);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const now = Date.now();
			runtime.keys[0].quota = {
				buckets: [{ id: "w", kind: "window", unit: "percent", usedPct: 10, observedAt: now }],
				primary: "w",
				source: "endpoint",
				fetchedAt: now,
			};
			const { QuotaCacheStore } = await import("../src/quota-cache.ts");
			const originalLoad = QuotaCacheStore.prototype.load;
			let loads = 0;
			QuotaCacheStore.prototype.load = function (...args) {
				loads += 1;
				return originalLoad.apply(this, args);
			};
			try {
				await mock.controller.seedQuotaFromCache("fireworks");
			} finally {
				QuotaCacheStore.prototype.load = originalLoad;
			}
			check(
				"v022 perf H4: seedQuotaFromCache skips cache load for fresh endpoint readings",
				loads === 0,
				JSON.stringify({ loads }),
			);
		}
		{
			scenario("v022-perf-h4-refresh-fresh", {
				leases: false,
				useStoredLoginFirst: false,
				providers: [
					{
						name: "fireworks",
						keys: [{ name: "A", value: "opaque-h4-d" }],
						quota: {
							from: ["endpoint"],
							endpoint: { url: "https://quota-fresh-refresh.example.test/usage" },
							quotas: [{ id: "w", primary: true, usedPct: "p" }],
						},
					},
				],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.controller.prepare(mock.ctx);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			runtime.installed = { name: "A", owned: false };
			const now = Date.now();
			runtime.keys[0].quota = {
				buckets: [{ id: "w", kind: "window", unit: "percent", usedPct: 10, observedAt: now }],
				primary: "w",
				source: "endpoint",
				fetchedAt: now,
			};
			const { QuotaCacheStore } = await import("../src/quota-cache.ts");
			const originalLoad = QuotaCacheStore.prototype.load;
			let loads = 0;
			QuotaCacheStore.prototype.load = function (...args) {
				loads += 1;
				return originalLoad.apply(this, args);
			};
			try {
				await mock.controller.refreshQuota(mock.ctx);
			} finally {
				QuotaCacheStore.prototype.load = originalLoad;
			}
			check(
				"v022 perf H4: refreshQuota skips cache load for fresh endpoint readings",
				loads === 0,
				JSON.stringify({ loads }),
			);
		}

		// Perf M5: zero-provider config never reads state.
		{
			const files = scenario("v022-perf-m5-zero-pools", { providers: [] });
			writeFileSync(files.stateFile, "not JSON");
			const mock = makeMock({ providers: {} });
			await startSession(mock);
			check(
				"v022 perf M5: zero-provider config never loads state",
				!mock.notifications.some((entry) => /state file|corrupt/i.test(entry.message)),
				JSON.stringify(mock.notifications),
			);
		}

		// Perf L1: no-op setActive does not acquire the state lock.
		{
			const files = scenario(
				"v022-perf-l1-active-noop",
				{
					leases: false,
					useStoredLoginFirst: false,
					providers: [{ name: "fireworks", keys: [{ name: "A", value: "opaque-l1-a" }] }],
				},
				{ state: { version: 1, providers: { fireworks: { active: "A" } } } },
			);
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			writeFileSync(`${files.stateFile}.lock`, `${process.ppid !== process.pid ? process.ppid : process.pid + 1}\n`);
			await startSession(mock);
			check(
				"v022 perf L1: setActive skips no-op lock acquisition",
				!mock.notifications.some((entry) => /locked by another writer|could not save runtime state/i.test(entry.message)),
				JSON.stringify(mock.notifications),
			);
		}

		// Perf H2 + M5: lazy command registration, async completions with 5s config fallback cache.
		{
			const configAlpha = scenario("v022-perf-h2-completions", {
				providers: [{ name: "alpha", keys: [{ name: "A", value: "opaque-alpha" }] }],
			});
			let registered;
			const fakePi = {
				on() {},
				registerCommand(name, options) {
					registered = { name, ...options };
				},
			};
			mod.default(fakePi);
			const first = await registered.getArgumentCompletions("status ");
			writeFileSync(
				configAlpha.configFile,
				JSON.stringify({ providers: [{ name: "beta", keys: [{ name: "B", value: "opaque-beta" }] }] }, null, 2),
			);
			const realNow = Date.now;
			let fakeNow = realNow();
			Date.now = () => fakeNow;
			let cached;
			let refreshed;
			try {
				cached = await registered.getArgumentCompletions("status ");
				fakeNow += 5_001;
				refreshed = await registered.getArgumentCompletions("status ");
			} finally {
				Date.now = realNow;
			}
			const mock = makeMock({ providers: {} });
			await registered.handler("help", mock.ctx);
			check(
				"v022 perf H2/M5: lazy /keygate command registers inline description, cached completions and handler",
				registered?.name === "keygate" &&
					registered.description ===
						"manage credential pools — /keygate status, account, add, import, enable, remove, strategy, triggers, quota, notifications, reset, reload" &&
					first?.some((item) => item.label === "alpha") === true &&
					cached?.some((item) => item.label === "alpha") === true &&
					refreshed?.some((item) => item.label === "beta") === true &&
					mock.notifications.some((entry) => /command help/.test(entry.message)),
				JSON.stringify({ registered: Boolean(registered), first, cached, refreshed, notifications: mock.notifications }),
			);
		}
	}

	// -----------------------------------------------------------------------
	// 20. v0.2.3 M3: per-turn credentials sync scoped to the active provider
	// -----------------------------------------------------------------------
	{
		const writeAuthMap = (credentials) => {
			const agentDir = process.env.PI_CODING_AGENT_DIR;
			if (!agentDir) throw new Error("no fixture agent dir");
			writeFileSync(join(agentDir, "auth.json"), JSON.stringify(credentials, null, 2));
		};
		const startSession = (mock) => mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const turn = (mock) => mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
		const readProviders = (mock) => mock.events.filter((event) => event.type === "read").map((event) => event.providerId);
		const oauthProvider = () => defaultProvider("openai", { apiKey: {}, oauth: {} });
		const oauthAnthropicProvider = () => defaultProvider("anthropic", { apiKey: {}, oauth: {} });
		const oauthAccount = (name, access = `access-${name}`, refresh = `refresh-${name}`, expires = 9_000_000_000_000) => ({
			credential: makeOAuth({ accountId: name, access, refresh, expires }),
		});

		// Inactive OAuth pool is not read/reconciled on another provider's turn.
		{
			const files = scenario("v023-m3-inactive-oauth", {
				leases: false,
				providers: [
					{
						name: "openai",
						accounts: [
							{ name: "A", ...oauthAccount("A") },
							{ name: "B", ...oauthAccount("B") },
						],
					},
					{ name: "anthropic", accounts: [{ name: "C", ...oauthAccount("C") }, { name: "D", ...oauthAccount("D") }] },
				],
			});
			const mock = makeMock({
				providers: { openai: oauthProvider(), anthropic: oauthAnthropicProvider() },
				stored: {
					openai: makeOAuth({ accountId: "A", access: "access-A", refresh: "refresh-A", expires: 9_000_000_000_000 }),
					anthropic: makeOAuth({ accountId: "C", access: "access-C", refresh: "refresh-C", expires: 9_000_000_000_000 }),
				},
				activeProvider: "openai",
			});
			await startSession(mock);
			const sessionReads = readProviders(mock);
			mock.events.length = 0;
			mock.setStored(
				"anthropic",
				makeOAuth({ accountId: "D", access: "login-d", refresh: "login-d-refresh", expires: 9_000_000_000_900 }),
			);
			await turn(mock);
			const reads = readProviders(mock);
			const anthropicRuntime = mock.controller.getRuntimes().get("anthropic");
			check(
				"v023 M3: session_start reconciles every OAuth pool",
				sessionReads.includes("openai") && sessionReads.includes("anthropic"),
				JSON.stringify(sessionReads),
			);
			check(
				"v023 M3: before_agent_start skips inactive OAuth pools",
				!reads.includes("anthropic") && reads.every((providerId) => providerId === "openai"),
				JSON.stringify(reads),
			);
			check(
				"v023 M3: inactive OAuth drift is not adopted on another provider's turn",
				anthropicRuntime?.currentIndex === 0 && anthropicRuntime?.keys[1]?.credential?.access === "access-D",
				JSON.stringify({
					currentIndex: anthropicRuntime?.currentIndex,
					access: anthropicRuntime?.keys.map((key) => key.credential?.access),
					state: readState(files.stateFile),
				}),
			);
		}

		// Inactive keys pool is not read or refreshed on another provider's turn.
		{
			const files = scenario("v023-m3-inactive-keys", {
				leases: false,
				providers: [
					{ name: "fireworks", keys: [{ name: "A", value: "opaque-m3-a" }] },
					{ name: "anthropic", keys: [{ name: "C", value: "opaque-m3-c" }] },
				],
			});
			writeAuthMap({
				fireworks: { type: "api_key", key: "opaque-m3-login-fw" },
				anthropic: { type: "api_key", key: "opaque-m3-login-an" },
			});
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks"), anthropic: defaultProvider("anthropic") },
				stored: {
					fireworks: { type: "api_key", key: "opaque-m3-login-fw" },
					anthropic: { type: "api_key", key: "opaque-m3-login-an" },
				},
				activeProvider: "fireworks",
			});
			await startSession(mock);
			const sessionReads = readProviders(mock);
			mock.events.length = 0;
			writeAuthMap({
				fireworks: { type: "api_key", key: "opaque-m3-login-fw" },
				anthropic: { type: "api_key", key: "opaque-m3-login-an-2" },
			});
			mock.setStored("anthropic", { type: "api_key", key: "opaque-m3-login-an-2" });
			await turn(mock);
			const reads = readProviders(mock);
			const anthropicRuntime = mock.controller.getRuntimes().get("anthropic");
			check(
				"v023 M3: session_start scans every keys pool's stored login",
				sessionReads.includes("fireworks") && sessionReads.includes("anthropic"),
				JSON.stringify(sessionReads),
			);
			check(
				"v023 M3: before_agent_start skips inactive keys pools",
				!reads.includes("anthropic") && reads.every((providerId) => providerId === "fireworks"),
				JSON.stringify(reads),
			);
			check(
				"v023 M3: an inactive stored-login change waits for a full scan",
				anthropicRuntime?.storedLogin?.value === "opaque-m3-login-an",
				JSON.stringify({ storedLogin: anthropicRuntime?.storedLogin?.value, state: readState(files.stateFile) }),
			);
		}

		// No auth.json snapshot when no targeted pool needs the overlay view.
		{
			scenario("v023-m3-no-overlay-snapshot", {
				leases: false,
				useStoredLoginFirst: true,
				providers: [{ name: "fireworks", keys: [{ name: "A", value: "opaque-m3-pool" }] }],
			});
			const authFile = join(process.env.PI_CODING_AGENT_DIR, "auth.json");
			writeAuthMap({ fireworks: { type: "api_key", key: "opaque-m3-login" } });
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				stored: { fireworks: { type: "api_key", key: "opaque-m3-login" } },
				activeProvider: "fireworks",
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			let authReads = 0;
			const originalRead = fs.readFileSync;
			fs.readFileSync = (file, ...args) => {
				if (String(file) === authFile) authReads += 1;
				return originalRead.call(fs, file, ...args);
			};
			syncBuiltinESMExports();
			try {
				await turn(mock);
			} finally {
				fs.readFileSync = originalRead;
				syncBuiltinESMExports();
			}
			check(
				"v023 M3: syncStoredLogins avoids auth.json snapshot when no overlay is present",
				authReads === 0 && runtime?.storedLogin?.value === "opaque-m3-login",
				JSON.stringify({ authReads, storedLogin: runtime?.storedLogin?.value }),
			);
		}
		{
			scenario("v023-m3-oauth-turn-no-keys-snapshot", {
				leases: false,
				providers: [
					{ name: "openai", accounts: [{ name: "A", ...oauthAccount("A") }] },
					{ name: "fireworks", keys: [{ name: "K", value: "opaque-m3-k" }] },
				],
			});
			const authFile = join(process.env.PI_CODING_AGENT_DIR, "auth.json");
			writeAuthMap({ fireworks: { type: "api_key", key: "opaque-m3-fw-login" } });
			const mock = makeMock({
				providers: { openai: oauthProvider(), fireworks: defaultProvider("fireworks") },
				stored: {
					openai: makeOAuth({ accountId: "A", access: "access-A", refresh: "refresh-A", expires: 9_000_000_000_000 }),
					fireworks: { type: "api_key", key: "opaque-m3-fw-login" },
				},
				activeProvider: "openai",
			});
			await startSession(mock);
			let authReads = 0;
			const originalRead = fs.readFileSync;
			fs.readFileSync = (file, ...args) => {
				if (String(file) === authFile) authReads += 1;
				return originalRead.call(fs, file, ...args);
			};
			syncBuiltinESMExports();
			try {
				await turn(mock);
			} finally {
				fs.readFileSync = originalRead;
				syncBuiltinESMExports();
			}
			check(
				"v023 M3: an active OAuth turn does not read auth.json for inactive keys pools",
				authReads === 0,
				JSON.stringify({ authReads }),
			);
		}

		// Active provider still detects mid-session /login, /logout and OAuth drift.
		{
			scenario("v023-m3-active-login-logout", {
				leases: false,
				providers: [
					{
						name: "fireworks",
						keys: [
							{ name: "A", value: "opaque-m3-pool-a" },
							{ name: "B", value: "opaque-m3-pool-b" },
						],
					},
				],
			});
			writeAuthMap({ fireworks: { type: "api_key", key: "opaque-m3-login-1" } });
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				stored: { fireworks: { type: "api_key", key: "opaque-m3-login-1" } },
				activeProvider: "fireworks",
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			writeAuthMap({ fireworks: { type: "api_key", key: "opaque-m3-login-2" } });
			mock.setStored("fireworks", { type: "api_key", key: "opaque-m3-login-2" });
			await turn(mock);
			check(
				"v023 M3: active provider detects a mid-session /login on before_agent_start",
				runtime?.installed?.name === "__stored_login__" && runtime?.storedLogin?.value === "opaque-m3-login-2",
				JSON.stringify({ installed: runtime?.installed, storedLogin: runtime?.storedLogin?.value }),
			);
			writeAuthMap({});
			mock.stored.delete("fireworks");
			await turn(mock);
			check(
				"v023 M3: active provider detects a mid-session /logout on before_agent_start",
				runtime?.installed?.name === "A" && runtime?.storedLogin === undefined,
				JSON.stringify({ installed: runtime?.installed, storedLogin: runtime?.storedLogin }),
			);
		}
		{
			const files = scenario(
				"v023-m3-active-oauth-drift",
				{
					leases: false,
					providers: [
						{
							name: "openai",
							accounts: [
								{ name: "A", ...oauthAccount("A") },
								{ name: "B", ...oauthAccount("B") },
							],
						},
						{ name: "anthropic", accounts: [{ name: "C", ...oauthAccount("C") }] },
					],
				},
				{ state: { version: 1, providers: { openai: { active: "A" } } } },
			);
			const mock = makeMock({
				providers: { openai: oauthProvider(), anthropic: oauthAnthropicProvider() },
				stored: {
					openai: makeOAuth({ accountId: "A", access: "access-A", refresh: "refresh-A", expires: 9_000_000_000_000 }),
					anthropic: makeOAuth({ accountId: "C", access: "access-C", refresh: "refresh-C", expires: 9_000_000_000_000 }),
				},
				activeProvider: "openai",
			});
			await startSession(mock);
			mock.setStored(
				"openai",
				makeOAuth({ accountId: "B", access: "login-b", refresh: "login-b-refresh", expires: 9_000_000_000_900 }),
			);
			await turn(mock);
			const runtime = mock.controller.getRuntimes().get("openai");
			check(
				"v023 M3: active OAuth pool still detects mid-session credential drift",
				runtime?.currentIndex === 1 &&
					runtime?.keys[1]?.credential?.access === "login-b" &&
					readState(files.stateFile)?.providers?.openai?.active === "B",
				JSON.stringify({
					currentIndex: runtime?.currentIndex,
					access: runtime?.keys.map((key) => key.credential?.access),
					state: readState(files.stateFile),
				}),
			);
		}

		// reloadAll / session_start / prepare keep the full cross-pool scan.
		{
			scenario("v023-m3-full-scan-oauth", {
				leases: false,
				providers: [
					{ name: "openai", accounts: [{ name: "A", ...oauthAccount("A") }] },
					{ name: "anthropic", accounts: [{ name: "C", ...oauthAccount("C") }] },
				],
			});
			const mock = makeMock({
				providers: { openai: oauthProvider(), anthropic: oauthAnthropicProvider() },
				stored: {
					openai: makeOAuth({ accountId: "A", access: "access-A", refresh: "refresh-A", expires: 9_000_000_000_000 }),
					anthropic: makeOAuth({ accountId: "C", access: "access-C", refresh: "refresh-C", expires: 9_000_000_000_000 }),
				},
				activeProvider: "openai",
			});
			await startSession(mock);
			const startReads = readProviders(mock);
			mock.events.length = 0;
			await mock.controller.reloadAll(mock.ctx, { resume: true });
			const reloadReads = readProviders(mock);
			check(
				"v023 M3: reloadAll scans every pool",
				reloadReads.includes("openai") && reloadReads.includes("anthropic"),
				JSON.stringify({ startReads, reloadReads }),
			);
		}
		{
			scenario("v023-m3-full-scan-prepare", {
				leases: false,
				providers: [
					{ name: "fireworks", keys: [{ name: "A", value: "opaque-m3-prepare-a" }] },
					{ name: "anthropic", keys: [{ name: "C", value: "opaque-m3-prepare-c" }] },
				],
			});
			writeAuthMap({
				fireworks: { type: "api_key", key: "opaque-m3-prepare-fw" },
				anthropic: { type: "api_key", key: "opaque-m3-prepare-an" },
			});
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks"), anthropic: defaultProvider("anthropic") },
				stored: {
					fireworks: { type: "api_key", key: "opaque-m3-prepare-fw" },
					anthropic: { type: "api_key", key: "opaque-m3-prepare-an" },
				},
				activeProvider: "fireworks",
			});
			await mock.controller.prepare(mock.ctx);
			const prepareReads = readProviders(mock);
			check(
				"v023 M3: prepare scans every pool",
				prepareReads.includes("fireworks") && prepareReads.includes("anthropic"),
				JSON.stringify(prepareReads),
			);
		}
	}
	// -----------------------------------------------------------------------
	// 21. v0.2.3 exhaustion, attribution & swapping hardening (H5, M2, M4, M5, L1, L3)
	// -----------------------------------------------------------------------
	{
		const startSession = (mock) => mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const request = (mock) => mock.call("before_provider_request", { type: "before_provider_request", payload: {} }, mock.ctx);
		const keysProvider = (keys) => ({ leases: false, useStoredLoginFirst: false, providers: [{ name: "fireworks", keys }] });

		// H5: keys message_end without an observed request never blames the installed key.
		{
			const files = scenario("v023-h5-keys-no-request", keysProvider([
				{ name: "A", value: "opaque-h5-a" },
				{ name: "B", value: "opaque-h5-b" },
			]));
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const setsBefore = mock.setCalls.length;
			await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
			check(
				"v023 H5: unattributed keys failure is ignored",
				runtime?.keys[0]?.exhausted === undefined &&
					runtime?.keys[1]?.exhausted === undefined &&
					runtime?.keys[0]?.failures === 0 &&
					runtime?.installed?.name === "A" &&
					mock.setCalls.length === setsBefore &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted === undefined,
				JSON.stringify({ keys: runtime?.keys.map((key) => [key.name, key.exhausted, key.failures]), installed: runtime?.installed, sets: mock.setCalls.length, state: readState(files.stateFile) }),
			);
		}

		// H5: virtual-router errors never blame the active physical pool key.
		{
			scenario("v023-h5-virtual", keysProvider([
				{ name: "A", value: "opaque-h5-v-a" },
				{ name: "B", value: "opaque-h5-v-b" },
			]));
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				model: { provider: "krvirtual", id: "auto", api: "pi-virtual" },
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const setsBefore = mock.setCalls.length;
			await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
			check(
				"v023 H5: virtual-router failure does not charge the active physical key",
				runtime?.keys[0]?.exhausted === undefined &&
					runtime?.keys[0]?.failures === 0 &&
					runtime?.installed?.name === "A" &&
					mock.setCalls.length === setsBefore,
				JSON.stringify({ keys: runtime?.keys.map((key) => [key.name, key.exhausted, key.failures]), installed: runtime?.installed, sets: mock.setCalls.length }),
			);
		}

		// H5: OAuth pre-dispatch refresh failures still use the installed-account fallback,
		// while other unattributed OAuth failures do not.
		{
			scenario("v023-h5-oauth-fallback", {
				providers: [{
					name: "openai",
					accounts: [
						{ name: "A", credential: makeOAuth({ accountId: "A", access: "opaque-h5-oa", refresh: "r-h5-oa", expires: 9_000_000_000_000 }) },
						{ name: "B", credential: makeOAuth({ accountId: "B", access: "opaque-h5-ob", refresh: "r-h5-ob", expires: 9_000_000_000_001 }) },
					],
				}],
			});
			const mock = makeMock({
				providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
				stored: { openai: makeOAuth({ accountId: "A", access: "opaque-h5-oa", refresh: "r-h5-oa", expires: 9_000_000_000_000 }) },
				activeProvider: "openai",
			});
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("openai");
			await mock.call("message_end", errorMessage("openai", "401 Unauthorized"), mock.ctx);
			check(
				"v023 H5: unattributed non-refresh OAuth failure is ignored",
				runtime?.installed?.name === "A" && runtime?.keys[0]?.failures === 0 && runtime?.keys[0]?.exhausted === undefined,
				JSON.stringify({ installed: runtime?.installed, keys: runtime?.keys.map((key) => [key.name, key.failures, key.exhausted]) }),
			);
			await mock.call("message_end", errorMessage("openai", "OAuth refresh failed: invalid_grant"), mock.ctx);
			check(
				"v023 H5: unattributed OAuth refresh failure still charges the installed account",
				runtime?.keys[0]?.failures === 1 && runtime?.installed?.name === "B",
				JSON.stringify({ installed: runtime?.installed, keys: runtime?.keys.map((key) => [key.name, key.failures, key.exhausted]) }),
			);
		}

		// L3: a single-key temporary cooldown is reported as cooled down/unavailable, not exhausted.
		for (const [label, errorText, triggers] of [
			["429", "429 rate limited", { rateLimit: true }],
			["401", "401 Unauthorized", {}],
		]) {
			const files = scenario(`v023-l3-${label}`, {
				leases: false,
				useStoredLoginFirst: false,
				providers: [{ name: "fireworks", keys: [{ name: "A", value: `opaque-l3-${label}` }], triggers }],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			await request(mock);
			await mock.call("message_end", errorMessage("fireworks", errorText), mock.ctx);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const errors = mock.notifications.filter((entry) => entry.kind === "error");
			check(
				`v023 L3: sole key temporary ${label} cooldown is not called exhausted`,
				errors.length > 0 &&
					errors.some((entry) => /cooled down|unavailable/i.test(entry.message)) &&
					!errors.some((entry) => /all keys exhausted/i.test(entry.message)) &&
					runtime?.keys[0]?.exhausted === undefined &&
					readState(files.stateFile)?.providers?.fireworks?.exhausted === undefined,
				JSON.stringify({ notifications: mock.notifications, exhausted: runtime?.keys[0]?.exhausted, state: readState(files.stateFile) }),
			);
		}

		// M2: quota-first activation skips a fresh-spent balance entry.
		{
			const quota = {
				from: ["endpoint"],
				endpoint: { url: "https://quota-m2.example.test/usage", authFrom: "key" },
				quotas: [{ id: "bal", kind: "balance", remaining: "p" }],
			};
			scenario("v023-m2-activate", {
				leases: false,
				useStoredLoginFirst: false,
				providers: [{
					name: "fireworks",
					strategy: "quota-first",
					keys: [
						{ name: "A", value: "opaque-m2-a" },
						{ name: "B", value: "opaque-m2-b" },
					],
					quota,
				}],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const now = Date.now();
			runtime.keys[0].quota = {
				buckets: [{ id: "bal", kind: "balance", unit: "usd", remaining: 0, observedAt: now }],
				primary: "bal",
				source: "endpoint",
				fetchedAt: now,
			};
			runtime.keys[1].quota = {
				buckets: [{ id: "bal", kind: "balance", unit: "usd", remaining: 10, observedAt: now }],
				primary: "bal",
				source: "endpoint",
				fetchedAt: now,
			};
			runtime.installed = undefined;
			await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
			check(
				"v023 M2: quota-first activate skips a fresh-spent balance entry",
				runtime?.installed?.name === "B" && mock.setCalls.at(-1)?.apiKey === "opaque-m2-b",
				JSON.stringify({ installed: runtime?.installed, sets: mock.setCalls.map((entry) => entry.apiKey) }),
			);
		}

		// M2: quota-first failover skips a fresh-spent balance entry.
		{
			scenario("v023-m2-message-end", {
				leases: false,
				useStoredLoginFirst: false,
				providers: [{
					name: "fireworks",
					strategy: "quota-first",
					keys: [
						{ name: "A", value: "opaque-m2-me-a" },
						{ name: "B", value: "opaque-m2-me-b" },
						{ name: "C", value: "opaque-m2-me-c" },
					],
					quota: {
						from: ["endpoint"],
						endpoint: { url: "https://quota-m2-me.example.test/usage", authFrom: "key" },
						quotas: [{ id: "bal", kind: "balance", remaining: "p" }],
					},
				}],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			const now = Date.now();
			runtime.keys[1].quota = {
				buckets: [{ id: "bal", kind: "balance", unit: "usd", remaining: 0, observedAt: now }],
				primary: "bal",
				source: "endpoint",
				fetchedAt: now,
			};
			await request(mock);
			await mock.call("message_end", errorMessage("fireworks", "402 Payment Required"), mock.ctx);
			check(
				"v023 M2: quota-first failover skips a fresh-spent balance entry",
				runtime?.installed?.name === "C" && mock.setCalls.at(-1)?.apiKey === "opaque-m2-me-c",
				JSON.stringify({ installed: runtime?.installed, sets: mock.setCalls.map((entry) => entry.apiKey), quota: runtime?.keys[1]?.quota }),
			);
		}

		// M4: forced quota refresh includes a fresh-spent balance entry (subject to the 15s floor).
		{
			const POOL_A = "opaque-m4-a";
			const POOL_B = "opaque-m4-b";
			scenario("v023-m4-force-spent", {
				leases: false,
				useStoredLoginFirst: false,
				providers: [{
					name: "fireworks",
					strategy: "quota-first",
					keys: [
						{ name: "A", value: POOL_A },
						{ name: "B", value: POOL_B },
					],
					quota: {
						from: ["endpoint"],
						endpoint: { url: "https://quota-m4.example.test/usage", authFrom: "key" },
						quotas: [{ id: "bal", kind: "balance", remaining: "p" }],
					},
				}],
			});
			const mock = makeMock({ providers: { fireworks: defaultProvider("fireworks") }, activeProvider: "fireworks" });
			await mock.controller.prepare(mock.ctx);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			runtime.installed = { name: "A", owned: false };
			const observedAt = Date.now() - 20_000;
			runtime.keys[1].quota = {
				buckets: [{ id: "bal", kind: "balance", unit: "usd", remaining: 0, observedAt }],
				primary: "bal",
				source: "endpoint",
				fetchedAt: observedAt,
			};
			const originalFetch = globalThis.fetch;
			const requests = [];
			globalThis.fetch = async (url, init) => {
				requests.push({ url: String(url), headers: init?.headers ?? {} });
				return {
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({ p: 12 }),
					text: async () => JSON.stringify({ p: 12 }),
				};
			};
			try {
				await mock.controller.refreshQuota(mock.ctx, { force: true });
			} finally {
				globalThis.fetch = originalFetch;
			}
			check(
				"v023 M4: forced refresh re-probes a fresh-spent balance entry",
				requests.some((entry) => JSON.stringify(entry.headers).includes(POOL_B)) &&
					runtime.keys[1].quota?.buckets[0]?.remaining === 12,
				JSON.stringify({ requests: requests.map((entry) => entry.headers), quota: runtime.keys[1].quota }),
			);
		}

		// M5: scoped activate skips inactive pools that have no installed credential.
		{
			scenario("v023-m5-scope-loop", {
				leases: false,
				useStoredLoginFirst: false,
				providers: [
					{ name: "fireworks", keys: [{ name: "A", value: "opaque-m5-a" }] },
					{ name: "anthropic", keys: [{ name: "C", value: "opaque-m5-c" }] },
				],
			});
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks"), anthropic: defaultProvider("anthropic") },
				activeProvider: "fireworks",
			});
			await startSession(mock);
			const anthropicRuntime = mock.controller.getRuntimes().get("anthropic");
			anthropicRuntime.installed = undefined;
			const anthropicSetsBefore = mock.setCalls.filter((entry) => entry.providerId === "anthropic").length;
			await mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);
			const anthropicSetsAfter = mock.setCalls.filter((entry) => entry.providerId === "anthropic").length;
			check(
				"v023 M5: scoped activate does not bootstrap an inactive pool without an installed credential",
				anthropicRuntime?.installed === undefined && anthropicSetsAfter === anthropicSetsBefore,
				JSON.stringify({ installed: anthropicRuntime?.installed, before: anthropicSetsBefore, after: anthropicSetsAfter }),
			);
		}

		// L1: a foreign runtime overlay is not read as pi's stored login when hasRuntimeApiKey is absent.
		{
			const POOL_A = "opaque-l1-pool";
			scenario("v023-l1-foreign-overlay", {
				leases: false,
				useStoredLoginFirst: true,
				providers: [{ name: "fireworks", keys: [{ name: "A", value: POOL_A }] }],
			});
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
				statuses: { fireworks: { configured: true, source: "runtime" } },
			});
			delete mock.registry.runtime.credentials.hasRuntimeApiKey;
			await mock.registry.runtime.setRuntimeApiKey("fireworks", "opaque-l1-foreign");
			const readsBefore = mock.storeCalls.reads;
			const setsBefore = mock.setCalls.length;
			await startSession(mock);
			const runtime = mock.controller.getRuntimes().get("fireworks");
			check(
				"v023 L1: foreign runtime overlay is not misread as auth.json stored login",
				mock.storeCalls.reads === readsBefore &&
					runtime?.storedLogin === undefined &&
					mock.setCalls.length === setsBefore,
				JSON.stringify({ reads: mock.storeCalls.reads - readsBefore, storedLogin: runtime?.storedLogin, sets: mock.setCalls.length - setsBefore, notifications: mock.notifications }),
			);
		}
		// v0.2.4: startupNotice is OFF by default and emits clean pluralized text when enabled.
		{
			scenario("v024-startup-quiet", {
				providers: [{ name: "fireworks", keys: [{ name: "A", value: "opaque-v024-a" }] }],
			});
			const quietMock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
			});
			await startSession(quietMock);
			const quietNotices = quietMock.notifications.filter((n) => n.message.includes("keygate: active"));
			check(
				"v024: startup activation notice is hidden by default",
				quietNotices.length === 0,
				JSON.stringify(quietNotices),
			);

			scenario("v024-startup-on", {
				startupNotice: true,
				providers: [
					{
						name: "fireworks",
						keys: [
							{ name: "A", value: "opaque-v024-a" },
							{ name: "B", value: "opaque-v024-b" },
						],
					},
				],
			});
			const loudMock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
			});
			await startSession(loudMock);
			const loudNotices = loudMock.notifications.filter((n) => n.message.includes("keygate: active"));
			check(
				"v024: startup activation notice displays properly pluralized summary when enabled",
				loudNotices.length === 1 && loudNotices[0].message.includes("1 provider, 2 keys"),
				JSON.stringify(loudNotices),
			);
		}

		// v0.2.4: renameEntry updates config + state; moveEntry reorders config + runtime.
		{
			const files = scenario(
				"v024-rename-move",
				{
					leases: false,
					useStoredLoginFirst: false,
					providers: [
						{
							name: "fireworks",
							keys: [
								{ name: "key-1", value: "opaque-r-1" },
								{ name: "key-2", value: "opaque-r-2" },
								{ name: "key-3", value: "opaque-r-3" },
							],
						},
					],
				},
				{
					state: {
						version: 1,
						providers: {
							fireworks: {
								active: "key-1",
								exhausted: { "key-2": { at: 1, reason: "402 credits depleted", status: 402, pool: "keys" } },
							},
						},
					},
				},
			);
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
			});
			await startSession(mock);
			const renamed = await mock.controller.renameEntry(mock.ctx, "fireworks", "key-2", "backup");
			const stateAfter = readState(files.stateFile).providers.fireworks;
			const namesAfterRename = readConfig(files.configFile).providers[0].keys.map((k) => k.name);
			check(
				"v024: renameEntry renames entry in config, migrates exhaustion state, and reloads runtime",
				renamed.ok === true &&
					renamed.name === "backup" &&
					JSON.stringify(namesAfterRename) === JSON.stringify(["key-1", "backup", "key-3"]) &&
					stateAfter?.exhausted?.backup?.reason === "402 credits depleted" &&
					stateAfter?.exhausted?.["key-2"] === undefined &&
					mock.controller.getRuntimes().get("fireworks")?.keys.map((k) => k.name).join(",") === "key-1,backup,key-3",
				JSON.stringify({ renamed, namesAfterRename, stateAfter }),
			);

			const moved = await mock.controller.moveEntry(mock.ctx, "fireworks", "key-3", 0);
			const namesAfterMove = readConfig(files.configFile).providers[0].keys.map((k) => k.name);
			check(
				"v024: moveEntry reorders entries in config and reloads runtime order",
				moved.ok === true &&
					moved.index === 0 &&
					JSON.stringify(namesAfterMove) === JSON.stringify(["key-3", "key-1", "backup"]) &&
					mock.controller.getRuntimes().get("fireworks")?.keys.map((k) => k.name).join(",") === "key-3,key-1,backup",
				JSON.stringify({ moved, namesAfterMove }),
			);
		}
	}

	// -----------------------------------------------------------------------
	// v0.2.5 native-transparency & lean/perf regressions (F1, F5, F6, F7, F8, F10)
	// -----------------------------------------------------------------------
	{
		const startSession = (mock) => mock.call("session_start", { type: "session_start", reason: "start" }, mock.ctx);
		const turn = (mock) => mock.call("before_agent_start", { type: "before_agent_start" }, mock.ctx);

		// F1: omitting the only non-system message leaves no runnable context -> returns undefined (no "Retrying.").
		{
			scenario("v025-f1-no-retrying-custom-message", {
				useStoredLoginFirst: false,
				providers: [{ name: "fireworks", keys: [{ name: "A", value: "sk-f1-a" }, { name: "B", value: "sk-f1-b" }] }],
			});
			const mock = makeMock({
				providers: { fireworks: defaultProvider("fireworks") },
				activeProvider: "fireworks",
			});
			await startSession(mock);
			await sendRequest(mock, "fireworks");
			await mock.call("message_end", errorMessage("fireworks", "401 Unauthorized"), mock.ctx);
			const proposal = await mock.call(
				"agent_before_settle",
				settleEvent([assistantErrorIn("only-err", "fireworks")], false, []),
				mock.ctx,
			);
			check(
				"v025 F1: non-omittable trailing error returns undefined without synthetic Retrying message",
				proposal === undefined,
				JSON.stringify(proposal),
			);
		}

		// F5: before_agent_start skips reconcileAndActivate when active provider has no pool.
		{
			scenario("v025-f5-skip-unpooled-turn-reconcile", {
				providers: [
					{
						name: "openai",
						accounts: [
							{ name: "A", credential: makeOAuth({ access: "f5-a", refresh: "r-f5-a", accountId: "A" }) },
							{ name: "B", credential: makeOAuth({ access: "f5-b", refresh: "r-f5-b", accountId: "B" }) },
						],
					},
					{
						name: "fireworks",
						keys: [{ name: "K1", value: "sk-f5-k1" }],
					},
				],
			});
			const mock = makeMock({
				providers: {
					openai: defaultProvider("openai", { apiKey: {}, oauth: {} }),
					fireworks: defaultProvider("fireworks"),
					unpooled: defaultProvider("unpooled"),
				},
				stored: {},
				activeProvider: "unpooled",
			});
			await startSession(mock);
			mock.storeCalls.reads = 0;
			mock.events.length = 0;
			await turn(mock);
			check(
				"v025 F5: before_agent_start on unpooled provider skips reconciling pooled providers",
				mock.storeCalls.reads === 0 && mock.events.length === 0,
				JSON.stringify({ reads: mock.storeCalls.reads, events: mock.events }),
			);
		}

		// F6: ensureOverlayCleared skips removeRuntimeApiKey when no overlay is present.
		{
			scenario("v025-f6-skip-noop-remove-overlay", {
				providers: [
					{
						name: "openai",
						accounts: [
							{ name: "A", credential: makeOAuth({ access: "f6-a", refresh: "r-f6-a", accountId: "A" }) },
							{ name: "B", credential: makeOAuth({ access: "f6-b", refresh: "r-f6-b", accountId: "B" }) },
						],
					},
				],
			});
			const mock = makeMock({
				providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
				stored: {},
				activeProvider: "openai",
			});
			await startSession(mock);
			await mock.controller.pinEntry(mock.ctx, "openai", "B");
			check(
				"v025 F6: OAuth activation and pin skip removeRuntimeApiKey when no overlay exists",
				mock.removeCalls.length === 0,
				JSON.stringify(mock.removeCalls),
			);
			await mock.registry.runtime.setRuntimeApiKey("openai", "sk-f6-foreign");
			await mock.controller.pinEntry(mock.ctx, "openai", "A");
			check(
				"v025 F6: OAuth pin still clears a real runtime overlay when present",
				mock.removeCalls.includes("openai") && !mock.registry.runtime.credentials.hasRuntimeApiKey("openai"),
				JSON.stringify(mock.removeCalls),
			);
		}

		// F7: OAuth swap reuses preRead and applyAccount's written credential without post-write store.read().
		{
			scenario("v025-f7-fewer-oauth-reads", {
				providers: [
					{
						name: "openai",
						accounts: [
							{ name: "A", credential: makeOAuth({ access: "f7-a", refresh: "r-f7-a", accountId: "A" }) },
							{ name: "B", credential: makeOAuth({ access: "f7-b", refresh: "r-f7-b", accountId: "B" }) },
						],
					},
				],
			});
			const mock = makeMock({
				providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
				stored: {},
				activeProvider: "openai",
			});
			await startSession(mock);
			const startReads = mock.storeCalls.reads;
			mock.storeCalls.reads = 0;
			mock.storeCalls.modifies = 0;
			await sendRequest(mock, "openai");
			await mock.call("message_end", errorMessage("openai", "401 Unauthorized"), mock.ctx);
			check(
				"v025 F7: OAuth activation and swap avoid redundant store.read() calls",
				startReads <= 2 && mock.storeCalls.reads === 1 && mock.storeCalls.modifies === 1,
				JSON.stringify({ startReads, swapReads: mock.storeCalls.reads, swapModifies: mock.storeCalls.modifies }),
			);
		}

		// F8: ensurePrepared shares one auth.json read across keys pools and skips duplicate loadState on initial activate.
		{
			const files = scenario(
				"v025-f8-dedupe-startup-reads",
				{
					providers: [
						{ name: "fireworks", keys: [{ name: "A", value: "sk-f8-fw" }] },
						{ name: "anthropic", keys: [{ name: "A", value: "sk-f8-an" }] },
						{ name: "openai", keys: [{ name: "A", value: "sk-f8-oa" }] },
					],
				},
				{
					state: {
						version: 1,
						providers: {
							fireworks: { active: "A" },
							anthropic: { active: "A" },
							openai: { active: "A" },
						},
					},
				},
			);
			const authFile = join(files.agentDir, "auth.json");
			writeFileSync(authFile, JSON.stringify({}), "utf8");
			const originalReadFileSync = fs.readFileSync;
			let authReads = 0;
			let stateReads = 0;
			fs.readFileSync = (...args) => {
				const target = String(args[0] ?? "");
				if (target === authFile) authReads += 1;
				if (target === files.stateFile) stateReads += 1;
				return originalReadFileSync.apply(fs, args);
			};
			syncBuiltinESMExports();
			try {
				const mock = makeMock({
					providers: {
						fireworks: defaultProvider("fireworks"),
						anthropic: defaultProvider("anthropic"),
						openai: defaultProvider("openai"),
					},
					activeProvider: "fireworks",
				});
				await startSession(mock);
				check(
					"v025 F8: initial session_start reads auth.json once across 3 keys pools and avoids duplicate state read",
					authReads === 1 && stateReads === 1,
					JSON.stringify({ authReads, stateReads }),
				);
			} finally {
				fs.readFileSync = originalReadFileSync;
				syncBuiltinESMExports();
			}
		}

		// F10: OAuth requestFingerprint caches SHA-256 across requests and invalidates on credential mutation.
		{
			scenario("v025-f10-oauth-fingerprint-cache", {
				providers: [
					{
						name: "openai",
						accounts: [
							{ name: "A", credential: makeOAuth({ access: "f10-a", refresh: "r-f10-a", accountId: "A" }) },
							{ name: "B", credential: makeOAuth({ access: "f10-b", refresh: "r-f10-b", accountId: "B" }) },
						],
					},
				],
			});
			const cryptoMod = await import("node:crypto");
			const origCreateHash = cryptoMod.default.createHash;
			let hashCalls = 0;
			cryptoMod.default.createHash = (...args) => {
				hashCalls += 1;
				return origCreateHash.apply(cryptoMod.default, args);
			};
			syncBuiltinESMExports();
			try {
				const mock = makeMock({
					providers: { openai: defaultProvider("openai", { apiKey: {}, oauth: {} }) },
					stored: {},
					activeProvider: "openai",
				});
				await startSession(mock);
				hashCalls = 0;
				await sendRequest(mock, "openai");
				await mock.call("turn_end", { type: "turn_end" }, mock.ctx);
				const afterFirst = hashCalls;
				await sendRequest(mock, "openai");
				await mock.call("turn_end", { type: "turn_end" }, mock.ctx);
				const afterSecond = hashCalls;
				const rt = mock.controller.getRuntimes().get("openai");
				if (rt?.keys[0]?.credential) rt.keys[0].credential.access = "f10-a-rotated";
				await sendRequest(mock, "openai");
				await mock.call("turn_end", { type: "turn_end" }, mock.ctx);
				const afterRotate = hashCalls;
				check(
					"v025 F10: OAuth requestFingerprint caches unchanged credentials and recomputes on mutation",
					afterFirst === 1 && afterSecond === 1 && afterRotate === 2,
					JSON.stringify({ afterFirst, afterSecond, afterRotate }),
				);
			} finally {
				cryptoMod.default.createHash = origCreateHash;
				syncBuiltinESMExports();
			}
		}
	}
} finally {
	restoreEnv();
	try {
		rmSync(baseDir, { recursive: true, force: true });
	} catch {
		// best effort temp cleanup
	}
}

console.log(`\n${checks - failures}/${checks} runtime checks pass`);
if (failures > 0) process.exit(1);
