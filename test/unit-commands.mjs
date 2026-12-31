#!/usr/bin/env node
// Focused unit tests for commands.ts: parsing, completions, planners, handler fixes.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
	SUBCOMMANDS,
	commandCompletions,
	commandHelpText,
	handleKeyGateCommand,
	matchEntry,
	parseCommandArgs,
	planKeyAddition,
	planOAuthAddition,
} = await import("../src/commands.ts");
const { DEFAULT_TRIGGERS } = await import("../src/config.ts");

let checks = 0;
let failures = 0;
const check = (label, ok, detail) => {
	checks += 1;
	const pass = Boolean(ok);
	if (!pass) failures += 1;
	console.log(`${pass ? "PASS" : "FAIL"}  ${label}${!pass && detail !== undefined ? `  (${detail})` : ""}`);
};
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
/**
 * The masked prompt's value line, across every frame of a sequence: it may show bullets and
 * the caret and nothing else. A rolling "last four" suffix looked harmless per frame, yet a
 * recording of all frames spelled out the key.
 */
const maskedValueLine = (frame) => frame.split("\n").find((line) => line.includes("▏")) ?? "";
const maskShows = (frame) => !/^•*▏$/.test(maskedValueLine(frame));
const eqCase = (label, actual, expected) => {
	check(label, same(actual, expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
};

// ---------------------------------------------------------------------------
// 1. parseCommandArgs / SUBCOMMANDS
// ---------------------------------------------------------------------------

eqCase(
	"SUBCOMMANDS lists every commands.ts subcommand in order",
	[...SUBCOMMANDS],
	["status", "account", "add", "import", "enable", "remove", "strategy", "triggers", "quota", "notifications", "reset", "reload", "help"],
);

const parseCases = [
	["", "tui", [], ""],
	["   ", "tui", [], ""],
	["help", "help", [], "help"],
	["--help", "help", [], "help"],
	["status", "status", [], "status [provider]"],
	["status fireworks", "status", ["fireworks"], "status [provider]"],
	["account fireworks 2", "account", ["fireworks", "2"], "account <provider> [name|index]"],
	["ADD fireworks key-2", "add", ["fireworks", "key-2"], "add <provider> [name]"],
	["import fireworks ./keys.txt --raw", "import", ["fireworks", "./keys.txt", "--raw"], "import <provider> <filePath> [--raw]"],
	["enable fireworks --all", "enable", ["fireworks", "--all"], "enable <provider> [name|--all]"],
	["enable fireworks key-1", "enable", ["fireworks", "key-1"], "enable <provider> [name|--all]"],
	["remove fireworks key-1", "remove", ["fireworks", "key-1"], "remove <provider> <name|index>"],
	["strategy fireworks round-robin", "strategy", ["fireworks", "round-robin"], "strategy <provider> [strategy]"],
	["triggers", "triggers", [], "triggers [provider] [quota|rateLimit|authError|refreshFailed] [on|off|inherit]"],
	["triggers fireworks rateLimit off", "triggers", ["fireworks", "rateLimit", "off"], "triggers [provider] [quota|rateLimit|authError|refreshFailed] [on|off|inherit]"],
	["triggers global quota on", "triggers", ["global", "quota", "on"], "triggers [provider] [quota|rateLimit|authError|refreshFailed] [on|off|inherit]"],
	["quota fireworks --all", "quota", ["fireworks", "--all"], "quota [provider] [--all]"],
	["notifications quiet", "notifications", ["quiet"], "notifications [all|quiet|silent]"],
	["reset", "reset", [], "reset"],
	["reload", "reload", [], "reload"],
	["fireworks", "status", ["fireworks"], "status [provider]"],
	["  STATUS   fireworks  ", "status", ["fireworks"], "status [provider]"],
	["add fireworks \"work west\"", "add", ["fireworks", "work west"], "add <provider> [name]"],
	["remove fireworks 'work west'", "remove", ["fireworks", "work west"], "remove <provider> <name|index>"],
	["import fireworks \"my keys.txt\" --raw", "import", ["fireworks", "my keys.txt", "--raw"], "import <provider> <filePath> [--raw]"],
	["account fireworks \"say \\\"hi\\\"\"", "account", ["fireworks", 'say "hi"'], "account <provider> [name|index]"],
	["status C:\\Users\\me", "status", ["C:\\Users\\me"], "status [provider]"],
];
for (const [input, sub, args, usage] of parseCases) {
	const parsed = parseCommandArgs(input);
	check(
		`parseCommandArgs(${JSON.stringify(input)})`,
		parsed?.sub === sub && same(parsed.args, args) && parsed.usage === usage,
		JSON.stringify(parsed),
	);
}
for (const input of ['remove fireworks "work west', "remove fireworks 'work", 'add fireworks "a" "b']) {
	const parsed = parseCommandArgs(input);
	check(
		`parseCommandArgs(${JSON.stringify(input)}) is refused, not truncated`,
		parsed.error !== undefined && parsed.error !== "",
		JSON.stringify(parsed),
	);
}
// ---------------------------------------------------------------------------
// 2. matchEntry — exact, unique case-insensitive, ambiguous refusal, ordinal
// ---------------------------------------------------------------------------

const entries = [{ name: "alpha" }, { name: "Beta" }, { name: "beta" }, { name: "Gamma" }];
const matchCases = [
	["exact match", "alpha", "alpha"],
	["unique case-insensitive match", "GAMMA", "Gamma"],
	["exact match wins over a case-insensitive sibling", "beta", "beta"],
	["ambiguous case-insensitive match is refused", "BETA", undefined],
	["1-based ordinal", "1", "alpha"],
	["1-based ordinal picks the second entry", "2", "Beta"],
	["ordinal out of range 0 is refused", "0", undefined],
	["ordinal out of range is refused", "5", undefined],
	["missing entry", "nope", undefined],
	["empty label", "", undefined],
];
for (const [label, input, expected] of matchCases) {
	const matched = matchEntry(entries, input);
	check(
		`matchEntry: ${label}`,
		(expected === undefined ? matched === undefined : matched?.name === expected),
		matched?.name,
	);
}

// ---------------------------------------------------------------------------
// 3. planKeyAddition
// ---------------------------------------------------------------------------

const keyEntries = [
	{ name: "key-1", value: "sk-one1111" },
	{ name: "Key-Two", value: "sk-two2222" },
];
const keyPlanCases = [
	["explicit exact name updates existing", { value: "new", requestedName: "key-1", entries: keyEntries }, { kind: "update", name: "key-1" }],
	["explicit case-insensitive name updates existing", { value: "new", requestedName: "KEY-TWO", entries: keyEntries }, { kind: "update", name: "Key-Two" }],
	["explicit target wins over a duplicate value", { value: "sk-one1111", requestedName: "Key-Two", entries: keyEntries }, { kind: "update", name: "Key-Two" }],
	["ambiguous explicit name is refused", { value: "new", requestedName: "DUP", entries: [{ name: "Dup", value: "a" }, { name: "dup", value: "b" }] }, { kind: "ambiguous", names: ["Dup", "dup"] }],
	["same key under another name is a duplicate", { value: "sk-two2222", requestedName: undefined, entries: keyEntries }, { kind: "duplicate", name: "Key-Two" }],
	["duplicate value is detected even with a fresh explicit name", { value: "sk-one1111", requestedName: "fresh", entries: keyEntries }, { kind: "duplicate", name: "key-1" }],
	["fresh name adds", { value: "sk-fresh", requestedName: "fresh", entries: keyEntries }, { kind: "add", name: "fresh" }],
	["default generated name", { value: "sk-fresh", requestedName: undefined, entries: keyEntries }, { kind: "add", name: "key-3" }],
];
const matchesShape = (actual, expected) =>
	actual !== undefined &&
	Object.entries(expected).every(([key, value]) => {
		if (key === "targetName") return actual.target?.name === value;
		return same(actual[key], value);
	});
for (const [label, input, expected] of keyPlanCases) {
	const plan = planKeyAddition(input);
	check(`planKeyAddition: ${label}`, matchesShape(plan, expected), JSON.stringify(plan));
}

// ---------------------------------------------------------------------------
// 4. planOAuthAddition
// ---------------------------------------------------------------------------

const b64 = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
const jwt = (claims) => `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}.signature`;
const oauthCred = (email, overrides = {}) => ({
	type: "oauth",
	access: jwt({ email }),
	refresh: `refresh-${email}`,
	expires: 9_000_000_000_000,
	...overrides,
});
const aliceCred = oauthCred("alice@example.com");
const aliceCredSameEmail = oauthCred("alice@example.com", { refresh: "refresh-alice-new", expires: 9_000_000_000_001 });
const bobCred = oauthCred("bob@example.com");
const aliceAccounts = [{ name: "alice", credential: aliceCred }];
const oauthPlanCases = [
	[
		"explicit exact name updates existing",
		{ credential: bobCred, accounts: aliceAccounts, requestedName: "alice", identityPath: undefined },
		{ kind: "update", targetName: "alice" },
	],
	[
		"explicit case-insensitive name updates existing",
		{ credential: bobCred, accounts: aliceAccounts, requestedName: "ALICE", identityPath: undefined },
		{ kind: "update", targetName: "alice" },
	],
	[
		"ambiguous explicit name is refused",
		{
			credential: bobCred,
			accounts: [{ name: "Alice", credential: aliceCred }, { name: "alice", credential: aliceCred }],
			requestedName: "ALICE",
			identityPath: undefined,
		},
		{ kind: "ambiguous", names: ["Alice", "alice"] },
	],
	[
		"exact credential duplicate is detected",
		{ credential: aliceCred, accounts: aliceAccounts, requestedName: undefined, identityPath: undefined },
		{ kind: "duplicate", name: "alice" },
	],
	[
		"same identity prompts update vs add",
		{ credential: aliceCredSameEmail, accounts: aliceAccounts, requestedName: undefined, identityPath: undefined },
		{
			kind: "prompt",
			targetName: "alice",
			updateOption: 'Update existing account "alice"',
			addOption: "Add current login as a new account",
			cancelOption: "Cancel",
			addName: undefined,
		},
	],
	[
		"ambiguous identity attribution is refused",
		{
			credential: oauthCred("alice@example.com", { refresh: "refresh-a3" }),
			accounts: [
				{ name: "alice-1", credential: oauthCred("alice@example.com", { refresh: "refresh-a1" }) },
				{ name: "alice-2", credential: oauthCred("alice@example.com", { refresh: "refresh-a2" }) },
			],
			requestedName: undefined,
			identityPath: undefined,
		},
		{ kind: "ambiguous", names: ["alice-1", "alice-2"] },
	],
	[
		"identityPath drives identity attribution",
		{
			credential: oauthCred("new@example.com", { accountId: "acct-1", refresh: "r-new", expires: 2 }),
			accounts: [{ name: "slot", credential: oauthCred("old@example.com", { accountId: "acct-1", refresh: "r-old", expires: 1 }) }],
			requestedName: undefined,
			identityPath: "accountId",
		},
		{ kind: "prompt", targetName: "slot", addName: undefined },
	],
	[
		"without identityPath a shared accountId still matches despite the distinct email",
		{
			credential: oauthCred("new@example.com", { accountId: "acct-1", refresh: "r-new", expires: 2 }),
			accounts: [{ name: "slot", credential: oauthCred("old@example.com", { accountId: "acct-1", refresh: "r-old", expires: 1 }) }],
			requestedName: undefined,
			identityPath: undefined,
		},
		{ kind: "prompt", targetName: "slot", addName: undefined },
	],
	[
		"new identity with explicit name adds",
		{ credential: bobCred, accounts: aliceAccounts, requestedName: "bob", identityPath: undefined },
		{ kind: "add", name: "bob" },
	],
	[
		"new identity without a name adds unnamed",
		{ credential: bobCred, accounts: aliceAccounts, requestedName: undefined, identityPath: undefined },
		{ kind: "add", name: undefined },
	],
];
for (const [label, input, expected] of oauthPlanCases) {
	const plan = planOAuthAddition(input);
	check(`planOAuthAddition: ${label}`, matchesShape(plan, expected), JSON.stringify(plan));
}

// ---------------------------------------------------------------------------
// 5. commandCompletions
// ---------------------------------------------------------------------------

const pools = [
	{ name: "fireworks", kind: "keys", keys: [{ name: "key-1", value: "sk-1" }, { name: "key-2", value: "sk-2" }] },
	{ name: "openai-codex", kind: "oauth", accounts: [{ name: "alice" }, { name: "bob" }] },
	{ name: "openai", kind: "keys", keys: [{ name: "sk-a", value: "sk-a" }], quota: { from: "headers", quotas: [] } },
];
const labels = (prefix) => commandCompletions(prefix, pools)?.map((item) => item.label) ?? null;
const values = (prefix) => commandCompletions(prefix, pools)?.map((item) => item.value) ?? null;
const hasAll = (actual, expected) => actual !== null && expected.every((item) => actual.includes(item));

check("completions: empty prefix offers every subcommand", hasAll(labels(""), [...SUBCOMMANDS]));
check("completions: subcommand prefix filters", same(labels("sta"), ["status"]), JSON.stringify(labels("sta")));
check("completions: subcommand value echoes trailing space", same(values("sta"), ["status "]), JSON.stringify(values("sta")));
check("completions: status offers pool names", same(labels("status "), ["fireworks", "openai-codex", "openai"]), JSON.stringify(labels("status ")));
check("completions: status filters pools by prefix", same(labels("status fire"), ["fireworks"]), JSON.stringify(labels("status fire")));
check("completions: completed status token stops suggesting", labels("status fireworks ") === null);
check("completions: notifications offers levels", same(labels("notifications "), ["all", "quiet", "silent"]), JSON.stringify(labels("notifications ")));
check("completions: notifications filters levels", same(values("notifications qu"), ["notifications quiet"]), JSON.stringify(values("notifications qu")));
check("completions: import offers pool names", same(labels("import "), ["fireworks", "openai-codex", "openai"]), JSON.stringify(labels("import ")));
check("completions: import second operand is a file path (no suggestions)", labels("import fireworks ") === null);
check("completions: enable offers pool names", same(labels("enable "), ["fireworks", "openai-codex", "openai"]), JSON.stringify(labels("enable ")));
check("completions: enable offers entries and --all", same(labels("enable fireworks "), ["key-1", "key-2", "--all"]), JSON.stringify(labels("enable fireworks ")));
check("completions: enable filters --all", same(values("enable fireworks --"), ["enable fireworks --all"]), JSON.stringify(values("enable fireworks --")));
check("completions: enable oauth entries", hasAll(labels("enable openai-codex "), ["alice", "bob", "--all"]));
check("completions: account offers entries", same(labels("account fireworks "), ["key-1", "key-2"]), JSON.stringify(labels("account fireworks ")));
check("completions: account value echoes full command", same(values("account fireworks k"), ["account fireworks key-1", "account fireworks key-2"]), JSON.stringify(values("account fireworks k")));
check("completions: remove filters entries", same(labels("remove openai-codex a"), ["alice"]), JSON.stringify(labels("remove openai-codex a")));
check("completions: add offers existing entries", same(labels("add fireworks key"), ["key-1", "key-2"]), JSON.stringify(labels("add fireworks key")));
check("completions: strategy values filtered for keys pool without quota", same(labels("strategy fireworks "), ["failover", "round-robin", "random"]), JSON.stringify(labels("strategy fireworks ")));
check("completions: strategy allows quota-first when pool has quota", same(labels("strategy openai "), ["failover", "round-robin", "random", "quota-first"]), JSON.stringify(labels("strategy openai ")));
check("completions: strategy allows stalest-first on oauth pool", hasAll(labels("strategy openai-codex "), ["stalest-first", "random"]));
check("completions: triggers offers global and pool names", same(labels("triggers "), ["global", "fireworks", "openai-codex", "openai"]), JSON.stringify(labels("triggers ")));
check("completions: triggers offers trigger keys", same(labels("triggers global "), ["quota", "rateLimit", "authError", "refreshFailed"]), JSON.stringify(labels("triggers global ")));
check("completions: triggers filters trigger keys case-insensitively", same(labels("triggers fireworks r"), ["rateLimit", "refreshFailed"]), JSON.stringify(labels("triggers fireworks r")));
check("completions: triggers offers on/off/inherit", same(labels("triggers fireworks rateLimit "), ["on", "off", "inherit"]), JSON.stringify(labels("triggers fireworks rateLimit ")));
check("completions: triggers filters values", same(values("triggers fireworks rateLimit o"), ["triggers fireworks rateLimit on", "triggers fireworks rateLimit off"]), JSON.stringify(values("triggers fireworks rateLimit o")));
check("completions: completed trigger command stops suggesting", labels("triggers fireworks rateLimit on ") === null);
check("completions: quota offers --all", same(labels("quota fireworks "), ["--all"]), JSON.stringify(labels("quota fireworks ")));
check("completions: unknown prefix yields null", labels("bogus ") === null);
// Entry and pool names may contain spaces (bulk import keeps `label=key` labels whole).
const spaced = [
	{ name: "fireworks", kind: "keys", keys: [{ name: "work", value: "sk-1" }, { name: "work west", value: "sk-2" }] },
	{ name: "my provider", kind: "keys", keys: [{ name: "a b", value: "sk-3" }] },
];
const spacedValues = (prefix) => commandCompletions(prefix, spaced)?.map((item) => item.value) ?? null;
check(
	"completions: an entry name with spaces is inserted quoted, never as two bare words",
	same(spacedValues("add fireworks w"), ["add fireworks work", 'add fireworks "work west"']),
	JSON.stringify(spacedValues("add fireworks w")),
);
check(
	"completions: a quoted prefix completes to the quoted name",
	same(spacedValues('add fireworks "work w'), ['add fireworks "work west"']) &&
		same(spacedValues("remove fireworks 'work "), ['remove fireworks "work west"']),
	JSON.stringify([spacedValues('add fireworks "work w'), spacedValues("remove fireworks 'work ")]),
);
check(
	"completions: `work` alone never completes into `work west` (unquoted)",
	spacedValues("add fireworks work")?.includes("add fireworks work west") === false,
	JSON.stringify(spacedValues("add fireworks work")),
);
check(
	"completions: a pool name with spaces is quoted too",
	same(spacedValues("add my"), ["add \"my provider\" "]) &&
		same(spacedValues('add "my provider" '), ['add "my provider" "a b"']),
	JSON.stringify([spacedValues("add my"), spacedValues('add "my provider" ')]),
);
// S5: a provider name with spaces stays one word through every trigger completion.
const quotedTriggerValues = spacedValues('triggers "my provider" rateLimit ') ?? [];
check(
	"S5: trigger value completions re-quote the provider instead of inserting it as two words",
	same(quotedTriggerValues, [
		'triggers "my provider" rateLimit on',
		'triggers "my provider" rateLimit off',
		'triggers "my provider" rateLimit inherit',
	]),
	JSON.stringify(quotedTriggerValues),
);
check(
	"S5: every completed trigger command parses back to exactly three operands",
	quotedTriggerValues.length === 3 &&
		quotedTriggerValues.every((value) => {
			const parsed = parseCommandArgs(value);
			return parsed.error === undefined && same(parsed.args, ["my provider", "rateLimit", value.split(" ").at(-1)]);
		}),
	JSON.stringify(quotedTriggerValues.map((value) => parseCommandArgs(value))),
);

// ---------------------------------------------------------------------------
// 6. Handler fixture helpers
// ---------------------------------------------------------------------------

const root = mkdtempSync(join(tmpdir(), "kg-unit-commands-"));
let scenarioCounter = 0;
const makeConfig = (providers, overrides = {}) => ({
	providers,
	triggers: { ...DEFAULT_TRIGGERS },
	maxRetries: 3,
	cooldownMs: 60_000,
	overloadedCooldownMs: 30_000,
	leases: true,
	notifications: "all",
	...overrides,
});
const setupScenario = (config) => {
	scenarioCounter += 1;
	const dir = join(root, `s${scenarioCounter}`);
	mkdirSync(join(dir, "agent"), { recursive: true });
	const file = join(dir, "pi-keygate.json");
	const state = join(dir, "pi-keygate-state.json");
	const agentDir = join(dir, "agent");
	writeFileSync(file, JSON.stringify(config, null, 2));
	process.env.PI_KEYGATE_CONFIG = file;
	process.env.PI_KEYGATE_STATE = state;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	return { dir, file, state, agentDir, read: () => JSON.parse(readFileSync(file, "utf8")) };
};
const makeCtx = (opts = {}) => {
	const notifications = [];
	const inputCalls = [];
	// Every UI call the handler attempted. In print mode pi hands extensions a no-op UI — nothing
	// is displayed, prompts are never answered and no component is mounted — so `notifications`
	// and `inputCalls` stay empty there and only the attempts are recorded.
	const uiCalls = { notify: [], input: [], select: [], confirm: [], custom: 0 };
	const headless = (opts.mode ?? "tui") !== "tui" || opts.hasUI === false;
	const stored = new Map(Object.entries(opts.stored ?? {}));
	const providers = opts.providers ?? {};
	const setCalls = [];
	const removeCalls = [];
	const registry = {
		runtime: {
			async setRuntimeApiKey(providerId, apiKey) {
				setCalls.push({ providerId, apiKey });
				if (opts.setRuntimeApiKey) await opts.setRuntimeApiKey(providerId, apiKey);
			},
			async removeRuntimeApiKey(providerId) {
				removeCalls.push(providerId);
				if (opts.removeRuntimeApiKey) await opts.removeRuntimeApiKey(providerId);
			},
			credentials: {
				async read(id) {
					return stored.get(id);
				},
				async modify(id, fn) {
					const next = await fn(stored.get(id));
					if (next !== undefined) stored.set(id, next);
					return next;
				},
			},
		},
		getProvider(id) {
			return providers[id];
		},
		getRegisteredProviderIds() {
			return Object.keys(providers);
		},
		getAll() {
			return Object.keys(providers).map((provider) => ({ provider, id: "m" }));
		},
		getProviderAuthStatus(id) {
			return opts.statuses?.[id] ?? { configured: false, source: "none" };
		},
	};
	const ctx = {
		ui: {
			notify(message, kind) {
				uiCalls.notify.push(String(message));
				if (!headless) notifications.push({ message: String(message), kind: kind ?? "info" });
			},
			async input(title, placeholder) {
				uiCalls.input.push({ title, placeholder });
				if (headless) return undefined;
				inputCalls.push({ title, placeholder });
				return typeof opts.input === "function" ? opts.input(title, placeholder) : opts.input;
			},
			async select(title, options) {
				uiCalls.select.push({ title, options });
				if (headless) return undefined;
				return typeof opts.select === "function" ? opts.select(title, options) : opts.select;
			},
			async confirm(title, message) {
				uiCalls.confirm.push({ title, message });
				if (headless) return false;
				return typeof opts.confirm === "function" ? opts.confirm(title, message) : (opts.confirm ?? false);
			},
			async editor() {
				return undefined;
			},
			async custom(factory) {
				uiCalls.custom += 1;
				if (headless) return undefined;
				return typeof opts.custom === "function" ? opts.custom(factory) : undefined;
			},
			setStatus() {},
			theme: { fg: (_color, text) => text },
		},
		mode: opts.mode ?? "tui",
		hasUI: opts.hasUI ?? true,
		cwd: opts.cwd ?? process.cwd(),
		modelRegistry: registry,
		model: { provider: opts.activeProvider ?? "fireworks", id: "m1" },
	};
	return { ctx, notifications, inputCalls, uiCalls, stored, registry, setCalls, removeCalls };
};

/**
 * Drive a component mounted through `ctx.ui.custom`: feed it `sequence`, keep every frame it
 * renders, and resolve with whatever its `done` callback is given (undefined = cancelled).
 */
const drive = (frames, sequence) => async (factory) =>
	new Promise((resolve) => {
		let finished = false;
		let result;
		const component = factory(
			{ requestRender() {}, terminal: { rows: 24, columns: 80 } },
			{ fg: (_color, text) => text, bold: (text) => text },
			{},
			(value) => {
				finished = true;
				result = value;
				resolve(value);
			},
		);
		frames.push(component.render(80).join("\n"));
		for (const data of sequence) {
			if (finished) break;
			component.handleInput(data);
			frames.push(component.render(80).join("\n"));
		}
		if (!finished) resolve(undefined);
	});
const makeController = (opts = {}) => {
	let config = opts.config ? structuredClone(opts.config) : undefined;
	const runtimes = opts.runtimes ?? new Map();
	const calls = {
		prepare: 0,
		reloadAll: 0,
		resetAll: 0,
		findPool: [],
		pinEntry: [],
		enableExhausted: [],
		setStrategy: [],
		setTrigger: [],
		setNotifications: [],
		addKeysBulk: [],
		captureOAuthAccount: [],
		removeEntry: [],
		refreshQuota: [],
	};
	const reloadFromDisk = () => {
		const file = process.env.PI_KEYGATE_CONFIG;
		if (!file || !existsSync(file)) return;
		try {
			config = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			// keep previous config on parse failure
		}
	};
	const controller = {
		async prepare(ctx) {
			calls.prepare += 1;
			if (opts.prepare) await opts.prepare(ctx);
		},
		getConfig() {
			return config;
		},
		getState() {
			return { version: 1, providers: {} };
		},
		getRuntimes() {
			return runtimes;
		},
		isPaused() {
			return opts.paused ?? false;
		},
		findPool(ctx, provider) {
			const wanted = String(provider ?? "").trim();
			calls.findPool.push(wanted);
			if (opts.findPool) return opts.findPool(ctx, provider);
			if (!config || !wanted) return undefined;
			const pool =
				config.providers.find((candidate) => candidate.name === wanted) ??
				config.providers.find((candidate) => candidate.name.toLowerCase() === wanted.toLowerCase());
			return pool ? { providerId: pool.name, pool } : undefined;
		},
		async reloadAll(ctx) {
			calls.reloadAll += 1;
			if (opts.reloadAll) return opts.reloadAll(ctx);
			reloadFromDisk();
		},
		async resetAll(ctx) {
			calls.resetAll += 1;
			if (opts.resetAll) return opts.resetAll(ctx);
			return { ok: true, providers: opts.resetProviders ?? config?.providers.length ?? 0 };
		},
		async pinEntry(ctx, provider, label) {
			calls.pinEntry.push({ provider, label });
			if (opts.pinEntry) return opts.pinEntry(ctx, provider, label);
			return { ok: true, entryName: label, previousName: undefined, alreadyUsing: false, kind: "keys" };
		},
		async enableExhausted(ctx, provider, name) {
			calls.enableExhausted.push({ provider, name });
			if (opts.enableExhausted) return opts.enableExhausted(ctx, provider, name);
			return { ok: true, cleared: opts.cleared ?? 0 };
		},
		async setStrategy(ctx, provider, strategy) {
			calls.setStrategy.push({ provider, strategy });
			if (opts.setStrategy) return opts.setStrategy(ctx, provider, strategy);
			return { ok: true, previous: "failover", effective: strategy, warnings: [], updated: 1 };
		},
		async setTrigger(ctx, provider, key, value) {
			calls.setTrigger.push({ provider, key, value });
			if (opts.setTrigger) return opts.setTrigger(ctx, provider, key, value);
			return { ok: true, updated: 1 };
		},
		async setNotifications(ctx, level) {
			calls.setNotifications.push({ level });
			if (opts.setNotifications) return opts.setNotifications(ctx, level);
			return { ok: true, updated: 1 };
		},
		async setGlobalSetting() {
			return { ok: true, updated: 1 };
		},
		async setProviderSetting() {
			return { ok: true, updated: 1 };
		},
		async addKeysBulk(ctx, provider, keys) {
			calls.addKeysBulk.push({ provider, keys });
			if (opts.addKeysBulk) return opts.addKeysBulk(ctx, provider, keys);
			return { ok: true, added: keys.length };
		},
		async captureOAuthAccount(ctx, provider, name) {
			calls.captureOAuthAccount.push({ provider, name });
			if (opts.captureOAuthAccount) return opts.captureOAuthAccount(ctx, provider, name);
			return { ok: true, action: "added", name: name ?? "account", updated: 1 };
		},
		async removeEntry(ctx, provider, name) {
			calls.removeEntry.push({ provider, name });
			if (opts.removeEntry) return opts.removeEntry(ctx, provider, name);
			return { ok: true, name, updated: 1 };
		},
		async refreshQuota(ctx, refreshOpts) {
			calls.refreshQuota.push(refreshOpts);
			if (opts.refreshQuota) return opts.refreshQuota(ctx, refreshOpts);
		},
		discoverProviders() {
			return [];
		},
		listAllRegisteredProviders() {
			return config?.providers.map((pool) => pool.name) ?? [];
		},
	};
	return { controller, calls, getConfig: () => config };
};
const keyState = (name, value, extra = {}) => ({
	name,
	value,
	lastStatus: "untried",
	cooldownUntil: 0,
	overloadedUntil: 0,
	uses: 0,
	failures: 0,
	...extra,
});
const runtimeState = (providerId, kind, keys, extra = {}) => ({
	providerId,
	configName: providerId,
	kind,
	triggers: { ...DEFAULT_TRIGGERS },
	rotationTriggers: [],
	leases: true,
	strategy: "failover",
	quotaFooter: false,
	keys,
	currentIndex: 0,
	resumeIndex: 0,
	injecting: false,
	pinned: false,
	pendingContinue: false,
	continuations: 0,
	claimedName: undefined,
	busy: [],
	...extra,
});

// ---------------------------------------------------------------------------
// 7. Bare /keygate, help, and openTui fallback
// ---------------------------------------------------------------------------

{
	setupScenario(makeConfig([]));
	const { ctx, notifications } = makeCtx();
	const { controller } = makeController({ config: makeConfig([]) });
	const tuiCalls = [];
	const openTui = async (c, k) => {
		tuiCalls.push({ ctx: c, controller: k });
	};
	await handleKeyGateCommand("", ctx, controller, openTui);
	check("bare /keygate opens TUI when interactive and callback is provided", tuiCalls.length === 1 && tuiCalls[0].ctx === ctx && tuiCalls[0].controller === controller);
	check("bare /keygate TUI path emits no help notification", notifications.length === 0);

	const interactiveNoTui = makeCtx();
	await handleKeyGateCommand("", interactiveNoTui.ctx, controller);
	check(
		"bare /keygate without openTui falls back to help",
		interactiveNoTui.notifications.some((entry) => entry.message.includes("command help")) &&
			interactiveNoTui.notifications.some((entry) => entry.message.includes("/keygate")),
	);

	const headless = makeCtx({ mode: "print", hasUI: false });
	tuiCalls.length = 0;
	await handleKeyGateCommand("", headless.ctx, controller, openTui);
	check("bare /keygate headless stays headless (no TUI callback)", tuiCalls.length === 0);
	check(
		"bare /keygate headless offers help through ui.notify, which prints nothing in print mode",
		headless.notifications.length === 0 && headless.uiCalls.notify.filter((message) => message === commandHelpText()).length === 1,
		JSON.stringify(headless.notifications),
	);

	const helpWithTui = makeCtx();
	tuiCalls.length = 0;
	await handleKeyGateCommand("help", helpWithTui.ctx, controller, openTui);
	await handleKeyGateCommand("--help", helpWithTui.ctx, controller, openTui);
	check("explicit help never opens TUI", tuiCalls.length === 0);
	check(
		"explicit help prints commandHelpText",
		helpWithTui.notifications.filter((entry) => entry.message === commandHelpText()).length === 2,
	);
}

// ---------------------------------------------------------------------------
// 8. account: ambiguity refusal and pinEntry delegation (lease-before-install)
// ---------------------------------------------------------------------------

{
	const config = makeConfig([
		{
			name: "fireworks",
			kind: "keys",
			keys: [
				{ name: "Alpha", value: "sk-alpha-1111" },
				{ name: "alpha", value: "sk-alpha2-2222" },
			],
		},
	]);
	setupScenario(config);
	const { ctx, notifications } = makeCtx();
	const runtimes = new Map([
		[
			"fireworks",
			runtimeState("fireworks", "keys", [
				keyState("Alpha", "sk-alpha-1111"),
				keyState("alpha", "sk-alpha2-2222"),
			]),
		],
	]);
	const { controller, calls } = makeController({ config, runtimes });
	await handleKeyGateCommand("account fireworks ALPHA", ctx, controller);
	check(
		"account refuses an ambiguous case-insensitive entry name",
		calls.pinEntry.length === 0 &&
			notifications.some((entry) => /ambiguous/.test(entry.message) && /Alpha/.test(entry.message) && /alpha/.test(entry.message)),
	);
	await handleKeyGateCommand("account fireworks 2", ctx, controller);
	check(
		"account delegates to controller.pinEntry with the matched entry",
		calls.pinEntry.length === 1 &&
			calls.pinEntry[0].provider === "fireworks" &&
			calls.pinEntry[0].label === "alpha",
		JSON.stringify(calls.pinEntry),
	);
	check(
		"account reports the switched key",
		notifications.some((entry) => /now using key alpha/.test(entry.message)),
	);
}

// ---------------------------------------------------------------------------
// 8b. #16 real controller-level manual pin: lease-before-install and rollback
// ---------------------------------------------------------------------------

{
	const { createKeyGateController } = await import("../src/index.ts");
	const { leaseOwner } = await import("../src/lease.ts");
	const config = makeConfig([
		{
			name: "fireworks",
			kind: "keys",
			keys: [
				{ name: "A", value: "sk-aaaaaaaa" },
				{ name: "B", value: "sk-bbbbbbbb" },
				{ name: "C", value: "sk-cccccccc" },
			],
		},
	]);
	const scenario = setupScenario(config);
	const observations = [];
	const env = makeCtx({
		providers: { fireworks: { id: "fireworks", auth: { apiKey: {} } } },
		activeProvider: "fireworks",
		setRuntimeApiKey: async (_providerId, apiKey) => {
			observations.push({
				key: apiKey,
				A: leaseOwner("fireworks", "A"),
				B: leaseOwner("fireworks", "B"),
				C: leaseOwner("fireworks", "C"),
			});
			if (apiKey === "sk-cccccccc") {
				throw new Error(`install failed while writing ${apiKey}`);
			}
		},
	});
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
	const emit = async (event, payload) => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, env.ctx);
	};
	await emit("session_start", { type: "session_start", reason: "start" });
	check(
		"#16 real controller: session_start claims lease A and installs A",
		leaseOwner("fireworks", "A") === process.pid &&
			leaseOwner("fireworks", "B") === undefined &&
			controller.getRuntimes().get("fireworks")?.currentIndex === 0,
		JSON.stringify({ A: leaseOwner("fireworks", "A"), B: leaseOwner("fireworks", "B") }),
	);

	const pinnedB = await controller.pinEntry(env.ctx, "fireworks", "B");
	const bObservation = observations.find((entry) => entry.key === "sk-bbbbbbbb");
	check(
		"#16 manual pin claims the target lease before installing the new key",
		pinnedB.ok === true &&
			bObservation !== undefined &&
			bObservation.A === undefined &&
			bObservation.B === process.pid &&
			bObservation.C === undefined,
		JSON.stringify({ pinnedB, bObservation }),
	);
	check(
		"#16 manual pin persists active B only after install",
		JSON.parse(readFileSync(scenario.state, "utf8")).providers.fireworks.active === "B" &&
			controller.getRuntimes().get("fireworks")?.currentIndex === 1,
		readFileSync(scenario.state, "utf8"),
	);

	const pinnedC = await controller.pinEntry(env.ctx, "fireworks", "C");
	const stateAfterFail = JSON.parse(readFileSync(scenario.state, "utf8"));
	check(
		"#16 failed manual pin leaves active state and index on B and restores the lease",
		pinnedC.ok === false &&
			stateAfterFail.providers.fireworks.active === "B" &&
			controller.getRuntimes().get("fireworks")?.currentIndex === 1 &&
			leaseOwner("fireworks", "A") === undefined &&
			leaseOwner("fireworks", "B") === process.pid &&
			leaseOwner("fireworks", "C") === undefined,
		JSON.stringify({
			pinnedC,
			state: stateAfterFail,
			owners: {
				A: leaseOwner("fireworks", "A"),
				B: leaseOwner("fireworks", "B"),
				C: leaseOwner("fireworks", "C"),
			},
		}),
	);
	check(
		"#3/#16 failed key install notification never echoes the raw key",
		!JSON.stringify(env.notifications).includes("sk-cccccccc"),
		JSON.stringify(env.notifications),
	);
}

