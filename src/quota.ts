// quota.ts — pure quota reading, parsing, and formatting (no I/O or timers).
// `readSnapshotFromHeaders` and `readSnapshotFromBody` share QuotaBucketConfig.
import type { QuotaInterpolation } from "./types.ts";
import type {
	QuotaBucket,
	QuotaBucketConfig,
	QuotaConfig,
	QuotaFieldValue,
	QuotaPath,
	QuotaResetFormat,
	QuotaSnapshot,
	QuotaSource,
} from "./types.ts";

/** Default freshness window for an endpoint snapshot. */
export const DEFAULT_TTL_MS = 60_000;

/** Default hard cap on one probe attempt. */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Default number of entries a pass probes at once. */
export const DEFAULT_CONCURRENCY = 8;

/** Most entries a pass may probe at once, whatever the config asks for. */
export const MAX_CONCURRENCY = 32;

/** Effective probe concurrency (1..MAX_CONCURRENCY); defined here so quota-probe stays lazy. */
export function endpointConcurrency(cfg: QuotaConfig): number {
	const value = cfg.endpoint?.concurrency;
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_CONCURRENCY;
	return Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(value)));
}

/** How far an on-disk timestamp may sit in the future before it is not believed. */
export const CLOCK_SKEW_MS = 60_000;

/** Between two forced session-start passes, a reading younger than this is not re-read. */
export const FORCED_PASS_FLOOR_MS = 15_000;

const UNSAFE_TOKEN_PATTERNS: ReadonlyArray<{ pattern: RegExp; replace: (match: string, ...groups: string[]) => string }> = [
	{
		pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
		replace: () => "[redacted]",
	},
	{
		pattern: /\b(?:(?:sk|pk|rk|ak|xai)-[A-Za-z0-9_-]{4,}|(?:fw|gsk)_[A-Za-z0-9_-]{4,}|AIza[A-Za-z0-9_-]{4,})/gi,
		replace: () => "[redacted]",
	},
	{
		pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
		replace: () => "Bearer [redacted]",
	},
	{
		pattern: /([?&](?:key|api_key|apikey|token|access_token|refresh_token|secret|password|code)=)[^&#\s"'<>]+/gi,
		replace: (_match, prefix = "") => `${prefix}[redacted]`,
	},
];

/** Redact credentials and URL paths/queries from an error string before display, trace or caching. */
export function sanitizeErrorText(raw: unknown, secrets: readonly string[] = []): string {
	let text = raw instanceof Error ? raw.message : String(raw ?? "");
	if (!text) return "";
	const values = secrets
		.filter((value): value is string => typeof value === "string" && value.length >= 4)
		.sort((left, right) => right.length - left.length);
	for (const value of values) text = text.split(value).join("[redacted]");
	text = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/gi, (match) => {
		try {
			const parsed = new URL(match);
			return `${parsed.protocol}//${parsed.host}`;
		} catch {
			return "[redacted-url]";
		}
	});
	for (const rule of UNSAFE_TOKEN_PATTERNS) {
		text = text.replace(rule.pattern, rule.replace as never);
	}
	return text.trim();
}

/** Replace `{{key}}`, `{{credential.<path>}}`, `{{env.NAME}}`; unresolved tokens become "". */
export function interpolate(template: string, ctx: QuotaInterpolation): string {
	return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_match, token: string) => {
		if (token === "key") return ctx.key ?? "";
		if (token.startsWith("env.")) return ctx.env?.[token.slice(4)] ?? "";
		if (token.startsWith("credential.")) {
			let current: unknown = ctx.credential;
			for (const segment of token.slice("credential.".length).split(".")) {
				if (current === null || typeof current !== "object") return "";
				current = (current as Record<string, unknown>)[segment];
			}
			return typeof current === "string" || typeof current === "number" ? String(current) : "";
		}
		return "";
	});
}

/** Effective TTL for a pool's probe. */
export function endpointTtl(cfg: QuotaConfig): number {
	const ttl = cfg.endpoint?.ttlMs;
	return typeof ttl === "number" && ttl >= 0 ? ttl : DEFAULT_TTL_MS;
}

/** Effective timeout for a pool's probe. */
export function endpointTimeout(cfg: QuotaConfig): number {
	const timeout = cfg.endpoint?.timeoutMs;
	return typeof timeout === "number" && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
}

/** Whether an epoch-ms instant is inside `windowMs` before `now` (and not absurdly in the future). */
function withinWindow(at: number | undefined, now: number, windowMs: number): boolean {
	return at !== undefined && at <= now + CLOCK_SKEW_MS && now - at < windowMs;
}

/** What the shared cache says about one entry. */
export type CacheVerdict = "probe" | "skip-fresh" | "skip-attempted" | "skip-floor";

