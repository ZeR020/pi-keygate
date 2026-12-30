// rotation.ts — pure key-rotation selection logic (no I/O).

import { EXHAUSTION_CAP_MS, enforcementBucket, isBucketSpent, isRankableBucket } from "./quota.ts";
import type {
	KeyState,
	OAuthCredential,
	QuotaBucket,
	RotationReason,
	RotationStrategy,
} from "./types.ts";

/** Build initial state from a list of key values (API-key pools). */
export function initKeyStates(
	keys: ReadonlyArray<{ name: string; value: string }>,
): KeyState[] {
	return keys.map((k) => ({
		name: k.name,
		value: k.value,
		lastStatus: "untried",
		cooldownUntil: 0,
		overloadedUntil: 0,
		uses: 0,
		failures: 0,
	}));
}

/** Build initial state from OAuth accounts (same KeyState shape for both pool kinds). */
export function initAccountStates(
	accounts: ReadonlyArray<{ name: string; credential?: OAuthCredential }>,
): KeyState[] {
	return accounts.map((a) => ({
		name: a.name,
		value: "",
		credential: a.credential,
		lastStatus: "untried",
		cooldownUntil: 0,
		overloadedUntil: 0,
		uses: 0,
		failures: 0,
	}));
}

/** True when an entry may be used now: not persistently exhausted, and no active bench. */
export function isAvailable(state: KeyState, now: number): boolean {
	if (state.exhausted !== undefined) return false;
	if (state.cooldownUntil !== 0 && state.cooldownUntil > now) return false;
	if (state.overloadedUntil !== 0 && state.overloadedUntil > now) return false;
	if ((state.quotaExhaustedUntil ?? 0) > now) return false;
	return true;
}

/** Epoch ms when every bench on `state` has cleared. */
function availableAt(state: KeyState): number {
	return Math.max(state.cooldownUntil, state.overloadedUntil, state.quotaExhaustedUntil ?? 0);
}

export type BenchKind = "rate-limited" | "overloaded" | "quota" | "cooldown";

/** Classify the active temporary bench on a non-exhausted entry (longest deadline wins). */
export function classifyBench(
	state: Pick<
		KeyState,
		"exhausted" | "cooldownUntil" | "overloadedUntil" | "quotaExhaustedUntil" | "lastStatus"
	>,
	now: number,
): { kind: BenchKind; until: number } | undefined {
	if (state.exhausted !== undefined) return undefined;
	const cooldownUntil = state.cooldownUntil || 0;
	const overloadedUntil = state.overloadedUntil || 0;
	const quotaUntil = state.quotaExhaustedUntil || 0;
	const until = Math.max(cooldownUntil, overloadedUntil, quotaUntil);
	if (until <= now) return undefined;
	if (cooldownUntil === until && state.lastStatus === "rate-limited") {
		return { kind: "rate-limited", until };
	}
	if (overloadedUntil === until) return { kind: "overloaded", until };
	if (quotaUntil === until) return { kind: "quota", until };
	return { kind: "cooldown", until };
}


/** Mark a key as bad for `cooldownMs`. */
export function markBad(
	state: KeyState,
	reason: RotationReason,
	cooldownMs: number,
	now: number,
): void {
	state.lastStatus = reason;
	state.cooldownUntil = now + cooldownMs;
	state.failures += 1;
}

/** Mark the whole provider overloaded (call on every key; no failure count). */
export function markOverloaded(state: KeyState, cooldownMs: number, now: number): void {
	state.overloadedUntil = now + cooldownMs;
}

/** Mark a key as used successfully. Clears any cooldown. */
export function markOk(state: KeyState): void {
	state.lastStatus = "ok";
	state.cooldownUntil = 0;
}

/** Record that a key was attempted (regardless of outcome). */
export function recordUse(state: KeyState): void {
	state.uses += 1;
}