// ---------------------------------------------------------------------------
// 9. add: keys update/add and OAuth add/update share the write/reload helper
// ---------------------------------------------------------------------------

{
	const config = makeConfig([
		{
			name: "fireworks",
			kind: "keys",
			keys: [{ name: "key-1", value: "sk-old-1111" }],
		},
	]);
	setupScenario(config);
	const sequences = [[..."sk-new-2222", "\r"], [..."sk-fresh-3333", "\r"]];
	const { ctx, notifications } = makeCtx({ custom: (factory) => drive([], sequences.shift() ?? [])(factory) });
	const { controller, calls } = makeController({ config });
	await handleKeyGateCommand("add fireworks key-1", ctx, controller);
	const afterUpdate = JSON.parse(readFileSync(process.env.PI_KEYGATE_CONFIG, "utf8"));
	check(
		"add keys: explicit name updates the existing entry",
		afterUpdate.providers[0].keys[0].value === "sk-new-2222" && calls.reloadAll === 1,
		JSON.stringify(afterUpdate.providers[0].keys),
	);
	check("add keys: update notification", notifications.some((entry) => /updated key-1 in fireworks/.test(entry.message)));
	await handleKeyGateCommand("add fireworks", ctx, controller);
	const afterAdd = JSON.parse(readFileSync(process.env.PI_KEYGATE_CONFIG, "utf8"));
	check(
		"add keys: new key is appended with generated name",
		afterAdd.providers[0].keys.length === 2 &&
			afterAdd.providers[0].keys[1].name === "key-2" &&
			afterAdd.providers[0].keys[1].value === "sk-fresh-3333" &&
			calls.reloadAll === 2,
		JSON.stringify(afterAdd.providers[0].keys),
	);
	check("add keys: add notification", notifications.some((entry) => /added key-2 to fireworks/.test(entry.message)));
	check("add keys: no stray Usage toast", !notifications.some((entry) => /Usage:/.test(entry.message)));
}