/** Decide from TTL/attempt/snapshot state whether one entry needs a network probe. */
export function cacheVerdict(input: {
	force: boolean;
	all: boolean;
	ttlMs: number;
	now: number;
	snapshot: QuotaSnapshot | undefined;
	attemptedAt: number | undefined;
}): CacheVerdict {
	const { now } = input;
	const endpointReading = input.snapshot?.source === "endpoint" ? input.snapshot.fetchedAt : undefined;
	if (input.force) {
		if (input.all) return "probe";
		return withinWindow(endpointReading, now, FORCED_PASS_FLOOR_MS) ||
			withinWindow(input.attemptedAt, now, FORCED_PASS_FLOOR_MS)
			? "skip-floor"
			: "probe";
	}
	if (input.ttlMs <= 0) return "probe";
	if (withinWindow(input.attemptedAt, now, input.ttlMs)) return "skip-attempted";
	if (withinWindow(endpointReading, now, input.ttlMs)) return "skip-fresh";
	return "probe";
}

/** Most retries a probe may make after its first attempt. */
export const MAX_ONERROR_RETRIES = 8;

/** Default total time one probe may spend sleeping between attempts. */
export const DEFAULT_ONERROR_WAIT_MS = 60_000;

/** Ceiling for that total, whatever the config asks for. */
export const MAX_ONERROR_WAIT_MS = 300_000;

/** One parsed entry of onerror.retryUsing. */
export type RetryStep = { kind: "direct" } | { kind: "wait"; ms?: number };

/**
 * Parse "250ms", "30s", "1m" or a bare number of seconds into milliseconds.
 * Anything else (fractions, other units, signs, blanks) is undefined.
 */
export function parseWaitDuration(text: string): number | undefined {
	const match = /^(\d+)(ms|s|m)?$/.exec(text);
	if (!match) return undefined;
	const amount = Number(match[1]);
	const unit = match[2];
	const ms = unit === "ms" ? amount : unit === "m" ? amount * 60_000 : amount * 1000;
	return Number.isFinite(ms) ? ms : undefined;
}

/** Parse one retryUsing token (case-sensitive). Undefined means not a valid step. */
export function parseRetryStep(token: string): RetryStep | undefined {
	const trimmed = token.trim();
	if (trimmed === "direct") return { kind: "direct" };
	if (trimmed === "wait") return { kind: "wait" };
	if (trimmed.startsWith("wait:")) {
		const ms = parseWaitDuration(trimmed.slice("wait:".length));
		return ms === undefined ? undefined : { kind: "wait", ms };
	}
	return undefined;
}

/** A pool's retry policy with defaults and clamps applied. */
export interface RetryPolicy {
	maxRetries: number;
	steps: readonly RetryStep[];
	maxWaitMs: number;
}

/**
 * The effective retry policy, or undefined when a failed probe must not be
 * retried: no onerror block, maxRetries 0, or no usable step. The loader already
 * validates; this clamps again so a config built in code cannot ask for more.
 */
export function retryPolicy(cfg: QuotaConfig): RetryPolicy | undefined {
	const onerror = cfg.endpoint?.onerror;
	if (!onerror) return undefined;
	const requested = onerror.maxRetries;
	const maxRetries =
		typeof requested === "number" && Number.isFinite(requested)
			? Math.min(MAX_ONERROR_RETRIES, Math.max(0, Math.floor(requested)))
			: 0;
	if (maxRetries === 0) return undefined;
	const steps: RetryStep[] = [];
	for (const token of onerror.retryUsing ?? ["wait"]) {
		const step = typeof token === "string" ? parseRetryStep(token) : undefined;
		if (step) steps.push(step);
	}
	if (steps.length === 0) return undefined;
	const wait = onerror.maxWaitMs;
	const maxWaitMs =
		typeof wait === "number" && Number.isFinite(wait)
			? Math.min(MAX_ONERROR_WAIT_MS, Math.max(0, Math.floor(wait)))
			: DEFAULT_ONERROR_WAIT_MS;
	return { maxRetries, steps, maxWaitMs };
}

/**
 * How long a 429 says to wait, in ms, or undefined when it says nothing.
 *
 * The Retry-After header wins (delta-seconds or an HTTP date); the body is a
 * fallback because several providers only write the delay into the error text
 * ("try again in 41 s"). Capped at EXHAUSTION_CAP_MS so a provider cannot bench a
 * pool for a day with one header, for the same reason an exhausted bucket cannot.
 */
export function parseRetryAfterMs(
	header: string | null | undefined,
	body: string | undefined,
	now: number,
): number | undefined {
	let ms: number | undefined;
	const raw = header?.trim();
	if (raw) {
		if (/^\d+$/.test(raw)) {
			ms = Number(raw) * 1000;
		} else if (/[A-Za-z]/.test(raw)) {
			// Letters are required: Date.parse accepts surprising bare numbers.
			const date = Date.parse(raw);
			if (Number.isFinite(date)) ms = Math.max(0, date - now);
		}
	}
	if (ms === undefined && body) {
		const match = /try again in (\d+)\s*s/i.exec(body);
		if (match?.[1]) ms = Number(match[1]) * 1000;
	}
	return ms === undefined ? undefined : Math.min(ms, EXHAUSTION_CAP_MS);
}

