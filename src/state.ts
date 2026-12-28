// state.ts — separate atomic runtime state store for pi-keygate.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExhaustedRecord, KeyGateState, ProviderState } from "./types.ts";
import { acquireReclaimGuard, isLiveOwnerPayload, releaseReclaimGuard, removeOwnedFile } from "./guard.ts";

const STATE_FILE = "pi-keygate-state.json";
const LOCK_TTL_MS = 5_000;
const LOCK_WAIT_MS = 250;
/** How many times a release retries for its reclaim guard before freeing its own lock unguarded. */
const RELEASE_GUARD_RETRIES = 3;
type LoadResult = { state: KeyGateState; warning?: string; corrupt?: boolean };
type SaveResult = { ok: true } | { ok: false; error: string };
type ClearResult = { ok: true; cleared: number } | { ok: false; error: string };
type ReadResult = { ok: true; state: KeyGateState } | { ok: false; error: string; corrupt?: boolean };

const writeLockDepth = new Map<string, number>();

const emptyState = (): KeyGateState => ({ version: 1, providers: Object.create(null) as Record<string, ProviderState> });

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Resolve the state path: PI_KEYGATE_STATE, else beside configFile/PI_KEYGATE_CONFIG, else agent dir. */
export function statePath(configFile?: string): string {
	const override = process.env["PI_KEYGATE_STATE"];
	if (override) return override;
	const config = configFile || process.env["PI_KEYGATE_CONFIG"];
	if (config) return path.join(path.dirname(config), STATE_FILE);
	return path.join(getAgentDir(), STATE_FILE);
}

function sanitizeRecord(raw: unknown): ExhaustedRecord | undefined {
	if (!isRecord(raw) || typeof raw.at !== "number" || !Number.isFinite(raw.at)) return undefined;
	if (typeof raw.reason !== "string") return undefined;
	const record: ExhaustedRecord = { at: raw.at, reason: raw.reason };
	if (raw.pool === "keys" || raw.pool === "oauth" || raw.pool === "login") record.pool = raw.pool;
	if (typeof raw.status === "number") record.status = raw.status;
	if (typeof raw.fingerprint === "string" && /^[0-9a-f]{16,64}$/i.test(raw.fingerprint)) {
		record.fingerprint = raw.fingerprint.toLowerCase();
	}
	return record;
}

/** Non-secret one-way fingerprint of an API key for detecting offline replacements. */
export function keyFingerprint(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 32);
}
function sanitizeState(raw: unknown): KeyGateState | undefined {
	if (!isRecord(raw)) return undefined;
	// Only a file that IS keygate state is ever adopted: the version must be the one this
	// build writes, `providers` must be an object (not absent), and unknown top-level keys
	// mean the document is not ours. An unrelated JSON document, or a newer format this
	// build does not know, is refused untouched — nothing here can overwrite what it does
	// not recognize.
	if (raw.version !== 1) return undefined;
	for (const key of Object.keys(raw)) {
		if (key !== "version" && key !== "providers") return undefined;
	}
	if (!isRecord(raw.providers)) return undefined;
	const state = emptyState();
	for (const [providerId, rawProvider] of Object.entries(raw.providers)) {
		if (!isRecord(rawProvider)) continue;
		const provider: ProviderState = {};
		if (typeof rawProvider.active === "string" && rawProvider.active.length > 0) provider.active = rawProvider.active;
		if (isRecord(rawProvider.exhausted)) {
			const exhausted: Record<string, ExhaustedRecord> = Object.create(null) as Record<string, ExhaustedRecord>;
			for (const [name, value] of Object.entries(rawProvider.exhausted)) {
				const record = sanitizeRecord(value);
				if (record) exhausted[name] = record;
			}
			if (Object.keys(exhausted).length > 0) provider.exhausted = exhausted;
		}
		if (provider.active !== undefined || provider.exhausted !== undefined) state.providers[providerId] = provider;
	}
	return state;
}

