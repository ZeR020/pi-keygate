// quota-cache.ts — shared on-disk quota readings across pi sessions.
//
// Two files per entry in the leases dir (name-keyed via safeName; no secrets):
//   <provider>.<entry>.quota-cache.json   last attempt / snapshot
//   <provider>.<entry>.quota-claim        exclusive probe claim
// IO only and best-effort; records hold the endpoint origin (never resolved URL).
import * as fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import * as path from "node:path";
import { claimFile, releaseFile, pidAlive, readOwner, safeName, type ClaimResult } from "./lease.ts";
import { acquireReclaimGuard, pruneDeadReclaimGuards, releaseReclaimGuard } from "./guard.ts";
import { CLOCK_SKEW_MS, endpointTimeout, interpolate, retryPolicy, sanitizeErrorText, toFieldValue } from "./quota.ts";
import type { OAuthCredential, PoolKind, QuotaConfig, QuotaEndpointConfig, QuotaInterpolation, QuotaSnapshot } from "./types.ts";

/** What a record belongs to besides its pool and entry: one credential, one configuration. */
export interface QuotaCacheIdentity {
	/** One-way fingerprint of the credential a probe sends — never the credential. */
	credential: string;
	/** One-way fingerprint of the endpoint and bucket configuration that shape a reading. */
	config: string;
}

/** One entry's shared state. */
export interface QuotaCacheRecord {
	v: 2;
	providerId: string;
	entry: string;
	/** Scheme + host + port of the endpoint — never the resolved URL. */
	origin: string;
	/** Identity the reading belongs to; a record written for another one is ignored. */
	credential: string;
	config: string;
	/** What the last SUCCESSFUL endpoint probe read. Header readings are not shared. */
	snapshot?: QuotaSnapshot;
	/** Epoch ms of the last attempt, success or failure. */
	attemptedAt: number;
	/** Diagnostic only; nothing reads it back. */
	error?: string;
	/** Epoch ms the provider said to stop asking until, when the last attempt was a 429 that said so. */
	retryAfterUntil?: number;
}

export type { ClaimResult };

const RECORD_VERSION = 2;
const RECORD_SUFFIX = ".quota-cache.json";
/** One saver's exclusive lock on a record: `<record file>.save-lock`. */
const SAVE_LOCK_SUFFIX = ".save-lock";

const fingerprint = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 32);

/**
 * The non-secret identity a cache record is valid for. Provider id, entry name and origin
 * cannot tell a replaced key under the same name from the old one, or two configurations
 * that happen to use the same names — so a record also names the credential its probe would
 * send and the configuration that shapes the reading. Both are one-way fingerprints.
 */
export function probeIdentity(
	cfg: QuotaConfig,
	entry: { value: string; credential?: OAuthCredential | undefined },
	poolKind: PoolKind,
	env: Record<string, string | undefined> = process.env,
): QuotaCacheIdentity {
	// A keys pool sends the key; an accounts pool sends an access token that Pi rotates in
	// place, so the refresh token — when non-empty — is the stable half to fingerprint.
	// An empty refresh string is never allowed to collapse different credentials together.
	const credential = entry.credential;
	const oauthSecret =
		credential === undefined
			? ""
			: typeof credential.refresh === "string" && credential.refresh.length > 0
				? credential.refresh
				: typeof credential.access === "string" && credential.access.length > 0
					? credential.access
					: JSON.stringify(credential);
	const secret = poolKind === "keys" ? `key:${entry.value}` : `oauth:${oauthSecret}`;
	const endpoint: Partial<QuotaEndpointConfig> = cfg.endpoint ?? {};
	const scope: QuotaInterpolation = {
		key: entry.value,
		credential: credential as Record<string, unknown> | undefined,
		env,
	};
	const resolveTemplate = (value: unknown): unknown => {
		if (typeof value === "string") return interpolate(value, scope);
		if (Array.isArray(value)) return value.map(resolveTemplate);
		if (value !== null && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
				out[key] = resolveTemplate(inner);
			}
			return out;
		}
		return value;
	};
	const resolvedUrl = typeof endpoint.url === "string" ? interpolate(endpoint.url, scope) : endpoint.url;
	const resolvedHeaders = endpoint.headers === undefined ? undefined : resolveTemplate(endpoint.headers);
	const resolvedBody = endpoint.body === undefined ? undefined : resolveTemplate(endpoint.body);
	const authEnvValue =
		endpoint.authFrom === "env" && endpoint.authEnv ? env[endpoint.authEnv] : undefined;
	const shape = JSON.stringify({
		url: resolvedUrl,
		method: endpoint.method,
		authFrom: endpoint.authFrom,
		authEnv: endpoint.authEnv,
		authEnvValue,
		authHeader: endpoint.authHeader,
		authPrefix: endpoint.authPrefix,
		headers: resolvedHeaders,
		body: resolvedBody,
		projectHeaders: cfg.headers,
		quotas: cfg.quotas,
	});
	return { credential: fingerprint(secret), config: fingerprint(shape) };
}
const CLAIM_SUFFIX = ".quota-claim";
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** A cache file nobody has touched in this long belongs to an entry that is gone. */
const RECORD_MAX_AGE_MS = 30 * DAY_MS;
const TMP_MAX_AGE_MS = HOUR_MS;
/** No probe lasts this long (retries and waits are capped), so an older claim is abandoned. */
const CLAIM_MAX_AGE_MS = HOUR_MS;
/** Slack on top of a probe's own worst case before its claim may be taken over. */
const CLAIM_GRACE_MS = 15_000;
const PRUNE_EVERY_MS = HOUR_MS;
const ERROR_MAX_CHARS = 160;