{
	const workCred = oauthCred("work@example.com", { refresh: "r-work-1", expires: 9_000_000_000_000 });
	const config = makeConfig([{ name: "openai-codex", kind: "oauth", accounts: [] }]);
	setupScenario(config);
	const ctxEnv = makeCtx({
		providers: { "openai-codex": { id: "openai-codex", auth: { oauth: {} } } },
		stored: { "openai-codex": workCred },
	});
	const { controller, calls } = makeController({ config });
	await handleKeyGateCommand("add openai-codex work", ctxEnv.ctx, controller);
	const afterAdd = JSON.parse(readFileSync(process.env.PI_KEYGATE_CONFIG, "utf8"));
	check(
		"add OAuth: new account is written and reloaded",
		afterAdd.providers[0].accounts.length === 1 &&
			afterAdd.providers[0].accounts[0].name === "work" &&
			afterAdd.providers[0].accounts[0].credential.refresh === "r-work-1" &&
			calls.reloadAll === 1,
		JSON.stringify(afterAdd.providers[0].accounts),
	);
	check(
		"add OAuth: returns cleanly without a stray Usage toast",
		ctxEnv.notifications.some((entry) => /added work to openai-codex/.test(entry.message)) &&
			!ctxEnv.notifications.some((entry) => /Usage:/.test(entry.message)),
	);
	ctxEnv.stored.set("openai-codex", { ...workCred, refresh: "r-work-2", expires: 9_000_000_000_100 });
	await handleKeyGateCommand("add openai-codex work", ctxEnv.ctx, controller);
	const afterUpdate = JSON.parse(readFileSync(process.env.PI_KEYGATE_CONFIG, "utf8"));
	check(
		"add OAuth: existing account updates through the shared helper",
		afterUpdate.providers[0].accounts[0].credential.refresh === "r-work-2" && calls.reloadAll === 2,
		JSON.stringify(afterUpdate.providers[0].accounts),
	);
	check(
		"add OAuth: update notification",
		ctxEnv.notifications.some((entry) => /updated work in openai-codex/.test(entry.message)) &&
			!ctxEnv.notifications.some((entry) => /Usage:/.test(entry.message)),
	);
}
// ---------------------------------------------------------------------------
// M1: a confirmed OAuth replacement reaches the guarded writer with what it planned against
// ---------------------------------------------------------------------------