/**
 * Pick the next key to try.
 *
 * Priority: preferred entry (negative clamps to 0; otherwise normalized modulo
 * pool length), next available in cycle order, then the non-exhausted entry
 * whose benches clear soonest. An optional `exclude` predicate removes entries
 * (for example known-spent quota balances) from every candidate set.
 * A lease is a preference, never a deadlock. Returns -1 for an empty pool or
 * when every entry is persistently exhausted or excluded.
 */
export function pickNextKey(
	states: KeyState[],
	preferredIndex: number,
	now: number,
	leased?: ReadonlySet<number>,
	exclude?: (state: KeyState) => boolean,
): number {
	const len = states.length;
	if (len === 0) return -1;
	const isExcluded = (state: KeyState | undefined): boolean =>
		state === undefined || exclude?.(state) === true;
	if (states.every((s) => s?.exhausted !== undefined || isExcluded(s))) return -1;

	const start = preferredIndex < 0 ? 0 : preferredIndex % len;
	const order: number[] = [];
	for (let offset = 0; offset < len; offset++) {
		order.push((start + offset) % len);
	}

	for (const idx of order) {
		const s = states[idx];
		if (s && !isExcluded(s) && isAvailable(s, now) && !(leased?.has(idx) ?? false)) return idx;
	}
	// Every available entry is leased: reuse one rather than refusing to rotate.
	for (const idx of order) {
		const s = states[idx];
		if (s && !isExcluded(s) && isAvailable(s, now)) return idx;
	}

	// All non-exhausted entries are benched: pick the one clearing soonest.
	let bestIdx = -1;
	let bestUntil = Number.POSITIVE_INFINITY;
	for (let i = 0; i < len; i++) {
		const s = states[i];
		if (!s || s.exhausted !== undefined || isExcluded(s)) continue;
		const until = availableAt(s);
		if (until < bestUntil) {
			bestUntil = until;
			bestIdx = i;
		}
	}
	return bestIdx;
}

/**
 * Pick the entry a non-failover strategy serves the next turn with.
 * Returns the index to switch to (which may be currentIndex) or -1.
 */
export function pickStrategyNext(
	states: KeyState[],
	currentIndex: number,
	strategy: RotationStrategy,
	now: number,
	leased?: ReadonlySet<number>,
): number {
	if (states.length === 0) return -1;
	if (strategy === "round-robin") {
		return pickNextKey(states, (currentIndex + 1) % states.length, now, leased);
	}
	if (strategy === "stalest-first") return pickStalest(states, currentIndex, now, leased);
	if (strategy === "quota-first") return pickQuotaFirst(states, currentIndex, now, leased);
	return pickRandom(states, currentIndex, now, leased);
}

function pickStalest(
	states: KeyState[],
	currentIndex: number,
	now: number,
	leased?: ReadonlySet<number>,
): number {
	const stalest = (skipLeased: boolean): number => {
		let bestIdx = -1;
		let bestExpires = Number.POSITIVE_INFINITY;
		for (let i = 0; i < states.length; i++) {
			const s = states[i];
			if (!s || !isAvailable(s, now)) continue;
			if (skipLeased && (leased?.has(i) ?? false)) continue;
			const expires = s.credential?.expires;
			if (typeof expires !== "number") continue;
			if (expires < bestExpires) {
				bestExpires = expires;
				bestIdx = i;
			}
		}
		return bestIdx;
	};
	const free = stalest(true);
	if (free >= 0) return free;
	const busy = stalest(false);
	if (busy >= 0) return busy;
	// No entry carries an expiry: spread like round-robin from the next slot.
	return pickNextKey(states, (currentIndex + 1) % states.length, now, leased);
}

/** One candidate's ranking signals, read off its primary bucket once. */
interface WindowUrgency {
	index: number;
	resetAt: number;
	usedPct?: number;
	remaining?: number;
	used?: number;
	limit?: number;
}

/**
 * Rank two window candidates: negative when `a` is more urgent to spend.
 * Compares only signals both sides carry, in order: resetAt ASC, usedPct DESC,
 * remaining ASC, used/limit DESC.
 */
