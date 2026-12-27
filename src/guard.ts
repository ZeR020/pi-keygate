// guard.ts — ownership-safe, per-claimant guards for stale-file recovery.
//
// A guard is a unique file, never a shared pathname reclaimed by rename/unlink.
// Other contenders only read it. Consequently no claimant can displace a live
// guard, and release can only unlink the exact file created by its owner.

import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

const INCOMPLETE_GUARD_GRACE_MS = 5_000;

export type ReclaimGuardOwnership = { file: string; payload: string; dev: number; ino: number };
type FileSnapshot = { stat: fs.Stats; payload: string };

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

/** undefined = missing; null = changed while observed, so fail closed. */
function stableSnapshot(file: string): FileSnapshot | null | undefined {
	const first = snapshotFile(file);
	if (!first) return undefined;
	const second = snapshotFile(file);
	return second && sameSnapshot(first, second) ? first : null;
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
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** True only for a parseable owner PID that still exists (EPERM counts alive). */
export function isLiveOwnerPayload(payload: string): boolean {
	const pid = ownerPid(payload);
	return pid !== undefined && pidAlive(pid);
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
 * however old it is; dead/malformed guards are ignored but never removed. Two
 * simultaneous newcomers can both defer, which is safe for a lease preference.
 */
export function acquireReclaimGuard(file: string, pid = process.pid): ReclaimGuardOwnership | undefined {
	const base = `${file}.reclaim`;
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
	}
	return ownership;
}

/** Remove only the unique file whose full token and inode still match ours. */
export function releaseReclaimGuard(file: string, ownership: ReclaimGuardOwnership): void {
	const base = `${file}.reclaim`;
	if (path.dirname(ownership.file) !== path.dirname(base) ||
		!path.basename(ownership.file).startsWith(`${path.basename(base)}.`)) return;
	const current = snapshotFile(ownership.file);
	if (!current || current.payload !== ownership.payload || current.stat.dev !== ownership.dev || current.stat.ino !== ownership.ino) {
		return;
	}
	try {
		fs.rmSync(ownership.file, { force: true });
	} catch {
		// Best effort: a dead owner's unique file is ignored by later contenders.
	}
}
