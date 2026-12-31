// =============================================================================
// types.ts — shared types for pi-keygate
// =============================================================================

export interface ApiKey {
	name: string;
	value: string;
}

/** Opaque stored OAuth credential; extra provider fields (accountId, clientId, scopes, etc.) are preserved. */
export interface OAuthCredential {
	type: "oauth";
	access: string;
	refresh: string;
	/** Epoch ms. pi refreshes when fewer than ~5 minutes remain. */
	expires: number;
	[key: string]: unknown;
}

export interface AccountEntry {
	name: string;
	credential?: OAuthCredential;
}

export type PoolKind = "keys" | "oauth";

export type ExhaustedRecordPool = PoolKind | "login";

/**
 * pi's own stored API key in `auth.json`, as a source in front of a keys pool.
 *
 * It is never a pool entry: it has no name in pi-keygate.json, claims no lease and
 * cannot be pinned or removed. Its exhaustion record is keyed by this name, carries
 * `pool: "login"` and only ever the key's fingerprint.
 */
export const STORED_LOGIN_NAME = "__stored_login__";
/** What the TUI and `/keygate status` call it. */
export const STORED_LOGIN_LABEL = "auth.json";
/** What a rotation notice and a trace call it. */
export const STORED_LOGIN_SHORT = "auth.json";
/** Labels `/keygate enable` accepts for that record (old labels stay valid). */
export const STORED_LOGIN_ALIASES: readonly string[] = [
	STORED_LOGIN_NAME,
	STORED_LOGIN_SHORT,
	"/login",
	"/login (auth.json)",
	"login",
];

export type RotationStrategy =
	| "failover"
	| "round-robin"
	| "stalest-first"
	| "random"
	| "quota-first";

export type RotationTriggerReason = "rate-limited" | "unauthorized" | "quota";
export type RotationTriggers = Partial<Record<RotationTriggerReason, string[]>>;

export type TriggerKey = (typeof TRIGGER_KEYS)[number];

/** Shared trigger-policy keys in display order. */
export const TRIGGER_KEYS = ["quota", "rateLimit", "authError", "refreshFailed"] as const;

/** True when value is a non-null, non-array plain record object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Configurable failure triggers (global defaults + per-provider overrides). */
export interface TriggerPolicy {
	quota: boolean;
	rateLimit: boolean;
	authError: boolean;
	refreshFailed: boolean;
}

/** Persistent credit/balance exhaustion record stored in pi-keygate-state.json. */
export interface ExhaustedRecord {
	at: number;
	reason: string;
	status?: number;
	/** Non-secret SHA-256 hex fingerprint of the exhausted API key (never the key itself). */
	fingerprint?: string;
	/**
	 * Which source wrote the record. Absent on records older than the split; only `keys`
	 * pools honor those. `login` is pi's own `/login` API key.
	 */
	pool?: ExhaustedRecordPool;
}

export interface ProviderState {
	active?: string;
	exhausted?: Record<string, ExhaustedRecord>;
}

export interface KeyGateState {
	version: 1;
	providers: Record<string, ProviderState>;
}

export type RotationReason = "rate-limited" | "unauthorized" | "quota" | "refresh-failed";
export type ErrorAction = RotationReason | "overloaded" | "ignore";

export interface ErrorClassification {
	action: ErrorAction;
	status: number;
	reason?: string;
	cooldownMs?: number;
	persistentExhaust?: boolean;
}

export interface ProviderAdapter {
	id: string;
	aliases?: readonly string[];
	/** Allow API-key pooling even if pi holds a stored pseudo-OAuth credential (e.g. pi-river). */
	allowKeysOverStoredOAuth?: boolean;
	classifyError(errMsg: string, poolKind: PoolKind): ErrorClassification | undefined;
}

export interface ProviderConfig {
	name: string;
	keys?: ApiKey[];
	accounts?: AccountEntry[];
	kind: PoolKind;
	/** Per-provider overrides merged over top-level triggers. */
	triggers?: Partial<TriggerPolicy>;
	/** Inject pooled API keys even when pi holds a stored OAuth login. */
	takeoverOAuth?: boolean;
	/** Legacy alias kept during migration; normalized into triggers.quota. */
	rotateOnQuota?: boolean;
	/** Extra case-insensitive regex patterns that trigger rotation. */
	rotationTriggers?: RotationTriggers;
	strategy?: RotationStrategy;
	quota?: QuotaConfig;
	/** Account identity path (`level1` or `level1:level2`) for OAuth refresh attribution. */
	identityPath?: string;
	/** Explicit per-provider override; undefined inherits the top-level `leases` default. */
	leases?: boolean;
	/** Keys pools only. Spend pi's stored auth.json API key before the pool's; undefined inherits the top-level default. */
	useStoredLoginFirst?: boolean;
}

export type NotificationLevel = "all" | "quiet" | "silent";

