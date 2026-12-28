// config.ts — user-level config load/normalize, atomic writer, bulk key parser.

import { MAX_ONERROR_RETRIES, MAX_ONERROR_WAIT_MS, parseRetryStep } from "./quota.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
	AccountEntry,
	ApiKey,
	KeyGateConfig,
	NotificationLevel,
	OAuthCredential,
	PoolKind,
	ProviderConfig,
	QuotaBucketConfig,
	QuotaConfig,
	QuotaEndpointConfig,
	QuotaKind,
	QuotaOnErrorConfig,
	QuotaPath,
	QuotaResetFormat,
	QuotaSource,
	QuotaUnit,
	RotationStrategy,
	RotationTriggerReason,
	RotationTriggers,
	TriggerPolicy,
} from "./types.ts";
import { STORED_LOGIN_NAME } from "./types.ts";
import { detectIdentity, resolveUserPath, validateIdentityPath } from "./identity.ts";
import { acquireReclaimGuard, isLiveOwnerPayload, releaseReclaimGuard, removeOwnedFile } from "./guard.ts";
import { isOAuthCredential } from "./oauth.ts";

export type ConfigUpdateResult = { updated: number } | { error: string };

/**
 * Expand `$NAME` / `${NAME}`; `$$` is a literal `$` and unresolved names stay verbatim.
 *
 * `unresolved` reports what THIS pass could not resolve. The expanded result is never
 * scanned again: a legitimate secret that happens to contain `$word`, and the `$` an
 * escaped `$$` leaves behind, are both values — not references.
 */
function expandEnvTracked(value: string): { value: string; unresolved: boolean } {
	if (!value.includes("$")) return { value, unresolved: false };
	let unresolved = false;
	const expanded = value.replace(
		/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
		(match, braced, bare) => {
			if (match === "$$") return "$";
			const name: string = braced ?? bare;
			const resolved = process.env[name];
			if (resolved === undefined) {
				unresolved = true;
				return `$${name}`;
			}
			return resolved;
		},
	);
	return { value: expanded, unresolved };
}

/** Expand `$NAME` / `${NAME}`; `$$` is a literal `$` and unresolved names stay verbatim. */
export function expandEnv(value: string): string {
	return expandEnvTracked(value).value;
}

function expandHome(value: string): string {
	if (value === "~") return os.homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) {
		return path.join(os.homedir(), value.slice(2));
	}
	return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate an OAuth credential, preserving extra provider fields via JSON round-trip. */
export function validateCredential(
	value: unknown,
): { credential: OAuthCredential } | { error: string } {
	if (!isRecord(value)) return { error: "not a JSON object" };
	if (value.type !== "oauth") {
		// Never serialize the value: a credential object with an opaque secret in the wrong
		// field would put that secret into a warning, and a warning reaches the user.
		return { error: `type must be the string "oauth"` };
	}
	if (typeof value.access !== "string" || value.access.length === 0) {
		return { error: "missing or empty `access`" };
	}
	if (typeof value.refresh !== "string" || value.refresh.length === 0) {
		return { error: "missing or empty `refresh`" };
	}
	if (typeof value.expires !== "number" || !Number.isInteger(value.expires)) {
		return { error: "missing integer `expires`" };
	}
	let clone: OAuthCredential;
	try {
		clone = JSON.parse(JSON.stringify(value)) as OAuthCredential;
	} catch {
		return { error: "not JSON-serializable" };
	}
	return { credential: clone };
}

/** Resolve `credential` from an inline object, `$ENV` JSON, or `@file`. */
export function parseAccountCredential(
	raw: unknown,
	baseDir?: string,
): { credential: OAuthCredential } | { error: string } {
	if (isRecord(raw)) return validateCredential(raw);
	if (typeof raw !== "string" || raw.length === 0) {
		return { error: `expected an object, "$VAR", or "@file"` };
	}

	if (raw.startsWith("@")) {
		let filePath = expandHome(raw.slice(1).trim());
		if (!filePath) return { error: "empty @file path" };
		if (!path.isAbsolute(filePath) && baseDir) filePath = path.resolve(baseDir, filePath);
		let text: string;
		try {
			text = fs.readFileSync(filePath, "utf-8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code ?? "read error";
			return { error: `cannot read ${filePath} (${code})` };
		}
		try {
			return validateCredential(JSON.parse(text));
		} catch {
			return { error: `${filePath} is not valid JSON` };
		}
	}

	const expanded = expandEnvTracked(raw);
	if (expanded.unresolved) {
		return { error: "references an environment variable that is not set" };
	}
	const trimmed = expanded.value.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
		return { error: "environment value is not a JSON object" };
	}
	try {
		return validateCredential(JSON.parse(trimmed));
	} catch {
		return { error: "environment value is not valid JSON" };
	}
}

// ---------------------------------------------------------------------------
// Cross-process locked atomic config writes
// ---------------------------------------------------------------------------

const CONFIG_LOCK_TTL_MS = 5_000;
const CONFIG_LOCK_WAIT_MS = 250;
const writeLockDepth = new Map<string, number>();

type LockOwnership = { payload: string; dev: number; ino: number };
type FileSnapshot = { stat: fs.Stats; payload: string };

function sleepSync(ms: number): void {
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
	} catch {
		// No shared memory available; the caller's deadline still bounds waiting.
	}
}

