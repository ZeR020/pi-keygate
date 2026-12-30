// index.ts — pi-keygate extension runtime (native credential routing, no fetch hacks).
import { appendFileSync } from "node:fs";
import type {
	AgentBeforeSettleEvent,
	ExtensionAPI,
	ExtensionContext,
	ExtensionUIContext,
	SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { classifyProviderError, shouldAllowKeysOverStoredOAuth } from "./adapters.ts";
import {
	DEFAULT_TRIGGERS,
	STRATEGIES,
	configPath,
	ensureProviderPool,
	leaseDir,
	loadConfig,
	isValidSettingNumber,
	movePoolEntry,
	normalizeStrategy,
	renamePoolEntry,
	resolveTriggers,
	resolveStoredLoginFirst,
	uniquePoolEntryName,
	updateConfigFile,
	writeBackBulkKeys,
	writeBackCredentials,
	writeBackNotifications,
	writeBackPoolEntry,
	writeBackSettings,
	writeBackStrategy,
	writeBackTriggers,
} from "./config.ts";
import {
	accountNameLabel,
	attributeCredential,
	checkTripwire,
	detectIdentity,
	resolveUserPath,
	validateIdentityPath,
	type Identity,
} from "./identity.ts";
import {
	claimLease,
	leasedByOthers,
	releaseLease,
	releaseOwnLeases,
} from "./lease.ts";
import {
	advanceDetail,
	maskKey,
	notifyAdvance,
	notifyExhausted,
	notifyOAuthUnsupported,
	notifyOverloaded,
	notifyRotation,
	rotationIsNotifiable,
} from "./notification.ts";
import {
	clearOverlay,
	credentialStore,
	hasStoredOAuthLogin,
	inspectStoredCredential,
	installCredential,
	isOAuthCredential,
	readCredential,
	readStoredCredentialSnapshot,
	type CredentialStoreApi,
	type StoredCredential,
	type StoredCredentialFileSnapshot,
	type StoredLoginCredential,
} from "./oauth.ts";
import {
	EXHAUSTION_CAP_MS,
	enforcementBucket,
	isBucketSpent,
	cacheVerdict,
	endpointConcurrency,
	endpointTtl,
	exhaustionDeadline,
	formatQuotaFooter,
	interpolate,
	isSnapshotFresh,
	mergeSnapshots,
	quotaHasSource,
	readSnapshotFromHeaders,
	sanitizeErrorText,
} from "./quota.ts";
import {
	classifyBench,
	initAccountStates,
	initKeyStates,
	isAvailable,
	isStaleSpentBalance,
	markBad,
	markOk,
	markOverloaded,
	pickNextKey,
	pickStrategyNext,
	recordUse,
} from "./rotation.ts";
import {
	clearAllActive,
	clearExhausted,
	loadState,
	markExhausted,
	renameStateEntry,
	saveActive,
	keyFingerprint,
} from "./state.ts";
import type { QuotaCacheIdentity, QuotaCacheRecord } from "./quota-cache.ts";
import type { QuotaProbes } from "./quota-probe.ts";
import type {
	AccountEntry,
	ApiKey,
	ExhaustedRecord,
	KeyGateConfig,
	KeyGateState,
	KeyState,
	NotificationLevel,
	OAuthCredential,
	PoolKind,
	ProviderConfig,
	QuotaConfig,
	QuotaSnapshot,
	RotationEvent,
	RotationReason,
	RotationStrategy,
	RotationTriggerReason,
	TriggerPolicy,
} from "./types.ts";
import {
	STORED_LOGIN_ALIASES,
	STORED_LOGIN_NAME,
	STORED_LOGIN_SHORT,
	TRIGGER_KEYS,
	isRecord,
	type TriggerKey,
} from "./types.ts";

const TRACE_PATH = process.env["PI_KEYGATE_TRACE"] || undefined;
const VIRTUAL_MODEL_API = "pi-virtual";
const QUOTA_STATUS_KEY = "keygate-quota";
const COMMAND_DESCRIPTION =
	"manage credential pools — /keygate status, account, add, import, enable, remove, strategy, triggers, quota, notifications, reset, reload";

function trace(message: string): void {
	if (!TRACE_PATH) return;
	try {
		const safe = sanitizeErrorText(message);
		appendFileSync(TRACE_PATH, `${new Date().toISOString()} ${safe}\n`, "utf8");
	} catch {
		// tracing must never break a request
	}
}

function notify(
	ui: ExtensionUIContext | undefined,
	message: string,
	kind: "info" | "warning" | "error" = "warning",
): void {
	const safeMessage = sanitizeErrorText(message);
	trace(`notify ${kind} ${safeMessage.split("\n")[0] ?? safeMessage}`);
	if (!ui) return;
	try {
		ui.notify(safeMessage, kind);
	} catch {
		// No UI available (print mode, headless).
	}
}

/** Remove JSON object literals from a config warning (invalid nested values may hold secrets). */
function redactJsonObjects(text: string): string {
	let out = "";
	let index = 0;
	while (index < text.length) {
		const start = text.indexOf("{", index);
		if (start < 0) {
			out += text.slice(index);
			break;
		}
		out += text.slice(index, start);
		let depth = 0;
		let inString = false;
		let escaped = false;
		let end = -1;
		for (let cursor = start; cursor < text.length; cursor++) {
			const char = text[cursor]!;
			if (inString) {
				if (escaped) escaped = false;
				else if (char === "\\") escaped = true;
				else if (char === '"') inString = false;
				continue;
			}
			if (char === '"') {
				inString = true;
				continue;
			}
			if (char === "{") depth += 1;
			else if (char === "}") {
				depth -= 1;
				if (depth === 0) {
					end = cursor;
					break;
				}
			}
		}
		if (end < 0) {
			out += text.slice(start);
			break;
		}
		out += "[redacted]";
		index = end + 1;
	}
	return out;
}

/** Config warnings can quote malformed raw values; never let one reach a notice or trace. */
function sanitizeConfigWarning(warning: string): string {
	let safe = sanitizeErrorText(redactJsonObjects(String(warning)));
	safe = safe.replace(
		/(["'])(?:authorization|proxy-authorization|x-api-key|api[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|cookie|authprefix|authheader)\1\s*:\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi,
		(_match, quote = "") => `${quote}[redacted]`,
	);
	safe = safe.replace(/\b(?:contains|is|equals)\s+"(?:\\.|[^"\\])*"/gi, (match) => {
		const quoteAt = match.indexOf('"');
		return `${match.slice(0, quoteAt)}"[redacted]"`;
	});
	return safe;
}

/** Configuration identity of learned quota readings; a reload only carries them when unchanged. */
function quotaConfigKey(quota: QuotaConfig | undefined): string {
	return quota === undefined ? "" : JSON.stringify(quota);
}

/** Merge a shared quota reading without letting a narrow newer header snapshot hide older endpoint buckets. */
function mergeSharedQuota(
	previous: QuotaSnapshot | undefined,
	shared: QuotaSnapshot,
): { snapshot: QuotaSnapshot; changed: boolean } {
	if (!previous) return { snapshot: shared, changed: true };
	const merged = new Map<string, QuotaSnapshot["buckets"][number]>();
	for (const bucket of previous.buckets) merged.set(bucket.id, bucket);
	let changed = false;
	for (const bucket of shared.buckets) {
		const existing = merged.get(bucket.id);
		if (!existing) {
			merged.set(bucket.id, bucket);
			changed = true;
			continue;
		}
		const existingAt = existing.observedAt ?? previous.fetchedAt;
		const candidateAt = bucket.observedAt ?? shared.fetchedAt;
		if (candidateAt > existingAt) {
			merged.set(bucket.id, bucket);
			changed = true;
		}
	}
	const sharedNewer = shared.fetchedAt > previous.fetchedAt;
	if (!changed && !sharedNewer) return { snapshot: previous, changed: false };
	const newer = sharedNewer ? shared : previous;
	const older = sharedNewer ? previous : shared;
	const ordered: QuotaSnapshot["buckets"] = [];
	const seen = new Set<string>();
	for (const bucket of newer.buckets) {
		const current = merged.get(bucket.id);
		if (current && !seen.has(current.id)) {
			ordered.push(current);
			seen.add(current.id);
		}
	}
	for (const bucket of previous.buckets) {
		const current = merged.get(bucket.id);
		if (current && !seen.has(current.id)) {
			ordered.push(current);
			seen.add(current.id);
		}
	}
	for (const bucket of merged.values()) {
		if (!seen.has(bucket.id)) {
			ordered.push(bucket);
			seen.add(bucket.id);
		}
	}
	const primary = (sharedNewer ? shared : previous).primary ?? older.primary;
	return {
		snapshot: {
			buckets: ordered,
			...(primary !== undefined ? { primary } : {}),
			source: (sharedNewer ? shared : previous).source,
			fetchedAt: Math.max(previous.fetchedAt, shared.fetchedAt),
		},
		changed: changed || sharedNewer,
	};
}

/** Explicit identityPath wins; automatic detection is only the fallback. */
function resolveIdentity(credential: OAuthCredential, identityPath?: string): Identity | undefined {
	if (identityPath) {
		const configured = resolveUserPath(credential, identityPath);
		if (configured) return configured;
	}
	return detectIdentity(credential);
}

export interface CompiledRotationTrigger {
	reason: RotationTriggerReason;
	pattern: RegExp;
}

/** The pooled credential pi is actually using for a provider, as last verified by keygate. */
export interface InstalledCredential {
	/** Entry name of the pooled credential in effect. */
	name: string;
	/** Non-secret fingerprint of that credential (API-key pools); a replaced key never matches it. */
	fingerprint?: string;
	/** True when keygate itself put it there and has seen no replacement since. */
	owned: boolean;
}

/** Which credential one request went out with. */
export interface RequestIdentity {
	/** Entry name, or undefined when the request carried no pooled credential. */
	name: string | undefined;
	fingerprint: string | undefined;
	/** The runtime generation the request started in; another one means a credential changed meanwhile. */
	generation: number;
	/** The pool kind that served the request; another kind is not the same credential. */
	poolKind?: PoolKind;
}

export interface ProviderRuntime {
	providerId: string;
	configName: string;
	kind: PoolKind;
	triggers: TriggerPolicy;
	rotationTriggers: CompiledRotationTrigger[];
	leases: boolean;
	strategy: RotationStrategy;
	quota?: QuotaConfig;
	/** Cached configuration identity of `quota`, set once when the runtime is built. */
	quotaKey: string;
	quotaFooter: boolean;
	quotaError?: string;
	keys: KeyState[];
	/** pi's own stored `/login` API key, when it is a source for this pool. Never one of `keys`. */
	storedLogin?: KeyState;
	/** True when pi's stored credential for this provider is an OAuth login (takeover guard). */
	storedOAuth?: boolean;
	/** The entry keygate last selected: rotation anchor and resume point. -1 when none was. */
	selectedIndex: number;
	/** The pooled credential in effect right now, or undefined when none is. */
	installed: InstalledCredential | undefined;
	resumeIndex: number;
	identityPath?: string | undefined;
	pinned: boolean;
	pendingContinue: boolean;
	continuations: number;
	claimedName: string | undefined;
	/** Read-only view of `selectedIndex`. */
	readonly currentIndex: number;
	/** Read-only view of "a credential keygate itself installed is in effect". */
	readonly injecting: boolean;
	/** Read-only view of the entries that have requests in flight. */
	readonly busy: number[];
}
export interface DiscoveredProviderInfo {
	providerId: string;
	poolName?: string;
	hasPool: boolean;
	poolKind?: PoolKind;
	authKind: "api_key" | "oauth" | "dual" | "none";
	loggedIn: boolean;
	liveCount: number;
	exhaustedCount: number;
	rateLimitedCount?: number;
	cooldownCount?: number;
	activeName?: string;
	/** Which source is in effect: pi's stored `/login` key or a pool entry. */
	activeSource?: "login" | "pool";
	/** Masked key (`••••last4`) of the entry in effect; absent for OAuth accounts. */
	activeMasked?: string;
}

export interface ActionResult {
	ok: boolean;
	error?: string;
}

export interface PinEntryResult extends ActionResult {
	entryName?: string;
	previousName?: string;
	alreadyUsing?: boolean;
	kind?: PoolKind;
}

export interface EnableExhaustedResult extends ActionResult {
	cleared: number;
}

export interface SetStrategyResult extends ActionResult {
	previous?: RotationStrategy;
	effective?: RotationStrategy;
	warnings?: string[];
	updated?: number;
}

export interface SetTriggerResult extends ActionResult {
	updated?: number;
}

export interface SetNotificationsResult extends ActionResult {
	updated?: number;
}

export interface SetGlobalSettingResult extends ActionResult {
	updated?: number;
}

export interface AddEntriesResult extends ActionResult {
	added: number;
	skipped?: Array<{ name: string; reason: "name" | "value" }>;
}

export type CaptureOAuthResult =
	| {
			ok: true;
			action: "added" | "updated" | "unchanged";
			name: string;
			updated: number;
			adjusted?: boolean;
	  }
	| { ok: false; error: string };

export interface RemoveEntryResult extends ActionResult {
	name?: string;
	updated?: number;
}

export interface RenameEntryResult extends ActionResult {
	name?: string;
	previousName?: string;
	updated?: number;
}

export interface MoveEntryResult extends ActionResult {
	name?: string;
	index?: number;
	updated?: number;
}

export interface ResetResult extends ActionResult {
	providers: number;
}

export interface KeyGateController {
	prepare(ctx: ExtensionContext): Promise<void>;
	getConfig(): KeyGateConfig | undefined;
	getState(): KeyGateState;
	getRuntimes(): ReadonlyMap<string, ProviderRuntime>;
	isPaused(): boolean;
	findPool(ctx: ExtensionContext, provider: string): { providerId: string; pool: ProviderConfig } | undefined;
	reloadAll(ctx: ExtensionContext, opts?: { resume?: boolean }): Promise<void>;
	resetAll(ctx: ExtensionContext): Promise<ResetResult>;
	pinEntry(ctx: ExtensionContext, provider: string, label: string): Promise<PinEntryResult>;
	enableExhausted(ctx: ExtensionContext, provider: string, name?: string): Promise<EnableExhaustedResult>;
	setStrategy(ctx: ExtensionContext, provider: string, strategy: string): Promise<SetStrategyResult>;
	setTrigger(
		ctx: ExtensionContext,
		provider: string | "global",
		key: keyof TriggerPolicy,
		value: boolean | undefined,
	): Promise<SetTriggerResult>;
	setNotifications(ctx: ExtensionContext, level: NotificationLevel): Promise<SetNotificationsResult>;
	setGlobalSetting(ctx: ExtensionContext, patch: Record<string, unknown>): Promise<SetGlobalSettingResult>;
	setProviderSetting(
		ctx: ExtensionContext,
		provider: string,
		patch: Record<string, unknown>,
	): Promise<SetGlobalSettingResult>;
	addKeysBulk(
		ctx: ExtensionContext,
		provider: string,
		keys: ReadonlyArray<ApiKey>,
	): Promise<AddEntriesResult>;
	captureOAuthAccount(
		ctx: ExtensionContext,
		provider: string,
		name?: string,
	): Promise<CaptureOAuthResult>;
	removeEntry(ctx: ExtensionContext, provider: string, name: string): Promise<RemoveEntryResult>;
	renameEntry(
		ctx: ExtensionContext,
		provider: string,
		oldName: string,
		newName: string,
	): Promise<RenameEntryResult>;
	moveEntry(
		ctx: ExtensionContext,
		provider: string,
		name: string,
		toIndex: number,
	): Promise<MoveEntryResult>;
	refreshQuota(ctx: ExtensionContext, opts?: { force?: boolean; all?: boolean; provider?: string }): Promise<void>;
	seedQuotaFromCache(): Promise<boolean>;
	quotaErrorFor(providerId: string, entryName: string): string | undefined;
	discoverProviders(ctx: ExtensionContext): DiscoveredProviderInfo[];
	listAllRegisteredProviders(ctx: ExtensionContext): string[];
}

/** True when two credentials carry the same secrets and expiry (never logged). */
export function sameCredential(
	a: KeyState["credential"],
	b: KeyState["credential"],
): boolean {
	if (!a || !b) return a === b;
	return a.access === b.access && a.refresh === b.refresh && a.expires === b.expires;
}

interface RuntimeCredentialApi {
	setRuntimeApiKey(providerId: string, apiKey: string): Promise<void>;
	removeRuntimeApiKey(providerId: string): Promise<void>;
}

function runtimeCredentials(
	registry: ExtensionContext["modelRegistry"],
): RuntimeCredentialApi | undefined {
	const candidate = (registry as unknown as { runtime?: Partial<RuntimeCredentialApi> }).runtime;
	if (
		!candidate ||
		typeof candidate.setRuntimeApiKey !== "function" ||
		typeof candidate.removeRuntimeApiKey !== "function"
	) {
		return undefined;
	}
	return candidate as RuntimeCredentialApi;
}

/** Resolve a provider id against Pi's registry, using the O(1) getProvider fast path first. */
export function resolveProviderId(
	registry: Pick<ExtensionContext["modelRegistry"], "getProvider" | "getRegisteredProviderIds" | "getAll">,
	displayName: string,
): string {
	if (!displayName || !registry) return displayName;
	const getProvider = (registry as { getProvider?: (id: string) => unknown }).getProvider;
	if (typeof getProvider === "function" && getProvider.call(registry, displayName)) return displayName;
	const registered =
		typeof registry.getRegisteredProviderIds === "function"
			? registry.getRegisteredProviderIds()
			: [];
	if (registered.includes(displayName)) return displayName;
	const lower = displayName.toLowerCase();
	for (const id of registered) {
		if (id.toLowerCase() === lower) return id;
	}
	const known = new Set<string>();
	if (typeof registry.getAll === "function") {
		for (const model of registry.getAll()) {
			if (model?.provider) known.add(model.provider);
		}
	}
	if (known.has(displayName)) return displayName;
	for (const id of known) {
		if (id.toLowerCase() === lower) return id;
	}
	return displayName;
}

/** All provider ids Pi knows about (pools + every registered provider for + Add provider). */
export function listAllRegisteredProviders(ctx: ExtensionContext): string[] {
	const registry = ctx.modelRegistry;
	const ids = new Set<string>();
	try {
		const registered =
			typeof registry.getRegisteredProviderIds === "function"
				? registry.getRegisteredProviderIds()
				: [];
		for (const id of registered) if (typeof id === "string" && id) ids.add(id);
	} catch {
		// Ignore an unavailable registry snapshot.
	}
	try {
		const models = typeof registry.getAll === "function" ? registry.getAll() : [];
		for (const model of models) {
			if (typeof model?.provider === "string" && model.provider) ids.add(model.provider);
		}
	} catch {
		// Ignore an unavailable model catalog.
	}
	return [...ids].sort();
}

function messageProviderId(msg: { provider?: string }): string | undefined {
	return typeof msg.provider === "string" && msg.provider.length > 0 ? msg.provider : undefined;
}

function activeProviderId(ctx: ExtensionContext): string | undefined {
	const provider = ctx.model?.provider;
	return provider && provider.length > 0 ? provider : undefined;
}

/** Match exact name, then unique case-insensitive name, then 1-based ordinal. */
function matchEntryStrict<T extends { name: string }>(
	entries: readonly T[],
	label: string,
): { entry?: T; ambiguous: boolean; names: string[] } {
	const exact = entries.find((entry) => entry.name === label);
	if (exact) return { entry: exact, ambiguous: false, names: [] };
	const lower = label.toLowerCase();
	const insensitive = entries.filter((entry) => entry.name.toLowerCase() === lower);
	if (insensitive.length === 1) return { entry: insensitive[0], ambiguous: false, names: [] };
	if (insensitive.length > 1) {
		return { entry: undefined, ambiguous: true, names: insensitive.map((entry) => entry.name) };
	}
	if (/^\d+$/.test(label)) {
		const ordinal = Number(label) - 1;
		if (ordinal >= 0 && ordinal < entries.length) {
			const entry = entries[ordinal];
			if (entry) return { entry, ambiguous: false, names: [] };
		}
	}
	return { entry: undefined, ambiguous: false, names: [] };
}