{
	const providers = { "openai-codex": { id: "openai-codex", auth: { oauth: {} } } };
	const pool = (credential, identityPath) => ({
		name: "openai-codex",
		kind: "oauth",
		...(identityPath === undefined ? {} : { identityPath }),
		accounts: [{ name: "slot", credential }],
	});
	const run = async ({ target, incoming, identityPath, confirm = true, concurrent }) => {
		const config = makeConfig([pool(target, identityPath)]);
		const scenario = setupScenario(config);
		const env = makeCtx({ providers, stored: { "openai-codex": incoming }, confirm });
		if (concurrent !== undefined) {
			// Another session writes the slot after the plan was made, before this write lands.
			const read = env.registry.runtime.credentials.read;
			env.registry.runtime.credentials.read = async (id) => {
				writeFileSync(scenario.file, JSON.stringify(makeConfig([pool(concurrent, identityPath)])));
				return read(id);
			};
		}
		const { controller } = makeController({ config });
		await handleKeyGateCommand("add openai-codex slot", env.ctx, controller);
		return {
			disk: scenario.read().providers[0].accounts[0].credential,
			notifications: env.notifications,
			updated: env.notifications.some((entry) => /updated slot in openai-codex/.test(entry.message)),
			refused: env.notifications.some((entry) => /could not update/.test(entry.message)),
		};
	};
	const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

	const opaque = await run({
		target: { type: "oauth", access: "opaque-old-access", refresh: "opaque-old-refresh", expires: 1 },
		incoming: oauthCred("new@example.com", { refresh: "r-new", expires: 9_000_000_000_500 }),
	});
	check(
		"M1: replacing an opaque account with pi's current login is written, not refused as unprovable",
		opaque.updated && !opaque.refused && opaque.disk.access === jwt({ email: "new@example.com" }),
		JSON.stringify({ disk: opaque.disk, notifications: opaque.notifications }),
	);

	const confirmed = await run({ target: oauthCred("old@example.com"), incoming: oauthCred("new@example.com") });
	check(
		"M1: a confirmed replacement by a different account is written",
		confirmed.updated && !confirmed.refused && confirmed.disk.refresh === "refresh-new@example.com",
		JSON.stringify({ disk: confirmed.disk, notifications: confirmed.notifications }),
	);

	const contested = await run({
		target: oauthCred("old@example.com"),
		incoming: oauthCred("new@example.com"),
		concurrent: oauthCred("other@example.com"),
	});
	check(
		"M1: a slot another session replaced with a different account is still refused",
		contested.refused && !contested.updated && contested.disk.refresh === "refresh-other@example.com",
		JSON.stringify({ disk: contested.disk, notifications: contested.notifications }),
	);

	const byPath = { type: "oauth", access: "opaque-access", id_token: jwt({ account_id: "acct-1" }) };
	const refreshed = await run({
		target: { ...byPath, refresh: "opaque-r-old", expires: 1 },
		incoming: { ...byPath, refresh: "opaque-r-new", expires: 4 },
		concurrent: { ...byPath, refresh: "opaque-r-old-2", expires: 3 },
		identityPath: "id_token:account_id",
		confirm: false,
	});
	check(
		"M1: a slot another session refreshed is replaced when the pool's identityPath proves it is the same account",
		refreshed.updated && same(refreshed.disk, { ...byPath, refresh: "opaque-r-new", expires: 4 }),
		JSON.stringify({ disk: refreshed.disk, notifications: refreshed.notifications }),
	);
}


// ---------------------------------------------------------------------------
// 10. status: single capability warning, masked keys, exhausted reasons
// ---------------------------------------------------------------------------

{
	const config = makeConfig([
		{
			name: "fireworks",
			kind: "keys",
			keys: [
				{ name: "key-1", value: "sk-secret-1234" },
				{ name: "key-2", value: "sk-secret-5678" },
			],
		},
	]);
	setupScenario(config);
	const ctxEnv = makeCtx({
		providers: { fireworks: { id: "fireworks", auth: { apiKey: {} } } },
		statuses: { fireworks: { configured: true, source: "runtime", label: "runtime" } },
	});
	const runtimes = new Map([
		[
			"fireworks",
			runtimeState("fireworks", "keys", [
				keyState("key-1", "sk-secret-1234", { lastStatus: "ok", uses: 2 }),
				keyState("key-2", "sk-secret-5678", {
					lastStatus: "exhausted",
					failures: 1,
					exhausted: { at: 1, reason: "402 credits depleted", status: 402 },
				}),
			], { installed: { name: "key-1", fingerprint: "f", owned: true } }),
		],
	]);
	const capabilityWarning =
		"🔑 keygate: this pi build does not expose runtime credential overrides to extensions — keygate is inert and provider auth is untouched.";
	const { controller } = makeController({
		config,
		runtimes,
		prepare: async (ctx) => {
			ctx.ui.notify(capabilityWarning, "warning");
		},
	});
	await handleKeyGateCommand("status", ctxEnv.ctx, controller);
	const capabilityWarnings = ctxEnv.notifications.filter((entry) => entry.message === capabilityWarning);
	check("status avoids duplicate capability warnings", capabilityWarnings.length === 1, String(capabilityWarnings.length));
	const statusNote = ctxEnv.notifications.find((entry) => entry.message.includes("active ("));
	const text = statusNote?.message ?? "";
	check(
		"status prints masked API keys",
		text.includes("••••1234") && text.includes("••••5678") && !text.includes("sk-secret-1234") && !text.includes("sk-secret-5678"),
		text,
	);
	check("status prints exhausted reason", text.includes("exhausted (402 credits depleted)"), text);
	check("status shows active pool metadata", text.includes("fireworks (keys, active: key-1"), text);
}

// ---------------------------------------------------------------------------
// 11. import / enable / triggers / strategy / notifications / reset / reload
// ---------------------------------------------------------------------------

{
	const config = makeConfig([{ name: "fireworks", kind: "keys", keys: [{ name: "existing", value: "sk-existing-1" }] }]);
	const scenario = setupScenario(config);
	const keysFile = join(scenario.dir, "keys.txt");
	writeFileSync(
		keysFile,
		["# imported keys", "key-1=sk-imported-1111", "sk-imported-2222", "sk-imported-1111", "short"].join("\n"),
	);
	const { ctx, notifications } = makeCtx();
	const { controller, calls } = makeController({ config });
	await handleKeyGateCommand(`import fireworks ${keysFile}`, ctx, controller);
	const bulk = calls.addKeysBulk[0];
	check(
		"import forwards parsed keys to controller.addKeysBulk",
		calls.addKeysBulk.length === 1 &&
			bulk.provider === "fireworks" &&
			same(bulk.keys.map((entry) => entry.value), ["sk-imported-1111", "sk-imported-2222"]) &&
			same(bulk.keys.map((entry) => entry.name), ["key-1", "key-2"]),
		JSON.stringify(bulk),
	);
	check(
		"import reports added, duplicate, and invalid counts",
		notifications.some((entry) => /imported 2/.test(entry.message)) &&
			notifications.some((entry) => /1 duplicate/.test(entry.message)) &&
			notifications.some((entry) => /1 invalid/.test(entry.message)),
	);

	const enableEnv = makeCtx();
	const { controller: enableController, calls: enableCalls } = makeController({ config, cleared: 2 });
	await handleKeyGateCommand("enable fireworks --all", enableEnv.ctx, enableController);
	await handleKeyGateCommand("enable fireworks key-2", enableEnv.ctx, enableController);
	check(
		"enable --all passes undefined and a named enable passes the name",
		enableCalls.enableExhausted.length === 2 &&
			enableCalls.enableExhausted[0].provider === "fireworks" &&
			enableCalls.enableExhausted[0].name === undefined &&
			enableCalls.enableExhausted[1].name === "key-2",
		JSON.stringify(enableCalls.enableExhausted),
	);
	check("enable reports cleared count", enableEnv.notifications.some((entry) => /cleared 2/.test(entry.message)));

	const triggerEnv = makeCtx();
	const { controller: triggerController, calls: triggerCalls } = makeController({ config });
	await handleKeyGateCommand("triggers fireworks rateLimit off", triggerEnv.ctx, triggerController);
	await handleKeyGateCommand("triggers global quota inherit", triggerEnv.ctx, triggerController);
	check(
		"triggers forwards provider, canonical key, and boolean/undefined values",
		triggerCalls.setTrigger.length === 2 &&
			same(triggerCalls.setTrigger[0], { provider: "fireworks", key: "rateLimit", value: false }) &&
			triggerCalls.setTrigger[1].provider === "global" &&
			triggerCalls.setTrigger[1].key === "quota" &&
			triggerCalls.setTrigger[1].value === undefined,
		JSON.stringify(triggerCalls.setTrigger),
	);
	check(
		"triggers reports the applied setting",
		triggerEnv.notifications.some((entry) => /fireworks trigger rateLimit: off/.test(entry.message)) &&
			triggerEnv.notifications.some((entry) => /global trigger quota: inherit/.test(entry.message)),
	);
	await handleKeyGateCommand("triggers fireworks nope on", triggerEnv.ctx, triggerController);
	check(
		"triggers rejects an unknown trigger key without calling the controller",
		triggerCalls.setTrigger.length === 2 &&
			triggerEnv.notifications.some((entry) => /not a trigger/.test(entry.message)),
	);

	const miscEnv = makeCtx();
	const { controller: miscController, calls: miscCalls } = makeController({ config });
	await handleKeyGateCommand("strategy fireworks round-robin", miscEnv.ctx, miscController);
	await handleKeyGateCommand("notifications quiet", miscEnv.ctx, miscController);
	await handleKeyGateCommand("reset", miscEnv.ctx, miscController);
	await handleKeyGateCommand("reload", miscEnv.ctx, miscController);
	check(
		"strategy forwards to controller.setStrategy",
		miscCalls.setStrategy.length === 1 &&
			miscCalls.setStrategy[0].provider === "fireworks" &&
			miscCalls.setStrategy[0].strategy === "round-robin" &&
			miscEnv.notifications.some((entry) => /round-robin/.test(entry.message)),
	);
	check(
		"notifications forwards to controller.setNotifications",
		miscCalls.setNotifications.length === 1 &&
			miscCalls.setNotifications[0].level === "quiet" &&
			miscEnv.notifications.some((entry) => /notification level: quiet/.test(entry.message)),
	);
	check(
		"reset and reload delegate to controller",
		miscCalls.resetAll === 1 &&
			miscCalls.reloadAll === 1 &&
			miscEnv.notifications.some((entry) => /overrides cleared/.test(entry.message)) &&
			miscEnv.notifications.some((entry) => /reloaded/.test(entry.message)),
	);

	const quotaConfig = makeConfig([{ name: "fireworks", kind: "keys", keys: [{ name: "key-1", value: "sk-1111" }] }]);
	setupScenario(quotaConfig);
	const quotaEnv = makeCtx();
	const snapshot = {
		buckets: [{ id: "credits", kind: "balance", unit: "usd", remaining: 12.5, source: "headers" }],
		primary: "credits",
		source: "headers",
		fetchedAt: Date.now(),
	};
	const quotaRuntime = runtimeState(
		"fireworks",
		"keys",
		[keyState("key-1", "sk-1111", { quota: snapshot })],
		{ quota: { from: "headers", quotas: [{ id: "credits", kind: "balance", unit: "usd", remaining: "x" }] } },
	);
	const { controller: quotaController, calls: quotaCalls } = makeController({
		config: quotaConfig,
		runtimes: new Map([["fireworks", quotaRuntime]]),
	});
	await handleKeyGateCommand("quota fireworks --all", quotaEnv.ctx, quotaController);
	check(
		"quota --all requests a forced all-entry refresh and prints readings",
		quotaCalls.refreshQuota.length === 1 &&
			quotaCalls.refreshQuota[0]?.force === true &&
			quotaCalls.refreshQuota[0]?.all === true &&
			quotaEnv.notifications.some((entry) => /quota/.test(entry.message) && /12\.50/.test(entry.message)),
		JSON.stringify(quotaCalls.refreshQuota),
	);
}

