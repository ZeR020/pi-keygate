// guard.ts — ownership-safe, per-claimant guards for stale-file recovery.
//
// A guard is a unique file, never a shared pathname reclaimed by rename/unlink.
// Other contenders only read it. Consequently no claimant can displace a live
// guard, and release can only unlink the exact file created by its owner.

import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

const INCOMPLETE_GUARD_GRACE_MS = 5_000;
const DEAD_GUARD_GRACE_MS = 60_000;
const GUARD_PRUNE_THRESHOLD = 8;
const RECLAIM_GUARD_NAME_RE = /\.reclaim\.(\d+)\.([0-9a-f]+)$/i;

export type ReclaimGuardOwnership = { file: string; payload: string; dev: number; ino: number };
type FileSnapshot = { stat: fs.Stats; payload: string };

function sameSnapshot(a: FileSnapshot, b: FileSnapshot): boolean {
	return a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino && a.stat.size === b.stat.size &&
		a.stat.mtimeMs === b.stat.mtimeMs && a.payload === b.payload;
}

type SnapshotRead =
	| { status: "present"; snapshot: FileSnapshot }
	| { status: "missing" }
	| { status: "error" };

function errnoCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Distinguish a missing file (ENOENT) from an unreadable one (EIO/EACCES): only missing is safe to ignore. */
function readSnapshot(file: string): SnapshotRead {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(file);
	} catch (error) {
		return errnoCode(error) === "ENOENT" ? { status: "missing" } : { status: "error" };
	}
	try {
		return { status: "present", snapshot: { stat, payload: fs.readFileSync(file, "utf-8") } };
	} catch (error) {
		return errnoCode(error) === "ENOENT" ? { status: "missing" } : { status: "error" };
	}
}

/** undefined = missing; null = changed while observed or unreadable, so fail closed. */
function stableSnapshot(file: string): FileSnapshot | null | undefined {
	const first = readSnapshot(file);
	if (first.status === "missing") return undefined;
	if (first.status === "error") return null;
	const second = readSnapshot(file);
	if (second.status !== "present" || !sameSnapshot(first.snapshot, second.snapshot)) return null;
	return first.snapshot;
}

function ownerPid(payload: string): number | undefined {
	const pid = Number(payload.trim().split(/[:\n]/, 1)[0]);
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function ownerOf(snapshot: FileSnapshot): number | undefined {
	return ownerPid(snapshot.payload);
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// Only ESRCH proves the process is gone; any other error (EPERM, EIO, ...) fails closed as alive.
		return errnoCode(error) !== "ESRCH";
	}
}

/** True only for a parseable owner PID that still exists (EPERM counts alive). */
export function isLiveOwnerPayload(payload: string): boolean {
	const pid = ownerPid(payload);
	return pid !== undefined && pidAlive(pid);
}

/**
 * Best-effort removal of dead or malformed reclaim guard files older than a safe grace
 * window. A live owner's guard is never touched, however old it is, and recent files are
 * left alone in case a process is still creating or inspecting them.
 */
export function pruneDeadReclaimGuards(
	directory: string,
	names?: readonly string[],
	now: number = Date.now(),
	skipFile?: string,
): void {
	let entries: readonly string[];
	if (names) {
		entries = names;
	} else {
		try {
			entries = fs.readdirSync(directory);
		} catch {
			return;
		}
	}
	for (const name of entries) {
		if (!name.includes(".reclaim.") || name.endsWith(".stale")) continue;
		const file = path.join(directory, name);
		if (skipFile !== undefined && file === skipFile) continue;
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(file);
		} catch {
			continue;
		}
		if (!stat.isFile() || now - stat.mtimeMs <= DEAD_GUARD_GRACE_MS) continue;
		const match = name.match(RECLAIM_GUARD_NAME_RE);
		if (match?.[1]) {
			const filePid = Number(match[1]);
			if (Number.isInteger(filePid) && filePid > 0 && pidAlive(filePid)) continue;
		}
		let payloadOwner: number | undefined;
		try {
			payloadOwner = ownerPid(fs.readFileSync(file, "utf-8"));
		} catch {
			// Unreadable: fail closed and leave it alone.
			continue;
		}
		if (payloadOwner !== undefined && pidAlive(payloadOwner)) continue;
		try {
			fs.rmSync(file, { force: true });
		} catch {
			// Best effort: an undeletable dead guard is still ignored by contenders.
		}
	}
}