function findTrailingErrorTargetIds(context: AgentBeforeSettleEvent["context"]): string[] {
	const entries = context?.contextEntries ?? [];
	let targetIndex = -1;
	for (let i = entries.length - 1; i >= 0; i--) {
		const projected = entries[i];
		if (!projected) continue;
		const source = projected.sourceEntry;
		if (source.type === "message") {
			if (source.message.role === "system") continue;
			if (source.message.role === "assistant" && source.message.stopReason === "error") {
				if (!Array.isArray(projected.messages) || projected.messages.length > 0) {
					targetIndex = i;
				}
			}
			break;
		}
		if (
			(source.type === "custom_message" ||
				source.type === "branch_summary" ||
				source.type === "compaction") &&
			(projected.messages?.length ?? 0) > 0
		) {
			break;
		}
	}
	if (targetIndex < 0) return [];
	const target = entries[targetIndex];
	if (!target) return [];
	const source = target.sourceEntry;
	if (source.type !== "message" || source.message.role !== "assistant") return [];
	const ids = [source.id];
	const toolCallIds = new Set<string>();
	if (Array.isArray(source.message.content)) {
		for (const block of source.message.content) {
			if (
				block &&
				typeof block === "object" &&
				(block as { type?: unknown }).type === "toolCall" &&
				typeof (block as { id?: unknown }).id === "string"
			) {
				toolCallIds.add((block as { id: string }).id);
			}
		}
	}
	for (let i = targetIndex + 1; i < entries.length; i++) {
		const projected = entries[i];
		const nextSource = projected?.sourceEntry;
		if (!nextSource || nextSource.type !== "message") continue;
		if (nextSource.message.role !== "toolResult") continue;
		if (toolCallIds.has(nextSource.message.toolCallId)) ids.push(nextSource.id);
	}
	return ids;
}

function canContinueAfterOmit(
	context: AgentBeforeSettleEvent["context"],
	targetIds: readonly string[],
): boolean {
	if (!Array.isArray(context?.contextEntries)) return true;
	const omitted = new Set(targetIds);
	let hasNonSystem = false;
	let lastRole: string | undefined;
	for (const projected of context.contextEntries) {
		if (!projected) continue;
		const source = projected.sourceEntry;
		if (source.type === "message" && source.message.role === "system") continue;
		if (omitted.has(source.id)) continue;
		const messages = Array.isArray(projected.messages) ? projected.messages : [];
		for (const message of messages) {
			if (!message || message.role === "system") continue;
			hasNonSystem = true;
			lastRole = message.role;
		}
	}
	return hasNonSystem && lastRole !== "assistant";
}

function buildContinuationProposal(
	event: AgentBeforeSettleEvent,
): { entries: SessionBoundaryDraft[]; continue: true } | undefined {
	const baseEntries: SessionBoundaryDraft[] = Array.isArray(event.entries) ? [...event.entries] : [];
	const targetIds = findTrailingErrorTargetIds(event.context);
	const edits: SessionBoundaryDraft[] = targetIds.map((id) => ({
		type: "context_edit",
		targetId: id,
		replacement: null,
	}));
	if (targetIds.length > 0 && canContinueAfterOmit(event.context, targetIds)) {
		return { entries: [...baseEntries, ...edits], continue: true };
	}
	if (targetIds.length === 0 && event.context?.canContinue) {
		return { entries: baseEntries, continue: true };
	}
	return undefined;
}