export interface KeyGateConfig {
	providers: ProviderConfig[];
	triggers: TriggerPolicy;
	maxRetries: number;
	cooldownMs: number;
	overloadedCooldownMs: number;
	leases: boolean;
	notifications?: NotificationLevel;
	/** Global default for keys pools: spend pi's stored auth.json API key before the pool's. Defaults to true. */
	useStoredLoginFirst?: boolean;
	/** Reveal full API keys in the local TUI and /keygate status. Defaults to false (masked). */
	showFullKeys?: boolean;
	/** Show the startup activation summary notification when keygate activates. Defaults to false. */
	startupNotice?: boolean;
	/** Prompt for an optional key label when adding a single API key in the TUI. Defaults to false. */
	promptKeyName?: boolean;
	warnings?: string[];
}


export type KeyStatus =
	| "ok"
	| "rate-limited"
	| "unauthorized"
	| "quota"
	| "exhausted"
	| "refresh-failed"
	| "untried";

export interface KeyState {
	name: string;
	/** API-key pools: the key. OAuth pools: always "". */
	value: string;
	/** OAuth pools only — opaque credential blob. */
	credential?: OAuthCredential;
	lastStatus: KeyStatus;
	cooldownUntil: number;
	overloadedUntil: number;
	/** Persisted credit exhaustion record; skips entry until explicitly re-enabled. */
	exhausted?: ExhaustedRecord;
	uses: number;
	failures: number;
	quota?: QuotaSnapshot;
	quotaExhaustedUntil?: number;
}

export interface RotationEvent {
	provider: string;
	fromKey: string;
	toKey: string;
	reason: RotationReason;
	status: number;
	attempt: number;
	remainingLive?: number;
}

// =============================================================================
// Quota config and runtime snapshots
// =============================================================================

export type QuotaSource = "headers" | "endpoint";
export type QuotaKind = "window" | "balance" | "count";
export type QuotaUnit = "percent" | "ratio" | "requests" | "tokens" | "usd" | "credits" | "count";
export type QuotaResetFormat = "auto" | "iso" | "epochSec" | "epochMs" | "duration" | "date";
export type QuotaPath = string | readonly string[];
/** A custom field's value: numbers and booleans only — provider text is never kept. */
export type QuotaFieldValue = number | boolean | ReadonlyArray<number>;

export interface QuotaBucketConfig {
	id: string;
	primary?: boolean;
	kind?: QuotaKind;
	unit?: QuotaUnit;
	used?: QuotaPath;
	limit?: QuotaPath;
	remaining?: QuotaPath;
	usedPct?: QuotaPath;
	resetAt?: QuotaPath;
	resetFormat?: QuotaResetFormat;
	scale?: "ratio" | "percent";
	unlimited?: QuotaPath;
	exhausted?: QuotaPath;
	pick?: Record<string, string | number>;
	fields?: Record<string, QuotaPath>;
}

export interface QuotaInterpolation {
	key?: string;
	credential?: Record<string, unknown>;
	env?: Record<string, string | undefined>;
}

export interface QuotaOnErrorConfig {
	maxRetries?: number;
	retryUsing?: string[];
	maxWaitMs?: number;
}

export interface QuotaEndpointConfig {
	url: string;
	method?: "GET" | "POST";
	authFrom?: "key" | "oauth" | "env" | "none";
	authEnv?: string;
	authHeader?: string;
	authPrefix?: string;
	headers?: Record<string, string>;
	body?: unknown;
	timeoutMs?: number;
	ttlMs?: number;
	concurrency?: number;
	onerror?: QuotaOnErrorConfig;
}

export interface QuotaConfig {
	from: QuotaSource | readonly QuotaSource[];
	endpoint?: QuotaEndpointConfig;
	headers?: Record<string, string>;
	quotas: QuotaBucketConfig[];
	status?: string;
	footer?: boolean;
}

export interface QuotaBucket {
	id: string;
	kind: QuotaKind;
	unit: QuotaUnit;
	source?: QuotaSource;
	usedPct?: number;
	used?: number;
	limit?: number;
	remaining?: number;
	resetAt?: number;
	unlimited?: boolean;
	/**
	 * The ONE spent/not-spent verdict for this reading: `true` when derived from the numbers
	 * or stated by the provider, `false` only when the provider explicitly said so, absent
	 * when nothing was decided (and always absent on an `unlimited` bucket).
	 */
	exhausted?: boolean;
	fields?: Record<string, QuotaFieldValue>;
	/** When this bucket was read. A merge keeps an older bucket's own instant, so a cap measured
	 * from it cannot be extended by later readings that did not re-read it. */
	observedAt?: number;
}

export interface QuotaSnapshot {
	buckets: QuotaBucket[];
	primary?: string;
	source: QuotaSource;
	fetchedAt: number;
}

export interface QuotaProbeResult {
	snapshot?: QuotaSnapshot;
	error?: string;
	at: number;
}
