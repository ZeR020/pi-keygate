#!/usr/bin/env node
// unit-config.mjs — config defaults, atomic writer, triggers/leases, bulk key parser.

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
	DEFAULT_TRIGGERS,
	configPath,
	leaseDir,
	loadConfig,
	parseAccountCredential,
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
} = await import("../config.ts");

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
const previousLegacyConfig = process.env.PI_KEYROUTER_CONFIG;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const root = mkdtempSync(join(tmpdir(), "kg-unit-config-"));
const agentDir = join(root, "agent");
const lockAgentDir = join(root, "lock-agent");

try {
	delete process.env.PI_KEYROUTER_CONFIG;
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
	check("top-level leases: false applies as the default to pools", inherits?.leases === false && loaded.leases === false);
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
	check("provider leases inherits top-level true when absent", invalidTriggers.providers[0]?.leases === true);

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
	const credUpdate = writeBackCredentials(
		new Map([["cline\u0000a1", { type: "oauth", access: "new", refresh: "r1", expires: 2 }]]),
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
		"updated" in writeBackCredentials(new Map([["cline\u0000a1", { type: "oauth", access: "new", refresh: "r1", expires: 2 }]])) &&
			writeBackCredentials(new Map([["cline\u0000a1", { type: "oauth", access: "new", refresh: "r1", expires: 2 }]])).updated === 0,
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
} finally {
	if (previousConfig === undefined) delete process.env.PI_KEYGATE_CONFIG;
	else process.env.PI_KEYGATE_CONFIG = previousConfig;
	if (previousLegacyConfig === undefined) delete process.env.PI_KEYROUTER_CONFIG;
	else process.env.PI_KEYROUTER_CONFIG = previousLegacyConfig;
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} config checks pass`);
process.exit(failures === 0 ? 0 : 1);