function readState(file: string): ReadResult {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, state: emptyState() };
		const code = (error as NodeJS.ErrnoException).code ?? "read error";
		return { ok: false, error: `cannot read ${file}: ${code}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		// Never include the parser message: it can quote file contents/secrets.
		return { ok: false, error: `state file ${file} is corrupt; leaving it untouched`, corrupt: true };
	}
	const state = sanitizeState(parsed);
	if (!state) {
		return { ok: false, error: `state file ${file} is corrupt; leaving it untouched`, corrupt: true };
	}
	return { ok: true, state };
}

/** Load runtime state; missing files start fresh, corrupt files are never modified. */
export function loadState(file?: string): LoadResult {
	const read = readState(file ?? statePath());
	if (!read.ok) return { state: emptyState(), warning: read.error, corrupt: read.corrupt === true };
	return { state: read.state, corrupt: false };
}

type LockOwnership = { payload: string; dev: number; ino: number };
type FileSnapshot = { stat: fs.Stats; payload: string };

function sleepSync(ms: number): void {
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
	} catch {
		// Shared memory unavailable; the deadline still bounds the retry loop.
	}
}

function snapshotFile(file: string): FileSnapshot | undefined {
	try {
		return { stat: fs.statSync(file), payload: fs.readFileSync(file, "utf-8") };
	} catch {
		return undefined;
	}
}

function sameSnapshot(a: FileSnapshot, b: FileSnapshot): boolean {
	return a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino && a.stat.size === b.stat.size &&
		a.stat.mtimeMs === b.stat.mtimeMs && a.payload === b.payload;
}

function createLockFile(file: string, payload: string): LockOwnership | undefined {
	try {
		fs.writeFileSync(file, payload, { encoding: "utf-8", flag: "wx", mode: 0o600 });
		const stat = fs.statSync(file);
		return { payload, dev: stat.dev, ino: stat.ino };
	} catch {
		return undefined;
	}
}


function acquireLock(lock: string): LockOwnership | undefined {
	try {
		fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
	} catch {
		return undefined;
	}
	const payload = `${process.pid}:${randomBytes(8).toString("hex")}\n`;
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		const created = createLockFile(lock, payload);
		if (created) return created;
		const before = snapshotFile(lock);
		if (before && Date.now() - before.stat.mtimeMs > LOCK_TTL_MS && !isLiveOwnerPayload(before.payload)) {
			const guard = acquireReclaimGuard(lock);
			if (guard) {
				try {
					const current = snapshotFile(lock);
					if (current && sameSnapshot(before, current) && Date.now() - current.stat.mtimeMs > LOCK_TTL_MS && !isLiveOwnerPayload(current.payload)) {
						fs.rmSync(lock, { force: true });
					}
				} catch {
					releaseReclaimGuard(lock, guard);
					return undefined;
				}
				releaseReclaimGuard(lock, guard);
				continue;
			}
		}
		if (Date.now() >= deadline) return undefined;
		sleepSync(1);
	}
}

function releaseLock(lock: string, ownership: LockOwnership): void {
	let guard = acquireReclaimGuard(lock);
	if (!guard) {
		// The guard could not be taken: a live reclaim is in progress, or the directory is
		// momentarily unusable. Retry a few times, then free OUR OWN lock without a guard —
		// it is still verified by payload and inode, and a lock its live owner removes can
		// strand nobody. Giving up here instead would leave it until the TTL expires and
		// make the very next write report "locked by another writer".
		for (let attempt = 0; attempt < RELEASE_GUARD_RETRIES && !guard; attempt += 1) {
			sleepSync(LOCK_WAIT_MS);
			guard = acquireReclaimGuard(lock);
		}
		if (!guard) {
			removeOwnedFile(lock, ownership);
			return;
		}
	}
	try {
		removeOwnedFile(lock, ownership);
	} finally {
		releaseReclaimGuard(lock, guard);
	}
}

function withLock<T>(file: string, fn: () => T, onLockFailure: () => T): T {
	const lock = `${file}.lock`;
	const depth = writeLockDepth.get(lock) ?? 0;
	const ownership = depth === 0 ? acquireLock(lock) : undefined;
	if (depth === 0 && !ownership) return onLockFailure();
	writeLockDepth.set(lock, depth + 1);
	try {
		return fn();
	} finally {
		const left = (writeLockDepth.get(lock) ?? 1) - 1;
		if (left > 0) {
			writeLockDepth.set(lock, left);
		} else {
			writeLockDepth.delete(lock);
			if (ownership) releaseLock(lock, ownership);
		}
	}
}

function writeState(file: string, state: KeyGateState): SaveResult {
	let temp: string | undefined;
	let fd: number | undefined;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		const data = `${JSON.stringify(state, null, 2)}\n`;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const candidate = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.keygate.tmp`;
			try {
				fd = fs.openSync(candidate, "wx", 0o600);
				// Track our exclusively created path before any write can partially fail.
				temp = candidate;
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
		if (!temp || fd === undefined) throw new Error("could not create a unique temp file");
		try {
			fs.writeFileSync(fd, data, { encoding: "utf-8" });
		} finally {
			fs.closeSync(fd);
			fd = undefined;
		}
		fs.chmodSync(temp, 0o600);
		fs.renameSync(temp, file);
		temp = undefined;
	} catch (error) {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// best effort cleanup
			}
		}
		if (temp) {
			try {
				fs.rmSync(temp, { force: true });
			} catch {
				// best effort cleanup.
			}
		}
		const code = (error as NodeJS.ErrnoException).code ?? "write error";
		return { ok: false, error: `cannot write ${file}: ${code}` };
	}
	return { ok: true };
}

