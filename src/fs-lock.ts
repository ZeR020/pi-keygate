// fs-lock.ts — shared PID liveness, atomic 0600 writes, and cross-process file locks.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { acquireReclaimGuard, isLiveOwnerPayload, releaseReclaimGuard, removeOwnedFile } from "./guard.ts";

/** How long a lock may live before a recycled PID is assumed. */
export const LOCK_TTL_MS = 5_000;
/** How long a writer waits for another process to release a lock. */
export const LOCK_WAIT_MS = 250;
/** How many times a release retries for its reclaim guard before freeing its own lock unguarded. */
const RELEASE_GUARD_RETRIES = 3;

type LockOwnership = { payload: string; dev: number; ino: number };
type FileSnapshot = { stat: fs.Stats; payload: string };

const writeLockDepth = new Map<string, number>();

/** Only ESRCH proves the process is gone; any other error (EPERM, EIO, ...) fails closed as alive. */
export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
	}
}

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

/**
 * Run `fn` while holding the cross-process lock beside `file` (`<file>.lock`).
 * Reentrant within this process. `onLockFailure` runs when the lock cannot be acquired.
 */
export function withFileLock<T>(file: string, fn: () => T, onLockFailure: () => T): T {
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

/**
 * Write `data` to a unique exclusive temp path beside `file`, then rename it into place.
 * Returns undefined on success or `cannot write <file>: <code>` on failure.
 * No chmod is needed: O_CREAT | O_EXCL with 0o600 never grants group/other access.
 */
export function atomicWriteFile(
	file: string,
	data: string,
	options: { pid?: number; suffix?: string } = {},
): string | undefined {
	let temp: string | undefined;
	let fd: number | undefined;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		const pid = options.pid ?? process.pid;
		const suffix = options.suffix ?? ".keygate.tmp";
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const candidate = `${file}.${pid}.${randomBytes(6).toString("hex")}${suffix}`;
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
		fs.renameSync(temp, file);
		temp = undefined;
		return undefined;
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
				// best effort cleanup
			}
		}
		const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "write error";
		return `cannot write ${file}: ${code}`;
	}
}