// ---------------------------------------------------------------------------
// 12. #11 authoritative import collisions and #3 sanitized quota errors
// ---------------------------------------------------------------------------

{
	const config = makeConfig([{ name: "fireworks", kind: "keys", keys: [] }]);
	const scenario = setupScenario(config);
	const keysFile = join(scenario.dir, "collide.txt");
	writeFileSync(keysFile, "key-1=sk-imported-1111\n");
	const env = makeCtx();
	const { controller } = makeController({
		config,
		addKeysBulk: async (_ctx, _provider, keys) => ({
			ok: true,
			added: 0,
			skipped: [{ name: keys[0]?.name ?? "key-1", reason: "name" }],
		}),
	});
	await handleKeyGateCommand(`import fireworks ${keysFile}`, env.ctx, controller);
	check(
		"#11 import reports authoritative persisted count and skipped collision",
		env.notifications.some((entry) => /no keys added to fireworks/.test(entry.message) && /1 collision/.test(entry.message)) &&
			!env.notifications.some((entry) => /imported 1/.test(entry.message)),
		JSON.stringify(env.notifications),
	);
}

{
	const config = makeConfig([{ name: "fireworks", kind: "keys", keys: [{ name: "key-1", value: "sk-1111" }] }]);
	const rawError = "GET https://api.example/usage?key=sk-secret-1234 failed";
	const quotaRuntime = runtimeState(
		"fireworks",
		"keys",
		[keyState("key-1", "sk-1111")],
		{
			quota: { from: "headers", quotas: [{ id: "credits", kind: "balance", unit: "usd", remaining: "x" }] },
			quotaError: rawError,
		},
	);
	const env = makeCtx();
	const { controller } = makeController({
		config,
		runtimes: new Map([["fireworks", quotaRuntime]]),
	});
	await handleKeyGateCommand("quota fireworks", env.ctx, controller);
	const rendered = JSON.stringify(env.notifications);
	check(
		"#3 quota CLI output sanitizes credential-bearing probe errors",
		!rendered.includes("sk-secret-1234") && !rendered.includes("?key=") && rendered.includes("api.example"),
		rendered,
	);
}

// ---------------------------------------------------------------------------
// M3: /keygate add enters a key through a masked prompt, never an unmasked input
// ---------------------------------------------------------------------------

{
	const config = makeConfig([{ name: "fireworks", kind: "keys", keys: [{ name: "key-1", value: "sk-old-1111" }] }]);
	const scenario = setupScenario(config);
	const opaque = "OpaqueValue=With=Equals1234";
	const frames = [];
	const { ctx, notifications, inputCalls } = makeCtx({ custom: drive(frames, [...opaque, "\r"]) });
	const { controller, calls } = makeController({ config });
	await handleKeyGateCommand("add fireworks key-1", ctx, controller);
	const after = scenario.read();
	check(
		"M3: the masked prompt stores exactly what was entered",
		after.providers[0].keys[0].value === opaque && calls.reloadAll === 1,
		JSON.stringify(after.providers[0].keys),
	);
	check("M3: a key is never requested through ctx.ui.input", inputCalls.length === 0, JSON.stringify(inputCalls));
	check(
		"M3: no frame shows a character of the key — a recording of every frame reveals nothing",
		frames.length > 2 && !frames.some(maskShows) && !frames.some((frame) => frame.includes(opaque)),
		JSON.stringify(frames),
	);
	const statusEnv = makeCtx();
	const { controller: statusController } = makeController({
		config,
		runtimes: new Map([["fireworks", runtimeState("fireworks", "keys", [keyState("key-1", opaque)])]]),
	});
	await handleKeyGateCommand("status fireworks", statusEnv.ctx, statusController);
	check(
		"M3: the last four characters show only after the key was stored (status)",
		statusEnv.notifications.some((entry) => /\bkey-1\s+••••1234\b/.test(entry.message)),
		JSON.stringify(statusEnv.notifications),
	);
	check(
		"M3: the prompt says nothing of the key is shown and the result is still reported",
		frames.length > 0 &&
			frames[0].includes("Nothing of the key is shown") &&
			notifications.some((entry) => /updated key-1 in fireworks/.test(entry.message)),
	);
}

{
	// A pasted key (bracketed paste, arriving in two chunks) goes in whole; Esc cancels.
	const config = makeConfig([{ name: "fireworks", kind: "keys", keys: [] }]);
	const scenario = setupScenario(config);
	const padded = "QUJDREVGR0hJSktMTU5PUA==";
	const frames = [];
	const paste = ["\u001b[200~QUJDREVGR0h", "JSktMTU5PUA==\u001b[201~", "\r"];
	const { ctx, inputCalls } = makeCtx({ custom: drive(frames, paste) });
	const { controller, calls } = makeController({ config });
	await handleKeyGateCommand("add fireworks", ctx, controller);
	const after = scenario.read();
	check(
		"M3: a pasted padded key is stored whole, never split into a label",
		after.providers[0].keys.length === 1 &&
			after.providers[0].keys[0].value === padded &&
			/^key-\d+$/.test(after.providers[0].keys[0].name) &&
			calls.reloadAll === 1,
		JSON.stringify(after.providers[0].keys),
	);
	check(
		"M3: a split paste is never read as key presses and stays masked",
		inputCalls.length === 0 && frames.every((frame) => !frame.includes("QUJD") && !maskShows(frame)),
		JSON.stringify(frames),
	);

	const cancelFrames = [];
	const cancelCtx = makeCtx({ custom: drive(cancelFrames, [..."sk-cancelled-0001", "\u001b"]) });
	await handleKeyGateCommand("add fireworks", cancelCtx.ctx, controller);
	check(
		"M3: Esc cancels and adds nothing",
		JSON.parse(readFileSync(process.env.PI_KEYGATE_CONFIG, "utf8")).providers[0].keys.length === 1 &&
			cancelCtx.notifications.some((entry) => /cancelled/.test(entry.message)),
		JSON.stringify(cancelCtx.notifications),
	);
}

{
	// Without an interactive terminal there is no safe way to ask for a secret.
	const config = makeConfig([{ name: "fireworks", kind: "keys", keys: [] }]);
	const scenario = setupScenario(config);
	// pi's print mode hands extensions the same no-op UI as a real headless session: nothing
	// is displayed, prompts are never answered, and no component is ever mounted.
	const { ctx, notifications, inputCalls, uiCalls } = makeCtx({ mode: "print", hasUI: false });
	const { controller } = makeController({ config });
	await handleKeyGateCommand("add fireworks", ctx, controller);
	check(
		"M3: headless key entry is refused without an unmasked input; print mode shows nothing",
		scenario.read().providers[0].keys.length === 0 &&
			inputCalls.length === 0 &&
			uiCalls.input.length === 0 &&
			notifications.length === 0 &&
			uiCalls.notify.some((message) => /keygate import/.test(message)),
		JSON.stringify({ notifications, uiCalls, inputCalls }),
	);
}


// ---------------------------------------------------------------------------
// L3: /keygate import --raw reads every line as one whole key
// ---------------------------------------------------------------------------
{
	const padded = "QUJDREVGR0hJSktMTU5PUA==";
	const internal = "ab=cd=ef=ghijklmnop";
	const config = makeConfig([{ name: "fireworks", kind: "keys", keys: [{ name: "existing", value: "sk-existing-1" }] }]);
	const scenario = setupScenario(config);
	const file = join(scenario.dir, "padded.txt");
	writeFileSync(file, [padded, internal].join("\n"));
	const { ctx, notifications } = makeCtx();
	const { controller, calls } = makeController({ config });
	await handleKeyGateCommand(`import fireworks ${file}`, ctx, controller);
	const labeled = calls.addKeysBulk[0];
	check(
		"L3: labeled import keeps its label=key reading (which rejects or splits '=' keys)",
		calls.addKeysBulk.length === 1 &&
			same(labeled.keys.map((entry) => entry.value), ["cd=ef=ghijklmnop"]) &&
			notifications.some((entry) => /1 invalid/.test(entry.message)),
		JSON.stringify({ labeled, notifications }),
	);
	await handleKeyGateCommand(`import fireworks ${file} --raw`, ctx, controller);
	const bulk = calls.addKeysBulk.at(-1);
	check(
		"L3: import --raw forwards padded and '='-bearing keys whole",
		calls.addKeysBulk.length === 2 &&
			bulk.provider === "fireworks" &&
			same(bulk.keys.map((entry) => entry.value), [padded, internal]) &&
			bulk.keys.every((entry) => /^key-\d+$/.test(entry.name)),
		JSON.stringify(bulk),
	);
}

