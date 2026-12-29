#!/usr/bin/env node
// Focused unit tests for Task 5 rotation/lease/quota/notification fixes.
// Run: node test/unit-rotation-lease.mjs

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NOW = 1_800_000_000_000;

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

const leaseHome = fs.mkdtempSync(join(tmpdir(), "kg-unit-rotation-lease-"));
const sharedDir = fs.mkdtempSync(join(tmpdir(), "kg-unit-claim-"));
process.env.PI_CODING_AGENT_DIR = leaseHome;

try {
	const rotation = await import("../src/rotation.ts");
	const quota = await import("../src/quota.ts");
	const probe = await import("../src/quota-probe.ts");
	const notification = await import("../src/notification.ts");
	const lease = await import("../src/lease.ts");
	const { leaseDir } = await import("../src/config.ts");

	// -----------------------------------------------------------------------
	// rotation.ts — wrap-around, persistent exhaustion, urgency, quota-first
	// -----------------------------------------------------------------------
	const states = rotation.initKeyStates([
		{ name: "A", value: "sk-a" },
		{ name: "B", value: "sk-b" },
		{ name: "C", value: "sk-c" },
	]);
	check(
		"pickNextKey: preferredIndex 3 wraps to index 0 (not index 1)",
		rotation.pickNextKey(states, 3, NOW) === 0,
		String(rotation.pickNextKey(states, 3, NOW)),
	);
	check(
		"pickNextKey: preferredIndex 4 wraps to index 1",
		rotation.pickNextKey(states, 4, NOW) === 1,
		String(rotation.pickNextKey(states, 4, NOW)),
	);
	check(
		"pickNextKey: a negative preferredIndex clamps to the start entry (0)",
		rotation.pickNextKey(states, -1, NOW) === 0 && rotation.pickNextKey(states, -3, NOW) === 0,
		`${rotation.pickNextKey(states, -1, NOW)}/${rotation.pickNextKey(states, -3, NOW)}`,
	);
	check(
		"pickNextKey: every negative preferredIndex clamps to zero rather than wrapping",
		[-1, -2, -3, -4, -6, -7].every((index) => rotation.pickNextKey(states, index, NOW) === 0),
	);
	const negativeLeased = rotation.initKeyStates(states);
	check(
		"pickNextKey: negative clamp scans forward through a lease",
		rotation.pickNextKey(negativeLeased, -1, NOW, new Set([0])) === 1,
		String(rotation.pickNextKey(negativeLeased, -1, NOW, new Set([0]))),
	);
	check(
		"pickNextKey: negative clamp scans forward through an exclusion",
		rotation.pickNextKey(negativeLeased, -1, NOW, undefined, (state) => state.name === "A") === 1,
		String(rotation.pickNextKey(negativeLeased, -1, NOW, undefined, (state) => state.name === "A")),
	);
	check("pickNextKey: negative preferredIndex handles an empty pool", rotation.pickNextKey([], -1, NOW) === -1);

	const exhausted = rotation.initKeyStates([
		{ name: "A", value: "sk-a" },
		{ name: "B", value: "sk-b" },
		{ name: "C", value: "sk-c" },
	]);
	exhausted[0].exhausted = { at: NOW, reason: "402 credits depleted", status: 402 };
	check("isAvailable: a persistently exhausted entry is unavailable", rotation.isAvailable(exhausted[0], NOW) === false);
	check("pickNextKey: skips persistently exhausted entries", rotation.pickNextKey(exhausted, 0, NOW) === 1);
	for (const state of exhausted) {
		state.exhausted = { at: NOW, reason: "402 credits depleted", status: 402 };
	}
	check(
		"pickNextKey: returns -1 when every entry is persistently exhausted",
		rotation.pickNextKey(exhausted, 0, NOW) === -1 && rotation.pickNextKey(exhausted, -2, NOW) === -1,
		String(rotation.pickNextKey(exhausted, 0, NOW)),
	);
	const mixed = rotation.initKeyStates([
		{ name: "A", value: "sk-a" },
		{ name: "B", value: "sk-b" },
		{ name: "C", value: "sk-c" },
	]);
	mixed[0].exhausted = { at: NOW, reason: "402", status: 402 };
	mixed[1].cooldownUntil = NOW + 5000;
	mixed[2].cooldownUntil = NOW + 10_000;
	check(
		"pickNextKey: soonest-cooldown fallback never picks an exhausted entry",
		rotation.pickNextKey(mixed, 0, NOW) === 1,
		String(rotation.pickNextKey(mixed, 0, NOW)),
	);

	const win = { id: "w", kind: "window", unit: "percent", usedPct: 10, resetAt: NOW + 60_000 };
	const cnt = { id: "c", kind: "count", unit: "count", used: 3, resetAt: NOW + 120_000 };
	const ab = rotation.compareQuotaUrgency(win, cnt, NOW);
	const ba = rotation.compareQuotaUrgency(cnt, win, NOW);
	check(
		"compareQuotaUrgency: window/count comparison is antisymmetric",
		!Number.isNaN(ab) && !Number.isNaN(ba) && ab === -ba && ab < 0 && ba > 0,
		`ab=${ab} ba=${ba}`,
	);
	const balUndefA = { id: "a", kind: "balance", unit: "usd" };
	const balUndefB = { id: "b", kind: "balance", unit: "usd" };
	const ua = rotation.compareQuotaUrgency(balUndefA, balUndefB, NOW);
	const ub = rotation.compareQuotaUrgency(balUndefB, balUndefA, NOW);
	check(
		"compareQuotaUrgency: two balances without remaining compare 0, never NaN",
		ua === 0 && ub === 0 && !Number.isNaN(ua),
		`ua=${ua} ub=${ub}`,
	);

	const quotaStates = rotation.initKeyStates([
		{ name: "spent", value: "sk-spent" },
		{ name: "live", value: "sk-live" },
	]);
	const balanceSnap = (extra) => ({
		buckets: [{ id: "bal", kind: "balance", unit: "usd", ...extra }],
		primary: "bal",
		source: "endpoint",
		fetchedAt: NOW,
	});
	const spentWindowSnap = (resetAt) => ({
		buckets: [{ id: "win", kind: "window", unit: "percent", usedPct: 100, exhausted: true, ...(resetAt === undefined ? {} : { resetAt }) }],
		primary: "win",
		source: "endpoint",
		fetchedAt: NOW - 120_000,
	});
	quotaStates[0].quota = balanceSnap({ remaining: 50, exhausted: true });
	quotaStates[1].quota = balanceSnap({ remaining: 10 });
	check(
		"quota-first: skips an exhausted balance even when its remaining is larger",
		rotation.pickStrategyNext(quotaStates, 0, "quota-first", NOW) === 1,
		String(rotation.pickStrategyNext(quotaStates, 0, "quota-first", NOW)),
	);
	quotaStates[0].quota = balanceSnap({ remaining: 0 });
	const fallbackStates = rotation.initKeyStates([
		{ name: "current", value: "sk-current" },
		{ name: "spent", value: "sk-spent" },
		{ name: "next", value: "sk-next" },
	]);
	fallbackStates[1].quota = balanceSnap({ remaining: 0 });
	check(
		"quota-first: zero-balance fallback skips the spent entry and picks the next non-spent key",
		rotation.pickStrategyNext(fallbackStates, 0, "quota-first", NOW) === 2,
		String(rotation.pickStrategyNext(fallbackStates, 0, "quota-first", NOW)),
	);
	fallbackStates[1].quota = balanceSnap({ remaining: 25, exhausted: true });
	check(
		"quota-first: exhausted:true balance fallback is also skipped without a reset time",
		rotation.pickStrategyNext(fallbackStates, 0, "quota-first", NOW) === 2,
		String(rotation.pickStrategyNext(fallbackStates, 0, "quota-first", NOW)),
	);
	fallbackStates[1].quota = balanceSnap({ remaining: 2 });
	fallbackStates[2].quota = balanceSnap({ remaining: 0 });
	check(
		"quota-first: a healthy balance still wins ranking over a spent one",
		rotation.pickStrategyNext(fallbackStates, 0, "quota-first", NOW) === 1,
		String(rotation.pickStrategyNext(fallbackStates, 0, "quota-first", NOW)),
	);

	// Wave 8 #6: recovered windows re-enter fallback; permanent balances stay excluded.
	{
		const recovered = rotation.initKeyStates([{ name: "dead", value: "sk-dead" }, { name: "window", value: "sk-window" }]);
		recovered[0].quota = balanceSnap({ remaining: 0 });
		recovered[1].quota = spentWindowSnap(NOW - 60_000);
		recovered[1].quotaExhaustedUntil = NOW - 1;
		check(
			"quota-first: expired spent window re-enters fallback",
			rotation.pickStrategyNext(recovered, 0, "quota-first", NOW) === 1,
			String(rotation.pickStrategyNext(recovered, 0, "quota-first", NOW)),
		);
	}
	{
		const benchExpired = rotation.initKeyStates([{ name: "dead", value: "sk-dead" }, { name: "window", value: "sk-window" }]);
		benchExpired[0].quota = balanceSnap({ remaining: 0 });
		benchExpired[1].quota = spentWindowSnap(NOW + 3_600_000);
		benchExpired[1].quotaExhaustedUntil = NOW - 1;
		check(
			"quota-first: spent window re-enters fallback after its bench deadline",
			rotation.pickStrategyNext(benchExpired, 0, "quota-first", NOW) === 1,
			String(rotation.pickStrategyNext(benchExpired, 0, "quota-first", NOW)),
		);
	}
	{
		const activeBench = rotation.initKeyStates([{ name: "dead", value: "sk-dead" }, { name: "window", value: "sk-window" }]);
		activeBench[0].quota = balanceSnap({ remaining: 0 });
		activeBench[1].quota = spentWindowSnap(NOW + 3_600_000);
		activeBench[1].quotaExhaustedUntil = NOW + 60_000;
		check(
			"quota-first: still-depleted window with an active bench stays excluded",
			rotation.pickStrategyNext(activeBench, 0, "quota-first", NOW) === -1,
			String(rotation.pickStrategyNext(activeBench, 0, "quota-first", NOW)),
		);
		activeBench[1].quota = spentWindowSnap(undefined);
		activeBench[1].quotaExhaustedUntil = 0;
		check(
			"quota-first: spent window with no recovery instant stays excluded",
			rotation.pickStrategyNext(activeBench, 0, "quota-first", NOW) === -1,
			String(rotation.pickStrategyNext(activeBench, 0, "quota-first", NOW)),
		);
	}
	const noExpiry = rotation.initAccountStates([{ name: "A" }, { name: "B" }, { name: "C" }]);
	check(
		"stalest-first: no expiry fallback advances from (currentIndex + 1) % length",
		rotation.pickStrategyNext(noExpiry, 0, "stalest-first", NOW) === 1,
		String(rotation.pickStrategyNext(noExpiry, 0, "stalest-first", NOW)),
	);
	check(
		"stalest-first: no expiry fallback at index 1 picks index 2",
		rotation.pickStrategyNext(noExpiry, 1, "stalest-first", NOW) === 2,
		String(rotation.pickStrategyNext(noExpiry, 1, "stalest-first", NOW)),
	);
	check(
		"strategies: unset currentIndex -1 starts at the first entry",
		rotation.pickStrategyNext(states, -1, "round-robin", NOW) === 0 &&
			rotation.pickStrategyNext(noExpiry, -1, "stalest-first", NOW) === 0 &&
			rotation.pickStrategyNext(noExpiry, -1, "quota-first", NOW) === 0,
	);
	const negativeFirstBlocked = rotation.initKeyStates(states);
	negativeFirstBlocked[0].exhausted = { at: NOW, reason: "402", status: 402 };
	check(
		"round-robin: unset currentIndex -1 scans past an unavailable first entry",
		rotation.pickStrategyNext(negativeFirstBlocked, -1, "round-robin", NOW) === 1,
		String(rotation.pickStrategyNext(negativeFirstBlocked, -1, "round-robin", NOW)),
	);

	// M6: selection is enforcement — it reads the declared primary only, and an explicit
	// provider verdict outranks the numbers.
	{
		const secondaryOnly = {
			buckets: [{ id: "daily", kind: "window", unit: "percent", usedPct: 100, exhausted: true, resetAt: NOW + 3_600_000 }],
			primary: "weekly",
			source: "headers",
			fetchedAt: NOW,
		};
		const borrowed = rotation.initKeyStates([{ name: "a", value: "sk-a" }, { name: "b", value: "sk-b" }]);
		borrowed[0].quota = secondaryOnly;
		borrowed[1].quota = secondaryOnly;
		check(
			"M6: quota-first never excludes an entry on a spent secondary bucket the config did not nominate",
			rotation.pickStrategyNext(borrowed, 0, "quota-first", NOW) === 1,
			String(rotation.pickStrategyNext(borrowed, 0, "quota-first", NOW)),
		);

		const explicitNo = {
			buckets: [{ id: "win", kind: "window", unit: "percent", usedPct: 100, exhausted: false, resetAt: NOW + 600_000 }],
			primary: "win",
			source: "endpoint",
			fetchedAt: NOW,
		};
		const half = {
			buckets: [{ id: "win", kind: "window", unit: "percent", usedPct: 50, resetAt: NOW + 1_200_000 }],
			primary: "win",
			source: "endpoint",
			fetchedAt: NOW,
		};
		const verdicts = rotation.initKeyStates([{ name: "full", value: "sk-full" }, { name: "half", value: "sk-half" }]);
		verdicts[0].quota = explicitNo;
		verdicts[1].quota = half;
		check(
			"M6: quota-first spends an entry the provider explicitly calls unexhausted, even at 100% used",
			rotation.pickStrategyNext(verdicts, 0, "quota-first", NOW) === 0,
			String(rotation.pickStrategyNext(verdicts, 0, "quota-first", NOW)),
		);
	}
	const originalRandom = Math.random;
	Math.random = () => 0;
	try {
		check("random: unset currentIndex -1 never returns -1 with candidates", rotation.pickStrategyNext(states, -1, "random", NOW) === 0);
	} finally {
		Math.random = originalRandom;
	}
	check("matchProvider is removed", rotation.matchProvider === undefined);
	check("waitForNextKey is removed", rotation.waitForNextKey === undefined);

	// -----------------------------------------------------------------------
	// quota.ts — anchored parseDuration
	// -----------------------------------------------------------------------
	check(
		"parseDuration: an ISO instant does not parse as a duration",
		quota.parseDuration("2026-01-15T10:00:00Z", NOW) === undefined,
		String(quota.parseDuration("2026-01-15T10:00:00Z", NOW)),
	);
	check(
		"parseDuration: a negative prefix is rejected",
		quota.parseDuration("-5s", NOW) === undefined,
		String(quota.parseDuration("-5s", NOW)),
	);
	check(
		"parseDuration: a valid full duration still parses",
		quota.parseDuration("6m0s", NOW) === NOW + 6 * 60_000 &&
			quota.parseDuration("1h30m", NOW) === NOW + 90 * 60_000,
	);
	check(
		"parseDuration: trailing junk is not partially parsed",
		quota.parseDuration("1h junk", NOW) === undefined,
		String(quota.parseDuration("1h junk", NOW)),
	);
	check("pickValue is removed", quota.pickValue === undefined);
	check("scalePercent is removed", quota.scalePercent === undefined);
	check("clampPercent is removed", quota.clampPercent === undefined);
	check("quota-probe stale re-exports are removed", probe.endpointTimeout === undefined && probe.endpointTtl === undefined && probe.interpolate === undefined);

	// -----------------------------------------------------------------------
	// quota-probe.ts — header precedence and case-insensitive Content-Type
	// -----------------------------------------------------------------------
	const req = probe.buildRequest(
		{
			providerId: "p",
			poolKind: "keys",
			entry: { name: "k", value: "sk-secret" },
			cfg: {
				from: "endpoint",
				endpoint: {
					url: "https://example.test/usage",
					method: "POST",
					body: { hello: "world" },
					headers: {
						Authorization: "Custom explicit",
						"content-type": "application/vnd.test+json",
					},
				},
				quotas: [],
			},
		},
		{},
	);
	check(
		"buildRequest: explicit Authorization overrides the generated auth header",
		req?.init.headers.Authorization === "Custom explicit",
		JSON.stringify(req?.init.headers),
	);
	const contentTypeKeys = Object.keys(req?.init.headers ?? {}).filter((name) => name.toLowerCase() === "content-type");
	check(
		"buildRequest: lowercase content-type is honored and not duplicated",
		contentTypeKeys.length === 1 && req?.init.headers[contentTypeKeys[0]] === "application/vnd.test+json",
		JSON.stringify(req?.init.headers),
	);

	// -----------------------------------------------------------------------
	// notification.ts — maskKey, keygate branding, remainingLive, routine gate
	// -----------------------------------------------------------------------
	if (typeof notification.maskKey === "function") {
		check(
			"maskKey: keeps only the last four characters behind bullets",
			notification.maskKey("sk-abcdef1234") === "••••1234",
			String(notification.maskKey("sk-abcdef1234")),
		);
	} else {
		check("maskKey is exported", false);
	}
	const notified = [];
	const fakeUi = { notify: (message, severity) => notified.push([message, severity]) };
	notification.notifyRotation(
		fakeUi,
		{ provider: "gan", fromKey: "key-1", toKey: "key-2", reason: "quota", status: 402, attempt: 1, remainingLive: 3 },
		"all",
	);
	check(
		"notifyRotation: keygate branding, reason and remaining live count",
		notified.length === 1 &&
			notified[0][0] === "🔑 keygate: gan key-1 → key-2 (quota, 3 left)" &&
			notified[0][1] === "warning",
		JSON.stringify(notified),
	);
	notified.length = 0;
	notification.notifyOverloaded(fakeUi, "gan", 30_000, "all");
	check(
		"notifyOverloaded: keygate branding",
		notified.length === 1 && notified[0][0].startsWith("🔑 keygate: gan overloaded"),
		JSON.stringify(notified),
	);
	notified.length = 0;
	notification.notifyExhausted(fakeUi, "gan", ["A", "B"], "keys");
	check(
		"notifyExhausted: keygate branding",
		notified.length === 1 && notified[0][0].startsWith("🔑 keygate: gan"),
		JSON.stringify(notified),
	);
	notified.length = 0;
	notification.notifyAdvance(
		fakeUi,
		{ provider: "gan", fromKey: "k1", toKey: "k2", strategy: "round-robin" },
		"all",
	);
	check(
		"notifyAdvance: keygate branding",
		notified.length === 1 && notified[0][0].startsWith("🔑 keygate: gan"),
		JSON.stringify(notified),
	);
	if (typeof notification.isRoutineNotifiable === "function") {
		check(
			"isRoutineNotifiable: only the default/all level is notifiable",
			notification.isRoutineNotifiable("all") === true &&
				notification.isRoutineNotifiable(undefined) === true &&
				notification.isRoutineNotifiable("quiet") === false &&
				notification.isRoutineNotifiable("silent") === false,
		);
	} else {
		check("isRoutineNotifiable is exported", false);
	}
	check(
		"overloadIsNotifiable/advanceIsNotifiable are removed",
		notification.overloadIsNotifiable === undefined && notification.advanceIsNotifiable === undefined,
	);

	// -----------------------------------------------------------------------
	// lease.ts — safeName dot escaping, shared claim/release, race guards
	// -----------------------------------------------------------------------
	check("safeName: escapes dots so they cannot collide with the separator", lease.safeName("a.b") === "a%2eb", lease.safeName("a.b"));

	const dir = leaseDir();
	fs.mkdirSync(dir, { recursive: true });
	const otherPid = process.ppid;
	const collisionFile = join(dir, `${lease.safeName("a")}.${lease.safeName("b.c")}.lease`);
	fs.writeFileSync(collisionFile, `${otherPid}\n`);
	const collided = lease.leasedByOthers("a", ["b.c"]);
	check("safeName: provider/entry dot collision is impossible", collided.size === 1 && collided.has(0), JSON.stringify([...collided]));
	// A file named using the old unescaped delimiter must not be mistaken for the escaped entry.
	fs.writeFileSync(join(dir, "a.b.c.lease"), `${otherPid}\n`);
	const collidedAfterOld = lease.leasedByOthers("a.b", ["c"]);
	check(
		"safeName: old dot-delimited file does not satisfy a dotted provider/entry pair",
		collidedAfterOld.size === 0,
		JSON.stringify([...collidedAfterOld]),
	);

	// Shared claimFile/releaseFile primitives.
	if (typeof lease.claimFile === "function" && typeof lease.releaseFile === "function") {
		const sharedFile = join(sharedDir, "shared.claim");
		const c1 = lease.claimFile(sharedFile, 5000);
		check("claimFile: acquires an absent claim", c1 === "acquired", String(c1));
		const c2 = lease.claimFile(sharedFile, 5000, { pid: otherPid });
		check("claimFile: another live pid sees held", c2 === "held", String(c2));
		lease.releaseFile(sharedFile, { pid: otherPid });
		check("releaseFile: never removes another process's claim", fs.existsSync(sharedFile));
		lease.releaseFile(sharedFile);
		check("releaseFile: removes the caller's own claim", !fs.existsSync(sharedFile));
	} else {
		check("claimFile and releaseFile are exported", false);
	}

	// A young 0-byte claim is mid-creation, not stale.
	const fresh = rotation.initKeyStates([{ name: "fresh", value: "x" }]);
	void fresh;
	check("claimLease: starts with an empty lease dir", lease.claimLease("p", "young") === true);
	const youngFile = join(dir, `${lease.safeName("p")}.${lease.safeName("young")}.lease`);
	fs.writeFileSync(youngFile, "");
	const youngNow = new Date();
	fs.utimesSync(youngFile, youngNow, youngNow);
	check("isStale: a fresh 0-byte file is in-progress, not stale", lease.isStale(youngFile, undefined) === false);
	check("claimLease: does not take over a fresh 0-byte in-progress claim", lease.claimLease("p", "young") === false);
	const youngLeased = lease.leasedByOthers("p", ["young"]);
	check(
		"leasedByOthers: reports a fresh 0-byte in-progress claim as leased without deleting it",
		youngLeased.size === 1 && youngLeased.has(0) && fs.existsSync(youngFile),
		JSON.stringify([...youngLeased]),
	);
	lease.releaseLease("p", "young");
	check("releaseLease: does not delete a fresh 0-byte in-progress claim", fs.existsSync(youngFile));
	fs.rmSync(youngFile, { force: true });

	// utimesSync owner recheck: if the claim is replaced/deleted during refresh,
	// claimLease must report false rather than blindly true.
	check("claimLease: create a lease to refresh", lease.claimLease("p", "race") === true);
	const origUtimes = fs.utimesSync;
	try {
		fs.utimesSync = (file) => {
			fs.rmSync(file, { force: true });
		};
		syncBuiltinESMExports();
		check("claimLease: re-checks owner after utimesSync and returns false when stolen", lease.claimLease("p", "race") === false);
	} finally {
		fs.utimesSync = origUtimes;
		syncBuiltinESMExports();
	}
	// #8 synchronized stale-takeover contention: both claimants interleave around rm.
	{
		const staleFile = join(sharedDir, "stale-contention.claim");
		const deadPid = 99_999_999;
		fs.writeFileSync(staleFile, `${deadPid}\n`);
		const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
		fs.utimesSync(staleFile, old, old);
		let nestedResult;
		let hookCalls = 0;
		const originalRm = fs.rmSync;
		fs.rmSync = (target, options) => {
			if (target === staleFile && hookCalls === 0) {
				hookCalls += 1;
				nestedResult = lease.claimFile(staleFile, 5000, { pid: otherPid });
			}
			return originalRm(target, options);
		};
		syncBuiltinESMExports();
		try {
			const winner = lease.claimFile(staleFile, 5000);
			check(
				"#8 stale takeover contention: exactly one claimant wins (acquired + held)",
				winner === "acquired" && nestedResult === "held",
				JSON.stringify({ winner, nestedResult }),
			);
			check(
				"#8 stale takeover contention: winner owns the lease and no guard remains",
				lease.readOwner(staleFile) === process.pid && !fs.existsSync(`${staleFile}.reclaim`),
				JSON.stringify({ owner: lease.readOwner(staleFile) }),
			);
		} finally {
			fs.rmSync = originalRm;
			syncBuiltinESMExports();
		}
		lease.releaseFile(staleFile);
	}

	// Wave 8 #7: stale-guard recovery must not rename a live replacement guard.
	{
		const target = join(sharedDir, "guard-replacement.claim");
		const guard = `${target}.reclaim`;
		const deadPid = 99_999_999;
		fs.writeFileSync(target, `${deadPid}\n`, { mode: 0o600 });
		fs.writeFileSync(guard, `${deadPid}\n`, { mode: 0o600 });
		const originalRead = fs.readFileSync;
		let hooked = false;
		let freshIno;
		fs.readFileSync = (file, ...args) => {
			if (file === guard && !hooked) {
				hooked = true;
				const stale = originalRead(file, ...args);
				fs.rmSync(guard, { force: true });
				fs.writeFileSync(guard, `${otherPid}\n`, { mode: 0o600 });
				freshIno = fs.statSync(guard).ino;
				return stale;
			}
			return originalRead(file, ...args);
		};
		syncBuiltinESMExports();
		let result;
		try {
			result = lease.claimFile(target, 5000);
		} finally {
			fs.readFileSync = originalRead;
			syncBuiltinESMExports();
		}
		check(
			"stale-guard recovery leaves a newly acquired live guard and its target untouched",
			hooked && result === "held" && lease.readOwner(target) === deadPid &&
				lease.readOwner(guard) === otherPid && fs.statSync(guard).ino === freshIno,
			JSON.stringify({ hooked, result, targetOwner: lease.readOwner(target), guardOwner: lease.readOwner(guard), freshIno }),
		);
		fs.rmSync(target, { force: true });
		fs.rmSync(guard, { force: true });
	}

	// A replacement after the final snapshot must never be displaced or stranded.
	{
		const target = join(sharedDir, "post-check-rename.claim");
		const guard = `${target}.reclaim`;
		const deadPid = 99_999_999;
		fs.writeFileSync(target, `${deadPid}\n`, { mode: 0o600 });
		fs.writeFileSync(guard, `${deadPid}\n`, { mode: 0o600 });
		const originalRename = fs.renameSync;
		const originalLink = fs.linkSync;
		const originalReaddir = fs.readdirSync;
		const installLiveGuard = () => {
			fs.rmSync(guard, { force: true });
			fs.writeFileSync(guard, `${otherPid}\n`, { mode: 0o600 });
		};
		fs.renameSync = (source, destination) => {
			if (source === guard) installLiveGuard();
			return originalRename(source, destination);
		};
		fs.linkSync = (source, destination) => {
			if (destination === guard && String(source).endsWith(".stale")) {
				fs.writeFileSync(guard, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
			}
			return originalLink(source, destination);
		};
		fs.readdirSync = (directory, ...args) => {
			if (directory === sharedDir) installLiveGuard();
			return originalReaddir(directory, ...args);
		};
		syncBuiltinESMExports();
		let result;
		try {
			result = lease.claimFile(target, 5000);
		} finally {
			fs.renameSync = originalRename;
			fs.linkSync = originalLink;
			fs.readdirSync = originalReaddir;
			syncBuiltinESMExports();
		}
		const stranded = fs.readdirSync(sharedDir).filter((name) => name.startsWith("post-check-rename.claim.reclaim.") && name.endsWith(".stale"));
		check(
			"stale-guard recovery never displaces a live replacement even with a third claimant",
			result === "held" && lease.readOwner(guard) === otherPid && stranded.length === 0,
			JSON.stringify({ result, guardOwner: lease.readOwner(guard), stranded }),
		);
		fs.rmSync(target, { force: true });
		fs.rmSync(guard, { force: true });
		for (const name of stranded) fs.rmSync(join(sharedDir, name), { force: true });
	}

	// Guard release must never unlink a replacement installed after its ownership check.
	{
		const target = join(sharedDir, "release-replacement.claim");
		const guard = `${target}.reclaim`;
		const deadPid = 99_999_999;
		fs.writeFileSync(target, `${deadPid}\n`, { mode: 0o600 });
		const originalRm = fs.rmSync;
		let hooked = false;
		fs.rmSync = (file, options) => {
			if (file === guard) {
				hooked = true;
				originalRm(file, options);
				fs.writeFileSync(guard, `${otherPid}\n`, { mode: 0o600 });
				return originalRm(file, options);
			}
			return originalRm(file, options);
		};
		syncBuiltinESMExports();
		let result;
		try {
			result = lease.claimFile(target, 5000);
		} finally {
			fs.rmSync = originalRm;
			syncBuiltinESMExports();
		}
		const candidates = fs.readdirSync(sharedDir).filter((name) => name.startsWith("release-replacement.claim.reclaim."));
		check(
			"guard release cannot delete a live replacement and cleans up its own claim",
			result === "acquired" && (!hooked || (fs.existsSync(guard) && lease.readOwner(guard) === otherPid)) && candidates.length === 0,
			JSON.stringify({ result, hooked, guardOwner: lease.readOwner(guard), candidates }),
		);
		fs.rmSync(target, { force: true });
		fs.rmSync(guard, { force: true });
	}

	// -----------------------------------------------------------------------
	// Storage review regressions: injective safeName, TOCTOU-safe release, fail-closed guard
	// -----------------------------------------------------------------------
	check(
		"L1 lease: safeName escaping is fixed-width and injective across code-unit widths",
		lease.safeName("a€") !== lease.safeName("a ac") &&
			lease.safeName("a€") === "a%u20ac" &&
			lease.safeName("a ac") === "a%20ac" &&
			lease.safeName("a.b") === "a%2eb",
		JSON.stringify({ euro: lease.safeName("a€"), space: lease.safeName("a ac") }),
	);
	{
		// M1: releaseFile must not unlink a replacement claim installed after its ownership read.
		const target = join(sharedDir, "release-toctou.claim");
		fs.writeFileSync(target, `${process.pid}\n`, { mode: 0o600 });
		const originalRead = fs.readFileSync;
		let hooked = false;
		fs.readFileSync = (file, ...args) => {
			if (file === target && !hooked) {
				hooked = true;
				const initial = originalRead(file, ...args);
				fs.rmSync(target, { force: true });
				fs.writeFileSync(target, `${otherPid}\n`, { mode: 0o600 });
				return initial;
			}
			return originalRead(file, ...args);
		};
		syncBuiltinESMExports();
		try {
			lease.releaseFile(target);
		} finally {
			fs.readFileSync = originalRead;
			syncBuiltinESMExports();
		}
		check(
			"M1 lease: releaseFile preserves a replacement claim created after its ownership read",
			hooked && fs.existsSync(target) && lease.readOwner(target) === otherPid,
			JSON.stringify({ hooked, owner: lease.readOwner(target) }),
		);
		fs.rmSync(target, { force: true });
	}
	{
		// M2: an unreadable (-like) live reclaim guard must fail closed instead of being ignored.
		const guardModule = await import("../src/guard.ts");
		for (const code of ["EIO", "EACCES"]) {
			const target = join(sharedDir, `guard-${code.toLowerCase()}.claim`);
			const liveGuard = `${target}.reclaim`;
			fs.writeFileSync(liveGuard, `${otherPid}\n`, { mode: 0o600 });
			const originalStat = fs.statSync;
			let hooked = false;
			fs.statSync = (file, ...args) => {
				if (file === liveGuard && !hooked) {
					hooked = true;
					throw Object.assign(new Error(`simulated ${code}`), { code });
				}
				return originalStat(file, ...args);
			};
			syncBuiltinESMExports();
			let acquired;
			try {
				acquired = guardModule.acquireReclaimGuard(target, process.pid);
			} finally {
				fs.statSync = originalStat;
				syncBuiltinESMExports();
			}
			const leftoverNames = fs
				.readdirSync(sharedDir)
				.filter((name) => name.startsWith(`guard-${code.toLowerCase()}.claim.reclaim.`));
			check(
				`M2 lease: an unreadable reclaim guard (${code}) fails closed and preserves the live guard`,
				hooked &&
					acquired === undefined &&
					fs.existsSync(liveGuard) &&
					lease.readOwner(liveGuard) === otherPid &&
					leftoverNames.length === 0,
				JSON.stringify({ hooked, acquired: acquired !== undefined, guardOwner: lease.readOwner(liveGuard), leftoverNames }),
			);
			fs.rmSync(liveGuard, { force: true });
		}
		{
			const pruneDir = fs.mkdtempSync(join(tmpdir(), "kg-guard-prune-"));
			try {
				const target = join(pruneDir, "prune.claim");
				const oldTime = new Date(Date.now() - 2 * 60_000);
				const deadFiles = [];
				for (let i = 0; i < 12; i += 1) {
					const file = join(pruneDir, `prune.claim.reclaim.99999999.${i.toString(16).padStart(4, "0")}`);
					fs.writeFileSync(file, "99999999:dead\n", { mode: 0o600 });
					fs.utimesSync(file, oldTime, oldTime);
					deadFiles.push(file);
				}
				const recentDead = join(pruneDir, "prune.claim.reclaim.99999999.cafebabe");
				fs.writeFileSync(recentDead, "99999999:dead\n", { mode: 0o600 });
				const oldLive = join(pruneDir, `other.claim.reclaim.${otherPid}.deadbeef`);
				fs.writeFileSync(oldLive, `${otherPid}:live\n`, { mode: 0o600 });
				fs.utimesSync(oldLive, oldTime, oldTime);
				const acquired = guardModule.acquireReclaimGuard(target, process.pid);
				if (acquired) guardModule.releaseReclaimGuard(target, acquired);
				check(
					"L7 lease: acquiring with many dead guards prunes old dead ones and keeps recent/live ones",
					acquired !== undefined &&
						deadFiles.every((file) => !fs.existsSync(file)) &&
						fs.existsSync(recentDead) &&
						fs.existsSync(oldLive),
					JSON.stringify({
						deadLeft: deadFiles.filter((file) => fs.existsSync(file)).length,
						recent: fs.existsSync(recentDead),
						live: fs.existsSync(oldLive),
					}),
				);
			} finally {
				fs.rmSync(pruneDir, { recursive: true, force: true });
			}
		}
	}

	// M3: a stale-spent balance never outranks an unprobed entry under quota-first.
	{
		const now = NOW;
		const stale = now - quota.EXHAUSTION_CAP_MS - 1_000;
		const mixedStates = rotation.initKeyStates([
			{ name: "stale-spent", value: "sk-stale-spent" },
			{ name: "unprobed", value: "sk-unprobed" },
		]);
		mixedStates[0].quota = {
			buckets: [{ id: "bal", kind: "balance", unit: "usd", remaining: 0, observedAt: stale }],
			primary: "bal",
			source: "endpoint",
			fetchedAt: stale,
		};
		check(
			"M3: stale-spent balance does not outrank an unprobed entry",
			rotation.pickStrategyNext(mixedStates, 0, "quota-first", now) === 1,
			String(rotation.pickStrategyNext(mixedStates, 0, "quota-first", now)),
		);
	}

	fs.rmSync(join(dir, `${lease.safeName("p")}.${lease.safeName("race")}.lease`), { force: true });
} finally {
	if (process.env.PI_CODING_AGENT_DIR === leaseHome) delete process.env.PI_CODING_AGENT_DIR;
	fs.rmSync(leaseHome, { recursive: true, force: true });
	fs.rmSync(sharedDir, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} rotation/lease checks pass`);
process.exit(failures === 0 ? 0 : 1);
