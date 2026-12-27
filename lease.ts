// lease.ts — cross-process entry leases via atomic exclusive-create files.
//
// Entry leases are API-key only: Pi's auth.json holds one OAuth credential per
// provider id, so two processes cannot hold different accounts for one provider.
// A lease is a preference (never a deadlock), and a claim is stale when its
// owner pid is dead or the file is older than its TTL.

import * as fs from "node:fs";
import * as path from "node:path";
import { leaseDir } from "./config.ts";

/** How long a claim may live before a recycled pid is assumed. */
const LEASE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A fresh empty file may still be mid-creation; don't mistake it for stale. */
const EMPTY_CLAIM_GRACE_MS = 500;
const RECLAIM_GUARD_TTL_MS = 5_000;

export type ClaimResult = "acquired" | "held" | "unavailable";

/** File-name-safe form of a provider/entry name; dots are escaped so the "." delimiter is unambiguous. */
export function safeName(value: string): string {
	return value.replace(/[^A-Za-z0-9_-]/g, (char) => {
		return `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`;
	});
}

function leaseFile(providerId: string, entryName: string): string {
	return path.join(leaseDir(), `${safeName(providerId)}.${safeName(entryName)}.lease`);
}

/** The pid recorded in a claim file, or undefined when it cannot be read. */
export function readOwner(file: string): number | undefined {
	try {
		const raw = fs.readFileSync(file, "utf-8").trim();
		const pid = Number(raw);
		return Number.isInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/** True when a process with this pid is still running. */
export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** True when a claim is abandoned and may be taken over. */
export function isStale(file: string, owner: number | undefined, ttlMs = LEASE_TTL_MS): boolean {
	if (owner === undefined) {
		try {
			const stat = fs.statSync(file);
			// A very young 0-byte claim is a write in progress, not a dead one.
			if (stat.size === 0 && Date.now() - stat.mtimeMs < EMPTY_CLAIM_GRACE_MS) return false;
		} catch {
			return true;
		}
		return true;
	}
	if (!pidAlive(owner)) return true;
	try {
		return Date.now() - fs.statSync(file).mtimeMs > ttlMs;
	} catch {
		return true;
	}
}

function reclaimGuard(file: string): string {
	return `${file}.reclaim`;
}

/** Atomic per-claim takeover guard so only one claimant can clean up a stale file. */
function acquireReclaimGuard(file: string, pid: number): boolean {
	const guard = reclaimGuard(file);
	const payload = `${pid}\n`;
	try {
		fs.writeFileSync(guard, payload, { encoding: "utf-8", flag: "wx", mode: 0o600 });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
	}
	const owner = readOwner(guard);
	if (!isStale(guard, owner, RECLAIM_GUARD_TTL_MS)) return false;
	const tomb = `${guard}.${pid}.${Math.random().toString(36).slice(2, 8)}.stale`;
	try {
		fs.renameSync(guard, tomb);
	} catch {
		return false;
	}
	try {
		fs.rmSync(tomb, { force: true });
	} catch {
		// Best effort cleanup.
	}
	try {
		fs.writeFileSync(guard, payload, { encoding: "utf-8", flag: "wx", mode: 0o600 });
		return true;
	} catch {
		return false;
	}
}

function releaseReclaimGuard(file: string, pid: number): void {
	const guard = reclaimGuard(file);
	try {
		if (readOwner(guard) === pid) fs.rmSync(guard, { force: true });
	} catch {
		// Best effort: a stale guard expires after RECLAIM_GUARD_TTL_MS.
	}
}

function removeStaleFile(file: string, pid: number): boolean {
	if (!acquireReclaimGuard(file, pid)) return false;
	try {
		const owner = readOwner(file);
		if (!isStale(file, owner)) return false;
		fs.rmSync(file, { force: true });
		return true;
	} catch {
		return false;
	} finally {
		releaseReclaimGuard(file, pid);
	}
}

/**
 * Shared atomic claim primitive (also used by quota-cache.ts).
 * Creates the claim with wx; refreshes our own claim and re-verifies ownership;
 * takes over only a stale claim after re-checking the file didn't change.
 */
export function claimFile(
	file: string,
	ttlMs: number = LEASE_TTL_MS,
	options: { pid?: number } = {},
): ClaimResult {
	const pid = options.pid ?? process.pid;
	const payload = `${pid}\n`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	} catch {
		return "unavailable";
	}
	try {
		fs.writeFileSync(file, payload, { encoding: "utf-8", flag: "wx", mode: 0o600 });
		return "acquired";
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") return "unavailable";
	}
	const owner = readOwner(file);
	if (owner === pid) {
		try {
			const now = new Date();
			fs.utimesSync(file, now, now);
		} catch {
			// Best effort; the owner re-check below is the verdict.
		}
		return readOwner(file) === pid ? "acquired" : "held";
	}
	if (!isStale(file, owner, ttlMs)) return "held";
	if (!acquireReclaimGuard(file, pid)) return "held";
	try {
		const ownerNow = readOwner(file);
		if (ownerNow === pid) {
			try {
				const now = new Date();
				fs.utimesSync(file, now, now);
			} catch {
				// Best effort; the owner re-check below is the verdict.
			}
			return readOwner(file) === pid ? "acquired" : "held";
		}
		if (!isStale(file, ownerNow, ttlMs)) return "held";

		let before: fs.Stats | undefined;
		let ownerBefore: number | undefined;
		try {
			before = fs.statSync(file);
			ownerBefore = readOwner(file);
		} catch {
			before = undefined;
		}
		if (before && !isStale(file, ownerBefore, ttlMs)) return "held";
		if (before) {
			const now = fs.statSync(file);
			if (
				now.mtimeMs !== before.mtimeMs ||
				now.ino !== before.ino ||
				now.size !== before.size ||
				readOwner(file) !== ownerBefore
			) {
				return "held";
			}
			fs.rmSync(file, { force: true });
		}
		fs.writeFileSync(file, payload, { encoding: "utf-8", flag: "wx", mode: 0o600 });
		return "acquired";
	} catch {
		return "held";
	} finally {
		releaseReclaimGuard(file, pid);
	}
}

/** Shared release primitive: removes only our own claim (or an old empty/unowned file). */
export function releaseFile(file: string, options: { pid?: number } = {}): void {
	const pid = options.pid ?? process.pid;
	const owner = readOwner(file);
	if (owner !== undefined && owner !== pid) return;
	if (owner === undefined) {
		try {
			const stat = fs.statSync(file);
			if (stat.size === 0 && Date.now() - stat.mtimeMs < EMPTY_CLAIM_GRACE_MS) return;
		} catch {
			return;
		}
	}
	try {
		fs.rmSync(file, { force: true });
	} catch {
		// Best effort: a leftover claim is reclaimed once its owner is gone.
	}
}

/** Claim one pool entry for this process. */
export function claimLease(providerId: string, entryName: string): boolean {
	return claimFile(leaseFile(providerId, entryName), LEASE_TTL_MS) === "acquired";
}

/** Release a claim held by this process (never steals another process's claim). */
export function releaseLease(providerId: string, entryName: string): void {
	releaseFile(leaseFile(providerId, entryName));
}

/** Release every entry lease this process holds. */
export function releaseOwnLeases(): void {
	let names: string[];
	try {
		names = fs.readdirSync(leaseDir());
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.endsWith(".lease")) continue;
		const file = path.join(leaseDir(), name);
		if (readOwner(file) === process.pid) {
			try {
				fs.rmSync(file, { force: true });
			} catch {
				// Best effort.
			}
		}
	}
}

