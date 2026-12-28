#!/usr/bin/env node
// unit-config.mjs — config defaults, atomic writer, triggers/leases, bulk key parser.

import fs from "node:fs";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { syncBuiltinESMExports } from "node:module";
const {
	DEFAULT_TRIGGERS,
	configPath,
	leaseDir,
	loadConfig,
	parseAccountCredential,
	validateCredential,
	parseBulkKeys,
	loadBulkKeysFromFile,
	ensureProviderPool,
	resolveTriggers,
	updateConfigFile,
	writeBackBulkKeys,
	writeBackCredentials,
	writeBackNotifications,
	writeBackPoolEntry,
	writeBackSettings,
	writeBackStrategy,
	writeBackTriggers,
} = await import("../src/config.ts");

let failures = 0;
let checks = 0;
const check = (label, condition, detail) => {
	checks += 1;
	const pass = Boolean(condition);
	if (!pass) failures += 1;
	console.log(`${pass ? "PASS" : "FAIL"}  ${label}${detail === undefined || pass ? "" : `  (${detail})`}`);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const previousConfig = process.env.PI_KEYGATE_CONFIG;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const root = mkdtempSync(join(tmpdir(), "kg-unit-config-"));
const agentDir = join(root, "agent");
const lockAgentDir = join(root, "lock-agent");

try {
	process.env.PI_CODING_AGENT_DIR = agentDir;

	// -----------------------------------------------------------------------
	// 1. Defaults, paths, and trigger resolution
	// -----------------------------------------------------------------------
	check(
		"DEFAULT_TRIGGERS is quota ON / rateLimit OFF / authError ON / refreshFailed ON",
		same(DEFAULT_TRIGGERS, { quota: true, rateLimit: false, authError: true, refreshFailed: true }),
		JSON.stringify(DEFAULT_TRIGGERS),
	);
	check("default configPath uses pi-keygate.json under the agent dir", configPath() === join(agentDir, "pi-keygate.json"));
	check(
		"default leaseDir uses the pi-keygate leases folder",
		leaseDir() === join(agentDir, "extensions", ".pi-keygate-leases"),
		leaseDir(),
	);

	const overrideFile = join(root, "override.json");
	process.env.PI_KEYGATE_CONFIG = overrideFile;
	check("PI_KEYGATE_CONFIG overrides the config path", configPath() === overrideFile, configPath());

	check(
		"resolveTriggers returns the defaults when nothing is overridden",
		same(resolveTriggers(DEFAULT_TRIGGERS), DEFAULT_TRIGGERS),
	);
	const globalTriggers = { quota: false, rateLimit: true, authError: false, refreshFailed: false };
	const merged = resolveTriggers(globalTriggers, { quota: true, rateLimit: false });
	check(
		"per-provider triggers merge over global triggers",
		same(merged, { quota: true, rateLimit: false, authError: false, refreshFailed: false }),
		JSON.stringify(merged),
	);
	check("resolveTriggers does not mutate its inputs", same(globalTriggers, { quota: false, rateLimit: true, authError: false, refreshFailed: false }));

	const defaults = loadConfig();
	check("missing config returns defaults", defaults.providers.length === 0);
	check("loadConfig exposes default triggers", same(defaults.triggers, DEFAULT_TRIGGERS), JSON.stringify(defaults.triggers));
	check("top-level leases default to true", defaults.leases === true);
	check(
		"other defaults are unchanged",
		defaults.maxRetries === 3 && defaults.cooldownMs === 60_000 && defaults.overloadedCooldownMs === 30_000 && defaults.notifications === "all",
	);

	// Top-level triggers may be partial and per-provider triggers override them.
	writeFileSync(
		overrideFile,
		JSON.stringify({
			triggers: { rateLimit: true, authError: false },
			leases: false,
			providers: [
				{ name: "inherits", keys: [{ name: "k", value: "sk-aaaaaaaa" }] },
				{
					name: "overrides",
					accounts: [{ name: "a", credential: { type: "oauth", access: "a", refresh: "r", expires: 1 } }],
					triggers: { quota: false, rateLimit: false },
					leases: true,
				},
			],
		}),
		"utf8",
	);
	const loaded = loadConfig();
	const inherits = loaded.providers.find((p) => p.name === "inherits");
	const overrides = loaded.providers.find((p) => p.name === "overrides");
	check(
		"top-level trigger defaults merge over DEFAULT_TRIGGERS",
		same(loaded.triggers, { quota: true, rateLimit: true, authError: false, refreshFailed: true }),
		JSON.stringify(loaded.triggers),
	);
	check(
		"a provider without overrides inherits global triggers",
		inherits !== undefined && same(resolveTriggers(loaded.triggers, inherits.triggers), loaded.triggers),
	);
	check(
		"a provider's trigger overrides apply only to that provider",
		overrides !== undefined &&
			same(resolveTriggers(loaded.triggers, overrides.triggers), {
				quota: false,
				rateLimit: false,
				authError: false,
				refreshFailed: true,
			}),
		JSON.stringify(overrides?.triggers),
	);
	check(
		"top-level leases: false is the resolved global default, while inheriting pools keep no explicit override",
		inherits?.leases === undefined && loaded.leases === false && (inherits?.leases ?? loaded.leases) === false,
		JSON.stringify({ inherits: inherits?.leases, global: loaded.leases }),
	);
	check("per-provider leases: true overrides the top-level default", overrides?.leases === true);

	// Invalid trigger values are ignored with a warning, not fatal.
	const invalidTriggerFile = join(root, "invalid-triggers.json");
	writeFileSync(
		invalidTriggerFile,
		JSON.stringify({
			triggers: { quota: "yes", rateLimit: true, unknown: true },
			providers: [{ name: "p", keys: [{ name: "k", value: "sk-aaaaaaaa" }], triggers: { authError: "nope" } }],
		}),
		"utf8",
	);
	process.env.PI_KEYGATE_CONFIG = invalidTriggerFile;
	const invalidTriggers = loadConfig();
	check(
		"invalid trigger values fall back to defaults and warn",
		invalidTriggers.triggers.quota === true &&
			invalidTriggers.triggers.rateLimit === true &&
			(invalidTriggers.warnings ?? []).length > 0,
		JSON.stringify({ triggers: invalidTriggers.triggers, warnings: invalidTriggers.warnings }),
	);
	check("top-level leases defaults to true when absent", invalidTriggers.leases === true);
	check(
		"provider leases stays undefined when absent so it inherits the resolved top-level true",
		invalidTriggers.providers[0]?.leases === undefined && invalidTriggers.leases === true,
	);

	// Legacy fields are ignored; corrupt/non-object JSON does not throw or leak.
	const corruptFile = join(root, "corrupt.json");
	writeFileSync(corruptFile, '{"providers": [{"name":"p","keys":[{"name":"k","value":"sk-live-SUPERSECRET"}]}', "utf8");
	process.env.PI_KEYGATE_CONFIG = corruptFile;
	const corruptLoaded = loadConfig();
	check("loadConfig on corrupt JSON returns defaults without throwing", corruptLoaded.providers.length === 0);
	check(
		"loadConfig on corrupt JSON never leaks the secret",
		!(corruptLoaded.warnings ?? []).some((w) => w.includes("SUPERSECRET")),
		JSON.stringify(corruptLoaded.warnings),
	);
	const nonObjectFile = join(root, "non-object.json");
	writeFileSync(nonObjectFile, "[]", "utf8");
	process.env.PI_KEYGATE_CONFIG = nonObjectFile;
	check("loadConfig on non-object JSON returns defaults without throwing", loadConfig().providers.length === 0);
	writeFileSync(nonObjectFile, JSON.stringify({ providers: "oops" }), "utf8");
	const badProviders = loadConfig();
	check(
		"loadConfig on non-array providers returns empty providers without throwing",
		badProviders.providers.length === 0 && (badProviders.warnings ?? []).length > 0,
		JSON.stringify(badProviders.warnings),
	);
	check(
		"parseAccountCredential still validates inline credentials",
		"credential" in parseAccountCredential({ type: "oauth", access: "a", refresh: "r", expires: 1 }),
	);

	// -----------------------------------------------------------------------
	// 2. updateConfigFile: atomic 0600 writes, validation, corruption safety
	// -----------------------------------------------------------------------
	process.env.PI_CODING_AGENT_DIR = lockAgentDir;
	const missingFile = join(root, "missing.json");
	process.env.PI_KEYGATE_CONFIG = missingFile;
	const missingResult = updateConfigFile((parsed) => {
		parsed.notifications = "quiet";
		return true;
	});
	check(
		"updateConfigFile without createIfMissing reports a missing config",
		"error" in missingResult && /cannot read/.test(missingResult.error),
		JSON.stringify(missingResult),
	);
	check("updateConfigFile without createIfMissing does not create the file", !existsSync(missingFile));

	const createdFile = join(root, "created.json");
	process.env.PI_KEYGATE_CONFIG = createdFile;
	const createdResult = updateConfigFile(
		(parsed) => {
			parsed.notifications = "quiet";
			return true;
		},
		{ createIfMissing: true },
	);
	check("updateConfigFile createIfMissing reports an update", "updated" in createdResult && createdResult.updated === 1, JSON.stringify(createdResult));
	check("updateConfigFile createIfMissing creates the file", existsSync(createdFile));
	check(
		"updateConfigFile createIfMissing creates mode 0600",
		(statSync(createdFile).mode & 0o777) === 0o600,
		(statSync(createdFile).mode & 0o777).toString(8),
	);
	const createdJson = JSON.parse(readFileSync(createdFile, "utf8"));
	check(
		"createIfMissing starts from an empty providers array and applies the mutation",
		Array.isArray(createdJson.providers) && createdJson.providers.length === 0 && createdJson.notifications === "quiet",
		JSON.stringify(createdJson),
	);

	const blankCreateFile = join(root, "blank-create.json");
	process.env.PI_KEYGATE_CONFIG = blankCreateFile;
	const blankCreate = updateConfigFile(() => false, { createIfMissing: true });
	check(
		"createIfMissing creates the default config even for a no-op mutation",
		"updated" in blankCreate && blankCreate.updated === 1 && existsSync(blankCreateFile),
		JSON.stringify(blankCreate),
	);
	check(
		"the created default config has a providers array and mode 0600",
		Array.isArray(JSON.parse(readFileSync(blankCreateFile, "utf8")).providers) &&
			(statSync(blankCreateFile).mode & 0o777) === 0o600,
	);

	const noopFile = join(root, "noop.json");
	const noopSeed = JSON.stringify({ providers: [], custom: { keep: true } }, null, 2) + "\n";
	writeFileSync(noopFile, noopSeed, "utf8");
	process.env.PI_KEYGATE_CONFIG = noopFile;
	const noopResult = updateConfigFile(() => false);
	check(
		"updateConfigFile no-op returns 0 and leaves bytes untouched",
		"updated" in noopResult && noopResult.updated === 0 && readFileSync(noopFile, "utf8") === noopSeed,
		JSON.stringify(noopResult),
	);

	const corruptUpdateFile = join(root, "corrupt-update.json");
	const corruptText = '{"providers":[{"keys":[{"value":"sk-live-SUPERSECRET"}]';
	writeFileSync(corruptUpdateFile, corruptText, "utf8");
	process.env.PI_KEYGATE_CONFIG = corruptUpdateFile;
	let mutatorCalled = false;
	const corruptUpdate = updateConfigFile(
		() => {
			mutatorCalled = true;
			return true;
		},
		{ createIfMissing: true },
	);
	check(
		"corrupt config returns an error without leaking secrets",
		"error" in corruptUpdate && !corruptUpdate.error.includes("SUPERSECRET") && /cannot parse/.test(corruptUpdate.error),
		JSON.stringify(corruptUpdate),
	);
	check("corrupt config is never overwritten", readFileSync(corruptUpdateFile, "utf8") === corruptText);
	check("mutator is not called for corrupt config", mutatorCalled === false);

	for (const [label, text] of [
		["array root", "[]"],
		["null root", "null"],
		["string root", '"sk-live-NOPE"'],
		["number root", "42"],
	]) {
		const file = join(root, `root-${label.replace(/\s+/g, "-")}.json`);
		writeFileSync(file, text, "utf8");
		process.env.PI_KEYGATE_CONFIG = file;
		let threw = false;
		let result;
		try {
			result = updateConfigFile(() => true);
		} catch {
			threw = true;
		}
		check(
			`updateConfigFile rejects a ${label} without throwing or overwriting`,
			!threw && result !== undefined && "error" in result && readFileSync(file, "utf8") === text,
			JSON.stringify(result),
		);
	}

	const badProvidersFile = join(root, "bad-providers.json");
	const badProvidersText = JSON.stringify({ providers: "oops", custom: 1 });
	writeFileSync(badProvidersFile, badProvidersText, "utf8");
	process.env.PI_KEYGATE_CONFIG = badProvidersFile;
	let badProvidersThrew = false;
	let badProvidersResult;
	try {
		badProvidersResult = updateConfigFile(() => true);
	} catch {
		badProvidersThrew = true;
	}
	check(
		"updateConfigFile rejects a non-array providers field without TypeError or overwrite",
		!badProvidersThrew && badProvidersResult !== undefined && "error" in badProvidersResult && readFileSync(badProvidersFile, "utf8") === badProvidersText,
		JSON.stringify(badProvidersResult),
	);

	// -----------------------------------------------------------------------
	// 3. ensureProviderPool and thin write-back wrappers
	// -----------------------------------------------------------------------
	const poolFile = join(root, "pools.json");
	process.env.PI_KEYGATE_CONFIG = poolFile;
	const ensureKeys = ensureProviderPool("fireworks", "keys");
	check("ensureProviderPool creates a missing config and keys pool", "updated" in ensureKeys && ensureKeys.updated === 1 && existsSync(poolFile), JSON.stringify(ensureKeys));
	check("ensureProviderPool creates mode 0600 config", (statSync(poolFile).mode & 0o777) === 0o600);
	const poolAfterEnsure = JSON.parse(readFileSync(poolFile, "utf8"));
	check(
		"the new keys pool has an empty keys array",
		same(poolAfterEnsure.providers, [{ name: "fireworks", keys: [] }]),
		JSON.stringify(poolAfterEnsure.providers),
	);
	check(
		"ensureProviderPool is idempotent",
		"updated" in ensureProviderPool("fireworks", "keys") && ensureProviderPool("Fireworks", "oauth").updated === 0,
	);
	check(
		"ensureProviderPool creates an accounts pool on demand",
		"updated" in ensureProviderPool("openai", "oauth") &&
			same(JSON.parse(readFileSync(poolFile, "utf8")).providers, [
				{ name: "fireworks", keys: [] },
				{ name: "openai", accounts: [] },
			]),
		readFileSync(poolFile, "utf8"),
	);
	check(
		"ensureProviderPool rejects an empty provider name",
		"error" in ensureProviderPool("", "keys"),
	);

	check(
		"writeBackPoolEntry adds a key without writing active into the config",
		"updated" in writeBackPoolEntry("fireworks", "add", { name: "k1", value: "sk-11111111" }) &&
			writeBackPoolEntry("fireworks", "add", { name: "k1", value: "sk-22222222" }).updated === 0,
	);
	const afterAdd = JSON.parse(readFileSync(poolFile, "utf8"));
	check(
		"the added key is persisted and no active field is written",
		afterAdd.providers[0].keys.length === 1 &&
			afterAdd.providers[0].keys[0].value === "sk-11111111" &&
			!("active" in afterAdd.providers[0]),
		JSON.stringify(afterAdd.providers[0]),
	);
	check(
		"writeBackPoolEntry updates and removes entries in place",
		"updated" in writeBackPoolEntry("fireworks", "update", { name: "k1", value: "sk-33333333" }) &&
			writeBackPoolEntry("fireworks", "update", { name: "k1", value: "sk-33333333" }).updated === 0 &&
			writeBackPoolEntry("fireworks", "remove", { name: "k1" }).updated === 1,
	);
	const afterRemove = JSON.parse(readFileSync(poolFile, "utf8"));
	check("the removed key is gone", afterRemove.providers[0].keys.length === 0);

	const credFile = join(root, "credentials.json");
	writeFileSync(
		credFile,
		JSON.stringify({
			providers: [
				{
					name: "cline",
					accounts: [
						{
							name: "a1",
							credential: { type: "oauth", access: "old", refresh: "r1", expires: 1, accountId: "keep" },
						},
					],
				},
			],
		}),
		"utf8",
	);
	process.env.PI_KEYGATE_CONFIG = credFile;
	const credOnDisk = { type: "oauth", access: "old", refresh: "r1", expires: 1, accountId: "keep" };
	const credSeen = new Map([["cline\u0000a1", credOnDisk]]);
	const credUpdate = writeBackCredentials(
		new Map([["cline\u0000a1", { type: "oauth", access: "new", refresh: "r1", expires: 2 }]]),
		{ expected: credSeen },
	);
	const credAfter = JSON.parse(readFileSync(credFile, "utf8"));
	check(
		"writeBackCredentials persists merged credentials and preserves extras",
		"updated" in credUpdate &&
			credUpdate.updated === 1 &&
			credAfter.providers[0].accounts[0].credential.access === "new" &&
			credAfter.providers[0].accounts[0].credential.expires === 2 &&
			credAfter.providers[0].accounts[0].credential.accountId === "keep",
		JSON.stringify({ credUpdate, credAfter }),
	);
	check(
		"an identical credential write is a no-op",
		"updated" in writeBackCredentials(new Map([["cline\u0000a1", { type: "oauth", access: "new", refresh: "r1", expires: 2 }]]), { expected: credSeen }) &&
			writeBackCredentials(new Map([["cline\u0000a1", { type: "oauth", access: "new", refresh: "r1", expires: 2 }]]), { expected: credSeen }).updated === 0,
	);

	const strategyFile = join(root, "strategy.json");
	writeFileSync(strategyFile, JSON.stringify({ providers: [{ name: "google", keys: [{ name: "k", value: "sk-aaaaaaaa" }] }] }), "utf8");
	process.env.PI_KEYGATE_CONFIG = strategyFile;
	check("writeBackStrategy sets a non-default strategy", writeBackStrategy("google", "round-robin").updated === 1 && JSON.parse(readFileSync(strategyFile, "utf8")).providers[0].strategy === "round-robin");
	check("writeBackStrategy removes failover", writeBackStrategy("google", "failover").updated === 1 && !("strategy" in JSON.parse(readFileSync(strategyFile, "utf8")).providers[0]));

	const triggersFile = join(root, "triggers.json");
	process.env.PI_KEYGATE_CONFIG = triggersFile;
	check(
		"writeBackTriggers auto-creates config and writes global triggers",
		"updated" in writeBackTriggers("global", { rateLimit: true }) &&
			JSON.parse(readFileSync(triggersFile, "utf8")).triggers.rateLimit === true,
	);
	check(
		"writeBackTriggers writes and deletes a provider override",
		"updated" in writeBackTriggers("google", "quota", false),
	);
	// google may not exist yet; ensure and retry.
	ensureProviderPool("google", "keys");
	check(
		"provider trigger override persists and can be removed back to inherit",
		"updated" in writeBackTriggers("google", "quota", false) &&
			JSON.parse(readFileSync(triggersFile, "utf8")).providers.find((p) => p.name === "google").triggers.quota === false &&
			"updated" in writeBackTriggers("google", { quota: undefined }) &&
			!("triggers" in JSON.parse(readFileSync(triggersFile, "utf8")).providers.find((p) => p.name === "google")),
	);
	check(
		"writeBackNotifications writes top-level notifications",
		"updated" in writeBackNotifications("quiet") && JSON.parse(readFileSync(triggersFile, "utf8")).notifications === "quiet",
	);
	check(
		"writeBackSettings writes and validates settings",
		"updated" in writeBackSettings({ maxRetries: 5, cooldownMs: 12_000, leases: false, notifications: "silent" }) &&
			same(
				{
					maxRetries: JSON.parse(readFileSync(triggersFile, "utf8")).maxRetries,
					cooldownMs: JSON.parse(readFileSync(triggersFile, "utf8")).cooldownMs,
					leases: JSON.parse(readFileSync(triggersFile, "utf8")).leases,
					notifications: JSON.parse(readFileSync(triggersFile, "utf8")).notifications,
				},
				{ maxRetries: 5, cooldownMs: 12_000, leases: false, notifications: "silent" },
			),
	);
	check(
		"writeBackSettings no-op does not rewrite",
		"updated" in writeBackSettings({ maxRetries: 5, leases: false }) &&
			writeBackSettings({ maxRetries: 5, leases: false }).updated === 0,
	);

	const bulkFile = join(root, "bulk.json");
	const bulkParsed = parseBulkKeys("sk-bulk1111\nsk-bulk2222\n", []);
	process.env.PI_KEYGATE_CONFIG = bulkFile;
	const bulkWrite = writeBackBulkKeys("deepseek", bulkParsed.added);
	check(
		"writeBackBulkKeys creates a keys pool on demand and appends keys",
		"updated" in bulkWrite &&
			bulkWrite.updated === 2 &&
			JSON.parse(readFileSync(bulkFile, "utf8")).providers[0].keys.length === 2,
		JSON.stringify({ bulkWrite, file: readFileSync(bulkFile, "utf8") }),
	);
	check(
		"writeBackBulkKeys skips existing values",
		"updated" in writeBackBulkKeys("deepseek", bulkParsed.added) &&
			writeBackBulkKeys("deepseek", bulkParsed.added).updated === 0,
	);

	// -----------------------------------------------------------------------
	// 4. Bulk key parser and .txt loader
	// -----------------------------------------------------------------------
	const parsed = parseBulkKeys(
		[
			"# comment line",
			"",
			"   ",
			"sk-12345678",
			"my-label=sk-abcdefgh",
			"sk-12345678",
			"existing-value=sk-existing1",
			"short=sk-123",
			"1234567",
			"12345678",
			"  spaced-label = sk-zzzzzzzz  ",
		].join("\r\n"),
		[{ name: "already", value: "sk-existing1" }],
	);
	check(
		"parseBulkKeys adds bare, labeled, and minimum-length keys only",
		parsed.added.length === 4,
		JSON.stringify(parsed.added),
	);
	check(
		"CRLF is stripped from parsed keys and labels",
		parsed.added.every((entry) => !entry.value.includes("\r") && !entry.name.includes("\r")),
		JSON.stringify(parsed.added),
	);
	check(
		"bare keys get sequential key-N names",
		parsed.added.filter((entry) => entry.value === "sk-12345678").length === 1 &&
			parsed.added.some((entry) => entry.name === "key-1" && entry.value === "sk-12345678") &&
			parsed.added.some((entry) => entry.name === "key-2" && entry.value === "12345678"),
		JSON.stringify(parsed.added),
	);
	check(
		"label=key labels are trimmed and used as names",
		parsed.added.some((entry) => entry.name === "my-label" && entry.value === "sk-abcdefgh") &&
			parsed.added.some((entry) => entry.name === "spaced-label" && entry.value === "sk-zzzzzzzz"),
		JSON.stringify(parsed.added),
	);
	check(
		"duplicates against existing and within the paste are skipped, not added",
		parsed.added.every((entry) => entry.value !== "sk-existing1") &&
			parsed.added.filter((entry) => entry.value === "sk-12345678").length === 1,
	);
	check("parseBulkKeys counts duplicates", parsed.duplicates.length === 2, JSON.stringify(parsed.duplicates));
	check("parseBulkKeys duplicates never expose raw keys", !JSON.stringify(parsed.duplicates).includes("sk-"), JSON.stringify(parsed.duplicates));
	check("parseBulkKeys counts short keys as invalid", parsed.invalid === 2, String(parsed.invalid));

	const autoNamed = parseBulkKeys("sk-aaaaaaaa\r\nsk-bbbbbbbb\r\n", []);
	check(
		"auto-generated names are key-1 and key-2",
		same(autoNamed.added, [
			{ name: "key-1", value: "sk-aaaaaaaa" },
			{ name: "key-2", value: "sk-bbbbbbbb" },
		]),
		JSON.stringify(autoNamed.added),
	);
	const existingName = parseBulkKeys("sk-cccccccc", [{ name: "key-1", value: "sk-other" }]);
	check(
		"auto-generated names skip names already in the pool",
		existingName.added.length === 1 && existingName.added[0].name === "key-2",
		JSON.stringify(existingName.added),
	);
	const commentOnly = parseBulkKeys("  # only a comment\r\n\r\n", []);
	check(
		"comment-only input yields nothing",
		commentOnly.added.length === 0 && commentOnly.duplicates.length === 0 && commentOnly.invalid === 0,
		JSON.stringify(commentOnly),
	);

	const bulkTxt = join(root, "keys.txt");
	writeFileSync(bulkTxt, "# header\r\nfile-label=sk-filekey1\r\n\r\nsk-barefile1\r\nsk-filekey1\r\n", "utf8");
	const fromFile = loadBulkKeysFromFile(bulkTxt, [{ name: "existing", value: "sk-existing1" }]);
	check(
		"loadBulkKeysFromFile parses a .txt file",
		!("error" in fromFile) &&
			fromFile.added.length === 2 &&
			fromFile.duplicates.length === 1 &&
			fromFile.added.some((entry) => entry.name === "file-label" && entry.value === "sk-filekey1"),
		JSON.stringify(fromFile),
	);
	const missingBulk = loadBulkKeysFromFile(join(root, "does-not-exist.txt"), []);
	check(
		"loadBulkKeysFromFile returns a sanitized error for a missing file",
		"error" in missingBulk && /cannot read/.test(missingBulk.error) && !missingBulk.error.includes("sk-"),
		JSON.stringify(missingBulk),
	);

	// #11 malformed empty-value assignments are rejected (never treated as bare keys).
	const malformed = parseBulkKeys("longlabel=\nlabel=   \n", []);
	check(
		"parseBulkKeys rejects empty-value label= assignments as invalid",
		malformed.added.length === 0 && malformed.invalid === 2,
		JSON.stringify(malformed),
	);

	// #11 writeBackBulkKeys reports skipped collisions authoritatively, including unresolved env entries.
	const collisionFile = join(root, "bulk-collisions.json");
	writeFileSync(
		collisionFile,
		JSON.stringify({
			providers: [
				{
					name: "envpool",
					keys: [
						{ name: "key-1", value: "$MISSING_BULK_KEY" },
						{ name: "taken", value: "sk-duplicate-1" },
					],
				},
			],
		}),
		"utf8",
	);
	process.env.PI_KEYGATE_CONFIG = collisionFile;
	const collisionWrite = writeBackBulkKeys("envpool", [
		{ name: "key-1", value: "sk-brand-new-1" },
		{ name: "fresh", value: "sk-duplicate-1" },
	]);
	check(
		"writeBackBulkKeys reports name and value collisions without saving them",
		"updated" in collisionWrite &&
			collisionWrite.updated === 0 &&
			same(collisionWrite.skipped, [
				{ name: "key-1", reason: "name" },
				{ name: "fresh", reason: "value" },
			]),
		JSON.stringify(collisionWrite),
	);
	const collisionAfter = JSON.parse(readFileSync(collisionFile, "utf8"));
	check(
		"writeBackBulkKeys leaves unresolved env-backed entries untouched",
		collisionAfter.providers[0].keys[0].value === "$MISSING_BULK_KEY" &&
			collisionAfter.providers[0].keys.length === 2,
		JSON.stringify(collisionAfter.providers[0].keys),
	);

	// #5 lock acquisition failure never performs an unlocked config write.
	const lockDir = join(lockAgentDir, "extensions", ".pi-keygate-leases");
	mkdirSync(lockDir, { recursive: true });
	const lockConfigFile = join(root, "locked-config.json");
	const lockSeed = JSON.stringify({ providers: [], notifications: "all" }, null, 2) + "\n";
	writeFileSync(lockConfigFile, lockSeed, "utf8");
	process.env.PI_KEYGATE_CONFIG = lockConfigFile;
	const heldLock = join(lockDir, "config.lock");
	writeFileSync(heldLock, `${process.pid}\n`, "utf8");
	const lockedResult = writeBackSettings({ notifications: "quiet" });
	check(
		"config write under a held lock returns a sanitized contention error",
		"error" in lockedResult && /locked/i.test(lockedResult.error) && !lockedResult.error.includes("sk-"),
		JSON.stringify(lockedResult),
	);
	check("config write under a held lock leaves the file byte-identical", readFileSync(lockConfigFile, "utf8") === lockSeed);
	rmSync(heldLock, { force: true });
	const afterUnlock = writeBackSettings({ notifications: "quiet" });
	check(
		"config write succeeds after the lock is released",
		"updated" in afterUnlock && afterUnlock.updated === 1 && JSON.parse(readFileSync(lockConfigFile, "utf8")).notifications === "quiet",
		JSON.stringify(afterUnlock),
	);


	// Wave 9 #4: age alone never makes a live owner's lock stale.
	for (const [kind, payload, recoverable] of [
		["live", `${process.pid}:wave9\n`, false],
		["dead", "99999999\n", true],
		["corrupt", "not-a-pid\n", true],
	]) {
		const file = join(root, `wave9-${kind}-lock.json`);
		const seed = JSON.stringify({ providers: [], notifications: "all" }, null, 2) + "\n";
		writeFileSync(file, seed, "utf8");
		process.env.PI_KEYGATE_CONFIG = file;
		writeFileSync(heldLock, payload, { mode: 0o600 });
		const old = new Date(Date.now() - 10_000);
		fs.utimesSync(heldLock, old, old);
		const result = writeBackSettings({ notifications: "quiet" });
		const lockAfter = existsSync(heldLock) ? readFileSync(heldLock, "utf8") : "missing";
		check(
			`config ${kind} owner with expired mtime is ${recoverable ? "recovered" : "refused without takeover"}`,
			recoverable
				? "updated" in result && result.updated === 1 && JSON.parse(readFileSync(file, "utf8")).notifications === "quiet" && lockAfter === "missing"
				: "error" in result && /locked/i.test(result.error) && readFileSync(file, "utf8") === seed && lockAfter === payload,
			JSON.stringify({ result, lockAfter, changed: readFileSync(file, "utf8") !== seed }),
		);
		rmSync(heldLock, { force: true });
	}
	// Wave 8 #7: a stale observation must never delete a replacement live lock.
	{
		const raceConfig = join(root, "stale-lock-race.json");
		const raceSeed = JSON.stringify({ providers: [], notifications: "all" }, null, 2) + "\n";
		writeFileSync(raceConfig, raceSeed, "utf8");
		process.env.PI_KEYGATE_CONFIG = raceConfig;
		writeFileSync(heldLock, "99999999\n", { mode: 0o600 });
		const old = new Date(Date.now() - 10_000);
		fs.utimesSync(heldLock, old, old);
		const originalStat = fs.statSync;
		const otherPid = process.ppid;
		let hooked = false;
		fs.statSync = (target, ...args) => {
			if (target === heldLock && !hooked) {
				hooked = true;
				const stale = originalStat(target, ...args);
				fs.rmSync(heldLock, { force: true });
				fs.writeFileSync(heldLock, `${otherPid}\n`, { mode: 0o600 });
				return stale;
			}
			return originalStat(target, ...args);
		};
		syncBuiltinESMExports();
		let raced;
		try {
			raced = writeBackSettings({ notifications: "quiet" });
		} finally {
			fs.statSync = originalStat;
			syncBuiltinESMExports();
		}
		check(
			"config stale-lock takeover preserves a newly acquired replacement lock",
			hooked && "error" in raced && /locked/i.test(raced.error) && readFileSync(raceConfig, "utf8") === raceSeed &&
				existsSync(heldLock) && readFileSync(heldLock, "utf8") === `${otherPid}\n` && !existsSync(`${heldLock}.reclaim`),
			JSON.stringify({ hooked, raced, lock: existsSync(heldLock) ? readFileSync(heldLock, "utf8") : "missing" }),
		);
		rmSync(heldLock, { force: true });
	}
	// #14 atomic writer uses a unique exclusive 0600 temp file and never reuses predictable paths.
	const tempConfig = join(root, "temp-hardening.json");
	writeFileSync(tempConfig, JSON.stringify({ providers: [], notifications: "all" }, null, 2) + "\n", { mode: 0o600 });
	process.env.PI_KEYGATE_CONFIG = tempConfig;
	const predictable = `${tempConfig}.${process.pid}.keygate.tmp`;
	writeFileSync(predictable, "PREDICTABLE JUNK", { mode: 0o644 });
	const hardened = updateConfigFile((parsed) => {
		parsed.notifications = "silent";
		return true;
	});
	check(
		"config atomic writer secures mode 0600 and does not reuse the predictable temp path",
		"updated" in hardened &&
			(statSync(tempConfig).mode & 0o777) === 0o600 &&
			readFileSync(predictable, "utf8") === "PREDICTABLE JUNK",
		JSON.stringify({ hardened, mode: (statSync(tempConfig).mode & 0o777).toString(8) }),
	);
	check(
		"config atomic writer leaves no random temp files behind",
		readdirSync(root).filter((name) => name.startsWith("temp-hardening.json.") && name.endsWith(".keygate.tmp")).length === 1,
	);
	rmSync(predictable, { force: true });

	// Wave 8 #9: exclusive creation refuses a colliding symlink and retries safely.
	{
		const exclusiveConfig = join(root, "exclusive-config.json");
		const victim = join(root, "exclusive-victim.txt");
		writeFileSync(exclusiveConfig, JSON.stringify({ providers: [], notifications: "all" }, null, 2) + "\n", { mode: 0o600 });
		writeFileSync(victim, "VICTIM-DO-NOT-TOUCH", { mode: 0o644 });
		process.env.PI_KEYGATE_CONFIG = exclusiveConfig;
		const originalOpen = fs.openSync;
		const originalWrite = fs.writeFileSync;
		let collided;
		const injectCollision = (target) => {
			if (collided === undefined && typeof target === "string" && target.startsWith(`${exclusiveConfig}.${process.pid}.`) && target.endsWith(".keygate.tmp")) {
				collided = target;
				fs.symlinkSync(victim, target);
			}
		};
		fs.openSync = (target, ...args) => { injectCollision(target); return originalOpen(target, ...args); };
		fs.writeFileSync = (target, ...args) => { injectCollision(target); return originalWrite(target, ...args); };
		syncBuiltinESMExports();
		let result;
		try {
			result = updateConfigFile((parsed) => { parsed.notifications = "silent"; return true; });
		} finally {
			fs.openSync = originalOpen;
			fs.writeFileSync = originalWrite;
			syncBuiltinESMExports();
		}
		check(
			"config temp collision is exclusive, randomized, and never follows a symlink",
			collided !== undefined && /\.[0-9a-f]{12}\.keygate\.tmp$/.test(collided) && "updated" in result &&
				JSON.parse(readFileSync(exclusiveConfig, "utf8")).notifications === "silent" &&
				existsSync(collided) && fs.lstatSync(collided).isSymbolicLink() && readFileSync(victim, "utf8") === "VICTIM-DO-NOT-TOUCH" &&
				readdirSync(root).filter((name) => name.startsWith("exclusive-config.json.") && name.endsWith(".keygate.tmp")).length === 1,
			JSON.stringify({ collided, result, victim: readFileSync(victim, "utf8") }),
		);
		if (collided) rmSync(collided, { force: true });
	}

	// Wave 8 #9: a partial write is tracked and cleaned even when writeFileSync throws.
	{
		const partialConfig = join(root, "partial-config.json");
		const partialSeed = JSON.stringify({ providers: [], notifications: "all" }, null, 2) + "\n";
		writeFileSync(partialConfig, partialSeed, { mode: 0o600 });
		process.env.PI_KEYGATE_CONFIG = partialConfig;
		const originalWrite = fs.writeFileSync;
		let injected = false;
		fs.writeFileSync = (target, ...args) => {
			const isTemp = typeof target === "number" || (typeof target === "string" && target.startsWith(`${partialConfig}.${process.pid}.`) && target.endsWith(".keygate.tmp"));
			if (!injected && isTemp) {
				injected = true;
				originalWrite(target, "{\"partial\":", { encoding: "utf-8" });
				throw Object.assign(new Error("simulated ENOSPC"), { code: "ENOSPC" });
			}
			return originalWrite(target, ...args);
		};
		syncBuiltinESMExports();
		let result;
		try {
			result = updateConfigFile((parsed) => { parsed.notifications = "silent"; return true; });
		} finally {
			fs.writeFileSync = originalWrite;
			syncBuiltinESMExports();
		}
		const leftovers = readdirSync(root).filter((name) => name.startsWith("partial-config.json.") && name.endsWith(".keygate.tmp"));
		check(
			"config partial-write failure removes the owned temp and preserves the original",
			injected && "error" in result && /ENOSPC/.test(result.error) && readFileSync(partialConfig, "utf8") === partialSeed && leftovers.length === 0,
			JSON.stringify({ injected, result, leftovers }),
		);
	}

	// -----------------------------------------------------------------------
	// H1: account ownership across the persistence boundary
	// -----------------------------------------------------------------------
	{
		const h1File = join(root, "h1-ownership.json");
		const alice = { type: "oauth", access: "alice-access", refresh: "alice-refresh", expires: 100, accountId: "alice" };
		const bob = { type: "oauth", access: "bob-access", refresh: "bob-refresh", expires: 100, accountId: "bob" };
		const aliceRefreshed = { ...alice, access: "alice-access-2", refresh: "alice-refresh-2", expires: 200 };
		const bobRefreshed = { ...bob, access: "bob-access-2", refresh: "bob-refresh-2", expires: 200 };
		const seed = (credentials) => ({
			providers: [{ name: "openai", accounts: credentials.map((credential, index) => ({ name: "work", credential, slot: index })) }],
		});
		const write = (value) => writeFileSync(h1File, JSON.stringify(value, null, 2) + "\n", "utf8");
		const read = () => JSON.parse(readFileSync(h1File, "utf8"));
		const key = "openai\u0000work";
		const expected = new Map([[key, alice]]);
		process.env.PI_KEYGATE_CONFIG = h1File;

		write(seed([alice]));
		const normal = writeBackCredentials(new Map([[key, aliceRefreshed]]), { expected });
		check(
			"H1: a refresh is written when disk still holds the credential the caller saw",
			"updated" in normal && normal.updated === 1 && read().providers[0].accounts[0].credential.access === "alice-access-2",
			JSON.stringify({ normal, disk: read().providers[0].accounts[0].credential }),
		);

		write(seed([bob]));
		const replaced = writeBackCredentials(new Map([[key, aliceRefreshed]]), { expected });
		check(
			"H1: an entry another writer replaced with a different account is never overwritten",
			"conflict" in replaced && replaced.conflict === true && read().providers[0].accounts[0].credential.access === "bob-access",
			JSON.stringify({ replaced, disk: read().providers[0].accounts[0].credential }),
		);
		check(
			"H1: the refusal names the entry, never a credential value",
			"conflict" in replaced && /work/.test(replaced.error) && !/alice|bob|access|refresh/.test(replaced.error),
			"conflict" in replaced ? replaced.error : JSON.stringify(replaced),
		);

		// Same account, another session already wrote its newer credential.
		write(seed([bobRefreshed]));
		const concurrent = writeBackCredentials(new Map([[key, bobRefreshed]]), { expected: new Map([[key, bob]]) });
		check(
			"H1: the same account updated by another session is accepted (and is a no-op when already current)",
			"updated" in concurrent && read().providers[0].accounts[0].credential.access === "bob-access-2",
			JSON.stringify({ concurrent, disk: read().providers[0].accounts[0].credential }),
		);

		// Opaque credentials: a changed disk copy cannot be proven to be the same account.
		const opaqueA = { type: "oauth", access: "opaque-a", refresh: "opaque-r-a", expires: 100 };
		const opaqueB = { type: "oauth", access: "opaque-b", refresh: "opaque-r-b", expires: 100 };
		write(seed([opaqueB]));
		const opaque = writeBackCredentials(new Map([[key, { ...opaqueA, expires: 200 }]]), { expected: new Map([[key, opaqueA]]) });
		check(
			"H1: an opaque credential that changed on disk is refused as ambiguous",
			"conflict" in opaque && read().providers[0].accounts[0].credential.access === "opaque-b",
			JSON.stringify({ opaque, disk: read().providers[0].accounts[0].credential }),
		);

		// Two entries with the same name on disk: which one is "work" is undecidable.
		write(seed([alice, bob]));
		const before = readFileSync(h1File, "utf8");
		const ambiguous = writeBackCredentials(new Map([[key, aliceRefreshed]]), { expected });
		check(
			"H1: a duplicate entry name on disk refuses the write instead of updating every match",
			"conflict" in ambiguous && readFileSync(h1File, "utf8") === before,
			JSON.stringify({ ambiguous, changed: readFileSync(h1File, "utf8") !== before }),
		);

		// A credential that is no longer an OAuth login is not something keygate may replace.
		write(seed([{ type: "api_key", key: "sk-stored-key" }]));
		const foreign = writeBackCredentials(new Map([[key, aliceRefreshed]]), { expected });
		check(
			"H1: an entry that is no longer an OAuth login is a conflict",
			"conflict" in foreign && read().providers[0].accounts[0].credential.type === "api_key",
			JSON.stringify({ foreign, disk: read().providers[0].accounts[0].credential }),
		);

		// Explicit per-entry update (used by /keygate add and account capture) verifies the same way.
		write(seed([bob]));
		const poolConflict = writeBackPoolEntry("openai", "update", { name: "work", credential: aliceRefreshed, expected: alice });
		check(
			"H1: an explicit entry update refuses to replace a different account than the one it saw",
			"error" in poolConflict && read().providers[0].accounts[0].credential.access === "bob-access",
			JSON.stringify({ poolConflict, disk: read().providers[0].accounts[0].credential }),
		);
		write(seed([alice]));
		const poolOk = writeBackPoolEntry("openai", "update", { name: "work", credential: aliceRefreshed, expected: alice });
		check(
			"H1: an explicit entry update replaces the account it saw",
			"updated" in poolOk && poolOk.updated === 1 && read().providers[0].accounts[0].credential.access === "alice-access-2",
			JSON.stringify({ poolOk, disk: read().providers[0].accounts[0].credential }),
		);

		// Normalization: a duplicate entry name can never make one slot ambiguous.
		write({
			providers: [
				{
					name: "openai",
					accounts: [
						{ name: "work", credential: alice },
						{ name: "work", credential: bob },
						{ name: "home", credential: alice },
					],
				},
				{ name: "fireworks", keys: [{ name: "k", value: "sk-aaaaaaaa" }, { name: "k", value: "sk-bbbbbbbb" }] },
			],
		});
		const deduped = loadConfig();
		const openai = deduped.providers.find((pool) => pool.name === "openai");
		const fireworks = deduped.providers.find((pool) => pool.name === "fireworks");
		check(
			"H1: duplicate entry names are rejected during normalization, keeping the first",
			openai?.accounts?.length === 2 &&
				openai.accounts[0].credential?.accountId === "alice" &&
				openai.accounts[1].name === "home" &&
				fireworks?.keys?.length === 1 &&
				fireworks.keys[0].value === "sk-aaaaaaaa",
			JSON.stringify(deduped.providers),
		);
		check(
			"H1: a rejected duplicate entry is reported, not dropped silently",
			(deduped.warnings ?? []).some((warning) => /duplicate account name "work"/.test(warning)) &&
				(deduped.warnings ?? []).some((warning) => /duplicate key name "k"/.test(warning)),
			JSON.stringify(deduped.warnings),
		);
	}

	// -----------------------------------------------------------------------
	// H7: an authentication mode keygate does not understand never becomes a credential
	// -----------------------------------------------------------------------
	{
		const h7File = join(root, "h7-authfrom.json");
		const secret = "OpaquePooledSecretValue123456";
		const write = (authFrom, from = "endpoint") =>
			writeFileSync(
				h7File,
				JSON.stringify({
					providers: [
						{
							name: "monitoring",
							keys: [{ name: "pooled", value: secret }],
							quota: {
								from,
								...(from === "endpoint" ? {} : { headers: { used: "x-used" } }),
								endpoint: { url: "https://usage.example/v1", authFrom },
								quotas: [{ id: "used", primary: true, usedPct: "used_pct" }],
							},
						},
					],
				}),
				"utf8",
			);
		process.env.PI_KEYGATE_CONFIG = h7File;

		write("NONE");
		const invalid = loadConfig();
		check(
			"H7: an invalid authFrom drops the endpoint instead of defaulting to the pooled credential",
			invalid.providers[0]?.quota === undefined &&
				(invalid.warnings ?? []).some((warning) => /authFrom/.test(warning)),
			JSON.stringify({ quota: invalid.providers[0]?.quota, warnings: invalid.warnings }),
		);
		check(
			"H7: the refusal quotes no config value",
			!JSON.stringify(invalid.warnings ?? []).includes(secret) && !JSON.stringify(invalid.warnings ?? []).includes("NONE"),
			JSON.stringify(invalid.warnings),
		);

		write("NONE", ["headers", "endpoint"]);
		const withHeaders = loadConfig();
		const kept = withHeaders.providers[0]?.quota;
		check(
			"H7: a pool that also reads headers keeps the headers source and loses only the endpoint",
			kept !== undefined && kept.endpoint === undefined && kept.from.includes("headers") && !kept.from.includes("endpoint"),
			JSON.stringify(kept),
		);

		write("none");
		const valid = loadConfig();
		check(
			"H7: a valid authFrom is unchanged",
			valid.providers[0]?.quota?.endpoint?.authFrom === "none" && (valid.warnings ?? []).length === 0,
			JSON.stringify(valid.providers[0]?.quota?.endpoint),
		);
	}

	// -----------------------------------------------------------------------
	// L3: raw-key mode — a key containing '=' is never split, rejected or shown as a label
	// -----------------------------------------------------------------------
	{
		const padded = "QUJDREVGR0hJSktMTU5PUA==";
		const internal = "ab=cd=ef=gh"; // 11 chars
		const labeled = parseBulkKeys("prod=sk-1234567890\n", []);
		check(
			"L3: labeled mode still reads label=key",
			labeled.added.length === 1 && labeled.added[0].name === "prod" && labeled.added[0].value === "sk-1234567890",
			JSON.stringify(labeled),
		);
		const raw = parseBulkKeys(`${padded}\n${internal}\nshort\n${padded}\n`, [{ name: "existing", value: "sk-existing-1" }], {
			raw: true,
		});
		check(
			"L3: raw mode keeps every line whole — padding and internal '=' included",
			raw.added.length === 2 &&
				raw.added[0].value === padded &&
				raw.added[1].value === internal &&
				raw.invalid === 1 &&
				raw.duplicates.length === 1,
			JSON.stringify(raw),
		);
		check(
			"L3: raw mode never turns part of a key into a label",
			raw.added.every((key) => /^key-\d+$/.test(key.name)) && raw.duplicates[0] === "••••UA==",
			JSON.stringify({ names: raw.added.map((key) => key.name), duplicates: raw.duplicates }),
		);
		const stillLabeled = parseBulkKeys(`${padded}\n${internal}\n`, []);
		check(
			"L3: labeled mode refuses a padded key rather than splitting it (use raw mode)",
			stillLabeled.added.length === 1 && stillLabeled.added[0].name === "ab" && stillLabeled.invalid === 1,
			JSON.stringify(stillLabeled),
		);

		const rawFile = join(root, "raw-keys.txt");
		writeFileSync(rawFile, `${padded}\n`, "utf8");
		const fromFile = loadBulkKeysFromFile(rawFile, [], { raw: true });
		check(
			"L3: a .txt import can be raw too",
			"added" in fromFile && fromFile.added.length === 1 && fromFile.added[0].value === padded,
			JSON.stringify(fromFile),
		);
	}

	// -----------------------------------------------------------------------
	// L4: a credential value never reaches a warning
	// -----------------------------------------------------------------------
	{
		const secret = "OpaqueTypeValue-SECRET-9f3a2b";
		const result = validateCredential({ type: secret, access: "a", refresh: "r", expires: 1 });
		check(
			"L4: a wrong-type credential error names the expected type, not the value",
			"error" in result && !result.error.includes(secret) && /"oauth"/.test(result.error),
			JSON.stringify(result),
		);
		const l4File = join(root, "l4-credential.json");
		writeFileSync(
			l4File,
			JSON.stringify({
				providers: [
					{
						name: "openai",
						accounts: [
							{ name: "a", credential: { type: secret, access: "x", refresh: "y", expires: 1 } },
							{ name: "b", credential: { type: "oauth", access: "ok", refresh: "r", expires: 1 } },
						],
					},
				],
			}),
			"utf8",
		);
		process.env.PI_KEYGATE_CONFIG = l4File;
		const loaded = loadConfig();
		check(
			"L4: load warnings never echo a credential value",
			!JSON.stringify(loaded.warnings ?? []).includes(secret) &&
				(loaded.warnings ?? []).some((warning) => /account "a"/.test(warning)) &&
				loaded.providers[0]?.accounts?.length === 1,
			JSON.stringify({ warnings: loaded.warnings, accounts: loaded.providers[0]?.accounts?.map((account) => account.name) }),
		);
	}

	// -----------------------------------------------------------------------
	// L1: the legacy rotateOnQuota never outlives an explicit edit of the modern trigger
	// -----------------------------------------------------------------------
	{
		const file = join(root, "l1-triggers.json");
		const write = (extra) =>
			writeFileSync(
				file,
				JSON.stringify({ providers: [{ name: "p", keys: [{ name: "k", value: "sk-l1-key-0001" }], ...extra }], triggers: { quota: true } }, null, 2),
			);
		const pool = () => JSON.parse(readFileSync(file, "utf8")).providers[0];
		const effective = () => {
			const config = loadConfig();
			return resolveTriggers(config.triggers, config.providers[0]?.triggers).quota;
		};
		process.env.PI_KEYGATE_CONFIG = file;

		write({ rotateOnQuota: false });
		check("L1: a legacy rotateOnQuota:false still applies until it is edited", effective() === false);

		const other = writeBackTriggers("p", "rateLimit", true);
		check("L1: editing another trigger leaves the legacy flag alone", other.updated === 1 && pool().rotateOnQuota === false, JSON.stringify(pool()));

		const inherit = writeBackTriggers("p", "quota", undefined);
		check(
			"L1: choosing quota inherit removes the legacy property, so the choice persists",
			inherit.updated === 1 && pool().rotateOnQuota === undefined && pool().triggers?.quota === undefined && effective() === true,
			JSON.stringify(pool()),
		);

		write({ rotateOnQuota: true });
		const off = writeBackTriggers("p", "quota", false);
		check(
			"L1: setting the modern trigger removes the legacy property too",
			off.updated === 1 && pool().rotateOnQuota === undefined && pool().triggers?.quota === false && effective() === false,
			JSON.stringify(pool()),
		);

		write({ rotateOnQuota: false, triggers: { quota: true } });
		const both = loadConfig();
		check(
			"L1: a legacy flag beside a modern one is ignored, and says so",
			both.providers[0]?.triggers?.quota === true && (both.warnings ?? []).some((warning) => /rotateOnQuota/.test(warning)),
			JSON.stringify({ triggers: both.providers[0]?.triggers, warnings: both.warnings }),
		);
	}

	// -----------------------------------------------------------------------
	// L2: environment expansion tracks what stayed unresolved, it never rescans the result
	// -----------------------------------------------------------------------
	{
		const file = join(root, "l2-env.json");
		const previous = process.env.KG_L2_SECRET;
		process.env.KG_L2_SECRET = "se-cret$word-value";
		try {
			writeFileSync(
				file,
				JSON.stringify({
					providers: [
						{
							name: "p",
							keys: [
								{ name: "plain", value: "sk-plain-000000" },
								{ name: "escaped", value: "prefix$$word" },
								{ name: "from-env", value: "$KG_L2_SECRET" },
								{ name: "braced", value: "${KG_L2_SECRET}" },
								{ name: "missing", value: "$KG_L2_UNSET" },
							],
						},
					],
				}),
				"utf8",
			);
			process.env.PI_KEYGATE_CONFIG = file;
			const loaded = loadConfig();
			const keys = Object.fromEntries((loaded.providers[0]?.keys ?? []).map((key) => [key.name, key.value]));
			check("L2: an escaped $$ stays literal and its key survives", keys.escaped === "prefix$word", JSON.stringify(keys));
			check(
				"L2: a resolved variable whose value contains $word is kept whole",
				keys["from-env"] === "se-cret$word-value" && keys.braced === "se-cret$word-value",
				JSON.stringify(keys),
			);
			check("L2: an unset variable still drops the key", keys.missing === undefined, JSON.stringify(keys));

			process.env.KG_L2_JSON = '{"type":"oauth","access":"a$word","refresh":"r","expires":1}';
			const parsed = parseAccountCredential("$KG_L2_JSON");
			const escaped = parseAccountCredential('{"type":"oauth","access":"a$$b","refresh":"r","expires":1}');
			const unset = parseAccountCredential("$KG_L2_NOT_SET");
			check(
				"L2: a credential held in a variable whose value contains $ is accepted whole",
				"credential" in parsed && parsed.credential.access === "a$word",
				JSON.stringify(parsed),
			);
			check(
				"L2: an escaped $$ inside inline credential JSON stays literal",
				"credential" in escaped && escaped.credential.access === "a$b",
				JSON.stringify(escaped),
			);
			check("L2: an unset variable is still refused", "error" in unset && /environment variable/.test(unset.error), JSON.stringify(unset));
			delete process.env.KG_L2_JSON;
		} finally {
			if (previous === undefined) delete process.env.KG_L2_SECRET;
			else process.env.KG_L2_SECRET = previous;
		}
	}

	// -----------------------------------------------------------------------
	// L6: top-level numeric settings are non-negative integers; schema and packaging match
	// -----------------------------------------------------------------------
	{
		const file = join(root, "l6-settings.json");
		writeFileSync(file, JSON.stringify({ providers: [], maxRetries: -1, cooldownMs: 1.5, overloadedCooldownMs: "60000" }), "utf8");
		process.env.PI_KEYGATE_CONFIG = file;
		const loaded = loadConfig();
		const warnings = loaded.warnings ?? [];
		check(
			"L6: negative, fractional and non-numeric settings fall back with a warning each",
			loaded.maxRetries === 3 &&
				loaded.cooldownMs === 60_000 &&
				loaded.overloadedCooldownMs === 30_000 &&
				["maxRetries", "cooldownMs", "overloadedCooldownMs"].every((key) => warnings.some((warning) => warning.includes(`"${key}"`))),
			JSON.stringify({ values: [loaded.maxRetries, loaded.cooldownMs, loaded.overloadedCooldownMs], warnings }),
		);
		const refused = writeBackSettings({ maxRetries: -1, cooldownMs: 2.5, overloadedCooldownMs: 1_000, notifications: "quiet" });
		const after = JSON.parse(readFileSync(file, "utf8"));
		check(
			"L6: write-back refuses negative and fractional settings and keeps the valid ones",
			refused.updated === 1 &&
				after.maxRetries === -1 &&
				after.cooldownMs === 1.5 &&
				after.overloadedCooldownMs === 1_000 &&
				after.notifications === "quiet",
			JSON.stringify(after),
		);
		const accepted = writeBackSettings({ maxRetries: 0, cooldownMs: 90_000 });
		const good = JSON.parse(readFileSync(file, "utf8"));
		check(
			"L6: zero and whole numbers are accepted",
			accepted.updated === 1 && good.maxRetries === 0 && good.cooldownMs === 90_000,
			JSON.stringify(good),
		);

		const schema = JSON.parse(readFileSync(new URL("../schema.json", import.meta.url), "utf8"));
		const defs = schema.$defs;
		check(
			"L6: the schema caps endpoint timeoutMs at the runtime cap",
			defs.quotaEndpointConfig.properties.timeoutMs.maximum === 60_000,
			JSON.stringify(defs.quotaEndpointConfig.properties.timeoutMs),
		);
		check(
			"L6: the schema requires a quota bucket to name a metric",
			same((defs.quotaBucketConfig.anyOf ?? []).map((rule) => rule.required), [["used"], ["limit"], ["remaining"], ["usedPct"]]),
			JSON.stringify(defs.quotaBucketConfig.anyOf),
		);
		check(
			"L6: the schema says an inline JSON-string credential is read once and never rewritten",
			/read once/i.test(defs.accountCredential.description ?? "") &&
				/never rewritten/i.test(defs.accountCredential.description ?? ""),
			defs.accountCredential.description,
		);

		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		const suites = readdirSync(new URL("../test", import.meta.url))
			.filter((name) => /^unit-.*\.mjs$/.test(name))
			.sort();
		check(
			"L6: npm run test:unit runs every unit suite",
			suites.length === 11 && suites.every((name) => pkg.scripts["test:unit"].includes(`test/${name}`)),
			`${suites.length} suites: ${pkg.scripts["test:unit"]}`,
		);
		check(
			"L6: the peer range names the Pi versions the README claims, instead of every version",
			/1\.0\.0/.test(pkg.peerDependencies["@earendil-works/pi-coding-agent"]) &&
				pkg.peerDependencies["@earendil-works/pi-coding-agent"] !== "*",
			pkg.peerDependencies["@earendil-works/pi-coding-agent"],
		);
	}

	// ---------------------------------------------------------------------------
	// useStoredLoginFirst: ON by default, per-provider override, keys pools only
	// ---------------------------------------------------------------------------
	{
		const configMod = await import("../src/config.ts");
		const resolveStoredLoginFirst = configMod.resolveStoredLoginFirst;
		const file = join(root, "login-first.json");
		const keysPool = (extra = {}) => ({
			name: "fireworks",
			keys: [{ name: "A", value: "opaque-pool-key-aaaa" }],
			...extra,
		});
		const accountsPool = (extra = {}) => ({
			name: "openai",
			accounts: [{ name: "a1", credential: { type: "oauth", access: "a", refresh: "r", expires: 1 } }],
			...extra,
		});
		const write = (config) => {
			writeFileSync(file, JSON.stringify(config), "utf8");
			process.env.PI_KEYGATE_CONFIG = file;
		};

		write({ providers: [keysPool(), accountsPool()] });
		const defaults = loadConfig();
		check(
			"login-first: a keys pool defaults to ON when nothing is configured",
			typeof resolveStoredLoginFirst === "function" &&
				defaults.useStoredLoginFirst === true &&
				resolveStoredLoginFirst(defaults, defaults.providers[0]) === true,
			JSON.stringify({ global: defaults.useStoredLoginFirst, pool: defaults.providers[0] }),
		);
		check(
			"login-first: an accounts pool never spends pi's /login key",
			typeof resolveStoredLoginFirst === "function" && resolveStoredLoginFirst(defaults, defaults.providers[1]) === false,
			JSON.stringify(defaults.providers[1]),
		);

		write({
			useStoredLoginFirst: false,
			providers: [
				keysPool(),
				{ ...keysPool(), name: "neuralwatt", useStoredLoginFirst: true },
				accountsPool({ useStoredLoginFirst: true }),
			],
		});
		const mixed = loadConfig();
		check(
			"login-first: a per-provider override wins over the global default",
			typeof resolveStoredLoginFirst === "function" &&
				mixed.useStoredLoginFirst === false &&
				resolveStoredLoginFirst(mixed, mixed.providers[0]) === false &&
				resolveStoredLoginFirst(mixed, mixed.providers[1]) === true,
			JSON.stringify({ global: mixed.useStoredLoginFirst, pools: mixed.providers }),
		);
		check(
			"login-first: an accounts pool that sets it is told, and the property is not kept",
			mixed.providers[2].useStoredLoginFirst === undefined &&
				(mixed.warnings ?? []).some((warning) => warning.includes('"openai"') && warning.includes('"useStoredLoginFirst"')),
			JSON.stringify({ pool: mixed.providers[2], warnings: mixed.warnings }),
		);

		write({ useStoredLoginFirst: "yes", providers: [keysPool({ useStoredLoginFirst: 1 })] });
		const invalid = loadConfig();
		const invalidWarnings = invalid.warnings ?? [];
		check(
			"login-first: non-boolean values are ignored with a warning each",
			invalid.useStoredLoginFirst === true &&
				invalid.providers[0].useStoredLoginFirst === undefined &&
				invalidWarnings.some((warning) => warning.includes('"useStoredLoginFirst"') && !warning.startsWith('"fireworks"')) &&
				invalidWarnings.some((warning) => warning.startsWith('"fireworks"') && warning.includes('"useStoredLoginFirst"')),
			JSON.stringify({ global: invalid.useStoredLoginFirst, pool: invalid.providers[0], warnings: invalidWarnings }),
		);

		write({ providers: [keysPool({ keys: [{ name: "__stored_login__", value: "opaque-pool-key-aaaa" }] })] });
		const reserved = loadConfig();
		check(
			"login-first: a pool entry named __stored_login__ keeps the /login key out of that pool",
			typeof resolveStoredLoginFirst === "function" &&
				resolveStoredLoginFirst(reserved, reserved.providers[0]) === false &&
				(reserved.warnings ?? []).some((warning) => warning.includes("__stored_login__")),
			JSON.stringify({ warnings: reserved.warnings }),
		);

		write({ providers: [keysPool()] });
		const off = writeBackSettings({ useStoredLoginFirst: false });
		const offFile = JSON.parse(readFileSync(file, "utf8"));
		const refused = writeBackSettings({ useStoredLoginFirst: "yes" });
		const refusedFile = JSON.parse(readFileSync(file, "utf8"));
		check(
			"login-first: the global toggle is written by writeBackSettings and only as a boolean",
			off.updated === 1 &&
				offFile.useStoredLoginFirst === false &&
				refused.updated === 0 &&
				refusedFile.useStoredLoginFirst === false,
			JSON.stringify({ off, refused, offFile, refusedFile }),
		);

		const schema = JSON.parse(readFileSync(new URL("../schema.json", import.meta.url), "utf8"));
		const branches = schema.$defs.provider.oneOf;
		check(
			"login-first: the schema documents the toggle globally and forbids it on accounts pools",
			schema.properties.useStoredLoginFirst?.type === "boolean" &&
				schema.$defs.provider.properties.useStoredLoginFirst?.type === "boolean" &&
				branches[0].properties.useStoredLoginFirst === undefined &&
				branches[1].properties.useStoredLoginFirst === false,
			JSON.stringify({
				top: schema.properties.useStoredLoginFirst,
				provider: schema.$defs.provider.properties.useStoredLoginFirst,
				branches,
			}),
		);
	}
} finally {
	if (previousConfig === undefined) delete process.env.PI_KEYGATE_CONFIG;
	else process.env.PI_KEYGATE_CONFIG = previousConfig;
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} config checks pass`);
process.exit(failures === 0 ? 0 : 1);