function writeLockFile(): string {
	// The lock follows the config file, not the agent profile: two profiles sharing
	// PI_KEYGATE_CONFIG must contend on the same lock.
	return `${configPath()}.lock`;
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


function acquireWriteLock(lock: string): LockOwnership | undefined {
	try {
		fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
	} catch {
		return undefined;
	}
	const payload = `${process.pid}:${randomBytes(8).toString("hex")}\n`;
	const deadline = Date.now() + CONFIG_LOCK_WAIT_MS;
	for (;;) {
		const created = createLockFile(lock, payload);
		if (created) return created;
		const before = snapshotFile(lock);
		if (before && Date.now() - before.stat.mtimeMs > CONFIG_LOCK_TTL_MS && !isLiveOwnerPayload(before.payload)) {
			const guard = acquireReclaimGuard(lock);
			if (guard) {
				try {
					const current = snapshotFile(lock);
					if (current && sameSnapshot(before, current) && Date.now() - current.stat.mtimeMs > CONFIG_LOCK_TTL_MS && !isLiveOwnerPayload(current.payload)) {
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

function releaseWriteLock(lock: string, ownership: LockOwnership): void {
	let guard = acquireReclaimGuard(lock);
	if (!guard) {
		// Same rule as the state file: retry briefly, then free OUR OWN lock (verified by
		// payload and inode) rather than leaving it behind for the rest of the TTL.
		for (let attempt = 0; attempt < 3 && !guard; attempt += 1) {
			sleepSync(CONFIG_LOCK_WAIT_MS);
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

function withConfigWriteLock<T>(fn: () => T, onLockFailure: () => T): T {
	const lock = writeLockFile();
	const depth = writeLockDepth.get(lock) ?? 0;
	const ownership = depth === 0 ? acquireWriteLock(lock) : undefined;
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
			if (ownership) releaseWriteLock(lock, ownership);
		}
	}
}

function writeConfigAtomic(file: string, parsed: Record<string, unknown>): string | undefined {
	let temp: string | undefined;
	let fd: number | undefined;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		const data = `${JSON.stringify(parsed, null, 2)}\n`;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const candidate = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.keygate.tmp`;
			try {
				fd = fs.openSync(candidate, "wx", 0o600);
				// From this point onward we own the exclusively created path; track it
				// before a partial write can fail and leave it behind.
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
		const code = (error as NodeJS.ErrnoException)?.code ?? "write error";
		return `cannot write ${file}: ${code}`;
	}
}

/**
 * Read-modify-write the config under the cross-process lock. Parse failures
 * never quote file content, and corrupt/non-object files are never overwritten.
 */
export function updateConfigFile(
	mutator: (parsed: Record<string, unknown>) => boolean,
	opts?: { createIfMissing?: boolean },
): ConfigUpdateResult {
	const file = configPath();
	return withConfigWriteLock(() => {
		let text: string | undefined;
		let created = false;
		try {
			text = fs.readFileSync(file, "utf-8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" && opts?.createIfMissing) {
				created = true;
			} else {
				return { error: `cannot read ${file}: ${code ?? "read error"}` };
			}
		}

		let parsed: Record<string, unknown> = { providers: [] };
		if (!created) {
			let value: unknown;
			try {
				value = JSON.parse(text ?? "");
			} catch {
				// Do not include parser details: they may quote credentials.
				return { error: `cannot parse ${file} as JSON` };
			}
			if (!isRecord(value)) return { error: `${file} is not a JSON object` };
			parsed = value;
			if (parsed.providers === undefined) parsed.providers = [];
			if (!Array.isArray(parsed.providers)) {
				return { error: `${file} has a non-array "providers" field` };
			}
		}

		let changed = false;
		try {
			changed = mutator(parsed) === true;
		} catch {
			return { error: `cannot update ${file}` };
		}
		if (!Array.isArray(parsed.providers)) {
			return { error: `${file} has a non-array "providers" field` };
		}
		if (!changed && !created) return { updated: 0 };
		const writeError = writeConfigAtomic(file, parsed);
		if (writeError) return { error: writeError };
		return { updated: 1 };
	}, () => ({ error: `config file ${file} is locked by another writer; try again` }));
}

function providersOf(parsed: Record<string, unknown>): Array<Record<string, unknown>> {
	return Array.isArray(parsed.providers)
		? (parsed.providers as Array<Record<string, unknown>>)
		: [];
}

function findProvider(parsed: Record<string, unknown>, name: string): Record<string, unknown> | undefined {
	const wanted = name.toLowerCase();
	return providersOf(parsed).find(
		(provider) =>
			isRecord(provider) &&
			typeof provider.name === "string" &&
			provider.name.toLowerCase() === wanted,
	);
}

function withCreateIfMissing(opts?: { createIfMissing?: boolean }): { createIfMissing: boolean } {
	return { createIfMissing: opts?.createIfMissing ?? true };
}

/** True when two stored credentials carry the same secrets and expiry (extra fields may differ). */
function sameStoredCredential(a: unknown, b: unknown): boolean {
	if (!isRecord(a) || !isRecord(b)) return false;
	return a.access === b.access && a.refresh === b.refresh && a.expires === b.expires;
}

/** The account a stored credential names, read by the same rules the runtime uses. */
function storedIdentity(credential: unknown, identityPath?: string): { value: string } | undefined {
	if (!isRecord(credential)) return undefined;
	const blob = credential as OAuthCredential;
	if (identityPath) {
		const configured = resolveUserPath(blob, identityPath);
		if (configured) return configured;
	}
	return detectIdentity(blob);
}

export interface CredentialWriteBackOptions {
	createIfMissing?: boolean;
	/** The credential the caller last saw in each slot, keyed like `updates`. */
	expected: ReadonlyMap<string, OAuthCredential | undefined>;
	/** The pool's `identityPath`, so the same-account check reads the configured claim. */
	identityPath?: string | undefined;
}

export type CredentialWriteBackResult =
	| { updated: number }
	| { error: string }
	| { conflict: true; error: string };

/**
 * Why an entry's on-disk credential may not be replaced by `incoming`, or undefined when it may.
 *
 * `expected` is what the caller last saw in that slot. Disk still holding it means the write
 * is the refresh it claims to be. Anything else is a different writer's work: the same account
 * (provably, by stable identity) is accepted only when `incoming` is not older than what is on
 * disk (or is already identical), and so is `incoming` being provably that same account when no
 * expectation exists; everything else is refused as ambiguous, stale or conflicting.
 */
function credentialWriteConflict(
	onDisk: unknown,
	incoming: OAuthCredential,
	expected: OAuthCredential | undefined,
	identityPath: string | undefined,
): string | undefined {
	if (!isOAuthCredential(onDisk)) return "it no longer holds an OAuth login";
	const diskExpiry = (onDisk as OAuthCredential).expires;
	const notOlder = (): boolean =>
		typeof diskExpiry === "number" && typeof incoming.expires === "number" && incoming.expires >= diskExpiry;
	if (expected !== undefined) {
		if (sameStoredCredential(onDisk, expected)) return undefined;
		const disk = storedIdentity(onDisk, identityPath);
		const known = storedIdentity(expected, identityPath);
		if (disk && known && disk.value === known.value) {
			if (sameStoredCredential(onDisk, incoming) || notOlder()) return undefined;
			return "a newer credential is already stored on disk";
		}
		if (!disk || !known) return "its credential changed on disk and cannot be proven to be the same account";
		return "another writer replaced it with a different account";
	}
	const disk = storedIdentity(onDisk, identityPath);
	const next = storedIdentity(incoming, identityPath);
	if (disk && next && disk.value === next.value) {
		if (sameStoredCredential(onDisk, incoming) || notOlder()) return undefined;
		return "a newer credential is already stored on disk";
	}
	return "the credential on disk cannot be proven to belong to the same account";
}
/**
 * Merge refreshed OAuth credentials into inline-object entries in the config.
 *
 * The caller says which credential it last saw in each slot; under the write lock the
 * on-disk copy is checked against it, so a refresh can never land on an entry another
 * session replaced (or on two entries that share a name). Nothing is written when any
 * entry conflicts.
 */
export function writeBackCredentials(
	updates: ReadonlyMap<string, OAuthCredential>,
	opts: CredentialWriteBackOptions,
): CredentialWriteBackResult {
	if (updates.size === 0) return { updated: 0 };
	let updated = 0;
	let conflict: string | undefined;
	const result = updateConfigFile((parsed) => {
		const seenProviders = new Set<string>();
		for (const provider of providersOf(parsed)) {
			if (!isRecord(provider) || typeof provider.name !== "string") continue;
			const providerKey = provider.name.toLowerCase();
			if (seenProviders.has(providerKey)) continue;
			seenProviders.add(providerKey);
			const accounts = provider.accounts;
			if (!Array.isArray(accounts)) continue;
			for (const account of accounts) {
				if (!isRecord(account) || typeof account.name !== "string") continue;
				const key = `${provider.name}\u0000${account.name}`;
				const incoming = updates.get(key);
				if (!incoming) continue;
				// Only rewrite an inline object; `$ENV`/`@file` sources stay the user's.
				if (!isRecord(account.credential)) continue;
				const named = accounts.filter(
					(candidate) => isRecord(candidate) && candidate.name === account.name,
				);
				if (named.length > 1) {
					conflict = `refusing to update "${account.name}" in "${provider.name}": more than one entry on disk has that name`;
					return false;
				}
				const reason = credentialWriteConflict(
					account.credential,
					incoming,
					opts.expected.get(key),
					opts.identityPath,
				);
				if (reason) {
					conflict = `refusing to update "${account.name}" in "${provider.name}": ${reason}`;
					return false;
				}
				const merged = { ...account.credential, ...incoming };
				if (JSON.stringify(merged) === JSON.stringify(account.credential)) continue;
				account.credential = merged;
				updated += 1;
			}
		}
		return updated > 0;
	}, opts);
	if (conflict) return { conflict: true, error: conflict };
	if ("error" in result) return result;
	return { updated };
}
/** Persist a pool's strategy; `"failover"` deletes the field. */
export function writeBackStrategy(
	providerName: string,
	strategy: RotationStrategy,
	opts?: { createIfMissing?: boolean },
): ConfigUpdateResult {
	let updated = 0;
	const result = updateConfigFile((parsed) => {
		const provider = findProvider(parsed, providerName);
		if (!provider) return false;
		if (strategy === "failover") {
			if (provider.strategy === undefined) return false;
			delete provider.strategy;
		} else {
			if (provider.strategy === strategy) return false;
			provider.strategy = strategy;
		}
		updated = 1;
		return true;
	}, opts);
	if ("error" in result) return result;
	return { updated };
}

/** Persist the top-level notification level. */
export function writeBackNotifications(
	level: NotificationLevel,
	opts?: { createIfMissing?: boolean },
): ConfigUpdateResult {
	let updated = 0;
	const result = updateConfigFile((parsed) => {
		if (parsed.notifications === level) return false;
		parsed.notifications = level;
		updated = 1;
		return true;
	}, withCreateIfMissing(opts));
	if ("error" in result) return result;
	return { updated };
}

type TriggerPatch = Partial<Record<keyof TriggerPolicy, boolean | undefined>>;

function sanitizeTriggerMap(raw: unknown): Record<string, boolean> {
	const result: Record<string, boolean> = {};
	if (!isRecord(raw)) return result;
	for (const key of TRIGGER_KEYS) {
		if (typeof raw[key] === "boolean") result[key] = raw[key];
	}
	return result;
}

/**
 * Persist global triggers (`providerName` undefined/null/"global") or a
 * provider's partial overrides (`undefined` value removes the override).
 */
export function writeBackTriggers(
	providerName: string | null | undefined,
	triggers: TriggerPatch | keyof TriggerPolicy,
	value?: boolean | undefined,
	opts?: { createIfMissing?: boolean },
): ConfigUpdateResult {
	const patch: TriggerPatch =
		typeof triggers === "string" ? { [triggers]: value } : isRecord(triggers) ? triggers : {};
	const global =
		providerName === undefined ||
		providerName === null ||
		providerName === "" ||
		providerName.toLowerCase() === "global";
	let changed = false;
	const result = updateConfigFile((parsed) => {
		if (global) {
			const before = JSON.stringify(parsed.triggers);
			const next = sanitizeTriggerMap(parsed.triggers);
			for (const [key, value] of Object.entries(patch)) {
				if (!TRIGGER_KEYS.includes(key as keyof TriggerPolicy)) continue;
				if (typeof value === "boolean") next[key] = value;
				else if (value === undefined) delete next[key];
			}
			if (Object.keys(next).length === 0) delete parsed.triggers;
			else parsed.triggers = next;
			changed = JSON.stringify(parsed.triggers) !== before;
			return changed;
		}
		if (typeof providerName !== "string") return false;
		const provider = findProvider(parsed, providerName);
		if (!provider) return false;
		const before = JSON.stringify([provider.triggers, provider.rotateOnQuota]);
		const next = sanitizeTriggerMap(provider.triggers);
		let touchedQuota = false;
		for (const [key, value] of Object.entries(patch)) {
			if (!TRIGGER_KEYS.includes(key as keyof TriggerPolicy)) continue;
			if (typeof value === "boolean") next[key] = value;
			else if (value === undefined) delete next[key];
			if (key === "quota") touchedQuota = true;
		}
		if (Object.keys(next).length === 0) delete provider.triggers;
		else provider.triggers = next;
		// The legacy alias is not a second setting: left in place it would take effect again
		// on the next load and undo the choice just written. So an explicit edit (set OR
		// inherit) of the modern quota trigger retires it. Other triggers leave it alone.
		if (touchedQuota && provider.rotateOnQuota !== undefined) delete provider.rotateOnQuota;
		changed = JSON.stringify([provider.triggers, provider.rotateOnQuota]) !== before;
		return changed;
	}, withCreateIfMissing(opts));
	if ("error" in result) return result;
	return { updated: changed ? 1 : 0 };
}

const SETTING_KEYS = [
	"maxRetries",
	"cooldownMs",
	"overloadedCooldownMs",
	"notifications",
	"leases",
	"useStoredLoginFirst",
	"showFullKeys",
] as const;
type SettingKey = (typeof SETTING_KEYS)[number];

/** A top-level numeric setting: a non-negative whole number, exactly what the schema allows. */
export function isValidSettingNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/** Persist validated top-level settings. */
export function writeBackSettings(
	patch: Partial<Record<SettingKey, unknown>>,
	opts?: { createIfMissing?: boolean },
): ConfigUpdateResult {
	const safePatch = isRecord(patch) ? patch : {};
	let changed = false;
	const result = updateConfigFile((parsed) => {
		const before = JSON.stringify(SETTING_KEYS.map((key) => parsed[key]));
		for (const key of SETTING_KEYS) {
			if (!(key in safePatch) || safePatch[key] === undefined) continue;
			const value = safePatch[key];
			if (key === "notifications") {
				if (value === "all" || value === "quiet" || value === "silent") parsed[key] = value;
			} else if (key === "leases" || key === "useStoredLoginFirst" || key === "showFullKeys") {
				if (typeof value === "boolean") parsed[key] = value;
			} else if (isValidSettingNumber(value)) {
				parsed[key] = value;
			}
		}
		changed = JSON.stringify(SETTING_KEYS.map((key) => parsed[key])) !== before;
		return changed;
	}, withCreateIfMissing(opts));
	if ("error" in result) return result;
	return { updated: changed ? 1 : 0 };
}

/** Ensure a provider pool exists, creating the config file and pool on demand. */
export function ensureProviderPool(
	providerName: string,
	kind: PoolKind,
	opts?: { createIfMissing?: boolean },
): ConfigUpdateResult {
	const name = typeof providerName === "string" ? providerName.trim() : "";
	if (!name) return { error: "provider name is required" };
	let updated = 0;
	const result = updateConfigFile((parsed) => {
		const providers = providersOf(parsed);
		const exists = providers.some(
			(provider) =>
				isRecord(provider) &&
				typeof provider.name === "string" &&
				provider.name.toLowerCase() === name.toLowerCase(),
		);
		if (exists) return false;
		providers.push(kind === "keys" ? { name, keys: [] } : { name, accounts: [] });
		parsed.providers = providers;
		updated = 1;
		return true;
	}, withCreateIfMissing(opts));
	if ("error" in result) return result;
	return { updated };
}

type ExternalPoolReference = { kind: "environment"; target: string } | { kind: "file"; target: string };

/** Detect `$ENV` / `@file` in a raw pool field so in-place updates never overwrite it. */
function externalPoolReference(raw: unknown): ExternalPoolReference | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (trimmed.startsWith("@")) {
		return { kind: "file", target: trimmed.slice(1).trim() || trimmed };
	}
	const match = /(?<!\$)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(trimmed);
	const variable = match?.[1] ?? match?.[2];
	return variable ? { kind: "environment", target: variable } : undefined;
}

function externalReferenceError(
	providerName: string,
	entryName: string,
	field: "value" | "credential",
	reference: ExternalPoolReference,
): string {
	const source =
		reference.kind === "environment"
			? `environment variable "${reference.target}"`
			: `file "${reference.target}"`;
	const action =
		reference.kind === "environment" ? "update that environment variable instead" : "update that file instead";
	return `refusing to update "${entryName}" in "${providerName}": ${field} is stored in ${source}; ${action}`;
}

/** Choose a unique, case-insensitively colliding-free pool entry name. */
export function uniquePoolEntryName(
	base: string,
	existingNames: readonly string[],
): { name: string; adjusted: boolean } {
	const wanted = base.trim() || "entry";
	const taken = new Set(existingNames.map((name) => name.toLowerCase()));
	const wantedKey = wanted.toLowerCase();
	if (!taken.has(wantedKey)) return { name: wanted, adjusted: false };
	let suffix = 2;
	while (taken.has(`${wantedKey}-${suffix}`)) suffix += 1;
	return { name: `${wanted}-${suffix}`, adjusted: true };
}

/** What one pool-entry write carries; an account update names the credential it expects on disk. */
export type PoolEntryWrite = {
	name: string;
	value?: string;
	credential?: OAuthCredential;
	/** The credential the caller last saw in this slot; an account update verifies it under the lock. */
	expected?: OAuthCredential | undefined;
};

/** Add, update, or remove one pool entry in place; active state lives elsewhere. */
export function writeBackPoolEntry(
	providerName: string,
	action: "add" | "update" | "remove",
	entry: PoolEntryWrite,
	opts?: { createIfMissing?: boolean; identityPath?: string | undefined },
): ConfigUpdateResult {
	let updated = 0;
	let failure: string | undefined;
	const result = updateConfigFile((parsed) => {
		const provider = findProvider(parsed, providerName);
		if (!provider) return false;
		const keys = Array.isArray(provider.keys)
			? (provider.keys as Array<Record<string, unknown>>)
			: undefined;
		const accounts = Array.isArray(provider.accounts)
			? (provider.accounts as Array<Record<string, unknown>>)
			: undefined;
		const list = keys ?? accounts;
		if (!list) return false;

		if (action === "add") {
			if (list.some((item) => isRecord(item) && item.name === entry.name)) return false;
			if (keys) {
				if (typeof entry.value !== "string") return false;
				list.push({ name: entry.name, value: escapeEnvLiteral(entry.value) });
			} else {
				if (!entry.credential) return false;
				list.push({ name: entry.name, credential: entry.credential });
			}
			updated = 1;
			return true;
		}

		if (action === "update") {
			const item = list.find((candidate) => isRecord(candidate) && candidate.name === entry.name);
			if (!item) return false;
			if (keys) {
				if (typeof entry.value !== "string") return false;
				if (typeof item.value !== "string") {
					failure = `entry "${entry.name}" in "${providerName}" has no inline value to update`;
					return false;
				}
				const reference = externalPoolReference(item.value);
				if (reference) {
					failure = externalReferenceError(providerName, entry.name, "value", reference);
					return false;
				}
				const storedValue = escapeEnvLiteral(entry.value);
				if (item.value === storedValue) return false;
				item.value = storedValue;
			} else {
				if (!entry.credential) return false;
				const reference = externalPoolReference(item.credential);
				if (reference) {
					failure = externalReferenceError(providerName, entry.name, "credential", reference);
					return false;
				}
				if (!isRecord(item.credential)) {
					failure = `entry "${entry.name}" in "${providerName}" has no inline credential to update`;
					return false;
				}
				if (list.filter((candidate) => isRecord(candidate) && candidate.name === entry.name).length > 1) {
					failure = `refusing to update "${entry.name}" in "${providerName}": more than one entry on disk has that name`;
					return false;
				}
				const reason = credentialWriteConflict(
					item.credential,
					entry.credential,
					entry.expected,
					opts?.identityPath,
				);
				if (reason) {
					failure = `refusing to update "${entry.name}" in "${providerName}": ${reason}`;
					return false;
				}
				if (JSON.stringify(item.credential) === JSON.stringify(entry.credential)) return false;
				item.credential = entry.credential;
			}
			updated = 1;
			return true;
		}

		const index = list.findIndex((item) => isRecord(item) && item.name === entry.name);
		if (index < 0) return false;
		list.splice(index, 1);
		updated = 1;
		return true;
	}, opts);
	if (failure) return { error: failure };
	if ("error" in result) return result;
	return { updated };
}

/** Escape literal `$` so loading never reads a stored/imported key as an environment reference. */
function escapeEnvLiteral(value: string): string {
	return value.replace(/\$/g, () => "$$");
}

export type BulkKeyCollision = { name: string; reason: "name" | "value" };

/** Append bulk keys to a provider's keys pool, creating the pool/config on demand. */
export function writeBackBulkKeys(
	providerName: string,
	keys: ReadonlyArray<ApiKey>,
	opts?: { createIfMissing?: boolean },
): { updated: number; skipped: BulkKeyCollision[] } | { error: string } {
	if (keys.length === 0) return { updated: 0, skipped: [] };
	let added = 0;
	const skipped: BulkKeyCollision[] = [];
	let failure: string | undefined;
	const result = updateConfigFile(
		(parsed) => {
			const providers = providersOf(parsed);
			let provider = providers.find(
				(candidate) => isRecord(candidate) && candidate.name === providerName,
			) as Record<string, unknown> | undefined;
			if (!provider) {
				if (opts?.createIfMissing === false) return false;
				provider = { name: providerName, keys: [] };
				providers.push(provider);
				parsed.providers = providers;
			}
			if (!Array.isArray(provider.keys)) {
				failure = `"${providerName}" is not a "keys" pool`;
				return false;
			}
			const list = provider.keys as Array<Record<string, unknown>>;
			const names = new Set(
				list
					.filter(isRecord)
					.map((item) => (typeof item.name === "string" ? item.name.toLowerCase() : "")),
			);
			const values = new Set<string>();
			for (const item of list.filter(isRecord)) {
				if (typeof item.value === "string") values.add(expandEnvTracked(item.value).value);
			}
			for (const key of keys) {
				if (typeof key?.name !== "string" || typeof key?.value !== "string") continue;
				if (names.has(key.name.toLowerCase())) {
					skipped.push({ name: key.name, reason: "name" });
					continue;
				}
				if (values.has(key.value)) {
					skipped.push({ name: key.name, reason: "value" });
					continue;
				}
				list.push({ name: key.name, value: escapeEnvLiteral(key.value) });
				names.add(key.name.toLowerCase());
				values.add(key.value);
				added += 1;
			}
			return added > 0;
		},
		withCreateIfMissing(opts),
	);
	if (failure) return { error: failure };
	if ("error" in result) return result;
	return { updated: added, skipped };
}

export function defaultConfig(): KeyGateConfig {
	return {
		providers: [],
		triggers: { ...DEFAULT_TRIGGERS },
		maxRetries: 3,
		cooldownMs: 60_000,
		overloadedCooldownMs: 30_000,
		leases: true,
		notifications: "all" satisfies NotificationLevel,
		useStoredLoginFirst: true,
		showFullKeys: false,
	};
}

/** Config path: `PI_KEYGATE_CONFIG` override, else `pi-keygate.json` in pi's agent dir. */
export function configPath(): string {
	const override = process.env["PI_KEYGATE_CONFIG"] || undefined;
	if (override) return override;
	return path.join(getAgentDir(), "pi-keygate.json");
}

const LEASE_DIR_NAME = ".pi-keygate-leases";

/** Directory holding cross-process leases and the config write lock. */
export function leaseDir(): string {
	return path.join(getAgentDir(), "extensions", LEASE_DIR_NAME);
}

export function configSearchPaths(): string[] {
	return [configPath()];
}

export function loadConfig(): KeyGateConfig {
	const file = configPath();
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf-8");
	} catch {
		return defaultConfig();
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return { ...defaultConfig(), warnings: [`cannot parse ${file} as JSON`] };
	}
	if (!isRecord(value)) {
		return { ...defaultConfig(), warnings: [`${file} is not a JSON object`] };
	}
	return normalize(value, path.dirname(path.resolve(file)));
}

export const STRATEGIES: ReadonlySet<string> = new Set([
	"failover",
	"round-robin",
	"stalest-first",
	"random",
	"quota-first",
]);

/** Resolve a pool's strategy with safe degradation for incompatible pool/features. */
export function normalizeStrategy(
	raw: unknown,
	kind: PoolKind,
	poolName: string,
	warnings: string[],
	opts?: { hasQuota?: boolean; quota?: QuotaConfig },
): RotationStrategy {
	if (raw === undefined) return "failover";
	if (typeof raw === "string" && STRATEGIES.has(raw)) {
		if (raw === "stalest-first" && kind === "keys") {
			warnings.push(
				`"${poolName}": "stalest-first" orders accounts by token expiry, which a "keys" pool does not have — using "round-robin".`,
			);
			return "round-robin";
		}
		const hasQuota = opts?.hasQuota ?? (opts?.quota !== undefined);
		if (raw === "quota-first" && !hasQuota) {
			warnings.push(
				`"${poolName}": "quota-first" orders entries by a quota reading, but this pool declares no "quota" block — using "round-robin".`,
			);
			return "round-robin";
		}
		return raw as RotationStrategy;
	}
	warnings.push(
		`"${poolName}": strategy is not one of "failover", "round-robin", "stalest-first", "random", "quota-first" — using "failover".`,
	);
	return "failover";
}

const ROTATION_TRIGGER_REASONS: ReadonlySet<string> = new Set([
	"rate-limited",
	"unauthorized",
	"quota",
]);

export function normalizeRotationTriggers(
	raw: unknown,
	poolName: string,
	warnings: string[],
): RotationTriggers | undefined {
	if (raw === undefined) return undefined;
	if (!isRecord(raw)) {
		warnings.push(`"${poolName}": "rotationTriggers" must be an object — ignored.`);
		return undefined;
	}

	const triggers: RotationTriggers = {};
	for (const [reason, value] of Object.entries(raw)) {
		if (!ROTATION_TRIGGER_REASONS.has(reason)) {
			warnings.push(
				`"${poolName}": "rotationTriggers.${reason}" is not a valid rotation reason — ignored.`,
			);
			continue;
		}
		if (!Array.isArray(value)) {
			warnings.push(`"${poolName}": "rotationTriggers.${reason}" must be an array — ignored.`);
			continue;
		}

		const patterns: string[] = [];
		for (const pattern of value) {
			if (typeof pattern !== "string" || pattern.trim().length === 0) {
				warnings.push(
					`"${poolName}": "rotationTriggers.${reason}" contains a non-string or empty pattern — ignored.`,
				);
				continue;
			}
			try {
				new RegExp(pattern, "i");
				patterns.push(pattern);
			} catch {
				warnings.push(
					`"${poolName}": "rotationTriggers.${reason}" contains an invalid regular expression — ignored.`,
				);
			}
		}
		if (patterns.length > 0) triggers[reason as RotationTriggerReason] = patterns;
	}
	return Object.keys(triggers).length > 0 ? triggers : undefined;
}

const QUOTA_SOURCES: ReadonlySet<string> = new Set(["headers", "endpoint"]);
const QUOTA_KINDS: ReadonlySet<string> = new Set(["window", "balance", "count"]);
const QUOTA_UNITS: ReadonlySet<string> = new Set([
	"percent",
	"ratio",
	"requests",
	"tokens",
	"usd",
	"credits",
	"count",
]);
const QUOTA_RESET_FORMATS: ReadonlySet<string> = new Set([
	"auto",
	"iso",
	"epochSec",
	"epochMs",
	"duration",
	"date",
]);
const QUOTA_SCALES: ReadonlySet<string> = new Set(["ratio", "percent"]);
const QUOTA_METHODS: ReadonlySet<string> = new Set(["GET", "POST"]);
const QUOTA_AUTH_FROM: ReadonlySet<string> = new Set(["key", "oauth", "env", "none"]);

const QUOTA_PATH_FIELDS = [
	"used",
	"limit",
	"remaining",
	"usedPct",
	"resetAt",
	"unlimited",
	"exhausted",
] as const;

/** Status tokens answered by the renderer; custom fields may not shadow them. */
const RESERVED_QUOTA_FIELDS: ReadonlySet<string> = new Set(["bar", "resetIn", "count"]);
const QUOTA_FIELD_NAME = /^[A-Za-z0-9_-]+$/;

const KNOWN_QUOTA_BUCKET_KEYS: ReadonlySet<string> = new Set([
	...QUOTA_PATH_FIELDS,
	"id",
	"primary",
	"kind",
	"unit",
	"resetFormat",
	"scale",
	"pick",
]);

const MAX_QUOTA_TIMEOUT_MS = 60_000;
const MAX_QUOTA_CONCURRENCY = 32;

function normalizeQuotaFields(
	entry: Record<string, unknown>,
	where: string,
	poolName: string,
	warnings: string[],
): Record<string, QuotaPath> | undefined {
	const fields: Record<string, QuotaPath> = {};
	for (const [name, raw] of Object.entries(entry)) {
		if (KNOWN_QUOTA_BUCKET_KEYS.has(name)) continue;
		if (name.trim() === "") {
			warnings.push(`"${poolName}": "${where}" has a field with an empty name — ignored.`);
			continue;
		}
		if (!QUOTA_FIELD_NAME.test(name)) {
			warnings.push(
				`"${poolName}": "${where}.${name}" can never be written as a status token (use letters, digits, "-" and "_"; a dot is read as the bucket separator) — ignored.`,
			);
			continue;
		}
		if (name in Object.prototype) {
			warnings.push(
				`"${poolName}": "${where}.${name}" collides with a built-in JavaScript object member, so it could never be read back — ignored.`,
			);
			continue;
		}
		if (RESERVED_QUOTA_FIELDS.has(name)) {
			warnings.push(
				`"${poolName}": "${where}.${name}" is a token the status line already answers — ignored, the built-in wins.`,
			);
			continue;
		}
		const path = normalizeQuotaPath(raw, `${where}.${name}`, poolName, warnings);
		if (path !== undefined) fields[name] = path;
	}
	return Object.keys(fields).length > 0 ? fields : undefined;
}

function quotaEnum<T extends string>(
	value: unknown,
	label: string,
	allowed: ReadonlySet<string>,
	poolName: string,
	warnings: string[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string" && allowed.has(value)) return value as T;
	const options = [...allowed].map((option) => JSON.stringify(option)).join(", ");
	warnings.push(`"${poolName}": "${label}" is not one of ${options} — using the default.`);
	return undefined;
}

function normalizeQuotaPath(
	value: unknown,
	label: string,
	poolName: string,
	warnings: string[],
): QuotaPath | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed) return trimmed;
		warnings.push(`"${poolName}": "${label}" is an empty path — ignored.`);
		return undefined;
	}
	if (Array.isArray(value)) {
		const paths: string[] = [];
		let dropped = 0;
		for (const entry of value) {
			if (typeof entry !== "string" || !entry.trim()) {
				dropped++;
				warnings.push(`"${poolName}": "${label}" contains a non-string or empty path — ignored.`);
				continue;
			}
			paths.push(entry.trim());
		}
		if (paths.length === 0) {
			if (dropped === 0) warnings.push(`"${poolName}": "${label}" is an empty list — ignored.`);
			return undefined;
		}
		return paths;
	}
	warnings.push(`"${poolName}": "${label}" must be a string or an array of strings — ignored.`);
	return undefined;
}

function normalizeQuotaStringMap(
	value: unknown,
	label: string,
	poolName: string,
	warnings: string[],
): Record<string, string> | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) {
		warnings.push(`"${poolName}": "${label}" must be an object of string values — ignored.`);
		return undefined;
	}
	const map: Record<string, string> = {};
	let dropped = 0;
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry !== "string" || !entry.trim()) {
			dropped++;
			warnings.push(`"${poolName}": "${label}.${key}" must be a non-empty string — ignored.`);
			continue;
		}
		map[key] = entry.trim();
	}
	if (Object.keys(map).length === 0) {
		if (dropped === 0) warnings.push(`"${poolName}": "${label}" is empty — ignored.`);
		return undefined;
	}
	return map;
}

function normalizeQuotaPick(
	value: unknown,
	label: string,
	poolName: string,
	warnings: string[],
): Record<string, string | number> | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) {
		warnings.push(`"${poolName}": "${label}" must be an object — ignored.`);
		return undefined;
	}
	const pick: Record<string, string | number> = {};
	let dropped = 0;
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "string" || (typeof entry === "number" && Number.isFinite(entry))) {
			pick[key] = entry;
			continue;
		}
		dropped++;
		warnings.push(`"${poolName}": "${label}.${key}" must be a string or a number — ignored.`);
	}
	if (Object.keys(pick).length === 0) {
		if (dropped === 0) warnings.push(`"${poolName}": "${label}" is empty — ignored.`);
		return undefined;
	}
	return pick;
}

function normalizeQuotaOnError(
	value: unknown,
	poolName: string,
	warnings: string[],
): QuotaOnErrorConfig | undefined {
	const where = "quota.endpoint.onerror";
	if (!isRecord(value)) {
		warnings.push(`"${poolName}": "${where}" must be an object — ignored.`);
		return undefined;
	}
	const onerror: QuotaOnErrorConfig = {};

	if (value.maxRetries !== undefined) {
		const retries = value.maxRetries;
		if (typeof retries !== "number" || !Number.isFinite(retries)) {
			warnings.push(`"${poolName}": "${where}.maxRetries" must be a number — using the default (0).`);
		} else if (retries < 0) {
			warnings.push(`"${poolName}": "${where}.maxRetries" is ${retries}, below 0 — clamped to 0.`);
			onerror.maxRetries = 0;
		} else if (retries > MAX_ONERROR_RETRIES) {
			warnings.push(
				`"${poolName}": "${where}.maxRetries" is ${retries}, above the ${MAX_ONERROR_RETRIES} cap — clamped.`,
			);
			onerror.maxRetries = MAX_ONERROR_RETRIES;
		} else {
			onerror.maxRetries = Math.floor(retries);
		}
	}

	if (value.maxWaitMs !== undefined) {
		const wait = value.maxWaitMs;
		if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) {
			warnings.push(
				`"${poolName}": "${where}.maxWaitMs" must be a non-negative number — using the default.`,
			);
		} else if (wait > MAX_ONERROR_WAIT_MS) {
			warnings.push(
				`"${poolName}": "${where}.maxWaitMs" is ${wait}, above the ${MAX_ONERROR_WAIT_MS} ms cap — clamped.`,
			);
			onerror.maxWaitMs = MAX_ONERROR_WAIT_MS;
		} else {
			onerror.maxWaitMs = Math.floor(wait);
		}
	}

	if (value.retryUsing !== undefined) {
		if (!Array.isArray(value.retryUsing)) {
			warnings.push(`"${poolName}": "${where}.retryUsing" must be an array of strings — ignored.`);
		} else {
			const steps: string[] = [];
			for (const [index, token] of (value.retryUsing as unknown[]).entries()) {
				const text = typeof token === "string" ? token.trim() : "";
				if (text !== "" && parseRetryStep(text) !== undefined) {
					steps.push(text);
					continue;
				}
				warnings.push(
					`"${poolName}": "${where}.retryUsing[${index}]" is not "direct", "wait" or "wait:<duration>" (for example "wait:30s") — ignored.`,
				);
			}
			if (steps.length === 0) {
				warnings.push(`"${poolName}": "${where}.retryUsing" names no usable step — onerror is ignored.`);
				return undefined;
			}
			onerror.retryUsing = steps;
		}
	}
	return onerror;
}

function normalizeQuotaEndpoint(
	value: unknown,
	poolName: string,
	warnings: string[],
): QuotaEndpointConfig | undefined {
	if (!isRecord(value)) {
		warnings.push(`"${poolName}": "quota.endpoint" must be an object — ignored.`);
		return undefined;
	}
	const url = typeof value.url === "string" ? value.url.trim() : "";
	if (!url) {
		warnings.push(`"${poolName}": "quota.endpoint.url" must be a non-empty string — ignored.`);
		return undefined;
	}

	const endpoint: QuotaEndpointConfig = { url };

	const method = quotaEnum<"GET" | "POST">(
		value.method,
		"quota.endpoint.method",
		QUOTA_METHODS,
		poolName,
		warnings,
	);
	if (method !== undefined) endpoint.method = method;
	if (value.authFrom !== undefined) {
		// Fail closed: this field decides whether a pooled credential is sent, so a mode
		// keygate does not understand must drop the endpoint instead of defaulting to
		// "the pool's credential". The value itself is never quoted — it may be a secret.
		const authFrom = value.authFrom;
		if (typeof authFrom !== "string" || !QUOTA_AUTH_FROM.has(authFrom)) {
			warnings.push(
				`"${poolName}": "quota.endpoint.authFrom" is not one of "key", "oauth", "env" or "none" — the quota endpoint is ignored, so nothing is sent to it.`,
			);
			return undefined;
		}
		endpoint.authFrom = authFrom as "key" | "oauth" | "env" | "none";
	}
	if (value.scope !== undefined) {
		warnings.push(
			`"${poolName}": "quota.endpoint.scope" was removed and is ignored — every entry of the pool is now read once, and only the entry in effect is refreshed after that.`,
		);
	}

	if (value.authEnv !== undefined) {
		if (typeof value.authEnv === "string" && value.authEnv.trim()) {
			endpoint.authEnv = value.authEnv.trim();
		} else {
			warnings.push(`"${poolName}": "quota.endpoint.authEnv" must be a non-empty string — ignored.`);
		}
	}
	if (value.authHeader !== undefined) {
		if (typeof value.authHeader === "string" && value.authHeader.trim()) {
			endpoint.authHeader = value.authHeader.trim();
		} else {
			warnings.push(
				`"${poolName}": "quota.endpoint.authHeader" must be a non-empty string — ignored.`,
			);
		}
	}
	if (value.authPrefix !== undefined) {
		// NOT trimmed: an empty prefix is a real setting and "Bearer " has a trailing space.
		if (typeof value.authPrefix === "string") {
			endpoint.authPrefix = value.authPrefix;
		} else {
			warnings.push(`"${poolName}": "quota.endpoint.authPrefix" must be a string — ignored.`);
		}
	}
	if (endpoint.authFrom === "env" && endpoint.authEnv === undefined) {
		warnings.push(
			`"${poolName}": "quota.endpoint.authFrom" is "env" but "authEnv" names no variable — the probe cannot send a credential.`,
		);
	}

	const headers = normalizeQuotaStringMap(
		value.headers,
		"quota.endpoint.headers",
		poolName,
		warnings,
	);
	if (headers !== undefined) endpoint.headers = headers;

	if (value.body !== undefined) {
		if (endpoint.method === "POST") {
			endpoint.body = value.body;
		} else {
			warnings.push(
				`"${poolName}": "quota.endpoint.body" is only sent with method "POST" — ignored.`,
			);
		}
	}

	if (value.timeoutMs !== undefined) {
		const timeout = value.timeoutMs;
		if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
			warnings.push(
				`"${poolName}": "quota.endpoint.timeoutMs" must be a positive number — using the default.`,
			);
		} else if (timeout > MAX_QUOTA_TIMEOUT_MS) {
			warnings.push(
				`"${poolName}": "quota.endpoint.timeoutMs" is ${timeout}, above the ${MAX_QUOTA_TIMEOUT_MS} ms cap — clamped.`,
			);
			endpoint.timeoutMs = MAX_QUOTA_TIMEOUT_MS;
		} else {
			endpoint.timeoutMs = timeout;
		}
	}

	if (value.concurrency !== undefined) {
		const concurrency = value.concurrency;
		if (typeof concurrency !== "number" || !Number.isFinite(concurrency)) {
			warnings.push(
				`"${poolName}": "quota.endpoint.concurrency" must be a number — using the default.`,
			);
		} else if (concurrency < 0) {
			warnings.push(
				`"${poolName}": "quota.endpoint.concurrency" is ${concurrency}, below 1 — clamped to 1 (serial).`,
			);
			endpoint.concurrency = 1;
		} else if (concurrency > MAX_QUOTA_CONCURRENCY) {
			warnings.push(
				`"${poolName}": "quota.endpoint.concurrency" is ${concurrency}, above the ${MAX_QUOTA_CONCURRENCY} cap — clamped.`,
			);
			endpoint.concurrency = MAX_QUOTA_CONCURRENCY;
		} else {
			// 0 means serial; fractions floor, and anything below 1 is serial.
			endpoint.concurrency = Math.max(1, Math.floor(concurrency));
		}
	}

	if (value.ttlMs !== undefined) {
		const ttl = value.ttlMs;
		if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl < 0) {
			warnings.push(
				`"${poolName}": "quota.endpoint.ttlMs" must be a non-negative number — using the default.`,
			);
		} else {
			endpoint.ttlMs = ttl;
		}
	}

	if (value.onerror !== undefined) {
		const onerror = normalizeQuotaOnError(value.onerror, poolName, warnings);
		if (onerror !== undefined) endpoint.onerror = onerror;
	}

	return endpoint;
}

/** Validate a pool's quota block; malformed fields degrade locally without breaking the pool. */
export function normalizeQuota(
	raw: unknown,
	poolName: string,
	warnings: string[],
): QuotaConfig | undefined {
	if (raw === undefined) return undefined;
	if (!isRecord(raw)) {
		warnings.push(`"${poolName}": "quota" must be an object — ignored.`);
		return undefined;
	}

	const declared = typeof raw.from === "string" ? [raw.from] : raw.from;
	if (!Array.isArray(declared)) {
		warnings.push(
			`"${poolName}": "quota.from" must be "headers", "endpoint" or a list of them — the quota block is ignored.`,
		);
		return undefined;
	}
	const sources: QuotaSource[] = [];
	for (const entry of declared) {
		if (typeof entry === "string" && QUOTA_SOURCES.has(entry)) {
			const source = entry as QuotaSource;
			if (!sources.includes(source)) sources.push(source);
			continue;
		}
		warnings.push(
			`"${poolName}": "quota.from" contains an invalid entry (expected "headers" or "endpoint") — ignored.`,
		);
	}
	if (sources.length === 0) {
		warnings.push(`"${poolName}": "quota.from" names no usable source — the quota block is ignored.`);
		return undefined;
	}

	let endpoint: QuotaEndpointConfig | undefined;
	if (sources.includes("endpoint")) {
		endpoint = normalizeQuotaEndpoint(raw.endpoint, poolName, warnings);
		if (endpoint === undefined) {
			warnings.push(
				`"${poolName}": "quota.from" includes "endpoint" but the endpoint is unusable — dropping that source.`,
			);
			sources.splice(sources.indexOf("endpoint"), 1);
		}
	} else if (raw.endpoint !== undefined) {
		warnings.push(
			`"${poolName}": "quota.endpoint" is set but "quota.from" does not include "endpoint" — ignored.`,
		);
	}

	let headers: Record<string, string> | undefined;
	if (sources.includes("headers")) {
		headers = normalizeQuotaStringMap(raw.headers, "quota.headers", poolName, warnings);
		if (headers === undefined) {
			warnings.push(
				`"${poolName}": "quota.from" includes "headers" but "quota.headers" maps no header name — dropping that source.`,
			);
			sources.splice(sources.indexOf("headers"), 1);
		}
	} else if (raw.headers !== undefined) {
		warnings.push(
			`"${poolName}": "quota.headers" is set but "quota.from" does not include "headers" — ignored.`,
		);
	}

	const declaredBuckets = raw.quotas;
	if (!Array.isArray(declaredBuckets) || declaredBuckets.length === 0) {
		warnings.push(
			`"${poolName}": "quota.quotas" must be a non-empty array — the quota block is ignored.`,
		);
		return undefined;
	}

	const quotas: QuotaBucketConfig[] = [];
	const seenIds = new Set<string>();
	let primaryId: string | undefined;

	for (let index = 0; index < declaredBuckets.length; index++) {
		const element = declaredBuckets[index];
		const where = `quota.quotas[${index}]`;
		if (!isRecord(element)) {
			warnings.push(`"${poolName}": "${where}" must be an object — dropped.`);
			continue;
		}
		const id = typeof element.id === "string" ? element.id.trim() : "";
		if (id === "") {
			warnings.push(`"${poolName}": "${where}" needs a non-empty "id" — dropped.`);
			continue;
		}
		if (id.includes(".")) {
			warnings.push(
				`"${poolName}": "${where}" id "${id}" contains a dot, which footer tokens read as a field separator — dropped.`,
			);
			continue;
		}

		const bucket: QuotaBucketConfig = { id };
		const kind = quotaEnum<QuotaKind>(element.kind, `${where}.kind`, QUOTA_KINDS, poolName, warnings);
		if (kind !== undefined) bucket.kind = kind;
		const unit = quotaEnum<QuotaUnit>(element.unit, `${where}.unit`, QUOTA_UNITS, poolName, warnings);
		if (unit !== undefined) bucket.unit = unit;
		const resetFormat = quotaEnum<QuotaResetFormat>(
			element.resetFormat,
			`${where}.resetFormat`,
			QUOTA_RESET_FORMATS,
			poolName,
			warnings,
		);
		if (resetFormat !== undefined) bucket.resetFormat = resetFormat;
		const scale = quotaEnum<"ratio" | "percent">(
			element.scale,
			`${where}.scale`,
			QUOTA_SCALES,
			poolName,
			warnings,
		);
		if (scale !== undefined) bucket.scale = scale;

		for (const field of QUOTA_PATH_FIELDS) {
			const path = normalizeQuotaPath(element[field], `${where}.${field}`, poolName, warnings);
			if (path !== undefined) bucket[field] = path;
		}

		const pick = normalizeQuotaPick(element.pick, `${where}.pick`, poolName, warnings);
		if (pick !== undefined) bucket.pick = pick;

		const fields = normalizeQuotaFields(element, where, poolName, warnings);
		if (fields !== undefined) bucket.fields = fields;

		if (
			bucket.used === undefined &&
			bucket.limit === undefined &&
			bucket.remaining === undefined &&
			bucket.usedPct === undefined
		) {
			warnings.push(
				`"${poolName}": "${where}" (id "${id}") names no "used", "limit", "remaining" or "usedPct" path — dropped.`,
			);
			continue;
		}

		if (seenIds.has(id)) {
			warnings.push(
				`"${poolName}": "${where}" repeats id "${id}" — dropped, the first bucket with this id is kept.`,
			);
			continue;
		}
		seenIds.add(id);

		if (element.primary === true) {
			if (primaryId !== undefined) {
				warnings.push(
					`"${poolName}": "${where}" sets "primary" but "${primaryId}" is already the primary bucket — ignoring.`,
				);
			} else {
				primaryId = id;
				bucket.primary = true;
			}
		} else if (element.primary !== undefined && element.primary !== false) {
			warnings.push(`"${poolName}": "${where}.primary" must be true or false — ignored.`);
		}

		quotas.push(bucket);
	}

	if (quotas.length === 0) {
		warnings.push(
			`"${poolName}": "quota.quotas" has no usable bucket — the quota block is ignored.`,
		);
		return undefined;
	}

	let status: string | undefined;
	if (raw.status !== undefined) {
		if (typeof raw.status === "string" && raw.status.trim()) {
			status = raw.status.trim();
		} else {
			warnings.push(`"${poolName}": "quota.status" must be a non-empty string — ignored.`);
		}
	}
	let footer: boolean | undefined;
	if (raw.footer !== undefined) {
		if (typeof raw.footer === "boolean") {
			footer = raw.footer;
		} else {
			warnings.push(`"${poolName}": "quota.footer" must be true or false — ignored.`);
		}
	}

	if (sources.length === 0) {
		warnings.push(
			`"${poolName}": "quota.from" has no usable source left — the quota block is ignored.`,
		);
		return undefined;
	}

	return { from: sources, endpoint, headers, quotas, status, footer };
}

// ---------------------------------------------------------------------------
// Triggers and lease defaults
// ---------------------------------------------------------------------------

export const DEFAULT_TRIGGERS: Readonly<TriggerPolicy> = Object.freeze({
	quota: true,
	rateLimit: false,
	authError: true,
	refreshFailed: true,
});

const TRIGGER_KEYS: readonly (keyof TriggerPolicy)[] = [
	"quota",
	"rateLimit",
	"authError",
	"refreshFailed",
];

/** Merge provider overrides over global triggers without mutating either input. */
export function resolveTriggers(
	globalTriggers: TriggerPolicy,
	providerTriggers?: Partial<TriggerPolicy>,
): TriggerPolicy {
	const result: TriggerPolicy = {
		quota: typeof globalTriggers?.quota === "boolean" ? globalTriggers.quota : DEFAULT_TRIGGERS.quota,
		rateLimit:
			typeof globalTriggers?.rateLimit === "boolean"
				? globalTriggers.rateLimit
				: DEFAULT_TRIGGERS.rateLimit,
		authError:
			typeof globalTriggers?.authError === "boolean"
				? globalTriggers.authError
				: DEFAULT_TRIGGERS.authError,
		refreshFailed:
			typeof globalTriggers?.refreshFailed === "boolean"
				? globalTriggers.refreshFailed
				: DEFAULT_TRIGGERS.refreshFailed,
	};
	if (providerTriggers) {
		for (const key of TRIGGER_KEYS) {
			if (typeof providerTriggers[key] === "boolean") result[key] = providerTriggers[key] as boolean;
		}
	}
	return result;
}

function normalizeTriggerOverrides(
	raw: unknown,
	poolName: string | undefined,
	warnings: string[],
): Partial<TriggerPolicy> | undefined {
	if (raw === undefined) return undefined;
	const where = poolName ? `"${poolName}": "triggers"` : `"triggers"`;
	if (!isRecord(raw)) {
		warnings.push(`${where} must be an object — ignored.`);
		return undefined;
	}
	const result: Partial<TriggerPolicy> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!TRIGGER_KEYS.includes(key as keyof TriggerPolicy)) {
			warnings.push(`${where}.${key} is not a known trigger — ignored.`);
			continue;
		}
		if (typeof value !== "boolean") {
			warnings.push(`${where}.${key} must be true or false — ignored.`);
			continue;
		}
		result[key as keyof TriggerPolicy] = value;
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

function resolveLeasesDefault(raw: unknown, fallback: boolean, poolName: string | undefined, warnings: string[]): boolean {
	if (raw === undefined) return fallback;
	if (typeof raw === "boolean") return raw;
	const where = poolName ? `"${poolName}": "leases"` : `"leases"`;
	warnings.push(`${where} must be true or false — using ${fallback}.`);
	return fallback;
}

function resolveLeaseOverride(
	raw: unknown,
	poolName: string | undefined,
	warnings: string[],
): boolean | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw === "boolean") return raw;
	const where = poolName ? `"${poolName}": "leases"` : `"leases"`;
	warnings.push(`${where} must be true or false — using the global default.`);
	return undefined;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

/**
 * Drop later entries that repeat a name already used in the same pool.
 *
 * A name is how every other part of keygate addresses an entry — the lease, the
 * persistent exhaustion record, the saved active pointer, a refresh write-back — so two
 * entries sharing one would silently alias. The first keeps the name; the rest are
 * reported, never dropped in silence.
 */
function withoutDuplicateNames<T extends { name: string }>(
	entries: readonly T[],
	kind: "key" | "account",
	poolName: string,
	warnings: string[],
): T[] {
	const seen = new Set<string>();
	const unique: T[] = [];
	for (const entry of entries) {
		if (seen.has(entry.name)) {
			warnings.push(
				`"${poolName}": duplicate ${kind} name "${entry.name}" — only the first entry with this name is used.`,
			);
			continue;
		}
		seen.add(entry.name);
		unique.push(entry);
	}
	return unique;
}

/** Per-provider `useStoredLoginFirst`: a boolean is kept, anything else is ignored with a warning. */
function resolveLoginFirstOverride(value: unknown, poolName: string, warnings: string[]): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "boolean") return value;
	warnings.push(`"${poolName}": "useStoredLoginFirst" must be true or false — ignored.`);
	return undefined;
}

/**
 * Whether a pool spends pi's stored `/login` API key before its own keys.
 *
 * Keys pools only: an accounts pool has no `/login` API key to spend, the runtime never
 * reads it there, and the schema forbids the property in that branch. A per-provider
 * override wins over the global default, and a pool that already holds an entry named
 * `__stored_login__` never gets the virtual one on top of it.
 */
export function resolveStoredLoginFirst(
	config: Pick<KeyGateConfig, "useStoredLoginFirst">,
	pool: ProviderConfig,
): boolean {
	if (pool.kind !== "keys") return false;
	if ((pool.keys ?? []).some((key) => key.name === STORED_LOGIN_NAME)) return false;
	return pool.useStoredLoginFirst ?? config.useStoredLoginFirst ?? true;
}

function normalize(input: unknown, configDir?: string): KeyGateConfig {
	const source = isRecord(input) ? input : {};
	const warnings: string[] = [];
	const providers: ProviderConfig[] = [];
	const seenNames = new Set<string>();

	const globalTriggers = resolveTriggers(
		DEFAULT_TRIGGERS,
		normalizeTriggerOverrides(source.triggers, undefined, warnings),
	);
	const topLeases = resolveLeasesDefault(source.leases, true, undefined, warnings);

	const declaredProviders = source.providers;
	if (declaredProviders !== undefined && !Array.isArray(declaredProviders)) {
		warnings.push(`"providers" must be an array — ignoring.`);
	}

	for (const raw of Array.isArray(declaredProviders) ? declaredProviders : []) {
		if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name) continue;
		const nameKey = raw.name.toLowerCase();
		if (seenNames.has(nameKey)) {
			warnings.push(
				`"${raw.name}": duplicate pool name — only the first pool with this name is used.`,
			);
			continue;
		}
		seenNames.add(nameKey);

		const hasKeys = Array.isArray(raw.keys);
		const hasAccounts = Array.isArray(raw.accounts);
		const rotationTriggers = normalizeRotationTriggers(raw.rotationTriggers, raw.name, warnings);
		const quota = normalizeQuota(raw.quota, raw.name, warnings);
		const leases = resolveLeaseOverride(raw.leases, raw.name, warnings);

		let providerTriggers = normalizeTriggerOverrides(raw.triggers, raw.name, warnings);
		if (raw.rotateOnQuota !== undefined) {
			if (typeof raw.rotateOnQuota === "boolean") {
				if (providerTriggers?.quota === undefined) {
					if (!providerTriggers) providerTriggers = { quota: raw.rotateOnQuota };
					else providerTriggers.quota = raw.rotateOnQuota;
				} else {
					warnings.push(
						`"${raw.name}": "rotateOnQuota" is ignored because "triggers.quota" decides — remove the legacy property.`,
					);
				}
			} else {
				warnings.push(`"${raw.name}": "rotateOnQuota" must be true or false — ignored.`);
			}
		}

		if (hasKeys && hasAccounts) {
			warnings.push(
				`"${raw.name}": both "keys" and "accounts" are present — these are mutually exclusive; ignoring "accounts".`,
			);
		}

		if (hasKeys) {
			const keys = (raw.keys as unknown[])
				.map((entry): ApiKey | undefined => {
					if (!isRecord(entry)) return undefined;
					if (typeof entry.name !== "string" || !entry.name || typeof entry.value !== "string") return undefined;
					const expanded = expandEnvTracked(entry.value);
					if (!expanded.value || expanded.unresolved) return undefined;
					return { name: entry.name, value: expanded.value };
				})
				.filter((entry): entry is ApiKey => entry !== undefined);
			const uniqueKeys = withoutDuplicateNames(keys, "key", raw.name, warnings);
			if (uniqueKeys.length === 0) {
				warnings.push(`"${raw.name}": no usable keys after expansion — the pool is empty.`);
			}
			if (raw.identityPath !== undefined) {
				warnings.push(`"${raw.name}": "identityPath" applies only to "accounts" pools — ignored.`);
			}
			const loginFirst = resolveLoginFirstOverride(raw.useStoredLoginFirst, raw.name, warnings);
			if (uniqueKeys.some((key) => key.name === STORED_LOGIN_NAME)) {
				warnings.push(
					`"${raw.name}": an entry named "${STORED_LOGIN_NAME}" is reserved for pi's auth.json key — "useStoredLoginFirst" is ignored for this pool.`,
				);
			}
			const pool: ProviderConfig = {
				name: raw.name,
				keys: uniqueKeys,
				kind: "keys" satisfies PoolKind,
				takeoverOAuth: raw.takeoverOAuth === true,
				strategy: normalizeStrategy(raw.strategy, "keys" satisfies PoolKind, raw.name, warnings, {
					hasQuota: quota !== undefined,
					quota,
				}),
				...(leases !== undefined ? { leases } : {}),
				...(loginFirst !== undefined ? { useStoredLoginFirst: loginFirst } : {}),
			};
			if (providerTriggers) pool.triggers = providerTriggers;
			if (rotationTriggers) pool.rotationTriggers = rotationTriggers;
			if (quota) pool.quota = quota;
			providers.push(pool);
			continue;
		}

		if (hasAccounts) {
			const accounts: AccountEntry[] = [];
			for (const entry of raw.accounts as unknown[]) {
				if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name) {
					warnings.push(`"${raw.name}": an account is missing "name" — skipped.`);
					continue;
				}
				const parsed = parseAccountCredential(entry.credential, configDir);
				if ("error" in parsed) {
					warnings.push(`"${raw.name}" account "${entry.name}": ${parsed.error} — skipped.`);
					continue;
				}
				accounts.push({ name: entry.name, credential: parsed.credential });
			}
			const uniqueAccounts = withoutDuplicateNames(accounts, "account", raw.name, warnings);
			if (uniqueAccounts.length === 0) {
				warnings.push(`"${raw.name}": no usable accounts — the pool is empty.`);
			}

			const identityPath = validateIdentityPath(raw.identityPath);
			if (raw.identityPath !== undefined && !identityPath.ok) {
				warnings.push(`"${raw.name}": "identityPath" ${identityPath.reason} — ignored.`);
			}
			// The schema forbids it in this branch, the runtime never reads it here, and the
			// TUI never offers it — so a config that carries it is told, and it is not kept.
			if (raw.takeoverOAuth !== undefined) {
				warnings.push(`"${raw.name}": "takeoverOAuth" applies only to "keys" pools — ignored.`);
			}
			if (raw.useStoredLoginFirst !== undefined) {
				warnings.push(`"${raw.name}": "useStoredLoginFirst" applies only to "keys" pools — ignored.`);
			}
			const pool: ProviderConfig = {
				name: raw.name,
				accounts: uniqueAccounts,
				kind: "oauth" satisfies PoolKind,
				strategy: normalizeStrategy(raw.strategy, "oauth" satisfies PoolKind, raw.name, warnings, {
					hasQuota: quota !== undefined,
					quota,
				}),
				...(leases !== undefined ? { leases } : {}),
			};
			if (providerTriggers) pool.triggers = providerTriggers;
			if (rotationTriggers) pool.rotationTriggers = rotationTriggers;
			if (quota) pool.quota = quota;
			if (identityPath.ok) pool.identityPath = identityPath.path;
			providers.push(pool);
			continue;
		}

		warnings.push(`"${raw.name}": needs either "keys" or "accounts" — skipped.`);
	}


	/** Top-level timings: a non-negative whole number each, or the default with a warning. */
	const numericSettings = (
		raw: Record<string, unknown>,
		collector: string[],
	): { maxRetries: number; cooldownMs: number; overloadedCooldownMs: number } => {
		const defaults = { maxRetries: 3, cooldownMs: 60_000, overloadedCooldownMs: 30_000 };
		const out = { ...defaults };
		for (const key of Object.keys(defaults) as Array<keyof typeof defaults>) {
			if (raw[key] === undefined) continue;
			if (!isValidSettingNumber(raw[key])) {
				collector.push(`"${key}" must be a non-negative whole number — using ${defaults[key]}.`);
				continue;
			}
			out[key] = raw[key] as number;
		}
		return out;
	};
	let notifications: NotificationLevel = "all";
	if (source.notifications !== undefined) {
		if (
			source.notifications === "all" ||
			source.notifications === "quiet" ||
			source.notifications === "silent"
		) {
			notifications = source.notifications;
		} else {
			warnings.push(
				`"notifications" is not one of "all", "quiet", "silent" — using "all".`,
			);
		}
	}

	let useStoredLoginFirst = true;
	if (source.useStoredLoginFirst !== undefined) {
		if (typeof source.useStoredLoginFirst === "boolean") {
			useStoredLoginFirst = source.useStoredLoginFirst;
		} else {
			warnings.push(`"useStoredLoginFirst" must be true or false — using true.`);
		}
	}
	let showFullKeys = false;
	if (source.showFullKeys !== undefined) {
		if (typeof source.showFullKeys === "boolean") {
			showFullKeys = source.showFullKeys;
		} else {
			warnings.push(`"showFullKeys" must be true or false — using false.`);
		}
	}

	return {
		providers,
		triggers: globalTriggers,
		...numericSettings(source, warnings),
		leases: topLeases,
		notifications,
		useStoredLoginFirst,
		showFullKeys,
		warnings,
	};
}

// ---------------------------------------------------------------------------
// Bulk key import
// ---------------------------------------------------------------------------

export interface BulkKeyParseResult {
	added: ApiKey[];
	duplicates: string[];
	invalid: number;
}

const MIN_BULK_KEY_LENGTH = 8;

function maskedKey(value: string): string {
	return value.length <= 4 ? "••••" : `••••${value.slice(-4)}`;
}

/**
 * Parse pasted `.txt` keys, skipping duplicates.
 *
 * Labeled mode (the default) reads `key` or `label=key` per line and skips `#` comments.
 * Raw mode (`options.raw`) reads every non-empty line as one whole key: no label is ever
 * split off, nothing is a comment. Use it for credentials that contain `=` — base64 padding
 * at the end, or `=` inside the key — which labeled mode would reject or cut in two.
 */
export function parseBulkKeys(
	rawText: string,
	existing: ReadonlyArray<{ name: string; value: string }>,
	options: { raw?: boolean } = {},
): BulkKeyParseResult {
	const added: ApiKey[] = [];
	const duplicates: string[] = [];
	let invalid = 0;

	const takenNames = new Set(existing.map((entry) => entry.name.toLowerCase()));
	const seenValues = new Set(existing.map((entry) => entry.value));
	const nextSuffix = new Map<string, number>();
	let autoCounter = 1;

	/** Allocate a unique name in amortized O(1) without rebuilding the full name set per entry. */
	const allocateName = (base: string): string => {
		const wanted = base.trim() || "entry";
		const wantedKey = wanted.toLowerCase();
		if (!takenNames.has(wantedKey)) {
			takenNames.add(wantedKey);
			return wanted;
		}
		let suffix = nextSuffix.get(wantedKey) ?? 2;
		while (takenNames.has(`${wantedKey}-${suffix}`)) suffix += 1;
		nextSuffix.set(wantedKey, suffix + 1);
		takenNames.add(`${wantedKey}-${suffix}`);
		return `${wanted}-${suffix}`;
	};

	for (const rawLine of String(rawText).split(/\r?\n|\r/)) {
		const line = rawLine.trim();
		if (!line || (!options.raw && line.startsWith("#"))) continue;

		let label: string | undefined;
		let keyText = line;
		const eq = options.raw ? -1 : line.indexOf("=");
		if (eq >= 0) {
			const labelPart = line.slice(0, eq).trim();
			const keyPart = line.slice(eq + 1).trim();
			if (keyPart.length === 0) {
				invalid += 1;
				continue;
			}
			if (labelPart) {
				label = labelPart;
				keyText = keyPart;
			} else {
				keyText = keyPart;
			}
		}

		if (keyText.length < MIN_BULK_KEY_LENGTH) {
			invalid += 1;
			continue;
		}
		if (seenValues.has(keyText)) {
			duplicates.push(label ?? maskedKey(keyText));
			continue;
		}
		seenValues.add(keyText);

		let name: string;
		if (label) {
			name = allocateName(label);
		} else {
			while (takenNames.has(`key-${autoCounter}`)) autoCounter += 1;
			name = `key-${autoCounter}`;
			autoCounter += 1;
			takenNames.add(name.toLowerCase());
		}
		added.push({ name, value: keyText });
	}

	return { added, duplicates, invalid };
}

/** Read and parse a bulk-key `.txt` file; errors are sanitized (path/code only). */
export function loadBulkKeysFromFile(
	filePath: string,
	existing: ReadonlyArray<{ name: string; value: string }>,
	options: { raw?: boolean } = {},
): BulkKeyParseResult | { error: string } {
	const target = expandHome(String(filePath ?? "").trim());
	if (!target) return { error: "empty file path" };
	let text: string;
	try {
		text = fs.readFileSync(target, "utf-8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code ?? "read error";
		return { error: `cannot read ${target} (${code})` };
	}
	return parseBulkKeys(text, existing, options);
}