/**
 * Upper bound `index.ts` hands to `exhaustionDeadline`.
 *
 * A provider that reports a reset a week out must not bench an entry for a week
 * on the strength of ONE stale reading: the exclusion expires within this window
 * and the next reading gets to disagree with it.
 */
export const EXHAUSTION_CAP_MS = 15 * 60_000;

/** Width of the progress bar, in cells. */
export const BAR_WIDTH = 14;

/**
 * One row of `/keygate quota` output. Defined here (not in index.ts) so the
 * formatter can be tested without building a runtime.
 */
export interface QuotaRow {
	/** Pool entry name. */
	name: string;
	/** Whether this entry is the one currently in effect. */
	active: boolean;
	/** Latest reading, when one exists. */
	snapshot?: QuotaSnapshot | undefined;
	/** Why the last probe produced nothing, when it failed. */
	error?: string | undefined;
}

/** Configured quota sources in fixed order (headers before endpoint). */
export function quotaSources(cfg: QuotaConfig): QuotaSource[] {
	return (["headers", "endpoint"] as const).filter((source) => quotaHasSource(cfg, source));
}

/** Whether a config asks for one source. */
export function quotaHasSource(cfg: QuotaConfig, source: QuotaSource): boolean {
	const wanted = cfg.from;
	return typeof wanted === "string" ? wanted === source : wanted.includes(source);
}


// Split "a.b[0].c" -> ["a", "b", "0", "c"]. Memoized because the same configured
// paths are resolved for every bucket on every probe/display pass.
const SPLIT_PATH_CACHE_MAX = 256;
const splitPathCache = new Map<string, string[]>();
export function splitPath(path: string): string[] {
	const cached = splitPathCache.get(path);
	if (cached) return cached;
	const parts = path
		.replace(/\[(\d+)\]/g, ".$1")
		.split(".")
		.filter((segment) => segment.length > 0);
	if (splitPathCache.size >= SPLIT_PATH_CACHE_MAX) {
		const oldest = splitPathCache.keys().next().value;
		if (oldest !== undefined) splitPathCache.delete(oldest);
	}
	splitPathCache.set(path, parts);
	return parts;
}

/**
 * The element of an array matching `pick`, or the value itself when it is not an
 * array. `pick` is property-equality only — enough for `balance_infos[currency=USD]`
 * and `buckets[modelId=...]`, and small enough to stay a closed form.
 *
 * Returns `undefined` when the array has no match, so a config that names a
 * currency the account does not have reads as "no reading" rather than as zero.
 */
export function pickElement(value: unknown, pick: Record<string, string | number> | undefined): unknown {
	if (!pick || !Array.isArray(value)) return value;
	// `pick` narrows an array of OBJECTS by property equality. An array holding no
	// object at all cannot be narrowed by it, so it is returned whole rather than
	// lost: a metric path pointing at such an array is rejected downstream by
	// `toNumber` anyway, while a custom `fields` path - a list of model ids, say -
	// needs the array itself and would otherwise become a silent miss.
	if (!value.some((element) => element !== null && typeof element === "object")) return value;
	return value.find((element) =>
		element !== null &&
		typeof element === "object" &&
		Object.entries(pick).every(
			([key, expected]) => (element as Record<string, unknown>)[key] === expected,
		),
	);
}

/** Coerce a provider number to `number`. Handles numeric strings ("110.00"), never throws. */
export function toNumber(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.length === 0) return undefined;
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

/** Normalize a reset field to epoch ms; undefined means "no reset" (not 0). */
export function normalizeReset(
	value: unknown,
	format: QuotaResetFormat | undefined,
	now: number,
): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	const mode = format ?? "auto";
	if (mode === "duration") return parseDuration(value, now);
	if (mode === "epochMs") return coerceEpoch(value, 1000);
	if (mode === "epochSec") return coerceEpoch(value, 1);
	if (mode === "date") return parseDateOnly(value);
	if (mode === "iso") return parseIso(value);
	// `parseIso` must never see a bare date: Date.parse reads it as UTC midnight,
	// while every provider that sends one means its own local day.
	return autoEpoch(value) ?? parseDuration(value, now) ?? parseDateOnly(value) ?? parseIso(value);
}

const DURATION_PART_RE = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h|d)/g;
const DURATION_WHOLE_RE = new RegExp(`^(?:${DURATION_PART_RE.source})+$`);
const DURATION_SCALES: Record<string, number> = {
	ns: 1e-6,
	us: 1e-3,
	"µs": 1e-3,
	ms: 1,
	s: 1000,
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
};

/** Parse an anchored Go-style duration ("1h30m", "20ms", "1m2.4s") as a DELTA. */
export function parseDuration(value: unknown, now: number): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? now + value * 1000 : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	// Bare non-negative number as a string means seconds.
	if (/^\d+(?:\.\d+)?$/.test(trimmed)) return now + Number(trimmed) * 1000;
	if (!DURATION_WHOLE_RE.test(trimmed)) return undefined;
	let total = 0;
	for (const match of trimmed.matchAll(DURATION_PART_RE)) {
		const amount = Number(match[1]);
		const unit = match[2] as string;
		const scale = DURATION_SCALES[unit];
		if (scale === undefined) return undefined;
		total += amount * scale;
	}
	// ns/us scale to fractions of a millisecond; round so 1500us doesn't vanish.
	return now + Math.round(total);
}

