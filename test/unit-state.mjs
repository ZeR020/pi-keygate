// =============================================================================
// unit-state.mjs — separate atomic runtime state store
// =============================================================================
// Run: node test/unit-state.mjs
// =============================================================================

import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
	statePath,
	loadState,
	saveActive,
	markExhausted,
	clearExhausted,
	clearAllActive,
	keyFingerprint,
} = await import("../state.ts");

let checks = 0;
let failures = 0;
const check = (label, ok, detail) => {
	checks += 1;
	if (ok) {
		console.log(`PASS  ${label}`);
	} else {
		failures += 1;
		console.log(`FAIL  ${label}${detail ? `  (${detail})` : ""}`);
	}
};

const emptyState = () => ({ version: 1, providers: {} });
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const tmpFiles = (dir) => readdirSync(dir).filter((name) => name.endsWith(".tmp"));
const isPosix = process.platform !== "win32";

const baseDir = mkdtempSync(join(tmpdir(), "keygate-state-"));
const savedEnv = {
	state: process.env.PI_KEYGATE_STATE,
	config: process.env.PI_KEYGATE_CONFIG,
	agent: process.env.PI_CODING_AGENT_DIR,
};
const restoreEnv = () => {
	for (const [key, value] of [
		["PI_KEYGATE_STATE", savedEnv.state],
		["PI_KEYGATE_CONFIG", savedEnv.config],
		["PI_CODING_AGENT_DIR", savedEnv.agent],
	]) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
};
const clearEnv = () => {
	delete process.env.PI_KEYGATE_STATE;
	delete process.env.PI_KEYGATE_CONFIG;
	delete process.env.PI_CODING_AGENT_DIR;
};