/**
 * Opaque scheme + host fingerprint of a URL for external hosts — userinfo, path, query
 * and hostname are dropped, so a credential interpolated into any of them never reaches
 * a cache file. Loopback origins stay readable. Undefined for anything that is not a
 * normal origin, which turns the cache off.
 */
export function endpointOrigin(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		if (!parsed.hostname) return undefined;
		const host = parsed.hostname.toLowerCase();
		const loopback =
			host === "localhost" ||
			host === "::1" ||
			host === "[::1]" ||
			/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
		// Loopback origins are safe to keep readable (they carry no external hostname).
		if (loopback) return parsed.origin;
		// Fingerprint every other host (and port) instead of storing it: a credential
		// interpolated into a hostname would otherwise be preserved verbatim.
		const hostKey = `${parsed.protocol}//${host}:${parsed.port}`;
		return `${parsed.protocol}//${fingerprint(hostKey)}`;
	} catch {
		return undefined;
	}
}

/**
 * How long a claim for this pool's probe may live before it counts as abandoned:
 * the probe's worst case — every attempt timing out, every wait taken — plus
 * grace. Derived from the config so a pool that opts into retries is not taken
 * over while it is still legitimately waiting.
 */
export function claimTtlMs(cfg: QuotaConfig): number {
	const policy = retryPolicy(cfg);
	return endpointTimeout(cfg) * ((policy?.maxRetries ?? 0) + 1) + (policy?.maxWaitMs ?? 0) + CLAIM_GRACE_MS;
}

/** An error text fit for a file: dropped if it looks like it carries a URL, and capped. */
export function cleanError(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const sanitized = sanitizeErrorText(text);
	if (!sanitized || sanitized.includes("://")) return undefined;
	return sanitized.length > ERROR_MAX_CHARS ? sanitized.slice(0, ERROR_MAX_CHARS) : sanitized;
}