function mutateState<T>(
	file: string | undefined,
	mutate: (state: KeyGateState) => { changed: boolean; result: T },
	unchanged: T,
	fail: (error: string) => T,
): T {
	const target = file ?? statePath();
	return withLock(
		target,
		() => {
			const read = readState(target);
			if (!read.ok) return fail(read.error);
			const { changed, result } = mutate(read.state);
			if (!changed) return unchanged;
			const written = writeState(target, read.state);
			return written.ok ? result : fail(written.error);
		},
		() => fail(`state file ${target} is locked by another writer; try again`),
	);
}

function storeProvider(state: KeyGateState, providerId: string, provider: ProviderState): void {
	if (provider.active === undefined && provider.exhausted === undefined) {
		delete state.providers[providerId];
	} else {
		state.providers[providerId] = provider;
	}
}

const sameRecord = (a: ExhaustedRecord | undefined, b: ExhaustedRecord): boolean =>
	a !== undefined &&
	a.at === b.at &&
	a.reason === b.reason &&
	a.status === b.status &&
	a.fingerprint === b.fingerprint &&
	a.pool === b.pool;

/** Persist the active entry pointer; undefined clears it. */
export function saveActive(
	providerId: string,
	entryName: string | undefined,
	file?: string,
): SaveResult {
	return mutateState<SaveResult>(
		file,
		(state) => {
			const provider = state.providers[providerId] ?? {};
			if (entryName === undefined) {
				if (provider.active === undefined) return { changed: false, result: { ok: true } };
				delete provider.active;
			} else {
				if (provider.active === entryName) return { changed: false, result: { ok: true } };
				provider.active = entryName;
			}
			storeProvider(state, providerId, provider);
			return { changed: true, result: { ok: true } };
		},
		{ ok: true },
		(error) => ({ ok: false, error }),
	);
}

/** Record permanent exhaustion for an entry. */
export function markExhausted(
	providerId: string,
	entryName: string,
	record: ExhaustedRecord,
	file?: string,
): SaveResult {
	const stored: ExhaustedRecord = { at: record.at, reason: record.reason };
	if (record.pool === "keys" || record.pool === "oauth" || record.pool === "login") stored.pool = record.pool;
	if (record.status !== undefined) stored.status = record.status;
	if (typeof record.fingerprint === "string" && /^[0-9a-f]{16,64}$/i.test(record.fingerprint)) {
		stored.fingerprint = record.fingerprint.toLowerCase();
	}
	return mutateState<SaveResult>(
		file,
		(state) => {
			const provider = state.providers[providerId] ?? {};
			const exhausted =
				provider.exhausted ?? (Object.create(null) as Record<string, ExhaustedRecord>);
			if (sameRecord(exhausted[entryName], stored)) return { changed: false, result: { ok: true } };
			exhausted[entryName] = stored;
			provider.exhausted = exhausted;
			state.providers[providerId] = provider;
			return { changed: true, result: { ok: true } };
		},
		{ ok: true },
		(error) => ({ ok: false, error }),
	);
}

/** Clear one exhausted entry, or all exhausted entries for a provider when entryName is omitted. */
export function clearExhausted(
	providerId: string,
	entryName?: string,
	file?: string,
): ClearResult {
	return mutateState<ClearResult>(
		file,
		(state) => {
			const provider = state.providers[providerId];
			if (!provider?.exhausted) return { changed: false, result: { ok: true, cleared: 0 } };
			let cleared = 0;
			if (entryName === undefined) {
				cleared = Object.keys(provider.exhausted).length;
				delete provider.exhausted;
			} else if (Object.hasOwn(provider.exhausted, entryName)) {
				delete provider.exhausted[entryName];
				cleared = 1;
				if (Object.keys(provider.exhausted).length === 0) delete provider.exhausted;
			}
			if (cleared === 0) return { changed: false, result: { ok: true, cleared: 0 } };
			storeProvider(state, providerId, provider);
			return { changed: true, result: { ok: true, cleared } };
		},
		{ ok: true, cleared: 0 },
		(error) => ({ ok: false, error }),
	);
}

/** Clear every active pointer while preserving persistent exhaustion records. */
export function clearAllActive(file?: string): SaveResult {
	return mutateState<SaveResult>(
		file,
		(state) => {
			let cleared = 0;
			for (const providerId of Object.keys(state.providers)) {
				const provider = state.providers[providerId];
				if (!provider || provider.active === undefined) continue;
				delete provider.active;
				cleared += 1;
				storeProvider(state, providerId, provider);
			}
			return cleared > 0 ? { changed: true, result: { ok: true } } : { changed: false, result: { ok: true } };
		},
		{ ok: true },
		(error) => ({ ok: false, error }),
	);
}