// ---------------------------------------------------------------------------
// useStoredLoginFirst: /keygate status names the source in effect
// ---------------------------------------------------------------------------
{
	const config = makeConfig([
		{ name: "fireworks", kind: "keys", keys: [{ name: "key-1", value: "opaque-pool-aaaa" }] },
	]);
	setupScenario(config);
	const providers = { fireworks: { id: "fireworks", auth: { apiKey: {} } } };
	const statusText = async (runtimes, statuses) => {
		const env = makeCtx({ providers, statuses });
		const { controller } = makeController({ config, runtimes });
		await handleKeyGateCommand("status", env.ctx, controller);
		return env.notifications.find((entry) => entry.message.includes("active ("))?.message ?? "";
	};

	const onLogin = await statusText(
		new Map([
			[
				"fireworks",
				runtimeState("fireworks", "keys", [keyState("key-1", "opaque-pool-aaaa")], {
					currentIndex: 0,
					pinned: true,
					installed: { name: "__stored_login__", fingerprint: "f", owned: false },
					storedLogin: keyState("__stored_login__", "opaque-login-key-9f3a", { uses: 1 }),
				}),
			],
		]),
		{ fireworks: { configured: true, source: "stored", label: "stored" } },
	);
	check(
		"login status: the source in effect reads as auth.json",
		onLogin.includes("source: auth.json") && onLogin.includes("active: auth.json"),
		onLogin,
	);
	check(
		"login status: the /login row is listed, masked, and marked as the active one",
		/→ auth\.json\s+••••9f3a/.test(onLogin) &&
			!/\n {4}→ key-1/.test(onLogin) &&
			/\n {4}• key-1\s+••••aaaa/.test(onLogin) &&
			!onLogin.includes("opaque-login-key-9f3a"),
		onLogin,
	);

	const onPool = await statusText(
		new Map([
			[
				"fireworks",
				runtimeState("fireworks", "keys", [keyState("key-1", "opaque-pool-aaaa")], {
					installed: { name: "key-1", fingerprint: "f", owned: true },
					storedLogin: keyState("__stored_login__", "opaque-login-key-9f3a", {
						lastStatus: "exhausted",
						exhausted: { at: 1, reason: "402 credits depleted", status: 402, pool: "login" },
					}),
				}),
			],
		]),
		{ fireworks: { configured: true, source: "runtime", label: "runtime" } },
	);
	check(
		"login status: a pool key in effect reads as source: pool (pi-keygate.json)",
		onPool.includes("source: pool (pi-keygate.json)") && onPool.includes("active: key-1"),
		onPool,
	);
	check(
		"login status: a benched /login key is listed as exhausted next to the pool keys",
		/• auth\.json\s+••••9f3a.*exhausted \(402 credits depleted\)/.test(onPool) &&
			!onPool.includes("opaque-login-key-9f3a"),
		onPool,
	);

	const env = makeCtx({ providers, statuses: { fireworks: { configured: true, source: "runtime", label: "runtime" } } });
	const { controller, calls } = makeController({ config, cleared: 1 });
	await handleKeyGateCommand("enable fireworks /login", env.ctx, controller);
	check(
		"login enable: /keygate enable <provider> /login reaches the controller under that name",
		same(calls.enableExhausted, [{ provider: "fireworks", name: "/login" }]) &&
			env.notifications.some((entry) => entry.message.includes("cleared 1 exhausted entry(ies) in fireworks.")),
		JSON.stringify({ calls: calls.enableExhausted, notifications: env.notifications }),
	);
	await handleKeyGateCommand("enable fireworks auth.json", env.ctx, controller);
	await handleKeyGateCommand("enable fireworks login", env.ctx, controller);
	check(
		"login enable: auth.json and login aliases still reach the controller",
		same(calls.enableExhausted, [
			{ provider: "fireworks", name: "/login" },
			{ provider: "fireworks", name: "auth.json" },
			{ provider: "fireworks", name: "login" },
		]),
		JSON.stringify(calls.enableExhausted),
	);
}
// ---------------------------------------------------------------------------
// showFullKeys: default masked everywhere, true reveals only in /keygate status
// ---------------------------------------------------------------------------
{
	const FULL_POOL = "sk-pool-full-1111";
	const FULL_LOGIN = "sk-login-full-9f3a";
	const baseConfig = makeConfig([
		{ name: "fireworks", kind: "keys", keys: [{ name: "key-1", value: FULL_POOL }] },
	]);
	const providers = { fireworks: { id: "fireworks", auth: { apiKey: {} } } };
	const runtimeFor = () =>
		new Map([
			[
				"fireworks",
				runtimeState("fireworks", "keys", [keyState("key-1", FULL_POOL)], {
					installed: { name: "__stored_login__", fingerprint: "f", owned: false },
					storedLogin: keyState("__stored_login__", FULL_LOGIN, { uses: 1 }),
				}),
			],
		]);
	const statusFor = async (showFullKeys) => {
		const config = showFullKeys === undefined ? baseConfig : { ...baseConfig, showFullKeys };
		setupScenario(config);
		const env = makeCtx({ providers, statuses: { fireworks: { configured: true, source: "stored", label: "stored" } } });
		const { controller } = makeController({ config, runtimes: runtimeFor() });
		await handleKeyGateCommand("status", env.ctx, controller);
		return env.notifications.find((entry) => entry.message.includes("active ("))?.message ?? "";
	};

	const masked = await statusFor(false);
	check(
		"showFullKeys false: /keygate status masks both the auth.json and pool keys",
		masked.includes("source: auth.json") &&
			masked.includes("active: auth.json") &&
			/→ auth\.json\s+••••9f3a/.test(masked) &&
			/• key-1\s+••••1111/.test(masked) &&
			!masked.includes(FULL_POOL) &&
			!masked.includes(FULL_LOGIN),
		masked,
	);
	const defaultMasked = await statusFor(undefined);
	check(
		"showFullKeys omitted: /keygate status defaults to masking",
		defaultMasked === masked && !defaultMasked.includes(FULL_POOL) && !defaultMasked.includes(FULL_LOGIN),
		defaultMasked,
	);
	const revealed = await statusFor(true);
	check(
		"showFullKeys true: /keygate status shows the full API keys without sanitizer redaction",
		revealed.includes("source: auth.json") &&
			revealed.includes(FULL_POOL) &&
			revealed.includes(FULL_LOGIN) &&
			!revealed.includes("••••") &&
			!revealed.includes("[redacted]"),
		revealed,
	);

	const { notifyRotation, notifyExhausted } = await import("../src/notification.ts");
	const noticeEnv = makeCtx();
	notifyRotation(
		noticeEnv.ctx.ui,
		{
			provider: "fireworks",
			fromKey: "auth.json",
			toKey: "key-1",
			reason: "quota",
			status: 402,
			attempt: 1,
			remainingLive: 1,
		},
		"all",
	);
	notifyExhausted(noticeEnv.ctx.ui, "fireworks", ["auth.json", "key-1"], "keys");
	check(
		"showFullKeys true: rotation and exhaustion notices still name entries only, never key values",
		noticeEnv.notifications.some((entry) => entry.message.includes("fireworks auth.json → key-1")) &&
			noticeEnv.notifications.some((entry) => entry.message.includes("all keys exhausted")) &&
			!JSON.stringify(noticeEnv.notifications).includes(FULL_POOL) &&
			!JSON.stringify(noticeEnv.notifications).includes(FULL_LOGIN),
		JSON.stringify(noticeEnv.notifications),
	);
}

// ---------------------------------------------------------------------------
// H2: a name that contains spaces can never be truncated onto a shorter entry
// ---------------------------------------------------------------------------

{
	const REPLACEMENT = "sk-replacement-9999";
	const freshConfig = () =>
		makeConfig([
			{
				name: "fireworks",
				kind: "keys",
				keys: [
					{ name: "work", value: "sk-work-1111" },
					{ name: "work west", value: "sk-west-2222" },
				],
			},
		]);
	const scenario = setupScenario(freshConfig());
	const onDisk = () =>
		scenario
			.read()
			.providers[0].keys.map((entry) => `${entry.name}=${entry.value}`)
			.join(",");
	const untouched = "work=sk-work-1111,work west=sk-west-2222";
	const run = async (args, runtimes = new Map()) => {
		const frames = [];
		const env = makeCtx({ custom: drive(frames, [...REPLACEMENT, "\r"]), confirm: true });
		const { controller, calls } = makeController({ config: freshConfig(), runtimes });
		await handleKeyGateCommand(args, env.ctx, controller);
		return { ...env, calls, frames, disk: onDisk() };
	};
	const refused = (result) =>
		result.frames.length === 0 &&
		result.calls.removeEntry.length === 0 &&
		result.calls.pinEntry.length === 0 &&
		result.calls.enableExhausted.length === 0 &&
		result.calls.addKeysBulk.length === 0 &&
		result.notifications.some((entry) => /usage/.test(entry.message) && /quote/.test(entry.message));

	const addUnquoted = await run("add fireworks work west");
	check("H2: `add … work west` unquoted is refused and never overwrites `work`", refused(addUnquoted) && addUnquoted.disk === untouched, `${addUnquoted.disk} | ${JSON.stringify(addUnquoted.notifications)}`);
	const addQuoted = await run('add fireworks "work west"');
	check(
		"H2: the quoted name updates `work west` and leaves `work` alone",
		addQuoted.disk === `work=sk-work-1111,work west=${REPLACEMENT}` &&
			addQuoted.notifications.some((entry) => /updated work west in fireworks/.test(entry.message)),
		`${addQuoted.disk} | ${JSON.stringify(addQuoted.notifications)}`,
	);
	const addUnterminated = await run('add fireworks "work west');
	check("H2: an unterminated quote is refused and writes nothing", refused(addUnterminated) && addUnterminated.disk === `work=sk-work-1111,work west=${REPLACEMENT}`, `${addUnterminated.disk}`);
	const poolRuntime = () =>
		new Map([
			[
				"fireworks",
				runtimeState("fireworks", "keys", [keyState("work", "sk-work-1111"), keyState("work west", "sk-west-2222")]),
			],
		]);

	const removeUnquoted = await run("remove fireworks work west");
	check("H2: `remove … work west` unquoted is refused, not applied to `work`", refused(removeUnquoted), JSON.stringify(removeUnquoted.calls.removeEntry));
	const removeQuoted = await run('remove fireworks "work west"');
	check(
		"H2: the quoted remove names `work west`",
		same(removeQuoted.calls.removeEntry, [{ provider: "fireworks", name: "work west" }]),
		JSON.stringify(removeQuoted.calls.removeEntry),
	);

	const accountUnquoted = await run("account fireworks work west", poolRuntime());
	check("H2: `account … work west` unquoted is refused, not pinned as `work`", refused(accountUnquoted), JSON.stringify(accountUnquoted.calls.pinEntry));
	const accountQuoted = await run('account fireworks "work west"', poolRuntime());
	check(
		"H2: the quoted account pins `work west`",
		same(accountQuoted.calls.pinEntry, [{ provider: "fireworks", label: "work west" }]),
		JSON.stringify(accountQuoted.calls.pinEntry),
	);

	const enableUnquoted = await run("enable fireworks work west");
	check("H2: `enable … work west` unquoted is refused", refused(enableUnquoted), JSON.stringify(enableUnquoted.calls.enableExhausted));

	const importUnquoted = await run("import fireworks my keys.txt");
	check("H2: an unquoted import path with spaces is refused, not cut at its first word", refused(importUnquoted), JSON.stringify(importUnquoted.calls.addKeysBulk));
	const importQuoted = await run('import fireworks "no such file.txt"');
	check(
		"H2: a quoted import path reaches the file check whole",
		importQuoted.calls.addKeysBulk.length === 0 &&
			importQuoted.notifications.some((entry) => /could not import keys/.test(entry.message) && !/usage/.test(entry.message)),
		JSON.stringify(importQuoted.notifications),
	);

	const statusExtra = await run("status fireworks extra");
	check("H2: a trailing argument is never dropped silently", refused(statusExtra), JSON.stringify(statusExtra.notifications));
	const quotaExtra = await run("quota fireworks extra");
	check("H2: `quota` refuses a trailing argument too", refused(quotaExtra), JSON.stringify(quotaExtra.notifications));
}
// ---------------------------------------------------------------------------
// M2: status, account and quota name the credential in effect (`installed`), never the last selection
// ---------------------------------------------------------------------------