/** A snapshot read back from disk, or undefined when it is not one this reader can use. */
function readSnapshot(value: unknown, now: number): QuotaSnapshot | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const source = raw.source;
	if (source !== "endpoint" && source !== "headers") return undefined;
	const fetchedAt = raw.fetchedAt;
	if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt)) return undefined;
	if (fetchedAt > now + CLOCK_SKEW_MS) return undefined;
	if (!Array.isArray(raw.buckets) || raw.buckets.length === 0) return undefined;
	const kinds = new Set<string>(["window", "balance", "count"]);
	const units = new Set<string>(["percent", "ratio", "requests", "tokens", "usd", "credits", "count"]);
	const buckets: QuotaSnapshot["buckets"] = [];
	for (const candidate of raw.buckets as unknown[]) {
		if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) continue;
		const entry = candidate as Record<string, unknown>;
		if (typeof entry.id !== "string" || entry.id.length === 0) continue;
		let kind: QuotaSnapshot["buckets"][number]["kind"] = "window";
		if (entry.kind !== undefined) {
			if (typeof entry.kind !== "string" || !kinds.has(entry.kind)) continue;
			kind = entry.kind as QuotaSnapshot["buckets"][number]["kind"];
		}
		let unit: QuotaSnapshot["buckets"][number]["unit"];
		if (entry.unit !== undefined) {
			if (typeof entry.unit !== "string" || !units.has(entry.unit)) continue;
			unit = entry.unit as QuotaSnapshot["buckets"][number]["unit"];
		} else {
			unit = kind === "balance" ? "usd" : "percent";
		}
		let bucketSource: "endpoint" | "headers" | undefined;
		if (entry.source !== undefined) {
			if (entry.source !== "endpoint" && entry.source !== "headers") continue;
			bucketSource = entry.source;
		}
		let invalid = false;
		const readNumber = (name: string): number | undefined => {
			const metric = entry[name];
			if (metric === undefined) return undefined;
			if (typeof metric !== "number" || !Number.isFinite(metric)) {
				invalid = true;
				return undefined;
			}
			return metric;
		};
		const readBoolean = (name: string): boolean | undefined => {
			const flag = entry[name];
			if (flag === undefined) return undefined;
			if (typeof flag !== "boolean") {
				invalid = true;
				return undefined;
			}
			return flag;
		};
		const usedPct = readNumber("usedPct");
		const used = readNumber("used");
		const limit = readNumber("limit");
		const remaining = readNumber("remaining");
		const resetAt = readNumber("resetAt");
		const observedAt = readNumber("observedAt");
		const unlimited = readBoolean("unlimited");
		const exhausted = readBoolean("exhausted");
		if (invalid) continue;
		if (observedAt !== undefined && observedAt > now + CLOCK_SKEW_MS) continue;
		// A record written before custom fields were numbers-only can carry text. Text is
		// dropped here as well as at read time, so an older cache file can never put it back.
		const rawFields = entry.fields;
		let fields: Record<string, number | boolean | ReadonlyArray<number>> | undefined;
		if (typeof rawFields === "object" && rawFields !== null && !Array.isArray(rawFields)) {
			const kept: Record<string, number | boolean | ReadonlyArray<number>> = {};
			for (const [name, fieldValue] of Object.entries(rawFields)) {
				const safe = toFieldValue(fieldValue);
				if (safe !== undefined) kept[name] = safe;
			}
			if (Object.keys(kept).length > 0) fields = kept;
		}
		buckets.push({
			id: entry.id,
			kind,
			unit,
			...(bucketSource !== undefined ? { source: bucketSource } : {}),
			...(usedPct !== undefined ? { usedPct } : {}),
			...(used !== undefined ? { used } : {}),
			...(limit !== undefined ? { limit } : {}),
			...(remaining !== undefined ? { remaining } : {}),
			...(resetAt !== undefined ? { resetAt } : {}),
			...(unlimited !== undefined ? { unlimited } : {}),
			...(exhausted !== undefined ? { exhausted } : {}),
			...(fields !== undefined ? { fields } : {}),
			...(observedAt !== undefined ? { observedAt } : {}),
		});
	}
	if (buckets.length === 0) return undefined;
	let primary: string | undefined;
	if (raw.primary !== undefined) {
		if (typeof raw.primary !== "string" || raw.primary.length === 0) return undefined;
		primary = raw.primary;
	}
	return {
		buckets,
		...(primary !== undefined ? { primary } : {}),
		source,
		fetchedAt,
	};
}

type StatRead =
	| { status: "present"; stat: fs.Stats }
	| { status: "missing" }
	| { status: "error" };

function readStat(file: string): StatRead {
	try {
		return { status: "present", stat: fs.statSync(file) };
	} catch (error) {
		return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
			? { status: "missing" }
			: { status: "error" };
	}
}