function compareWindowUrgency(a: WindowUrgency, b: WindowUrgency): number {
	if (a.resetAt !== b.resetAt) return a.resetAt - b.resetAt;
	if (a.usedPct !== undefined && b.usedPct !== undefined) return b.usedPct - a.usedPct;
	if (a.remaining !== undefined && b.remaining !== undefined) return a.remaining - b.remaining;
	if (
		a.used !== undefined &&
		b.used !== undefined &&
		a.limit !== undefined &&
		b.limit !== undefined
	) {
		const aFullness = a.limit > 0 ? a.used / a.limit : 0;
		const bFullness = b.limit > 0 ? b.used / b.limit : 0;
		return bFullness - aFullness;
	}
	return 0;
}

/** Forward cycle distance from currentIndex; the current entry ranks last. */
function rotationRank(index: number, currentIndex: number, length: number): number {
	const current = ((currentIndex % length) + length) % length;
	const forward = (index - current + length) % length;
	return forward === 0 ? length : forward;
}

/**
 * Rank two bucket readings by how urgent it is to spend their allowance.
 * The table and picker share this ordering; unrankable/spent buckets sort last.
 */
export function compareQuotaUrgency(
	a: QuotaBucket | undefined,
	b: QuotaBucket | undefined,
	now: number = Date.now(),
): number {
	if (a === undefined || b === undefined) {
		if (a === b) return 0;
		return a === undefined ? 1 : -1;
	}
	const tier = (isRankableBucket(a, now) ? 0 : 1) - (isRankableBucket(b, now) ? 0 : 1);
	if (tier !== 0) return tier;
	// Any spendable window/count ranks before a balance whose remainder never expires.
	const aBalance = a.kind === "balance";
	const bBalance = b.kind === "balance";
	if (aBalance !== bBalance) return aBalance ? 1 : -1;
	if (aBalance) {
		const left = a.remaining;
		const right = b.remaining;
		if (left === undefined || right === undefined) {
			if (left === right) return 0;
			return left === undefined ? 1 : -1;
		}
		return right - left;
	}
	return compareWindowUrgency(
		{
			index: 0,
			resetAt: a.resetAt ?? Number.POSITIVE_INFINITY,
			usedPct: a.usedPct,
			remaining: a.remaining,
			used: a.used,
			limit: a.limit,
		},
		{
			index: 0,
			resetAt: b.resetAt ?? Number.POSITIVE_INFINITY,
			usedPct: b.usedPct,
			remaining: b.remaining,
			used: b.used,
			limit: b.limit,
		},
	);
}

/** Whether a spent `balance` exclusion is old enough that a top-up may have made it stale. */
export function isStaleSpentBalance(state: KeyState, now: number): boolean {
	const bucket = enforcementBucket(state.quota);
	if (!bucket || bucket.kind !== "balance" || !isBucketSpent(bucket)) return false;
	const observedAt = bucket.observedAt ?? state.quota?.fetchedAt;
	return observedAt !== undefined && now - observedAt >= EXHAUSTION_CAP_MS;
}

/**
 * `quota-first`: rank available entries by urgency of their primary bucket.
 * Windows sort by resetAt ASC then fullness; balances by remaining DESC after
 * windows; spent buckets are skipped. Ties rotate forward from currentIndex.
 * No rankable reading degrades to round-robin from the next slot.
 */
