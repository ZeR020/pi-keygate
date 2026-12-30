#!/usr/bin/env node
// =============================================================================
// unit-oauth.mjs — OAuth credential, config, schema, and notification tests
// =============================================================================
//
// Pure unit coverage for the OAuth-pool guard rails plus the JSON Schema and
// notification policy. No pi process, no server, no network, and no real
// credentials are touched. TypeScript sources load through Node type-stripping.
//
//   node test/unit-oauth.mjs

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
	credentialStore,
	isOAuthCredential,
	installCredential,
	captureCredential,
	readCredential,
	clearOverlay,
	hasStoredOAuthLogin,
} = await import("../src/oauth.ts");
const {
	parseAccountCredential,
	validateCredential,
	loadConfig,
	expandEnv,
	configPath,
	writeBackCredentials,
	resolveTriggers,
	DEFAULT_TRIGGERS,
} = await import("../src/config.ts");
const {
	notifyRotation,
	notifyOverloaded,
	notifyExhausted,
	notifyOAuthUnsupported,
	notifyAdvance,
	rotationIsNotifiable,
	isRoutineNotifiable,
	advanceDetail,
	maskKey,
} = await import("../src/notification.ts");
const { createKeyGateController } = await import("../src/index.ts");

let checks = 0;
let failures = 0;
const check = (label, condition, detail) => {
	checks += 1;
	const pass = Boolean(condition);
	if (!pass) failures += 1;
	console.log(`${pass ? "PASS" : "FAIL"}  ${label}${detail === undefined || pass ? "" : `  (${detail})`}`);
};
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const table = (prefix, rows) => {
	for (const [label, actual, expected] of rows) {
		check(`${prefix}: ${label}`, deepEqual(actual, expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
	}
};

const FAR_FUTURE = Date.now() + 24 * 60 * 60 * 1000;
const OPENAI_SCOPES = [
	"openid",
	"profile",
	"email",
	"offline_access",
	"resource.invoke",
	"chatgpt.tokens.use.direct",
];
// The exact credential shape Pi stores for "Sign in with ChatGPT" on `openai`.
const OPENAI_CRED = {
	type: "oauth",
	access: "access-x",
	refresh: "refresh-x",
	expires: FAR_FUTURE,
	clientId: "issued-client-id",
	scopes: OPENAI_SCOPES,
};
const VALID = OPENAI_CRED;

const CONFIG_SCHEMA_URL = "https://raw.githubusercontent.com/ZeR020/pi-keygate/refs/heads/main/schema.json";
const CONFIG_SCHEMA = JSON.parse(readFileSync(new URL("../schema.json", import.meta.url), "utf8"));

// ---------------------------------------------------------------------------
// 1. JSON Schema
// ---------------------------------------------------------------------------
table("schema", [
	["Draft 2020-12", CONFIG_SCHEMA.$schema, "https://json-schema.org/draft/2020-12/schema"],
	["$id is the canonical ZeR020/pi-keygate raw URL", CONFIG_SCHEMA.$id, CONFIG_SCHEMA_URL],
	["provider requires name", CONFIG_SCHEMA.$defs?.provider?.required, ["name"]],
	[
		"covers both pool kinds and both credential forms",
		Boolean(
			CONFIG_SCHEMA.$defs?.provider?.oneOf?.length === 2 &&
				CONFIG_SCHEMA.$defs?.apiKeyEntry &&
				CONFIG_SCHEMA.$defs?.accountEntry &&
				CONFIG_SCHEMA.$defs?.oauthCredential,
		),
		true,
	],
	[
		"covers provider-specific rotation triggers",
		CONFIG_SCHEMA.$defs?.provider?.properties?.rotationTriggers?.properties?.quota?.type,
		"array",
	],
	[
		"schema defaults match trigger policy (quota ON, rateLimit OFF)",
		[
			CONFIG_SCHEMA.$defs?.triggerPolicy?.properties?.quota?.default,
			CONFIG_SCHEMA.$defs?.triggerPolicy?.properties?.rateLimit?.default,
		],
		[true, false],
	],
]);

// ---------------------------------------------------------------------------
// 2. credentialStore capability guard (table-driven)
// ---------------------------------------------------------------------------
const workingStore = { read: async () => OPENAI_CRED, modify: async () => OPENAI_CRED };
table("credentialStore", [
	["{} -> undefined", credentialStore({}) === undefined, true],
	["undefined -> undefined", credentialStore(undefined) === undefined, true],
	["{runtime:{}} -> undefined", credentialStore({ runtime: {} }) === undefined, true],
	["partial store (read only) -> undefined", credentialStore({ runtime: { credentials: { read: async () => {} } } }) === undefined, true],
	["partial store (modify only) -> undefined", credentialStore({ runtime: { credentials: { modify: async () => {} } } }) === undefined, true],
	["null runtime -> undefined", credentialStore({ runtime: null }) === undefined, true],
	["read + modify -> store", credentialStore({ runtime: { credentials: workingStore } }) === workingStore, true],
]);

// ---------------------------------------------------------------------------
// 3. isOAuthCredential (table-driven)
// ---------------------------------------------------------------------------
table("isOAuthCredential", [
	["accepts full openai ChatGPT blob", isOAuthCredential(VALID), true],
	["preserves extra fields as opaque", isOAuthCredential({ ...VALID, accountId: "provider-specific-field" }), true],
	["rejects api_key", isOAuthCredential({ type: "api_key", key: "k" }), false],
	["rejects missing refresh", isOAuthCredential({ ...VALID, refresh: undefined }), false],
	["rejects empty access", isOAuthCredential({ ...VALID, access: "" }), false],
	["rejects non-numeric expires", isOAuthCredential({ ...VALID, expires: "soon" }), false],
	["rejects string", isOAuthCredential("access-x"), false],
	["rejects null", isOAuthCredential(null), false],
]);

// ---------------------------------------------------------------------------
// 4. install / capture / clearOverlay (table-driven where repetitive)
// ---------------------------------------------------------------------------
{
	let written;
	const recording = {
		read: async () => written,
		modify: async (_id, fn) => {
			written = await fn(undefined);
			return written;
		},
	};
	const installed = await installCredential(recording, "openai", VALID);
	check("installCredential succeeds against a working store", installed.ok === true);
	check("installCredential writes the blob", written?.access === "access-x" && written?.refresh === "refresh-x");
	check(
		"installCredential preserves openai clientId and scopes",
		written?.clientId === "issued-client-id" && deepEqual(written?.scopes, OPENAI_SCOPES),
		JSON.stringify(written),
	);
	const captured = await captureCredential(recording, "openai");
	check(
		"captureCredential reads back clientId/scopes",
		captured?.clientId === "issued-client-id" && deepEqual(captured?.scopes, OPENAI_SCOPES),
	);
	written = { type: "api_key", key: "sk-x" };
	check("captureCredential ignores a non-OAuth credential", (await captureCredential(recording, "openai")) === undefined);
}

{
	const throwing = {
		read: async () => {
			throw new Error("read blew up");
		},
		modify: async () => {
			throw new Error("Read-only credential storage cannot modify auth.json");
		},
	};
	const installed = await installCredential(throwing, "openai", VALID);
	check("installCredential reports failure instead of throwing", installed.ok === false);
	check(
		"installCredential surfaces pi's actionable message",
		installed.ok === false && /read-only/i.test(installed.error),
	);
	const leakingStore = {
		read: async () => undefined,
		modify: async () => {
			throw new Error(
				"failed writing https://auth.example/callback?code=LEAK_CODE with access-x refresh-x",
			);
		},
	};
	const leakedInstall = await installCredential(leakingStore, "openai", VALID);
	check(
		"#3 installCredential sanitizes credential-bearing exceptions",
		leakedInstall.ok === false &&
			!/access-x|refresh-x|LEAK_CODE|callback/.test(leakedInstall.error) &&
			!/access-x|refresh-x|LEAK_CODE|callback|\?/.test(leakedInstall.error),
		leakedInstall.ok ? "ok" : leakedInstall.error,
	);
	check("captureCredential returns undefined instead of throwing", (await captureCredential(throwing, "openai")) === undefined);
{
	// v0.2.1 #3: arbitrary store exceptions can quote the existing credential, an incoming
	// id_token, or malformed auth.json contents; the returned error must be fixed and silent.
	const EXISTING_SECRET = "opaque-existing-store-secret-51e2";
	const ID_TOKEN = "opaque-incoming-id-token-72f9";
	const MALFORMED_EXCERPT = '{"openai":{"type":"oauth","access":"malformed-json-secret-93ab"';
	const secretStore = {
		read: async () => ({ type: "oauth", access: EXISTING_SECRET, refresh: "opaque-existing-refresh", expires: FAR_FUTURE }),
		modify: async () => {
			throw new Error(
				`failed to parse auth.json: ${MALFORMED_EXCERPT} (existing=${EXISTING_SECRET}, id_token=${ID_TOKEN})`,
			);
		},
	};
	const secretInstall = await installCredential(secretStore, "openai", { ...VALID, id_token: ID_TOKEN });
	check(
		"v021 #3 installCredential returns a fixed error for store exceptions hiding existing secret, id_token, or malformed auth.json",
		secretInstall.ok === false &&
			typeof secretInstall.error === "string" &&
			secretInstall.error.length > 0 &&
			!/opaque-existing|opaque-incoming|malformed-json|auth\.json|id_token|existing=/.test(secretInstall.error),
		secretInstall.ok ? "ok" : secretInstall.error,
	);
}
}

{
	const removed = [];
	const overlayStore = {
		async removeRuntimeApiKey(id) {
			removed.push(id);
		},
	};
	const cleared = await clearOverlay(overlayStore.removeRuntimeApiKey.bind(overlayStore), "openai");
	check(
		"clearOverlay removes a stale api_key overlay on dual-auth openai",
		cleared.ok === true && deepEqual(removed, ["openai"]),
		JSON.stringify(cleared),
	);
	const failedClear = await clearOverlay(async () => {
		throw new Error("remove http://x.example/?token=SECRET_TOKEN nope");
	}, "openai");
	check(
		"#6 clearOverlay returns a sanitized failure instead of swallowing it",
		failedClear.ok === false && /could not clear/i.test(failedClear.error) && !/SECRET_TOKEN|x\.example/.test(failedClear.error),
		JSON.stringify(failedClear),
	);
	const missingClear = await clearOverlay(undefined, "openai");
	check(
		"#6 clearOverlay reports unavailable overlay removal",
		missingClear.ok === false && /unavailable/i.test(missingClear.error),
		JSON.stringify(missingClear),
	);
}

// H3: the store read tells absence, a non-OAuth credential, a read error and an OAuth login apart,
// so no caller has to guess which of those four situations it is looking at.
{
	const state = { value: undefined, fail: false };
	const store = {
		read: async () => {
			if (state.fail) throw new Error("read blew up for https://auth.example/?code=LEAK_CODE");
			return state.value;
		},
		modify: async (_id, fn) => {
			const current = state.value === undefined ? undefined : { ...state.value };
			const next = await fn(current);
			if (next !== undefined) state.value = next;
			return next;
		},
	};
	state.value = OPENAI_CRED;
	const oauth = await readCredential(store, "openai");
	check("readCredential: an OAuth login is reported as one", oauth.kind === "oauth" && oauth.credential?.access === "access-x", JSON.stringify(oauth.kind));
	state.value = undefined;
	check("readCredential: no credential is absence, not a failure", (await readCredential(store, "openai")).kind === "absent");
	state.value = { type: "api_key", key: "sk-x" };
	check("readCredential: a stored API key is a non-OAuth credential", (await readCredential(store, "openai")).kind === "non-oauth");
	state.fail = true;
	const failed = await readCredential(store, "openai");
	check(
		failed.kind === "error" && typeof failed.error === "string" && !/LEAK_CODE|\?/.test(failed.error),
		JSON.stringify(failed),
	);
	const opaqueStore = {
		read: async () => {
			throw new Error("could not read opaque-refresh-token-7f3a");
		},
		modify: async () => undefined,
	};
	const opaqueFailure = await readCredential(opaqueStore, "openai");
	check(
		"readCredential: a read error never echoes an arbitrary opaque refresh token",
		opaqueFailure.kind === "error" && !JSON.stringify(opaqueFailure).includes("opaque-refresh-token-7f3a"),
		JSON.stringify(opaqueFailure),
	);
	check("captureCredential still answers undefined for anything that is not an OAuth login", (await captureCredential(store, "openai")) === undefined);
}

// useStoredLoginFirst: keygate needs pi's stored /login KEY, and must never mistake an
// OAuth login (or anything else) for one.
{
	const oauthMod = await import("../src/oauth.ts");
	const state = { value: undefined, fail: false };
	const store = {
		read: async () => {
			if (state.fail) throw new Error("read blew up for https://auth.example/?code=LEAK_CODE");
			return state.value;
		},
		modify: async () => undefined,
	};
	const canRead = typeof oauthMod.readStoredApiKey === "function";
	for (const [label, value, expected] of [
		["a stored API key is returned as it is", { type: "api_key", key: "opaque-login-key-9f3a" }, { kind: "api-key", key: "opaque-login-key-9f3a" }],
		["no credential is absence", undefined, { kind: "absent" }],
		["an API key that carries no key is absence", { type: "api_key", env: { name: "X" } }, { kind: "absent" }],
		["an empty key is absence", { type: "api_key", key: "" }, { kind: "absent" }],
		["an OAuth login is something else", OPENAI_CRED, { kind: "other" }],
		["a bare string is something else", "opaque-login-key-9f3a", { kind: "other" }],
	]) {
		state.value = value;
		const actual = canRead ? await oauthMod.readStoredApiKey(store, "openai") : undefined;
		check(
			`readStoredApiKey: ${label}`,
			deepEqual(actual, expected),
			`got ${actual?.kind ?? "nothing"} want ${expected.kind}`,
		);
	}
	state.fail = true;
	const failed = canRead ? await oauthMod.readStoredApiKey(store, "openai") : undefined;
	check(
		"readStoredApiKey: a read error is reported without echoing the error text",
		failed?.kind === "error" && typeof failed.error === "string" && !/LEAK_CODE|\?/.test(failed.error),
		JSON.stringify(failed),
	);
	const leaky = {
		read: async () => {
			throw new Error("could not read opaque-login-key-9f3a");
		},
		modify: async () => undefined,
	};
	const leakyResult = canRead ? await oauthMod.readStoredApiKey(leaky, "openai") : undefined;
	check(
		"readStoredApiKey: a read error never echoes its text (it may quote the key itself)",
		leakyResult?.kind === "error" && typeof leakyResult.error === "string" && !/opaque-login/.test(leakyResult.error),
		leakyResult?.error,
	);

	// With a runtime override installed, read() answers with the OVERRIDE (pi's
	// RuntimeCredentials.read does exactly that): auth.json is then the only place the
	// STORED key can be seen.
	const canReadFile = typeof oauthMod.readStoredApiKeyFromFile === "function";
	const diskDir = mkdtempSync(join(tmpdir(), "kg-unit-oauth-login-"));
	try {
		const authPath = join(diskDir, "auth.json");
		writeFileSync(authPath, JSON.stringify({ openai: { type: "api_key", key: "opaque-login-key-9f3a" } }), "utf8");
		const fromFile = canReadFile ? oauthMod.readStoredApiKeyFromFile("openai", authPath) : undefined;
		check(
			"readStoredApiKeyFromFile: auth.json's stored API key is returned",
			deepEqual(fromFile, { kind: "api-key", key: "opaque-login-key-9f3a" }),
			String(fromFile?.kind ?? "nothing"),
		);
		writeFileSync(authPath, JSON.stringify({ openai: OPENAI_CRED }), "utf8");
		const oauthFromFile = canReadFile ? oauthMod.readStoredApiKeyFromFile("openai", authPath) : undefined;
		writeFileSync(authPath, "{not json", "utf8");
		const broken = canReadFile ? oauthMod.readStoredApiKeyFromFile("openai", authPath) : undefined;
		const missing = canReadFile ? oauthMod.readStoredApiKeyFromFile("openai", join(diskDir, "absent.json")) : undefined;
		check(
			"readStoredApiKeyFromFile: an OAuth login is something else; unreadable and missing files are absence",
			deepEqual(oauthFromFile, { kind: "other" }) &&
				deepEqual(broken, { kind: "absent" }) &&
				deepEqual(missing, { kind: "absent" }),
			JSON.stringify({ oauthFromFile, broken, missing }),
		);
		writeFileSync(
			authPath,
			JSON.stringify({ openai: { type: "api_key", key: "$KG_UNIT_LOGIN_ENV", env: { KG_UNIT_LOGIN_ENV: "opaque-env-login-7f3a" } } }),
			"utf8",
		);
		const envFromFile = canReadFile ? oauthMod.readStoredApiKeyFromFile("openai", authPath) : undefined;
		check(
			"readStoredApiKeyFromFile: $ENV-backed key resolves to the same value the live store sees",
			deepEqual(envFromFile, { kind: "api-key", key: "opaque-env-login-7f3a" }),
			JSON.stringify(envFromFile),
		);
		if (process.platform !== "win32") {
			writeFileSync(
				authPath,
				JSON.stringify({ openai: { type: "api_key", key: "!printf opaque-command-login-7f3a" } }),
				"utf8",
			);
			const commandFromFile = canReadFile ? oauthMod.readStoredApiKeyFromFile("openai", authPath) : undefined;
			check(
				"readStoredApiKeyFromFile: command-backed key resolves like pi's store",
				deepEqual(commandFromFile, { kind: "api-key", key: "opaque-command-login-7f3a" }),
				JSON.stringify(commandFromFile),
			);
			const canClear = typeof oauthMod.clearCommandResultCache === "function";
			const cmdFile = join(diskDir, "cmd-key.txt");
			writeFileSync(cmdFile, "opaque-command-one-1111\n", "utf8");
			writeFileSync(authPath, JSON.stringify({ openai: { type: "api_key", key: `!cat ${cmdFile}` } }), "utf8");
			if (canClear) oauthMod.clearCommandResultCache();
			const firstCommand = oauthMod.readStoredApiKeyFromFile("openai", authPath);
			writeFileSync(cmdFile, "opaque-command-two-2222\n", "utf8");
			const cachedCommand = oauthMod.readStoredApiKeyFromFile("openai", authPath);
			if (canClear) oauthMod.clearCommandResultCache();
			const clearedCommand = oauthMod.readStoredApiKeyFromFile("openai", authPath);
			check(
				"command cache: a successful result is cached and clearCommandResultCache invalidates it",
				canClear &&
					firstCommand.kind === "api-key" &&
					firstCommand.key === "opaque-command-one-1111" &&
					cachedCommand.kind === "api-key" &&
					cachedCommand.key === "opaque-command-one-1111" &&
					clearedCommand.kind === "api-key" &&
					clearedCommand.key === "opaque-command-two-2222",
				JSON.stringify({ canClear, firstCommand, cachedCommand, clearedCommand }),
			);

			const laterCmdFile = join(diskDir, "cmd-later.txt");
			writeFileSync(authPath, JSON.stringify({ openai: { type: "api_key", key: `!cat ${laterCmdFile}` } }), "utf8");
			if (canClear) oauthMod.clearCommandResultCache();
			const failedCommand = oauthMod.readStoredApiKeyFromFile("openai", authPath);
			writeFileSync(laterCmdFile, "opaque-command-later-3333\n", "utf8");
			const recoveredCommand = oauthMod.readStoredApiKeyFromFile("openai", authPath);
			check(
				"command cache: an undefined/missing result is not cached",
				failedCommand.kind === "absent" &&
					recoveredCommand.kind === "api-key" &&
					recoveredCommand.key === "opaque-command-later-3333",
				JSON.stringify({ failedCommand, recoveredCommand }),
			);

			const realNow = Date.now;
			let fakeNow = 1_800_000_000_000;
			Date.now = () => fakeNow;
			try {
				writeFileSync(cmdFile, "opaque-command-stamp-one\n", "utf8");
				writeFileSync(authPath, JSON.stringify({ openai: { type: "api_key", key: `!cat ${cmdFile}` } }), "utf8");
				if (canClear) oauthMod.clearCommandResultCache();
				const stampFirst = oauthMod.readStoredApiKeyFromFile("openai", authPath);
				writeFileSync(cmdFile, "opaque-command-stamp-two\n", "utf8");
				fakeNow += 60_000;
				const stampUnchangedAuth = oauthMod.readStoredApiKeyFromFile("openai", authPath);
				// Touch auth.json with a changed size/content to invalidate the mtime/size-keyed cache immediately.
				writeFileSync(
					authPath,
					JSON.stringify({ openai: { type: "api_key", key: `!cat ${cmdFile}` }, note: "changed" }),
					"utf8",
				);
				const stampChangedAuth = oauthMod.readStoredApiKeyFromFile("openai", authPath);
				check(
					"command cache (F9): unchanged auth.json stays cached past 5s and invalidates when auth.json changes",
					stampFirst.kind === "api-key" &&
						stampFirst.key === "opaque-command-stamp-one" &&
						stampUnchangedAuth.kind === "api-key" &&
						stampUnchangedAuth.key === "opaque-command-stamp-one" &&
						stampChangedAuth.kind === "api-key" &&
						stampChangedAuth.key === "opaque-command-stamp-two",
					JSON.stringify({ stampFirst, stampUnchangedAuth, stampChangedAuth }),
				);
			} finally {
				Date.now = realNow;
				if (canClear) oauthMod.clearCommandResultCache();
			}
		}
	} finally {
		rmSync(diskDir, { recursive: true, force: true });
	}
}

// H3/H4: an install decides INSIDE modify(), from the current value pi actually holds.
{
	const state = { value: { type: "oauth", access: "someone-else", refresh: "r", expires: 1 } };
	const seen = [];
	const store = {
		read: async () => state.value,
		modify: async (_id, fn) => {
			const current = { ...state.value };
			const next = await fn(current);
			seen.push(current);
			if (next !== undefined) state.value = next;
			return next;
		},
	};
	const kept = await installCredential(store, "openai", VALID, {
		guard: (current) => (current?.access === "someone-else" ? "keep" : "install"),
	});
	check(
		"installCredential: a guard that says keep writes nothing and reports it",
		kept.ok === true && kept.installed === false && state.value.access === "someone-else" && seen[0]?.access === "someone-else",
		JSON.stringify({ kept, value: state.value }),
	);
	const installed = await installCredential(store, "openai", VALID, { guard: () => "install" });
	check(
		"installCredential: a guard that says install writes the blob",
		installed.ok === true && installed.installed === true && state.value.access === "access-x",
		JSON.stringify({ installed, value: state.value }),
	);
	const unguarded = await installCredential(store, "openai", { ...VALID, access: "unguarded" });
	check("installCredential: without a guard the blob is written", unguarded.ok === true && state.value.access === "unguarded");
}

check("hasStoredOAuthLogin on an unknown provider is false", hasStoredOAuthLogin("kr-nonexistent") === false);

// ---------------------------------------------------------------------------
// 5. validateCredential / parseAccountCredential (table-driven)
// ---------------------------------------------------------------------------
const inline = parseAccountCredential(VALID);
check(
	"parseAccountCredential accepts an inline openai blob and preserves clientId/scopes",
	"credential" in inline &&
		inline.credential.access === "access-x" &&
		inline.credential.clientId === "issued-client-id" &&
		deepEqual(inline.credential.scopes, OPENAI_SCOPES),
);
check(
	"parseAccountCredential deep-copies (no shared reference with config)",
	"credential" in inline && inline.credential !== VALID && inline.credential.scopes !== VALID.scopes,
);

process.env.KR_UNIT_CRED = JSON.stringify(VALID);
const tmpDir = mkdtempSync(join(tmpdir(), "kg-unit-oauth-"));
try {
	const credFile = join(tmpDir, "acct.json");
	writeFileSync(credFile, JSON.stringify(VALID), "utf8");
	const badFile = join(tmpDir, "bad.json");
	writeFileSync(badFile, "{not json", "utf8");

	const credentialCases = [
		["$ENV holding JSON", "$KR_UNIT_CRED", true],
		["braced ${ENV}", "${KR_UNIT_CRED}", true],
		["@file", `@${credFile}`, true],
		["non-JSON env", "$KR_UNIT_NOT_JSON", false],
		["missing env var", "$KR_UNIT_DEFINITELY_NOT_SET", false],
		["malformed @file", `@${badFile}`, false],
		["missing @file", `@${join(tmpDir, "missing.json")}`, false],
		["number", 42, false],
		["bare string token", "sk-x", false],
	];
	process.env.KR_UNIT_NOT_JSON = "just-a-token";
	for (const [label, raw, ok] of credentialCases) {
		const parsed = parseAccountCredential(raw);
		check(
			`parseAccountCredential ${label}: ${ok ? "accepted" : "rejected"}`,
			ok ? "credential" in parsed && parsed.credential.clientId === "issued-client-id" && deepEqual(parsed.credential.scopes, OPENAI_SCOPES) : "error" in parsed,
			JSON.stringify(parsed),
		);
	}
	check(
		"parseAccountCredential reports an unreadable @file by path, not contents",
		"error" in parseAccountCredential(`@${join(tmpDir, "missing.json")}`) &&
			parseAccountCredential(`@${join(tmpDir, "missing.json")}`).error.includes("missing.json"),
	);

	table("validateCredential", [
		["rejects missing expires", "error" in validateCredential({ type: "oauth", access: "a", refresh: "r" }), true],
		["rejects non-finite expires", "error" in validateCredential({ ...VALID, expires: Number.NaN }), true],
		["rejects api_key", "error" in validateCredential({ type: "api_key", key: "k" }), true],
		[
			"preserves openai clientId/scopes via JSON round-trip",
			(() => {
				const result = validateCredential(VALID);
				return (
					"credential" in result &&
					result.credential.clientId === "issued-client-id" &&
					deepEqual(result.credential.scopes, OPENAI_SCOPES) &&
					result.credential !== VALID
				);
			})(),
			true,
		],
	]);

	// -----------------------------------------------------------------------
	// 6. loadConfig with OAuth pools (modern pi-keygate semantics)
	// -----------------------------------------------------------------------
	const cfgFile = join(tmpDir, "pi-keygate.json");
	writeFileSync(
		cfgFile,
		JSON.stringify(
			{
				$schema: CONFIG_SCHEMA_URL,
				triggers: { quota: true, rateLimit: false },
				providers: [
					{
						name: "cline",
						accounts: [
							{ name: "a1", credential: VALID },
							{ name: "a2", credential: `@${credFile}` },
							{ name: "broken", credential: { type: "oauth", access: "x" } },
						],
					},
					{
						name: "both",
						keys: [{ name: "k", value: "sk-1" }],
						accounts: [{ name: "a", credential: VALID }],
					},
					{
						name: "google",
						keys: [{ name: "primary", value: "sk-google" }],
					},
					{
						name: "openai",
						accounts: [{ name: "chatgpt", credential: VALID }],
						rotateOnQuota: false,
					},
				],
			},
			null,
			2,
		),
		"utf8",
	);
	process.env.PI_KEYGATE_CONFIG = cfgFile;
	check("configPath honours the PI_KEYGATE_CONFIG override", configPath() === cfgFile, configPath());
	const cfg = loadConfig();
	const byName = Object.fromEntries(cfg.providers.map((p) => [p.name, p]));

	check("loadConfig produced four pools", cfg.providers.length === 4, String(cfg.providers.length));
	check("an optional $schema reference is accepted and ignored", cfg.providers.length === 4 && !("$schema" in cfg));
	check("oauth pool has kind=oauth", byName.cline?.kind === "oauth");
	check("keys pool has kind=keys", byName.google?.kind === "keys");
	check("oauth pool kept the two usable accounts", byName.cline?.accounts?.length === 2, String(byName.cline?.accounts?.length));
	check("oauth pool dropped the invalid account", byName.cline?.accounts?.every((a) => a.name !== "broken"));
	check(
		"oauth pool keeps openai clientId and scopes",
		byName.openai?.accounts?.[0]?.credential?.clientId === "issued-client-id" &&
			deepEqual(byName.openai?.accounts?.[0]?.credential?.scopes, OPENAI_SCOPES),
		JSON.stringify(byName.openai?.accounts?.[0]?.credential),
	);
	check(
		"rotateOnQuota defaults to true for oauth pools",
		resolveTriggers(cfg.triggers, byName.cline?.triggers).quota === true,
	);
	check(
		"rotateOnQuota: false is honoured as triggers.quota=false",
		resolveTriggers(cfg.triggers, byName.openai?.triggers).quota === false,
		JSON.stringify(byName.openai?.triggers),
	);
	check("keys pool carries no accounts field", byName.google?.accounts === undefined);
	check("keys pool is unaffected", byName.google?.keys?.[0]?.value === "sk-google");
	check(
		"a pool with both keys and accounts is reported and treated as keys",
		byName.both?.kind === "keys" && (cfg.warnings ?? []).some((w) => /mutually exclusive/.test(w)),
		JSON.stringify(cfg.warnings),
	);
	check(
		"the dropped account produced a warning naming the account",
		(cfg.warnings ?? []).some((w) => /"broken"/.test(w)),
		JSON.stringify(cfg.warnings),
	);
	check(
		"no warning ever contains a credential value",
		!(cfg.warnings ?? []).some((w) => w.includes("access-x") || w.includes("refresh-x")),
		JSON.stringify(cfg.warnings),
	);

	// Runtime active state lives in pi-keygate-state.json, not in config.
	writeFileSync(
		cfgFile,
		JSON.stringify({
			providers: [{ name: "google", active: "backup", keys: [{ name: "primary", value: "sk-1" }] }],
		}),
		"utf8",
	);
	const configWithActive = loadConfig();
	check("config-level active is ignored (active lives in pi-keygate-state.json)", configWithActive.providers[0]?.active === undefined);

	// Provider-specific rotation triggers are read and malformed entries ignored.
	writeFileSync(
		cfgFile,
		JSON.stringify({
			providers: [
				{
					name: "custom",
					keys: [{ name: "a", value: "sk-1" }],
					rotationTriggers: { quota: ["insufficient_credits"], unauthorized: ["bad_token"] },
				},
			],
		}),
		"utf8",
	);
	const customTriggers = loadConfig();
	check(
		"provider-specific rotation triggers are read back",
		deepEqual(customTriggers.providers[0]?.rotationTriggers, {
			quota: ["insufficient_credits"],
			unauthorized: ["bad_token"],
		}),
		JSON.stringify(customTriggers.providers[0]?.rotationTriggers),
	);
	writeFileSync(
		cfgFile,
		JSON.stringify({
			providers: [
				{
					name: "custom",
					keys: [{ name: "a", value: "sk-1" }],
					rotationTriggers: { quota: ["["], unknown: ["x"] },
				},
			],
		}),
		"utf8",
	);
	const badTriggers = loadConfig();
	check("malformed rotation triggers are ignored", badTriggers.providers[0]?.rotationTriggers === undefined);
	check(
		"malformed rotation triggers produce warnings",
		(badTriggers.warnings ?? []).some((w) => /invalid regular expression/.test(w)) &&
			(badTriggers.warnings ?? []).some((w) => /valid rotation reason/.test(w)),
		JSON.stringify(badTriggers.warnings),
	);

	// leases: on by default, per-provider override works for both kinds.
	writeFileSync(
		cfgFile,
		JSON.stringify({
			providers: [
				{ name: "leased", keys: [{ name: "a", value: "sk-1" }] },
				{ name: "unleased", accounts: [{ name: "a", credential: VALID }], leases: false },
			],
		}),
		"utf8",
	);
	const leasesCfg = loadConfig();
	check(
		"leases are on by default via the global default, not an explicit pool override",
		leasesCfg.providers[0]?.leases === undefined && leasesCfg.leases === true,
	);
	check("leases: false turns them off for one provider", leasesCfg.providers[1]?.leases === false);

	// Empty pools stay so `/keygate add` can populate them.
	writeFileSync(cfgFile, JSON.stringify({ providers: [{ name: "cline", accounts: [] }, { name: "google", keys: [] }] }), "utf8");
	const emptyPools = loadConfig();
	check("empty pools are kept", emptyPools.providers.length === 2);
	check("empty oauth pool is reported", (emptyPools.warnings ?? []).some((w) => /no usable accounts/.test(w)));

	// Duplicate pool names (case-insensitive): first wins and a warning is emitted.
	writeFileSync(
		cfgFile,
		JSON.stringify({
			providers: [
				{ name: "dup", keys: [{ name: "a", value: "sk-1" }] },
				{ name: "DUP", keys: [{ name: "b", value: "sk-2" }] },
			],
		}),
		"utf8",
	);
	const duplicatePool = loadConfig();
	check("a duplicate pool name keeps only the first pool", duplicatePool.providers.length === 1);
	check("a duplicate pool name is reported", (duplicatePool.warnings ?? []).some((w) => /duplicate pool name/.test(w)));

	// notifications validation.
	const writeCfg = (value) =>
		writeFileSync(
			cfgFile,
			JSON.stringify({ providers: [{ name: "google", keys: [{ name: "primary", value: "sk-1" }] }], notifications: value }),
			"utf8",
		);
	table("notifications config", [
		["quiet is read back", (writeCfg("quiet"), loadConfig().notifications), "quiet"],
		["silent is read back", (writeCfg("silent"), loadConfig().notifications), "silent"],
		["defaults to all when absent", (writeCfg(undefined), loadConfig().notifications), "all"],
	]);
	writeCfg("loud");
	const badLevel = loadConfig();
	check("an unknown notifications value falls back to all", badLevel.notifications === "all");
	check(
		"an unknown notifications value warns (never breaks the pool)",
		badLevel.providers.length === 1 && (badLevel.warnings ?? []).some((w) => /"notifications"/.test(w)),
		JSON.stringify(badLevel.warnings),
	);

	// -----------------------------------------------------------------------
	// 7. Notification gating (table-driven) and OpenAI wording
	// -----------------------------------------------------------------------
	table("rotationIsNotifiable", [
		["all shows rate-limited", rotationIsNotifiable("all", "rate-limited"), true],
		["quiet hides rate-limited", rotationIsNotifiable("quiet", "rate-limited"), false],
		["quiet keeps unauthorized", rotationIsNotifiable("quiet", "unauthorized"), true],
		["quiet keeps quota", rotationIsNotifiable("quiet", "quota"), true],
		["quiet keeps refresh-failed", rotationIsNotifiable("quiet", "refresh-failed"), true],
		["silent hides unauthorized", rotationIsNotifiable("silent", "unauthorized"), false],
		["absent level means all", rotationIsNotifiable(undefined, "rate-limited"), true],
	]);
	table("isRoutineNotifiable", [
		["all shows routine notices", isRoutineNotifiable("all"), true],
		["quiet hides routine notices", isRoutineNotifiable("quiet"), false],
		["silent hides routine notices", isRoutineNotifiable("silent"), false],
		["absent level means all", isRoutineNotifiable(undefined), true],
	]);
	table("maskKey", [
		["masks long keys showing last4", maskKey("sk-1234-secret-ABCD"), "••••ABCD"],
		["short keys mask everything", maskKey("abc"), "••••"],
	]);

	const notified = [];
	const fakeUi = { notify: (message, kind) => notified.push([message, kind]) };
	const rotation = (reason) => ({
		provider: "openai",
		fromKey: "acct-a",
		toKey: "acct-b",
		reason,
		status: 429,
		attempt: 1,
		remainingLive: 2,
	});
	notifyRotation(fakeUi, rotation("rate-limited"), "quiet");
	check("notifyRotation is silent for a quiet rate-limited rotation", notified.length === 0);
	notifyRotation(fakeUi, rotation("unauthorized"), "quiet");
	check(
		"notifyRotation notifies unauthorized in quiet with keygate prefix and remaining live count",
		notified.length === 1 &&
			notified[0][1] === "warning" &&
			/^🔑 keygate: openai acct-a → acct-b \(unauthorized, 2 left\)$/.test(notified[0][0]),
		JSON.stringify(notified),
	);
	notifyRotation(fakeUi, rotation("unauthorized"), "silent");
	check("notifyRotation is silent in silent mode", notified.length === 1);

	notifyOverloaded(fakeUi, "openai", 30_000, "quiet");
	check("notifyOverloaded is silent in quiet", notified.length === 1);
	notifyOverloaded(fakeUi, "openai", 30_000, "all");
	check(
		"notifyOverloaded notifies at all with keygate prefix",
		notified.length === 2 && /^🔑 keygate: openai overloaded — cooldown 30s \(no key change\)$/.test(notified[1][0]),
		JSON.stringify(notified),
	);

	const advanced = [];
	const advanceUi = { notify: (message, kind) => advanced.push([message, kind]) };
	const swap = {
		provider: "tokenharbor",
		fromKey: "k1",
		toKey: "k2",
		strategy: "quota-first",
		detail: "free 13% · resets in 8h19m",
	};
	notifyAdvance(advanceUi, swap, "all");
	check(
		"notifyAdvance: all shows the swap as info, with keygate prefix, strategy and detail",
		advanced.length === 1 &&
			advanced[0][1] === "info" &&
			advanced[0][0] === "🔑 keygate: tokenharbor k1 → k2 (quota-first, free 13% · resets in 8h19m)",
		JSON.stringify(advanced),
	);
	notifyAdvance(advanceUi, { ...swap, strategy: "round-robin", detail: undefined }, undefined);
	check(
		"notifyAdvance: no detail prints none, and an absent level shows the line",
		advanced.length === 2 && advanced[1][0] === "🔑 keygate: tokenharbor k1 → k2 (round-robin)",
		JSON.stringify(advanced),
	);
	notifyAdvance(advanceUi, swap, "quiet");
	notifyAdvance(advanceUi, swap, "silent");
	check("notifyAdvance: quiet and silent show nothing", advanced.length === 2);
	check(
		"notifyAdvance: a UI that throws never breaks the turn",
		(() => {
			try {
				notifyAdvance({ notify() { throw new Error("no ui"); } }, swap, "all");
				return true;
			} catch {
				return false;
			}
		})(),
	);

	const t0 = 1_800_000_000_000;
	const snap = (bucket) => ({
		buckets: [{ kind: "window", unit: "percent", ...bucket }],
		primary: bucket.id,
		source: "endpoint",
		fetchedAt: t0,
	});
	table("advanceDetail", [
		[
			"window shows percentage and time to reset",
			advanceDetail(snap({ id: "free", usedPct: 13, resetAt: t0 + (8 * 60 + 19) * 60_000 }), t0),
			"free 13% · resets in 8h19m",
		],
		["no reading means no detail", advanceDetail(undefined, t0), undefined],
		["a balance reports what is left", advanceDetail(snap({ id: "budget", kind: "balance", unit: "usd", remaining: 12.4 }), t0), "budget $12.40 left"],
		["a past reset is not shown", advanceDetail(snap({ id: "free", usedPct: 40, resetAt: t0 - 1000 }), t0), "free 40%"],
		["a bucket with nothing to say yields nothing", advanceDetail(snap({ id: "x" }), t0), undefined],
	]);

	notifyExhausted(fakeUi, "openai", ["a", "b"], "oauth");
	check(
		"notifyExhausted always notifies with accounts wording",
		notified.length === 3 &&
			notified[2][1] === "error" &&
			/^🔑 keygate: openai — all accounts exhausted \(a, b\)\. Surfacing original error\.$/.test(notified[2][0]),
		JSON.stringify(notified),
	);
	notifyExhausted(fakeUi, "openai", [], "keys");
	check(
		"notifyExhausted uses keys wording and (none) for empty list",
		notified.length === 4 && /all keys exhausted \(\(none\)\)/.test(notified[3][0]),
		notified[3][0],
	);
	const oauthUnsupported = [];
	notifyOAuthUnsupported({ notify: (message, kind) => oauthUnsupported.push([message, kind]) }, "store missing");
	check(
		"notifyOAuthUnsupported warns with keygate prefix",
		oauthUnsupported.length === 1 &&
			oauthUnsupported[0][1] === "warning" &&
			/^🔑 keygate: OAuth account pools are unavailable in this pi build — store missing\./.test(oauthUnsupported[0][0]),
		JSON.stringify(oauthUnsupported),
	);

	// -----------------------------------------------------------------------
	// 8. writeBackCredentials — openai clientId/scopes survive refresh write-back
	// -----------------------------------------------------------------------
	const persistDir = join(tmpDir, "persist");
	const lockAgentDir = join(persistDir, "agent");
	mkdirSync(lockAgentDir, { recursive: true });
	const previousConfig = process.env.PI_KEYGATE_CONFIG;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		const persistFile = join(persistDir, "pi-keygate.json");
		const seed = {
			providers: [
				{
					name: "openai",
					_customProviderField: "must-survive",
					accounts: [
						{
							name: "a1",
							note: "keep-entry-field",
							credential: {
								...OPENAI_CRED,
								access: "old-access",
								refresh: "old-refresh",
								expires: 1000,
								accountId: "keep-me",
							},
						},
						{ name: "a2", credential: { type: "oauth", access: "untouched", refresh: "refresh-2", expires: 2000 } },
					],
				},
			],
			maxRetries: 3,
			_customTopLevelField: "must-survive",
		};
		writeFileSync(persistFile, JSON.stringify(seed, null, 2) + "\n", "utf8");
		process.env.PI_KEYGATE_CONFIG = persistFile;
		process.env.PI_CODING_AGENT_DIR = lockAgentDir;

		const refreshed = {
			...OPENAI_CRED,
			access: "new-access",
			refresh: "new-refresh",
			expires: FAR_FUTURE + 1000,
		};
		// What the caller last saw in that slot (the seed above holds it on disk).
		const seen = new Map([
			["openai\u0000a1", { ...OPENAI_CRED, access: "old-access", refresh: "old-refresh", expires: 1000, accountId: "keep-me" }],
		]);
		const updated = writeBackCredentials(new Map([["openai\u0000a1", refreshed]]), { expected: seen });
		check("writeBackCredentials reports one update", updated.updated === 1, JSON.stringify(updated));

		const after = JSON.parse(readFileSync(persistFile, "utf8"));
		const a1 = after.providers[0].accounts[0].credential;
		table("writeBackCredentials openai", [
			["carries refreshed access", a1.access, "new-access"],
			["carries refreshed refresh", a1.refresh, "new-refresh"],
			["carries moved expiry", a1.expires, FAR_FUTURE + 1000],
			["preserves clientId", a1.clientId, "issued-client-id"],
			["preserves scopes", a1.scopes, OPENAI_SCOPES],
			["preserves provider-specific extras", a1.accountId, "keep-me"],
			["preserves entry fields", after.providers[0].accounts[0].note, "keep-entry-field"],
			["preserves sibling account", after.providers[0].accounts[1].credential.access, "untouched"],
			["preserves unknown top-level fields", after._customTopLevelField, "must-survive"],
			["preserves maxRetries", after.maxRetries, 3],
		]);

		const again = writeBackCredentials(new Map([["openai\u0000a1", refreshed]]), { expected: seen });
		check("an identical credential is a no-op", again.updated === 0, JSON.stringify(again));
		check("no-op write does not rewrite the file", readFileSync(persistFile, "utf8") === JSON.stringify(after, null, 2) + "\n");
		check("an unknown pool is a no-op", writeBackCredentials(new Map([["ghost\u0000a9", VALID]]), { expected: new Map() }).updated === 0);
		// External-backed credentials (`$ENV` / `@file`) are never rewritten.
		const externalFile = join(persistDir, "external.json");
		writeFileSync(externalFile, JSON.stringify(VALID), "utf8");
		const externalConfig = join(persistDir, "external-config.json");
		writeFileSync(
			externalConfig,
			JSON.stringify(
				{
					providers: [
						{
							name: "openai",
							accounts: [
								{ name: "env", credential: "$EXT_ACCOUNT" },
								{ name: "file", credential: `@${externalFile}` },
							],
						},
					],
				},
				null,
				2,
			) + "\n",
			"utf8",
		);
		process.env.PI_KEYGATE_CONFIG = externalConfig;
		const externalBefore = readFileSync(externalConfig, "utf8");
		const externalWrite = writeBackCredentials(
			new Map([
				["openai\u0000env", refreshed],
				["openai\u0000file", refreshed],
			]),
			{ expected: new Map() },
		);
		check("external-backed credentials are skipped by writeBackCredentials", externalWrite.updated === 0, JSON.stringify(externalWrite));
		check("external-backed config is left untouched", readFileSync(externalConfig, "utf8") === externalBefore);
	} finally {
		if (previousConfig === undefined) delete process.env.PI_KEYGATE_CONFIG;
		else process.env.PI_KEYGATE_CONFIG = previousConfig;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}

	// -----------------------------------------------------------------------
	// 9. OpenAI ChatGPT OAuth pool wiring: overlay clearing + clientId/scopes
	//    preservation through session_start install.
	// -----------------------------------------------------------------------
	{
		const wiringDir = join(tmpDir, "wiring");
		mkdirSync(join(wiringDir, "agent"), { recursive: true });
		const wiringConfig = join(wiringDir, "pi-keygate.json");
		const wiringState = join(wiringDir, "pi-keygate-state.json");
		const baseCredential = {
			...OPENAI_CRED,
			access: "pool-access",
			refresh: "pool-refresh",
			expires: FAR_FUTURE,
		};
		writeFileSync(
			wiringConfig,
			JSON.stringify({ providers: [{ name: "openai", accounts: [{ name: "chatgpt", credential: baseCredential }] }] }, null, 2),
		);
		process.env.PI_KEYGATE_CONFIG = wiringConfig;
		process.env.PI_KEYGATE_STATE = wiringState;
		process.env.PI_CODING_AGENT_DIR = join(wiringDir, "agent");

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
		const events = [];
		// A stale, opaque login pi held before keygate started: the pool installs its own account.
		let stored = { ...baseCredential, access: "seed-access", refresh: "seed-refresh", expires: 1 };
		const notifications = [];
		const registry = {
			runtime: {
				async setRuntimeApiKey(provider, key) {
					events.push({ type: "set", provider, key });
				},
				async removeRuntimeApiKey(provider) {
					events.push({ type: "remove", provider });
				},
				credentials: {
					async read() {
						events.push({ type: "read" });
						return stored;
					},
					async modify(_provider, fn) {
						const next = await fn(stored);
						if (next !== undefined) {
							stored = next;
							events.push({ type: "modify", credential: next });
						}
						return stored;
					},
				},
			},
			getProvider(id) {
				return id === "openai" ? { id, auth: { apiKey: {}, oauth: {} } } : undefined;
			},
			getRegisteredProviderIds() {
				return ["openai"];
			},
			getAll() {
				return [{ provider: "openai", id: "gpt-5" }];
			},
			getProviderAuthStatus() {
				return { configured: true, source: "runtime" };
			},
		};
		const ctx = {
			cwd: wiringDir,
			model: { provider: "openai", id: "gpt-5" },
			modelRegistry: registry,
			ui: {
				notify(message, kind) {
					notifications.push({ message, kind });
				},
				setStatus() {},
			},
		};
		const sessionStart = handlers.get("session_start") ?? [];
		for (const handler of sessionStart) {
			await handler({ type: "session_start", reason: "start" }, ctx);
		}
		const removeIndex = events.findIndex((event) => event.type === "remove" && event.provider === "openai");
		const modifyIndex = events.findIndex((event) => event.type === "modify");
		check(
			"openai accounts pool: stale runtime api_key overlay is cleared before installing",
			removeIndex >= 0 && modifyIndex > removeIndex,
			JSON.stringify(events.map((event) => event.type)),
		);
		check(
			"openai accounts pool: setRuntimeApiKey is never called for an OAuth pool",
			!events.some((event) => event.type === "set"),
			JSON.stringify(events),
		);
		const installed = stored;
		check(
			"openai accounts pool: installed credential preserves clientId and scopes",
			installed?.clientId === "issued-client-id" && deepEqual(installed?.scopes, OPENAI_SCOPES),
			JSON.stringify(installed),
		);
		const rt = controller.getRuntimes().get("openai");
		check("openai accounts pool: runtime activated the account", rt?.currentIndex === 0 && rt?.injecting === true);
	}
} finally {
	delete process.env.KR_UNIT_CRED;
	delete process.env.KR_UNIT_NOT_JSON;
	rmSync(tmpDir, { recursive: true, force: true });
}

// expandEnv smoke (kept concise; full coverage lives in unit-config).
process.env.KR_UNIT_ENV_SMOKE = "sk-env";
check("expandEnv expands $VAR references", expandEnv("sk-$KR_UNIT_ENV_SMOKE") === "sk-sk-env");
delete process.env.KR_UNIT_ENV_SMOKE;
check("DEFAULT_TRIGGERS keeps quota ON and rateLimit OFF", DEFAULT_TRIGGERS.quota === true && DEFAULT_TRIGGERS.rateLimit === false);

console.log(`\n${checks - failures}/${checks} oauth unit checks pass`);
if (failures > 0) {
	console.log(`${failures} unit test(s) failed`);
	process.exit(1);
}