{
	const providers = { fireworks: { id: "fireworks", auth: { apiKey: {} } } };
	const config = makeConfig([
		{
			name: "fireworks",
			kind: "keys",
			keys: [
				{ name: "key-1", value: "sk-one-1111" },
				{ name: "key-2", value: "sk-two-2222" },
			],
		},
	]);
	setupScenario(config);
	const quotaBlock = { from: "headers", quotas: [{ id: "credits", kind: "balance", unit: "usd", remaining: "x" }] };
	const reading = (remaining) => ({
		buckets: [{ id: "credits", kind: "balance", unit: "usd", remaining, source: "headers" }],
		primary: "credits",
		source: "headers",
		fetchedAt: Date.now(),
	});
	const build = (extra) =>
		runtimeState(
			"fireworks",
			"keys",
			[keyState("key-1", "sk-one-1111", { quota: reading(1) }), keyState("key-2", "sk-two-2222", { quota: reading(2) })],
			{ quota: quotaBlock, ...extra },
		);
	const run = async (args, rt) => {
		const env = makeCtx({ providers, statuses: { fireworks: { configured: true, source: "runtime", label: "runtime" } } });
		const { controller, calls } = makeController({ config, runtimes: new Map([["fireworks", rt]]) });
		await handleKeyGateCommand(args, env.ctx, controller);
		return { text: env.notifications.map((entry) => entry.message).join("\n"), calls };
	};

	// key-1 is in effect while the last selection (rotation anchor) already points at key-2.
	const inEffect = { currentIndex: 1, installed: { name: "key-1", fingerprint: "f", owned: true } };
	const statusInEffect = await run("status", build(inEffect));
	check(
		"M2 status: the entry in effect is the one named and marked, not the last selection",
		statusInEffect.text.includes("active: key-1") &&
			/\n {4}→ key-1/.test(statusInEffect.text) &&
			/\n {4}• key-2/.test(statusInEffect.text),
		statusInEffect.text,
	);
	const accountInEffect = await run("account fireworks", build(inEffect));
	check("M2 account: names the entry in effect", accountInEffect.text.includes("active: key-1"), accountInEffect.text);
	const quotaInEffect = await run("quota fireworks", build(inEffect));
	check(
		"M2 quota: marks the entry in effect",
		/^▶ key-1/m.test(quotaInEffect.text) && !/▶ key-2/.test(quotaInEffect.text),
		quotaInEffect.text,
	);

	// Nothing in effect (overlay removed): the last selection must not read as active anywhere.
	const stale = { currentIndex: 1, installed: undefined };
	const statusStale = await run("status", build(stale));
	check(
		"M2 status: with nothing in effect no entry reads as active",
		statusStale.text.includes("active: (none)") && !statusStale.text.includes("→") && /installed: no/.test(statusStale.text),
		statusStale.text,
	);
	const accountStale = await run("account fireworks", build(stale));
	check("M2 account: with nothing in effect it says so", accountStale.text.includes("active: (none)"), accountStale.text);
	const quotaStale = await run("quota fireworks", build(stale));
	check("M2 quota: with nothing in effect no row is marked", !quotaStale.text.includes("▶"), quotaStale.text);

	// pi's own /login key in effect for a keys pool that declares quota.
	const onLogin = runtimeState("fireworks", "keys", [keyState("key-1", "sk-one-1111", { quota: reading(1) })], {
		quota: quotaBlock,
		currentIndex: 0,
		installed: { name: "__stored_login__", fingerprint: "f", owned: false },
		storedLogin: keyState("__stored_login__", "opaque-login-key", { quota: reading(3) }),
	});
	const statusLogin = await run("status", onLogin);
	const quotaLogin = await run("quota fireworks", onLogin);
	check(
		"M2 status: auth.json in effect reads as auth.json in every line",
		statusLogin.text.includes("active: auth.json") && /→ auth\.json/.test(statusLogin.text) && !/→ key-1/.test(statusLogin.text),
		statusLogin.text,
	);
	check(
		"M2 quota: the stored-login row is listed and marked while auth.json is in effect",
		/^▶ auth\.json/m.test(quotaLogin.text) && !/▶ key-1/.test(quotaLogin.text),
		quotaLogin.text,
	);
}

// ---------------------------------------------------------------------------
// L4, M4, M8: confirmation wording, the reserved name `global`, and names pi's /login also answers to
// ---------------------------------------------------------------------------

{
	const ask = (keys, label) => {
		const asked = [];
		const config = makeConfig([{ name: "fireworks", kind: "keys", keys }]);
		setupScenario(config);
		const env = makeCtx({
			confirm: (title, message) => {
				asked.push(message);
				return true;
			},
		});
		const { controller, calls } = makeController({ config });
		return handleKeyGateCommand(`remove fireworks ${label}`, env.ctx, controller).then(() => ({ asked, calls }));
	};
	const two = await ask(
		[
			{ name: "key-1", value: "sk-1" },
			{ name: "key-2", value: "sk-2" },
		],
		"key-1",
	);
	const one = await ask([{ name: "key-1", value: "sk-1" }], "key-1");
	check(
		"L4: the removal confirmation names pi-keygate.json",
		two.asked[0]?.includes("pi-keygate.json") === true && !/[^i-]keygate\.json/.test(two.asked[0] ?? ""),
		JSON.stringify(two.asked),
	);
	check(
		"L4: removing the last entry says the pool has nothing left to install",
		two.asked[0]?.includes("keeps managing") === true &&
			one.asked[0]?.includes("last entry") === true &&
			one.asked[0]?.includes("keeps managing") === false,
		JSON.stringify({ two: two.asked, one: one.asked }),
	);
}

{
	const config = makeConfig([
		{
			name: "fireworks",
			kind: "keys",
			keys: [
				{ name: "key-1", value: "sk-1" },
				{ name: "login", value: "sk-2" },
			],
		},
	]);
	setupScenario(config);
	const env = makeCtx();
	const { controller, calls } = makeController({ config });
	await handleKeyGateCommand("enable fireworks login", env.ctx, controller);
	check(
		"M8: enable by a name that is also a pool key is refused instead of re-enabling pi's /login key",
		calls.enableExhausted.length === 0 &&
			env.notifications.some((entry) => /pool key/.test(entry.message) && /--all/.test(entry.message)),
		JSON.stringify({ calls: calls.enableExhausted, notifications: env.notifications }),
	);
	await handleKeyGateCommand("enable fireworks /login", env.ctx, controller);
	check(
		"M8: pi's /login key itself stays addressable",
		same(calls.enableExhausted, [{ provider: "fireworks", name: "/login" }]),
		JSON.stringify(calls.enableExhausted),
	);
}

{
	const config = makeConfig([{ name: "global", kind: "keys", keys: [{ name: "key-1", value: "sk-1" }] }]);
	setupScenario(config);
	const env = makeCtx();
	const { controller, calls } = makeController({ config });
	await handleKeyGateCommand("triggers global quota on", env.ctx, controller);
	check(
		"M4: `triggers global` edits the global defaults and says a pool of that name exists",
		same(calls.setTrigger, [{ provider: "global", key: "quota", value: true }]) &&
			env.notifications.some((entry) => /pool named "global"/.test(entry.message)),
		JSON.stringify({ calls: calls.setTrigger, notifications: env.notifications }),
	);
	const labels = commandCompletions("triggers ", config.providers)?.map((item) => item.label) ?? [];
	check(
		"M4: a pool named global is not offered as a second `global`",
		labels.filter((label) => label === "global").length === 1,
		JSON.stringify(labels),
	);
}


// ---------------------------------------------------------------------------
// S1: `/keygate quota <provider> --all` refreshes that provider only
// ---------------------------------------------------------------------------

{
	const quotaBlock = { from: "headers", quotas: [{ id: "credits", kind: "balance", unit: "usd", remaining: "x" }] };
	const reading = (remaining) => ({
		buckets: [{ id: "credits", kind: "balance", unit: "usd", remaining, source: "headers" }],
		primary: "credits",
		source: "headers",
		fetchedAt: Date.now(),
	});
	const config = makeConfig([
		{ name: "one", kind: "keys", keys: [{ name: "key-1", value: "sk-one-1111" }] },
		{ name: "two", kind: "keys", keys: [{ name: "key-1", value: "sk-two-2222" }] },
	]);
	setupScenario(config);
	const runtimes = new Map([
		["one", runtimeState("one", "keys", [keyState("key-1", "sk-one-1111", { quota: reading(1) })], { quota: quotaBlock })],
		["two", runtimeState("two", "keys", [keyState("key-1", "sk-two-2222", { quota: reading(2) })], { quota: quotaBlock })],
	]);
	const env = makeCtx();
	const { controller, calls } = makeController({ config, runtimes });
	await handleKeyGateCommand("quota one --all", env.ctx, controller);
	await handleKeyGateCommand("quota --all", env.ctx, controller);
	const [scoped, unscoped] = calls.refreshQuota;
	check(
		'S1: `quota one --all` forwards provider "one", so the other pool\'s endpoint is never contacted',
		calls.refreshQuota.length === 2 && scoped?.force === true && scoped?.all === true && scoped?.provider === "one",
		JSON.stringify(calls.refreshQuota),
	);
	check(
		"S1: `quota --all` without a provider still refreshes every pool",
		unscoped?.force === true && unscoped?.all === true && unscoped?.provider === undefined,
		JSON.stringify(calls.refreshQuota),
	);
}

// ---------------------------------------------------------------------------
// S3: a pool whose name is `global` in any case cannot be reached through triggers
// ---------------------------------------------------------------------------

{
	const config = makeConfig([
		{ name: "Global", kind: "keys", keys: [{ name: "key-1", value: "sk-1" }] },
		{ name: "fireworks", kind: "keys", keys: [{ name: "key-1", value: "sk-2" }] },
	]);
	setupScenario(config);
	const env = makeCtx();
	const { controller, calls } = makeController({ config });
	await handleKeyGateCommand("triggers Global quota on", env.ctx, controller);
	check(
		"S3: `triggers Global` edits the global defaults and says a pool of that name exists",
		same(calls.setTrigger, [{ provider: "global", key: "quota", value: true }]) &&
			env.notifications.some((entry) => /pool named "Global"/.test(entry.message)),
		JSON.stringify({ calls: calls.setTrigger, notifications: env.notifications }),
	);
	const labels = commandCompletions("triggers ", config.providers)?.map((item) => item.label) ?? [];
	check(
		"S3: a pool whose name is global in any case is never offered as a second `global`",
		same(labels, ["global", "fireworks"]),
		JSON.stringify(labels),
	);
}

// ---------------------------------------------------------------------------
// S4: the auth.json quota row carries no pool's error and asks for no --all that cannot help
// ---------------------------------------------------------------------------

{
	const quotaBlock = { from: "headers", quotas: [{ id: "credits", kind: "balance", unit: "usd", remaining: "x" }] };
	const reading = (remaining) => ({
		buckets: [{ id: "credits", kind: "balance", unit: "usd", remaining, source: "headers" }],
		primary: "credits",
		source: "headers",
		fetchedAt: Date.now(),
	});
	const config = makeConfig([{ name: "fireworks", kind: "keys", keys: [{ name: "pool-key", value: "sk-pool-1111" }] }]);
	setupScenario(config);
	const onLogin = (keyExtra = {}, runtimeExtra = {}) =>
		runtimeState("fireworks", "keys", [keyState("pool-key", "sk-pool-1111", keyExtra)], {
			quota: quotaBlock,
			installed: { name: "__stored_login__", fingerprint: "f", owned: false },
			storedLogin: keyState("__stored_login__", "opaque-login-key"),
			...runtimeExtra,
		});
	const run = async (rt) => {
		const env = makeCtx();
		const { controller } = makeController({ config, runtimes: new Map([["fireworks", rt]]) });
		await handleKeyGateCommand("quota fireworks", env.ctx, controller);
		return env.notifications.map((entry) => entry.message).join("\n");
	};

	// The pool key's probe failed with 401; auth.json is never probed, so it has no error of its own.
	const failed = await run(onLogin({}, { quotaError: "HTTP 401" }));
	check(
		"S4: a pool-wide probe error stays in the header, never on unrelated rows",
		/^ {2}pool-key\s+no reading yet$/m.test(failed) &&
			/^▶ auth\.json\s+no reading yet$/m.test(failed) &&
			/last probe failed: HTTP 401/.test(failed) &&
			!failed.includes("ERR:"),
		failed,
	);
	check(
		"S4: this pool reads headers only, so no pool key without a reading is offered an --all that cannot answer",
		!failed.includes("--all"),
		failed,
	);
	const onlyLoginMissing = await run(onLogin({ quota: reading(1) }));
	check(
		"S4: no --all hint when auth.json is the only entry without a reading (--all never probes auth.json)",
		/^▶ auth\.json\s+no reading yet$/m.test(onlyLoginMissing) && !onlyLoginMissing.includes("--all"),
		onlyLoginMissing,
	);
}

// ---------------------------------------------------------------------------
// status: a reading is called spent by the same predicate that selects and benches
// ---------------------------------------------------------------------------