try {
	// -----------------------------------------------------------------------
	// 1. Path resolution
	// -----------------------------------------------------------------------
	clearEnv();
	const agentDir = join(baseDir, "agent-dir");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	check(
		"statePath defaults beside getAgentDir()",
		statePath() === join(agentDir, "pi-keygate-state.json"),
		statePath(),
	);
	check(
		"statePath puts the state file beside an explicit config file",
		statePath("/x/y/pi-keygate.json") === join("/x/y", "pi-keygate-state.json"),
		statePath("/x/y/pi-keygate.json"),
	);
	process.env.PI_KEYGATE_CONFIG = "/x/y/pi-keygate.json";
	check(
		"statePath defaults beside PI_KEYGATE_CONFIG",
		statePath() === join("/x/y", "pi-keygate-state.json"),
		statePath(),
	);
	process.env.PI_KEYGATE_STATE = "/override/state.json";
	check(
		"PI_KEYGATE_STATE wins over config and agent dir",
		statePath("/x/y/pi-keygate.json") === "/override/state.json",
		statePath("/x/y/pi-keygate.json"),
	);
	clearEnv();

	// -----------------------------------------------------------------------
	// 2. Missing state file
	// -----------------------------------------------------------------------
	const missingDir = join(baseDir, "missing");
	const missingFile = join(missingDir, "pi-keygate-state.json");
	const missing = loadState(missingFile);
	check(
		"missing file returns fresh empty state",
		deepEqual(missing.state, emptyState()) && missing.corrupt === false && missing.warning === undefined,
		JSON.stringify(missing),
	);
	check("missing file is not created by loadState", !existsSync(missingFile));
	check("clearAllActive on missing file is a no-op success", clearAllActive(missingFile).ok === true && !existsSync(missingFile));

	// -----------------------------------------------------------------------
	// 3. Atomic 0600 persistence for active and exhausted
	// -----------------------------------------------------------------------
	const atomicDir = join(baseDir, "atomic");
	const stateFile = join(atomicDir, "pi-keygate-state.json");
	const saveRes = saveActive("fireworks", "key-2", stateFile);
	check("saveActive creates the state file", saveRes.ok === true && existsSync(stateFile), JSON.stringify(saveRes));
	const modeAfterActive = statSync(stateFile).mode & 0o777;
	check("saveActive writes mode 0600", !isPosix || modeAfterActive === 0o600, modeAfterActive.toString(8));
	check("saveActive leaves no temp files behind", tmpFiles(atomicDir).length === 0, tmpFiles(atomicDir).join(","));
	const rawActive = JSON.parse(readFileSync(stateFile, "utf-8"));
	check(
		"saveActive persists version 1 and provider pointer",
		rawActive.version === 1 && rawActive.providers?.fireworks?.active === "key-2",
		JSON.stringify(rawActive),
	);

	const record = { at: 1766670000000, reason: "402 credits depleted", status: 402 };
	const markRes = markExhausted("fireworks", "key-1", record, stateFile);
	check("markExhausted succeeds", markRes.ok === true, JSON.stringify(markRes));
	const modeAfterExhaust = statSync(stateFile).mode & 0o777;
	check("markExhausted writes mode 0600", !isPosix || modeAfterExhaust === 0o600, modeAfterExhaust.toString(8));
	check("markExhausted leaves no temp files behind", tmpFiles(atomicDir).length === 0, tmpFiles(atomicDir).join(","));

	let loaded = loadState(stateFile);
	check(
		"fresh loadState sees active and exhausted entries",
		loaded.corrupt === false &&
			loaded.warning === undefined &&
			loaded.state.providers.fireworks?.active === "key-2" &&
			deepEqual(loaded.state.providers.fireworks?.exhausted?.["key-1"], record),
		JSON.stringify(loaded),
	);

	check("saveActive for another provider succeeds", saveActive("openai", "primary", stateFile).ok === true);
	loaded = loadState(stateFile);
	check(
		"providers are stored independently",
		loaded.state.providers.fireworks?.active === "key-2" && loaded.state.providers.openai?.active === "primary",
		JSON.stringify(loaded.state.providers),
	);

	const noStatus = { at: 1766670000001, reason: "balance drained" };
	check(
		"markExhausted supports records without status",
		markExhausted("openai", "spare", noStatus, stateFile).ok === true,
	);
	loaded = loadState(stateFile);
	check(
		"record without status round-trips",
		loaded.state.providers.openai?.exhausted?.spare?.at === noStatus.at &&
			loaded.state.providers.openai?.exhausted?.spare?.reason === noStatus.reason &&
			loaded.state.providers.openai?.exhausted?.spare?.status === undefined,
		JSON.stringify(loaded.state.providers.openai?.exhausted),
	);

	check("saveActive(undefined) clears the active pointer", saveActive("fireworks", undefined, stateFile).ok === true);
	loaded = loadState(stateFile);
	check(
		"clearing active keeps exhausted entries",
		loaded.state.providers.fireworks?.active === undefined &&
			loaded.state.providers.fireworks?.exhausted?.["key-1"]?.reason === record.reason,
		JSON.stringify(loaded.state.providers.fireworks),
	);

	// -----------------------------------------------------------------------
	// 4. clearAllActive preserves exhausted
	// -----------------------------------------------------------------------
	const allActiveFile = join(baseDir, "clear-all-active.json");
	saveActive("fireworks", "key-2", allActiveFile);
	markExhausted("fireworks", "key-1", record, allActiveFile);
	saveActive("openai", "primary", allActiveFile);
	markExhausted("openai", "spare", noStatus, allActiveFile);
	const clearActiveRes = clearAllActive(allActiveFile);
	check("clearAllActive succeeds", clearActiveRes.ok === true, JSON.stringify(clearActiveRes));
	loaded = loadState(allActiveFile);
	check(
		"clearAllActive clears active across all providers",
		loaded.state.providers.fireworks?.active === undefined && loaded.state.providers.openai?.active === undefined,
		JSON.stringify(loaded.state.providers),
	);
	check(
		"clearAllActive preserves every exhausted entry",
		deepEqual(loaded.state.providers.fireworks?.exhausted?.["key-1"], record) &&
			deepEqual(loaded.state.providers.openai?.exhausted?.spare, noStatus),
		JSON.stringify(loaded.state.providers),
	);

	// -----------------------------------------------------------------------
	// 5. clearExhausted single and all
	// -----------------------------------------------------------------------
	const clearExhaustedFile = join(baseDir, "clear-exhausted.json");
	saveActive("fireworks", "key-2", clearExhaustedFile);
	markExhausted("fireworks", "key-1", { at: 1, reason: "r1" }, clearExhaustedFile);
	markExhausted("fireworks", "key-2", { at: 2, reason: "r2" }, clearExhaustedFile);
	markExhausted("fireworks", "key-3", { at: 3, reason: "r3", status: 402 }, clearExhaustedFile);
	markExhausted("openai", "spare", noStatus, clearExhaustedFile);

	const single = clearExhausted("fireworks", "key-2", clearExhaustedFile);
	check("clearExhausted(provider, name) reports one cleared", single.ok === true && single.cleared === 1, JSON.stringify(single));
	loaded = loadState(clearExhaustedFile);
	check(
		"clearExhausted(provider, name) removes only that key",
		loaded.state.providers.fireworks?.exhausted?.["key-1"]?.reason === "r1" &&
			loaded.state.providers.fireworks?.exhausted?.["key-2"] === undefined &&
			loaded.state.providers.fireworks?.exhausted?.["key-3"]?.status === 402 &&
			loaded.state.providers.fireworks?.active === "key-2",
		JSON.stringify(loaded.state.providers.fireworks),
	);
	check(
		"clearExhausted(provider, name) leaves other providers intact",
		loaded.state.providers.openai?.exhausted?.spare?.reason === noStatus.reason,
		JSON.stringify(loaded.state.providers.openai),
	);

	const beforeMissing = readFileSync(clearExhaustedFile, "utf-8");
	const noMatch = clearExhausted("fireworks", "nope", clearExhaustedFile);
	check("clearExhausted missing key clears zero", noMatch.ok === true && noMatch.cleared === 0, JSON.stringify(noMatch));
	check("clearExhausted no-op leaves file untouched", readFileSync(clearExhaustedFile, "utf-8") === beforeMissing);

	const allForFireworks = clearExhausted("fireworks", undefined, clearExhaustedFile);
	check(
		"clearExhausted(provider) clears remaining keys",
		allForFireworks.ok === true && allForFireworks.cleared === 2,
		JSON.stringify(allForFireworks),
	);
	loaded = loadState(clearExhaustedFile);
	const fwExhausted = loaded.state.providers.fireworks?.exhausted;
	check(
		"clearExhausted(provider) clears all exhausted keys for that provider only",
		(fwExhausted === undefined || Object.keys(fwExhausted).length === 0) &&
			loaded.state.providers.openai?.exhausted?.spare?.reason === noStatus.reason &&
			loaded.state.providers.fireworks?.active === "key-2",
		JSON.stringify(loaded.state.providers),
	);
	check(
		"clearExhausted on missing provider clears zero",
		(() => {
			const res = clearExhausted("missing-provider", undefined, clearExhaustedFile);
			return res.ok === true && res.cleared === 0;
		})(),
	);

	// -----------------------------------------------------------------------
	// 6. Corrupt JSON and valid non-object JSON
	// -----------------------------------------------------------------------
	const corruptCases = ["{ broken sk-secret-123", "[]", "null"];
	for (const [index, content] of corruptCases.entries()) {
		const corruptFile = join(baseDir, `corrupt-${index}.json`);
		writeFileSync(corruptFile, content, { encoding: "utf-8", mode: 0o600 });
		const corrupt = loadState(corruptFile);
		check(
			`corrupt case ${index}: loadState flags corrupt with empty state`,
			corrupt.corrupt === true && deepEqual(corrupt.state, emptyState()),
			JSON.stringify(corrupt),
		);
		check(
			`corrupt case ${index}: warning is sanitized`,
			typeof corrupt.warning === "string" &&
				corrupt.warning.length > 0 &&
				!corrupt.warning.includes("sk-secret-123"),
			corrupt.warning,
		);

		const attempts = [
			["saveActive", saveActive("fireworks", "key-1", corruptFile)],
			["markExhausted", markExhausted("fireworks", "key-1", record, corruptFile)],
			["clearExhausted", clearExhausted("fireworks", "key-1", corruptFile)],
			["clearAllActive", clearAllActive(corruptFile)],
		];
		for (const [name, res] of attempts) {
			check(
				`corrupt case ${index}: ${name} refuses to overwrite`,
				res.ok === false && typeof res.error === "string" && !res.error.includes("sk-secret-123"),
				JSON.stringify(res),
			);
		}
		check(
			`corrupt case ${index}: file bytes are unchanged`,
			readFileSync(corruptFile, "utf-8") === content,
			readFileSync(corruptFile, "utf-8"),
		);
		check(
			`corrupt case ${index}: no temp files left behind`,
			readdirSync(baseDir).filter((name) => name.startsWith(`corrupt-${index}.json.`)).length === 0,
		);
	}

	// -----------------------------------------------------------------------
	// 7. #5 lock contention refuses unlocked writes; #7 fingerprint; #14 temp hardening
	// -----------------------------------------------------------------------
	{
		const lockStateFile = join(baseDir, "locked-state.json");
		const lockFile = `${lockStateFile}.lock`;
		writeFileSync(lockStateFile, JSON.stringify(emptyState(), null, 2) + "\n", { mode: 0o600 });
		writeFileSync(lockFile, `${process.pid}\n`, "utf8");
		const locked = markExhausted("fireworks", "A", record, lockStateFile);
		check(
			"state write under a held lock returns a sanitized contention error",
			locked.ok === false && /locked/i.test(locked.error),
			JSON.stringify(locked),
		);
		check(
			"state write under a held lock performs no unlocked update",
			loadState(lockStateFile).state.providers.fireworks === undefined,
		);
		rmSync(lockFile, { force: true });
		check(
			"state write succeeds after the lock is released",
			markExhausted("fireworks", "A", record, lockStateFile).ok === true,
		);
	}

	{
		const fingerprint = keyFingerprint("sk-secret-value-1234");
		check(
			"keyFingerprint is a deterministic non-secret SHA-256 hex prefix",
			/^[0-9a-f]{32}$/.test(fingerprint) &&
				!fingerprint.includes("sk-secret") &&
				keyFingerprint("sk-secret-value-1234") === fingerprint &&
				keyFingerprint("sk-other-value-5678") !== fingerprint,
			fingerprint,
		);
		const fpFile = join(baseDir, "fingerprint-state.json");
		const fpRecord = { at: 5, reason: "402 credits depleted", status: 402, fingerprint };
		check("markExhausted persists a fingerprint", markExhausted("p", "A", fpRecord, fpFile).ok === true);
		loaded = loadState(fpFile);
		check(
			"loadState round-trips the exhaustion fingerprint",
			loaded.state.providers.p?.exhausted?.A?.fingerprint === fingerprint,
			JSON.stringify(loaded.state),
		);
		writeFileSync(
			fpFile,
			JSON.stringify({
				version: 1,
				providers: { p: { exhausted: { A: { at: 1, reason: "r", fingerprint: "sk-secret-should-be-dropped" } } } },
			}),
			"utf8",
		);
		loaded = loadState(fpFile);
		check(
			"loadState drops a non-hex fingerprint and never leaks it",
			loaded.state.providers.p?.exhausted?.A?.fingerprint === undefined &&
				!JSON.stringify(loaded).includes("sk-secret"),
			JSON.stringify(loaded),
		);
	}

	{
		const hardenDir = mkdtempSync(join(baseDir, "harden-"));
		const hardenFile = join(hardenDir, "state.json");
		const predictable = `${hardenFile}.${process.pid}.keygate.tmp`;
		writeFileSync(predictable, "PREDICTABLE JUNK", { mode: 0o644 });
		const saved = saveActive("fireworks", "A", hardenFile);
		const mode = statSync(hardenFile).mode & 0o777;
		check(
			"state atomic writer creates a unique 0600 temp and does not reuse the predictable path",
			saved.ok === true &&
				(!isPosix || mode === 0o600) &&
				readFileSync(predictable, "utf8") === "PREDICTABLE JUNK",
			JSON.stringify({ saved, mode: mode.toString(8) }),
		);
		check(
			"state atomic writer leaves only the pre-existing predictable temp file",
			readdirSync(hardenDir).filter((name) => name.startsWith("state.json.") && name.endsWith(".keygate.tmp")).length === 1,
			readdirSync(hardenDir).join(","),
		);
	}
} finally {
	restoreEnv();
	rmSync(baseDir, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} state checks pass`);
if (failures > 0) process.exit(1);