export function createKeyGateController(pi: ExtensionAPI): KeyGateController {
	let config: KeyGateConfig | undefined;
	const runtimes = new Map<string, ProviderRuntime>();
	const injected = new Set<string>();
	/** Per provider: bumped by every change to what is installed, so stale work can tell it is stale. */
	const generations = new Map<string, number>();
	/** Per provider: the credential each request still in flight went out with (FIFO). */
	const inFlight = new Map<string, RequestIdentity[]>();
	/** Per provider: the credential that served the latest answered response, until message_end consumes it. */
	const lastServed = new Map<string, RequestIdentity>();
	/** Per provider: overlapping requests cannot be attributed safely without request IDs. */
	const ambiguousRequests = new Set<string>();
	let probes: QuotaProbes | undefined;
	let probesLoading: Promise<QuotaProbes> | undefined;
	let quotaCache: ReturnType<typeof loadQuotaCache> | undefined;
	let uiCtx: ExtensionUIContext | undefined;
	let lastQuotaFooterText: string | undefined;
	const servedByModel = new Map<string, string | null>();
	const skipReported = new Set<string>();
	const permanentSkip = new Set<string>();
	const identityPathReported = new Set<string>();
	const driftUnknownReported = new Set<string>();
	const conflictReported = new Set<string>();
	let activationNotified = false;
	let credentialApi: RuntimeCredentialApi | undefined;
	let credentialRegistry: ExtensionContext["modelRegistry"] | undefined;
	let credentialApiChecked = false;
	let storeApi: CredentialStoreApi | undefined;
	let storeApiChecked = false;
	let lastErrorNotified = false;
	let warningsReported = false;
	let stateWarningReported = false;
	let statePersistErrorNotified = false;
	let persistNotifyErrorNotified = false;
	let paused = false;
	/** Bumped by reset/reload/shutdown so an async install cannot complete after them. */
	let lifecycleEpoch = 0;
	let installCounter = 0;
	const installTokens = new Map<string, number>();
	let state: KeyGateState = { version: 1, providers: {} };
	let stateLoadedFresh = false;
	// A failed write leaves a real local bench, not an external re-enable.
	const unsavedExhaustion = new WeakSet<ExhaustedRecord>();
	/** Per provider: a failure that did not spend pi's `/login` key benches it for this session only. */
	const loginBench = new Map<string, ExhaustedRecord>();
	/** Per entry: SHA-256 fingerprint of its key value, invalidated when the value changes. */
	const fingerprintCache = new WeakMap<KeyState, { value: string; fingerprint: string }>();
	/** Per OAuth credential: SHA-256 fingerprint of (refresh, access, expires), invalidated on change. */
	const oauthFingerprintCache = new WeakMap<
		OAuthCredential,
		{ refresh: string; access: string; expires: number; fingerprint: string }
	>();

	function cachedKeyFingerprint(entry: KeyState): string {
		const cached = fingerprintCache.get(entry);
		if (cached && cached.value === entry.value) return cached.fingerprint;
		const fingerprint = keyFingerprint(entry.value);
		fingerprintCache.set(entry, { value: entry.value, fingerprint });
		return fingerprint;
	}

	function cachedOAuthFingerprint(credential: OAuthCredential): string {
		const cached = oauthFingerprintCache.get(credential);
		if (
			cached &&
			cached.refresh === credential.refresh &&
			cached.access === credential.access &&
			cached.expires === credential.expires
		) {
			return cached.fingerprint;
		}
		const fingerprint = keyFingerprint(`${credential.refresh}::${credential.access}::${credential.expires}`);
		oauthFingerprintCache.set(credential, {
			refresh: credential.refresh,
			access: credential.access,
			expires: credential.expires,
			fingerprint,
		});
		return fingerprint;
	}

	function selectedModelKey(ctx: ExtensionContext): string {
		return `${ctx.model?.provider ?? ""}/${ctx.model?.id ?? ""}`;
	}

	function recordServedProvider(modelKey: string, providerId: string): void {
		const previous = servedByModel.get(modelKey);
		if (previous === undefined) servedByModel.set(modelKey, providerId);
		else if (previous !== providerId) servedByModel.set(modelKey, null);
	}

	function servingProviderId(ctx: ExtensionContext): string | undefined {
		const direct = activeProviderId(ctx);
		if (direct && runtimes.has(direct)) return direct;
		const physical = servedByModel.get(selectedModelKey(ctx));
		if (physical && runtimes.has(physical)) return physical;
		return direct;
	}

	function responseProviderId(ctx: ExtensionContext): string | undefined {
		if (ctx.model?.api === VIRTUAL_MODEL_API) return undefined;
		return activeProviderId(ctx);
	}

	function cleanupMemoryProvider(providerId: string): void {
		const provider = state.providers[providerId];
		if (provider && provider.active === undefined && provider.exhausted === undefined) {
			delete state.providers[providerId];
		}
	}

	function rememberActive(providerId: string, name: string | undefined): void {
		if (name === undefined) {
			const provider = state.providers[providerId];
			if (provider) {
				delete provider.active;
				cleanupMemoryProvider(providerId);
			}
			return;
		}
		const provider = state.providers[providerId] ?? {};
		provider.active = name;
		state.providers[providerId] = provider;
	}

	function persistExhaustion(providerId: string, entryName: string, record: ExhaustedRecord): void {
		const result = markExhausted(providerId, entryName, record);
		if (!result.ok) {
			unsavedExhaustion.add(record);
			notifyStateError(result.error);
		}
		const provider = state.providers[providerId] ?? {};
		provider.exhausted = {
			...(provider.exhausted ?? {}),
			[entryName]: record,
		};
		state.providers[providerId] = provider;
	}

	function rememberClearedExhausted(providerId: string, entryName?: string): void {
		const provider = state.providers[providerId];
		if (!provider?.exhausted) return;
		if (entryName === undefined) delete provider.exhausted;
		else {
			delete provider.exhausted[entryName];
			if (Object.keys(provider.exhausted).length === 0) delete provider.exhausted;
		}
		cleanupMemoryProvider(providerId);
	}

	function notifyStateError(error: string): void {
		trace(`state persist error ${error}`);
		if (statePersistErrorNotified) return;
		statePersistErrorNotified = true;
		notify(
			uiCtx,
			`🔑 keygate: could not save runtime state — ${error}. Routing continues in memory; the state file was not overwritten.`,
			"warning",
		);
	}

	function applyExhaustion(entry: KeyState, record: ExhaustedRecord | undefined): void {
		if (record) {
			entry.exhausted = record;
		} else if (entry.exhausted) {
			delete entry.exhausted;
			// Only clear the cooldown that came with our own persistent failure.
			if (entry.lastStatus === "exhausted") {
				entry.lastStatus = "untried";
				entry.cooldownUntil = 0;
				entry.failures = 0;
			}
		}
	}

	function applyPoolExhaustion(rt: ProviderRuntime, initial: boolean): void {
		const records = state.providers[rt.providerId]?.exhausted;
		for (const key of rt.keys) {
			let record = records?.[key.name];
			if (record && (record.pool ?? "keys") !== rt.kind) record = undefined;
			if (rt.kind === "keys" && record?.fingerprint && record.fingerprint !== cachedKeyFingerprint(key)) {
				// Only a fresh config load can infer replacement. An older window must not
				// erase another window's record for a newly configured credential.
				if (initial) {
					const result = clearExhausted(rt.providerId, key.name);
					if (!result.ok) notifyStateError(result.error);
					rememberClearedExhausted(rt.providerId, key.name);
					trace(`cleared exhausted ${rt.providerId} ${key.name} (key replaced; fingerprint mismatch)`);
				}
				record = undefined;
			}
			applyExhaustion(key, record);
		}
	}

	/** Import shared benches, never another process's selection, leases or transient state. */
	function syncExhaustion(): void {
		stateLoadedFresh = false;
		const loaded = loadState();
		if (loaded.warning) {
			if (!stateWarningReported) {
				stateWarningReported = true;
				notify(uiCtx, `🔑 keygate: ${loaded.warning}`, "warning");
			}
			return;
		}
		const disk = loaded.state.providers;
		for (const id of new Set([...Object.keys(state.providers), ...Object.keys(disk)])) {
			const local = state.providers[id] ?? {};
			const records: Record<string, ExhaustedRecord> = disk[id]?.exhausted ?? Object.create(null);
			for (const [name, record] of Object.entries(local.exhausted ?? {})) {
				if (unsavedExhaustion.has(record) && !records[name]) records[name] = record;
			}
			if (Object.keys(records).length) {
				local.exhausted = records;
				state.providers[id] = local;
			} else {
				rememberClearedExhausted(id);
			}
		}
		for (const rt of runtimes.values()) {
			applyPoolExhaustion(rt, false);
			const login = rt.storedLogin;
			if (!login) continue;
			const record = state.providers[rt.providerId]?.exhausted?.[STORED_LOGIN_NAME];
			const fingerprint = cachedKeyFingerprint(login);
			const session = loginBench.get(rt.providerId);
			const persistent = record?.pool === "login" && (!record.fingerprint || record.fingerprint === fingerprint);
			applyExhaustion(login, persistent ? record : session?.fingerprint === fingerprint ? session : undefined);
		}
	}

	function ensureRuntime(providerId: string, providerCfg: ProviderConfig): ProviderRuntime {
		const existing = runtimes.get(providerId);
		if (existing) return existing;
		const compiledTriggers: CompiledRotationTrigger[] = [];
		for (const [reason, patterns] of Object.entries(providerCfg.rotationTriggers ?? {})) {
			for (const pattern of patterns ?? []) {
				try {
					compiledTriggers.push({
						reason: reason as RotationTriggerReason,
						pattern: new RegExp(pattern, "i"),
					});
				} catch {
					trace(`skip invalid rotationTrigger for ${providerId}`);
				}
			}
		}
		const rt = {
			providerId,
			configName: providerCfg.name,
			kind: providerCfg.kind,
			triggers: resolveTriggers(config?.triggers ?? DEFAULT_TRIGGERS, providerCfg.triggers),
			rotationTriggers: compiledTriggers,
			leases: providerCfg.leases ?? config?.leases ?? true,
			strategy: providerCfg.strategy ?? "failover",
			quota: providerCfg.quota,
			quotaKey: quotaConfigKey(providerCfg.quota),
			quotaFooter: providerCfg.quota?.footer === true,
			keys:
				providerCfg.kind === "oauth"
					? initAccountStates(providerCfg.accounts ?? [])
					: initKeyStates(providerCfg.keys ?? []),
			selectedIndex: -1,
			installed: undefined,
			resumeIndex: 0,
			identityPath: providerCfg.identityPath,
			pinned: false,
			pendingContinue: false,
			continuations: 0,
			claimedName: undefined,
		} as ProviderRuntime;
		// The three legacy views read live state; nothing may write through them.
		Object.defineProperties(rt, {
			currentIndex: { get: () => rt.selectedIndex, enumerable: true },
			injecting: { get: () => rt.installed?.owned === true, enumerable: true },
			busy: {
				get: () =>
					(inFlight.get(providerId) ?? [])
						.map((served) => rt.keys.findIndex((key) => key.name === served.name))
						.filter((index) => index >= 0),
				enumerable: true,
			},
		});
		const providerState = state.providers[providerId];
		applyPoolExhaustion(rt, true);
		if (typeof providerState?.active === "string") {
			const activeIndex = rt.keys.findIndex((key) => key.name === providerState.active);
			if (activeIndex >= 0) rt.resumeIndex = activeIndex;
		}
		runtimes.set(providerId, rt);
		return rt;
	}

	function generationOf(providerId: string): number {
		return generations.get(providerId) ?? 0;
	}

	function bumpGeneration(providerId: string): void {
		generations.set(providerId, generationOf(providerId) + 1);
	}

	/** Non-secret fingerprint of an entry's credential; only API keys have a stable one (tokens rotate). */
	function entryFingerprint(rt: ProviderRuntime, entry: KeyState): string | undefined {
		return rt.kind === "keys" ? cachedKeyFingerprint(entry) : undefined;
	}

	/** Fingerprint of what actually served a request; OAuth tokens rotate, so seal both secrets. */
	function requestFingerprint(rt: ProviderRuntime, entry: KeyState): string | undefined {
		if (rt.kind === "keys") return cachedKeyFingerprint(entry);
		const credential = entry.credential;
		if (!credential) return undefined;
		return cachedOAuthFingerprint(credential);
	}

	/** The entry behind a name: pi's `/login` key when it is the one named, else a pool entry. */
	function entryNamed(rt: ProviderRuntime, name: string): KeyState | undefined {
		if (name === STORED_LOGIN_NAME && rt.storedLogin !== undefined) return rt.storedLogin;
		return rt.keys.find((key) => key.name === name);
	}

	/** Record pi's own `/login` key as the credential in effect: no overlay, nothing to own. */
	function markLoginInstalled(rt: ProviderRuntime): void {
		const login = rt.storedLogin;
		if (!login) return;
		rt.installed = { name: STORED_LOGIN_NAME, fingerprint: cachedKeyFingerprint(login), owned: false };
		bumpGeneration(rt.providerId);
	}

	/** `/keygate enable` accepts any of the virtual entry's names for pi's `/login` key. */
	function isStoredLoginLabel(label: string): boolean {
		const wanted = String(label ?? "").trim().toLowerCase();
		return STORED_LOGIN_ALIASES.some((alias) => alias.toLowerCase() === wanted);
	}

	/** pi's `/login` key is a source only when it is a real key, not the anonymous placeholder. */
	function usableLoginKey(value: string): boolean {
		return value !== "" && value !== "-";
	}

	/** True when pi's `/login` key exists, is not benched, and can serve right now. */
	function loginCanServe(rt: ProviderRuntime, now: number): boolean {
		const login = rt.storedLogin;
		return login !== undefined && login.exhausted === undefined && isAvailable(login, now);
	}

	/** Sources of this pool that can still serve: pool entries, plus `/login` when it can. */
	function remainingLive(rt: ProviderRuntime, now: number): number {
		const pool = rt.keys.filter((key) => key.exhausted === undefined && isAvailable(key, now)).length;
		return pool + (loginCanServe(rt, now) ? 1 : 0);
	}

	/** Record `index` as the credential in effect. Selection and ownership are tracked apart. */
	function markInstalled(rt: ProviderRuntime, index: number, owned: boolean): void {
		const entry = rt.keys[index];
		if (!entry) return;
		rt.installed = { name: entry.name, fingerprint: entryFingerprint(rt, entry), owned };
		bumpGeneration(rt.providerId);
	}

	/** Record that no pooled credential is in effect any more (the last selection is untouched). */
	function markReleased(rt: ProviderRuntime): void {
		if (rt.installed === undefined) return;
		rt.installed = undefined;
		bumpGeneration(rt.providerId);
	}

	/** The entry in effect, still carrying the credential that was installed. */
	function installedEntry(rt: ProviderRuntime): KeyState | undefined {
		const installed = rt.installed;
		if (!installed) return undefined;
		const entry = entryNamed(rt, installed.name);
		if (!entry) return undefined;
		const fingerprint = entryFingerprint(rt, entry);
		if (installed.fingerprint !== undefined && fingerprint !== installed.fingerprint) return undefined;
		return entry;
	}

	/** The entry a request identity names in the CURRENT runtime, or undefined when it no longer exists. */
	function resolveServed(rt: ProviderRuntime, served: RequestIdentity): KeyState | undefined {
		if (served.name === undefined) return undefined;
		if (served.poolKind !== undefined && served.poolKind !== rt.kind) return undefined;
		const entry = entryNamed(rt, served.name);
		if (!entry) return undefined;
		const fingerprint = served.poolKind === "oauth" ? requestFingerprint(rt, entry) : entryFingerprint(rt, entry);
		if (served.fingerprint !== undefined && fingerprint !== served.fingerprint) {
			return undefined;
		}
		return entry;
	}

	function sameRequestIdentity(a: RequestIdentity, b: RequestIdentity): boolean {
		return a.name === b.name && a.generation === b.generation && a.poolKind === b.poolKind;
	}

	function recordRequest(providerId: string, served: RequestIdentity): void {
		const pending = inFlight.get(providerId);
		// Two unanswered requests overlap. A new request after an answered response is a
		// sequential retry only when it carries the same credential; otherwise the old
		// response's message is still unattributed and guessing would blame the wrong key.
		if (pending?.length) ambiguousRequests.add(providerId);
		const answered = lastServed.get(providerId);
		if (answered !== undefined) {
			if (!pending?.length && !sameRequestIdentity(answered, served)) ambiguousRequests.add(providerId);
			lastServed.delete(providerId);
		}
		if (pending) pending.push(served);
		else inFlight.set(providerId, [served]);
	}

	/** The oldest unanswered request for a provider, which then becomes the one that served the response. */
	function answerRequest(providerId: string): RequestIdentity | undefined {
		const pending = inFlight.get(providerId);
		const served = pending?.shift();
		if (pending && pending.length === 0) inFlight.delete(providerId);
		if (served) lastServed.set(providerId, served);
		return served;
	}

	/**
	 * Which credential the request a `message_end` describes was sent with: the latest
	 * genuinely unanswered request in flight (consumed here), else the response whose
	 * message_end has not consumed it yet. A historical lastServed is never reused for a
	 * newer pre-dispatch failure. Undefined is "no request was observed", not "no credential".
	 */
	function servedRequest(providerId: string): RequestIdentity | undefined {
		const pending = inFlight.get(providerId);
		const latest = pending?.pop();
		if (pending && pending.length === 0) inFlight.delete(providerId);
		if (latest) {
			// Settling an unanswered request supersedes any older answered response.
			lastServed.delete(providerId);
			return latest;
		}
		const answered = lastServed.get(providerId);
		if (answered !== undefined) lastServed.delete(providerId);
		return answered;
	}

	function forgetRequests(): void {
		inFlight.clear();
		lastServed.clear();
		ambiguousRequests.clear();
	}

	/** Capture and release accounts pools whose credential keygate is tracking as installed. */
	async function releaseOwnedAccounts(): Promise<void> {
		for (const [providerId, rt] of [...runtimes]) {
			if (rt.kind === "oauth" && rt.installed !== undefined) await releaseAccount(providerId, rt);
		}
	}

	function credentialsApi(
		registry: ExtensionContext["modelRegistry"],
		ui: ExtensionUIContext | undefined,
	): RuntimeCredentialApi | undefined {
		if (credentialApiChecked) return credentialApi;
		credentialApiChecked = true;
		credentialRegistry = registry;
		credentialApi = runtimeCredentials(registry);
		if (!credentialApi) {
			notify(
				ui,
				"🔑 keygate: this pi build does not expose runtime credential overrides to extensions — keygate is inert and provider auth is untouched.",
				"warning",
			);
		}
		return credentialApi;
	}

	function credentialsStore(
		registry: ExtensionContext["modelRegistry"],
		ui: ExtensionUIContext | undefined,
	): CredentialStoreApi | undefined {
		if (storeApiChecked) return storeApi;
		storeApiChecked = true;
		storeApi = credentialStore(registry);
		if (!storeApi) {
			if (ui) notifyOAuthUnsupported(ui, "its credential store is not reachable through the model registry");
		}
		return storeApi;
	}

	function skipReason(
		registry: ExtensionContext["modelRegistry"],
		providerId: string,
		pool: ProviderConfig,
		getSnapshot?: () => StoredCredentialFileSnapshot,
	): "missing" | "oauth" | "oauth-login" | "oauth-unsupported" | undefined {
		const provider = registry.getProvider(providerId);
		if (!provider) return "missing";
		if (pool.kind === "oauth") {
			return provider.auth?.oauth ? undefined : "oauth-unsupported";
		}
		if (!provider.auth?.apiKey) return "oauth";
		if (
			!shouldAllowKeysOverStoredOAuth(providerId, pool.takeoverOAuth === true) &&
			(getSnapshot ? getSnapshot().kind(providerId) === "oauth" : hasStoredOAuthLogin(providerId))
		) {
			return "oauth-login";
		}
		return undefined;
	}

	function reportSkip(
		providerId: string,
		reason: "missing" | "oauth" | "oauth-login" | "oauth-unsupported",
	): void {
		if (skipReported.has(providerId)) return;
		skipReported.add(providerId);
		const detail =
			reason === "missing"
				? "provider not registered"
				: reason === "oauth"
					? "OAuth/subscription-only, no api-key auth"
					: reason === "oauth-unsupported"
						? "provider has no OAuth auth method"
						: "using a stored OAuth login";
		trace(`skip ${providerId} (${detail})`);
		const text =
			reason === "missing"
				? `🔑 keygate: provider "${providerId}" is not registered — check the name in ${configPath()}.`
				: reason === "oauth"
					? `🔑 keygate: "${providerId}" is OAuth/subscription-only — leaving it on pi's own login.`
					: reason === "oauth-unsupported"
						? `🔑 keygate: "${providerId}" has no OAuth auth method, so an account pool cannot be installed — leaving it alone.`
						: `🔑 keygate: "${providerId}" has a stored OAuth login — keeping it. Set "takeoverOAuth": true on the pool to use pooled keys instead.`;
		notify(uiCtx, text, reason === "missing" ? "warning" : "info");
	}

	/** Whether pi's runtime overlay holds a key for this provider, when the build can say. */
	function overlayPresent(providerId: string): boolean | undefined {
		const credentials = (
			credentialRegistry as
				| { runtime?: { credentials?: { hasRuntimeApiKey?: (id: string) => boolean } } }
				| undefined
		)?.runtime?.credentials;
		try {
			return credentials?.hasRuntimeApiKey?.(providerId);
		} catch {
			return undefined;
		}
	}

	// Pi deletes the override before synchronizing its registry. A rejected promise
	// is not proof that we still own a key; retry only if removal is unconfirmed.
	async function removeKeyOverride(api: RuntimeCredentialApi, providerId: string): Promise<void> {
		try {
			await api.removeRuntimeApiKey(providerId);
		} catch (error) {
			if (overlayPresent(providerId) !== false) throw error;
			trace(`clear ${providerId}: synchronization failed after override removal`);
		}
	}

	/**
	 * Is a runtime overlay for this provider in the way of "pi is on its own `/login` key"?
	 *
	 * The overlay lives in this process only, so anything keygate did not just remove is
	 * either an overlay it could not remove or another extension's — never pi's stored login.
	 */
	function foreignOverlayPresent(ctx: ExtensionContext, providerId: string): boolean {
		if (injected.has(providerId)) return false;
		const present = overlayPresent(providerId);
		if (present !== undefined) return present;
		try {
			const status = ctx.modelRegistry.getProviderAuthStatus(providerId) as { source?: string } | undefined;
			return status?.source === "runtime";
		} catch {
			return false;
		}
	}

	/** True when any runtime overlay is in place: keygate's own injected key or a foreign one. */
	function overlayInTheWay(ctx: ExtensionContext, providerId: string): boolean {
		return injected.has(providerId) || foreignOverlayPresent(ctx, providerId);
	}

	/**
	 * Undo an install that rejected.
	 *
	 * Pi sets the overlay BEFORE it synchronizes, so a rejection can already have switched the
	 * credential. What was in effect goes back (the previous key, or no overlay at all); when
	 * that cannot be done, keygate remembers the overlay so reset and shutdown retry.
	 */
	async function recoverOverlay(
		providerId: string,
		rt: ProviderRuntime | undefined,
	): Promise<{ restored: boolean; stuck: boolean }> {
		if (!credentialApi) return { restored: true, stuck: false };
		if (overlayPresent(providerId) === false) return { restored: true, stuck: false };
		// Only the exact credential that was in effect goes back; a replaced value is not it.
		const previous = rt ? installedEntry(rt) : undefined;
		// pi's own /login key was never installed by keygate: "going back" to it means NO
		// overlay, so its secret is never handed to setRuntimeApiKey.
		// A persistently exhausted key is not restored: doing so would strand routing on it.
		const previousKey =
			previous !== undefined && previous !== rt?.storedLogin && previous.value !== "" && previous.exhausted === undefined
				? previous.value
				: undefined;
		if (previousKey !== undefined) {
			try {
				await credentialApi.setRuntimeApiKey(providerId, previousKey);
				return { restored: true, stuck: false };
			} catch {
				// The previous key did not go back in either; fall through and remove whatever is there.
			}
		}
		try {
			await removeKeyOverride(credentialApi, providerId);
			injected.delete(providerId);
			if (rt) markReleased(rt);
			return { restored: true, stuck: false };
		} catch {
			// pi may still hold a key keygate does not own: track it, and stop claiming anything.
			injected.add(providerId);
			if (rt) {
				rt.installed = undefined;
				bumpGeneration(providerId);
			}
			return { restored: false, stuck: true };
		}
	}

	/** Install one API key as the runtime overlay and record it as the credential in effect. */
	async function applyKey(
		providerId: string,
		rt: ProviderRuntime,
		entry: KeyState,
		ctx: ExtensionContext,
	): Promise<boolean> {
		if (!credentialApi) return false;
		if (paused) return false;
		if (foreignOverlayPresent(ctx, providerId)) {
			trace(`setRuntimeApiKey ${providerId} skipped (a foreign runtime overlay is in effect)`);
			return false;
		}
		const key = entry.value;
		const token = ++installCounter;
		installTokens.set(providerId, token);
		const epoch = lifecycleEpoch;
		try {
			await credentialApi.setRuntimeApiKey(providerId, key);
		} catch (error) {
			if (
				paused ||
				epoch !== lifecycleEpoch ||
				runtimes.get(providerId) !== rt ||
				installTokens.get(providerId) !== token
			) {
				if (installTokens.get(providerId) === token) {
					try {
						await removeKeyOverride(credentialApi, providerId);
					} catch {
						injected.add(providerId);
					}
				}
				trace(`setRuntimeApiKey ${providerId} failed after a reset/reload; discarded`);
				return false;
			}
			const detail = sanitizeErrorText(error, [key]);
			const recovery = await recoverOverlay(providerId, rt);
			const suffix = recovery.stuck
				? "pi had already switched the overlay and it could not be removed; keygate will retry on reset and shutdown"
				: "the credential in effect before the switch was put back";
			trace(`setRuntimeApiKey ${providerId} failed (${detail}); ${suffix}`);
			if (!lastErrorNotified) {
				lastErrorNotified = true;
				notify(ctx.ui, `🔑 keygate: setRuntimeApiKey(${providerId}) failed — ${detail}; ${suffix}`, "error");
			}
			return false;
		}
		const superseded = installTokens.get(providerId) !== token;
		if (paused || epoch !== lifecycleEpoch || runtimes.get(providerId) !== rt || superseded) {
			// An install that resolved after reset/reload (or after a newer switch) must not stick.
			if (!superseded && installTokens.get(providerId) === token) {
				try {
					await removeKeyOverride(credentialApi, providerId);
				} catch {
					injected.add(providerId);
				}
			}
			trace(`setRuntimeApiKey ${providerId} completed after a credential change; discarded`);
			return false;
		}
		injected.add(providerId);
		markInstalled(rt, rt.keys.indexOf(entry), true);
		renderQuotaFooter(ctx);
		return true;
	}

	/** Relinquish the runtime overlay; the last selected entry stays the rotation anchor. */
	async function clearKey(providerId: string, ctx?: ExtensionContext): Promise<boolean> {
		if (credentialApi) {
			try {
				await removeKeyOverride(credentialApi, providerId);
				trace(`clear ${providerId} (override removed)`);
			} catch (error) {
				const runtime = runtimes.get(providerId);
				const secrets: string[] = [];
				if (runtime) {
					for (const key of runtime.keys) if (key.value) secrets.push(key.value);
					if (runtime.storedLogin?.value) secrets.push(runtime.storedLogin.value);
					const installed = installedEntry(runtime);
					if (installed?.value) secrets.push(installed.value);
				}
				const detail =
					secrets.length > 0 ? sanitizeErrorText(error, secrets) : "runtime credential removal failed";
				trace(`clear ${providerId} failed (${detail}); will retry on reset and shutdown`);
				return false;
			}
		}
		injected.delete(providerId);
		const rt = runtimes.get(providerId);
		if (rt) {
			markReleased(rt);
			if (ctx) renderQuotaFooter(ctx);
		}
		return true;
	}

	function leasedIndices(rt: ProviderRuntime): ReadonlySet<number> {
		const leased = new Set<number>(rt.busy);
		if (rt.kind === "keys" && rt.leases) {
			for (const index of leasedByOthers(
				rt.providerId,
				rt.keys.map((key) => key.name),
			)) {
				leased.add(index);
			}
		}
		return leased;
	}

	function takeLease(rt: ProviderRuntime, index: number): boolean {
		if (!rt.leases || rt.kind !== "keys" || index < 0) return true;
		const name = rt.keys[index]?.name;
		if (!name) return false;
		if (rt.claimedName !== undefined && rt.claimedName !== name) {
			releaseLease(rt.providerId, rt.claimedName);
		}
		rt.claimedName = claimLease(rt.providerId, name) ? name : undefined;
		if (rt.claimedName === undefined) {
			trace(`lease ${rt.providerId} entry ${name} (held by another process)`);
			return false;
		}
		return true;
	}

	function releaseCurrentLease(rt: ProviderRuntime): void {
		if (rt.claimedName === undefined) return;
		releaseLease(rt.providerId, rt.claimedName);
		rt.claimedName = undefined;
	}

	function restoreLease(rt: ProviderRuntime, entryName: string | undefined): void {
		if (!rt.leases || rt.kind !== "keys") return;
		releaseCurrentLease(rt);
		if (entryName !== undefined && claimLease(rt.providerId, entryName)) {
			rt.claimedName = entryName;
		}
	}

	/**
	 * Select and lease a keys-pool entry for installation. A lost lease race moves to
	 * another available entry when one exists; only the documented all-leased fallback
	 * may install a contested entry without holding its claim.
	 */
	function claimInstallIndex(
		rt: ProviderRuntime,
		preferredIndex: number,
		now: number,
		precomputedLeased?: ReadonlySet<number>,
	): number | undefined {
		if (rt.kind !== "keys" || !rt.leases) return preferredIndex;
		const preferred = rt.keys[preferredIndex];
		if (!preferred || !isAvailable(preferred, now)) return undefined;
		if (takeLease(rt, preferredIndex)) return preferredIndex;
		const contested = new Set<number>([preferredIndex]);
		const leased = new Set<number>(precomputedLeased ?? leasedIndices(rt));
		let start = (preferredIndex + 1) % rt.keys.length;
		for (let guard = 0; guard <= rt.keys.length; guard++) {
			const alternative = pickNextKey(
				rt.keys,
				start,
				now,
				leased,
				(state) => contested.has(rt.keys.indexOf(state)),
			);
			if (alternative < 0 || contested.has(alternative)) break;
			const entry = rt.keys[alternative];
			if (!entry || !isAvailable(entry, now)) break;
			if (takeLease(rt, alternative)) return alternative;
			contested.add(alternative);
			start = (alternative + 1) % rt.keys.length;
		}
		// Every other available entry is leased/contested: use the preferred one, unclaimed.
		rt.claimedName = undefined;
		trace(`lease ${rt.providerId} entry ${preferred.name} (all available entries leased; using preferred)`);
		return preferredIndex;
	}

	function releaseLeases(): void {
		for (const rt of runtimes.values()) releaseCurrentLease(rt);
	}

	type AccountInstallFailure = "unavailable" | "no-credential" | "failed" | "changed" | "unmatched-newer";

	/**
	 * Install one account into pi's credential store.
	 *
	 * The decision is made inside `modify`, so pi's value at the instant of the write rules.
	 * A newer credential for this same account is kept (the pool copy is the stale one), and
	 * a credential that changed since keygate read it — any login, logout or refresh made in
	 * between — is kept too: keygate never writes over what it did not see.
	 */
	async function applyAccount(
		providerId: string,
		rt: ProviderRuntime,
		entry: KeyState,
		ctx: ExtensionContext,
		opts?: { preObserved?: StoredCredential; preserveUnmatchedNewer?: boolean },
	): Promise<{ ok: true; stored: StoredCredential } | { ok: false; why: AccountInstallFailure }> {
		if (!storeApi) return { ok: false, why: "unavailable" };
		const epoch = lifecycleEpoch;
		const credential = entry.credential;
		if (!credential) {
			trace(`oauth skip ${providerId} ${entry.name} (no credential in pool entry)`);
			return { ok: false, why: "no-credential" };
		}
		const observed = opts?.preObserved ?? (await readCredential(storeApi, providerId));
		if (
			opts?.preserveUnmatchedNewer &&
			observed.kind === "oauth" &&
			isNewer(observed.credential, credential)
		) {
			const attribution = attributeCredential({
				credential: observed.credential,
				states: rt.keys,
				activeName: undefined,
				expectedName: entry.name,
				installedByUs: false,
				identityPath: rt.identityPath,
			});
			if (attribution.kind !== "match") {
				trace(`oauth preserve ${providerId} (unmatched newer live login)`);
				return { ok: false, why: "unmatched-newer" };
			}
		}
		const outcome: {
			verdict: "install" | "newer" | "changed" | "unmatched-newer";
			current?: OAuthCredential;
		} = { verdict: "install" };
		const result = await installCredential(storeApi, providerId, credential, {
			guard: (current) => {
				if (paused || epoch !== lifecycleEpoch || runtimes.get(providerId) !== rt) {
					outcome.verdict = "changed";
					return "keep";
				}
				if (isOAuthCredential(current)) {
					if (isNewer(current, credential)) {
						const attribution = attributeCredential({
							credential: current,
							states: rt.keys,
							activeName: undefined,
							expectedName: entry.name,
							installedByUs: false,
							identityPath: rt.identityPath,
						});
						if (attribution.kind === "match" && rt.keys[attribution.index]?.name === entry.name) {
							outcome.verdict = "newer";
							outcome.current = current;
							return "keep";
						}
						if (opts?.preserveUnmatchedNewer && attribution.kind !== "match") {
							outcome.verdict = "unmatched-newer";
							return "keep";
						}
					}
					if (observed.kind === "oauth" && sameCredential(observed.credential, current)) {
						return "install";
					}
				} else if (
					(current === undefined || current === null) &&
					(observed.kind === "absent" || observed.kind === "error")
				) {
					// Both the earlier read and the value at write time found nothing.
					return "install";
				}
				// Anything else is pi's credential changing between the read and the write —
				// a login, a logout, a switch to a stored key — and it is not keygate's to replace.
				outcome.verdict = "changed";
				return "keep";
			},
		});
		if (!result.ok) {
			trace(`oauth install failed ${providerId} ${entry.name} (${result.error})`);
			if (!lastErrorNotified) {
				lastErrorNotified = true;
				notify(
					ctx.ui,
					`🔑 keygate: cannot write the credential store for ${providerId} — ${result.error}. OAuth pools are inert; API-key pools are unaffected.`,
					"error",
				);
			}
			return { ok: false, why: "failed" };
		}
		if (outcome.verdict === "unmatched-newer") {
			trace(`oauth preserve ${providerId} (unmatched newer live login)`);
			return { ok: false, why: "unmatched-newer" };
		}
		if (outcome.verdict === "changed") {
			trace(`oauth install ${providerId} ${entry.name} aborted (pi's stored credential changed during the switch)`);
			return { ok: false, why: "changed" };
		}
		if (outcome.verdict === "newer") {
			trace(`oauth install ${providerId} ${entry.name} kept pi's newer credential for the same account`);
		}
		if (paused || epoch !== lifecycleEpoch || runtimes.get(providerId) !== rt) {
			trace(`oauth install ${providerId} ${entry.name} completed after a reset/reload; discarded`);
			return { ok: false, why: "changed" };
		}
		markInstalled(rt, rt.keys.indexOf(entry), true);
		renderQuotaFooter(ctx);
		return {
			ok: true,
			stored:
				outcome.verdict === "newer" && outcome.current
					? { kind: "oauth", credential: outcome.current }
					: { kind: "oauth", credential },
		};
	}

	async function ensureOverlayCleared(
		providerId: string,
		ctx: ExtensionContext,
	): Promise<boolean> {
		if (!injected.has(providerId) && overlayPresent(providerId) === false) {
			return true;
		}
		const result = await clearOverlay(
			credentialApi?.removeRuntimeApiKey.bind(credentialApi),
			providerId,
		);
		if (!result.ok) {
			trace(`oauth overlay clear failed ${providerId} (${result.error})`);
			if (!lastErrorNotified) {
				lastErrorNotified = true;
				notify(
					ctx.ui,
					`🔑 keygate: cannot install OAuth credentials for ${providerId} — ${result.error}. OAuth pools are inert for this provider.`,
					"error",
				);
			}
			return false;
		}
		injected.delete(providerId);
		return true;
	}

	function describeStored(stored: StoredCredential): string {
		if (stored.kind === "absent") return "no credential";
		if (stored.kind === "non-oauth") return "a non-OAuth credential";
		if (stored.kind === "error") return `an unreadable credential (${stored.error})`;
		return "an OAuth login";
	}

	/** Capture pi's live credential back into the slot it actually belongs to. */
	async function captureAccount(
		rt: ProviderRuntime,
		entry: KeyState | undefined,
		persist = true,
		known?: StoredCredential,
	): Promise<void> {
		if (!storeApi) return;
		const stored = known ?? (await readCredential(storeApi, rt.providerId));
		if (stored.kind !== "oauth") {
			trace(`oauth capture ${rt.providerId} skipped (pi holds ${describeStored(stored)})`);
			return;
		}
		const live = stored.credential;

		if (rt.identityPath && !identityPathReported.has(rt.providerId)) {
			const path = rt.identityPath;
			const resolves =
				resolveUserPath(live, path) !== undefined ||
				rt.keys.some(
					(key) => key.credential !== undefined && resolveUserPath(key.credential, path) !== undefined,
				);
			if (!resolves) {
				identityPathReported.add(rt.providerId);
				trace(`identityPath unresolved ${rt.providerId} "${path}"`);
				notify(
					uiCtx,
					`🔑 keygate: identityPath "${path}" does not resolve for ${rt.providerId}. Falling back to automatic detection — check the field name and the claim path.`,
					"warning",
				);
			}
		}

		let target: KeyState;
		let via: string;
		const attribution = attributeCredential({
			credential: live,
			states: rt.keys,
			activeName: rt.selectedIndex >= 0 ? rt.keys[rt.selectedIndex]?.name : undefined,
			expectedName: entry?.name,
			installedByUs: rt.installed?.owned === true,
			identityPath: rt.identityPath,
		});
		const picked =
			attribution.kind === "match"
				? rt.keys[attribution.index]
				: attribution.kind === "active-fallback" &&
						entry?.credential !== undefined &&
						sameCredential(entry.credential, live) &&
						rt.keys[attribution.index] === entry
					? rt.keys[attribution.index]
					: undefined;
		if (!picked) {
			const where =
				attribution.kind === "ambiguous"
					? `ambiguous: ${attribution.names.join(", ")} share ${attribution.via}`
					: attribution.kind === "none"
						? attribution.reason
					: attribution.kind === "active-fallback"
						? "the live login does not match any configured account"
						: "no attributable slot";
			trace(`identity skip ${rt.providerId} (${where})`);
			if (attribution.kind === "ambiguous" || attribution.kind === "active-fallback") {
				notify(
					uiCtx,
					`🔑 keygate: not saving a refreshed ${rt.providerId} credential — ${where}. Writing could overwrite the wrong account. Nothing was written; set "identityPath" for this provider to tell them apart.`,
					"warning",
				);
			}
			return;
		}
		target = picked;
		via = attribution.kind === "match" ? attribution.via : "active-fallback";

		const tripwire = checkTripwire({
			target,
			credential: live,
			identityPath: rt.identityPath,
		});
		if (!tripwire.ok) {
			trace(`identity tripwire ${rt.providerId} (${tripwire.reason})`);
			notify(
				uiCtx,
				`🔑 keygate: refused to save a refreshed ${rt.providerId} credential — ${tripwire.reason}. Overwriting would have replaced that account's login. Nothing was written. Run /keygate account ${rt.providerId} <name> to point the pool at what pi holds.`,
				"warning",
			);
			return;
		}

		const previous = target.credential;
		const changed = !previous || !sameCredential(previous, live);
		const moved = Boolean(entry) && entry !== target;
		target.credential = live;
		if (moved) {
			trace(
				`identity ${rt.providerId}: credential belongs to ${target.name}, not ${entry?.name} (${via})`,
			);
		}
		if (persist && changed) persistCredential(rt, target.name, live, previous);
	}

	function persistCredential(
		rt: ProviderRuntime,
		name: string,
		credential: KeyState["credential"],
		expected: KeyState["credential"],
	): void {
		if (!credential) return;
		const key = `${rt.configName}\u0000${name}`;
		const result = writeBackCredentials(new Map([[key, credential]]), {
			expected: new Map([[key, expected]]),
			identityPath: rt.identityPath,
		});
		if ("conflict" in result) {
			trace(`persist refused ${rt.providerId} ${name} (${result.error})`);
			const reportedKey = `${rt.providerId}\u0000${name}`;
			if (!conflictReported.has(reportedKey)) {
				conflictReported.add(reportedKey);
				notify(
					uiCtx,
					`🔑 keygate: refused to write a refreshed ${rt.providerId} credential — ${result.error}. Nothing was written; another session changed that account.`,
					"warning",
				);
			}
			return;
		}
		if ("error" in result) {
			trace(`persist failed ${rt.providerId} ${name} (${result.error})`);
			if (!persistNotifyErrorNotified) {
				persistNotifyErrorNotified = true;
				notify(
					uiCtx,
					`🔑 keygate: could not write refreshed credentials to ${configPath()} — ${result.error}. Refreshes still work this session; the fix is to restore the file's permissions.`,
					"warning",
				);
			}
			return;
		}
		if (result.updated > 0) trace(`persist ${rt.providerId} ${name} (refreshed credential written back)`);
	}

	function setActive(rt: ProviderRuntime, idx: number): void {
		rt.selectedIndex = idx;
		const name = idx >= 0 ? rt.keys[idx]?.name : undefined;
		if (state.providers[rt.providerId]?.active === name) return;
		const result = saveActive(rt.providerId, name);
		if (!result.ok) notifyStateError(result.error);
		rememberActive(rt.providerId, name);
		if (result.ok) trace(`persist active ${rt.providerId} -> ${name ?? "(none)"}`);
	}

	function recordPersistentExhaustion(
		rt: ProviderRuntime,
		key: KeyState,
		reason: string,
		status: number,
		now: number,
	): void {
		const fingerprint = rt.kind === "keys" ? cachedKeyFingerprint(key) : undefined;
		const record: ExhaustedRecord = {
			at: now,
			reason,
			status,
			pool: rt.kind,
			...(fingerprint !== undefined ? { fingerprint } : {}),
		};
		key.exhausted = record;
		key.lastStatus = "exhausted";
		persistExhaustion(rt.providerId, key.name, record);
	}

	/** Bench pi's `/login` key for good: fingerprint only, under the virtual entry, never the key. */
	function recordLoginExhaustion(
		rt: ProviderRuntime,
		login: KeyState,
		reason: string,
		status: number,
		now: number,
	): void {
		const existing = state.providers[rt.providerId]?.exhausted?.[STORED_LOGIN_NAME];
		const fp = cachedKeyFingerprint(login);
		if (existing?.pool === "login" && (!existing.fingerprint || existing.fingerprint === fp)) {
			// Already on record for this key: a repeated failure moves nothing and rewrites no file.
			trace(`login ${rt.providerId} failed again (already benched)`);
			return;
		}
		const record: ExhaustedRecord = {
			at: now,
			reason,
			pool: "login",
			status,
			fingerprint: fp,
		};
		login.exhausted = record;
		login.lastStatus = "exhausted";
		persistExhaustion(rt.providerId, STORED_LOGIN_NAME, record);
		trace(`login ${rt.providerId} exhausted (${reason}); benched under ${STORED_LOGIN_NAME}`);
	}

	/** Bench pi's `/login` key for the rest of the session after a failure that did not spend it. */
	function benchLoginForSession(
		rt: ProviderRuntime,
		login: KeyState,
		reason: string,
		status: number,
		now: number,
	): void {
		const record: ExhaustedRecord = {
			at: now,
			reason: `${reason} (benched for this session)`,
			pool: "login",
			status,
			fingerprint: cachedKeyFingerprint(login),
		};
		login.exhausted = record;
		loginBench.set(rt.providerId, record);
		trace(`login ${rt.providerId} benched for this session (${reason})`);
	}

	/**
	 * Hand an accounts pool back: record what pi holds, and leave pi's credential store alone.
	 *
	 * There is no "session-start credential" to restore — keygate never moved a login aside to
	 * install a pool account. A `/logout`, a stored API key, a newer `/login`, an expired
	 * credential or an unreadable store is the user's own state: each is captured into the
	 * pool when it can be attributed, and none is ever written back over.
	 */
	async function releaseAccount(providerId: string, rt: ProviderRuntime): Promise<void> {
		if (!storeApi) return;
		const stored = await readCredential(storeApi, providerId);
		const previous = installedEntry(rt);
		// Reconcile first: an unmatched external login must not be written into the old slot.
		const drift = await captureDrift(rt, stored);
		if (drift.kind !== "unmatched") {
			await captureAccount(rt, previous ?? installedEntry(rt), true, stored);
		}
		markReleased(rt);
		const detail =
			stored.kind === "oauth"
				? stored.credential.expires > Date.now()
					? "pi's login stays installed"
					: "pi's expired login stays installed"
				: stored.kind === "absent"
					? "pi has no login, and none was restored"
					: stored.kind === "non-oauth"
						? "pi's non-OAuth credential is untouched"
						: "pi's credential could not be read; nothing was written";
		trace(`oauth release ${providerId} (${detail})`);
	}

	function isNewer(
		incoming: KeyState["credential"],
		incumbent: KeyState["credential"],
	): boolean {
		if (!incoming) return false;
		if (!incumbent) return true;
		const a = typeof incoming.expires === "number" ? incoming.expires : 0;
		const b = typeof incumbent.expires === "number" ? incumbent.expires : 0;
		if (a !== b) return a > b;
		// Equal expiry is not newer in either direction, even when refresh tokens differ.
		return false;
	}

	/** What a reconciliation saw in pi's credential store for an accounts pool. */
	type LiveAccount =
		| { kind: "pool"; index: number }
		| { kind: "unmatched" }
		| { kind: "none" };

	/** Make routing describe the account pi is actually using now. */
	function adoptAccount(rt: ProviderRuntime, index: number, poolCopy: boolean): void {
		const name = rt.keys[index]?.name;
		if (name === undefined) return;
		const previous = rt.selectedIndex >= 0 ? rt.keys[rt.selectedIndex]?.name : undefined;
		const pinned = rt.pinned;
		rt.pinned = false;
		rt.pendingContinue = false;
		rt.continuations = 0;
		// Ownership follows proof: only the pool's own stored credential is keygate's to restore.
		markInstalled(rt, index, poolCopy);
		setActive(rt, index);
		trace(
			`oauth adopt ${rt.providerId} -> ${name} (pi holds ${poolCopy ? "the pool's stored credential" : "another login to that account"}; was ${previous ?? "(none)"}${pinned ? ", pin released" : ""})`,
		);
	}

	/**
	 * Reconcile pi's stored credential against the pool before any install overwrites it.
	 *
	 * Routing follows the credential, not the other way round: when pi holds an account other
	 * than the one keygate believes is installed, the current entry, the saved pointer and the
	 * pin all move to the account pi is really using.
	 */
	async function captureDrift(
		rt: ProviderRuntime,
		known?: StoredCredential,
		prepare?: () => Promise<boolean>,
	): Promise<LiveAccount> {
		if (!storeApi || rt.kind !== "oauth") return { kind: "none" };
		const stored = known ?? (await readCredential(storeApi, rt.providerId));
		if (stored.kind !== "oauth") {
			trace(`drift ${rt.providerId} (pi holds ${describeStored(stored)})`);
			// No credential (an explicit /logout) or one that is not an OAuth login: nothing from
			// this pool is in effect. A read error proves nothing, so it leaves the state alone.
			if (stored.kind !== "error") markReleased(rt);
			return { kind: "none" };
		}
		const live = stored.credential;
		const detected = resolveIdentity(live, rt.identityPath);
		const via = detected?.via ?? "no readable identity";
		const attribution = attributeCredential({
			credential: live,
			states: rt.keys,
			activeName: rt.selectedIndex >= 0 ? rt.keys[rt.selectedIndex]?.name : undefined,
			expectedName: undefined,
			installedByUs: false,
			identityPath: rt.identityPath,
		});
		if (attribution.kind === "ambiguous") {
			trace(`drift ambiguous ${rt.providerId} (${attribution.names.join(", ")} share ${attribution.via})`);
			const warnKey = `${rt.providerId}:ambiguous:${attribution.via}`;
			if (!driftUnknownReported.has(warnKey)) {
				driftUnknownReported.add(warnKey);
				notify(
					uiCtx,
					`🔑 keygate: not saving pi's current ${rt.providerId} login — it ambiguously matches more than one pool account (${attribution.names.join(", ")}) via ${attribution.via}. Nothing was written; set "identityPath" to disambiguate.`,
					"warning",
				);
			}
			markReleased(rt);
			return { kind: "unmatched" };
		}
		if (attribution.kind !== "match") {
			trace(`drift unknown ${rt.providerId} (no pool slot matches login via ${via})`);
			const warnKey = `${rt.providerId}:unknown:${via}`;
			if (!driftUnknownReported.has(warnKey)) {
				driftUnknownReported.add(warnKey);
				notify(
					uiCtx,
					`🔑 keygate: pi is signed in for ${rt.providerId} with an identity (${via}) that no pool account matches. The pool will overwrite it on the next rotation. Add it as an account, or /login as a pooled one.`,
					"warning",
				);
			}
			markReleased(rt);
			return { kind: "unmatched" };
		}
		const slot = rt.keys[attribution.index];
		if (!slot) {
			markReleased(rt);
			return { kind: "unmatched" };
		}
		const previous = slot.credential;
		if (isNewer(live, previous)) {
			const tripwire = checkTripwire({
				target: slot,
				credential: live,
				identityPath: rt.identityPath,
			});
			if (!tripwire.ok) {
				trace(`drift refused ${rt.providerId} (${tripwire.reason})`);
				markReleased(rt);
				return { kind: "unmatched" };
			}
			trace(`drift ${rt.providerId}: pi holds a newer credential for ${slot.name} (via ${attribution.via})`);
			slot.credential = live;
			persistCredential(rt, slot.name, live, previous);
		}
		if (rt.installed?.name !== slot.name) {
			// With another account in effect (or none), routing has to move. Routing to an account
			// means removing anything that would shadow it first.
			if (prepare && !(await prepare())) {
				trace(`drift ${rt.providerId}: ${slot.name} stays out of effect (an API-key overlay could not be cleared)`);
				return { kind: "none" };
			}
			// pi holds this account's credential exactly as the pool stored it when the copies match
			// (secrets and expiry): then it is the pool's own credential, and keygate's to restore.
			adoptAccount(rt, attribution.index, previous !== undefined && sameCredential(live, previous));
		}
		return { kind: "pool", index: attribution.index };
	}

	async function reconcileCredentials(ctx: ExtensionContext, scope?: string): Promise<number> {
		if (!storeApi) return 0;
		let adopted = 0;
		for (const rt of runtimes.values()) {
			if (rt.kind !== "oauth") continue;
			if (scope !== undefined && rt.providerId !== scope) continue;
			try {
				const wasInactive = rt.installed === undefined;
				const live = await captureDrift(rt, undefined, () => ensureOverlayCleared(rt.providerId, ctx));
				if (wasInactive && live.kind === "pool") adopted += 1;
			} catch (error) {
				trace(
					`drift error ${rt.providerId} (${sanitizeErrorText(error)})`,
				);
			}
		}
		return adopted;
	}

	/** The one way in: reconcile what pi holds, then activate what the pools say. */
	async function reconcileAndActivate(ctx: ExtensionContext, scope?: string): Promise<void> {
		const adopted = await reconcileCredentials(ctx, scope);
		await activate(ctx, scope);
		if (adopted > 0) announceActivation(ctx);
	}
	async function swapToEntry(
		rt: ProviderRuntime,
		idx: number,
		ctx: ExtensionContext,
	): Promise<KeyState | undefined> {
		const requested = rt.keys[idx];
		if (!requested) return undefined;
		if (rt.kind === "oauth") {
			const preRead = storeApi ? await readCredential(storeApi, rt.providerId) : undefined;
			if (preRead) await captureAccount(rt, installedEntry(rt), true, preRead);
			const hadOverlay = injected.has(rt.providerId) || overlayPresent(rt.providerId) !== false;
			if (!(await ensureOverlayCleared(rt.providerId, ctx))) return undefined;
			const applied = await applyAccount(rt.providerId, rt, requested, ctx, {
				preObserved: hadOverlay ? undefined : preRead,
			});
			if (!applied.ok) return undefined;
			setActive(rt, idx);
			recordUse(requested);
			await captureAccount(rt, requested, true, applied.stored);
		} else {
			const previous = rt.claimedName;
			const now = Date.now();
			if (!isAvailable(requested, now)) return undefined;
			const claimedIdx = claimInstallIndex(rt, idx, now);
			if (claimedIdx === undefined) {
				restoreLease(rt, previous);
				return undefined;
			}
			const entry = rt.keys[claimedIdx];
			if (!entry) {
				restoreLease(rt, previous);
				return undefined;
			}
			if (!(await applyKey(rt.providerId, rt, entry, ctx))) {
				const previousEntry = previous !== undefined ? rt.keys.find((candidate) => candidate.name === previous) : undefined;
				restoreLease(rt, previousEntry?.exhausted === undefined ? previous : undefined);
				return undefined;
			}
			setActive(rt, claimedIdx);
			recordUse(entry);
			return entry;
		}
		return requested;
	}

	async function advanceForStrategy(ctx: ExtensionContext, exhaustionSynced = false): Promise<void> {
		if (!config || paused) return;
		const activeId = servingProviderId(ctx);
		if (!activeId) return;
		const now = Date.now();
		let promoted = false;
		for (const rt of runtimes.values()) {
			if (rt.providerId !== activeId) continue;
			if (rt.strategy === "failover") continue;
			if (rt.pinned) {
				trace(`advance skip ${rt.providerId} (pinned)`);
				continue;
			}
			const installedIndex = rt.keys.findIndex((key) => key.name === rt.installed?.name);
			if (rt.installed === undefined || installedIndex < 0 || rt.keys.length < 2) continue;
			if (rt.pendingContinue) continue;
			if (rt.kind === "oauth" && !storeApi) continue;
			if (!exhaustionSynced) syncExhaustion();
			const idx = pickStrategyNext(
				rt.keys,
				installedIndex,
				rt.strategy,
				now,
				leasedIndices(rt),
			);
			const entry = idx >= 0 ? rt.keys[idx] : undefined;
			if (!entry || idx === installedIndex || !isAvailable(entry, now)) continue;
			const previousName = rt.keys[installedIndex]?.name ?? "(none)";
			const swapped = await swapToEntry(rt, idx, ctx);
			if (!swapped) continue;
			promoted = true;
			trace(`advance ${rt.providerId} ${previousName} -> ${swapped.name} (${rt.strategy})`);
			notifyAdvance(
				ctx.ui,
				{
					provider: rt.providerId,
					fromKey: previousName,
					toKey: swapped.name,
					strategy: rt.strategy,
					detail: advanceDetail(swapped.quota, Date.now()),
				},
				config.notifications,
			);
		}
		if (promoted) refreshQuotaInBackground(ctx);
	}

	function ensurePrepared(ctx: ExtensionContext): boolean {
		if (config) return false;
		uiCtx = ctx.ui;
		config = loadConfig();
		const currentConfig: KeyGateConfig = config;
		if (!warningsReported && config.warnings && config.warnings.length > 0) {
			warningsReported = true;
			const safeWarnings = config.warnings.map(sanitizeConfigWarning);
			for (const warning of safeWarnings) trace(`config warning ${warning}`);
			notify(ctx.ui, `🔑 keygate: config\n  ${safeWarnings.join("\n  ")}`, "warning");
		}
		if (config.providers.length === 0) return false;
		const loaded = loadState();
		state = loaded.state;
		stateLoadedFresh = true;
		if (loaded.warning && !stateWarningReported) {
			stateWarningReported = true;
			trace(`state warning ${loaded.warning}`);
			notify(ctx.ui, `🔑 keygate: ${loaded.warning}`, "warning");
		}
		const needsOAuth = config.providers.some((pool) => pool.kind === "oauth");
		const hasOverlay = credentialsApi(ctx.modelRegistry, ctx.ui) !== undefined;
		// pi's store is also read for pi's own `/login` API key; that needs no OAuth-capability notice.
		const needsLogin = config.providers.some((pool) => resolveStoredLoginFirst(currentConfig, pool));
		const needsStore = needsOAuth || needsLogin;
		const hasStore = needsStore ? credentialsStore(ctx.modelRegistry, needsOAuth ? ctx.ui : undefined) !== undefined : true;
		let fileSnapshot: StoredCredentialFileSnapshot | undefined;
		const snapshot = (): StoredCredentialFileSnapshot =>
			(fileSnapshot ??= readStoredCredentialSnapshot());
		for (const providerCfg of config.providers) {
			const providerId = resolveProviderId(ctx.modelRegistry, providerCfg.name);
			if (runtimes.has(providerId) || permanentSkip.has(providerId)) continue;
			const reason = skipReason(ctx.modelRegistry, providerId, providerCfg, snapshot);
			if (reason) {
				if (reason !== "missing") permanentSkip.add(providerId);
				reportSkip(providerId, reason);
				continue;
			}
			if (providerCfg.kind === "oauth" ? !hasStore : !hasOverlay) continue;
			ensureRuntime(providerId, providerCfg);
		}
		return true;
	}

	/**
	 * Re-read pi's store and say what this pool's `/login` source is right now.
	 *
	 * The key lives in memory only. A persistent record whose fingerprint no longer matches
	 * is the user having run `/login` with a different key: it is cleared on the spot. A
	 * record with no fingerprint to compare is kept — an unknown key is not a new key.
	 */
	async function refreshStoredLogin(
		rt: ProviderRuntime,
		ctx: ExtensionContext,
		getSnapshot?: () => StoredCredentialFileSnapshot,
	): Promise<"usable" | "benched" | "none" | "unknown" | "oauth"> {
		if (!storeApi && !storeApiChecked) {
			credentialsStore(ctx.modelRegistry, undefined);
		}
		if (!storeApi) {
			rt.storedLogin = undefined;
			return "none";
		}
		// With an overlay installed pi's store answers with the OVERRIDE — keygate's own pool
		// key, usually — so pi's stored /login credential is then only visible in auth.json.
		const overlay = overlayPresent(rt.providerId);
		const useSnapshot =
			overlay === true ||
			(overlay === undefined && (injected.has(rt.providerId) || foreignOverlayPresent(ctx, rt.providerId)));
		const stored: StoredLoginCredential = useSnapshot
			? (getSnapshot?.() ?? readStoredCredentialSnapshot()).inspect(rt.providerId)
			: await inspectStoredCredential(storeApi, rt.providerId);
		if (stored.kind === "error") {
			trace(`login ${rt.providerId} (pi's credential could not be read)`);
			return "unknown";
		}
		if (stored.kind === "oauth") {
			rt.storedLogin = undefined;
			trace(`login ${rt.providerId} (pi holds an OAuth login)`);
			return "oauth";
		}
		const key =
			stored.kind === "api-key" && usableLoginKey(stored.key) && !rt.keys.some((entry) => entry.value === stored.key)
				? stored.key
				: undefined;
		if (key === undefined) {
			if (rt.storedLogin !== undefined) trace(`login ${rt.providerId} (pi's stored key is gone or already in the pool)`);
			rt.storedLogin = undefined;
			return "none";
		}
		const previous = rt.storedLogin;
		const fingerprint = previous?.value === key ? cachedKeyFingerprint(previous) : keyFingerprint(key);
		const record = state.providers[rt.providerId]?.exhausted?.[STORED_LOGIN_NAME];
		let bench: ExhaustedRecord | undefined;
		if (record?.pool === "login") {
			if (record.fingerprint !== undefined && record.fingerprint !== fingerprint) {
				const cleared = clearExhausted(rt.providerId, STORED_LOGIN_NAME);
				if (!cleared.ok) notifyStateError(cleared.error);
				rememberClearedExhausted(rt.providerId, STORED_LOGIN_NAME);
				trace(`cleared exhausted ${rt.providerId} ${STORED_LOGIN_NAME} (auth.json key replaced; fingerprint mismatch)`);
			} else {
				bench = { ...record };
			}
		}
		const session = loginBench.get(rt.providerId);
		if (session !== undefined && session.fingerprint !== fingerprint) loginBench.delete(rt.providerId);
		if (bench === undefined && session?.fingerprint === fingerprint) bench = { ...session };

		const login: KeyState =
			previous !== undefined && previous.value === key
				? previous
				: {
						name: STORED_LOGIN_NAME,
						value: key,
						lastStatus: "untried",
						cooldownUntil: 0,
						overloadedUntil: 0,
						uses: 0,
						failures: 0,
					};
		login.exhausted = bench;
		if (bench !== undefined) login.lastStatus = "exhausted";
		else {
			login.cooldownUntil = 0;
			login.lastStatus = "untried";
		}
		rt.storedLogin = login;
		return bench === undefined ? "usable" : "benched";
	}

	/**
	 * Put pi's own `/login` key in effect whenever it can serve and nothing was pinned.
	 *
	 * Only an overlay keygate itself installed is removed: a manual pin stays until it
	 * fails, and an overlay keygate does not own is never touched.
	 */
	async function preferStoredLogin(ctx: ExtensionContext, rt: ProviderRuntime): Promise<boolean> {
		const login = rt.storedLogin;
		if (!login || login.exhausted !== undefined || rt.pinned) return false;
		if (rt.installed?.name === STORED_LOGIN_NAME) {
			// Already in effect; a different /login key in pi's store is the one pi is using.
			if (overlayInTheWay(ctx, rt.providerId)) {
				// An overlay is in place after all: pi is not on its own key, so stop claiming it.
				markReleased(rt);
				renderQuotaFooter(ctx);
				return false;
			}
			if (rt.installed.fingerprint !== cachedKeyFingerprint(login)) {
				markLoginInstalled(rt);
				renderQuotaFooter(ctx);
			}
			return true;
		}
		if (rt.installed !== undefined) {
			if (rt.installed.owned === true) {
				if (!(await clearKey(rt.providerId, ctx))) return false;
			} else {
				markReleased(rt);
				renderQuotaFooter(ctx);
			}
		}
		if (overlayInTheWay(ctx, rt.providerId)) return false;
		// This process no longer serves with the pool key it had claimed.
		releaseCurrentLease(rt);
		markLoginInstalled(rt);
		renderQuotaFooter(ctx);
		trace(`login ${rt.providerId} -> auth.json (no overlay)`);
		return true;
	}

	/**
	 * Bring every keys pool's `/login` source up to date with pi's store.
	 *
	 * With `maySwitch`, a pool whose `/login` key can serve is handed back to it: a
	 * `/logout`, a new key or an explicit re-enable must not wait for the next session.
	 * Returns how many pools this call put on pi's `/login` key.
	 */
	async function syncStoredLogins(ctx: ExtensionContext, maySwitch: boolean, scope?: string): Promise<number> {
		if (!config) return 0;
		let switched = 0;
		let fileSnapshot: StoredCredentialFileSnapshot | undefined;
		const snapshot = (): StoredCredentialFileSnapshot =>
			(fileSnapshot ??= readStoredCredentialSnapshot());
		for (const providerCfg of config.providers) {
			const providerId = resolveProviderId(ctx.modelRegistry, providerCfg.name);
			if (scope !== undefined && providerId !== scope) continue;
			const rt = runtimes.get(providerId);
			if (!rt || rt.kind !== "keys") continue;
			if (!resolveStoredLoginFirst(config, providerCfg)) {
				rt.storedLogin = undefined;
				rt.storedOAuth =
					!shouldAllowKeysOverStoredOAuth(providerId, providerCfg.takeoverOAuth === true) &&
					snapshot().kind(providerId) === "oauth";
				if (maySwitch && rt.installed?.name === STORED_LOGIN_NAME) {
					markReleased(rt);
					renderQuotaFooter(ctx);
				}
				continue;
			}
			const status = await refreshStoredLogin(rt, ctx, () => snapshot());
			if (status === "oauth") rt.storedOAuth = true;
			else if (status !== "unknown") rt.storedOAuth = false;
			if (!maySwitch) continue;
			if (status === "usable") {
				const wasLogin = rt.installed?.name === STORED_LOGIN_NAME;
				if ((await preferStoredLogin(ctx, rt)) && !wasLogin) switched += 1;
			} else if (status !== "unknown" && rt.installed?.name === STORED_LOGIN_NAME) {
				// /logout, a bench, an OAuth login, or a key that is now in the pool: the pool takes over.
				markReleased(rt);
				renderQuotaFooter(ctx);
				trace(`login ${rt.providerId} released (${status})`);
			}
		}
		return switched;
	}

	/** Exclude fresh-spent `balance` entries when `quota-first` picks a credential. */
	function spentBalanceExclusion(rt: ProviderRuntime, now: number): ((state: KeyState) => boolean) | undefined {
		if (rt.strategy !== "quota-first") return undefined;
		return (state) => {
			const bucket = enforcementBucket(state.quota);
			return bucket !== undefined && bucket.kind === "balance" && isBucketSpent(bucket) && !isStaleSpentBalance(state, now);
		};
	}

	function isSpentBalanceEntry(entry: KeyState): boolean {
		const bucket = enforcementBucket(entry.quota);
		return bucket !== undefined && bucket.kind === "balance" && isBucketSpent(bucket);
	}

	async function activate(ctx: ExtensionContext, scope?: string): Promise<void> {
		if (paused) return;
		ensurePrepared(ctx);
		if (!config || config.providers.length === 0) return;
		uiCtx = ctx.ui;
		if (stateLoadedFresh) stateLoadedFresh = false;
		else syncExhaustion();
		// A pin is for one credential, not whichever entry replaces it. Let a live
		// stored login take priority when another window exhausted the pinned key.
		for (const rt of runtimes.values()) {
			if (rt.pinned && installedEntry(rt)?.exhausted) rt.pinned = false;
		}
		const onLogin = await syncStoredLogins(ctx, true, scope);
		let newlyBootstrapped = onLogin;
		let accounted = 0;
		for (const providerCfg of config.providers) {
			const providerId = resolveProviderId(ctx.modelRegistry, providerCfg.name);
			const rt = runtimes.get(providerId);
			if (!rt) continue;
			if (scope !== undefined && providerId !== scope && rt.installed === undefined) continue;
			if (rt.keys.length === 0 && !(rt.kind === "keys" && rt.storedLogin !== undefined)) continue;
			if (providerCfg.kind === "keys") {
				const blocksOAuth = !shouldAllowKeysOverStoredOAuth(providerId, providerCfg.takeoverOAuth === true);
				if (blocksOAuth && rt.storedOAuth === true) {
					if (rt.installed?.owned === true) {
						if (!(await clearKey(providerId, ctx))) continue;
					} else if (rt.installed?.name === STORED_LOGIN_NAME) {
						markReleased(rt);
					}
					rt.storedOAuth = true;
					trace(`skip ${providerId} (stored OAuth login; takeoverOAuth is false)`);
					continue;
				}
			}
			const now = Date.now();
			const quotaFirstExclude = spentBalanceExclusion(rt, now);
			if (rt.installed !== undefined) {
				const installed = installedEntry(rt);
				if (installed !== undefined && isAvailable(installed, now)) continue;
				if (rt.kind === "keys") {
					if (rt.installed.name === STORED_LOGIN_NAME) markReleased(rt);
					else if (!(await clearKey(providerId, ctx))) continue;
					releaseCurrentLease(rt);
				} else if (installed !== undefined && installed.exhausted !== undefined) {
					markReleased(rt);
				} else {
					continue;
				}
			}
			if (rt.installed !== undefined) continue;
			if (providerCfg.kind === "oauth") {
				if (!(await ensureOverlayCleared(providerId, ctx))) continue;
			}
			const start = rt.selectedIndex >= 0 ? rt.selectedIndex : rt.resumeIndex;
			let idx: number;
			const leased = leasedIndices(rt);
			const picked = pickNextKey(rt.keys, start, now, leased, quotaFirstExclude);
			if (picked < 0) continue;
			if (providerCfg.kind === "oauth") {
				idx = picked;
			} else {
				const claimed = claimInstallIndex(rt, picked, now, leased);
				if (claimed === undefined) continue;
				idx = claimed;
			}
			const key = rt.keys[idx];
			if (!key || !isAvailable(key, now)) {
				if (providerCfg.kind === "keys") releaseCurrentLease(rt);
				continue;
			}
			if (providerCfg.kind === "oauth") {
				const applied = await applyAccount(providerId, rt, key, ctx, { preserveUnmatchedNewer: true });
				if (!applied.ok) continue;
				setActive(rt, idx);
				recordUse(key);
				await captureAccount(rt, key, true, applied.stored);
				accounted += 1;
				trace(`oauth install ${providerId} -> ${key.name} (${rt.keys.length} account(s))`);
				continue;
			}
			if (await applyKey(providerId, rt, key, ctx)) {
				setActive(rt, idx);
				recordUse(key);
				newlyBootstrapped += 1;
				trace(`bootstrap ${providerId} -> ${key.name}`);
			} else {
				releaseCurrentLease(rt);
			}
		}
		if (newlyBootstrapped > 0 || accounted > 0) announceActivation(ctx);
	}

	/** Tell the user once per session that keygate is routing (opt-in via `startupNotice`). */
	function announceActivation(ctx: ExtensionContext): void {
		if (!config || !config.startupNotice || activationNotified) return;
		activationNotified = true;
		const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
		const totalKeys = config.providers.reduce((sum, pool) => sum + (pool.keys?.length ?? 0), 0);
		const totalAccounts = config.providers.reduce(
			(sum, pool) => sum + (pool.accounts?.length ?? 0),
			0,
		);
		const parts: string[] = [];
		if (totalKeys > 0) parts.push(plural(totalKeys, "key"));
		if (totalAccounts > 0) parts.push(plural(totalAccounts, "account"));
		notify(
			ctx.ui,
			`🔑 keygate: active (${plural(config.providers.length, "provider")}${parts.length > 0 ? `, ${parts.join(", ")}` : ""})`,
			"info",
		);
	}

	async function reloadAll(ctx: ExtensionContext, opts?: { resume?: boolean }): Promise<void> {
		lifecycleEpoch += 1;
		const learned = new Map<string, { keys: Map<string, KeyState>; quotaKey: string }>();
		for (const [providerId, rt] of runtimes) {
			learned.set(providerId, {
				keys: new Map(rt.keys.map((key) => [key.name, { ...key }])),
				quotaKey: rt.quotaKey,
			});
		}
		if (credentialApi) {
			for (const providerId of [...injected]) await clearKey(providerId, ctx);
		}
		await releaseOwnedAccounts();
		releaseLeases();
		// Requests already sent keep the identity they went out with; every runtime is new, so a
		// stale generation marks them.
		for (const providerId of new Set([...generations.keys(), ...runtimes.keys()])) {
			bumpGeneration(providerId);
		}
		probes?.clear();
		config = undefined;
		stateLoadedFresh = false;
		runtimes.clear();
		skipReported.clear();
		permanentSkip.clear();
		identityPathReported.clear();
		driftUnknownReported.clear();
		conflictReported.clear();
		activationNotified = false;
		warningsReported = false;
		stateWarningReported = false;
		statePersistErrorNotified = false;
		persistNotifyErrorNotified = false;
		credentialApiChecked = false;
		credentialApi = undefined;
		storeApiChecked = false;
		storeApi = undefined;
		lastErrorNotified = false;
		// Only an explicit `/keygate reload` resumes routing; a config refresh never does.
		if (opts?.resume === true) paused = false;
		ensurePrepared(ctx);
		for (const [providerId, rt] of runtimes) {
			const prior = learned.get(providerId);
			if (!prior) continue;
			const quotaSame = prior.quotaKey === rt.quotaKey;
			for (const key of rt.keys) {
				const old = prior.keys.get(key.name);
				if (!old) continue;
				const same =
					rt.kind === "oauth"
						? sameCredential(old.credential, key.credential)
						: old.value === key.value;
				if (!same) {
					if (rt.kind === "keys" && key.exhausted !== undefined) {
						const fingerprint = key.exhausted.fingerprint;
						const belongsToReplacement =
							fingerprint !== undefined && fingerprint === cachedKeyFingerprint(key);
						if (!belongsToReplacement) {
							delete key.exhausted;
							const result = clearExhausted(providerId, key.name);
							if (!result.ok) notifyStateError(result.error);
							rememberClearedExhausted(providerId, key.name);
							trace(`cleared exhausted ${providerId} ${key.name} (key replaced)`);
						}
					}
					continue;
				}
				key.lastStatus = old.lastStatus;
				key.cooldownUntil = old.cooldownUntil;
				key.overloadedUntil = old.overloadedUntil;
				if (quotaSame) {
					key.quota = old.quota;
					key.quotaExhaustedUntil = old.quotaExhaustedUntil;
				}
				key.uses = old.uses;
				key.failures = old.failures;
			}
		}
		if (paused) {
			trace(`reload (routing stays paused; config refreshed)`);
			return;
		}
		await reconcileAndActivate(ctx);
	}

	async function resetAll(ctx: ExtensionContext): Promise<ResetResult> {
		paused = true;
		lifecycleEpoch += 1;
		if (!config) ensurePrepared(ctx);
		const failed: string[] = [];
		if (credentialApi) {
			for (const providerId of [...injected]) {
				if (!(await clearKey(providerId, ctx))) failed.push(providerId);
			}
		}
		await releaseOwnedAccounts();
		forgetRequests();
		releaseLeases();
		releaseOwnLeases();
		const cleared = clearAllActive();
		if (!cleared.ok) notifyStateError(cleared.error);
		for (const providerId of Object.keys(state.providers)) {
			const provider = state.providers[providerId];
			if (!provider) continue;
			delete provider.active;
			cleanupMemoryProvider(providerId);
		}
		for (const rt of runtimes.values()) {
			rt.selectedIndex = -1;
			rt.pinned = false;
			rt.pendingContinue = false;
			rt.continuations = 0;
			markReleased(rt);
			rt.claimedName = undefined;
		}
		activationNotified = false;
		if (uiCtx) {
			try {
				uiCtx.setStatus(QUOTA_STATUS_KEY, undefined);
				lastQuotaFooterText = undefined;
			} catch {
				// No usable UI.
			}
		}
		if (failed.length > 0) {
			return {
				ok: false,
				error: `could not remove the runtime API-key overlay for ${failed.join(", ")} — keygate will retry on shutdown.`,
				providers: runtimes.size,
			};
		}
		return { ok: true, providers: runtimes.size };
	}

	// -----------------------------------------------------------------------
	// Quota (optional; probe and cache modules stay dynamically imported)
	// -----------------------------------------------------------------------

	function probeEngine(): Promise<QuotaProbes> {
		probesLoading ??= import("./quota-probe.ts").then((mod) => (probes ??= new mod.QuotaProbes()));
		return probesLoading;
	}

	async function loadQuotaCache() {
		try {
			const mod = await import("./quota-cache.ts");
			return { mod, store: new mod.QuotaCacheStore(leaseDir()) };
		} catch (error) {
			trace(`quota cache unavailable ${sanitizeErrorText(error)}`);
			return undefined;
		}
	}

	function quotaCacheStore(): ReturnType<typeof loadQuotaCache> {
		quotaCache ??= loadQuotaCache();
		return quotaCache;
	}

	function hasEndpointQuota(): boolean {
		for (const rt of runtimes.values()) {
			const cfg = rt.quota;
			if (cfg && quotaHasSource(cfg, "endpoint")) return true;
		}
		return false;
	}


	function needsStrategyAdvance(ctx: ExtensionContext): boolean {
		if (paused) return false;
		const activeId = servingProviderId(ctx);
		if (!activeId) return false;
		const rt = runtimes.get(activeId);
		if (!rt) return false;
		return (
			rt.strategy !== "failover" &&
			rt.installed !== undefined &&
			!rt.pinned &&
			!rt.pendingContinue &&
			rt.keys.length >= 2
		);
	}

	async function seedQuotaFromCache(providerId?: string): Promise<boolean> {
		if (!config) return false;
		const lifecycle = lifecycleEpoch;
		const pools = [...runtimes.values()]
			.filter(
				(rt) =>
					(providerId === undefined || rt.providerId === providerId) &&
					rt.quota !== undefined &&
					quotaHasSource(rt.quota, "endpoint"),
			)
			.map((rt) => ({
				rt,

				quotaKey: rt.quotaKey,
			}));
		if (pools.length === 0) return false;
		const cache = await quotaCacheStore();
		if (!cache || lifecycleEpoch !== lifecycle) return false;
		const now = Date.now();
		let anySeeded = false;
		for (const { rt, quotaKey } of pools) {
			if (
				lifecycleEpoch !== lifecycle ||
				runtimes.get(rt.providerId) !== rt ||

				rt.quotaKey !== quotaKey
			) {
				continue;
			}
			const cfg = rt.quota;
			if (!cfg) continue;
			let poolSeeded = false;
			const ttlMs = endpointTtl(cfg);
			for (const entry of rt.keys) {
				const snapshot = entry.quota;
				if (
					snapshot &&
					isSnapshotFresh(snapshot, ttlMs, now) &&
					(snapshot.source === "endpoint" ||
						cfg.quotas.every((bucketCfg) => snapshot.buckets.some((bucket) => bucket.id === bucketCfg.id)))
				) {
					continue;
				}
				const origin = cache.mod.endpointOrigin(
					interpolate(cfg.endpoint?.url ?? "", {
						key: entry.value,
						credential: entry.credential as Record<string, unknown> | undefined,
						env: process.env,
					}),
				);
				if (!origin) continue;
				// A shared reading belongs to one credential and one endpoint configuration;
				// anything else (a replaced key, a changed config) is not this entry's reading.
				const shared = cache.store.load(
					rt.providerId,
					entry.name,
					origin,
					cache.mod.probeIdentity(cfg, entry, rt.kind),
					now,
				)?.snapshot;
				if (!shared) continue;
				const merged = mergeSharedQuota(entry.quota, shared);
				if (!merged.changed) continue;
				entry.quota = merged.snapshot;
				entry.quotaExhaustedUntil = exhaustionDeadline(entry.quota, now, EXHAUSTION_CAP_MS);
				poolSeeded = true;
				anySeeded = true;
			}
			if (poolSeeded) trace(`seed ${rt.providerId} from cache`);
		}
		return anySeeded;
	}

	function renderQuotaFooter(ctx: ExtensionContext): void {
		try {
			const providerId = servingProviderId(ctx);
			const rt = providerId ? runtimes.get(providerId) : undefined;
			const cfg = rt?.quota;
			const snapshot = rt ? installedEntry(rt)?.quota : undefined;
			const text =
				cfg && rt?.quotaFooter ? formatQuotaFooter(snapshot, cfg.status, Date.now()) : undefined;
			let next: string | undefined;
			if (text) {
				next = text;
				try {
					next = ctx.ui.theme.fg("dim", text);
				} catch {
					// A UI without a theme still gets plain text.
				}
			}
			if (lastQuotaFooterText === next) return;
			ctx.ui.setStatus(QUOTA_STATUS_KEY, next);
			lastQuotaFooterText = next;
		} catch (error) {
			trace(`quota footer unavailable ${sanitizeErrorText(error)}`);
		}
	}

	/** Read quota headers onto the entry that served the response. */
	function captureHeaderQuota(
		ctx: ExtensionContext,
		rt: ProviderRuntime,
		key: KeyState,
		headers: Record<string, string>,
	): void {
		const cfg = rt.quota;
		if (!cfg || !quotaHasSource(cfg, "headers")) return;
		const now = Date.now();
		const snapshot = readSnapshotFromHeaders(cfg, headers, now);
		if (!snapshot) return;
		key.quota = mergeSnapshots(key.quota, snapshot, now);
		key.quotaExhaustedUntil = exhaustionDeadline(key.quota, now, EXHAUSTION_CAP_MS);
		renderQuotaFooter(ctx);
	}

	async function refreshQuota(
		ctx: ExtensionContext,
		opts?: { force?: boolean; all?: boolean; provider?: string },
	): Promise<void> {
		if (!config) return;
		const lifecycle = lifecycleEpoch;
		const activeId = servingProviderId(ctx);
		let refreshed = false;
		for (const rt of [...runtimes.values()]) {
			if (lifecycleEpoch !== lifecycle) break;
			if (
				opts?.provider !== undefined &&
				rt.providerId !== opts.provider &&
				rt.configName !== opts.provider
			) {
				continue;
			}
			const cfg = rt.quota;
			if (!cfg || !quotaHasSource(cfg, "endpoint")) continue;

			const poolQuotaKey = rt.quotaKey;
			const poolCurrent = (): boolean =>
				lifecycleEpoch === lifecycle &&
				runtimes.get(rt.providerId) === rt &&

				rt.quotaKey === poolQuotaKey;
			const targets: KeyState[] = [];
			if (opts?.all) {
				targets.push(...rt.keys);
			} else if (rt.providerId === activeId) {
				const current = installedEntry(rt);
				// Never forward pi's separately managed /login secret to a quota endpoint; a
				// matching pool key is probed as its own pool entry instead.
				if (current && current !== rt.storedLogin) targets.push(current);
				if (rt.strategy === "quota-first") {
					for (const entry of rt.keys) {
						if (
							entry !== current &&
							(entry.quota === undefined ||
								isStaleSpentBalance(entry, Date.now()) ||
								(opts?.force === true && isSpentBalanceEntry(entry)))
						) {
							targets.push(entry);
						}
					}
				}
			}
			if (targets.length === 0) continue;
			let enginePromise: Promise<QuotaProbes> | undefined;
			const engineFor = (): Promise<QuotaProbes> => (enginePromise ??= probeEngine());
			const cache = await quotaCacheStore();
			if (!poolCurrent()) continue;
			cache?.store.prune(Date.now());
			const failures: Array<string | undefined> = new Array(targets.length);
			let attempted = 0;
			let nextTarget = 0;
			const worker = async (): Promise<void> => {
				for (;;) {
					if (!poolCurrent()) return;
					const position = nextTarget++;
					const entry = targets[position];
					if (!entry) return;
					const label = `quota ${rt.providerId} ${entry.name}`;
					const dispatchedAt = Date.now();
					const freshInMemory =
						entry.quota?.source === "endpoint" &&
						isSnapshotFresh(entry.quota, endpointTtl(cfg), dispatchedAt);
					if (freshInMemory && !opts?.force && !opts?.all) continue;
					let origin: string | undefined;
					let identity: QuotaCacheIdentity | undefined;
					let record: QuotaCacheRecord | null = null;
					if (cache) {
						origin = cache.mod.endpointOrigin(
							interpolate(cfg.endpoint?.url ?? "", {
								key: entry.value,
								credential: entry.credential as Record<string, unknown> | undefined,
								env: process.env,
							}),
						);
						if (origin) {
							identity = cache.mod.probeIdentity(cfg, entry, rt.kind);
							if (!freshInMemory) {
								record = cache.store.load(rt.providerId, entry.name, origin, identity, dispatchedAt);
							}
						}
					}
					const shared = record?.snapshot;
					if (shared) {
						const merged = mergeSharedQuota(entry.quota, shared);
						if (merged.changed) {
							entry.quota = merged.snapshot;
							entry.quotaExhaustedUntil = exhaustionDeadline(
								entry.quota,
								dispatchedAt,
								EXHAUSTION_CAP_MS,
							);
							refreshed = true;
							trace(
								`${label}: cache seeded (${Math.round((dispatchedAt - shared.fetchedAt) / 1000)}s old)`,
							);
						}
					}
					const verdict = cacheVerdict({
						force: opts?.force === true,
						all: opts?.all === true,
						ttlMs: endpointTtl(cfg),
						now: dispatchedAt,
						snapshot: entry.quota,
						attemptedAt: record?.attemptedAt,
					});
					if (verdict !== "probe") {
						if (opts?.force) trace(`${label}: skipped (${verdict})`);
						continue;
					}
					const engine = await engineFor();
					if (!poolCurrent()) return;
					if (record?.retryAfterUntil !== undefined) {
						engine.seedCooldown(rt.providerId, record.retryAfterUntil);
					}
					if (
						!opts?.force &&
						!engine.shouldProbe(rt.providerId, entry.name, cfg, entry.quota, dispatchedAt)
					) {
						continue;
					}
					const blocked = engine.cooldownBlocks(rt.providerId, cfg, Date.now()) > 0;
					let claimed = false;
					if (cache && origin && !blocked) {
						const claim = cache.store.claim(
							rt.providerId,
							entry.name,
							cache.mod.claimTtlMs(cfg),
						);
						if (claim === "held") {
							trace(`${label}: another session is probing it`);
							continue;
						}
						claimed = claim === "acquired";
					}
					attempted += 1;
					let result: Awaited<ReturnType<QuotaProbes["probe"]>>;
					try {
						result = await engine.probe(
							{ providerId: rt.providerId, poolKind: rt.kind, entry, cfg },
							dispatchedAt,
						);
						if (!poolCurrent()) return;
						if (claimed && cache && origin && identity) {
							const until = engine.cooldownUntil(rt.providerId);
							const next: QuotaCacheRecord = {
								v: 2,
								providerId: rt.providerId,
								entry: entry.name,
								origin,
								credential: identity.credential,
								config: identity.config,
								attemptedAt: Date.now(),
							};
							if (result.snapshot) {
								next.snapshot = result.snapshot;
							} else {
								if (record?.snapshot) next.snapshot = record.snapshot;
								const error = cache.mod.cleanError(result.error);
								if (error) next.error = error;
								if (until > Date.now()) next.retryAfterUntil = until;
							}
							cache.store.save(next);
						}
					} finally {
						if (claimed) cache?.store.release(rt.providerId, entry.name);
					}
					if (!result.snapshot) {
						failures[position] = result.error ?? "no reading";
						trace(`${label}: ${result.error ?? "no reading"}`);
						continue;
					}
					const completedAt = Date.now();
					entry.quota = mergeSnapshots(entry.quota, result.snapshot, completedAt);
					entry.quotaExhaustedUntil = exhaustionDeadline(
						entry.quota,
						completedAt,
						EXHAUSTION_CAP_MS,
					);
					refreshed = true;
				}
			};
			await Promise.all(
				Array.from(
					{ length: Math.min(endpointConcurrency(cfg), targets.length) },
					worker,
				),
			);
			const firstError = failures.find((failure) => failure !== undefined);
			if (attempted > 0 && poolCurrent()) rt.quotaError = firstError;
		}
		if (refreshed) renderQuotaFooter(ctx);
	}

	function refreshQuotaInBackground(
		ctx: ExtensionContext,
		opts?: { force?: boolean; all?: boolean; provider?: string },
	): void {
		if (paused || !hasEndpointQuota()) return;
		void refreshQuota(ctx, opts).catch((error) => {
			trace(`quota refresh error ${sanitizeErrorText(error)}`);
		});
	}

	// -----------------------------------------------------------------------
	// Lifecycle hooks
	// -----------------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		servedByModel.clear();
		// A temporary /login bench is for one session only.
		loginBench.clear();
		paused = false;
		ensurePrepared(ctx);
		await reconcileAndActivate(ctx);
		refreshQuotaInBackground(ctx, { force: true });
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		if (paused) return;
		ensurePrepared(ctx);
		if (!config) return;
		uiCtx = ctx.ui;
		for (const rt of runtimes.values()) {
			rt.continuations = 0;
			rt.pendingContinue = false;
		}
		const activeId = servingProviderId(ctx);
		const activeIsPooled = activeId !== undefined && runtimes.has(activeId);
		if (activeId === undefined || activeIsPooled) {
			await reconcileAndActivate(ctx, activeIsPooled ? activeId : undefined);
		} else {
			stateLoadedFresh = false;
		}
		if (hasEndpointQuota()) {
			const seeded = await seedQuotaFromCache(activeId);
			if (seeded) renderQuotaFooter(ctx);
		}
		if (needsStrategyAdvance(ctx)) await advanceForStrategy(ctx, true);
	});

	pi.on("before_provider_request", async (_event, ctx) => {
		const providerId = responseProviderId(ctx);
		if (!providerId) return;
		const rt = runtimes.get(providerId);
		if (!rt) return;
		// What served this request is decided here, once: the credential in effect at this instant.
		const installed = installedEntry(rt);
		const fingerprint = installed
			? rt.kind === "keys"
				? rt.installed?.fingerprint ?? entryFingerprint(rt, installed)
				: requestFingerprint(rt, installed)
			: rt.installed?.fingerprint;
		recordRequest(providerId, {
			name: rt.installed?.name,
			fingerprint,
			generation: generationOf(providerId),
			poolKind: rt.kind,
		});
	});

	pi.on("model_select", async (_event, ctx) => {
		if (paused) return;
		await seedQuotaFromCache(servingProviderId(ctx));
		renderQuotaFooter(ctx);
		refreshQuotaInBackground(ctx);
	});

	pi.on("after_provider_response", async (event, ctx) => {
		const providerId = responseProviderId(ctx);
		if (!providerId) return;
		if (ambiguousRequests.has(providerId)) {
			trace(`ambiguous response ${providerId} (overlapping requests; not attributing)`);
			return;
		}
		const served = answerRequest(providerId);
		if (paused || !config) return;
		const rt = runtimes.get(providerId);
		if (!rt) return;
		// The response belongs to the credential the request went out with, whatever is in effect now.
		const key = served ? resolveServed(rt, served) : installedEntry(rt);
		if (!key) return;
		if (event.headers) captureHeaderQuota(ctx, rt, key, event.headers);
		if (!event.status || event.status >= 400) return;
		if (key.lastStatus === "ok" && key.cooldownUntil === 0) return;
		markOk(key);
		trace(`success ${providerId} key=${key.name} (cooldown cleared)`);
	});

	pi.on("message_end", async (event, ctx) => {
		if (paused || !config) return;
		const msg = event.message;
		if (msg.role !== "assistant") return;
		const virtualRouter = ctx.model?.api === VIRTUAL_MODEL_API;
		const msgProvider = messageProviderId(msg);
		if (msgProvider && msg.api !== VIRTUAL_MODEL_API) {
			recordServedProvider(selectedModelKey(ctx), msgProvider);
		}
		if (msg.stopReason !== "error") {
			const okProvider = msgProvider ?? servingProviderId(ctx);
			if (okProvider) {
				const pending = inFlight.get(okProvider);
				if (pending?.length) {
					pending.pop();
					if (pending.length === 0) inFlight.delete(okProvider);
				}
				lastServed.delete(okProvider);
			}
			const okRuntime = okProvider ? runtimes.get(okProvider) : undefined;
			if (okRuntime) {
				okRuntime.pendingContinue = false;
				okRuntime.continuations = 0;
			}
			return;
		}
		const errMsg = msg.errorMessage ?? "";
		if (!errMsg) return;
		const providerId = msgProvider ?? servingProviderId(ctx);
		if (!providerId) return;
		const rt = runtimes.get(providerId);
		if (!rt) return;
		if (ambiguousRequests.has(providerId)) {
			trace(`ambiguous ${providerId} (overlapping requests; not attributing failure)`);
			return;
		}
		const classification = classifyProviderError({
			providerId: rt.providerId,
			poolKind: rt.kind,
			errorMessage: errMsg,
			triggers: rt.triggers,
			customTriggers: rt.rotationTriggers,
		});
		const now = Date.now();

		// Whose failure this is: the credential the request was SENT with, not whatever happens to
		// be in effect now. A request that carried no pooled credential (pi's own fallback after
		// keygate relinquished the overlay) is not keygate's to judge.
		const served = servedRequest(providerId);
		const allowInstalledFallback =
			!virtualRouter && rt.kind === "oauth" && classification.action === "refresh-failed";
		const currentKey = served ? resolveServed(rt, served) : allowInstalledFallback ? installedEntry(rt) : undefined;
		if (!currentKey) {
			trace(
				`ignore ${providerId} (${
					served === undefined
						? virtualRouter
							? "virtual-router error has no observed request credential"
							: "no observed request credential"
						: served.name === undefined
							? "the request carried no pooled credential"
							: "the credential that served it is gone"
				})`,
			);
			return;
		}

		// A failure that cannot be helped by rotating retires an earlier rotation's retry
		// continuation, so a stale continue never fires on an oversized request or an overload.
		if (classification.action === "overloaded" || classification.action === "ignore") {
			rt.pendingContinue = false;
		}

		if (classification.action === "overloaded") {
			for (const key of rt.keys) markOverloaded(key, config.overloadedCooldownMs, now);
			if (rt.storedLogin) markOverloaded(rt.storedLogin, config.overloadedCooldownMs, now);
			trace(
				`overload ${providerId} (provider-wide ${config.overloadedCooldownMs}ms, no rotation)`,
			);
			if (uiCtx) notifyOverloaded(uiCtx, providerId, config.overloadedCooldownMs, config.notifications);
			return;
		}
		if (classification.action === "ignore") {
			trace(`ignore ${providerId} (${classification.reason})`);
			return;
		}
		syncExhaustion();
		const reason: RotationReason = classification.action;
		const fromLogin = rt.storedLogin !== undefined && currentKey === rt.storedLogin;
		const currentIndex = fromLogin ? -1 : rt.keys.indexOf(currentKey);
		markBad(
			currentKey,
			reason,
			classification.cooldownMs ?? config.cooldownMs,
			now,
		);
		if (fromLogin) {
			// pi's own key: spent for good, or benched for this session only.
			if (classification.persistentExhaust) {
				recordLoginExhaustion(rt, currentKey, classification.reason, classification.status, now);
			} else {
				benchLoginForSession(rt, currentKey, classification.reason, classification.status, now);
			}
		} else if (classification.persistentExhaust) {
			recordPersistentExhaustion(
				rt,
				currentKey,
				classification.reason,
				classification.status,
				now,
			);
		}
		if (served !== undefined && served.generation !== generationOf(providerId)) {
			// A pin, reload, removal or another switch landed while the request was running: the
			// failure is on record against the key that served it, and routing stays where the
			// user put it.
			trace(`stale ${providerId}: ${currentKey.name} served the request before a credential change; no rotation`);
			return;
		}
		if (rt.pinned) {
			rt.pinned = false;
			trace(`unpin ${providerId} (failure)`);
		}

		if (!fromLogin && rt.kind === "keys" && loginCanServe(rt, now)) {
			// pi's own /login key comes first whenever it can still serve and was not the one that failed.
			const backName = currentKey.name;
			if (await preferStoredLogin(ctx, rt)) {
				rt.pendingContinue = true;
				trace(`rotate ${providerId} ${backName} -> ${STORED_LOGIN_SHORT} (${classification.status} ${reason})`);
				if (uiCtx && rotationIsNotifiable(config.notifications, reason)) {
					notifyRotation(
						uiCtx,
						{
							provider: providerId,
							fromKey: backName,
							toKey: STORED_LOGIN_SHORT,
							reason,
							status: classification.status,
							attempt: rt.keys.reduce((sum, key) => sum + key.failures, 0),
							remainingLive: remainingLive(rt, now),
						},
						config.notifications,
					);
				}
				return;
			}
		}
		const nextIdx = pickNextKey(
			rt.keys,
			fromLogin ? 0 : currentIndex + 1,
			now,
			leasedIndices(rt),
			spentBalanceExclusion(rt, now),
		);
		const nextCandidate = nextIdx >= 0 ? rt.keys[nextIdx] : undefined;
		if (nextCandidate && (fromLogin || nextIdx !== currentIndex) && !isAvailable(nextCandidate, now)) {
			// Every remaining entry is still cooling down/benched: never install it early.
			rt.pendingContinue = false;
			if (rt.kind === "oauth") {
				trace(`cooldown ${providerId} (${nextCandidate.name} is benched; no account installed)`);
			} else {
				await clearKey(providerId, ctx);
				releaseCurrentLease(rt);
				trace(`cooldown ${providerId} (${nextCandidate.name} is benched; no key installed)`);
			}
			return;
		}
		if (nextIdx < 0 || (!fromLogin && nextIdx === currentIndex)) {
			const failed = rt.keys
				.filter((key) => key.exhausted !== undefined || key.failures > 0)
				.map((key) => key.name);
			if (rt.storedLogin?.exhausted !== undefined) failed.push(STORED_LOGIN_SHORT);
			const temporaryOnly =
				!classification.persistentExhaust &&
				(classification.status === 429 || classification.status === 401) &&
				rt.storedLogin?.exhausted === undefined &&
				!rt.keys.some((key) => key.exhausted !== undefined);
			rt.pendingContinue = false;
			if (rt.kind === "oauth") {
				trace(`${temporaryOnly ? "unavailable" : "exhausted"} ${providerId} accounts=[${failed.join(", ")}]`);
			} else {
				await clearKey(providerId, ctx);
				releaseCurrentLease(rt);
				trace(`${temporaryOnly ? "unavailable" : "exhausted"} ${providerId} failed=[${failed.join(", ")}]`);
			}
			if (uiCtx) notifyExhausted(uiCtx, providerId, failed, rt.kind, temporaryOnly);
			return;
		}
		const nextKey = rt.keys[nextIdx];
		if (!nextKey) return;
		const previousName = fromLogin ? STORED_LOGIN_SHORT : currentKey.name;
		const wantsContinue = isAvailable(nextKey, now);
		const swapped = await swapToEntry(rt, nextIdx, ctx);
		if (!swapped) return;
		rt.pendingContinue = wantsContinue;
		trace(`rotate ${providerId} ${previousName} -> ${swapped.name} (${classification.status} ${reason})`);
		if (uiCtx && rotationIsNotifiable(config.notifications, reason)) {
			const rotation: RotationEvent = {
				provider: providerId,
				fromKey: previousName,
				toKey: swapped.name,
				reason,
				status: classification.status,
				attempt: rt.keys.reduce((sum, key) => sum + key.failures, 0),
				remainingLive: remainingLive(rt, now),
			};
			notifyRotation(uiCtx, rotation, config.notifications);
		}
	});

	pi.on("agent_before_settle", async (event) => {
		if (paused || !config) return undefined;
		let pending: ProviderRuntime | undefined;
		for (const rt of runtimes.values()) {
			if (rt.pendingContinue) {
				pending = rt;
				break;
			}
		}
		for (const rt of runtimes.values()) rt.pendingContinue = false;
		if (!pending) return undefined;
		if (pending.continuations >= config.maxRetries) {
			trace(`continue skipped ${pending.providerId} (budget ${config.maxRetries} used)`);
			return undefined;
		}
		const proposal = buildContinuationProposal(event);
		if (!proposal) {
			trace(`continue skipped ${pending.providerId} (no clean context continuation available)`);
			return undefined;
		}
		pending.continuations += 1;
		trace(
			`continue ${pending.providerId} (retry with rotated key, ${pending.continuations}/${config.maxRetries})`,
		);
		return proposal;
	});

	pi.on("turn_end", async (_event, ctx) => {
		forgetRequests();
		if (!paused) refreshQuotaInBackground(ctx);
	});

	pi.on("session_shutdown", async () => {
		lifecycleEpoch += 1;
		paused = true;
		if (credentialApi) {
			for (const providerId of [...injected]) await clearKey(providerId);
		}
		await releaseOwnedAccounts();
		forgetRequests();
		loginBench.clear();
		releaseLeases();
		releaseOwnLeases();
		if (uiCtx) {
			try {
				uiCtx.setStatus(QUOTA_STATUS_KEY, undefined);
				lastQuotaFooterText = undefined;
			} catch {
				// Shutdown must not fail over a status line.
			}
		}
		probes?.clear();
		servedByModel.clear();
		runtimes.clear();
		skipReported.clear();
		permanentSkip.clear();
		identityPathReported.clear();
		driftUnknownReported.clear();
		conflictReported.clear();
		config = undefined;
		stateLoadedFresh = false;
		uiCtx = undefined;
		state = { version: 1, providers: {} };
		activationNotified = false;
		warningsReported = false;
		stateWarningReported = false;
		statePersistErrorNotified = false;
		persistNotifyErrorNotified = false;
		credentialApi = undefined;
		credentialApiChecked = false;
		storeApi = undefined;
		storeApiChecked = false;
		lastErrorNotified = false;
		paused = false;
	});

	// -----------------------------------------------------------------------
	// Controller actions consumed by commands.ts and tui.ts
	// -----------------------------------------------------------------------

	function findPoolConfig(
		ctx: ExtensionContext,
		provider: string,
	): { providerId: string; pool: ProviderConfig } | undefined {
		if (!config) return undefined;
		const wanted = String(provider ?? "").trim();
		if (!wanted) return undefined;
		const exact =
			config.providers.find((pool) => pool.name === wanted) ??
			config.providers.find((pool) => pool.name.toLowerCase() === wanted.toLowerCase());
		if (exact) return { providerId: resolveProviderId(ctx.modelRegistry, exact.name), pool: exact };
		const providerId = resolveProviderId(ctx.modelRegistry, wanted);
		const pool = config.providers.find(
			(candidate) =>
				resolveProviderId(ctx.modelRegistry, candidate.name) === providerId ||
				candidate.name === providerId,
		);
		return pool ? { providerId, pool } : undefined;
	}

	async function pinEntry(
		ctx: ExtensionContext,
		provider: string,
		label: string,
	): Promise<PinEntryResult> {
		ensurePrepared(ctx);
		syncExhaustion();
		const found = findPoolConfig(ctx, provider);
		if (!found) return { ok: false, error: `"${provider}" is not an active pool.` };
		const rt = runtimes.get(found.providerId);
		if (!rt) return { ok: false, error: `"${found.pool.name}" is configured but has no active runtime state.` };
		const matched = matchEntryStrict(rt.keys, label);
		if (!matched.entry) {
			if (rt.kind === "keys" && isStoredLoginLabel(label)) {
				return {
					ok: false,
					error: `pi's auth.json key for ${rt.providerId} cannot be pinned — it is already prioritized while "Prioritize auth.json" (useStoredLoginFirst) is enabled. Disable it in Settings (/keygate) to prioritize a pool key.`,
				};
			}
			const names = rt.keys.map((key) => key.name);
			if (matched.ambiguous) {
				return {
					ok: false,
					error: `"${label}" is ambiguous in ${rt.providerId} (${matched.names.join(", ")}). Name one entry explicitly.`,
				};
			}
			return {
				ok: false,
				error: `no entry "${label}" in ${rt.providerId}. Available: ${names.join(", ")}`,
			};
		}
		const entry = matched.entry;
		if (entry.exhausted !== undefined) {
			return {
				ok: false,
				error: `"${entry.name}" in ${found.pool.name} is persistently exhausted. Re-enable it first with /keygate enable ${found.pool.name} ${entry.name}.`,
			};
		}
		if (paused) {
			// After `/keygate reset` keygate stays off until an explicit reload: a pin must never
			// install a pooled credential behind the pause flag.
			return {
				ok: false,
				error: `keygate is paused — it stays off until /keygate reload. Reload to resume routing, then pin ${entry.name}.`,
			};
		}
		const idx = rt.keys.indexOf(entry);
		let previous = rt.selectedIndex >= 0 ? rt.keys[rt.selectedIndex]?.name : undefined;
		let alreadyUsing: boolean;
		if (rt.kind === "oauth") {
			// pi's stored credential is the only proof of what is installed, so reconcile it first:
			// "already in use" must mean pi really holds this account, not that keygate thinks so.
			const live = await captureDrift(rt, undefined, () => ensureOverlayCleared(rt.providerId, ctx));
			previous = rt.selectedIndex >= 0 ? rt.keys[rt.selectedIndex]?.name : undefined;
			alreadyUsing = live.kind === "pool" && live.index === idx && rt.installed?.name === entry.name;
		} else {
			alreadyUsing = rt.installed?.name === entry.name && injected.has(found.providerId);
		}
		if (alreadyUsing) {
			markOk(entry);
			rt.pinned = true;
			rt.pendingContinue = false;
			recordUse(entry);
			takeLease(rt, idx);
			trace(`pin ${rt.providerId} ${entry.name} (already active)`);
			refreshQuotaInBackground(ctx);
			return {
				ok: true,
				entryName: entry.name,
				previousName: previous,
				alreadyUsing: true,
				kind: rt.kind,
			};
		}
		if (rt.kind === "oauth") {
			if (!(await ensureOverlayCleared(rt.providerId, ctx))) {
				return {
					ok: false,
					error: `could not clear the API-key overlay before installing ${entry.name} for ${rt.providerId}.`,
				};
			}
			const installed = await applyAccount(rt.providerId, rt, entry, ctx);
			if (!installed.ok) {
				return {
					ok: false,
					error:
						installed.why === "changed"
							? `pi's stored login for ${rt.providerId} changed while switching to ${entry.name} — nothing was installed. Try again.`
							: `could not install ${entry.name} for ${rt.providerId}.`,
				};
			}
			setActive(rt, idx);
			markOk(entry);
			rt.pinned = true;
			rt.pendingContinue = false;
			recordUse(entry);
			await captureAccount(rt, entry, true, installed.stored);
		} else {
			const previousLease = rt.claimedName;
			if (!takeLease(rt, idx)) {
				restoreLease(rt, previousLease);
				return {
					ok: false,
					error: `"${entry.name}" is leased by another keygate process.`,
				};
			}
			if (!(await applyKey(rt.providerId, rt, entry, ctx))) {
				restoreLease(rt, previousLease);
				return {
					ok: false,
					error: `could not install ${entry.name} for ${rt.providerId}.`,
				};
			}
			setActive(rt, idx);
			markOk(entry);
			rt.pinned = true;
			rt.pendingContinue = false;
			recordUse(entry);
		}
		trace(`manual ${rt.providerId} ${previous ?? "(none)"} -> ${entry.name}`);
		refreshQuotaInBackground(ctx);
		return {
			ok: true,
			entryName: entry.name,
			previousName: previous,
			alreadyUsing: false,
			kind: rt.kind,
		};
	}

	async function enableExhausted(
		ctx: ExtensionContext,
		provider: string,
		name?: string,
	): Promise<EnableExhaustedResult> {
		ensurePrepared(ctx);
		syncExhaustion();
		const found = findPoolConfig(ctx, provider);
		if (!found) return { ok: false, error: `no pool named "${provider}"`, cleared: 0 };
		const { providerId, pool } = found;
		const rt = runtimes.get(providerId);
		const loginFirst = config !== undefined && resolveStoredLoginFirst(config, pool);
		let wantsLogin = false;
		let entryName: string | undefined;
		if (name !== undefined) {
			const entries: ReadonlyArray<{ name: string }> =
				rt?.keys ?? (pool.kind === "oauth" ? pool.accounts ?? [] : pool.keys ?? []);
			const matched = matchEntryStrict(entries, name);
			if (matched.entry) {
				entryName = matched.entry.name;
			} else if (matched.ambiguous) {
				return {
					ok: false,
					error: `"${name}" is ambiguous (${matched.names.join(", ")}).`,
					cleared: 0,
				};
			} else if (loginFirst && isStoredLoginLabel(name)) {
				wantsLogin = true;
			} else {
				return { ok: false, error: `no entry "${name}" in ${pool.name}.`, cleared: 0 };
			}
		}
		// pi's /login key is re-enabled by naming it or by `--all`; no other name touches it.
		const touchesLogin = wantsLogin || (name === undefined && loginFirst);
		const target = wantsLogin ? STORED_LOGIN_NAME : entryName;
		const result = clearExhausted(providerId, target);
		if (!result.ok) {
			notifyStateError(result.error);
			return {
				ok: false,
				error: `could not clear the persisted exhaustion record for ${providerId} — ${result.error}. Nothing was cleared.`,
				cleared: 0,
			};
		}
		let cleared = 0;
		const providerState = state.providers[providerId];
		if (wantsLogin) {
			cleared = providerState?.exhausted && Object.hasOwn(providerState.exhausted, STORED_LOGIN_NAME) ? 1 : 0;
		} else if (entryName === undefined) {
			cleared = providerState?.exhausted ? Object.keys(providerState.exhausted).length : 0;
		} else if (providerState?.exhausted && Object.hasOwn(providerState.exhausted, entryName)) {
			cleared = 1;
		}
		if (rt && !wantsLogin) {
			for (const key of rt.keys) {
				if (entryName !== undefined && key.name !== entryName) continue;
				if (key.exhausted !== undefined) {
					delete key.exhausted;
					if (cleared === 0) cleared += 1;
				}
				key.cooldownUntil = 0;
				key.lastStatus = "untried";
				key.failures = 0;
			}
		}
		if (touchesLogin) {
			const login = rt?.storedLogin;
			if (login) {
				if (login.exhausted !== undefined) {
					delete login.exhausted;
					if (cleared === 0) cleared += 1;
				}
				login.cooldownUntil = 0;
				login.lastStatus = "untried";
				login.failures = 0;
			}
			if (loginBench.delete(providerId) && cleared === 0) cleared += 1;
		}
		if (result.cleared > cleared) cleared = result.cleared;
		rememberClearedExhausted(providerId, target);
		if (cleared > 0) trace(`enable ${providerId} ${target ?? "(all exhausted)"} (${cleared} cleared)`);
		if (!paused && rt && loginFirst && touchesLogin) {
			// The /login key returns to first priority whenever it can serve.
			if ((await refreshStoredLogin(rt, ctx)) === "usable" && rt.installed?.name !== STORED_LOGIN_NAME) {
				await preferStoredLogin(ctx, rt);
			}
		}
		if (!paused && rt && rt.installed === undefined) {
			// Nothing from this pool is in effect: put the next usable entry to work.
			const start = rt.selectedIndex >= 0 ? rt.selectedIndex : rt.resumeIndex;
			const now = Date.now();
			const idx = pickNextKey(rt.keys, start, now, leasedIndices(rt));
			const candidate = idx >= 0 ? rt.keys[idx] : undefined;
			if (candidate && isAvailable(candidate, now)) await swapToEntry(rt, idx, ctx);
		}
		return { ok: true, cleared };
	}

	async function setStrategy(
		ctx: ExtensionContext,
		provider: string,
		strategy: string,
	): Promise<SetStrategyResult> {
		ensurePrepared(ctx);
		const found = findPoolConfig(ctx, provider);
		if (!found) return { ok: false, error: `"${provider}" is not an active pool.` };
		const rt = runtimes.get(found.providerId);
		if (!rt) return { ok: false, error: `"${found.pool.name}" has no active runtime state.` };
		const token = String(strategy ?? "").trim().toLowerCase();
		if (!STRATEGIES.has(token)) {
			return {
				ok: false,
				error: `"${strategy}" is not a strategy. Valid: ${[...STRATEGIES].join(", ")}.`,
				warnings: [],
			};
		}
		const warnings: string[] = [];
		const effective = normalizeStrategy(token, rt.kind, rt.configName, warnings, {
			hasQuota: rt.quota !== undefined,
			quota: rt.quota,
		});
		const previous = rt.strategy;
		const result = writeBackStrategy(found.pool.name, effective);
		if ("error" in result) {
			return { ok: false, error: result.error, previous, effective, warnings };
		}
		rt.strategy = effective;
		found.pool.strategy = effective;
		return { ok: true, previous, effective, warnings, updated: result.updated };
	}

	async function setTrigger(
		ctx: ExtensionContext,
		provider: string | "global",
		key: keyof TriggerPolicy,
		value: boolean | undefined,
	): Promise<SetTriggerResult> {
		ensurePrepared(ctx);
		if (!TRIGGER_KEYS.includes(key as TriggerKey)) {
			return { ok: false, error: `"${String(key)}" is not a known trigger.` };
		}
		if (value !== undefined && typeof value !== "boolean") {
			return { ok: false, error: "trigger value must be true, false, or undefined (inherit)." };
		}
		const global = provider === "global" || provider === "" || provider === undefined;
		let found: { providerId: string; pool: ProviderConfig } | undefined;
		if (!global) {
			found = findPoolConfig(ctx, provider);
			if (!found) return { ok: false, error: `no pool named "${provider}".` };
		}
		const targetName = global ? null : found?.pool.name ?? null;
		const result = writeBackTriggers(targetName, key, value);
		if ("error" in result) return { ok: false, error: result.error };
		if (config) {
			if (global) {
				const nextValue = value === undefined ? DEFAULT_TRIGGERS[key] : value;
				config.triggers = { ...config.triggers, [key]: nextValue };
			} else if (found) {
				const pool = found.pool;
				if (value === undefined) {
					if (pool.triggers) {
						delete pool.triggers[key];
						if (Object.keys(pool.triggers).length === 0) delete pool.triggers;
					}
				} else {
					pool.triggers = { ...(pool.triggers ?? {}), [key]: value };
				}
			}
			for (const rt of runtimes.values()) {
				const poolCfg = config.providers.find((candidate) => candidate.name === rt.configName);
				rt.triggers = resolveTriggers(config.triggers, poolCfg?.triggers);
			}
		}
		return { ok: true, updated: result.updated };
	}

	async function setNotifications(
		ctx: ExtensionContext,
		level: NotificationLevel,
	): Promise<SetNotificationsResult> {
		if (level !== "all" && level !== "quiet" && level !== "silent") {
			return { ok: false, error: "notification level must be all, quiet, or silent." };
		}
		ensurePrepared(ctx);
		const result = writeBackNotifications(level);
		if ("error" in result) return { ok: false, error: result.error };
		if (config) config.notifications = level;
		return { ok: true, updated: result.updated };
	}

	async function setGlobalSetting(
		ctx: ExtensionContext,
		patch: Record<string, unknown>,
	): Promise<SetGlobalSettingResult> {
		ensurePrepared(ctx);
		const result = writeBackSettings(patch);
		if ("error" in result) return { ok: false, error: result.error };
		if (config && isRecord(patch)) {
			// The same rule the writer and the schema apply: a setting that was not written
			// must not be mirrored into the live config either.
			if (isValidSettingNumber(patch.maxRetries)) config.maxRetries = patch.maxRetries;
			if (isValidSettingNumber(patch.cooldownMs)) config.cooldownMs = patch.cooldownMs;
			if (isValidSettingNumber(patch.overloadedCooldownMs)) {
				config.overloadedCooldownMs = patch.overloadedCooldownMs;
			}
			if (
				patch.notifications === "all" ||
				patch.notifications === "quiet" ||
				patch.notifications === "silent"
			) {
				config.notifications = patch.notifications;
			}
			if (typeof patch.leases === "boolean") {
				config.leases = patch.leases;
				for (const rt of runtimes.values()) {
					const poolCfg = config.providers.find((candidate) => candidate.name === rt.configName);
					const effective = poolCfg?.leases ?? config.leases;
					if (rt.leases && !effective) releaseCurrentLease(rt);
					rt.leases = effective;
				}
			}
			if (typeof patch.useStoredLoginFirst === "boolean") {
				const changed = config.useStoredLoginFirst !== patch.useStoredLoginFirst;
				config.useStoredLoginFirst = patch.useStoredLoginFirst;
				if (changed && !paused) {
					await syncStoredLogins(ctx, true);
					await activate(ctx);
					renderQuotaFooter(ctx);
				}
			}
			if (typeof patch.showFullKeys === "boolean") {
				config.showFullKeys = patch.showFullKeys;
			}
			if (typeof patch.startupNotice === "boolean") {
				config.startupNotice = patch.startupNotice;
			}
			if (typeof patch.promptKeyName === "boolean") {
				config.promptKeyName = patch.promptKeyName;
			}
		}
		return { ok: true, updated: result.updated };
	}

	async function setProviderSetting(
		ctx: ExtensionContext,
		provider: string,
		patch: Record<string, unknown>,
	): Promise<SetGlobalSettingResult> {
		ensurePrepared(ctx);
		const found = findPoolConfig(ctx, provider);
		if (!found) return { ok: false, error: `no pool named "${provider}".` };
		let failure: string | undefined;
		let changed = false;
		const result = updateConfigFile((parsed) => {
			const providers = Array.isArray(parsed.providers)
				? (parsed.providers as Array<Record<string, unknown>>)
				: [];
			const target = providers.find(
				(candidate) => isRecord(candidate) && candidate.name === found.pool.name,
			);
			if (!target) {
				failure = `pool "${found.pool.name}" not found in config`;
				return false;
			}
			if ("leases" in patch) {
				if (typeof patch.leases !== "boolean") {
					failure = "leases must be true or false";
					return false;
				}
				if (target.leases !== patch.leases) {
					target.leases = patch.leases;
					changed = true;
				}
			}
			if ("takeoverOAuth" in patch) {
				if (typeof patch.takeoverOAuth !== "boolean") {
					failure = "takeoverOAuth must be true or false";
					return false;
				}
				// Keys pools only. An accounts pool has nothing to take over, the runtime
				// never reads this there, and the schema forbids it in that branch — so it is
				// refused, not persisted into a config the schema rejects.
				if (found.pool.kind === "oauth") {
					failure = "takeoverOAuth applies to keys pools only";
					return false;
				}
				if (target.takeoverOAuth !== patch.takeoverOAuth) {
					target.takeoverOAuth = patch.takeoverOAuth;
					changed = true;
				}
			}
			if ("useStoredLoginFirst" in patch) {
				const value = patch.useStoredLoginFirst;
				if (value !== undefined && typeof value !== "boolean") {
					failure = "useStoredLoginFirst must be true or false";
					return false;
				}
				// Keys pools only: an accounts pool has no `/login` API key to spend, and the
				// schema forbids the property in that branch — so it is refused, not persisted.
				if (found.pool.kind === "oauth") {
					failure = "useStoredLoginFirst applies to keys pools only";
					return false;
				}
				if (value === undefined) {
					if ("useStoredLoginFirst" in target) {
						delete target.useStoredLoginFirst;
						changed = true;
					}
				} else if (target.useStoredLoginFirst !== value) {
					target.useStoredLoginFirst = value;
					changed = true;
				}
			}
			if ("strategy" in patch) {
				if (typeof patch.strategy !== "string" || !STRATEGIES.has(patch.strategy)) {
					failure = `"${String(patch.strategy)}" is not a strategy`;
					return false;
				}
				if (patch.strategy === "failover") {
					if (target.strategy !== undefined) {
						delete target.strategy;
						changed = true;
					}
				} else if (target.strategy !== patch.strategy) {
					target.strategy = patch.strategy;
					changed = true;
				}
			}
			if ("quotaFooter" in patch) {
				if (typeof patch.quotaFooter !== "boolean") {
					failure = "quotaFooter must be true or false";
					return false;
				}
				const quota = target.quota;
				if (!isRecord(quota)) {
					failure = `provider "${found.pool.name}" has no quota block`;
					return false;
				}
				if (quota.footer !== patch.quotaFooter) {
					quota.footer = patch.quotaFooter;
					changed = true;
				}
			}
			if ("identityPath" in patch) {
				const raw = patch.identityPath;
				if (raw === undefined || raw === null || raw === "") {
					if ("identityPath" in target) {
						delete target.identityPath;
						changed = true;
					}
				} else {
					const validated = validateIdentityPath(raw);
					if (!validated.ok) {
						failure = `identityPath ${validated.reason}`;
						return false;
					}
					if (target.identityPath !== validated.path) {
						target.identityPath = validated.path;
						changed = true;
					}
				}
			}
			return changed;
		});
		if (failure) return { ok: false, error: failure };
		if ("error" in result) return { ok: false, error: result.error };
		if (result.updated > 0) await reloadAll(ctx);
		return { ok: true, updated: result.updated };
	}

	async function addKeysBulk(
		ctx: ExtensionContext,
		provider: string,
		keys: ReadonlyArray<ApiKey>,
	): Promise<AddEntriesResult> {
		ensurePrepared(ctx);
		const found = findPoolConfig(ctx, provider);
		if (found && found.pool.kind !== "keys") {
			return { ok: false, error: `"${found.pool.name}" is not a keys pool.`, added: 0 };
		}
		const name = found?.pool.name ?? String(provider ?? "").trim();
		if (!name) return { ok: false, error: "provider name is required.", added: 0 };
		const result = writeBackBulkKeys(name, keys);
		if ("error" in result) return { ok: false, error: result.error, added: 0 };
		if (result.updated > 0) await reloadAll(ctx);
		return { ok: true, added: result.updated, skipped: result.skipped };
	}

	async function captureOAuthAccount(
		ctx: ExtensionContext,
		provider: string,
		name?: string,
	): Promise<CaptureOAuthResult> {
		ensurePrepared(ctx);
		const found = findPoolConfig(ctx, provider);
		if (found && found.pool.kind !== "oauth") {
			return { ok: false, error: `"${found.pool.name}" is not an accounts pool.` };
		}
		const requested = String(provider ?? "").trim();
		if (!found && !requested) return { ok: false, error: "provider name is required." };
		const providerId = found?.providerId ?? resolveProviderId(ctx.modelRegistry, requested);
		const store = storeApi ?? credentialsStore(ctx.modelRegistry, ctx.ui);
		if (!store) {
			return {
				ok: false,
				error: "pi's credential store is unavailable in this build — cannot capture an account.",
			};
		}
		const stored = await readCredential(store, providerId);
		if (stored.kind !== "oauth") {
			return {
				ok: false,
				error:
					stored.kind === "absent"
						? `pi has no login for ${providerId}. Run /login first.`
						: stored.kind === "non-oauth"
							? `pi's stored credential for ${providerId} is not an OAuth login — nothing to capture.`
							: `could not read pi's credential for ${providerId} — ${stored.error}.`,
			};
		}
		const credential = stored.credential;
		if (!found) {
			const ensured = ensureProviderPool(requested, "oauth");
			if ("error" in ensured) return { ok: false, error: ensured.error };
		}
		const poolName = found?.pool.name ?? requested;
		const pool = found?.pool;
		const accounts = pool?.accounts ?? [];
		const identityPath = pool?.identityPath;
		let target: AccountEntry | undefined;
		const explicit = name !== undefined && name.trim() !== "" ? name.trim() : undefined;
		if (explicit) {
			const exact = accounts.find((account) => account.name === explicit);
			const insensitive = accounts.filter(
				(account) => account.name.toLowerCase() === explicit.toLowerCase(),
			);
			if (!exact && insensitive.length > 1) {
				return {
					ok: false,
					error: `"${explicit}" matches more than one account in ${poolName} (${insensitive.map((a) => a.name).join(", ")}).`,
				};
			}
			target = exact ?? insensitive[0];
		}
		if (target) {
			if (sameCredential(target.credential, credential)) {
				return { ok: true, action: "unchanged", name: target.name, updated: 0 };
			}
			const targetState = initAccountStates([target])[0];
			if (targetState) {
				const tripwire = checkTripwire({ target: targetState, credential, identityPath });
				if (!tripwire.ok) {
					return { ok: false, error: `refused to replace ${target.name}: ${tripwire.reason}` };
				}
			}
			const updated = writeBackPoolEntry(
				poolName,
				"update",
				{ name: target.name, credential, expected: target.credential },
				{ identityPath },
			);
			if ("error" in updated) return { ok: false, error: updated.error };
			if (updated.updated === 0) {
				return { ok: true, action: "unchanged", name: target.name, updated: 0 };
			}
			await reloadAll(ctx);
			return { ok: true, action: "updated", name: target.name, updated: updated.updated };
		}
		const duplicate = accounts.find((account) => sameCredential(account.credential, credential));
		if (duplicate) {
			return { ok: true, action: "unchanged", name: duplicate.name, updated: 0 };
		}
		const attribution = attributeCredential({
			credential,
			states: accounts,
			activeName: undefined,
			expectedName: undefined,
			installedByUs: false,
			identityPath,
		});
		if (attribution.kind === "ambiguous") {
			return {
				ok: false,
				error: `pi's current login for ${providerId} matches more than one account (${attribution.names.join(", ")}). Name the account explicitly, or set identityPath.`,
			};
		}
		if (attribution.kind === "match") {
			const existing = accounts[attribution.index];
			if (existing) {
				const targetState = initAccountStates([existing])[0];
				if (targetState) {
					const tripwire = checkTripwire({ target: targetState, credential, identityPath });
					if (!tripwire.ok) {
						return { ok: false, error: `refused to replace ${existing.name}: ${tripwire.reason}` };
					}
				}
				const updated = writeBackPoolEntry(
					poolName,
					"update",
					{ name: existing.name, credential, expected: existing.credential },
					{ identityPath },
				);
				if ("error" in updated) return { ok: false, error: updated.error };
				if (updated.updated === 0) {
					return { ok: true, action: "unchanged", name: existing.name, updated: 0 };
				}
				await reloadAll(ctx);
				return { ok: true, action: "updated", name: existing.name, updated: updated.updated };
			}
		}
		const autoLabel = accountNameLabel(credential, identityPath);
		const base =
			explicit ??
			(autoLabel && /^[A-Za-z0-9._@+-]{1,40}$/.test(autoLabel)
				? autoLabel
				: `account-${accounts.length + 1}`);
		const generated = uniquePoolEntryName(
			base,
			accounts.map((account) => account.name),
		);
		const added = writeBackPoolEntry(poolName, "add", {
			name: generated.name,
			credential,
		});
		if ("error" in added) return { ok: false, error: added.error };
		if (added.updated === 0) {
			return { ok: false, error: `nothing was added to ${poolName}.` };
		}
		await reloadAll(ctx);
		return {
			ok: true,
			action: "added",
			name: generated.name,
			updated: added.updated,
			adjusted: generated.adjusted,
		};
	}

	async function removeEntry(
		ctx: ExtensionContext,
		provider: string,
		name: string,
	): Promise<RemoveEntryResult> {
		ensurePrepared(ctx);
		const found = findPoolConfig(ctx, provider);
		if (!found) return { ok: false, error: `no pool named "${provider}".` };
		const entries: ReadonlyArray<{ name: string }> =
			found.pool.kind === "oauth" ? found.pool.accounts ?? [] : found.pool.keys ?? [];
		const matched = matchEntryStrict(entries, name);
		if (!matched.entry) {
			return {
				ok: false,
				error: matched.ambiguous
					? `"${name}" is ambiguous (${matched.names.join(", ")}).`
					: `no entry "${name}" in ${found.pool.name}.`,
			};
		}
		const removed = writeBackPoolEntry(found.pool.name, "remove", {
			name: matched.entry.name,
		});
		if ("error" in removed) return { ok: false, error: removed.error };
		if (removed.updated === 0) return { ok: false, error: `"${matched.entry.name}" was not removed.` };
		const cleared = clearExhausted(found.providerId, matched.entry.name);
		if (!cleared.ok) notifyStateError(cleared.error);
		rememberClearedExhausted(found.providerId, matched.entry.name);
		await reloadAll(ctx);
		trace(`remove ${found.pool.name} ${matched.entry.name}`);
		return { ok: true, name: matched.entry.name, updated: removed.updated };
	}

	async function renameEntry(
		ctx: ExtensionContext,
		provider: string,
		oldName: string,
		newName: string,
	): Promise<RenameEntryResult> {
		ensurePrepared(ctx);
		const found = findPoolConfig(ctx, provider);
		if (!found) return { ok: false, error: `no pool named "${provider}".` };
		const entries: ReadonlyArray<{ name: string }> =
			found.pool.kind === "oauth" ? found.pool.accounts ?? [] : found.pool.keys ?? [];
		const matched = matchEntryStrict(entries, oldName);
		if (!matched.entry) {
			return {
				ok: false,
				error: matched.ambiguous
					? `"${oldName}" is ambiguous (${matched.names.join(", ")}).`
					: `no entry "${oldName}" in ${found.pool.name}.`,
			};
		}
		const trimmed = typeof newName === "string" ? newName.trim() : "";
		if (!trimmed) return { ok: false, error: "Entry name cannot be empty." };
		if (trimmed === STORED_LOGIN_NAME) {
			return { ok: false, error: `"${STORED_LOGIN_NAME}" is reserved for pi's auth.json key.` };
		}
		const renamed = renamePoolEntry(found.pool.name, matched.entry.name, trimmed);
		if ("error" in renamed) return { ok: false, error: renamed.error };
		if (renamed.updated > 0) {
			const stateResult = renameStateEntry(found.providerId, matched.entry.name, renamed.name);
			if (!stateResult.ok) notifyStateError(stateResult.error);
			const providerState = state.providers[found.providerId];
			if (providerState) {
				if (providerState.active === matched.entry.name) providerState.active = renamed.name;
				if (providerState.exhausted && Object.hasOwn(providerState.exhausted, matched.entry.name)) {
					providerState.exhausted[renamed.name] = providerState.exhausted[matched.entry.name]!;
					delete providerState.exhausted[matched.entry.name];
				}
			}
			await reloadAll(ctx);
			trace(`rename ${found.pool.name} ${matched.entry.name} -> ${renamed.name}`);
		}
		return { ok: true, name: renamed.name, previousName: matched.entry.name, updated: renamed.updated };
	}

	async function moveEntry(
		ctx: ExtensionContext,
		provider: string,
		name: string,
		toIndex: number,
	): Promise<MoveEntryResult> {
		ensurePrepared(ctx);
		const found = findPoolConfig(ctx, provider);
		if (!found) return { ok: false, error: `no pool named "${provider}".` };
		const entries: ReadonlyArray<{ name: string }> =
			found.pool.kind === "oauth" ? found.pool.accounts ?? [] : found.pool.keys ?? [];
		const matched = matchEntryStrict(entries, name);
		if (!matched.entry) {
			return {
				ok: false,
				error: matched.ambiguous
					? `"${name}" is ambiguous (${matched.names.join(", ")}).`
					: `no entry "${name}" in ${found.pool.name}.`,
			};
		}
		const moved = movePoolEntry(found.pool.name, matched.entry.name, toIndex);
		if ("error" in moved) return { ok: false, error: moved.error };
		if (moved.updated > 0) {
			await reloadAll(ctx);
			trace(`move ${found.pool.name} ${matched.entry.name} -> index ${moved.index}`);
		}
		return { ok: true, name: matched.entry.name, index: moved.index, updated: moved.updated };
	}

	function discoverProviders(ctx: ExtensionContext): DiscoveredProviderInfo[] {
		ensurePrepared(ctx);
		syncExhaustion();
		const pools = config?.providers ?? [];
		const allIds = new Set<string>(listAllRegisteredProviders(ctx));
		const providerConfigById = new Map<string, ProviderConfig>();
		for (const pool of pools) {
			const resolved = resolveProviderId(ctx.modelRegistry, pool.name);
			allIds.add(resolved);
			if (!providerConfigById.has(resolved)) providerConfigById.set(resolved, pool);
			if (!providerConfigById.has(pool.name)) providerConfigById.set(pool.name, pool);
		}
		const now = Date.now();
		const poolItems: DiscoveredProviderInfo[] = [];
		const loggedInItems: DiscoveredProviderInfo[] = [];
		for (const providerId of allIds) {
			const pool = providerConfigById.get(providerId);
			const rt = runtimes.get(providerId);
			let status: { configured?: boolean; source?: string; label?: string } | undefined;
			try {
				status = ctx.modelRegistry.getProviderAuthStatus(providerId) as
					| { configured?: boolean; source?: string; label?: string }
					| undefined;
			} catch {
				status = undefined;
			}
			const loggedIn =
				status?.configured === true &&
				status.source !== "fallback" &&
				status.label !== "-";
			if (!pool && !loggedIn) continue;
			const provider = ctx.modelRegistry.getProvider(providerId);
			const authKind: DiscoveredProviderInfo["authKind"] =
				provider?.auth?.apiKey && provider?.auth?.oauth
					? "dual"
					: provider?.auth?.oauth
						? "oauth"
						: provider?.auth?.apiKey
							? "api_key"
							: pool?.kind === "oauth"
								? "oauth"
								: pool?.kind === "keys"
									? "api_key"
									: "none";
			const entriesCount =
				pool?.kind === "oauth" ? pool.accounts?.length ?? 0 : pool?.keys?.length ?? 0;
			const stateExhausted = Object.keys(state.providers[providerId]?.exhausted ?? {}).length;
			const login = rt?.storedLogin;
			const exhaustedCount = rt
				? rt.keys.filter((key) => key.exhausted !== undefined).length + (login?.exhausted !== undefined ? 1 : 0)
				: stateExhausted;
			const liveCount = rt
				? rt.keys.filter((key) => isAvailable(key, now)).length + (loginCanServe(rt, now) ? 1 : 0)
				: Math.max(0, entriesCount - stateExhausted);
			const allEntries = rt ? [...rt.keys, ...(login ? [login] : [])] : [];
			let rateLimitedCount = 0;
			let cooldownCount = 0;
			for (const entry of allEntries) {
				const bench = classifyBench(entry, now);
				if (bench === undefined) continue;
				if (bench.kind === "rate-limited") rateLimitedCount += 1;
				else cooldownCount += 1;
			}
			const activeEntry = rt?.installed === undefined ? undefined : entryNamed(rt, rt.installed.name);
			const activeName =
				activeEntry !== undefined ? (activeEntry === login ? STORED_LOGIN_SHORT : activeEntry.name) : undefined;
			const item: DiscoveredProviderInfo = {
				providerId,
				hasPool: Boolean(pool),
				loggedIn,
				authKind,
				liveCount,
				exhaustedCount,
			};
			if (rateLimitedCount > 0) item.rateLimitedCount = rateLimitedCount;
			if (cooldownCount > 0) item.cooldownCount = cooldownCount;
			if (pool) {
				item.poolName = pool.name;
				item.poolKind = pool.kind;
			}
			if (activeName !== undefined) item.activeName = activeName;
			if (activeEntry !== undefined) {
				item.activeSource = activeEntry === login ? "login" : "pool";
				if (rt?.kind === "keys") {
					item.activeMasked =
						config?.showFullKeys === true ? activeEntry.value : maskKey(activeEntry.value);
				}
			}
			if (pool) poolItems.push(item);
			else loggedInItems.push(item);
		}
		poolItems.sort((a, b) => a.providerId.localeCompare(b.providerId));
		loggedInItems.sort((a, b) => a.providerId.localeCompare(b.providerId));
		return [...poolItems, ...loggedInItems];
	}

	const controller: KeyGateController = {
		async prepare(ctx) {
			ensurePrepared(ctx);
			syncExhaustion();
			await syncStoredLogins(ctx, false);
		},
		getConfig() {
			return config;
		},
		getState() {
			return state;
		},
		getRuntimes() {
			return runtimes;
		},
		isPaused() {
			return paused;
		},
		findPool(ctx, provider) {
			ensurePrepared(ctx);
			return findPoolConfig(ctx, provider);
		},
		reloadAll,
		resetAll,
		pinEntry,
		enableExhausted,
		setStrategy,
		setTrigger,
		setNotifications,
		setGlobalSetting,
		setProviderSetting,
		addKeysBulk,
		captureOAuthAccount,
		removeEntry,
		renameEntry,
		moveEntry,
		refreshQuota,
		seedQuotaFromCache: () => seedQuotaFromCache(),
		quotaErrorFor(providerId, entryName) {
			return probes?.lastResult(providerId, entryName)?.error;
		},
		discoverProviders,
		listAllRegisteredProviders,
	};

	return controller;
}