/** Indices of entries another live process is currently using. */
export function leasedByOthers(
	providerId: string,
	entryNames: readonly string[],
): Set<number> {
	const leased = new Set<number>();
	const dir = leaseDir();
	const wanted = new Map<string, number>();
	entryNames.forEach((entryName, index) => {
		wanted.set(path.basename(leaseFile(providerId, entryName)), index);
	});
	let files: string[];
	try {
		files = fs.readdirSync(dir);
	} catch {
		return leased;
	}
	const prefix = `${safeName(providerId)}.`;
	for (const name of files) {
		if (!name.startsWith(prefix) || !name.endsWith(".lease")) continue;
		const file = path.join(dir, name);
		const owner = readOwner(file);
		const index = wanted.get(name);
		if (index === undefined) {
			if (owner !== undefined && owner !== process.pid && isStale(file, owner)) {
				removeStaleFile(file, process.pid);
			}
			continue;
		}
		if (owner === process.pid) continue;
		if (isStale(file, owner)) {
			removeStaleFile(file, process.pid);
			continue;
		}
		leased.add(index);
	}
	return leased;
}

/** The pid holding a claim on one entry (undefined when free or stale). */
export function leaseOwner(providerId: string, entryName: string): number | undefined {
	const file = leaseFile(providerId, entryName);
	const owner = readOwner(file);
	if (owner === undefined) return undefined;
	if (isStale(file, owner)) return undefined;
	return owner;
}