function sameStat(a: fs.Stats, b: fs.Stats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** What a record knows, as instants: when its reading was taken (absent without one), and its last attempt. */
interface RecordStamps {
	attemptedAt: number;
	fetchedAt?: number;
}

/**
 * Whether `stored` holds newer knowledge than `incoming`, and must not be replaced by it.
 *
 * A reading is the stronger claim: when both records carry one, the reading fetched later
 * wins whatever the attempt clocks say — a claimant whose claim expired still completes
 * after the claimant that took over from it. With no reading on one side, the later attempt
 * is the newer knowledge. Equal stamps never outrank anything: a later attempt may restate
 * the same reading.
 */
function outranks(stored: RecordStamps, incoming: RecordStamps): boolean {
	if (stored.fetchedAt !== undefined && incoming.fetchedAt !== undefined) return stored.fetchedAt > incoming.fetchedAt;
	return stored.attemptedAt > incoming.attemptedAt;
}

/** The shared quota state of one leases directory. One instance per extension activation. */
export class QuotaCacheStore {
	readonly #dir: string;
	readonly #pid: number;
	#lastPrune = 0;

	/** `options.pid` exists for tests, which need two "processes" in one. */
	constructor(dir: string, options: { pid?: number } = {}) {
		this.#dir = dir;
		this.#pid = options.pid ?? process.pid;
	}

	recordFile(providerId: string, entry: string): string {
		return path.join(this.#dir, `${safeName(providerId)}.${safeName(entry)}${RECORD_SUFFIX}`);
	}

	claimFile(providerId: string, entry: string): string {
		return path.join(this.#dir, `${safeName(providerId)}.${safeName(entry)}${CLAIM_SUFFIX}`);
	}

	/**
	 * The record for an entry, or null: missing, unreadable, an unknown version, written for
	 * a different provider, entry, endpoint origin, credential or configuration. A snapshot
	 * that is not usable is dropped from an otherwise good record (the attempt time still is
	 * evidence); a record that claims an attempt from the future is not believed.
	 */
	load(
		providerId: string,
		entry: string,
		origin: string,
		identity: QuotaCacheIdentity,
		now: number = Date.now(),
	): QuotaCacheRecord | null {
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(this.recordFile(providerId, entry), "utf-8"));
		} catch {
			return null;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		const raw = parsed as Record<string, unknown>;
		if (raw.v !== RECORD_VERSION) return null;
		if (raw.providerId !== providerId || raw.entry !== entry || raw.origin !== origin) return null;
		if (raw.credential !== identity.credential || raw.config !== identity.config) return null;
		const attemptedAt = raw.attemptedAt;
		if (typeof attemptedAt !== "number" || !Number.isFinite(attemptedAt)) return null;
		if (attemptedAt > now + CLOCK_SKEW_MS) return null;
		const record: QuotaCacheRecord = {
			v: RECORD_VERSION,
			providerId,
			entry,
			origin,
			credential: identity.credential,
			config: identity.config,
			attemptedAt,
		};
		const snapshot = readSnapshot(raw.snapshot, now);
		if (snapshot) record.snapshot = snapshot;
		if (typeof raw.error === "string") record.error = raw.error;
		const until = raw.retryAfterUntil;
		if (typeof until === "number" && Number.isFinite(until)) record.retryAfterUntil = until;
		return record;
	}

	/**
	 * Replace an entry's record atomically. False when it could not be written, or when the
	 * record already stored is newer than this one: a probe claim can expire while its probe
	 * is still in flight, and the claimant that took over must not have its reading replaced
	 * by the older one the abandoned claimant finally brings back.
	 */
	save(record: QuotaCacheRecord): boolean {
		const file = this.recordFile(record.providerId, record.entry);
		const lock = `${file}${SAVE_LOCK_SUFFIX}`;
		let guard: ReturnType<typeof acquireReclaimGuard> | undefined;
		let locked = false;
		let tmp: string | undefined;
		let fd: number | undefined;
		try {
			fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
			guard = acquireReclaimGuard(file, this.#pid);
			if (!guard) return false;
			// One saver at a time per record, so the stored record cannot change between the
			// comparison below and the rename. A lock is taken over only from an owner that is
			// gone, never for age: a saver that stalls makes the next one decline (best effort)
			// instead of opening a window for a stale record to land after a newer one.
			locked = claimFile(lock, Number.POSITIVE_INFINITY, { pid: this.#pid }) === "acquired";
			if (!locked) return false;
			if (this.#outrankedByStored(file, record)) return false;
			const data = JSON.stringify(record);
			for (let attempt = 0; attempt < 5; attempt += 1) {
				const candidate = `${file}.${this.#pid}.${randomBytes(6).toString("hex")}.tmp`;
				try {
					fd = fs.openSync(candidate, "wx", 0o600);
					// Track our exclusively created path before any write can partially fail.
					tmp = candidate;
					break;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				}
			}
			if (!tmp || fd === undefined) throw new Error("could not create a unique temp file");
			try {
				fs.writeFileSync(fd, data, { encoding: "utf-8" });
			} finally {
				fs.closeSync(fd);
				fd = undefined;
			}
			fs.chmodSync(tmp, 0o600);
			fs.renameSync(tmp, file);
			tmp = undefined;
			return true;
		} catch {
			if (fd !== undefined) {
				try {
					fs.closeSync(fd);
				} catch {
					// best effort cleanup
				}
			}
			if (tmp) {
				try {
					fs.rmSync(tmp, { force: true });
				} catch {
					// Best effort: an orphaned temp file is pruned once it is an hour old.
				}
			}
			return false;
		} finally {
			if (locked) releaseFile(lock, { pid: this.#pid });
			if (guard) releaseReclaimGuard(file, guard);
		}
	}

	/**
	 * Whether the record already in `file` is newer than the one about to replace it. Only a
	 * record a reader would believe counts (see `load`): anything unreadable, of another
	 * version, or stamped beyond the clock-skew allowance holds nothing back — and neither does
	 * a record for another origin, credential or configuration, which says nothing about how
	 * current this one's reading is.
	 */
	#outrankedByStored(file: string, record: QuotaCacheRecord): boolean {
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
		} catch {
			return false;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
		const raw = parsed as Record<string, unknown>;
		if (raw.v !== RECORD_VERSION || raw.providerId !== record.providerId || raw.entry !== record.entry) return false;
		if (raw.origin !== record.origin || raw.credential !== record.credential || raw.config !== record.config) return false;
		const now = Date.now();
		const attemptedAt = raw.attemptedAt;
		if (typeof attemptedAt !== "number" || !Number.isFinite(attemptedAt) || attemptedAt > now + CLOCK_SKEW_MS) return false;
		const incomingFetchedAt = record.snapshot?.fetchedAt;
		return outranks(
			{ attemptedAt, fetchedAt: readSnapshot(raw.snapshot, now)?.fetchedAt },
			{
				attemptedAt: Number.isFinite(record.attemptedAt) ? record.attemptedAt : Number.NEGATIVE_INFINITY,
				fetchedAt: Number.isFinite(incomingFetchedAt) ? incomingFetchedAt : undefined,
			},
		);
	}

	/**
	 * Claim the right to ask the provider about one entry.
	 *
	 * The lease pattern: an exclusive create wins; a claim whose owner is gone, or
	 * that has outlived `ttlMs`, is taken over (the window between the removal and
	 * the create is the only race, and it is harmless — the loser simply reports
	 * "held" and reads the cache). A claim already ours is refreshed.
	 */
	claim(providerId: string, entry: string, ttlMs: number): ClaimResult {
		return claimFile(this.claimFile(providerId, entry), ttlMs, { pid: this.#pid });
	}

	/** Release a claim this process holds. Another process's claim is never removed. */
	release(providerId: string, entry: string): void {
		releaseFile(this.claimFile(providerId, entry), { pid: this.#pid });
	}

	/**
	 * Delete what has outlived its use: temp files over an hour old, claims and save locks
	 * whose owner is gone, cache files untouched for 30 days. Runs from a pass (there are
	 * no timers) and at most once an hour per process. Touches only this module's
	 * own file kinds — never a lease.
	 */
	prune(now: number = Date.now()): void {
		if (now - this.#lastPrune < PRUNE_EVERY_MS) return;
		this.#lastPrune = now;
		let names: string[];
		try {
			names = fs.readdirSync(this.#dir);
		} catch {
			return;
		}
		pruneDeadReclaimGuards(this.#dir, names, now);
		for (const name of names) {
			const isTmp = name.endsWith(".tmp") && name.includes(".quota-");
			// Claims and the per-record save lock are both owner files: gone when their owner is.
			const isClaim = name.endsWith(CLAIM_SUFFIX) || name.endsWith(`${RECORD_SUFFIX}${SAVE_LOCK_SUFFIX}`);
			const isRecord = name.endsWith(RECORD_SUFFIX);
			if (!isTmp && !isClaim && !isRecord) continue;
			const file = path.join(this.#dir, name);
			const initial = readStat(file);
			if (initial.status !== "present") continue;
			const age = now - initial.stat.mtimeMs;
			const initiallyEligible = isTmp
				? age > TMP_MAX_AGE_MS
				: isRecord
					? age > RECORD_MAX_AGE_MS
					: (() => {
							const owner = readOwner(file);
							const abandoned = owner === undefined ? age > 60_000 : !pidAlive(owner);
							return abandoned || age > CLAIM_MAX_AGE_MS;
						})();
			if (!initiallyEligible) continue;
			const guard = acquireReclaimGuard(file, this.#pid);
			if (!guard) continue;
			try {
				// Re-check the exact file we observed while holding the guard; a replacement
				// written between the check and unlink is preserved.
				const current = readStat(file);
				if (current.status !== "present" || !sameStat(initial.stat, current.stat)) continue;
				const currentAge = now - current.stat.mtimeMs;
				if (isTmp) {
					if (currentAge <= TMP_MAX_AGE_MS) continue;
				} else if (isRecord) {
					if (currentAge <= RECORD_MAX_AGE_MS) continue;
				} else {
					const owner = readOwner(file);
					// An EMPTY claim may be one another process is still writing: give it a
					// minute before treating it as abandoned.
					const abandoned = owner === undefined ? currentAge > 60_000 : !pidAlive(owner);
					if (!(abandoned || currentAge > CLAIM_MAX_AGE_MS)) continue;
				}
				fs.rmSync(file, { force: true });
			} catch {
				// Best effort: the next prune tries again.
			} finally {
				releaseReclaimGuard(file, guard);
			}
		}
	}
}