function pickQuotaFirst(
	states: KeyState[],
	currentIndex: number,
	now: number,
	leased?: ReadonlySet<number>,
): number {
	const pick = (skipLeased: boolean): number => {
		let bestWindow: WindowUrgency | undefined;
		let bestBalanceIdx = -1;
		let bestBalanceRemaining = Number.NEGATIVE_INFINITY;
		let bestStaleBalanceIdx = -1;
		let bestStaleBalanceRemaining = Number.NEGATIVE_INFINITY;
		let bestUnprobedIdx = -1;
		const betterByRotation = (index: number, incumbent: number): boolean =>
			incumbent < 0 ||
			rotationRank(index, currentIndex, states.length) <
				rotationRank(incumbent, currentIndex, states.length);
		for (let i = 0; i < states.length; i++) {
			const s = states[i];
			if (!s || !isAvailable(s, now)) continue;
			if (skipLeased && (leased?.has(i) ?? false)) continue;
			// Selection is enforcement: only the bucket the config nominated ranks or excludes.
			const bucket = enforcementBucket(s.quota);
			if (!bucket) {
				if (betterByRotation(i, bestUnprobedIdx)) bestUnprobedIdx = i;
				continue;
			}
			const spent = isBucketSpent(bucket);
			if (spent && !isStaleSpentBalance(s, now)) continue;
			if (spent) {
				if (bucket.kind !== "balance") continue;
				const remaining = bucket.remaining;
				if (remaining === undefined) continue;
				const better =
					remaining > bestStaleBalanceRemaining ||
					(remaining === bestStaleBalanceRemaining && betterByRotation(i, bestStaleBalanceIdx));
				if (better) {
					bestStaleBalanceRemaining = remaining;
					bestStaleBalanceIdx = i;
				}
				continue;
			}
			if (bucket.kind === "balance") {
				const remaining = bucket.remaining;
				if (remaining === undefined) continue;
				const better =
					remaining > bestBalanceRemaining ||
					(remaining === bestBalanceRemaining && betterByRotation(i, bestBalanceIdx));
				if (better) {
					bestBalanceRemaining = remaining;
					bestBalanceIdx = i;
				}
				continue;
			}
			const resetAt = bucket.resetAt;
			if (resetAt === undefined || resetAt <= now) continue;
			const urgency: WindowUrgency = {
				index: i,
				resetAt,
				usedPct: bucket.usedPct,
				remaining: bucket.remaining,
				used: bucket.used,
				limit: bucket.limit,
			};
			if (bestWindow === undefined) {
				bestWindow = urgency;
				continue;
			}
			const rank = compareWindowUrgency(urgency, bestWindow);
			const better =
				rank < 0 ||
				(rank === 0 &&
					rotationRank(i, currentIndex, states.length) <
						rotationRank(bestWindow.index, currentIndex, states.length));
			if (better) bestWindow = urgency;
		}
		if (bestWindow !== undefined) return bestWindow.index;
		if (bestBalanceIdx >= 0) return bestBalanceIdx;
		if (bestUnprobedIdx >= 0) return bestUnprobedIdx;
		return bestStaleBalanceIdx;
	};

	const free = pick(true);
	if (free >= 0) return free;
	const busy = pick(false);
	if (busy >= 0) return busy;
	return pickNextKey(
		states,
		(currentIndex + 1) % states.length,
		now,
		leased,
		(state) => {
			const bucket = enforcementBucket(state.quota);
			if (!bucket || !isBucketSpent(bucket)) return false;
			if (bucket.kind === "balance") return !isStaleSpentBalance(state, now);
			if (bucket.resetAt !== undefined && bucket.resetAt <= now) return false;
			const benchUntil = state.quotaExhaustedUntil ?? 0;
			if (benchUntil > 0 && benchUntil <= now) return false;
			return true;
		},
	);
}

function pickRandom(
	states: KeyState[],
	currentIndex: number,
	now: number,
	leased?: ReadonlySet<number>,
): number {
	const collect = (skipLeased: boolean): number[] => {
		const candidates: number[] = [];
		for (let i = 0; i < states.length; i++) {
			if (i === currentIndex) continue;
			const s = states[i];
			if (!s || !isAvailable(s, now)) continue;
			if (skipLeased && (leased?.has(i) ?? false)) continue;
			candidates.push(i);
		}
		return candidates;
	};
	const free = collect(true);
	if (free.length > 0) return free[Math.floor(Math.random() * free.length)] ?? currentIndex;
	const busy = collect(false);
	if (busy.length > 0) return busy[Math.floor(Math.random() * busy.length)] ?? currentIndex;
	return currentIndex;
}