function createGuard(base: string, pid: number): ReclaimGuardOwnership | undefined {
	const token = randomBytes(8).toString("hex");
	const file = `${base}.${pid}.${token}`;
	const payload = `${pid}:${token}\n`;
	try {
		fs.writeFileSync(file, payload, { encoding: "utf-8", flag: "wx", mode: 0o600 });
		const stat = fs.statSync(file);
		return { file, payload, dev: stat.dev, ino: stat.ino };
	} catch {
		return undefined;
	}
}

/**
 * Acquire a unique per-claimant guard. A live owner's guard is never preempted,
 * however old it is; dead/malformed guards never block and old ones are pruned. Two
 * simultaneous newcomers can both defer, which is safe for a lease preference.
 */
export function acquireReclaimGuard(file: string, pid = process.pid): ReclaimGuardOwnership | undefined {
	// Canonicalize first. A relative path such as `./state.json` keeps its leading `./` in
	// the unique file this guard creates, while `path.join()` rebuilds the same name
	// WITHOUT it — and the guard would then see its own live pid as a competitor, refuse
	// itself, and leave the lock it was meant to release in place.
	const base = `${path.resolve(file)}.reclaim`;
	const ownership = createGuard(base, pid);
	if (!ownership) return undefined;
	const directory = path.dirname(base);
	const baseName = path.basename(base);
	let names: string[];
	try {
		names = fs.readdirSync(directory);
	} catch {
		releaseReclaimGuard(file, ownership);
		return undefined;
	}
	if (names.length >= GUARD_PRUNE_THRESHOLD) {
		pruneDeadReclaimGuards(directory, names, Date.now(), ownership.file);
	}
	for (const name of names) {
		if (name !== baseName && !name.startsWith(`${baseName}.`)) continue;
		if (name.endsWith(".stale")) continue; // Legacy tomb from an older version.
		const candidate = path.join(directory, name);
		if (candidate === ownership.file) continue;
		const snapshot = stableSnapshot(candidate);
		if (snapshot === null) {
			releaseReclaimGuard(file, ownership);
			return undefined;
		}
		if (!snapshot) continue;
		const owner = ownerOf(snapshot);
		const active = owner !== undefined
			? pidAlive(owner)
			: Date.now() - snapshot.stat.mtimeMs < INCOMPLETE_GUARD_GRACE_MS;
		if (active) {
			releaseReclaimGuard(file, ownership);
			return undefined;
		}
		if (Date.now() - snapshot.stat.mtimeMs > DEAD_GUARD_GRACE_MS) {
			try {
				fs.rmSync(candidate, { force: true });
			} catch {
				// Best effort: an undeletable dead guard is still ignored by contenders.
			}
		}
	}
	return ownership;
}

/** Remove only the unique file whose full token and inode still match ours. */
export function releaseReclaimGuard(file: string, ownership: ReclaimGuardOwnership): void {
	const base = `${path.resolve(file)}.reclaim`;
	if (path.dirname(ownership.file) !== path.dirname(base) ||
		!path.basename(ownership.file).startsWith(`${path.basename(base)}.`)) return;
	const current = readSnapshot(ownership.file);
	if (current.status !== "present") return;
	const snapshot = current.snapshot;
	if (snapshot.payload !== ownership.payload || snapshot.stat.dev !== ownership.dev || snapshot.stat.ino !== ownership.ino) {
		return;
	}
	try {
		fs.rmSync(ownership.file, { force: true });
	} catch {
		// Best effort: a dead owner's unique file is ignored by later contenders.
	}
}


/**
 * Remove a file only when its payload and inode are still exactly the ones `ownership`
 * recorded. True when it was removed. Used to free a lock its own owner created when no
 * reclaim guard could be taken: a file nobody else owns cannot be stranded by removing it.
 */
export function removeOwnedFile(file: string, ownership: { payload: string; dev: number; ino: number }): boolean {
	const current = readSnapshot(file);
	if (current.status !== "present") return false;
	const snapshot = current.snapshot;
	if (snapshot.payload !== ownership.payload || snapshot.stat.dev !== ownership.dev || snapshot.stat.ino !== ownership.ino) {
		return false;
	}
	try {
		fs.rmSync(file, { force: true });
		return true;
	} catch {
		return false;
	}
}