{
	const quotaBlock = { from: "headers", quotas: [{ id: "window", usedPct: "p" }] };
	const reading = (bucket) => ({
		buckets: [{ id: "window", kind: "window", unit: "percent", source: "headers", ...bucket }],
		primary: "window",
		source: "headers",
		fetchedAt: Date.now(),
	});
	const config = makeConfig([{ name: "fireworks", kind: "keys", keys: [{ name: "key-1", value: "sk-one-1111" }] }]);
	setupScenario(config);
	const run = async (quota) => {
		const env = makeCtx();
		const { controller } = makeController({
			config,
			runtimes: new Map([
				["fireworks", runtimeState("fireworks", "keys", [keyState("key-1", "sk-one-1111", { quota })], { quota: quotaBlock, installed: { name: "key-1", owned: true } })],
			]),
		});
		await handleKeyGateCommand("status fireworks", env.ctx, controller);
		return env.notifications.map((entry) => entry.message).join("\n");
	};

	const verdictless = await run(reading({ usedPct: 100 }));
	check(
		"status: a reading spent by the shared predicate reads EXHAUSTED without an explicit flag",
		/quota: 100% used \(window\), headers, EXHAUSTED/.test(verdictless),
		verdictless,
	);
	const declaredNot = await run(reading({ usedPct: 100, exhausted: false }));
	check("status: an explicit exhausted:false still overrides the derived verdict", !declaredNot.includes("EXHAUSTED"), declaredNot);
	const declared = await run(reading({ usedPct: 40, exhausted: true }));
	check("status: an explicit exhausted verdict is still shown", /quota: 40% used .*EXHAUSTED/.test(declared), declared);
	const fresh = await run(reading({ usedPct: 40 }));
	check("status: a reading that is not spent says nothing", /quota: 40% used/.test(fresh) && !fresh.includes("EXHAUSTED"), fresh);
}

// ---------------------------------------------------------------------------
// The --all hint: `--all` probes endpoints, so it is only offered where an endpoint can answer
// ---------------------------------------------------------------------------

{
	const headersBlock = { from: "headers", headers: { "x-used": "1" }, quotas: [{ id: "window", usedPct: "p" }] };
	const endpointBlock = { from: "endpoint", endpoint: { url: "https://usage.example/v1" }, quotas: [{ id: "window", usedPct: "p" }] };
	const config = makeConfig([
		{ name: "hdr", kind: "keys", keys: [{ name: "key-1", value: "sk-hdr-1111" }] },
		{ name: "end", kind: "keys", keys: [{ name: "key-1", value: "sk-end-2222" }] },
	]);
	setupScenario(config);
	// `reading: false` leaves that pool's key without a reading.
	const run = async (args, pools) => {
		const runtimes = new Map(
			Object.entries(pools).map(([name, { block, reading }]) => [
				name,
				runtimeState(
					name,
					"keys",
					[
						keyState("key-1", `sk-${name}-0000`, {
							quota: reading
								? { buckets: [{ id: "window", kind: "window", unit: "percent", usedPct: 42 }], primary: "window", source: "headers", fetchedAt: Date.now() }
								: undefined,
						}),
					],
					{ quota: block },
				),
			]),
		);
		const env = makeCtx();
		const { controller } = makeController({ config, runtimes });
		await handleKeyGateCommand(args, env.ctx, controller);
		return env.notifications.map((entry) => entry.message).join("\n");
	};
	const counted = (output) => /^ {2}(?:hdr|end) \(keys\)$/gm.test(output);

	const headerOnly = await run("quota", { hdr: { block: headersBlock, reading: false } });
	check(
		"--all hint: a header-only pool with no reading is not offered a probe that cannot answer",
		counted(headerOnly) && /no reading yet/.test(headerOnly) && !headerOnly.includes("--all"),
		headerOnly,
	);
	const endpointOnly = await run("quota", { end: { block: endpointBlock, reading: false } });
	check(
		"--all hint: an endpoint pool with no reading is still offered --all",
		counted(endpointOnly) && /no reading yet/.test(endpointOnly) && /--all fetches fresh ones/.test(endpointOnly),
		endpointOnly,
	);
	const mixedComplete = await run("quota", {
		hdr: { block: headersBlock, reading: false },
		end: { block: endpointBlock, reading: true },
	});
	check(
		"--all hint: with only the header pool missing a reading, nothing --all fetches is left",
		counted(mixedComplete) && /no reading yet/.test(mixedComplete) && !mixedComplete.includes("--all"),
		mixedComplete,
	);
	const mixedMissing = await run("quota", {
		hdr: { block: headersBlock, reading: false },
		end: { block: endpointBlock, reading: false },
	});
	check("--all hint: with an endpoint pool missing a reading too, --all is offered", /--all fetches fresh ones/.test(mixedMissing), mixedMissing);
	const scopedToHeader = await run("quota hdr", {
		hdr: { block: headersBlock, reading: false },
		end: { block: endpointBlock, reading: false },
	});
	check(
		"--all hint: scoped to the header pool, the endpoint pool that could answer is not counted",
		counted(scopedToHeader) && !scopedToHeader.includes("--all"),
		scopedToHeader,
	);
	const bothSources = await run("quota", { hdr: { block: { from: ["headers", "endpoint"], endpoint: { url: "https://usage.example/v1" }, headers: { "x-used": "1" }, quotas: [{ id: "window", usedPct: "p" }] }, reading: false } });
	check("--all hint: a pool with both sources can be probed", /--all fetches fresh ones/.test(bothSources), bothSources);
	const allRead = await run("quota", {
		hdr: { block: headersBlock, reading: true },
		end: { block: endpointBlock, reading: true },
	});
	check("--all hint: nothing missing, nothing to suggest", !allRead.includes("--all"), allRead);
}

// ---------------------------------------------------------------------------
// Unscoped `quota --all` completes, because it is a valid command
// ---------------------------------------------------------------------------

{
	const unscoped = commandCompletions("quota --", []);
	check(
		"completions: unscoped quota offers --all",
		JSON.stringify(unscoped) ===
			JSON.stringify([{ value: "quota --all", label: "--all", description: "probe every pool's entries for fresh readings" }]),
		JSON.stringify(unscoped),
	);
	const mixed = commandCompletions("quota ", pools)?.map((item) => item.label) ?? null;
	check(
		"completions: quota offers its pools and the unscoped --all",
		JSON.stringify(mixed) === JSON.stringify(["fireworks", "openai-codex", "openai", "--all"]),
		JSON.stringify(mixed),
	);
	const filtered = commandCompletions("quota --a", pools)?.map((item) => item.value) ?? null;
	check("completions: --all is filtered like any other candidate", JSON.stringify(filtered) === JSON.stringify(["quota --all"]), JSON.stringify(filtered));
	const scoped = commandCompletions("quota fireworks --", pools)?.map((item) => item.value) ?? null;
	check("completions: the scoped --all is unchanged", JSON.stringify(scoped) === JSON.stringify(["quota fireworks --all"]), JSON.stringify(scoped));
	const other = commandCompletions("status --", pools);
	check("completions: no other subcommand gains an unscoped --all", other === null, JSON.stringify(other));
}


// ---------------------------------------------------------------------------
// L2: each quota row shows only its own probe error; the pool header keeps rt.quotaError
// ---------------------------------------------------------------------------
{
	const quotaBlock = { from: "headers", quotas: [{ id: "credits", kind: "balance", unit: "usd", remaining: "x" }] };
	const config = makeConfig([
		{
			name: "fireworks",
			kind: "keys",
			keys: [
				{ name: "key-1", value: "sk-one-1111" },
				{ name: "key-2", value: "sk-two-2222" },
			],
		},
	]);
	setupScenario(config);
	const rt = runtimeState(
		"fireworks",
		"keys",
		[keyState("key-1", "sk-one-1111"), keyState("key-2", "sk-two-2222")],
		{ quota: quotaBlock, quotaError: "HTTP 500" },
	);
	const env = makeCtx();
	const { controller } = makeController({ config, runtimes: new Map([["fireworks", rt]]) });
	controller.quotaErrorFor = (providerId, entryName) =>
		providerId === "fireworks" && entryName === "key-1" ? "GET https://api.example/usage?key=sk-secret-1234 failed" : undefined;
	await handleKeyGateCommand("quota fireworks", env.ctx, controller);
	const output = env.notifications.map((entry) => entry.message).join("\n");
	check(
		"L2: only the failed entry's row carries its own sanitized probe error",
		/last probe failed: HTTP 500/.test(output) &&
			/^ {2}key-1\s+ERR: GET https:\/\/api\.example.*failed$/m.test(output) &&
			/^ {2}key-2\s+no reading yet$/m.test(output) &&
			!output.includes("sk-secret-1234"),
		output,
	);
}

// ---------------------------------------------------------------------------
// M5: a stale __stored_login__ pointer after /logout is not reported as installed
// ---------------------------------------------------------------------------
{
	const config = makeConfig([{ name: "fireworks", kind: "keys", keys: [{ name: "key-1", value: "opaque-pool-aaaa" }] }]);
	setupScenario(config);
	const providers = { fireworks: { id: "fireworks", auth: { apiKey: {} } } };
	const env = makeCtx({ providers, statuses: { fireworks: { configured: false, source: "none" } } });
	const stale = runtimeState("fireworks", "keys", [keyState("key-1", "opaque-pool-aaaa")], {
		currentIndex: 0,
		installed: { name: "__stored_login__", fingerprint: "f", owned: false },
		storedLogin: undefined,
	});
	const { controller } = makeController({ config, runtimes: new Map([["fireworks", stale]]) });
	await handleKeyGateCommand("status", env.ctx, controller);
	const output = env.notifications.find((entry) => entry.message.includes("active ("))?.message ?? "";
	check(
		"M5: a stale __stored_login__ pointer after /logout reports installed: no",
		output.includes("active: (none)") &&
			output.includes("installed: no") &&
			!output.includes("source: pool (pi-keygate.json)") &&
			output.includes("source: none"),
		output,
	);
}

// ---------------------------------------------------------------------------
// Perf H2: commands.ts never statically imports tui.ts; key entry loads it on demand
// ---------------------------------------------------------------------------
{
	const source = readFileSync(new URL("../src/commands.ts", import.meta.url), "utf8");
	check(
		"Perf H2: commands.ts has no eager tui.ts import and loads it dynamically inside key entry",
		!/^\s*import\s+[^;\n]*from\s+["']\.\/tui\.ts["']/m.test(source) &&
			/await import\(\s*["']\.\/tui\.ts["']\s*\)/.test(source),
		source.slice(0, 2500),
	);
}

// ---------------------------------------------------------------------------
// Release tooling: the typecheck script runs on a plain Node install, and a tag is gated on
// the whole verification suite — not only on a typecheck
// ---------------------------------------------------------------------------

{
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	check(
		"release: npm run typecheck invokes the local tsc, not a Bun that is not a declared dependency",
		pkg.scripts.typecheck === "tsc --noEmit -p tsconfig.json",
		pkg.scripts.typecheck,
	);
	const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");
	const verify = workflow.split(/^  publish:/m)[0] ?? "";
	for (const [label, command] of [
		["the typecheck script itself", "npm run typecheck"],
		["the full test suite", "npm test"],
		["the credential-store probe", "PI_CODING_AGENT_DIR=/tmp/pi-publish-probe npm run test:probe"],
		["a pack dry-run", "npm pack --dry-run --json"],
	]) {
		check(`release: the verify job runs ${label} before anything can publish`, verify.includes(command), verify);
	}
	check("release: publishing still waits for the verify job", /^  publish:\n\s+needs: verify$/m.test(workflow), workflow);
	check("release: the workflow has no workaround for the script it runs", !/\bbun\b|\bnpx\b/i.test(verify), verify);
}

// ---------------------------------------------------------------------------
// v025 follow-up: /keygate status reports expires=auto-refresh when refresh token exists
// ---------------------------------------------------------------------------
{
	const now = Date.now();
	const config = makeConfig([
		{
			name: "openai-codex",
			kind: "oauth",
			accounts: [
				{
					name: "with-refresh",
					credential: { type: "oauth", access: "a1", refresh: "r1", expires: now - 60_000 },
				},
				{
					name: "no-refresh",
					credential: { type: "oauth", access: "a2", refresh: "", expires: now - 60_000 },
				},
				{
					name: "future",
					credential: { type: "oauth", access: "a3", refresh: "r3", expires: now + 3_600_000 },
				},
			],
		},
	]);
	setupScenario(config);
	const runtimes = new Map([
		[
			"openai-codex",
			{
				providerId: "openai-codex",
				configName: "openai-codex",
				kind: "oauth",
				strategy: "failover",
				pinned: false,
				currentIndex: 0,
				resumeIndex: 0,
				installed: { name: "with-refresh", owned: true },
				busy: [],
				keys: config.providers[0].accounts.map((account) => keyState(account.name, "", { credential: account.credential })),
			},
		],
	]);
	const { ctx, notifications } = makeCtx();
	const { controller } = makeController({ config, runtimes });
	await handleKeyGateCommand("status openai-codex", ctx, controller);
	const output = notifications.map((entry) => entry.message).join("\n");
	check(
		"status: OAuth access token past expiry shows expires=auto-refresh with refresh token and expires=expired without",
		output.includes("with-refresh  expires=auto-refresh") &&
			output.includes("no-refresh  expires=expired") &&
			/future\s+expires=in \d+m/.test(output),
		output,
	);
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) process.exit(1);
