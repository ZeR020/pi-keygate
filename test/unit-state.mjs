// =============================================================================
// unit-state.mjs — separate atomic runtime state store
// =============================================================================
// Run: node test/unit-state.mjs
// =============================================================================

import fs from "node:fs";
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
import { join, relative } from "node:path";
import { syncBuiltinESMExports } from "node:module";

const {
	statePath,
	loadState,
	saveActive,
	markExhausted,
	clearExhausted,
	clearAllActive,
	renameStateEntry,
	keyFingerprint,
} = await import("../src/state.ts");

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

	// M10: the state lock waits long enough for a short concurrent writer.
	{
		const { spawn } = await import("node:child_process");
		const waitStateFile = join(baseDir, "wait-state.json");
		writeFileSync(waitStateFile, JSON.stringify(emptyState(), null, 2) + "\n", { mode: 0o600 });
		const waitLock = `${waitStateFile}.lock`;
		const holder = spawn(
			process.execPath,
			["-e", `setTimeout(() => { try { require("node:fs").unlinkSync(process.argv[1]); } catch {} }, 60)`, waitLock],
			{ stdio: "ignore" },
		);
		writeFileSync(waitLock, `${holder.pid}:wait\n`, { mode: 0o600 });
		const waited = markExhausted("fireworks", "A", record, waitStateFile);
		check(
			"M10 state: a 60ms concurrent lock holder is waited out",
			waited.ok === true &&
				loadState(waitStateFile).state.providers.fireworks?.exhausted?.A !== undefined,
			JSON.stringify(waited),
		);
		rmSync(waitLock, { force: true });
	}


	// Wave 9 #4: age alone never makes a live owner's lock stale.
	for (const [kind, payload, recoverable] of [
		["live", `${process.pid}:wave9\n`, false],
		["dead", "99999999\n", true],
		["corrupt", "not-a-pid\n", true],
	]) {
		const file = join(baseDir, `wave9-${kind}-lock.json`);
		const lock = `${file}.lock`;
		const seed = JSON.stringify(emptyState(), null, 2) + "\n";
		writeFileSync(file, seed, { mode: 0o600 });
		writeFileSync(lock, payload, { mode: 0o600 });
		const old = new Date(Date.now() - 10_000);
		fs.utimesSync(lock, old, old);
		const result = markExhausted("fireworks", "A", record, file);
		const lockAfter = existsSync(lock) ? readFileSync(lock, "utf8") : "missing";
		check(
			`state ${kind} owner with expired mtime is ${recoverable ? "recovered" : "refused without takeover"}`,
			recoverable
				? result.ok === true && loadState(file).state.providers.fireworks?.exhausted?.A !== undefined && lockAfter === "missing"
				: result.ok === false && /locked/i.test(result.error) && readFileSync(file, "utf8") === seed && lockAfter === payload,
			JSON.stringify({ result, lockAfter, changed: readFileSync(file, "utf8") !== seed }),
		);
		rmSync(lock, { force: true });
	}

	// Wave 8 #7: a stale observation must never delete a replacement live lock.
	{
		const raceState = join(baseDir, "stale-lock-race.json");
		const raceLock = `${raceState}.lock`;
		const raceSeed = JSON.stringify(emptyState(), null, 2) + "\n";
		writeFileSync(raceState, raceSeed, { mode: 0o600 });
		writeFileSync(raceLock, "99999999\n", { mode: 0o600 });
		const old = new Date(Date.now() - 10_000);
		fs.utimesSync(raceLock, old, old);
		const originalStat = fs.statSync;
		const otherPid = process.ppid;
		let hooked = false;
		fs.statSync = (target, ...args) => {
			if (target === raceLock && !hooked) {
				hooked = true;
				const stale = originalStat(target, ...args);
				fs.rmSync(raceLock, { force: true });
				fs.writeFileSync(raceLock, `${otherPid}\n`, { mode: 0o600 });
				return stale;
			}
			return originalStat(target, ...args);
		};
		syncBuiltinESMExports();
		let raced;
		try {
			raced = markExhausted("fireworks", "A", record, raceState);
		} finally {
			fs.statSync = originalStat;
			syncBuiltinESMExports();
		}
		check(
			"state stale-lock takeover preserves a newly acquired replacement lock",
			hooked && raced.ok === false && /locked/i.test(raced.error) && readFileSync(raceState, "utf8") === raceSeed &&
				existsSync(raceLock) && readFileSync(raceLock, "utf8") === `${otherPid}\n` && !existsSync(`${raceLock}.reclaim`),
			JSON.stringify({ hooked, raced, lock: existsSync(raceLock) ? readFileSync(raceLock, "utf8") : "missing" }),
		);
		rmSync(raceLock, { force: true });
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

		// M9: a record says which pool kind wrote it, so an API-key exhaustion can never bench
		// an OAuth account that reuses the entry name.
		const kindFile = join(baseDir, "pool-kind-state.json");
		markExhausted("p", "A", { at: 7, reason: "402 credits depleted", status: 402, fingerprint, pool: "keys" }, kindFile);
		markExhausted("p", "B", { at: 8, reason: "subscription window" }, kindFile);
		const kinds = loadState(kindFile).state.providers.p?.exhausted;
		check(
			"the pool kind an exhaustion record belongs to round-trips",
			kinds?.A?.pool === "keys" && kinds?.B?.pool === undefined,
			JSON.stringify(kinds),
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

	// Wave 8 #9: exclusive creation refuses a colliding symlink and retries safely.
	{
		const exclusiveDir = mkdtempSync(join(baseDir, "exclusive-"));
		const exclusiveState = join(exclusiveDir, "state.json");
		const victim = join(exclusiveDir, "victim.txt");
		writeFileSync(exclusiveState, JSON.stringify(emptyState(), null, 2) + "\n", { mode: 0o600 });
		writeFileSync(victim, "VICTIM-DO-NOT-TOUCH", { mode: 0o644 });
		const originalOpen = fs.openSync;
		const originalWrite = fs.writeFileSync;
		let collided;
		const injectCollision = (target) => {
			if (collided === undefined && typeof target === "string" && target.startsWith(`${exclusiveState}.${process.pid}.`) && target.endsWith(".keygate.tmp")) {
				collided = target;
				fs.symlinkSync(victim, target);
			}
		};
		fs.openSync = (target, ...args) => { injectCollision(target); return originalOpen(target, ...args); };
		fs.writeFileSync = (target, ...args) => { injectCollision(target); return originalWrite(target, ...args); };
		syncBuiltinESMExports();
		let result;
		try {
			result = saveActive("fireworks", "A", exclusiveState);
		} finally {
			fs.openSync = originalOpen;
			fs.writeFileSync = originalWrite;
			syncBuiltinESMExports();
		}
		check(
			"state temp collision is exclusive, randomized, and never follows a symlink",
			collided !== undefined && /\.[0-9a-f]{12}\.keygate\.tmp$/.test(collided) && result.ok === true &&
				loadState(exclusiveState).state.providers.fireworks?.active === "A" &&
				existsSync(collided) && fs.lstatSync(collided).isSymbolicLink() && readFileSync(victim, "utf8") === "VICTIM-DO-NOT-TOUCH" &&
				readdirSync(exclusiveDir).filter((name) => name.startsWith("state.json.") && name.endsWith(".keygate.tmp")).length === 1,
			JSON.stringify({ collided, result, victim: readFileSync(victim, "utf8") }),
		);
		if (collided) rmSync(collided, { force: true });
	}

	// Wave 8 #9: a partial write is tracked and cleaned even when writeFileSync throws.
	{
		const partialDir = mkdtempSync(join(baseDir, "partial-"));
		const partialState = join(partialDir, "state.json");
		const partialSeed = JSON.stringify(emptyState(), null, 2) + "\n";
		writeFileSync(partialState, partialSeed, { mode: 0o600 });
		const originalWrite = fs.writeFileSync;
		let injected = false;
		fs.writeFileSync = (target, ...args) => {
			const isTemp = typeof target === "number" || (typeof target === "string" && target.startsWith(`${partialState}.${process.pid}.`) && target.endsWith(".keygate.tmp"));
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
			result = saveActive("fireworks", "A", partialState);
		} finally {
			fs.writeFileSync = originalWrite;
			syncBuiltinESMExports();
		}
		const leftovers = readdirSync(partialDir).filter((name) => name.startsWith("state.json.") && name.endsWith(".keygate.tmp"));
		check(
			"state partial-write failure removes the owned temp and preserves the original",
			injected && result.ok === false && /ENOSPC/.test(result.error) && readFileSync(partialState, "utf8") === partialSeed && leftovers.length === 0,
			JSON.stringify({ injected, result, leftovers }),
		);
	}

	// ------------------------------------------------------------------------
	// M7: a relative state path must not strand its own lock, and a release whose
	// guard cannot be taken must not strand the lock either
	// ------------------------------------------------------------------------
	{
		const rel = `./${join(relative(process.cwd(), baseDir), "m7-relative.json")}`;
		const first = saveActive("fireworks", "key-1", rel);
		const second = saveActive("fireworks", "key-2", rel);
		check(
			"M7: a relative state path can be written twice in a row",
			first.ok === true && second.ok === true && loadState(rel).state.providers.fireworks?.active === "key-2",
			JSON.stringify({ rel, first, second, state: loadState(rel).state }),
		);
		const leftovers = readdirSync(baseDir).filter((name) => name.startsWith("m7-relative.json.lock"));
		check("M7: ...and neither the lock nor a reclaim guard is left behind", leftovers.length === 0, JSON.stringify(leftovers));

		// A live foreign guard next to the lock makes the release guard unobtainable.
		const guarded = join(baseDir, "m7-guarded.json");
		writeFileSync(guarded, JSON.stringify(emptyState(), null, 2) + "\n", { mode: 0o600 });
		const guardFile = `${guarded}.lock.reclaim.${process.pid}.foreign`;
		writeFileSync(guardFile, `${process.pid}:foreign\n`, { mode: 0o600 });
		const g1 = saveActive("fireworks", "key-1", guarded);
		const g2 = saveActive("fireworks", "key-2", guarded);
		check(
			"M7: a release whose reclaim guard cannot be taken still frees its own lock",
			g1.ok === true && g2.ok === true && loadState(guarded).state.providers.fireworks?.active === "key-2" && !existsSync(`${guarded}.lock`) && existsSync(guardFile),
			JSON.stringify({ g1, g2, lock: existsSync(`${guarded}.lock`) }),
		);
		rmSync(guardFile, { force: true });
	}

	// ------------------------------------------------------------------------
	// M8: only a state file keygate recognizes is ever modified
	// ------------------------------------------------------------------------
	{
		const unrelated = [
			["an unrelated object", JSON.stringify({ tokens: { openai: { type: "oauth", access: "a", refresh: "r", expires: 1 } }, note: "keep me" }, null, 2)],
			["a newer version", JSON.stringify({ version: 2, providers: { fireworks: { active: "key-1" } } }, null, 2)],
			["an empty object", "{}"],
		];
		for (const [label, content] of unrelated) {
			const file = join(baseDir, `m8-${label.replace(/\s+/g, "-")}.json`);
			writeFileSync(file, content, { mode: 0o600 });
			const loaded = loadState(file);
			const saved = saveActive("fireworks", "key-1", file);
			check(
				`M8: ${label} is not keygate state — refused, bytes untouched`,
				loaded.corrupt === true &&
					deepEqual(loaded.state, emptyState()) &&
					saved.ok === false &&
					typeof saved.error === "string" &&
					readFileSync(file, "utf-8") === content,
				JSON.stringify({ loaded, saved }),
			);
		}
		const current = join(baseDir, "m8-v1.json");
		writeFileSync(current, JSON.stringify({ version: 1, providers: {} }) + "\n", { mode: 0o600 });
		const written = saveActive("fireworks", "key-1", current);
		check(
			"M8: a version-1 state file is still writable",
			written.ok === true && loadState(current).state.providers.fireworks?.active === "key-1",
			JSON.stringify(written),
		);
	}

	// ------------------------------------------------------------------------
	// useStoredLoginFirst: pi's stored /login key records its own exhaustion
	// ------------------------------------------------------------------------
	{
		const file = join(baseDir, "login-record.json");
		const secret = "opaque-login-key-9f3a";
		const record = {
			at: 1_700_000_000_000,
			reason: "insufficient credits",
			pool: "login",
			status: 402,
			fingerprint: keyFingerprint(secret),
		};
		const saved = markExhausted("fireworks", "__stored_login__", record, file);
		const loaded = loadState(file).state;
		check(
			'login: a pool "login" exhaustion record round-trips with its fingerprint',
			saved.ok === true && deepEqual(loaded.providers.fireworks?.exhausted?.["__stored_login__"], record),
			JSON.stringify({ saved, loaded }),
		);
		check(
			"login: ...and the state file never holds the key itself",
			!readFileSync(file, "utf8").includes(secret),
		);
		const unknown = markExhausted("fireworks", "A", { at: 1, reason: "x", pool: "weird" }, file);
		check(
			"login: an unknown pool kind is still dropped from a record",
			unknown.ok === true && loadState(file).state.providers.fireworks?.exhausted?.A?.pool === undefined,
			JSON.stringify(loadState(file).state.providers.fireworks?.exhausted?.A),
		);
		const cleared = clearExhausted("fireworks", "__stored_login__", file);
		check(
			"login: re-enabling by name clears only the /login record",
			cleared.ok === true &&
				cleared.cleared === 1 &&
				loadState(file).state.providers.fireworks?.exhausted?.["__stored_login__"] === undefined &&
				loadState(file).state.providers.fireworks?.exhausted?.A !== undefined,
			JSON.stringify({ cleared, state: loadState(file).state }),
		);
	}
	// ------------------------------------------------------------------------
	// M6/M7 storage review regressions: __proto__ safety and strict v1 validation
	// ------------------------------------------------------------------------
	{
		const protoFile = join(baseDir, "proto-state.json");
		const protoRecord = { at: 10, reason: "402 credits depleted", status: 402, pool: "keys" };
		const saveProto = saveActive("__proto__", "active-entry", protoFile);
		const markProto = markExhausted("__proto__", "__proto__", protoRecord, protoFile);
		const protoLoaded = loadState(protoFile).state;
		const protoProvider = protoLoaded.providers["__proto__"];
		check(
			"M6 state: __proto__ provider and entry names stay own properties without polluting Object.prototype",
			saveProto.ok === true &&
				markProto.ok === true &&
				Object.hasOwn(protoLoaded.providers, "__proto__") &&
				protoProvider?.active === "active-entry" &&
				Object.hasOwn(protoProvider?.exhausted ?? {}, "__proto__") &&
				protoProvider?.exhausted?.["__proto__"]?.reason === "402 credits depleted" &&
				!Object.hasOwn(Object.prototype, "active") &&
				Object.getPrototypeOf(protoLoaded.providers) === null,
			JSON.stringify({ saveProto, markProto, protoLoaded, polluted: Object.hasOwn(Object.prototype, "active") }),
		);
		const clearProto = clearExhausted("__proto__", "__proto__", protoFile);
		const clearedProtoState = loadState(protoFile).state;
		check(
			"M6 state: clearing a __proto__ exhaustion record clears only that own entry",
			clearProto.ok === true &&
				clearProto.cleared === 1 &&
				clearedProtoState.providers["__proto__"]?.exhausted === undefined &&
				clearedProtoState.providers["__proto__"]?.active === "active-entry",
			JSON.stringify({ clearProto, clearedProtoState }),
		);
		const protoJsonFile = join(baseDir, "proto-json-state.json");
		const protoJson =
			'{"version":1,"providers":{"__proto__":{"active":"x","exhausted":{"__proto__":{"at":1,"reason":"r"}}}}}\n';
		writeFileSync(protoJsonFile, protoJson, { mode: 0o600 });
		const protoJsonLoaded = loadState(protoJsonFile);
		check(
			"M6 state: a loaded state file with __proto__ keys is parsed into own properties safely",
			protoJsonLoaded.corrupt === false &&
				Object.hasOwn(protoJsonLoaded.state.providers, "__proto__") &&
				Object.hasOwn(protoJsonLoaded.state.providers["__proto__"]?.exhausted ?? {}, "__proto__") &&
				!Object.hasOwn(Object.prototype, "active"),
			JSON.stringify(protoJsonLoaded),
		);

		const strictCases = [
			["an unrelated version-1 object", JSON.stringify({ version: 1, unrelated: "keep me" }) + "\n"],
			["a version-1 object without providers", JSON.stringify({ version: 1 }) + "\n"],
			["a version-1 object with non-object providers", JSON.stringify({ version: 1, providers: null }) + "\n"],
		];
		for (const [label, content] of strictCases) {
			const strictFile = join(baseDir, `strict-${label.replace(/\s+/g, "-")}.json`);
			writeFileSync(strictFile, content, { mode: 0o600 });
			const loadedStrict = loadState(strictFile);
			const savedStrict = saveActive("fireworks", "key-1", strictFile);
			check(
				`M7 state: ${label} is rejected and left byte-for-byte untouched`,
				loadedStrict.corrupt === true &&
					deepEqual(loadedStrict.state, emptyState()) &&
					savedStrict.ok === false &&
					typeof savedStrict.error === "string" &&
					readFileSync(strictFile, "utf-8") === content,
				JSON.stringify({ loadedStrict, savedStrict }),
			);
		}
	}

	// -----------------------------------------------------------------------
	// v0.2.4: renameStateEntry preserves active pointer and exhaustion records
	// -----------------------------------------------------------------------
	{
		const renameFile = join(baseDir, "rename-state.json");
		saveActive("fireworks", "key-1", renameFile);
		markExhausted("fireworks", "key-1", { at: 100, reason: "402 credits depleted", status: 402, pool: "keys" }, renameFile);
		markExhausted("fireworks", "key-2", { at: 200, reason: "402 balance empty", status: 402, pool: "keys" }, renameFile);
		const renamed = renameStateEntry("fireworks", "key-1", "prod", renameFile);
		const after = loadState(renameFile).state.providers.fireworks;
		check(
			"renameStateEntry updates active pointer and moves exhaustion record without touching sibling entries",
			renamed.ok === true &&
				after?.active === "prod" &&
				after?.exhausted?.prod?.reason === "402 credits depleted" &&
				after?.exhausted?.["key-1"] === undefined &&
				after?.exhausted?.["key-2"]?.reason === "402 balance empty",
			JSON.stringify(after),
		);
		const noop = renameStateEntry("fireworks", "prod", "prod", renameFile);
		check("renameStateEntry with identical name is a no-op", noop.ok === true);
		const missing = renameStateEntry("nope", "a", "b", renameFile);
		check("renameStateEntry on missing provider is a no-op", missing.ok === true);
	}
} finally {
	restoreEnv();
	rmSync(baseDir, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} state checks pass`);
if (failures > 0) process.exit(1);