/** Parse `Date.parse`-able absolute strings (ISO 8601 and friends). */
export function parseIso(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	// A bare number string is an epoch, not an ISO instant.
	if (/^-?\d+(\.\d+)?$/.test(trimmed)) return undefined;
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parse a bare calendar date ("2026-01-15") as LOCAL midnight. */
export function parseDateOnly(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
	if (!match) return undefined;
	const parsed = new Date(
		Number(match[1]),
		Number(match[2]) - 1,
		Number(match[3]),
		0,
		0,
		0,
		0,
	).getTime();
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Convert a numeric epoch (seconds or ms, number or numeric string) to epoch ms. */
export function autoEpoch(value: unknown): number | undefined {
	const numeric = toNumber(value);
	if (numeric === undefined) return undefined;
	// 1e11 ms is 1973; 1e11 s is year 5138. Providers in the wild are on one side
	// or the other of this by decades, so magnitude is a safe discriminator.
	return numeric > 1e11 ? numeric : numeric * 1000;
}

/** Convert an epoch to epoch ms with an explicit scale (`1` = seconds, `1000` = ms). */
export function coerceEpoch(value: unknown, divisor: number): number | undefined {
	const numeric = toNumber(value);
	if (numeric === undefined) return undefined;
	return divisor === 1 ? numeric * 1000 : numeric;
}

/** Read one bucket from a document; undefined when nothing usable resolved. */
export function readBucket(
	bucket: QuotaBucketConfig,
	root: unknown,
	now: number,
): QuotaBucket | undefined {
	const pick = bucket.pick;
	const kind = bucket.kind ?? "window";
	const unit = bucket.unit ?? (kind === "balance" ? "usd" : "percent");
	const used = toNumber(resolveMetric(root, bucket.used, pick));
	const limit = toNumber(resolveMetric(root, bucket.limit, pick));
	const remaining = toNumber(resolveMetric(root, bucket.remaining, pick));

	const rawUsedPct = toNumber(resolveMetric(root, bucket.usedPct, pick));
	const rawScale = bucket.scale ?? (unit === "ratio" ? "ratio" : "percent");
	let usedPct =
		rawUsedPct === undefined ? undefined : rawScale === "ratio" ? rawUsedPct * 100 : rawUsedPct;
	if (usedPct === undefined && limit !== undefined && limit > 0) {
		// A lone `remaining` deliberately produces no percentage: without a cap
		// there is no denominator, and inventing one would order entries wrong.
		if (used !== undefined) usedPct = (used / limit) * 100;
		else if (remaining !== undefined) usedPct = ((limit - remaining) / limit) * 100;
	}

	const resetAt =
		kind === "balance"
			? undefined
			: normalizeReset(resolveMetric(root, bucket.resetAt, pick), bucket.resetFormat, now);
	const unlimited = toFlag(resolveMetric(root, bucket.unlimited, pick)) === true;
	// An explicit provider answer wins, `false` included; the derived reading is
	// only the fallback for providers that report numbers and nothing else. The verdict
	// is written ONCE here and every consumer reads it through `isBucketSpent`, so a
	// provider that says "not exhausted" at 100% used is never re-derived as spent.
	//
	// `unlimited` OUTRANKS both. Providers legitimately report the flag beside
	// legacy numeric fields that read as spent (Copilot's premium_interactions
	// does exactly that), so an unlimited bucket carries no verdict at all — not one
	// from an explicit flag and not a derived one.
	const declaredExhausted = toFlag(resolveMetric(root, bucket.exhausted, pick));
	let exhausted: boolean | undefined;
	if (!unlimited) {
		if (declaredExhausted !== undefined) exhausted = declaredExhausted;
		else if (derivedExhausted(usedPct, limit, remaining)) exhausted = true;
	}
	if (
		usedPct === undefined &&
		used === undefined &&
		limit === undefined &&
		remaining === undefined &&
		resetAt === undefined &&
		!unlimited &&
		exhausted === undefined
	) {
		return undefined;
	}

	// Custom fields ride along with a reading; they never ARE one. A bucket whose
	// metrics resolved nothing is dropped above even if `fields` would have
	// printed something, so a bucket can never enter the snapshot carrying only
	// decoration for a reading nobody took.
	const fields = readFields(bucket.fields, root, pick);

	return {
		id: bucket.id,
		kind,
		unit,
		...(usedPct !== undefined ? { usedPct: Math.min(100, Math.max(0, usedPct)) } : {}),
		...(used !== undefined ? { used } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(remaining !== undefined ? { remaining } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
		...(unlimited ? { unlimited: true } : {}),
		...(exhausted !== undefined ? { exhausted } : {}),
		...(fields !== undefined ? { fields } : {}),
	};
}

/** Read declared custom `fields`; undefined when none resolved. */
function readFields(
	paths: Record<string, QuotaPath> | undefined,
	root: unknown,
	pick: Record<string, string | number> | undefined,
): Record<string, QuotaFieldValue> | undefined {
	if (!paths) return undefined;
	const fields: Record<string, QuotaFieldValue> = {};
	let any = false;
	for (const [name, path] of Object.entries(paths)) {
		const value = toFieldValue(resolveMetric(root, path, pick));
		if (value === undefined) continue;
		fields[name] = value;
		any = true;
	}
	return any ? fields : undefined;
}

/**
 * Coerce a document value to a custom field: finite numbers and booleans only (a list keeps
 * only its numbers). Text is never kept — a response cannot push an arbitrary string, a
 * secret included, into a reading, the status line or the shared cache.
 */
export function toFieldValue(value: unknown): QuotaFieldValue | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (Array.isArray(value)) {
		const items: number[] = [];
		for (const item of value) {
			if (typeof item === "number" && Number.isFinite(item)) items.push(item);
		}
		return items.length === 0 && value.length > 0 ? undefined : items;
	}
	return undefined;
}

/** Render a custom field for a status line. Arrays join with ", ". */
export function formatFieldValue(value: QuotaFieldValue): string {
	// Scalars are checked before the array branch on purpose: `Array.isArray` does
	// not narrow a `readonly` array, so testing it first would leave the union
	// unresolved here and force a cast.
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") return formatScalar(value);
	return value.map(formatScalar).join(", ");
}

/** One scalar of a custom field: integers verbatim, fractions rounded to 2 decimals. */
function formatScalar(value: number): string {
	return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}


/** Spent reading: usedPct >= 100 or remaining <= 0 (a limit of 0 means "no cap", never a verdict). */
export function derivedExhausted(
	usedPct: number | undefined,
	limit: number | undefined,
	remaining: number | undefined,
): boolean {
	// `limit` is deliberately not consulted: a limit of 0 usually means "no cap
	// configured" rather than "nothing allowed", and treating it as spent benched
	// healthy credentials. It stays in the signature because the reading's limit is
	// what a caller naturally has to hand.
	void limit;
	if (usedPct !== undefined && usedPct >= 100) return true;
	if (remaining !== undefined && remaining <= 0) return true;
	return false;
}

/**
 * Interpret a provider flag.
 *
 * `undefined` means the document said nothing usable, which is what lets a
 * bucket fall back to a derived answer instead of reading an absent flag as
 * `false` — the same missing-versus-zero rule the numbers follow.
 */
function toFlag(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (value === "true" || value === "1") return true;
	if (value === "false" || value === "0") return false;
	if (typeof value === "number") return value !== 0;
	return undefined;
}

/** Resolve one metric path, applying `pick` at arrays; fallback lists use first non-undefined. */
function resolveMetric(
	root: unknown,
	path: QuotaPath | undefined,
	pick: Record<string, string | number> | undefined,
): unknown {
	if (path === undefined) return undefined;
	if (Array.isArray(path)) {
		for (const candidate of path) {
			const value = resolveMetric(root, candidate as string, pick);
			if (value !== undefined) return value;
		}
		return undefined;
	}
	let current: unknown = root;
	for (const segment of splitPath(path as string)) {
		if (Array.isArray(current)) current = pickElement(current, pick);
		if (current === null || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[segment];
	}
	return Array.isArray(current) ? pickElement(current, pick) : current;
}

/**
 * Read every bucket in `cfg` from a JSON body.
 *
 * `source` is stamped on the snapshot so callers can tell a header reading from
 * an endpoint reading.
 */
export function readSnapshotFromBody(
	cfg: QuotaConfig,
	body: unknown,
	now: number,
): QuotaSnapshot | undefined {
	return assembleSnapshot(cfg, body, "endpoint", now);
}

/** Read buckets from a header map (case-insensitive headers, projected onto configured aliases). */
export function readSnapshotFromHeaders(
	cfg: QuotaConfig,
	headers: Record<string, string> | undefined,
	now: number,
): QuotaSnapshot | undefined {
	if (!headers || !cfg.headers) return undefined;
	const lower = new Map<string, string>();
	for (const [name, value] of Object.entries(headers)) lower.set(name.toLowerCase(), value);
	const scope: Record<string, string> = {};
	let found = false;
	for (const [alias, header] of Object.entries(cfg.headers)) {
		const value = lower.get(header.toLowerCase());
		if (value === undefined) continue;
		scope[alias] = value;
		found = true;
	}
	if (!found) return undefined;
	return assembleSnapshot(cfg, scope, "headers", now);
}

/** Shared tail of both readers: read every bucket, drop the misses, pick `primary`. */
function assembleSnapshot(
	cfg: QuotaConfig,
	root: unknown,
	source: QuotaSource,
	now: number,
): QuotaSnapshot | undefined {
	const buckets: QuotaBucket[] = [];
	for (const bucketCfg of cfg.quotas) {
		const bucket = readBucket(bucketCfg, root, now);
		// Stamp provenance PER BUCKET. A merged snapshot holds buckets from both
		// sources, so the snapshot's `source` alone cannot say which reading
		// produced which bucket; `mergeSnapshots` uses this to tell a freshly read
		// header bucket from one only an older endpoint response knows. Stamped
		// here rather than threaded through `readBucket`, so the reader itself
		// stays source-agnostic and its signature stable.
		// The instant is stamped per bucket too: a later merge keeps a bucket it did not
		// re-read at ITS OWN observation time, which is what a bench cap is measured from.
		if (bucket) buckets.push({ ...bucket, source, observedAt: now });
	}
	if (buckets.length === 0) return undefined;
	// The DECLARED primary is named even when it produced no reading. That is the
	// difference between "this pool has no primary" (enforcement falls back
	// positionally) and "the primary exists but this source did not report it"
	// (enforcement must claim nothing) — and only the second is safe, because a
	// header map that carries the 5-hour window must never bench an entry on the
	// weekly bucket the config actually nominated. See `exhaustionDeadline`.
	const declared = cfg.quotas.find((bucket) => bucket.primary === true);
	return {
		buckets,
		...(declared ? { primary: declared.id } : {}),
		source,
		fetchedAt: now,
	};
}

/** Whether a reading says the allowance is spent; unlimited always outranks numeric exhaustion. */
export function isBucketSpent(bucket: QuotaBucket | undefined): boolean {
	if (!bucket) return false;
	if (bucket.unlimited === true) return false;
	// ONE authoritative answer. A bucket read by keygate carries the verdict the reader
	// reached — the provider's own when it gave one, including `false`, else the derived
	// one — and that verdict is final. The numbers are consulted again only for a bucket
	// that carries no verdict (one built by hand, or by an older writer).
	if (bucket.exhausted !== undefined) return bucket.exhausted;
	return derivedExhausted(bucket.usedPct, bucket.limit, bucket.remaining);
}

/** Whether an ordering can rank this reading: unspent, with remaining (balance) or future reset (window). */
export function isRankableBucket(bucket: QuotaBucket | undefined, now: number = Date.now()): boolean {
	if (!bucket) return false;
	if (isBucketSpent(bucket)) return false;
	if (bucket.kind === "balance") return bucket.remaining !== undefined;
	return bucket.resetAt !== undefined && bucket.resetAt > now;
}

/** The bucket DISPLAY falls back to: the declared primary, else the first one. */
export function primaryBucket(snapshot: QuotaSnapshot | undefined): QuotaBucket | undefined {
	if (!snapshot || snapshot.buckets.length === 0) return undefined;
	if (snapshot.primary) {
		const named = snapshot.buckets.find((bucket) => bucket.id === snapshot.primary);
		if (named) return named;
	}
	return snapshot.buckets[0];
}

/**
 * The bucket ENFORCEMENT reads — benching an entry and the `quota-first` pick. The declared
 * primary only: a declared primary this reading did not report means "no claim", never
 * "borrow the first bucket". A snapshot that never declared a primary falls back positionally,
 * exactly as display does. This is the single lookup both enforcement paths use, so a spent
 * secondary bucket can never exclude an entry whose nominated bucket reported nothing.
 */
export function enforcementBucket(snapshot: QuotaSnapshot | undefined): QuotaBucket | undefined {
	if (!snapshot || snapshot.buckets.length === 0) return undefined;
	if (snapshot.primary === undefined) return snapshot.buckets[0];
	return snapshot.buckets.find((bucket) => bucket.id === snapshot.primary);
}

/** Look a bucket up by id. */
export function bucketById(snapshot: QuotaSnapshot | undefined, id: string): QuotaBucket | undefined {
	return snapshot?.buckets.find((bucket) => bucket.id === id);
}

/** Merge readings by bucket id: newer replaces matching ids, older-only buckets keep their source/age. */
export function mergeSnapshots(
	previous: QuotaSnapshot | undefined,
	next: QuotaSnapshot,
	now: number,
): QuotaSnapshot {
	if (!previous) return next;
	// Keep the order the newer reading reported, then append older-only buckets. A same-id
	// bucket is chosen by its own observation instant, never merely by which snapshot was
	// passed later: an older shared reading can carry extra buckets but must not overwrite a
	// newer bucket, and a newer narrow header reading must not erase older endpoint buckets.
	const observedAtOf = (bucket: QuotaBucket, snapshot: QuotaSnapshot, fallback: number): number =>
		typeof bucket.observedAt === "number" && Number.isFinite(bucket.observedAt)
			? bucket.observedAt
			: typeof snapshot.fetchedAt === "number" && Number.isFinite(snapshot.fetchedAt)
				? snapshot.fetchedAt
				: fallback;
	const merged = new Map<string, QuotaBucket>();
	for (const bucket of next.buckets) merged.set(bucket.id, bucket);
	for (const bucket of previous.buckets) {
		const existing = merged.get(bucket.id);
		if (!existing) {
			merged.set(bucket.id, bucket);
			continue;
		}
		const previousAt = observedAtOf(bucket, previous, now);
		const nextAt = observedAtOf(existing, next, now);
		if (previousAt > nextAt) merged.set(bucket.id, bucket);
	}
	// A newer reading that declined to name a primary must not erase the one the
	// pool declared earlier; `primaryBucket` would otherwise fall back positionally
	// and the display (or an enforcement check) would silently switch buckets.
	const primary = next.primary ?? previous.primary;
	return {
		buckets: [...merged.values()],
		...(primary !== undefined ? { primary } : {}),
		source: next.fetchedAt >= previous.fetchedAt ? next.source : previous.source,
		fetchedAt: Math.max(previous.fetchedAt, now),
	};
}

/** Whether a snapshot is young enough to use. `ttlMs` <= 0 always refreshes. */
export function isSnapshotFresh(
	snapshot: QuotaSnapshot | undefined,
	ttlMs: number,
	now: number,
): boolean {
	if (!snapshot) return false;
	if (ttlMs <= 0) return false;
	return now - snapshot.fetchedAt < ttlMs;
}

/**
 * Deadline an entry is benched until: declared primary (enforcement lookup), spent by the
 * authoritative verdict, a known reset, and capped — measured from when THAT bucket was
 * observed, so a later reading of some other bucket cannot extend an old exhaustion.
 */
export function exhaustionDeadline(
	snapshot: QuotaSnapshot | undefined,
	now: number,
	capMs: number,
): number {
	// ENFORCEMENT reads the DECLARED primary only, while `primaryBucket` falls back
	// positionally for DISPLAY. The asymmetry is deliberate: showing `buckets[0]`
	// when the declared primary produced no reading misleads nobody, but BENCHING
	// on it removes a credential on the strength of a bucket the config never
	// nominated — a weekly primary whose header map reported only the 5-hour
	// window would otherwise bench the entry on the 5-hour bucket. So a declared
	// primary with no reading means "no claim", never "borrow the first bucket".
	const bucket = enforcementBucket(snapshot);
	if (!bucket || bucket.unlimited || !isBucketSpent(bucket)) return 0;
	if (bucket.resetAt === undefined) return 0;
	// The cap counts from the observation that ESTABLISHED the exhaustion. Without an
	// observed instant (a hand-built bucket) "now" is the only instant there is.
	const observedAt = bucket.observedAt ?? now;
	const deadline = Math.min(bucket.resetAt, observedAt + capMs);
	return deadline > now ? deadline : 0;
}

// -----------------------------------------------------------------------------
// Formatting
// -----------------------------------------------------------------------------

/** Render a percentage as a filled/empty bar of `width` cells. */
export function formatBar(pct: number | undefined, width: number = BAR_WIDTH): string {
	if (pct === undefined) return "░".repeat(width);
	const clamped = Math.min(100, Math.max(0, pct));
	const filled = Math.round((clamped / 100) * width);
	return "█".repeat(filled) + "░".repeat(width - filled);
}

/**
 * Render a duration as a compact span: "3h12m", "45m", "12s", "now".
 *
 * `ms` is a DELTA (already subtracted); negative renders as "now" so a formatter
 * racing a reset never prints a negative countdown.
 */
export function formatRemaining(ms: number | undefined): string {
	if (ms === undefined) return "";
	if (ms <= 0) return "now";
	const seconds = Math.max(1, Math.floor(ms / 1000));
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3_600);
	const minutes = Math.floor((seconds % 3_600) / 60);
	if (days > 0) return `${days}d${hours ? `${hours}h` : ""}`;
	if (hours > 0) return `${hours}h${minutes ? `${minutes}m` : ""}`;
	if (minutes > 0) return `${minutes}m`;
	return `${seconds}s`;
}

/** Format a concrete number with a unit, e.g. "$12.40", "82%", "1.2k reqs". */
export function formatAmount(value: number | undefined, unit: string): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "—";
	if (unit === "usd") return `$${value.toFixed(2)}`;
	if (unit === "percent" || unit === "ratio") return `${Math.round(value)}%`;
	if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k`;
	return String(Math.round(value * 100) / 100);
}

/** Choose the default footer template from the primary bucket's shape. */
function defaultFooterTemplate(primary: QuotaBucket | undefined): string {
	if (primary?.usedPct === undefined && primary?.remaining !== undefined) {
		return "{{primary.bar}} {{primary.remaining}} left · {{primary.resetIn}} · {{primary.exhausted}}";
	}
	// `requests` and `exhausted` are separate segments ON PURPOSE: a segment whose
	// tokens all render nothing is dropped whole, so a pool that declares no
	// `requests` field loses the number and keeps the line. Wrapping one in
	// literals (`({{primary.requests}})`) would defeat that — the parentheses would
	// survive as `()` — which is why the default does not use them even though the
	// original tokenharbor footer did.
	return "{{primary.bar}} {{primary.usedPct}}% · {{primary.requests}} · {{primary.resetIn}} · {{primary.exhausted}}";
}

/** Render a footer template; unresolved tokens become empty, empty `·` segments are dropped. */
export function formatQuotaFooter(
	snapshot: QuotaSnapshot | undefined,
	template: string | undefined,
	now: number,
): string | undefined {
	if (!snapshot) return undefined;
	const text = template ?? defaultFooterTemplate(primaryBucket(snapshot));
	const rendered = text.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_match, token: string) => {
		return renderToken(snapshot, token, now) ?? "";
	});
	// A token that renders nothing leaves its separator behind ("42% · "), so the
	// literals between tokens are re-joined instead of only trimmed.
	const parts = rendered
		.split("·")
		.map((part) => part.replace(/\s+/g, " ").trim())
		.filter((part) => part.length > 0);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Render one `{{bucket.field}}` token, or `undefined` when it has no value. */
export function renderToken(
	snapshot: QuotaSnapshot,
	token: string,
	now: number,
): string | undefined {
	if (token === "count") return String(snapshot.buckets.length);
	// The field separator is the LAST dot: field names never contain a dot, so a bucket
	// id that itself contains dots (from a hand-built snapshot) still parses cleanly.
	const lastDot = token.lastIndexOf(".");
	const head = lastDot >= 0 ? token.slice(0, lastDot) : token;
	const field = lastDot >= 0 ? token.slice(lastDot + 1) : "";
	const bucket = head === "primary" ? primaryBucket(snapshot) : bucketById(snapshot, head);
	if (!bucket) return undefined;
	switch (field) {
		case "usedPct":
			return bucket.usedPct === undefined ? undefined : String(Math.round(bucket.usedPct));
		case "bar":
			return formatBar(bucket.usedPct);
		case "remaining":
			return bucket.remaining === undefined ? undefined : formatAmount(bucket.remaining, bucket.unit);
		case "limit":
			return bucket.limit === undefined ? undefined : formatAmount(bucket.limit, bucket.unit);
		case "used":
			return bucket.used === undefined ? undefined : formatAmount(bucket.used, bucket.unit);
		case "resetIn":
			return bucket.resetAt === undefined ? undefined : formatRemaining(bucket.resetAt - now);
		case "resetAt":
			return bucket.resetAt === undefined
				? undefined
				: new Date(bucket.resetAt).toLocaleString([], { hour12: false });
		case "id":
			return bucket.id;
		case "unit":
			return bucket.unit;
		case "kind":
			return bucket.kind;
		case "exhausted":
			// Not the flag: the same predicate selection and enforcement use, so a reading
			// that says 100% used without one still reads as spent here.
			return isBucketSpent(bucket) ? "exhausted" : undefined;
		case "unlimited":
			return bucket.unlimited ? "unlimited" : undefined;
		default: {
			// Not a built-in: a value this pool declared with `fields`, so a template
			// can show a provider number no metric uses (a request counter, a list of
			// numbers) without a new built-in token existing for it. Built-ins are
			// matched first on purpose — config validation refuses to let a custom
			// name shadow one, so a token always means exactly one thing.
			// `Object.hasOwn` is not decoration: `fields` is a plain object, so a token
			// naming an inherited member (`{{primary.constructor}}`) would otherwise
			// hand `formatFieldValue` a function and throw inside the footer render -
			// which the caller's blanket catch would then swallow, freezing the line.
			// `toFieldValue` is the second lock: a snapshot built by hand or read from
			// an older cache can carry text here, and text is never rendered.
			const fields = bucket.fields;
			const custom = fields !== undefined && Object.hasOwn(fields, field) ? fields[field] : undefined;
			const safe = toFieldValue(custom);
			return safe === undefined ? undefined : formatFieldValue(safe);
		}
	}
}

/** Render the `/keygate quota` table rows (active marker, primary reading, extras, source). */
export function formatQuotaTable(rows: readonly QuotaRow[], now: number): string[] {
	const lines: string[] = [];
	const width = rows.reduce((max, row) => Math.max(max, row.name.length), 0);
	for (const row of rows) {
		const mark = row.active ? "▶" : " ";
		if (!row.snapshot) {
			lines.push(`${mark} ${row.name.padEnd(width)} ${row.error ? `ERR: ${row.error}` : "no reading yet"}`);
			continue;
		}
		const primary = primaryBucket(row.snapshot);
		const extras = row.snapshot.buckets
			.filter((bucket) => bucket.id !== primary?.id)
			.map((bucket) => `${bucket.id} ${bucket.usedPct === undefined ? formatAmount(bucket.remaining, bucket.unit) : `${Math.round(bucket.usedPct)}%`}`)
			.join("  ");
		const headline =
			primary === undefined
				? "no bucket"
				: primary.usedPct !== undefined
					? `${formatBar(primary.usedPct)} ${String(Math.round(primary.usedPct)).padStart(3)}%`
					: `remaining ${formatAmount(primary.remaining, primary.unit)}`;
		const reset =
			primary?.resetAt === undefined ? "" : `  resets in ${formatRemaining(primary.resetAt - now)}`;
		lines.push(
			`${mark} ${row.name.padEnd(width)} ${headline}${extras ? `  ${extras}` : ""}${reset}` +
				`${isBucketSpent(primary) ? "  EXHAUSTED" : ""}${primary?.unlimited ? "  unlimited" : ""}` +
				`  [${row.snapshot.source}]`,
		);
	}
	return lines;
}