export default function keyGateExtension(pi: ExtensionAPI): void {
	const controller = createKeyGateController(pi);
	let commandsModule: Promise<typeof import("./commands.ts")> | undefined;
	const loadCommands = (): Promise<typeof import("./commands.ts")> =>
		(commandsModule ??= import("./commands.ts"));
	let completionConfig: { providers: ProviderConfig[]; at: number } | undefined;
	const fallbackCompletionProviders = (now = Date.now()): ProviderConfig[] => {
		if (completionConfig && now - completionConfig.at < 5_000) return completionConfig.providers;
		const providers = loadConfig().providers;
		completionConfig = { providers, at: now };
		return providers;
	};
	pi.registerCommand("keygate", {
		description: COMMAND_DESCRIPTION,
		getArgumentCompletions: async (prefix) => {
			const { commandCompletions } = await loadCommands();
			return commandCompletions(prefix, controller.getConfig()?.providers ?? fallbackCompletionProviders());
		},
		handler: async (args, ctx) => {
			const { handleKeyGateCommand } = await loadCommands();
			const openTui = async (tuiCtx: ExtensionContext, tuiController: KeyGateController): Promise<void> => {
				const { openKeyGateTui } = await import("./tui.ts");
				await openKeyGateTui(tuiCtx, tuiController);
			};
			await handleKeyGateCommand(args, ctx, controller, openTui);
		},
	});
}
