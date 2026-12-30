// tui.ts — full-fledged 3-tab /keygate TUI (Pools · Triggers · Settings).
//
// Pure, exported seams (list building, entry badges, row models, rendering) are unit
// tested; the component only maps keys to state changes. Every action — key import,
// file import, removal — runs in a rounded card inside the one `ctx.ui.custom` mount:
// pi never swaps in a built-in dialog and the frame never flashes.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	decodeKittyPrintable,
	matchesKey,
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	defaultConfig,
	loadBulkKeysFromFile,
	parseBulkKeys,
	STRATEGIES,
	uniquePoolEntryName,
	updateConfigFile,
	type BulkKeyParseResult,
} from "./config.ts";
import type { DiscoveredProviderInfo, KeyGateController, ProviderRuntime } from "./index.ts";
import { maskKey } from "./notification.ts";
import { formatRemaining, sanitizeErrorText } from "./quota.ts";
import { classifyBench, type BenchKind } from "./rotation.ts";
import type {
	ApiKey,
	KeyGateConfig,
	KeyGateState,
	NotificationLevel,
	OAuthCredential,
	PoolKind,
	ProviderConfig,
	RotationStrategy,
} from "./types.ts";
import { STORED_LOGIN_ALIASES, STORED_LOGIN_LABEL, STORED_LOGIN_NAME } from "./types.ts";

/** Row hint for a pool key whose name is one the controller also reads as pi's `/login` key. */
const POOL_KEY_NAMED_LIKE_LOGIN = "Shares reserved auth.json name";

// ---------------------------------------------------------------------------
// Tabs, triggers and other fixed vocabularies
// ---------------------------------------------------------------------------

export const TUI_TABS = ["pools", "triggers", "settings"] as const;
export type TuiTab = (typeof TUI_TABS)[number];

const TAB_LABELS: Record<TuiTab, string> = { pools: "Pools", triggers: "Triggers", settings: "Settings" };

export const TRIGGER_KEYS = ["quota", "rateLimit", "authError", "refreshFailed"] as const;
export type TriggerKey = (typeof TRIGGER_KEYS)[number];
export type TriggerOverride = boolean | undefined;

const TRIGGER_LABELS: Record<TriggerKey, string> = {
	quota: "Credit / quota exhausted",
	rateLimit: "Rate limit (429)",
	authError: "Auth error (401 / 403)",
	refreshFailed: "OAuth refresh failed",
};
const TRIGGER_HINTS: Record<TriggerKey, string> = {
	quota: "Balance or quota depleted",
	rateLimit: "Too many requests",
	authError: "Invalid or revoked key",
	refreshFailed: "Token renewal rejected",
};

const NOTIFICATION_LEVELS = ["all", "quiet", "silent"] as const;
const NOTIFICATION_HINTS: Record<NotificationLevel, string> = {
	all: "All rotations",
	quiet: "Failures only",
	// Pool exhaustion is never gated (`notifyExhausted`), so silent is not "None".
	silent: "Exhaustion only",
};

const STRATEGY_ORDER = ["failover", "round-robin", "stalest-first", "random", "quota-first"] as const;
const STRATEGY_HINTS: Record<string, string> = {
	failover: "Sticky; keeps prompt cache",
	"round-robin": "Cycles; resets prompt cache",
	// `pickStalest` orders by the earliest `credential.expires`, not by last use.
	"stalest-first": "Expiry; resets prompt cache",
	random: "Random; resets prompt cache",
	"quota-first": "Quota; resets prompt cache",
};

export type AuthKind = "api_key" | "oauth" | "dual" | "none";
const AUTH_LABELS: Record<AuthKind, string> = {
	api_key: "API key",
	oauth: "OAuth",
	dual: "API key + OAuth",
	none: "Unknown auth",
};

export type StatusTone = "success" | "warning" | "error" | "info";
export interface TuiStatus {
	tone: StatusTone;
	text: string;
}

export interface TuiTheme {
	fg(color: string, text: string): string;
	bold?(text: string): string;
	/** Optional selected-row fill; Pi themes expose `bg("selectedBg", text)`. */
	bg?(color: "selectedBg", text: string): string;
}

export interface TuiHost {
	requestRender(): void;
	terminal?: { rows: number };
}

export interface RenderOptions {
	width: number;
	height: number;
	theme: TuiTheme;
	/** Full frame height when `height` is a body budget; decides between inner cards and one shell. */
	frameHeight?: number;
	/** Frame-degradation switches; a body renderer keeps the full layout by default. */
	headings?: boolean;
	spacers?: boolean;
	collapse?: boolean;
}

// ---------------------------------------------------------------------------
// Pools tab model
// ---------------------------------------------------------------------------

export interface DiscoveredProviderItem {
	providerId: string;
	poolName?: string;
	hasPool: boolean;
	poolKind?: PoolKind;
	authKind: AuthKind;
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

/** Only providers with a keygate pool or an existing pi login, pools first. */
export function buildPoolListItems(items: ReadonlyArray<DiscoveredProviderItem>): DiscoveredProviderItem[] {
	const byId = new Map<string, DiscoveredProviderItem>();
	for (const item of items ?? []) {
		if (!item || typeof item.providerId !== "string" || item.providerId === "") continue;
		if (!item.hasPool && !item.loggedIn) continue;
		const existing = byId.get(item.providerId);
		if (!existing || (!existing.hasPool && item.hasPool)) byId.set(item.providerId, item);
	}
	const byName = (a: DiscoveredProviderItem, b: DiscoveredProviderItem) =>
		a.providerId.localeCompare(b.providerId, undefined, { sensitivity: "base" });
	const all = [...byId.values()];
	return [...all.filter((item) => item.hasPool).sort(byName), ...all.filter((item) => !item.hasPool).sort(byName)];
}

export type EntryState = "live" | "cooldown" | "exhausted";

export interface EntryView {
	name: string;
	kind: PoolKind;
	/** `••••last4` for API keys; empty for OAuth accounts. */
	masked: string;
	/** OAuth accounts: expiry wording. Never a token. */
	expiry: string;
	state: EntryState;
	/** Active temporary bench classification when `state === "cooldown"`. */
	benchKind?: BenchKind;
	/** Exhausted reason or remaining cooldown. */
	reason: string;
	active: boolean;
	pinned: boolean;
	exhausted: boolean;
	/** pi's own `/login` key: shown for reference, never pinned or removed. */
	readOnly?: boolean;
	/** Qualifier for a read-only row: what it is doing, and how to change that. */
	hint?: string;
}

function sanitizeReason(raw: unknown): string {
	return sanitizeErrorText(String(raw ?? ""))
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
}

function expiryLabel(credential: OAuthCredential | undefined, now: number): string {
	if (!credential) return "no credential";
	const expires = credential.expires;
	if (typeof expires !== "number" || !Number.isFinite(expires)) return "";
	if (expires > now) return `expires in ${formatRemaining(expires - now)}`;
	return typeof credential.refresh === "string" && credential.refresh.trim().length > 0
		? "auto-refresh"
		: "expired";
}

interface EntryInput {
	name: string;
	kind: PoolKind;
	value: string;
	credential: OAuthCredential | undefined;
	exhausted: { at: number; reason: string; status?: number } | undefined;
	benchUntil: number;
	benchKind?: BenchKind;
	active: boolean;
	pinned: boolean;
	now: number;
	/** Local display only: reveal the full API key instead of masking it. */
	showFullKeys?: boolean;
	/** Row qualifier for a pool entry the user could mistake for pi's `/login` key. */
	hint?: string;
}

function toEntryView(input: EntryInput): EntryView {
	let state: EntryState = "live";
	let reason = "";
	let benchKind: BenchKind | undefined;
	if (input.exhausted !== undefined) {
		state = "exhausted";
		reason = sanitizeReason(input.exhausted.reason);
	} else if (input.benchUntil > input.now) {
		state = "cooldown";
		benchKind = input.benchKind;
		const remaining = formatRemaining(input.benchUntil - input.now);
		if (benchKind === "overloaded") reason = `overloaded · ${remaining}`;
		else if (benchKind === "quota") reason = `quota · ${remaining}`;
		else reason = remaining;
	}
	return {
		name: input.name,
		kind: input.kind,
		masked:
			input.kind === "keys" && input.value !== ""
				? input.showFullKeys === true
					? input.value
					: maskKey(input.value)
				: "",
		expiry: input.kind === "oauth" ? expiryLabel(input.credential, input.now) : "",
		state,
		...(benchKind === undefined ? {} : { benchKind }),
		reason,
		active: input.active,
		pinned: input.pinned,
		exhausted: state === "exhausted",
		...(input.hint === undefined ? {} : { hint: input.hint }),
	};
}

// ---------------------------------------------------------------------------
// Snapshot and view state
// ---------------------------------------------------------------------------

export interface TuiSnapshot {
	now: number;
	config: KeyGateConfig;
	state: KeyGateState;
	paused: boolean;
	runtimes: ReadonlyMap<string, ProviderRuntime>;
	pools: DiscoveredProviderItem[];
	allProviders: string[];
	authKinds: ReadonlyMap<string, AuthKind>;
}

export type PoolsMode = "list" | "detail" | "add" | "kind";

export type ImportMode = "paste" | "file" | "single" | "raw";

/** An in-shell dialog card; nothing leaves the `/keygate` frame while one is open. */
export type TuiDialog =
	| { kind: "import-mode"; provider: string; creating: boolean; selected: number }
	| { kind: "bulk-paste"; provider: string; buffer: string; back?: TuiDialog }
	| { kind: "bulk-raw"; provider: string; buffer: string; back?: TuiDialog }
	| { kind: "import-file"; provider: string; buffer: string; back?: TuiDialog }
	| { kind: "single-key-name"; provider: string; buffer: string; back?: TuiDialog }
	| { kind: "single-key"; provider: string; buffer: string; name?: string; back?: TuiDialog }
	| { kind: "rename-entry"; provider: string; entry: string; buffer: string }
	| { kind: "confirm-remove"; provider: string; entry: string };

export interface TuiViewState {
	tab: TuiTab;
	poolsMode: PoolsMode;
	selected: number;
	detailProvider: string | undefined;
	detailSelected: number;
	addFilter: string;
	addSelected: number;
	kindProvider: string | undefined;
	kindSelected: number;
	triggersSelected: number;
	triggersProvider: number;
	settingsSelected: number;
	settingsProvider: number;
	/** Active pick-and-drop reorder state inside Pool Detail. */
	reordering?: { provider: string; entry: string; fromIndex: number; targetIndex: number };
	editing: { rowId: string; buffer: string } | undefined;
	dialog: TuiDialog | undefined;
	status: TuiStatus | undefined;
}

export function createViewState(): TuiViewState {
	return {
		tab: "pools",
		poolsMode: "list",
		selected: 0,
		detailProvider: undefined,
		detailSelected: 0,
		addFilter: "",
		addSelected: 0,
		kindProvider: undefined,
		kindSelected: 0,
		triggersSelected: 0,
		triggersProvider: 0,
		settingsSelected: 0,
		settingsProvider: 0,
		reordering: undefined,
		editing: undefined,
		dialog: undefined,
		status: undefined,
	};
}

function emptySnapshot(): TuiSnapshot {
	return {
		now: 0,
		config: defaultConfig(),
		state: { version: 1, providers: {} },
		paused: false,
		runtimes: new Map(),
		pools: [],
		allProviders: [],
		authKinds: new Map(),
	};
}

/** Pool config for a provider id, preferring the name pi resolved during discovery. */
export function poolFor(snapshot: TuiSnapshot, providerId: string): ProviderConfig | undefined {
	const providers = snapshot.config.providers ?? [];
	const item = snapshot.pools.find((candidate) => candidate.providerId === providerId);
	const wanted = (item?.poolName ?? providerId).toLowerCase();
	return providers.find((pool) => pool.name.toLowerCase() === wanted || pool.name.toLowerCase() === providerId.toLowerCase());
}

export function providerPools(snapshot: TuiSnapshot): ProviderConfig[] {
	return [...(snapshot.config.providers ?? [])].sort((a, b) =>
		a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
	);
}

/** Entries of a pool with masked secrets and status badges; runtime first, config as fallback. */
export function buildEntryViews(snapshot: TuiSnapshot, providerId: string, now: number): EntryView[] {
	const runtime = snapshot.runtimes.get(providerId);
	const pool = poolFor(snapshot, providerId);
	const persisted = snapshot.state.providers?.[providerId]?.exhausted ?? {};
	const showFullKeys = snapshot.config.showFullKeys === true;

	if (runtime) {
		const onLogin = runtime.installed?.name === STORED_LOGIN_NAME;
		const rows = (runtime.keys ?? []).map((entry) => {
			const bench = classifyBench(entry, now);
			return toEntryView({
				name: entry.name,
				kind: runtime.kind,
				value: entry.value ?? "",
				credential: entry.credential,
				exhausted: entry.exhausted,
				benchUntil: bench?.until ?? 0,
				benchKind: bench?.kind,
				active: !onLogin && runtime.installed?.name === entry.name,
				pinned: !onLogin && runtime.pinned === true && runtime.installed?.name === entry.name,
				hint: STORED_LOGIN_ALIASES.includes(entry.name) ? POOL_KEY_NAMED_LIKE_LOGIN : undefined,
				showFullKeys,
				now,
			});
		});
		// pi's own /login key is not a pool entry: it is listed first, read-only.
		const login = runtime.kind === "keys" ? runtime.storedLogin : undefined;
		if (login === undefined) return rows;
		const loginBench = classifyBench(login, now);
		return [
			{
				...toEntryView({
					name: STORED_LOGIN_LABEL,
					kind: "keys",
					value: login.value ?? "",
					credential: undefined,
					exhausted: login.exhausted,
					benchUntil: loginBench?.until ?? 0,
					benchKind: loginBench?.kind,
					active: runtime.installed?.name === STORED_LOGIN_NAME,
					pinned: false,
					showFullKeys,
					now,
				}),
				readOnly: true,
				hint: login.exhausted !== undefined ? undefined : "Primary source",
			},
			...rows,
		];
	}
	if (!pool) return [];
	// Without a runtime keygate installed nothing for this provider; a persisted `active`
	// is only the entry the next pick resumes from, never one in effect.
	const entries: ReadonlyArray<ApiKey | { name: string; credential?: OAuthCredential }> =
		pool.kind === "oauth" ? (pool.accounts ?? []) : (pool.keys ?? []);
	return entries.map((entry) =>
		toEntryView({
			name: entry.name,
			kind: pool.kind,
			value: "value" in entry ? entry.value : "",
			credential: "credential" in entry ? entry.credential : undefined,
			exhausted: persisted[entry.name],
			benchUntil: 0,
			active: false,
			pinned: false,
			hint: STORED_LOGIN_ALIASES.includes(entry.name) ? POOL_KEY_NAMED_LIKE_LOGIN : undefined,
			showFullKeys,
			now,
		}),
	);
}

export interface AddCandidate {
	providerId: string;
	custom: boolean;
	loggedIn: boolean;
	authKind: AuthKind;
}

/** Registered providers without a pool, filtered by substring; unknown ids become a custom row. */
export function addCandidates(snapshot: TuiSnapshot, filter: string): AddCandidate[] {
	const query = filter.trim().toLowerCase();
	const pooled = new Set(
		snapshot.pools.filter((item) => item.hasPool).map((item) => item.providerId.toLowerCase()),
	);
	const loggedIn = new Set(
		snapshot.pools.filter((item) => item.loggedIn && !item.hasPool).map((item) => item.providerId),
	);
	const seen = new Set<string>();
	const matches: AddCandidate[] = [];
	for (const id of snapshot.allProviders) {
		const lower = id.toLowerCase();
		if (pooled.has(lower) || seen.has(lower)) continue;
		seen.add(lower);
		if (query !== "" && !lower.includes(query)) continue;
		matches.push({
			providerId: id,
			custom: false,
			loggedIn: loggedIn.has(id),
			authKind: snapshot.authKinds.get(id) ?? "none",
		});
	}
	matches.sort((a, b) => {
		const rank = (candidate: AddCandidate) => (query !== "" && candidate.providerId.toLowerCase().startsWith(query) ? 0 : 1);
		return rank(a) - rank(b) || a.providerId.localeCompare(b.providerId, undefined, { sensitivity: "base" });
	});
	const customId = filter.trim().replace(/\s+/g, "-");
	if (customId !== "" && !seen.has(customId.toLowerCase()) && !pooled.has(customId.toLowerCase())) {
		matches.push({ providerId: customId, custom: true, loggedIn: false, authKind: "none" });
	}
	return matches;
}

export interface PoolKindChoice {
	kinds: readonly PoolKind[];
	defaultKind: PoolKind;
	summary: string;
}

/** Which pool kinds a provider can use; `river` only uses API keys. */
export function poolKindOptions(snapshot: TuiSnapshot, providerId: string): PoolKindChoice {
	if (providerId.toLowerCase() === "river") {
		return { kinds: ["keys"], defaultKind: "keys", summary: "river authenticates with API keys" };
	}
	switch (snapshot.authKinds.get(providerId) ?? "none") {
		case "oauth":
			return { kinds: ["oauth"], defaultKind: "oauth", summary: `${providerId} signs in with OAuth` };
		case "api_key":
			return { kinds: ["keys"], defaultKind: "keys", summary: `${providerId} authenticates with API keys` };
		case "dual":
			return {
				kinds: ["keys", "oauth"],
				defaultKind: "keys",
				summary: `${providerId} supports API keys and OAuth accounts`,
			};
		default:
			return {
				kinds: ["keys", "oauth"],
				defaultKind: "keys",
				summary: `unknown auth support for ${providerId} — pick a pool kind`,
			};
	}
}

// ---------------------------------------------------------------------------
// Tab and trigger transitions
// ---------------------------------------------------------------------------

export function cycleTab(tab: TuiTab, direction: 1 | -1): TuiTab {
	const index = TUI_TABS.indexOf(tab);
	const next = (index + direction + TUI_TABS.length) % TUI_TABS.length;
	return TUI_TABS[next] ?? "pools";
}

/** Per-provider override cycle: inherit → ON → OFF → inherit. */
export function cycleTriggerOverride(current: TriggerOverride): TriggerOverride {
	return current === undefined ? true : current === true ? false : undefined;
}

export function formatTriggerOverride(globalValue: boolean, override: TriggerOverride): string {
	if (override === undefined) return `Inherit (${globalValue ? "ON" : "OFF"})`;
	return override ? "ON" : "OFF";
}

export interface TriggerRow {
	scope: "global" | "provider";
	provider: string | undefined;
	key: TriggerKey;
	label: string;
	hint: string;
	override: TriggerOverride;
	effective: boolean;
}

export function triggerRows(snapshot: TuiSnapshot, view: TuiViewState): TriggerRow[] {
	return triggerRowsFor(snapshot, providerPools(snapshot)[view.triggersProvider]);
}

/** The same rows for one named pool (or none): what a queued action re-reads its row from. */
function triggerRowsFor(snapshot: TuiSnapshot, pool: ProviderConfig | undefined): TriggerRow[] {
	const globals = snapshot.config.triggers;
	const rows: TriggerRow[] = TRIGGER_KEYS.map((key) => ({
		scope: "global",
		provider: undefined,
		key,
		label: TRIGGER_LABELS[key],
		hint: TRIGGER_HINTS[key],
		override: undefined,
		effective: globals[key] === true,
	}));
	if (!pool) return rows;
	for (const key of TRIGGER_KEYS) {
		const override = pool.triggers?.[key];
		rows.push({
			scope: "provider",
			provider: pool.name,
			key,
			label: TRIGGER_LABELS[key],
			hint: TRIGGER_HINTS[key],
			override,
			effective: override ?? globals[key] === true,
		});
	}
	return rows;
}

// ---------------------------------------------------------------------------
// Settings rows
// ---------------------------------------------------------------------------

export type SettingsAction =
	| { type: "number"; id: "maxRetries" | "cooldownMs" | "overloadedCooldownMs"; unit: "count" | "seconds"; min: number; max: number }
	| { type: "cycle-notifications" }
	| { type: "toggle-global-leases" }
	| { type: "cycle-strategy"; options: readonly RotationStrategy[] }
	| { type: "cycle-provider-leases" }
	| { type: "toggle-takeover-oauth" }
	| { type: "toggle-quota-footer" }
	| { type: "toggle-global-login-first" }
	| { type: "cycle-provider-login-first" }
	| { type: "toggle-global-show-full-keys" }
	| { type: "toggle-global-startup-notice" }
	| { type: "toggle-global-prompt-key-name" }
	| { type: "none"; reason: string };

export type ValueTone = "success" | "muted" | "dim" | "text";

export interface SettingsRow {
	section: "global" | "provider";
	id: string;
	label: string;
	hint: string;
	value: string;
	tone: ValueTone;
	action: SettingsAction;
}

/**
 * The strategies a pool can actually run. `stalest-first` orders accounts by token expiry
 * (a keys pool has none) and `quota-first` needs a quota block; a pool that could not run
 * them is never offered them, instead of being handed a setting that silently degrades.
 */
export function strategyOptions(pool?: { kind?: PoolKind; quota?: unknown }): RotationStrategy[] {
	return STRATEGY_ORDER.filter((strategy): strategy is RotationStrategy => {
		if (!STRATEGIES.has(strategy)) return false;
		if (pool?.kind === "keys" && strategy === "stalest-first") return false;
		if (pool !== undefined && pool.quota === undefined && strategy === "quota-first") return false;
		return true;
	});
}

export function settingsRows(snapshot: TuiSnapshot, view: TuiViewState): SettingsRow[] {
	return settingsRowsFor(snapshot, providerPools(snapshot)[view.settingsProvider]);
}

/** The same rows for one named pool (or none): what a queued action re-reads its row from. */
function settingsRowsFor(snapshot: TuiSnapshot, pool: ProviderConfig | undefined): SettingsRow[] {
	const config = snapshot.config;
	// Shown exactly, never rounded: an editor that shows `2 s` for 1500 ms misreports the config.
	const seconds = (ms: number) => `${ms / 1000} s`;
	const rows: SettingsRow[] = [
		{
			section: "global",
			id: "maxRetries",
			label: "Max retries",
			hint: "Failover attempts per turn",
			value: String(config.maxRetries),
			tone: "text",
			action: { type: "number", id: "maxRetries", unit: "count", min: 0, max: Number.MAX_SAFE_INTEGER },
		},
		{
			section: "global",
			id: "cooldownMs",
			label: "Cooldown",
			hint: "Pause duration after error",
			value: seconds(config.cooldownMs),
			tone: "text",
			action: { type: "number", id: "cooldownMs", unit: "seconds", min: 0, max: SETTING_SECONDS_MAX },
		},
		{
			section: "global",
			id: "overloadedCooldownMs",
			label: "Overload cooldown",
			hint: "Backoff on 529 responses",
			value: seconds(config.overloadedCooldownMs),
			tone: "text",
			action: { type: "number", id: "overloadedCooldownMs", unit: "seconds", min: 0, max: SETTING_SECONDS_MAX },
		},
	];

	const level = config.notifications ?? "all";
	rows.push({
		section: "global",
		id: "notifications",
		label: "Notifications",
		hint: NOTIFICATION_HINTS[level],
		value: level,
		tone: level === "silent" ? "muted" : "text",
		action: { type: "cycle-notifications" },
	});
	rows.push({
		section: "global",
		id: "leases",
		label: "Multi-window leases",
		hint: "Isolate keys per window",
		value: config.leases ? "ON" : "OFF",
		tone: config.leases ? "success" : "muted",
		action: { type: "toggle-global-leases" },
	});
	const loginFirst = config.useStoredLoginFirst ?? true;
	rows.push({
		section: "global",
		id: "useStoredLoginFirst",
		label: "Prioritize auth.json",
		hint: "Use auth.json before pool",
		value: loginFirst ? "ON" : "OFF",
		tone: loginFirst ? "success" : "muted",
		action: { type: "toggle-global-login-first" },
	});
	const showFullKeys = config.showFullKeys === true;
	rows.push({
		section: "global",
		id: "showFullKeys",
		label: "Show full keys",
		hint: "Display unmasked in TUI",
		value: showFullKeys ? "ON" : "OFF",
		tone: showFullKeys ? "success" : "muted",
		action: { type: "toggle-global-show-full-keys" },
	});
	const startupNotice = config.startupNotice === true;
	rows.push({
		section: "global",
		id: "startupNotice",
		label: "Startup notice",
		hint: "Show summary on startup",
		value: startupNotice ? "ON" : "OFF",
		tone: startupNotice ? "success" : "muted",
		action: { type: "toggle-global-startup-notice" },
	});
	const promptKeyName = config.promptKeyName === true;
	rows.push({
		section: "global",
		id: "promptKeyName",
		label: "Prompt for key name",
		hint: "Ask for label on add key",
		value: promptKeyName ? "ON" : "OFF",
		tone: promptKeyName ? "success" : "muted",
		action: { type: "toggle-global-prompt-key-name" },
	});

	if (!pool) return rows;

	const strategy = pool.strategy ?? "failover";
	rows.push({
		section: "provider",
		id: "strategy",
		label: "Strategy",
		hint: STRATEGY_HINTS[strategy] ?? "",
		value: strategy,
		tone: "text",
		action: { type: "cycle-strategy", options: strategyOptions(pool) },
	});
	const leases = pool.leases;
	rows.push({
		section: "provider",
		id: "leases",
		label: "Leases",
		hint: "Isolate keys per window",
		value: leases === undefined ? formatTriggerOverride(config.leases, undefined) : leases ? "ON" : "OFF",
		tone: leases === undefined ? "dim" : leases ? "success" : "muted",
		action: { type: "cycle-provider-leases" },
	});
	// Takeover OAuth exists for keys pools only: an accounts pool has nothing to take over,
	// the runtime never reads it there, and the schema forbids it in that branch.
	if (pool.kind !== "oauth") {
		const takeover = pool.takeoverOAuth === true;
		rows.push({
			section: "provider",
			id: "takeoverOAuth",
			label: "Takeover OAuth",
			hint: "Override saved OAuth",
			value: takeover ? "ON" : "OFF",
			tone: takeover ? "success" : "muted",
			action: { type: "toggle-takeover-oauth" },
		});
	}
	// pi's /login key exists for keys pools only (same reason as Takeover OAuth).
	if (pool.kind !== "oauth") {
		const loginOverride = pool.useStoredLoginFirst;
		rows.push({
			section: "provider",
			id: "useStoredLoginFirst",
			label: "Prioritize auth.json",
			hint: "Use auth.json before pool",
			value: loginOverride === undefined ? formatTriggerOverride(loginFirst, undefined) : loginOverride ? "ON" : "OFF",
			tone: loginOverride === undefined ? "dim" : loginOverride ? "success" : "muted",
			action: { type: "cycle-provider-login-first" },
		});
	}
	const quota = pool.quota;
	rows.push({
		section: "provider",
		id: "quotaFooter",
		label: "Quota footer",
		hint: quota ? "Show usage bar in footer" : "Requires quota config",
		value: !quota ? "—" : quota.footer === true ? "ON" : "OFF",
		tone: !quota ? "dim" : quota.footer === true ? "success" : "muted",
		action: quota ? { type: "toggle-quota-footer" } : { type: "none", reason: `${pool.name} has no quota block in pi-keygate.json.` },
	});
	return rows;
}

/** Largest whole number of seconds whose milliseconds stay a safe integer. */
const SETTING_SECONDS_MAX = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
const UNBOUNDED_SETTING = 1_000_000_000_000;
/**
 * The range the editor accepts, in the unit it edits. The config and schema accept any
 * non-negative whole number, so the editor must too; an unbounded top is said in words.
 */
function numberRange(min: number, max: number, unit: "count" | "seconds"): string {
	const suffix = unit === "seconds" ? " s" : "";
	return max >= UNBOUNDED_SETTING ? `${min} or more${suffix}` : `${min}–${max}${suffix}`;
}
/** Parse an edited numeric field; returns undefined for anything out of range. */
export function parseSettingNumber(raw: string, action: Extract<SettingsAction, { type: "number" }>): number | undefined {
	const text = raw.trim();
	if (!/^\d+$/.test(text)) return undefined;
	const value = Number(text);
	if (!Number.isSafeInteger(value) || value < action.min || value > action.max) return undefined;
	return action.unit === "seconds" ? value * 1000 : value;
}

// ---------------------------------------------------------------------------
// Bulk import feedback
// ---------------------------------------------------------------------------

/** Counts only — never echoes key material. */
export function formatBulkSummary(counts: {
	added: number;
	duplicates: number;
	invalid: number;
	skipped?: number;
}): string {
	const extra: string[] = [];
	if (counts.duplicates > 0) extra.push(`${counts.duplicates} duplicate${counts.duplicates === 1 ? "" : "s"} skipped`);
	if ((counts.skipped ?? 0) > 0) {
		const skipped = counts.skipped ?? 0;
		extra.push(`${skipped} collision${skipped === 1 ? "" : "s"} skipped`);
	}
	if (counts.invalid > 0) extra.push(`${counts.invalid} invalid`);
	if (counts.added === 0) {
		return extra.length === 0 ? "No keys found" : `No keys added · ${extra.join(" · ")}`;
	}
	const head = `Added ${counts.added} key${counts.added === 1 ? "" : "s"}`;
	return extra.length === 0 ? head : `${head} · ${extra.join(" · ")}`;
}

// ---------------------------------------------------------------------------
// Rendering primitives
// ---------------------------------------------------------------------------

const ELLIPSIS = "…";
const WIDE_PAD = 2;
const NARROW_PAD = 1;
/** Below this height the frame keeps one shell and drops its inner cards. */
const CARDS_MIN_HEIGHT = 18;
/** From this height on, cards keep a blank row above and below their content. */
const ROOMY_MIN_HEIGHT = 28;
/** Smallest card lane that still holds the compact grid. */
const CARD_MIN_WIDTH = 52;
/** Below this card lane the compact grid replaces the wide columns. */
const MID_GRID_WIDTH = 64;
const COLUMN_GAP = 2;
const MARKER_WIDTH = 2;
/** Strokes kept between a card caption and its note. */
const MIN_FILL = 3;
const STATUS_ICON: Record<StatusTone, string> = { success: "✓", warning: "!", error: "✗", info: "›" };

/** Frame geometry in terminal cells: every drawn line is exactly `width` wide. */
interface Geometry {
	width: number;
	pad: number;
	lane: number;
	card: number;
	cards: boolean;
	compact: boolean;
}

function geometry(width: number, cardsAllowed: boolean): Geometry {
	const frame = Math.max(1, Math.floor(width));
	const pad = frame >= 76 ? WIDE_PAD : NARROW_PAD;
	const lane = Math.max(0, frame - 2 - pad * 2);
	const inner = Math.max(0, lane - 2 - pad * 2);
	const cards = cardsAllowed && inner >= CARD_MIN_WIDTH;
	return { width: frame, pad, lane, card: cards ? inner : lane, cards, compact: cards && inner < MID_GRID_WIDTH };
}

function strong(theme: TuiTheme, text: string): string {
	return theme.bold ? theme.bold(text) : text;
}

/** One styled fragment; fragments are measured as plain text before anything is painted. */
interface Piece {
	text: string;
	color?: string;
	bold?: boolean;
}

function plain(text: string): Piece {
	return { text };
}

function paint(theme: TuiTheme, pieces: readonly Piece[]): string {
	let out = "";
	for (const piece of pieces) {
		if (piece.text === "") continue;
		const colored = piece.color === undefined ? piece.text : theme.fg(piece.color, piece.text);
		out += piece.bold === true ? strong(theme, colored) : colored;
	}
	return out;
}

function piecesText(pieces: readonly Piece[]): string {
	let out = "";
	for (const piece of pieces) out += piece.text;
	return out;
}

/** Untrusted display text: no terminal sequences, no control characters, no stray newlines. */
function cleanText(value: unknown): string {
	return stripTerminalSequences(String(value ?? ""))
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Truncate on cell boundaries; Pi closes its ellipsis with a reset, plain text must stay plain. */
function clipText(text: string, columns: number): string {
	const clipped = truncateToWidth(text, columns, ELLIPSIS);
	return text.includes("\u001b") ? clipped : clipped.replaceAll("\u001b[0m", "");
}

function fitText(text: string, columns: number): string {
	if (columns <= 0) return "";
	return visibleWidth(text) <= columns ? text : clipText(text, columns);
}

/** Keep the visible tail of a query or draft, right beside the caret. */
function tailText(text: string, columns: number): string {
	if (columns <= 0) return "";
	const width = visibleWidth(text);
	return width <= columns ? text : sliceByColumn(text, width - columns, columns, true);
}

/** Last line of defence: make a lane exactly `columns` wide. Measured lanes are already exact. */
function exact(text: string, columns: number): string {
	if (columns <= 0) return "";
	const width = visibleWidth(text);
	if (width === columns) return text;
	if (width < columns) return `${text}${" ".repeat(columns - width)}`;
	return clipText(text, columns);
}

function clamp(value: number, low: number, high: number): number {
	if (high <= low) return low;
	return Math.min(high, Math.max(low, value));
}

function wrap(value: number, count: number): number {
	return count <= 0 ? 0 : ((value % count) + count) % count;
}

/** Word-wrap plain text; a word longer than the lane is cut on cell boundaries. */
function wrapText(text: string, width: number): string[] {
	if (width <= 0) return [""];
	const lines: string[] = [];
	let current = "";
	for (const word of text.split(/\s+/).filter((part) => part !== "")) {
		const candidate = current === "" ? word : `${current} ${word}`;
		if (visibleWidth(candidate) <= width) {
			current = candidate;
			continue;
		}
		if (current !== "") lines.push(current);
		let rest = word;
		while (visibleWidth(rest) > width) {
			lines.push(sliceByColumn(rest, 0, width, true));
			rest = sliceByColumn(rest, width, visibleWidth(rest) - width, true);
		}
		current = rest;
	}
	if (current !== "") lines.push(current);
	return lines.length > 0 ? lines : [""];
}

/** Wrap display text on fixed column boundaries, never dropping or truncating a character. */
function wrapColumns(text: string, columns: number): string[] {
	if (text === "") return [];
	const width = Math.max(1, Math.floor(columns));
	const total = visibleWidth(text);
	if (total <= width) return [text];
	const lines: string[] = [];
	let offset = 0;
	while (offset < total) {
		const chunk = sliceByColumn(text, offset, width, true);
		if (chunk === "") break;
		lines.push(chunk);
		offset += Math.max(1, visibleWidth(chunk));
	}
	return lines.length > 0 ? lines : [text];
}

/** Continuation lines for a wrapped display value, indented inside a card row. */
function wrappedKeyPieces(text: string, columns: number): (readonly Piece[])[] {
	return wrapColumns(text, columns).map((line) => [plain("    "), { text: line, color: "muted" }]);
}

// ---------------------------------------------------------------------------
// Shell and cards: rounded outer shell, rounded inner cards, thin inset rules
// ---------------------------------------------------------------------------

interface RailNote {
	text: string;
	pieces: readonly Piece[];
	/** Provider names and scroll positions survive caption shortening. */
	keep?: boolean;
}

function dimNote(text: string): RailNote {
	return { text, pieces: [{ text, color: "dim" }] };
}

function shellEdge(geo: Geometry, theme: TuiTheme, side: "top" | "bottom"): string {
	const strokes = "─".repeat(Math.max(0, geo.width - 2));
	const left = side === "top" ? "╭" : "╰";
	const right = side === "top" ? "╮" : "╯";
	return theme.fg("border", `${left}${strokes}${right}`);
}

/** Shell content: `│` + pad + lane + pad + `│`, exactly `width` cells with both rails. */
function shellLine(geo: Geometry, theme: TuiTheme, lane: string): string {
	const pad = " ".repeat(geo.pad);
	return `${theme.fg("border", "│")}${pad}${exact(lane, geo.lane)}${pad}${theme.fg("border", "│")}`;
}

function blankLane(geo: Geometry): string {
	return " ".repeat(Math.max(0, geo.lane));
}

function blankCard(geo: Geometry): string {
	return " ".repeat(Math.max(0, geo.card));
}

function cardLine(theme: TuiTheme, color: string, geo: Geometry, content: string): string {
	const pad = " ".repeat(geo.pad);
	return `${theme.fg(color, "│")}${pad}${exact(content, geo.card)}${pad}${theme.fg(color, "│")}`;
}

function fitRail(
	inner: number,
	title: string | undefined,
	note: RailNote | undefined,
): { title: string; note: RailNote | undefined } {
	let fitted = title ?? "";
	if (visibleWidth(fitted) + 3 > inner) fitted = fitText(fitted, Math.max(1, inner - 3));
	if (note === undefined || note.text === "") return { title: fitted, note: undefined };
	const leftWidth = (text: string): number => (text === "" ? 1 : visibleWidth(text) + 3);
	const rightWidth = (candidate: RailNote): number => visibleWidth(candidate.text) + 3;
	let shown = note;
	if (leftWidth(fitted) + rightWidth(shown) + MIN_FILL > inner && shown.keep === true) {
		const room = inner - rightWidth(shown) - MIN_FILL - 3;
		fitted = room >= 2 ? fitText(fitted, room) : "";
	}
	if (leftWidth(fitted) + rightWidth(shown) + MIN_FILL > inner) {
		const room = inner - leftWidth(fitted) - MIN_FILL - 3;
		if (room < 2) return { title: fitted, note: undefined };
		const text = fitText(shown.text, room);
		shown = { text, pieces: [{ text, color: shown.pieces[0]?.color }], keep: shown.keep };
	}
	return { title: fitted, note: shown };
}

/** `╭─ Title ` + fill + optional ` Note ` + `─╮`, or `╰` + fill + optional note + `╯`. */
function cardRail(
	theme: TuiTheme,
	color: string,
	side: "top" | "bottom",
	width: number,
	title: string | undefined,
	note: RailNote | undefined,
): string {
	const inner = Math.max(0, width - 2);
	const parts = fitRail(inner, title, note);
	const leftWidth = parts.title === "" ? 1 : visibleWidth(parts.title) + 3;
	const rightWidth = parts.note === undefined ? 0 : visibleWidth(parts.note.text) + 3;
	const pieces: Piece[] = [{ text: side === "top" ? "╭" : "╰", color }];
	if (parts.title === "") {
		pieces.push({ text: "─", color });
	} else {
		pieces.push({ text: "─", color }, plain(" "), { text: parts.title, color: "text", bold: true }, plain(" "));
	}
	pieces.push({ text: "─".repeat(Math.max(0, inner - leftWidth - rightWidth)), color });
	if (parts.note !== undefined) {
		pieces.push(plain(" "), ...parts.note.pieces, plain(" "), { text: "─", color });
	}
	pieces.push({ text: side === "top" ? "╮" : "╯", color });
	return exact(paint(theme, pieces), width);
}

// ---------------------------------------------------------------------------
// Columns: measured fields, shared grids, narrow single-lane rows
// ---------------------------------------------------------------------------

interface Field {
	width: number;
	build: (width: number) => readonly Piece[];
	align?: "left" | "right";
}

function field(width: number, build: (width: number) => readonly Piece[], align?: "left" | "right"): Field {
	return align === undefined ? { width, build } : { width, build, align };
}

function textField(width: number, text: string, color?: string, bold = false): Field {
	return field(width, (available) => [{ text: fitText(text, available), color, bold }]);
}

/** Marker column plus one field per column; nothing shifts when the cursor moves. */
function fieldRow(fields: readonly Field[], selected: boolean, gap = COLUMN_GAP, marker = "▸ "): Piece[] {
	const pieces: Piece[] = [{ text: selected ? marker : "  ", color: selected ? "accent" : undefined }];
	for (const [index, item] of fields.entries()) {
		if (index > 0) pieces.push(plain(" ".repeat(gap)));
		const built = item.build(item.width);
		const text = piecesText(built);
		const shown = visibleWidth(text) <= item.width ? built : [{ text: fitText(text, item.width) }];
		const missing = Math.max(0, item.width - visibleWidth(piecesText(shown)));
		if (item.align === "right" && missing > 0) pieces.push(plain(" ".repeat(missing)));
		pieces.push(...shown);
		if (item.align !== "right" && missing > 0) pieces.push(plain(" ".repeat(missing)));
	}
	return pieces;
}

/** Width of the fields from `from` on, gaps included. */
function spanWidth(fields: readonly number[], from: number): number {
	let total = 0;
	for (const [index, width] of fields.entries()) {
		if (index < from) continue;
		total += (index > from ? COLUMN_GAP : 0) + width;
	}
	return total;
}

function fitFields(sum: number, base: readonly number[], shrink: readonly { index: number; max: number }[]): number[] {
	const widths = [...base];
	let budget = base.reduce((total, width) => total + width, 0) - sum;
	for (const step of shrink) {
		if (budget <= 0) break;
		const current = widths[step.index] ?? 0;
		const cut = Math.min(step.max, budget, Math.max(0, current - 1));
		widths[step.index] = current - cut;
		budget -= cut;
	}
	const last = widths.length - 1;
	if (budget > 0) widths[last] = Math.max(0, (widths[last] ?? 0) - budget);
	if (budget < 0) widths[last] = (widths[last] ?? 0) - budget;
	return widths;
}

type Grid = "pools" | "detail" | "picker" | "kind";

/** Column widths for a card lane: the 88-column grid, reclaimed, or the compact grid. */
function gridFields(grid: Grid, card: number, compact: boolean, oauth = false, showFullKeys = false): number[] {
	const sum = (count: number): number => card - MARKER_WIDTH - COLUMN_GAP * (count - 1);
	if (grid === "pools") {
		return compact
			? fitFields(sum(3), [13, 5, 28], [])
			: fitFields(sum(4), [15, 9, 22, 22], [{ index: 0, max: 4 }, { index: 2, max: 9999 }, { index: 3, max: 9999 }]);
	}
	if (grid === "detail") {
		if (compact) {
			return fitFields(sum(3), oauth ? [14, 14, 18] : showFullKeys ? [14, 28, 18] : [14, 8, 24], []);
		}
		return fitFields(
			sum(3),
			oauth ? [18, 22, 30] : showFullKeys ? [16, 32, 24] : [18, 14, 38],
			[{ index: 2, max: 9999 }],
		);
	}
	if (grid === "picker") {
		return compact ? fitFields(sum(2), [21, 27], []) : fitFields(sum(2), [34, 38], [{ index: 0, max: 10 }, { index: 1, max: 9999 }]);
	}
	return compact ? fitFields(sum(2), [21, 27], []) : fitFields(sum(2), [22, 50], [{ index: 1, max: 9999 }]);
}

/** Wide form grid: label, description and the room a value needs. */
const FORM_COLUMNS: readonly number[] = [24, 27, 16];

/** Form columns with their gap: tight frames close the gaps before a description is cut short. */
function formGrid(card: number, compact: boolean): { widths: number[]; gap: number } {
	if (compact) return { widths: fitFields(card - MARKER_WIDTH - COLUMN_GAP, [32, 16], []), gap: COLUMN_GAP };
	const natural = FORM_COLUMNS.reduce((total, width) => total + width, 0);
	// The value column can spare one cell; past that the gaps close before a description is cut short.
	const gap = card - MARKER_WIDTH - natural + 1 >= COLUMN_GAP * 2 ? COLUMN_GAP : 1;
	// The value keeps room for `[inherit → ON]`; the description gives way only after it does.
	const widths = fitFields(card - MARKER_WIDTH - gap * 2, FORM_COLUMNS, [{ index: 2, max: 1 }, { index: 1, max: 9999 }]);
	// Extra room belongs to the description, not the short value column.
	const preferredValue = FORM_COLUMNS[2] ?? 16;
	const extra = Math.max(0, (widths[2] ?? 0) - preferredValue);
	if (extra > 0) {
		widths[1] = (widths[1] ?? 0) + extra;
		widths[2] = (widths[2] ?? 0) - extra;
	}
	return { widths, gap };
}

interface NarrowCell {
	text: string;
	pieces?: readonly Piece[];
	color?: string;
	bold?: boolean;
	/** Never truncated: the column drops whole when the lane cannot hold it. */
	whole?: boolean;
	/** Smallest width kept while truncating (a status word, a count). */
	min?: number;
	/** Higher sheds first when the group does not fit. */
	sheds?: number;
}

interface NarrowEntry {
	selected: boolean;
	marker?: string;
	cells: readonly NarrowCell[];
}

/** One lane-wide row from a fixed column layout; every column start is stable. */
function narrowRow(widths: readonly number[], entry: NarrowEntry): Piece[] {
	const pieces: Piece[] = [{ text: entry.selected ? (entry.marker ?? "▸ ") : "  ", color: entry.selected ? "accent" : undefined }];
	let first = true;
	for (const [index, cell] of entry.cells.entries()) {
		const width = widths[index] ?? 0;
		if (width <= 0) continue;
		if (!first) pieces.push(plain(" "));
		first = false;
		const kept = cell.pieces !== undefined && visibleWidth(piecesText(cell.pieces)) <= width;
		const shown: Piece[] = kept
			? [...(cell.pieces ?? [])]
			: [{ text: fitText(cell.text, width), color: cell.pieces?.[0]?.color ?? cell.color, bold: cell.bold }];
		pieces.push(...shown);
		const missing = width - visibleWidth(piecesText(shown));
		if (missing > 0) pieces.push(plain(" ".repeat(missing)));
	}
	return pieces;
}

/** Column widths for a narrow group: weak columns truncate first, whole columns drop last. */
function narrowWidths(lane: number, entries: readonly NarrowEntry[]): number[] {
	const columns = entries.reduce((most, entry) => Math.max(most, entry.cells.length), 0);
	const widths: number[] = [];
	const floors: number[] = [];
	const sheds: number[] = [];
	const whole: boolean[] = [];
	for (let index = 0; index < columns; index += 1) {
		let natural = 0;
		let floor = 1;
		let order = 0;
		let fixed = true;
		for (const entry of entries) {
			const cell = entry.cells[index];
			if (cell === undefined) continue;
			natural = Math.max(natural, visibleWidth(cell.text));
			floor = Math.max(floor, cell.min ?? 1);
			order = Math.max(order, cell.sheds ?? 0);
			if (cell.whole !== true) fixed = false;
		}
		widths.push(natural);
		floors.push(Math.min(floor, Math.max(natural, 1)));
		sheds.push(order);
		whole.push(fixed);
	}
	const total = (): number => {
		let sum = MARKER_WIDTH;
		let first = true;
		for (const width of widths) {
			if (width <= 0) continue;
			sum += (first ? 0 : 1) + width;
			first = false;
		}
		return sum;
	};
	const order = widths.map((_, index) => index).sort((a, b) => (sheds[b] ?? 0) - (sheds[a] ?? 0) || a - b);
	let over = total() - lane;
	for (const index of order) {
		if (over <= 0) break;
		if (whole[index] === true) {
			widths[index] = 0;
			over = total() - lane;
			continue;
		}
		const width = widths[index] ?? 0;
		const cut = Math.min(over, Math.max(0, width - (floors[index] ?? 1)));
		widths[index] = width - cut;
		over -= cut;
	}
	for (let index = widths.length - 1; index >= 0 && over > 0; index -= 1) {
		const width = widths[index] ?? 0;
		const cut = Math.min(over, width);
		widths[index] = width - cut;
		over -= cut;
	}
	return widths;
}

/** Rows for a narrow group; a column that drops here drops for every row of the group. */
function narrowRows(lane: number, entries: readonly NarrowEntry[]): Row[] {
	const widths = narrowWidths(lane, entries);
	return entries.map((entry) => ({ selected: entry.selected, pieces: narrowRow(widths, entry) }));
}

function keycap(key: string, primary = false): Piece[] {
	return [
		{ text: "[", color: "border" },
		{ text: key, color: "accent", bold: primary },
		{ text: "]", color: "border" },
	];
}

function pill(kind: "on" | "off" | "inherit", effective = false): { text: string; pieces: Piece[] } {
	if (kind === "inherit") {
		const state = effective ? "ON" : "OFF";
		return {
			text: `[inherit → ${state}]`,
			pieces: [
				{ text: "[", color: "border" },
				{ text: "inherit → ", color: "muted" },
				{ text: state, color: effective ? "success" : "muted" },
				{ text: "]", color: "border" },
			],
		};
	}
	const on = kind === "on";
	return {
		text: on ? "[ON]" : "[OFF]",
		pieces: [
			{ text: "[", color: "border" },
			{ text: on ? "ON" : "OFF", color: on ? "success" : "muted" },
			{ text: "]", color: "border" },
		],
	};
}

// ---------------------------------------------------------------------------
// Body model: groups of logical rows, windowed around the focus
// ---------------------------------------------------------------------------

interface Row {
	pieces: readonly Piece[];
	selected: boolean;
	/** Extra lines belonging to this row (same focus/selection), e.g. a wrapped full key. */
	continuation?: readonly (readonly Piece[])[];
}

function rowHeight(row: Row): number {
	return 1 + (row.continuation?.length ?? 0);
}

function totalRowHeight(rows: readonly Row[]): number {
	let total = 0;
	for (const row of rows) total += rowHeight(row);
	return total;
}

interface Group {
	title: string;
	note?: RailNote;
	heading?: readonly Piece[];
	/** Content rows drawn above the data rows (a summary line, a search field). */
	lead?: readonly (readonly Piece[])[];
	rows: readonly Row[];
	/** Index of the focused row inside `rows`; `-1` when the group takes no selection. */
	focus: number;
	/** True for the group that holds the focus, the one card with the accent rail. */
	focused: boolean;
	/** Content rows shown instead of data rows when the group has none. */
	empty?: readonly (readonly Piece[])[];
}

interface Context {
	left: readonly Piece[];
	right?: readonly Piece[];
}

interface Board {
	groups: readonly Group[];
	context?: Context;
}

interface BodyFlags {
	headings: boolean;
	spacers: boolean;
	collapse: boolean;
	/** One blank row inside each card rail, above and below its content. */
	pad: boolean;
}

type Surface = "pools" | "detail" | "add" | "kind" | "triggers" | "settings" | TuiDialog["kind"];

function surfaceOf(view: TuiViewState): Surface {
	if (view.dialog !== undefined) return view.dialog.kind;
	if (view.tab === "triggers") return "triggers";
	if (view.tab === "settings") return "settings";
	switch (view.poolsMode) {
		case "detail":
			return "detail";
		case "add":
			return "add";
		case "kind":
			return "kind";
		default:
			return "pools";
	}
}

function isCollapsed(group: Group, collapse: boolean): boolean {
	return collapse && !group.focused && group.rows.length > 0;
}

function groupFixed(group: Group, geo: Geometry, headings: boolean, collapse: boolean, pad: boolean): number {
	const collapsed = isCollapsed(group, collapse);
	const rails = geo.cards ? 2 : 1;
	const heading = headings && group.heading !== undefined && !collapsed ? 2 : 0;
	const extras = collapsed ? 0 : (group.lead?.length ?? 0) + (group.rows.length === 0 ? (group.empty?.length ?? 0) : 0);
	const padding = pad && geo.cards && !collapsed ? 2 : 0;
	return rails + heading + extras + padding;
}

/** Body height with the focused group keeping one row and the other panels at their caption. */
function minimumHeight(groups: readonly Group[], geo: Geometry, headings: boolean, spacers: boolean): number {
	let total = spacers ? Math.max(0, groups.length - 1) : 0;
	for (const group of groups) {
		const collapsed = !group.focused && group.rows.length > 0;
		const focused = group.focus >= 0 ? group.rows[group.focus] : group.rows[0];
		const minimum = focused === undefined ? 0 : rowHeight(focused);
		total += groupFixed(group, geo, headings, true, false) + (collapsed ? 0 : minimum);
	}
	return total;
}

function allocateLines(groups: readonly Group[], slots: number, collapse: boolean): number[] {
	const budgets = groups.map(() => 0);
	const usedRows = groups.map(() => 0);
	const order = groups
		.map((_, index) => index)
		.sort((a, b) => Number(groups[b]?.focused === true) - Number(groups[a]?.focused === true) || a - b);
	let remaining = slots;
	let progress = true;
	while (remaining > 0 && progress) {
		progress = false;
		for (const index of order) {
			if (remaining <= 0) break;
			const group = groups[index];
			if (group === undefined || (collapse && !group.focused)) continue;
			const next = group.rows[usedRows[index] ?? 0];
			if (next === undefined) continue;
			const height = rowHeight(next);
			if (height > remaining) continue;
			budgets[index] = (budgets[index] ?? 0) + height;
			usedRows[index] = (usedRows[index] ?? 0) + 1;
			remaining -= height;
			progress = true;
		}
	}
	return budgets;
}

interface RowWindow {
	rows: readonly Row[];
	hiddenAbove: number;
	hiddenBelow: number;
}

function windowRows(rows: readonly Row[], focus: number, lineBudget: number): RowWindow {
	const budget = Math.max(0, Math.floor(lineBudget));
	if (rows.length === 0 || budget === 0) return { rows: [], hiddenAbove: 0, hiddenBelow: rows.length };
	const unit = rows.every((row) => rowHeight(row) === 1);
	if (unit) {
		const shown = Math.min(budget, rows.length);
		const start = focus >= 0 ? clamp(focus - Math.floor(shown / 2), 0, Math.max(0, rows.length - shown)) : 0;
		return { rows: rows.slice(start, start + shown), hiddenAbove: start, hiddenBelow: rows.length - start - shown };
	}
	const focusIndex = clamp(focus >= 0 ? focus : 0, 0, rows.length - 1);
	const focusRow = rows[focusIndex];
	if (focusRow === undefined) return { rows: [], hiddenAbove: 0, hiddenBelow: rows.length };
	let start = focusIndex;
	let end = focusIndex;
	let used = rowHeight(focusRow);
	while (used < budget) {
		const beforeRow = start > 0 ? rows[start - 1] : undefined;
		const afterRow = end + 1 < rows.length ? rows[end + 1] : undefined;
		const before = beforeRow === undefined ? Number.POSITIVE_INFINITY : rowHeight(beforeRow);
		const after = afterRow === undefined ? Number.POSITIVE_INFINITY : rowHeight(afterRow);
		const preferBefore = beforeRow !== undefined && (afterRow === undefined || focusIndex - start <= end - focusIndex);
		const fitsBefore = beforeRow !== undefined && used + before <= budget;
		const fitsAfter = afterRow !== undefined && used + after <= budget;
		if (preferBefore && fitsBefore) {
			start -= 1;
			used += before;
		} else if (fitsAfter) {
			end += 1;
			used += after;
		} else if (fitsBefore) {
			start -= 1;
			used += before;
		} else {
			break;
		}
	}
	return { rows: rows.slice(start, end + 1), hiddenAbove: start, hiddenBelow: rows.length - end - 1 };
}

function moreNote(arrow: "↑" | "↓", count: number, tight: boolean): RailNote {
	const text = tight ? `${arrow}${count}` : `${arrow} ${count} more`;
	return { text, pieces: [{ text, color: "dim" }] };
}

function joinNotes(left: RailNote | undefined, right: RailNote | undefined): RailNote | undefined {
	if (left === undefined) return right;
	if (right === undefined) return left;
	return {
		text: `${left.text}  ${right.text}`,
		pieces: [...left.pieces, { text: "  ", color: "dim" }, ...right.pieces],
		keep: left.keep === true || right.keep === true,
	};
}

function paintRowPieces(theme: TuiTheme, geo: Geometry, pieces: readonly Piece[], selected: boolean): string {
	const content = exact(paint(theme, pieces), geo.card);
	return selected ? (theme.bg?.("selectedBg", content) ?? content) : content;
}

function paintRow(theme: TuiTheme, geo: Geometry, row: Row): string {
	return paintRowPieces(theme, geo, row.pieces, row.selected);
}

function drawCard(
	group: Group,
	geo: Geometry,
	theme: TuiTheme,
	shown: RowWindow | undefined,
	headings: boolean,
	collapsed: boolean,
	pad: boolean,
): string[] {
	const color = group.focused ? "borderAccent" : "borderMuted";
	const tight = geo.lane < 70;
	const hiddenAbove = shown?.hiddenAbove ?? 0;
	const hiddenBelow = shown?.hiddenBelow ?? 0;
	const topNote = joinNotes(group.note, hiddenAbove > 0 ? moreNote("↑", hiddenAbove, tight) : undefined);
	const lines: string[] = [cardRail(theme, color, "top", geo.lane, group.title, topNote)];
	if (!collapsed) {
		const content: string[] = [];
		if (pad) content.push(blankCard(geo));
		if (headings && group.heading !== undefined) {
			content.push(exact(paint(theme, group.heading), geo.card));
			content.push(theme.fg("borderMuted", "─".repeat(Math.max(0, geo.card))));
		}
		for (const row of group.lead ?? []) content.push(exact(paint(theme, row), geo.card));
		if (group.rows.length === 0) for (const row of group.empty ?? []) content.push(exact(paint(theme, row), geo.card));
		for (const row of shown?.rows ?? []) {
			content.push(paintRow(theme, geo, row));
			for (const line of row.continuation ?? []) content.push(paintRowPieces(theme, geo, line, row.selected));
		}
		if (pad) content.push(blankCard(geo));
		for (const line of content) lines.push(cardLine(theme, color, geo, line));
	}
	lines.push(cardRail(theme, color, "bottom", geo.lane, undefined, hiddenBelow > 0 ? moreNote("↓", hiddenBelow, tight) : undefined));
	return lines;
}

function drawSection(
	group: Group,
	geo: Geometry,
	theme: TuiTheme,
	shown: RowWindow | undefined,
	collapsed: boolean,
): string[] {
	const hiddenAbove = shown?.hiddenAbove ?? 0;
	const hiddenBelow = shown?.hiddenBelow ?? 0;
	const scroll =
		hiddenAbove > 0 || hiddenBelow > 0
			? [hiddenAbove > 0 ? `↑${hiddenAbove}` : "", hiddenBelow > 0 ? `↓${hiddenBelow}` : ""].filter((part) => part !== "").join(" ")
			: undefined;
	const scrollNote: RailNote | undefined = scroll === undefined ? undefined : { text: scroll, pieces: [{ text: scroll, color: "dim" }] };
	// A `keep` note names what Enter acts on (the selected provider). It outranks the scroll
	// count and is never dropped: the caption yields room for it first, as the card rail does.
	const kept = group.note?.keep === true ? group.note : undefined;
	const fits = (title: string, note: RailNote): boolean => visibleWidth(title) + 2 + visibleWidth(note.text) <= geo.lane;
	let title = group.title;
	let note: RailNote | undefined;
	if (kept !== undefined) {
		note = joinNotes(kept, scrollNote) ?? kept;
		if (!fits(title, note) && scrollNote !== undefined && fits(title, kept)) note = kept;
		if (!fits(title, note) && visibleWidth(note.text) + 2 + 4 <= geo.lane) title = fitText(title, geo.lane - 2 - visibleWidth(note.text));
		if (!fits(title, note)) note = undefined;
	} else {
		note = scrollNote ?? group.note;
		if (note !== undefined && !fits(title, note)) note = undefined;
	}
	const caption: Piece[] = [{ text: title, color: "muted" }];
	if (note !== undefined) {
		const padCells = geo.lane - visibleWidth(title) - visibleWidth(note.text);
		caption.push(plain(" ".repeat(padCells)), ...note.pieces);
	}
	const lines: string[] = [exact(paint(theme, caption), geo.lane)];
	if (collapsed) return lines;
	for (const row of group.lead ?? []) lines.push(exact(paint(theme, row), geo.lane));
	if (group.rows.length === 0) for (const row of group.empty ?? []) lines.push(exact(paint(theme, row), geo.lane));
	for (const row of shown?.rows ?? []) {
		lines.push(paintRow(theme, geo, row));
		for (const line of row.continuation ?? []) lines.push(paintRowPieces(theme, geo, line, row.selected));
	}
	return lines;
}

function drawBody(groups: readonly Group[], geo: Geometry, theme: TuiTheme, budget: number, flags: BodyFlags): string[] {
	if (budget <= 0 || groups.length === 0) return [];
	let headings = flags.headings;
	let spacers = flags.spacers;
	let collapse = flags.collapse;
	let pad = flags.pad;
	const visible = groups.map(() => true);
	const fixed = (): number => {
		let total = spacers ? Math.max(0, visible.filter(Boolean).length - 1) : 0;
		for (const [index, group] of groups.entries()) {
			if (visible[index] === true) total += groupFixed(group, geo, headings, collapse, pad);
		}
		return total;
	};
	while (fixed() > budget) {
		if (pad) {
			pad = false;
			continue;
		}
		if (headings) {
			headings = false;
			continue;
		}
		if (!collapse) {
			collapse = true;
			continue;
		}
		if (spacers) {
			spacers = false;
			continue;
		}
		let drop = -1;
		for (const [index, group] of groups.entries()) if (visible[index] === true && !group.focused) drop = index;
		if (drop < 0) break;
		visible[drop] = false;
	}
	const kept: Group[] = [];
	for (const [index, group] of groups.entries()) if (visible[index] === true) kept.push(group);
	const budgets = allocateLines(kept, Math.max(0, budget - fixed()), collapse);
	const lines: string[] = [];
	for (const [index, group] of kept.entries()) {
		if (index > 0 && spacers) lines.push(blankLane(geo));
		const collapsed = isCollapsed(group, collapse);
		const shown = collapsed ? undefined : windowRows(group.rows, group.focus, budgets[index] ?? totalRowHeight(group.rows));
		const drawn = geo.cards
			? drawCard(group, geo, theme, shown, headings, collapsed, pad)
			: drawSection(group, geo, theme, shown, collapsed);
		lines.push(...drawn);
	}
	return lines.slice(0, budget);
}

// ---------------------------------------------------------------------------
// Pools tab boards
// ---------------------------------------------------------------------------

function poolKindLabel(kind: PoolKind | undefined, compact: boolean): string {
	if (kind === "oauth") return "OAuth";
	return compact ? "keys" : "API keys";
}

interface CountPart {
	text: string;
	color: string;
}

function entryCountParts(counts: {
	idle: number;
	rateLimited: number;
	cooldown: number;
	exhausted: number;
}): CountPart[] {
	const parts: CountPart[] = [];
	if (counts.idle > 0) parts.push({ text: `${counts.idle} idle`, color: "success" });
	if (counts.rateLimited > 0) parts.push({ text: `${counts.rateLimited} rate limited`, color: "warning" });
	if (counts.cooldown > 0) parts.push({ text: `${counts.cooldown} cooldown`, color: "warning" });
	if (counts.exhausted > 0) parts.push({ text: `${counts.exhausted} exhausted`, color: "muted" });
	return parts;
}

function joinCountPieces(parts: readonly CountPart[]): Piece[] {
	const pieces: Piece[] = [];
	for (const [index, part] of parts.entries()) {
		if (index > 0) pieces.push({ text: " · ", color: "dim" });
		pieces.push({ text: part.text, color: part.color });
	}
	return pieces;
}

function itemCountParts(item: DiscoveredProviderItem): CountPart[] {
	return entryCountParts({
		idle: item.liveCount,
		rateLimited: item.rateLimitedCount ?? 0,
		cooldown: item.cooldownCount ?? 0,
		exhausted: item.exhaustedCount,
	});
}

function splitCountParts(parts: readonly CountPart[], available: number): { shown: CountPart[]; overflow: CountPart[] } {
	if (parts.length === 0) return { shown: [], overflow: [] };
	const shown: CountPart[] = [parts[0]!];
	let used = visibleWidth(parts[0]!.text);
	let index = 1;
	while (index < parts.length) {
		const next = parts[index]!;
		const needed = 3 + visibleWidth(next.text);
		if (used + needed > available) break;
		shown.push(next);
		used += needed;
		index += 1;
	}
	return { shown, overflow: parts.slice(index) };
}

function poolCountsPieces(item: DiscoveredProviderItem, available: number): Piece[] {
	const parts = itemCountParts(item);
	if (parts.length === 0) return [{ text: fitText("0 idle", available), color: "warning" }];
	const { shown } = splitCountParts(parts, available);
	const fitted = shown.map((part, index) =>
		index === 0 ? { ...part, text: fitText(part.text, available) } : part,
	);
	return joinCountPieces(fitted);
}

function poolCountsOverflowPieces(item: DiscoveredProviderItem, available: number): Piece[] {
	const { overflow } = splitCountParts(itemCountParts(item), available);
	return joinCountPieces(overflow);
}

/** The source in effect as a short label: `auth.json` or `pool: <entry>`. */
function activeSourceText(item: DiscoveredProviderItem): string | undefined {
	if (item.activeSource === "login") return "auth.json";
	if (item.activeSource === "pool") return item.activeName === undefined ? "pool" : `pool: ${cleanText(item.activeName)}`;
	// No `activeSource`: nothing is in effect for this pool. A last selection alone is not a source.
	return undefined;
}

/** Full active API key for local display when showFullKeys is ON; undefined otherwise. */
function activeFullKey(snapshot: TuiSnapshot, item: DiscoveredProviderItem): string | undefined {
	if (snapshot.config.showFullKeys !== true) return undefined;
	const runtime = snapshot.runtimes.get(item.providerId);
	if (!runtime || runtime.kind !== "keys") return undefined;
	if (item.activeSource === "login") return runtime.storedLogin?.value;
	if (item.activeSource === "pool") {
		return runtime.keys.find((key) => key.name === item.activeName)?.value;
	}
	return undefined;
}

/** Pools rows with full active keys substituted only when showFullKeys is ON. */
function poolsDisplayItems(snapshot: TuiSnapshot): DiscoveredProviderItem[] {
	if (snapshot.config.showFullKeys !== true) return snapshot.pools;
	return snapshot.pools.map((item) => {
		const full = activeFullKey(snapshot, item);
		return full === undefined ? item : { ...item, activeMasked: full };
	});
}

/** Active marker plus source label; the masked key joins it when whole, else a continuation carries it. */
function activePieces(item: DiscoveredProviderItem, available: number): Piece[] {
	const source = activeSourceText(item);
	if (source === undefined) return [{ text: fitText("—", available), color: "dim" }];
	const mark = `● ${source}`;
	const mask = item.activeMasked;
	if (mask === undefined || visibleWidth(mark) > available || visibleWidth(mark) + 1 + visibleWidth(mask) > available) {
		return [{ text: fitText(mark, available), color: "accent" }];
	}
	return [{ text: mark, color: "accent" }, plain(" "), { text: mask, color: "muted" }];
}

/** Compact cards have no Active column: the source joins availability when it fits whole. */
function compactPieces(item: DiscoveredProviderItem, available: number): Piece[] {
	const counts = poolCountsPieces(item, available);
	const source = activeSourceText(item);
	if (source === undefined) return counts;
	const mask = item.activeMasked;
	const mark = `● ${source}`;
	const unitWidth = visibleWidth(mark) + (mask === undefined ? 0 : 1 + visibleWidth(mask));
	if (visibleWidth(piecesText(counts)) + 3 + unitWidth > available) return counts;
	return [
		...counts,
		{ text: " · ", color: "dim" },
		{ text: mark, color: "accent" },
		...(mask === undefined ? [] : [plain(" "), { text: mask, color: "muted" }]),
	];
}

/** Secondary key line(s) for a wide Pools row whose active key cannot fit the Active column. */
function activeKeyContinuation(
	item: DiscoveredProviderItem,
	available: number,
	cardWidth: number,
): readonly (readonly Piece[])[] {
	const source = activeSourceText(item);
	const mask = item.activeMasked;
	if (source === undefined || mask === undefined) return [];
	const mark = `● ${source}`;
	if (visibleWidth(mark) <= available && visibleWidth(mark) + 1 + visibleWidth(mask) <= available) return [];
	return wrappedKeyPieces(cleanText(mask), cardWidth - 4);
}

/** Compact cards show overflow availability counts and/or the active unit on secondary line(s). */
function compactKeyContinuation(
	item: DiscoveredProviderItem,
	available: number,
	cardWidth: number,
): readonly (readonly Piece[])[] {
	const lines: (readonly Piece[])[] = [];
	const overflow = poolCountsOverflowPieces(item, available);
	if (overflow.length > 0) {
		lines.push([plain("    "), ...overflow]);
	}
	const source = activeSourceText(item);
	if (source === undefined) return lines;
	const counts = poolCountsPieces(item, available);
	const mask = item.activeMasked;
	const mark = `● ${source}`;
	const unitWidth = visibleWidth(mark) + (mask === undefined ? 0 : 1 + visibleWidth(mask));
	if (overflow.length === 0 && visibleWidth(piecesText(counts)) + 3 + unitWidth <= available) return lines;
	const text = cleanText(mask === undefined ? mark : `${mark} ${mask}`);
	return [...lines, ...wrappedKeyPieces(text, cardWidth - 4)];
}

/** Narrow columns in the card grid's reading order: name, kind, availability, active source, masked key. */
function poolNarrowCells(item: DiscoveredProviderItem, selected: boolean): NarrowCell[] {
	const name = cleanText(item.providerId);
	if (!item.hasPool) {
		return [
			{ text: name, color: "text", bold: selected, min: 6, sheds: 1 },
			{ text: AUTH_LABELS[item.authKind], color: "muted", whole: true, sheds: 2 },
		];
	}
	const counts = poolCountsPieces(item, 9999);
	const source = activeSourceText(item);
	const mask = item.activeMasked;
	return [
		{ text: name, color: "text", bold: selected, min: 6, sheds: 1 },
		{ text: poolKindLabel(item.poolKind, true), color: "muted", whole: true, sheds: 4 },
		{ text: piecesText(counts), pieces: counts, min: visibleWidth(piecesText(counts.slice(0, 1))), sheds: 2 },
		source === undefined
			? { text: "", whole: true, sheds: 3 }
			: { text: `● ${source}`, pieces: [{ text: `● ${source}`, color: "accent" }], min: 6, sheds: 3 },
		mask === undefined ? { text: "", whole: true, sheds: 5 } : { text: mask, color: "muted", whole: true, sheds: 5 },
	];
}

function poolCardRow(item: DiscoveredProviderItem, selected: boolean, geo: Geometry): Row {
	const name = cleanText(item.providerId);
	const fields = gridFields("pools", geo.card, geo.compact);
	if (!item.hasPool) {
		return {
			selected,
			pieces: fieldRow(
				[
					textField(fields[0] ?? 13, name, "text", selected),
					textField(spanWidth(fields, 1), AUTH_LABELS[item.authKind], "muted"),
				],
				selected,
			),
		};
	}
	if (geo.compact) {
		const availability = fields[2] ?? 28;
		const continuation = compactKeyContinuation(item, availability, geo.card);
		return {
			selected,
			pieces: fieldRow(
				[
					textField(fields[0] ?? 13, name, "text", selected),
					textField(fields[1] ?? 5, poolKindLabel(item.poolKind, true), "muted"),
					field(availability, (available) => compactPieces(item, available)),
				],
				selected,
			),
			...(continuation.length > 0 ? { continuation } : {}),
		};
	}

	const availabilityWidth = fields[2] ?? 20;
	const activeWidth = fields[3] ?? 22;
	const countsOverflow = poolCountsOverflowPieces(item, availabilityWidth);
	const continuation: (readonly Piece[])[] = [
		...(countsOverflow.length > 0 ? [[plain("    "), ...countsOverflow]] : []),
		...activeKeyContinuation(item, activeWidth, geo.card),
	];
	return {
		selected,
		pieces: fieldRow(
			[
				textField(fields[0] ?? 17, name, "text", selected),
				textField(fields[1] ?? 9, poolKindLabel(item.poolKind, false), "muted"),
				field(availabilityWidth, (available) => poolCountsPieces(item, available)),
				field(activeWidth, (available) => activePieces(item, available)),
			],
			selected,
		),
		...(continuation.length > 0 ? { continuation } : {}),
	};
}

function poolsHeading(geo: Geometry): Piece[] {
	const fields = gridFields("pools", geo.card, geo.compact);
	if (geo.compact) {
		return fieldRow(
			[
				textField(fields[0] ?? 13, "Provider", "muted"),
				textField(fields[1] ?? 5, "Kind", "muted"),
				textField(fields[2] ?? 28, "Availability", "muted"),
			],
			false,
		);
	}
	return fieldRow(
		[
			textField(fields[0] ?? 17, "Provider", "muted"),
			textField(fields[1] ?? 9, "Kind", "muted"),
			textField(fields[2] ?? 24, "Availability", "muted"),
			textField(fields[3] ?? 18, "Active", "muted"),
		],
		false,
	);
}

function poolsSummaryNote(items: readonly DiscoveredProviderItem[]): RailNote | undefined {
	const pooled = items.filter((item) => item.hasPool);
	if (pooled.length === 0) return undefined;
	const parts = entryCountParts({
		idle: pooled.reduce((total, item) => total + item.liveCount, 0),
		rateLimited: pooled.reduce((total, item) => total + (item.rateLimitedCount ?? 0), 0),
		cooldown: pooled.reduce((total, item) => total + (item.cooldownCount ?? 0), 0),
		exhausted: pooled.reduce((total, item) => total + item.exhaustedCount, 0),
	});
	if (parts.length === 0) return undefined;
	const pieces = joinCountPieces(parts);
	return { text: piecesText(pieces), pieces };
}

function poolsContext(snapshot: TuiSnapshot): Context | undefined {
	if (snapshot.paused) {
		return { left: [{ text: "! Routing is paused. Run /keygate reload to resume.", color: "warning" }] };
	}
	return undefined;
}

function poolsBoard(snapshot: TuiSnapshot, view: TuiViewState, geo: Geometry): Board {
	const items = poolsDisplayItems(snapshot);
	const selectedIndex = clamp(view.selected, 0, Math.max(0, items.length - 1));
	const selectedItem = items[selectedIndex];
	const context = poolsContext(snapshot);
	if (items.length === 0) {
		return {
			context,
			groups: [
				{
					title: "Pools",
					rows: [],
					focus: -1,
					focused: true,
					empty: [
						[{ text: "No pools yet.", color: "text" }],
						[
							{ text: "Press ", color: "muted" },
							...keycap("a"),
							{ text: " to add a provider, or run /login.", color: "muted" },
						],
					],
				},
			],
		};
	}
	const serve = (group: DiscoveredProviderItem[]): { rows: Row[]; focus: number } => {
		const rows = geo.cards
			? group.map((item) => poolCardRow(item, item === selectedItem, geo))
			: narrowRows(
					geo.lane,
					group.map((item) => ({ selected: item === selectedItem, cells: poolNarrowCells(item, item === selectedItem) })),
				);
		return { rows, focus: group.findIndex((item) => item === selectedItem) };
	};
	const groups: Group[] = [];
	const pooled = items.filter((item) => item.hasPool);
	const loggedIn = items.filter((item) => !item.hasPool);
	if (pooled.length > 0) {
		const served = serve(pooled);
		const summary = poolsSummaryNote(items);
		groups.push({
			title: "Pools",
			...(summary === undefined ? {} : { note: summary }),
			heading: geo.cards ? poolsHeading(geo) : undefined,
			rows: served.rows,
			focus: served.focus,
			focused: served.focus >= 0,
		});
	}
	if (loggedIn.length > 0) {
		const served = serve(loggedIn);
		groups.push({
			title: "Configured · no pool yet",
			note: dimNote(`${loggedIn.length} signed in`),
			rows: served.rows,
			focus: served.focus,
			focused: served.focus >= 0,
		});
	}
	const first = groups[0];
	if (first !== undefined && groups.every((group) => !group.focused)) groups[0] = { ...first, focused: true };
	return { context, groups };
}

function entrySignal(entry: EntryView): { text: string; pieces: Piece[] } {
	if (entry.state === "exhausted") return { text: "× exhausted", pieces: [{ text: "× exhausted", color: "warning" }] };
	if (entry.state === "cooldown") {
		const label = entry.benchKind === "rate-limited" ? "◔ rate limited" : "◔ cooldown";
		return { text: label, pieces: [{ text: label, color: "warning" }] };
	}
	if (entry.active) return { text: "● active", pieces: [{ text: "● active", color: "accent", bold: true }] };
	return { text: "○ idle", pieces: [{ text: "○ idle", color: "success" }] };
}

/** One status per row: the signal word stays whole, then its qualifier. */
function entryStatus(entry: EntryView, width: number): { text: string; pieces: Piece[] } {
	const signal = entrySignal(entry);
	if (entry.readOnly === true) {
		// pi's /login key: the status word, then what it is doing and how to change that.
		const reason = entry.state === "exhausted" || entry.state === "cooldown" ? entry.reason : "";
		const hint = cleanText([reason, entry.hint].filter(Boolean).join(" · "));
		const room = width - visibleWidth(signal.text) - 3;
		if (hint === "" || room < 2) return signal;
		const shown = fitText(hint, room);
		return {
			text: `${signal.text} · ${shown}`,
			pieces: [...signal.pieces, { text: " · ", color: "dim" }, { text: shown, color: "muted" }],
		};
	}
	const reason = entry.state === "exhausted" || entry.state === "cooldown" ? cleanText(entry.reason) : "";
	const pinned = entry.state === "live" && entry.active && entry.pinned;
	const room = width - visibleWidth(signal.text) - 3;
	// A qualifier for the row itself (a pool key named like pi's /login key) outranks the
	// reason: it is what keeps a re-enable from hitting the wrong credential.
	const note = cleanText(entry.hint ?? "");
	if (note !== "" && room >= 2) {
		const shown = fitText(note, room);
		return {
			text: `${signal.text} · ${shown}`,
			pieces: [...signal.pieces, { text: " · ", color: "dim" }, { text: shown, color: "muted" }],
		};
	}
	if (reason !== "" && room >= 2) {
		const shown = fitText(reason, room);
		return {
			text: `${signal.text} · ${shown}`,
			pieces: [...signal.pieces, { text: " · ", color: "dim" }, { text: shown, color: "muted" }],
		};
	}
	if (pinned && room >= 6) {
		return {
			text: `${signal.text} · pinned`,
			pieces: [...signal.pieces, { text: " · ", color: "dim" }, { text: "pinned", color: "accent" }],
		};
	}
	return signal;
}

function entryDetail(entry: EntryView): string {
	if (entry.kind !== "oauth") return cleanText(entry.masked);
	return entry.expiry === "" ? "—" : cleanText(entry.expiry);
}

/** Narrow columns: name, masked key or expiry, one status word with its qualifier. */
function entryNarrowCells(entry: EntryView, selected: boolean): NarrowCell[] {
	const signal = entrySignal(entry);
	const status = entryStatus(entry, 9999);
	return [
		{ text: cleanText(entry.name), color: "text", bold: selected, min: 6, sheds: 2 },
		{ text: entryDetail(entry), color: "muted", whole: true, sheds: 1 },
		{ text: status.text, pieces: status.pieces, min: visibleWidth(signal.text), sheds: 3 },
	];
}

function entryCardRow(entry: EntryView, selected: boolean, geo: Geometry, showFullKeys = false, grabbed = false): Row {
	const oauth = entry.kind === "oauth";
	const fields = gridFields("detail", geo.card, geo.compact, oauth, showFullKeys);
	const keyWidth = fields[1] ?? 8;
	const keyText = cleanText(entryDetail(entry));
	let keyField: Field;
	let continuation: readonly (readonly Piece[])[] = [];
	if (!oauth && showFullKeys && visibleWidth(keyText) > keyWidth) {
		const first = sliceByColumn(keyText, 0, Math.max(1, keyWidth), true);
		const consumed = visibleWidth(first);
		const rest = sliceByColumn(keyText, consumed, Math.max(0, visibleWidth(keyText) - consumed), true);
		keyField = field(keyWidth, () => [{ text: first, color: "muted" }]);
		continuation = wrappedKeyPieces(rest, geo.card - 4);
	} else {
		keyField = textField(keyWidth, keyText, "muted");
	}
	return {
		selected,
		pieces: fieldRow(
			[
				textField(fields[0] ?? 14, cleanText(entry.name), "text", selected),
				keyField,
				field(fields[2] ?? 24, (available) => entryStatus(entry, available).pieces),
			],
			selected,
			COLUMN_GAP,
			grabbed ? "↕ " : "▸ ",
		),
		...(continuation.length > 0 ? { continuation } : {}),
	};
}

function detailHeading(geo: Geometry, oauth: boolean, showFullKeys = false): Piece[] {
	const fields = gridFields("detail", geo.card, geo.compact, oauth, showFullKeys);
	return fieldRow(
		[
			textField(fields[0] ?? 14, "Name", "muted"),
			textField(fields[1] ?? 8, oauth ? "Expiry" : showFullKeys ? "Key" : "Masked key", "muted"),
			textField(fields[2] ?? 24, "Status", "muted"),
		],
		false,
	);
}

/** Resolve display entries for Pool Detail, applying a live insert/shift preview while reordering. */
function detailDisplayEntries(
	entries: readonly EntryView[],
	view: TuiViewState,
	providerId: string,
): {
	displayEntries: EntryView[];
	loginOffset: number;
	poolCount: number;
	reordering: { provider: string; entry: string; fromIndex: number; targetIndex: number } | undefined;
	selectedIndex: number;
} {
	const loginOffset = entries[0]?.readOnly === true ? 1 : 0;
	const pool = entries.slice(loginOffset);
	const active = view.reordering?.provider === providerId ? view.reordering : undefined;
	if (active !== undefined) {
		const fromIndex = pool.findIndex((entry) => entry.name === active.entry);
		if (fromIndex >= 0 && pool.length > 1) {
			const targetIndex = clamp(active.targetIndex, 0, pool.length - 1);
			const reordered = [...pool];
			const [moved] = reordered.splice(fromIndex, 1);
			reordered.splice(targetIndex, 0, moved!);
			return {
				displayEntries: [...entries.slice(0, loginOffset), ...reordered],
				loginOffset,
				poolCount: pool.length,
				reordering: { provider: providerId, entry: active.entry, fromIndex, targetIndex },
				selectedIndex: loginOffset + targetIndex,
			};
		}
	}
	return {
		displayEntries: [...entries],
		loginOffset,
		poolCount: pool.length,
		reordering: undefined,
		selectedIndex: clamp(view.detailSelected, 0, Math.max(0, entries.length - 1)),
	};
}

function detailBoard(snapshot: TuiSnapshot, view: TuiViewState, geo: Geometry): Board {
	const providerId = view.detailProvider;
	if (providerId === undefined) {
		return {
			groups: [
				{
					title: "Keys",
					rows: [],
					focus: -1,
					focused: true,
					empty: [[{ text: "No provider selected.", color: "muted" }]],
				},
			],
		};
	}
	const pool = poolFor(snapshot, providerId);
	const entries = buildEntryViews(snapshot, providerId, snapshot.now);
	const { displayEntries, poolCount, reordering, selectedIndex } = detailDisplayEntries(entries, view, providerId);
	const kind: PoolKind = pool?.kind ?? snapshot.pools.find((item) => item.providerId === providerId)?.poolKind ?? "keys";
	const oauth = kind === "oauth";
	const live = entries.filter((entry) => entry.state === "live").length;
	const rateLimited = entries.filter((entry) => entry.state === "cooldown" && entry.benchKind === "rate-limited").length;
	const cooldown = entries.filter((entry) => entry.state === "cooldown" && entry.benchKind !== "rate-limited").length;
	const exhausted = entries.filter((entry) => entry.exhausted).length;
	const countParts = entryCountParts({ idle: live, rateLimited, cooldown, exhausted });
	const countPieces = joinCountPieces(countParts);
	const railNote =
		reordering !== undefined
			? {
					text: `Moving ${cleanText(reordering.entry)} · ${reordering.targetIndex + 1}/${poolCount}`,
					pieces: [
						{ text: `Moving ${cleanText(reordering.entry)}`, color: "accent" },
						{ text: ` · ${reordering.targetIndex + 1}/${poolCount}`, color: "muted" },
					],
					keep: true,
				}
			: countParts.length > 0
				? { text: piecesText(countPieces), pieces: countPieces }
				: undefined;
	const rows = geo.cards
		? displayEntries.map((entry, index) =>
				entryCardRow(
					entry,
					index === selectedIndex,
					geo,
					snapshot.config.showFullKeys === true,
					reordering !== undefined && index === selectedIndex,
				),
			)
		: narrowRows(
				geo.lane,
				displayEntries.map((entry, index) => ({
					selected: index === selectedIndex,
					marker: reordering !== undefined && index === selectedIndex ? "↕ " : undefined,
					cells: entryNarrowCells(entry, index === selectedIndex),
				})),
			);
	const left: Piece[] = [
		{ text: "Pools", color: "muted" },
		{ text: "  /  ", color: "dim" },
		{ text: cleanText(providerId), color: "text", bold: true },
	];
	const right: Piece[] = [
		{ text: "Strategy: ", color: "dim" },
		{ text: cleanText(pool?.strategy ?? "failover"), color: "muted" },
	];
	if (pool?.quota !== undefined) {
		const quota: Piece[] = [
			{ text: "   ·   quota footer ", color: "dim" },
			{ text: pool.quota.footer === true ? "ON" : "OFF", color: pool.quota.footer === true ? "success" : "muted" },
		];
		const room = geo.lane - 2 - visibleWidth(piecesText(left)) - visibleWidth(piecesText(right)) - visibleWidth(piecesText(quota));
		if (room >= 0) right.push(...quota);
	}
	const empty: Piece[][] =
		oauth && entries.length === 0
			? [
					[
						{ text: "No accounts yet. Use ", color: "muted" },
						...keycap("n"),
						{ text: " to capture your current /login.", color: "muted" },
					],
				]
			: entries.length === 0
				? [
						[
							{ text: "No keys yet. Add one with ", color: "muted" },
							...keycap("n"),
							{ text: " or bulk add with ", color: "muted" },
							...keycap("b"),
							{ text: ".", color: "muted" },
						],
					]
				: [];
	return {
		context: { left, right },
		groups: [
			{
				title: oauth ? "Accounts" : "Keys",
				note: railNote,
				heading: geo.cards ? detailHeading(geo, oauth, snapshot.config.showFullKeys === true) : undefined,
				rows,
				focus: displayEntries.length === 0 ? -1 : selectedIndex,
				focused: true,
				...(empty.length > 0 ? { empty } : {}),
			},
		],
	};
}

function breadcrumb(...parts: readonly string[]): Piece[] {
	const pieces: Piece[] = [];
	for (const [index, part] of parts.entries()) {
		if (index > 0) pieces.push({ text: "  /  ", color: "dim" });
		pieces.push({ text: part, color: index === parts.length - 1 ? "text" : "muted", bold: index === parts.length - 1 });
	}
	return pieces;
}

function addBoard(snapshot: TuiSnapshot, view: TuiViewState, geo: Geometry): Board {
	const query = cleanText(view.addFilter);
	const candidates = addCandidates(snapshot, view.addFilter);
	const selectedIndex = clamp(view.addSelected, 0, Math.max(0, candidates.length - 1));
	const width = geo.card;
	const caret: Piece = { text: "▏", color: "accent" };
	const search: Piece[] =
		query === ""
			? [caret, { text: " Type a provider name…", color: "dim" }]
			: [{ text: tailText(query, Math.max(1, width - 1)), color: "text" }, caret];
	const labels = candidates.map((candidate) => ({
		name: candidate.custom ? `"${cleanText(candidate.providerId)}"` : cleanText(candidate.providerId),
		note: candidate.custom
			? "Use as a custom provider ID"
			: `${AUTH_LABELS[candidate.authKind]}${candidate.loggedIn ? " · credential configured" : ""}`,
	}));
	const fields = gridFields("picker", width, geo.compact);
	const rows: Row[] = geo.cards
		? labels.map((label, index) => ({
				selected: index === selectedIndex,
				pieces: fieldRow(
					[textField(fields[0] ?? 21, label.name, "text", index === selectedIndex), textField(fields[1] ?? 27, label.note, "muted")],
					index === selectedIndex,
				),
			}))
		: narrowRows(
				geo.lane,
				labels.map((label, index) => ({
					selected: index === selectedIndex,
					cells: [
						{ text: label.name, color: "text", bold: index === selectedIndex, min: 6, sheds: 1 },
						{ text: label.note, color: "muted", min: 4, sheds: 2 },
					],
				})),
			);
	const matches = candidates.length === 1 ? "1 match" : `${candidates.length} matches`;
	return {
		context: { left: breadcrumb("Pools", "Add provider") },
		groups: [
			{ title: "Search", lead: [search], rows: [], focus: -1, focused: true },
			{
				title: "Providers",
				...(candidates.length === 0 ? {} : { note: dimNote(query === "" ? `${candidates.length} available` : matches) }),
				rows,
				focus: candidates.length === 0 ? -1 : selectedIndex,
				focused: false,
				...(candidates.length === 0
					? { empty: [[{ text: "No matches. Try a shorter name or press [Esc] to go back.", color: "muted" }]] }
					: {}),
			},
		],
	};
}

const KIND_LABEL: Record<PoolKind, string> = { keys: "API keys pool", oauth: "OAuth accounts pool" };
const KIND_HINT: Record<PoolKind, string> = {
	keys: "Paste keys or import a .txt file",
	oauth: "Capture the current /login",
};
const KIND_HINT_COMPACT: Record<PoolKind, string> = { keys: "Paste or import keys", oauth: "Capture /login" };

function kindBoard(snapshot: TuiSnapshot, view: TuiViewState, geo: Geometry): Board {
	const providerId = view.kindProvider;
	if (providerId === undefined) {
		return {
			groups: [
				{
					title: "Choose a pool kind",
					rows: [],
					focus: -1,
					focused: true,
					empty: [[{ text: "No provider selected.", color: "muted" }]],
				},
			],
		};
	}
	const choice = poolKindOptions(snapshot, providerId);
	const selectedIndex = clamp(view.kindSelected, 0, Math.max(0, choice.kinds.length - 1));
	const compactHints = !geo.cards || geo.compact;
	const fields = gridFields("kind", geo.card, geo.compact);
	const rows: Row[] = geo.cards
		? choice.kinds.map((kind, index) => ({
				selected: index === selectedIndex,
				pieces: fieldRow(
					[
						textField(fields[0] ?? 21, KIND_LABEL[kind], "text", index === selectedIndex),
						textField(fields[1] ?? 27, compactHints ? KIND_HINT_COMPACT[kind] : KIND_HINT[kind], "muted"),
					],
					index === selectedIndex,
				),
			}))
		: narrowRows(
				geo.lane,
				choice.kinds.map((kind, index) => ({
					selected: index === selectedIndex,
					cells: [
						{ text: KIND_LABEL[kind], color: "text", bold: index === selectedIndex, min: 6, sheds: 1 },
						{ text: compactHints ? KIND_HINT_COMPACT[kind] : KIND_HINT[kind], color: "muted", min: 4, sheds: 2 },
					],
				})),
			);
	const lead: Piece[][] = [
		[{ text: fitText(cleanText(choice.summary), width(geo)), color: "muted" }],
		[plain(" ")],
	];
	return {
		context: { left: breadcrumb("Pools", "Add provider", cleanText(providerId)) },
		groups: [
			{
				title: "Choose a pool kind",
				lead,
				rows,
				focus: choice.kinds.length === 0 ? -1 : selectedIndex,
				focused: true,
				...(choice.kinds.length === 0 ? { empty: [[{ text: "No pool kind available.", color: "muted" }]] } : {}),
			},
		],
	};
}

function width(geo: Geometry): number {
	return geo.card;
}

// ---------------------------------------------------------------------------
// Triggers and settings boards
// ---------------------------------------------------------------------------

interface FormItem {
	global: boolean;
	label: string;
	hint: string;
	value: { text: string; pieces: readonly Piece[] };
	/** Present while the row is being edited: range, unit, saved value and draft. */
	edit?: { min: number; max: number; unit: "count" | "seconds"; saved: string; buffer: string };
}

function triggerItems(rows: readonly TriggerRow[]): FormItem[] {
	return rows.map((row) => {
		// A global default is a value, never an override: no arrow on its pill.
		const value =
			row.scope === "global"
				? pill(row.effective ? "on" : "off")
				: row.override === undefined
					? pill("inherit", row.effective)
					: pill(row.override ? "on" : "off");
		return {
			global: row.scope === "global",
			label: row.label,
			hint: row.hint,
			value,
		};
	});
}

function settingsItems(rows: readonly SettingsRow[], view: TuiViewState): FormItem[] {
	return rows.map((row) => {
		const editing = view.editing !== undefined && view.editing.rowId === `${row.section}.${row.id}`;
		const inherited = /^Inherit \((ON|OFF)\)$/.exec(row.value);
		const value =
			row.value === "ON" || row.value === "OFF"
				? pill(row.value === "ON" ? "on" : "off")
				: inherited !== null
					? pill("inherit", inherited[1] === "ON")
					: { text: row.value, pieces: [{ text: row.value, color: row.tone === "dim" ? "dim" : "text" }] };
		const action = row.action.type === "number" ? row.action : undefined;
		return {
			global: row.section === "global",
			label: row.label,
			hint: row.hint,
			value,
			...(editing && action !== undefined
				? { edit: { min: action.min, max: action.max, unit: action.unit, saved: row.value, buffer: view.editing?.buffer ?? "" } }
				: {}),
		};
	});
}

function editValue(buffer: string, unit: "count" | "seconds"): { text: string; pieces: Piece[] } {
	const draft = `[ ${buffer}▏ ]`;
	const pieces: Piece[] = [
		{ text: "[", color: "border" },
		plain(" "),
		{ text: buffer, color: "text" },
		{ text: "▏", color: "accent" },
		plain(" "),
		{ text: "]", color: "border" },
	];
	if (unit === "seconds") pieces.push({ text: " s", color: "muted" });
	return { text: unit === "seconds" ? `${draft} s` : draft, pieces };
}

/** While editing a number the hint carries the range and the saved value, not filler. */
function editHint(item: FormItem): string {
	const edit = item.edit;
	if (edit === undefined) return item.hint;
	return `${numberRange(edit.min, edit.max, edit.unit)} · now ${edit.saved}`;
}

function providerNote(pools: readonly ProviderConfig[], index: number): RailNote | undefined {
	const pool = pools[clamp(index, 0, Math.max(0, pools.length - 1))];
	if (pool === undefined) return undefined;
	const name = cleanText(pool.name);
	if (pools.length === 1) return { text: name, pieces: [{ text: name, color: "text" }], keep: true };
	return {
		text: `‹ ${name} ›  ${index + 1}/${pools.length}`,
		pieces: [
			{ text: "‹ ", color: "accent" },
			{ text: name, color: "text" },
			{ text: " ›", color: "accent" },
			{ text: `  ${index + 1}/${pools.length}`, color: "dim" },
		],
		keep: true,
	};
}

function formValue(item: FormItem, selected: boolean): { text: string; pieces: readonly Piece[] } {
	return selected && item.edit !== undefined ? editValue(item.edit.buffer, item.edit.unit) : item.value;
}

/** The description column never blanks: only an inline edit takes the hint's place. */
function formHint(item: FormItem, selected: boolean): string {
	return selected && item.edit !== undefined ? editHint(item) : item.hint;
}

/** Narrow columns: the label, then a value that is never cut in half. */
function formNarrowCells(item: FormItem, selected: boolean): NarrowCell[] {
	const value = formValue(item, selected);
	return [
		{ text: item.label, color: "text", bold: selected, min: 6, sheds: 2 },
		{ text: value.text, pieces: value.pieces, whole: true, sheds: 0 },
	];
}

function formCardRow(item: FormItem, selected: boolean, geo: Geometry): Row {
	const value = formValue(item, selected);
	const hint = formHint(item, selected);
	const { widths, gap } = formGrid(geo.card, geo.compact);
	if (geo.compact) {
		return {
			selected,
			pieces: fieldRow(
				[
					textField(widths[0] ?? 32, item.label, "text", selected),
					field(widths[1] ?? 16, () => value.pieces, "right"),
				],
				selected,
				gap,
			),
		};
	}
	return {
		selected,
		pieces: fieldRow(
			[
				textField(widths[0] ?? 24, item.label, "text", selected),
				field(widths[1] ?? 30, (available) => (available < 4 || hint === "" ? [] : [{ text: fitText(hint, available), color: "muted" }])),
				field(widths[2] ?? 16, () => value.pieces, "right"),
			],
			selected,
			gap,
		),
	};
}

function formBoard(surface: "triggers" | "settings", snapshot: TuiSnapshot, view: TuiViewState, geo: Geometry): Board {
	const triggers = surface === "triggers";
	const pools = providerPools(snapshot);
	const poolIndex = triggers ? view.triggersProvider : view.settingsProvider;
	const items = triggers ? triggerItems(triggerRows(snapshot, view)) : settingsItems(settingsRows(snapshot, view), view);
	const globals = items.filter((item) => item.global);
	const locals = items.filter((item) => !item.global);
	const selectedIndex = clamp(triggers ? view.triggersSelected : view.settingsSelected, 0, Math.max(0, items.length - 1));
	const rowsFor = (items: readonly FormItem[], offset: number): Row[] =>
		geo.cards
			? items.map((item, index) => formCardRow(item, offset + index === selectedIndex, geo))
			: narrowRows(
					geo.lane,
					items.map((item, index) => ({
						selected: offset + index === selectedIndex,
						cells: formNarrowCells(item, offset + index === selectedIndex),
					})),
				);
	const globalRows = rowsFor(globals, 0);
	const localRows = rowsFor(locals, globals.length);
	const focusedItem = items[selectedIndex];
	const editingItem = focusedItem !== undefined && focusedItem.edit !== undefined ? focusedItem : undefined;
	const note = providerNote(pools, poolIndex);
	const groups: Group[] = [
		{
			title: triggers ? "Global defaults" : "Global settings",
			rows: globalRows,
			focus: selectedIndex < globals.length ? selectedIndex : -1,
			focused: selectedIndex < globals.length,
		},
		{
			title: triggers ? "Per-provider overrides" : "Per-provider settings",
			...(note === undefined ? {} : { note }),
			rows: localRows,
			focus: locals.length === 0 ? -1 : selectedIndex - globals.length,
			focused: selectedIndex >= globals.length && locals.length > 0,
			...(locals.length === 0
				? {
						empty: [
							[
								{
									text: triggers ? "Add a pool in Pools to set its own triggers." : "Add a pool in Pools to adjust its settings.",
									color: "muted",
								},
							],
						],
					}
				: {}),
		},
	];
	const first = groups[0];
	if (first !== undefined && groups.every((group) => !group.focused)) groups[0] = { ...first, focused: true };
	// The wide grid keeps the range beside the draft; narrow frames put it on the context line.
	const context: Context | undefined =
		editingItem === undefined || (geo.cards && !geo.compact)
			? undefined
			: { left: [{ text: editHint(editingItem), color: "muted" }] };
	return context === undefined ? { groups } : { groups, context };
}

// ---------------------------------------------------------------------------
// Dialog boards: import menu, paste, file path, single key, removal confirmation
// ---------------------------------------------------------------------------

const OPTION_PASTE = "Paste multiple keys";
const OPTION_FILE = "Import from .txt file";
const OPTION_SINGLE = "Add a single key";
const OPTION_RAW = "Raw keys (no labels)";

const IMPORT_OPTIONS: readonly { mode: ImportMode; label: string; hint: string; short: string }[] = [
	{ mode: "paste", label: OPTION_PASTE, hint: "Use label=key to name, or bare key", short: "label=key or bare key" },
	{ mode: "file", label: OPTION_FILE, hint: "Read key or label=key lines", short: "Read a .txt file" },
	{ mode: "single", label: OPTION_SINGLE, hint: "Type or paste one whole key", short: "Type one key" },
	{ mode: "raw", label: OPTION_RAW, hint: "Auto-named key-N; keeps '=' intact", short: "Whole lines; keeps '='" },
];

/** Ways to bring keys in; an existing pool leaves out the single-key card. */
function importModes(creating: boolean): readonly ImportMode[] {
	return IMPORT_OPTIONS.filter((option) => creating || option.mode !== "single").map((option) => option.mode);
}

const DIALOG_LABELS: Record<TuiDialog["kind"], string> = {
	"import-mode": "Add keys",
	"bulk-paste": "Paste keys",
	"bulk-raw": "Raw keys",
	"import-file": "Import file",
	"single-key-name": "Key name",
	"single-key": "Single key",
	"rename-entry": "Rename entry",
	"confirm-remove": "Remove entry",
};

const CARET: Piece = { text: "▏", color: "accent" };

/**
 * What every secret shows while it is being entered: a fixed row of bullets.
 *
 * A rolling "last four characters" preview looks harmless per frame, but each keystroke
 * replaces the suffix, so a recording of the frames spells out the whole secret after its
 * first few characters. `••••last4` (`maskKey`) is shown only once the secret is stored.
 */
export const EDITING_MASK = "••••••••";

/**
 * Masked preview of one raw line, judged by the parser that would save it: a line the parser
 * accepts shows the fixed mask (with a short human label in labeled mode); in raw mode nothing is ever
 * read as a label, comments are keys, and short lines become bullets.
 */
const PREVIEW_LABEL_MAX = 24;
const PREVIEW_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;
const PREVIEW_LABEL_SECRET_RE = /^(?:sk|pk|rk|ak|fw|xai|gsk|ghp|gho|github_pat|aiza|akia|eyj)/i;
const PREVIEW_LABEL_WORDS_RE = /^[a-z0-9]+(?:[-_. ][a-z0-9]+)+$/;

/** A short human label is safe to preview; token-like text before `=` is masked. */
function previewLabel(raw: string): string {
	const label = cleanText(raw);
	if (label === "" || label.length > PREVIEW_LABEL_MAX || !PREVIEW_LABEL_RE.test(label)) return "";
	if (PREVIEW_LABEL_SECRET_RE.test(label)) return "";
	if (label.length > 12 && !PREVIEW_LABEL_WORDS_RE.test(label)) return "";
	return label;
}

function previewLine(raw: string, rawMode = false): Piece[] {
	const line = raw.trim();
	if (line === "") return [];
	if (!rawMode && line.startsWith("#")) return [{ text: "# comment", color: "dim" }];
	const saved = parseBulkKeys(line, [], { raw: rawMode }).added[0];
	if (saved === undefined) return [{ text: "••••", color: "muted" }];
	if (rawMode) return [{ text: EDITING_MASK, color: "muted" }];
	const eq = line.indexOf("=");
	const label = eq >= 0 ? previewLabel(line.slice(0, eq)) : "";
	return label === ""
		? [{ text: EDITING_MASK, color: "muted" }]
		: [{ text: label, color: "text" }, { text: "=", color: "dim" }, { text: EDITING_MASK, color: "muted" }];
}

/** Rail note for the paste card: what the lines would add. Counts only, never key material. */
function pasteNote(
	buffer: string,
	existing: ReadonlyArray<{ name: string; value: string }>,
	rawMode = false,
): RailNote | undefined {
	if (buffer.trim() === "") return undefined;
	const parsed = parseBulkKeys(buffer, existing, { raw: rawMode });
	const ready = parsed.added.length;
	const parts = [
		ready === 0 ? "No valid keys" : `${ready} key${ready === 1 ? "" : "s"} ready`,
		...(parsed.duplicates.length > 0 ? [`${parsed.duplicates.length} duplicate`] : []),
		...(parsed.invalid > 0 ? [`${parsed.invalid} invalid`] : []),
	];
	return dimNote(parts.join(" · "));
}

function leadNote(text: string, geo: Geometry): Piece[][] {
	return [[{ text: fitText(text, width(geo)), color: "muted" }]];
}

function importModeBoard(dialog: Extract<TuiDialog, { kind: "import-mode" }>, geo: Geometry): Board {
	const options = IMPORT_OPTIONS.filter((option) => dialog.creating || option.mode !== "single");
	const selectedIndex = clamp(dialog.selected, 0, Math.max(0, options.length - 1));
	const provider = cleanText(dialog.provider);
	const compactHints = !geo.cards || geo.compact;
	const fields = gridFields("kind", geo.card, geo.compact);
	const rows: Row[] = geo.cards
		? options.map((option, index) => ({
				selected: index === selectedIndex,
				pieces: fieldRow(
					[
						textField(fields[0] ?? 21, option.label, "text", index === selectedIndex),
						textField(fields[1] ?? 27, compactHints ? option.short : option.hint, "muted"),
					],
					index === selectedIndex,
				),
			}))
		: narrowRows(
				geo.lane,
				options.map((option, index) => ({
					selected: index === selectedIndex,
					cells: [
						{ text: option.label, color: "text", bold: index === selectedIndex, min: 6, sheds: 1 },
						{ text: compactHints ? option.short : option.hint, color: "muted", min: 4, sheds: 2 },
					],
				})),
			);
	return {
		context: { left: breadcrumb("Pools", provider, dialog.creating ? "New pool" : "Bulk add") },
		groups: [
			{
				title: dialog.creating ? `Add API keys to ${provider}` : `Bulk add API keys to ${provider}`,
				rows,
				focus: options.length === 0 ? -1 : selectedIndex,
				focused: true,
			},
		],
	};
}

function pasteBoard(
	snapshot: TuiSnapshot,
	dialog: Extract<TuiDialog, { kind: "bulk-paste" | "bulk-raw" }>,
	geo: Geometry,
): Board {
	const provider = cleanText(dialog.provider);
	const rawMode = dialog.kind === "bulk-raw";
	const pool = poolFor(snapshot, dialog.provider);
	const existing = pool === undefined || pool.kind === "oauth" ? [] : (pool.keys ?? []);
	const note = pasteNote(dialog.buffer, existing, rawMode);
	const placeholder: Piece[] = dialog.buffer === "" ? [{ text: " Paste or type keys here…", color: "dim" }] : [];
	const lines = dialog.buffer.split("\n");
	const rows: Row[] = lines.map((line, index) => ({
		selected: false,
		pieces: index === lines.length - 1 ? [...placeholder, ...previewLine(line, rawMode), CARET] : previewLine(line, rawMode),
	}));
	return {
		context: { left: breadcrumb("Pools", provider, rawMode ? "Raw keys" : "Paste keys") },
		groups: [
			{
				title: `Paste ${rawMode ? "raw " : ""}API keys to ${provider}`,
				...(note === undefined ? {} : { note }),
				lead: leadNote(
					rawMode
						? "One whole key per line · auto-named key-N · '=' kept"
						: "label=key names a key · bare key → key-N · # comment",
					geo,
				),
				rows,
				focus: rows.length - 1,
				focused: true,
			},
		],
	};
}

function fileBoard(dialog: Extract<TuiDialog, { kind: "import-file" }>, geo: Geometry): Board {
	const provider = cleanText(dialog.provider);
	const row: Row =
		dialog.buffer === ""
			? { selected: false, pieces: [CARET, { text: " ~/keys.txt", color: "dim" }] }
			: { selected: false, pieces: [{ text: tailText(cleanText(dialog.buffer), Math.max(1, width(geo) - 1)), color: "text" }, CARET] };
	return {
		context: { left: breadcrumb("Pools", provider, "Import file") },
		groups: [
			{
				title: `Import API keys into ${provider}`,
				lead: leadNote("label=key names a key · bare key → key-N · # comment", geo),
				rows: [row],
				focus: 0,
				focused: true,
			},
		],
	};
}

function singleKeyNameBoard(dialog: Extract<TuiDialog, { kind: "single-key-name" }>, geo: Geometry): Board {
	const provider = cleanText(dialog.provider);
	const row: Row =
		dialog.buffer === ""
			? { selected: false, pieces: [CARET, { text: " Optional label (e.g. primary)", color: "dim" }] }
			: { selected: false, pieces: [{ text: tailText(cleanText(dialog.buffer), Math.max(1, width(geo) - 1)), color: "text" }, CARET] };
	return {
		context: { left: breadcrumb("Pools", provider, "Key name") },
		groups: [
			{
				title: `Name key for ${provider}`,
				lead: leadNote("Blank for auto key-N", geo),
				rows: [row],
				focus: 0,
				focused: true,
			},
		],
	};
}

function singleKeyBoard(dialog: Extract<TuiDialog, { kind: "single-key" }>, geo: Geometry): Board {
	const provider = cleanText(dialog.provider);
	const label = dialog.name ? cleanText(dialog.name) : "";
	const shown = dialog.buffer === "" ? "" : tailText(cleanText(dialog.buffer), Math.max(1, width(geo) - 1));
	const row: Row =
		shown === ""
			? { selected: false, pieces: [CARET, { text: " key", color: "dim" }] }
			: { selected: false, pieces: [{ text: shown, color: "text" }, CARET] };
	return {
		context: { left: breadcrumb("Pools", provider, "Single key") },
		groups: [
			{
				title: `Add an API key to ${provider}`,
				...(label !== "" ? { lead: leadNote(`Label: ${label}`, geo) } : {}),
				rows: [row],
				focus: 0,
				focused: true,
			},
		],
	};
}

function renameEntryBoard(dialog: Extract<TuiDialog, { kind: "rename-entry" }>, geo: Geometry): Board {
	const provider = cleanText(dialog.provider);
	const entry = cleanText(dialog.entry);
	const row: Row =
		dialog.buffer === ""
			? { selected: false, pieces: [CARET, { text: " New name", color: "dim" }] }
			: { selected: false, pieces: [{ text: tailText(cleanText(dialog.buffer), Math.max(1, width(geo) - 1)), color: "text" }, CARET] };
	return {
		context: { left: breadcrumb("Pools", provider, "Rename") },
		groups: [
			{
				title: `Rename "${entry}" in ${provider}`,
				rows: [row],
				focus: 0,
				focused: true,
			},
		],
	};
}

function confirmBoard(dialog: Extract<TuiDialog, { kind: "confirm-remove" }>, geo: Geometry): Board {
	const provider = cleanText(dialog.provider);
	const entry = cleanText(dialog.entry);
	return {
		context: { left: breadcrumb("Pools", provider, "Remove") },
		groups: [
			{
				title: "Remove entry",
				rows: [],
				focus: -1,
				focused: true,
				empty: [
					[{ text: `Remove "${entry}" from ${provider}?`, color: "text" }],
					[{ text: fitText("Deleted from pi-keygate.json.", width(geo)), color: "muted" }],
				],
			},
		],
	};
}

function dialogBoard(dialog: TuiDialog, snapshot: TuiSnapshot, geo: Geometry): Board {
	switch (dialog.kind) {
		case "import-mode":
			return importModeBoard(dialog, geo);
		case "bulk-paste":
		case "bulk-raw":
			return pasteBoard(snapshot, dialog, geo);
		case "import-file":
			return fileBoard(dialog, geo);
		case "single-key-name":
			return singleKeyNameBoard(dialog, geo);
		case "single-key":
			return singleKeyBoard(dialog, geo);
		case "rename-entry":
			return renameEntryBoard(dialog, geo);
		default:
			return confirmBoard(dialog, geo);
	}
}

/** Keycaps for the open dialog: each one is a binding that card really has. */
function dialogLegend(dialog: TuiDialog): LegendEntry[] {
	switch (dialog.kind) {
		case "import-mode":
			return [
				{ keys: "↑↓", label: "Move" },
				{ keys: "Enter", label: "Choose", primary: true },
				{ keys: "Esc", label: "Cancel" },
			];
		case "bulk-paste":
		case "bulk-raw":
			return [
				{ keys: "Enter", label: "New line" },
				{ keys: "Ctrl+S", label: "Import", primary: true },
				{ keys: "Esc", label: "Cancel" },
			];
		case "import-file":
			return [
				{ keys: "Enter", label: "Import", primary: true },
				{ keys: "Esc", label: "Cancel" },
			];
		case "single-key-name":
			return [
				{ keys: "Enter", label: "Next", primary: true },
				{ keys: "Esc", label: "Cancel" },
			];
		case "single-key":
			return [
				{ keys: "Enter", label: "Add", primary: true },
				{ keys: "Esc", label: "Cancel" },
			];
		case "rename-entry":
			return [
				{ keys: "Enter", label: "Save", primary: true },
				{ keys: "Esc", label: "Cancel" },
			];
		default:
			return [
				{ keys: "Enter", label: "Confirm", primary: true },
				{ keys: "y", label: "Confirm" },
				{ keys: "Esc", label: "Cancel" },
			];
	}
}
// ---------------------------------------------------------------------------
// Header, legend, status and the full frame
// ---------------------------------------------------------------------------

function tabPieces(tab: TuiTab, active: boolean, wide: boolean): Piece[] {
	const label = TAB_LABELS[tab];
	const text = wide ? (active ? `[ ${label} ]` : `  ${label}  `) : active ? `[${label}]` : ` ${label} `;
	return [{ text, color: active ? "accent" : "muted", bold: active }];
}

/** Wordmark and three stable tab slots; the right side shows only the active dialog or editor. */
function renderNav(view: TuiViewState, geo: Geometry, theme: TuiTheme, side: { label: string; editing: boolean } | undefined): string {
	const wide = geo.cards && geo.lane >= 70;
	const slots: Piece[] = [];
	for (const [index, tab] of TUI_TABS.entries()) {
		if (index > 0) slots.push(plain(" "));
		slots.push(...tabPieces(tab, tab === view.tab, wide));
	}
	const wordmark: Piece[] = [{ text: "keygate", color: "accent", bold: true }, plain(wide ? "    " : "  ")];
	const left: Piece[] = [...wordmark, ...slots];
	const right: Piece[] =
		side === undefined ? [] : [{ text: side.editing ? `Editing ${side.label}` : side.label, color: "muted" }];
	const options: Array<{ left: Piece[]; right: Piece[] }> =
		right.length === 0
			? [
					{ left, right: [] },
					{ left: slots, right: [] },
				]
			: [
					{ left, right },
					{ left: slots, right },
				];
	let chosen = options[options.length - 1] ?? { left: [], right: [] };
	for (const option of options) {
		const need = option.right.length === 0 ? visibleWidth(piecesText(option.left)) : visibleWidth(piecesText(option.left)) + 2 + visibleWidth(piecesText(option.right));
		if (need <= geo.lane) {
			chosen = option;
			break;
		}
	}
	if (chosen.right.length === 0) return exact(paint(theme, chosen.left), geo.lane);
	const gap = Math.max(2, geo.lane - visibleWidth(piecesText(chosen.left)) - visibleWidth(piecesText(chosen.right)));
	return exact(paint(theme, [...chosen.left, plain(" ".repeat(gap)), ...chosen.right]), geo.lane);
}

function contextLine(geo: Geometry, theme: TuiTheme, context: Context): string {
	const left = context.left;
	const right = context.right;
	if (right === undefined || visibleWidth(piecesText(left)) + 2 + visibleWidth(piecesText(right)) > geo.lane) {
		return exact(paint(theme, left), geo.lane);
	}
	const gap = geo.lane - visibleWidth(piecesText(left)) - visibleWidth(piecesText(right));
	return exact(paint(theme, [...left, plain(" ".repeat(Math.max(2, gap))), ...right]), geo.lane);
}

export interface LegendEntry {
	keys: string;
	label: string;
	/** `0` = navigation and primary actions, `1` = the quieter recovery and removal row. */
	line?: number;
	/** The primary binding of a row is drawn bold. */
	primary?: boolean;
}

function legendPieces(entries: readonly LegendEntry[], gap: number): Piece[] {
	const pieces: Piece[] = [];
	for (const [index, entry] of entries.entries()) {
		if (index > 0) pieces.push(plain(" ".repeat(gap)));
		pieces.push(...keycap(entry.keys, entry.primary === true), plain(" "), { text: entry.label, color: "muted" });
	}
	return pieces;
}

/** `[key] Verb` chips packed into one or two rows; a chip is never cut in half. */
export function renderLegend(entries: readonly LegendEntry[], width: number, theme: TuiTheme): string[] {
	const gap = width >= 70 ? 3 : 2;
	const lines: string[] = [];
	for (const row of [0, 1]) {
		let kept = entries.filter((entry) => (entry.line ?? 0) === row);
		if (kept.length === 0) continue;
		const widthOf = (list: readonly LegendEntry[]): number => {
			let total = 0;
			for (const [index, entry] of list.entries()) {
				total += (index > 0 ? gap : 0) + visibleWidth(entry.keys) + 3 + visibleWidth(entry.label);
			}
			return total;
		};
		// A row that must shed chips sheds ordinary ones first (the last one first); the primary
		// action and the escape hatch (`Esc`, `q`) go only when nothing else is left.
		while (kept.length > 1 && widthOf(kept) > width) {
			let drop = kept.length - 1;
			for (let index = kept.length - 1; index >= 0; index -= 1) {
				const entry = kept[index] as LegendEntry;
				if (entry.primary !== true && entry.keys !== "Esc" && entry.keys !== "q") {
					drop = index;
					break;
				}
			}
			kept = [...kept.slice(0, drop), ...kept.slice(drop + 1)];
		}
		lines.push(exact(paint(theme, legendPieces(kept, gap)), width));
	}
	return lines;
}

function settingsVerb(row: SettingsRow | undefined): string {
	if (row === undefined) return "Change";
	switch (row.action.type) {
		case "number":
			return "Edit";
		case "none":
			return "Why?";
		case "cycle-notifications":
		case "cycle-strategy":
		case "cycle-provider-login-first":
		case "cycle-provider-leases":
			return "Cycle";
		default:
			return "Toggle";
	}
}

function poolsLegend(snapshot: TuiSnapshot, view: TuiViewState): LegendEntry[] {
	const items = snapshot.pools;
	const item = items[clamp(view.selected, 0, Math.max(0, items.length - 1))];
	const legend: LegendEntry[] = [];
	if (items.length > 0) {
		legend.push({ keys: "↑↓", label: "Move" });
		legend.push(
			item?.hasPool === false
				? { keys: "Enter", label: "Start pool", primary: true }
				: { keys: "Enter", label: "Open pool", primary: true },
		);
	}
	legend.push({ keys: "a", label: "Add provider" }, { keys: "q", label: "Close" });
	return legend;
}

function detailLegend(snapshot: TuiSnapshot, view: TuiViewState): LegendEntry[] {
	const providerId = view.detailProvider;
	const pool = providerId === undefined ? undefined : poolFor(snapshot, providerId);
	const entries = providerId === undefined ? [] : buildEntryViews(snapshot, providerId, snapshot.now);
	if (providerId !== undefined && detailDisplayEntries(entries, view, providerId).reordering !== undefined) {
		return [
			{ keys: "↑↓", label: "Move" },
			{ keys: "Enter", label: "Place", primary: true },
			{ keys: "Esc", label: "Cancel" },
		];
	}
	const selected = entries[clamp(view.detailSelected, 0, Math.max(0, entries.length - 1))];
	const oauth = pool?.kind === "oauth" || (pool === undefined && entries.some((entry) => entry.kind === "oauth"));
	const poolEntriesCount = entries.filter((entry) => entry.readOnly !== true).length;
	const legend: LegendEntry[] = [];
	if (entries.length > 0) legend.push({ keys: "↑↓", label: "Move" });
	if (entries.length > 0 && selected?.readOnly !== true) legend.push({ keys: "Enter", label: "Switch / pin", primary: true });
	legend.push(oauth ? { keys: "n", label: "Capture login" } : { keys: "n", label: "Add key" });
	if (!oauth) legend.push({ keys: "b", label: "Bulk add" });
	legend.push({ keys: "Esc", label: "Back" });
	if (entries.length > 0 && selected?.readOnly !== true) legend.push({ keys: "e", label: "Rename", line: 1 });
	if (poolEntriesCount > 1 && selected?.readOnly !== true) legend.push({ keys: "m", label: "Reorder", line: 1 });
	if (selected?.exhausted === true) legend.push({ keys: "r", label: "Re-enable", line: 1 });
	if (entries.some((entry) => entry.exhausted)) legend.push({ keys: "R", label: "Re-enable all", line: 1 });
	if (entries.length > 0 && selected?.readOnly !== true) legend.push({ keys: "d", label: "Remove", line: 1 });
	return legend;
}

function addLegend(snapshot: TuiSnapshot, view: TuiViewState): LegendEntry[] {
	const candidates = addCandidates(snapshot, view.addFilter);
	const legend: LegendEntry[] = [{ keys: "↑↓", label: "Move" }];
	if (candidates.length > 0) legend.push({ keys: "Enter", label: "Choose", primary: true });
	if (view.addFilter !== "") legend.push({ keys: "Backspace", label: "Edit search" });
	legend.push({ keys: "Esc", label: "Cancel" });
	return legend;
}

function formLegend(snapshot: TuiSnapshot, view: TuiViewState, triggers: boolean): LegendEntry[] {
	const pools = providerPools(snapshot);
	const selected = clamp(triggers ? view.triggersSelected : view.settingsSelected, 0, Number.MAX_SAFE_INTEGER);
	let verb = "Toggle";
	if (triggers) {
		const row = triggerRows(snapshot, view)[selected];
		if (row !== undefined && row.scope === "provider") verb = "Cycle override";
	} else {
		verb = settingsVerb(settingsRows(snapshot, view)[selected]);
	}
	const legend: LegendEntry[] = [{ keys: "↑↓", label: "Move" }];
	if (pools.length > 1) legend.push({ keys: "←→", label: "Provider" });
	legend.push({ keys: "Enter", label: verb, primary: true }, { keys: "q", label: "Close" });
	return legend;
}

/** Footer chips for the current screen: the snapshot decides which bindings are relevant. */
function legendFor(snapshot: TuiSnapshot, view: TuiViewState): LegendEntry[] {
	if (view.dialog !== undefined) return dialogLegend(view.dialog);
	if (view.editing !== undefined) {
		return [
			{ keys: "0–9", label: "Type" },
			{ keys: "Backspace", label: "Erase" },
			{ keys: "Enter", label: "Save", primary: true },
			{ keys: "Esc", label: "Cancel" },
		];
	}
	switch (surfaceOf(view)) {
		case "pools":
			return poolsLegend(snapshot, view);
		case "detail":
			return detailLegend(snapshot, view);
		case "add":
			return addLegend(snapshot, view);
		case "kind":
			return [
				{ keys: "↑↓", label: "Move" },
				{ keys: "Enter", label: "Choose", primary: true },
				{ keys: "Esc", label: "Cancel" },
			];
		case "triggers":
			return formLegend(snapshot, view, true);
		default:
			return formLegend(snapshot, view, false);
	}
}

function statusColor(tone: StatusTone): string {
	return tone === "info" ? "muted" : tone;
}

/** One inset receipt row: icon in its own colour, message in text. */
function renderStatus(status: TuiStatus, width: number, theme: TuiTheme): string {
	const pieces: Piece[] = [
		{ text: STATUS_ICON[status.tone], color: statusColor(status.tone), bold: status.tone === "error" },
		{ text: ` ${fitText(cleanText(status.text), Math.max(0, width - 2))}`, color: "text" },
	];
	return exact(paint(theme, pieces), width);
}

/** Receipt rows: continuation lines align under the first letter of the message. */
function resultRows(status: TuiStatus, width: number): Piece[][] {
	return wrapText(cleanText(status.text), Math.max(1, width - 2)).map((line, index) => [
		...(index === 0
			? [{ text: STATUS_ICON[status.tone], color: statusColor(status.tone), bold: status.tone === "error" }]
			: [plain("  ")]),
		{ text: index === 0 ? ` ${line}` : line, color: "text" },
	]);
}

function resultLines(status: TuiStatus, geo: Geometry, theme: TuiTheme, strip: boolean): string[] {
	if (strip) return [renderStatus(status, geo.lane, theme)];
	if (!geo.cards) return resultRows(status, geo.lane).map((pieces) => exact(paint(theme, pieces), geo.lane));
	const content = resultRows(status, geo.card).map((pieces) => cardLine(theme, "borderMuted", geo, exact(paint(theme, pieces), geo.card)));
	return [
		cardRail(theme, "borderMuted", "top", geo.lane, "Result", undefined),
		...content,
		cardRail(theme, "borderMuted", "bottom", geo.lane, undefined, undefined),
	];
}

function editingLabel(snapshot: TuiSnapshot, view: TuiViewState): string | undefined {
	const editing = view.editing;
	if (editing === undefined) return undefined;
	const row = settingsRows(snapshot, view).find((candidate) => `${candidate.section}.${candidate.id}` === editing.rowId);
	return row === undefined ? undefined : row.label.toLowerCase();
}

/** What the nav bar says on the right: the inline editor, the open dialog, or nothing (tab keys). */
function navLabel(snapshot: TuiSnapshot, view: TuiViewState): { label: string; editing: boolean } | undefined {
	if (view.dialog !== undefined) return { label: DIALOG_LABELS[view.dialog.kind], editing: false };
	const editing = editingLabel(snapshot, view);
	return editing === undefined ? undefined : { label: editing, editing: true };
}
/** Navigation plus the optional context line, both measured to the shell lane. */
function renderHeader(snapshot: TuiSnapshot, view: TuiViewState, geo: Geometry, theme: TuiTheme, board: Board): string[] {
	const lines = [renderNav(view, geo, theme, navLabel(snapshot, view))];
	if (board.context !== undefined) lines.push(contextLine(geo, theme, board.context));
	return lines;
}

function buildBoard(surface: Surface, snapshot: TuiSnapshot, view: TuiViewState, geo: Geometry): Board {
	const dialog = view.dialog;
	if (dialog !== undefined) return dialogBoard(dialog, snapshot, geo);
	switch (surface) {
		case "pools":
			return poolsBoard(snapshot, view, geo);
		case "detail":
			return detailBoard(snapshot, view, geo);
		case "add":
			return addBoard(snapshot, view, geo);
		case "kind":
			return kindBoard(snapshot, view, geo);
		case "triggers":
			return formBoard("triggers", snapshot, view, geo);
		default:
			return formBoard("settings", snapshot, view, geo);
	}
}


function clampFrame(lines: readonly string[], height: number): string[] {
	if (lines.length <= height) return [...lines];
	if (height <= 0) return [];
	if (height === 1) return [lines[0] ?? ""];
	return [...lines.slice(0, 1), ...lines.slice(1, height - 1), ...lines.slice(-1)];
}

/** Render one full frame: every line is exactly `width` cells wide and the frame fits `height`. */
export function renderTui(snapshot: TuiSnapshot, view: TuiViewState, opts: RenderOptions): string[] {
	const theme = opts.theme;
	const frameWidth = Math.max(1, Math.floor(opts.width));
	const frameHeight = Math.max(1, Math.floor(opts.height));
	// Rails cannot fit: emit bounded text instead of a broken frame.
	if (frameWidth < 4) return [exact(theme.fg("accent", "keygate"), frameWidth)];
	const geo = geometry(frameWidth, frameHeight >= CARDS_MIN_HEIGHT || view.dialog !== undefined);
	const surface = surfaceOf(view);
	const board = buildBoard(surface, snapshot, view, geo);
	const header = renderHeader(snapshot, view, geo, theme, board);
	const legend = renderLegend(legendFor(snapshot, view), geo.lane, theme);
	const status = view.status;
	const full = status === undefined ? [] : resultLines(status, geo, theme, false);
	const strip = status === undefined ? [] : resultLines(status, geo, theme, true);

	const flags = {
		strip: false,
		spacers: true,
		headings: true,
		context: true,
		rule: true,
		footer: legend.length,
		pad: frameHeight >= ROOMY_MIN_HEIGHT,
	};
	const bodyFlags = (): BodyFlags => ({ headings: flags.headings, spacers: flags.spacers, collapse: false, pad: flags.pad });
	const fixed = (): number =>
		2 +
		1 +
		(flags.spacers ? (status === undefined ? 2 : 3) : 0) +
		(flags.context ? Math.max(0, header.length - 1) : 0) +
		(flags.rule ? 1 : 0) +
		Math.min(flags.footer, legend.length) +
		(status === undefined ? 0 : flags.strip ? strip.length : full.length);
	// Keep at least three real rows on screen before spending rows on decoration.
	let logicalRows = 0;
	for (const group of board.groups) logicalRows += group.rows.length;
	const wantedRows = Math.max(0, Math.min(3, logicalRows) - 1);
	const fits = (): boolean =>
		fixed() + minimumHeight(board.groups, geo, flags.headings, flags.spacers) + wantedRows <= frameHeight;
	// Rows are windowed first; the frame sheds decoration only when they need the room.
	const reductions: Array<(current: typeof flags) => void> = [
		(current) => {
			current.strip = true;
		},
		(current) => {
			current.spacers = false;
		},
		(current) => {
			current.headings = false;
		},
		(current) => {
			current.context = false;
		},
		(current) => {
			current.footer = Math.max(1, current.footer - 1);
		},
		(current) => {
			current.rule = false;
		},
	];
	for (const reduce of reductions) {
		if (fits()) break;
		reduce(flags);
	}

	const body = drawBody(board.groups, geo, theme, Math.max(0, frameHeight - fixed()), bodyFlags());

	const lines: string[] = [shellEdge(geo, theme, "top")];
	lines.push(shellLine(geo, theme, header[0] ?? ""));
	if (flags.spacers) lines.push(shellLine(geo, theme, blankLane(geo)));
	if (flags.context) for (const line of header.slice(1)) lines.push(shellLine(geo, theme, line));
	for (const line of body) lines.push(shellLine(geo, theme, line));
	if (status !== undefined) {
		if (flags.spacers) lines.push(shellLine(geo, theme, blankLane(geo)));
		for (const line of flags.strip ? strip : full) lines.push(shellLine(geo, theme, line));
	}
	if (flags.spacers) lines.push(shellLine(geo, theme, blankLane(geo)));
	if (flags.rule) lines.push(shellLine(geo, theme, theme.fg("borderMuted", "─".repeat(Math.max(0, geo.lane)))));
	for (const line of legend.slice(0, flags.footer)) lines.push(shellLine(geo, theme, line));
	lines.push(shellEdge(geo, theme, "bottom"));
	return clampFrame(lines, frameHeight);
}


// ---------------------------------------------------------------------------
// Session: the view state and the controller work behind every card
// ---------------------------------------------------------------------------

export type TuiController = Pick<
	KeyGateController,
	| "getConfig"
	| "getState"
	| "getRuntimes"
	| "isPaused"
	| "findPool"
	| "discoverProviders"
	| "listAllRegisteredProviders"
	| "reloadAll"
	| "pinEntry"
	| "enableExhausted"
	| "setTrigger"
	| "setNotifications"
	| "setGlobalSetting"
	| "setProviderSetting"
	| "addKeysBulk"
	| "captureOAuthAccount"
	| "removeEntry"
	| "renameEntry"
	| "moveEntry"
>;

function detectAuthKind(ctx: ExtensionContext, providerId: string): AuthKind {
	try {
		const provider = ctx.modelRegistry?.getProvider?.(providerId) as
			| { auth?: { apiKey?: unknown; oauth?: unknown } }
			| undefined;
		const auth = provider?.auth;
		if (auth?.apiKey && auth?.oauth) return "dual";
		if (auth?.oauth) return "oauth";
		if (auth?.apiKey) return "api_key";
	} catch {
		// Unknown provider shape: let the user pick a pool kind.
	}
	return "none";
}

/** Owns the snapshot + view state, and runs the controller work behind each in-shell card. */
export class KeyGateTuiSession {
	readonly view: TuiViewState = createViewState();
	snapshot: TuiSnapshot = emptySnapshot();

	readonly controller: TuiController;

	constructor(controller: TuiController) {
		this.controller = controller;
	}

	refresh(ctx: ExtensionContext): TuiSnapshot {
		let discovered: DiscoveredProviderInfo[] = [];
		let registered: string[] = [];
		try {
			discovered = this.controller.discoverProviders(ctx) ?? [];
		} catch {
			discovered = [];
		}
		try {
			registered = [...(this.controller.listAllRegisteredProviders(ctx) ?? [])].sort((a, b) =>
				a.localeCompare(b, undefined, { sensitivity: "base" }),
			);
		} catch {
			registered = [];
		}
		const authKinds = new Map<string, AuthKind>();
		for (const id of registered) authKinds.set(id, detectAuthKind(ctx, id));
		this.snapshot = {
			now: Date.now(),
			config: this.controller.getConfig() ?? defaultConfig(),
			state: this.controller.getState() ?? { version: 1, providers: {} },
			paused: this.controller.isPaused() === true,
			runtimes: this.controller.getRuntimes() ?? new Map(),
			pools: buildPoolListItems(discovered),
			allProviders: registered,
			authKinds,
		};
		return this.snapshot;
	}

	createComponent(
		ctx: ExtensionContext,
		theme: TuiTheme,
		host: TuiHost | undefined,
		done: (result: undefined) => void,
	): KeyGateTuiComponent {
		this.refresh(ctx);
		return new KeyGateTuiComponent(this, ctx, theme, host, done);
	}

	/** One mount for the whole session: every action runs inside the component. */
	async open(ctx: ExtensionContext): Promise<void> {
		await ctx.ui.custom<undefined>((tui, theme, _keybindings, done) => this.createComponent(ctx, theme, tui, done));
	}

	openDetail(providerId: string): void {
		this.view.tab = "pools";
		this.view.poolsMode = "detail";
		this.view.detailProvider = providerId;
		this.view.reordering = undefined;
		const entries = buildEntryViews(this.snapshot, providerId, this.snapshot.now);
		const active = entries.findIndex((entry) => entry.active);
		this.view.detailSelected = active >= 0 ? active : 0;
	}

	/** Start a new accounts pool from the credential /login is currently using. */
	async createOAuthPool(ctx: ExtensionContext, provider: string): Promise<void> {
		const result = await this.controller.captureOAuthAccount(ctx, provider);
		if (!result.ok) {
			this.view.status = {
				tone: "error",
				text: sanitizeErrorText(result.error ?? "Could not capture the current login."),
			};
			return;
		}
		const text =
			result.action === "added"
				? `Captured ${result.name} into a new accounts pool.`
				: result.action === "updated"
					? `Updated ${result.name}.`
					: `${result.name} is already in the pool.`;
		this.view.status = { tone: "success", text };
		this.openDetail(this.controller.findPool(ctx, provider)?.providerId ?? provider);
	}

	/** Save what an import card collected; true when the pool gained keys. */
	async importKeys(
		ctx: ExtensionContext,
		provider: string,
		mode: ImportMode,
		input: string,
		label?: string,
	): Promise<boolean> {
		const pool = this.controller.findPool(ctx, provider)?.pool;
		if (pool && pool.kind !== "keys") {
			this.view.status = {
				tone: "error",
				text: `${pool.name} is an accounts pool — press n to capture an OAuth login.`,
			};
			return false;
		}
		const existing = (pool?.keys ?? []).map((entry) => ({ name: entry.name, value: entry.value }));

		let parsed: BulkKeyParseResult | { error: string };
		if (mode === "paste") {
			parsed = parseBulkKeys(input, existing);
		} else if (mode === "file") {
			if (input.trim() === "") {
				this.view.status = { tone: "info", text: "Bulk add cancelled — nothing changed." };
				return false;
			}
			parsed = loadBulkKeysFromFile(input, existing);
		} else {
			if (input.trim() === "") {
				this.view.status = { tone: "info", text: "No key added." };
				return false;
			}
			// A single key is stored whole: a credential that contains `=` is never cut into a
			// label here. Raw paste goes through the same whole-line reading.
			parsed = parseBulkKeys(input, existing, { raw: true });
		}
		if ("error" in parsed) {
			this.view.status = { tone: "error", text: `Import failed: ${sanitizeErrorText(parsed.error)}` };
			return false;
		}
		const parsedCounts = { added: parsed.added.length, duplicates: parsed.duplicates.length, invalid: parsed.invalid };
		if (parsed.added.length === 0) {
			const text =
				mode === "single"
					? parsed.invalid > 0
						? "Key not added — it must be at least 8 characters."
						: "Key not added — that key is already in this pool."
					: formatBulkSummary(parsedCounts);
			this.view.status = { tone: "warning", text };
			return false;
		}
		const trimmedLabel = mode === "single" && typeof label === "string" ? label.trim() : "";
		if (trimmedLabel !== "" && parsed.added[0] !== undefined) {
			const named = uniquePoolEntryName(
				trimmedLabel,
				existing.map((entry) => entry.name),
			);
			parsed.added[0] = { name: named.name, value: parsed.added[0].value };
		}
		const result = await this.controller.addKeysBulk(ctx, provider, parsed.added);
		if (!result.ok) {
			this.view.status = { tone: "error", text: sanitizeErrorText(result.error ?? "Could not save the keys.") };
			return false;
		}
		const collisions = result.skipped?.length ?? Math.max(0, parsed.added.length - result.added);
		const counts = {
			added: result.added,
			duplicates: parsed.duplicates.length,
			invalid: parsed.invalid,
			skipped: collisions,
		};
		if (result.added === 0) {
			this.view.status = { tone: "warning", text: formatBulkSummary(counts) };
			return false;
		}
		this.view.status = { tone: "success", text: formatBulkSummary(counts) };
		return true;
	}

	/** Remove one entry; the in-shell confirmation card already agreed. */
	async removeEntry(ctx: ExtensionContext, provider: string, entry: string): Promise<void> {
		const result = await this.controller.removeEntry(ctx, provider, entry);
		this.view.status = result.ok
			? { tone: "success", text: `Removed ${entry} from ${provider}.` }
			: { tone: "error", text: sanitizeErrorText(result.error ?? "Could not remove the entry.") };
	}
}

// ---------------------------------------------------------------------------
// Component: keys → state, frame → lines
// ---------------------------------------------------------------------------

function printableChar(data: string): string | undefined {
	const kitty = decodeKittyPrintable(data);
	if (kitty !== undefined) return kitty;
	if (data.length === 0) return undefined;
	for (const ch of data) {
		const code = ch.codePointAt(0) ?? 0;
		if (code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return undefined;
	}
	return visibleWidth(data) === 1 ? data : undefined;
}

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

/** Pasted text as stored: CRLF and lone CR become newlines, tabs become spaces, other control bytes go. */
function pasteText(raw: string): string {
	return stripTerminalSequences(raw)
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, " ")
		.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
}

function firstLine(text: string): string {
	return text.split("\n").find((line) => line.trim() !== "") ?? "";
}

/** Typed text: one printable character, or a plain chunk from a terminal without bracketed paste. */
function typedText(data: string): string | undefined {
	const char = printableChar(data);
	if (char !== undefined) return char;
	return /[\u0000-\u001f\u007f-\u009f]/.test(data) ? undefined : data;
}

export class KeyGateTuiComponent implements Component {
	private pending: Promise<void> = Promise.resolve();
	private readonly session: KeyGateTuiSession;
	private readonly ctx: ExtensionContext;
	private readonly theme: TuiTheme;
	private readonly host: TuiHost | undefined;
	private readonly done: (result: undefined) => void;
	/** Text of a bracketed paste still arriving across several inputs. */
	private pasteTail: string | undefined;

	constructor(
		session: KeyGateTuiSession,
		ctx: ExtensionContext,
		theme: TuiTheme,
		host: TuiHost | undefined,
		done: (result: undefined) => void,
	) {
		this.session = session;
		this.ctx = ctx;
		this.theme = theme;
		this.host = host;
		this.done = done;
	}
	render(width: number): string[] {
		const rows = this.host?.terminal?.rows ?? 24;
		return renderTui(this.session.snapshot, this.session.view, {
			width,
			height: Math.max(1, rows - 1),
			theme: this.theme,
		});
	}

	invalidate(): void {
		// Stateless rendering: nothing cached.
	}

	/** Resolve once every queued controller action has finished (used by tests). */
	async flush(): Promise<void> {
		let seen: Promise<void> | undefined;
		while (seen !== this.pending) {
			seen = this.pending;
			await seen;
		}
	}

	handleInput(data: string): void {
		if (typeof data !== "string" || data.length === 0) return;
		const view = this.session.view;
		if (matchesKey(data, "ctrl+c")) {
			this.done(undefined);
			return;
		}
		if (view.dialog !== undefined) {
			this.handleDialogInput(data);
			this.requestRender();
			return;
		}
		if (view.editing) {
			this.handleEditInput(data);
			this.requestRender();
			return;
		}
		if (matchesKey(data, "shift+tab")) {
			this.switchTab(-1);
			return;
		}
		if (matchesKey(data, "tab")) {
			this.switchTab(1);
			return;
		}
		if (view.tab === "pools") this.handlePoolsInput(data);
		else if (view.tab === "triggers") this.handleTriggersInput(data);
		else this.handleSettingsInput(data);
		this.requestRender();
	}

	private requestRender(): void {
		try {
			this.host?.requestRender();
		} catch {
			// Rendering must never break input handling.
		}
	}

	private setStatus(tone: StatusTone, text: string): void {
		this.session.view.status = { tone, text: sanitizeErrorText(text) };
	}

	private switchTab(direction: 1 | -1): void {
		const view = this.session.view;
		view.tab = cycleTab(view.tab, direction);
		view.reordering = undefined;
		view.status = undefined;
		this.requestRender();
	}

	private run(action: () => Promise<void>): void {
		this.pending = this.pending
			.then(async () => {
				try {
					await action();
				} catch {
					this.setStatus("error", "Unexpected error — nothing was changed.");
				}
			})
			.then(() => {
				try {
					this.session.refresh(this.ctx);
				} catch {
					// Keep the last snapshot if the controller cannot be read.
				}
				this.requestRender();
			});
	}

	private isClose(data: string): boolean {
		return matchesKey(data, "q") || matchesKey(data, "escape");
	}


	// -- Pools ----------------------------------------------------------------

	private handlePoolsInput(data: string): void {
		const view = this.session.view;
		const snapshot = this.session.snapshot;
		switch (view.poolsMode) {
			case "list": {
				const items = snapshot.pools;
				if (matchesKey(data, "up")) view.selected = wrap(view.selected - 1, items.length);
				else if (matchesKey(data, "down")) view.selected = wrap(view.selected + 1, items.length);
				else if (matchesKey(data, "home")) view.selected = 0;
				else if (matchesKey(data, "end")) view.selected = Math.max(0, items.length - 1);
				else if (matchesKey(data, "a")) {
					view.poolsMode = "add";
					view.addFilter = "";
					view.addSelected = 0;
				} else if (this.isClose(data)) {
					this.done(undefined);
				} else if (matchesKey(data, "enter") || matchesKey(data, "space")) {
					const item = items[clamp(view.selected, 0, Math.max(0, items.length - 1))];
					if (!item) {
						this.setStatus("info", "No providers yet — press a to add one.");
					} else if (item.hasPool) {
						this.session.openDetail(item.providerId);
					} else {
						this.startPoolCreation(item.providerId);
					}
				}
				return;
			}
			case "detail": {
				const providerId = view.detailProvider;
				const pool = providerId ? poolFor(snapshot, providerId) : undefined;
				const entries = providerId ? buildEntryViews(snapshot, providerId, snapshot.now) : [];
				const target = pool?.name ?? providerId;
				const activeReorder =
					providerId && view.reordering?.provider === providerId
						? detailDisplayEntries(entries, view, providerId).reordering
						: undefined;
				if (view.reordering !== undefined && activeReorder === undefined) {
					view.reordering = undefined;
				}
				if (activeReorder !== undefined && providerId && target) {
					const loginOffset = entries[0]?.readOnly === true ? 1 : 0;
					const poolCount = entries.length - loginOffset;
					if (matchesKey(data, "escape")) {
						view.reordering = undefined;
						view.detailSelected = loginOffset + activeReorder.fromIndex;
						this.setStatus("info", "Reorder cancelled.");
					} else if (matchesKey(data, "up")) {
						const next = Math.max(0, activeReorder.targetIndex - 1);
						view.reordering = { ...activeReorder, targetIndex: next };
						view.detailSelected = loginOffset + next;
					} else if (matchesKey(data, "down")) {
						const next = Math.min(poolCount - 1, activeReorder.targetIndex + 1);
						view.reordering = { ...activeReorder, targetIndex: next };
						view.detailSelected = loginOffset + next;
					} else if (matchesKey(data, "home")) {
						view.reordering = { ...activeReorder, targetIndex: 0 };
						view.detailSelected = loginOffset;
					} else if (matchesKey(data, "end")) {
						const next = Math.max(0, poolCount - 1);
						view.reordering = { ...activeReorder, targetIndex: next };
						view.detailSelected = loginOffset + next;
					} else if (matchesKey(data, "enter") || matchesKey(data, "space")) {
						view.reordering = undefined;
						if (activeReorder.targetIndex === activeReorder.fromIndex) {
							view.detailSelected = loginOffset + activeReorder.fromIndex;
							this.setStatus("info", "Order unchanged.");
						} else {
							this.run(() => this.moveEntry(target, activeReorder.entry, activeReorder.targetIndex, loginOffset, poolCount));
						}
					}
					return;
				}
				const selected = entries[clamp(view.detailSelected, 0, Math.max(0, entries.length - 1))];
				if (matchesKey(data, "escape")) {
					view.reordering = undefined;
					view.poolsMode = "list";
					return;
				}
				if (matchesKey(data, "q")) {
					this.done(undefined);
					return;
				}
				if (!providerId || !target) return;
				if (matchesKey(data, "up")) view.detailSelected = wrap(view.detailSelected - 1, entries.length);
				else if (matchesKey(data, "down")) view.detailSelected = wrap(view.detailSelected + 1, entries.length);
				else if (matchesKey(data, "home")) view.detailSelected = 0;
				else if (matchesKey(data, "end")) view.detailSelected = Math.max(0, entries.length - 1);
				else if (matchesKey(data, "enter") || matchesKey(data, "space")) {
					if (!selected) this.setStatus("info", "No entries yet — press n to add one.");
					else if (selected.readOnly === true) {
						this.setStatus("info", "auth.json is prioritized by Prioritize auth.json in Settings and cannot be pinned.");
					} else this.run(() => this.pinEntry(target, selected.name));
				} else if (matchesKey(data, "n")) {
					if (!pool || pool.kind === "keys") {
						if (snapshot.config.promptKeyName === true) {
							this.openDialog({ kind: "single-key-name", provider: target, buffer: "" });
						} else {
							this.openDialog({ kind: "single-key", provider: target, buffer: "" });
						}
					} else this.run(() => this.captureOAuth(target));
				} else if (matchesKey(data, "b")) {
					if (!pool || pool.kind === "keys") this.openDialog({ kind: "import-mode", provider: target, creating: false, selected: 0 });
					else this.setStatus("warning", "Bulk add is for API-key pools — press n to capture an OAuth login.");
				} else if (matchesKey(data, "e")) {
					if (!selected) this.setStatus("info", "No entry selected.");
					else if (selected.readOnly === true) {
						this.setStatus("info", "auth.json is managed by pi and cannot be renamed.");
					} else {
						this.openDialog({ kind: "rename-entry", provider: target, entry: selected.name, buffer: selected.name });
					}
				} else if (matchesKey(data, "m")) {
					if (!selected) this.setStatus("info", "No entry selected.");
					else if (selected.readOnly === true) {
						this.setStatus("info", "auth.json is managed by pi and cannot be reordered.");
					} else {
						const loginOffset = entries[0]?.readOnly === true ? 1 : 0;
						const poolEntriesCount = entries.length - loginOffset;
						const poolIndex = clamp(view.detailSelected, 0, Math.max(0, entries.length - 1)) - loginOffset;
						if (poolEntriesCount <= 1) this.setStatus("info", "Add another entry to reorder.");
						else {
							view.reordering = { provider: providerId, entry: selected.name, fromIndex: poolIndex, targetIndex: poolIndex };
							view.status = undefined;
						}
					}
				} else if (matchesKey(data, "r")) {
					if (!selected) this.setStatus("info", "No entry selected.");
					else if (!selected.exhausted) this.setStatus("info", `${selected.name} is not exhausted.`);
					else if (selected.readOnly !== true && STORED_LOGIN_ALIASES.includes(selected.name)) {
						// The controller reads this name as pi's /login key, not as the pool key it is.
						this.setStatus(
							"warning",
							`"${selected.name}" shares a reserved auth.json name — re-enabling by name targets pi's auth.json key. Press R to re-enable all exhausted entries in this pool.`,
						);
					} else this.run(() => this.enableExhausted(target, selected.name));
				} else if (matchesKey(data, "shift+r")) {
					if (!entries.some((entry) => entry.exhausted)) this.setStatus("info", "No exhausted entries in this pool.");
					else this.run(() => this.enableExhausted(target));
				} else if (matchesKey(data, "d")) {
					if (!selected) this.setStatus("info", "No entry selected.");
					else if (selected.readOnly === true) {
						this.setStatus("info", "auth.json is managed by pi and cannot be removed here. Run /logout to clear it.");
					} else this.openDialog({ kind: "confirm-remove", provider: target, entry: selected.name });
				}
				return;
			}
			case "add": {
				const candidates = addCandidates(snapshot, view.addFilter);
				if (matchesKey(data, "escape")) {
					view.poolsMode = "list";
				} else if (matchesKey(data, "up")) {
					view.addSelected = wrap(view.addSelected - 1, candidates.length);
				} else if (matchesKey(data, "down")) {
					view.addSelected = wrap(view.addSelected + 1, candidates.length);
				} else if (matchesKey(data, "enter")) {
					const candidate = candidates[clamp(view.addSelected, 0, Math.max(0, candidates.length - 1))];
					if (!candidate) this.setStatus("info", "No provider matches — press Esc and try another name.");
					else this.startPoolCreation(candidate.providerId);
				} else if (matchesKey(data, "backspace")) {
					view.addFilter = [...view.addFilter].slice(0, -1).join("");
					view.addSelected = 0;
				} else {
					const ch = printableChar(data);
					if (ch !== undefined) {
						view.addFilter += ch;
						view.addSelected = 0;
					}
				}
				return;
			}
			case "kind": {
				const providerId = view.kindProvider;
				if (providerId === undefined) {
					view.poolsMode = "list";
					return;
				}
				const choice = poolKindOptions(snapshot, providerId);
				if (matchesKey(data, "up")) view.kindSelected = wrap(view.kindSelected - 1, choice.kinds.length);
				else if (matchesKey(data, "down")) view.kindSelected = wrap(view.kindSelected + 1, choice.kinds.length);
				else if (this.isClose(data)) view.poolsMode = "list";
				else if (matchesKey(data, "enter") || matchesKey(data, "space")) {
					const kind = choice.kinds[clamp(view.kindSelected, 0, choice.kinds.length - 1)];
					if (kind) this.createPool(providerId, kind);
				}
				return;
			}
		}
	}

	private startPoolCreation(providerId: string): void {
		const view = this.session.view;
		const choice = poolKindOptions(this.session.snapshot, providerId);
		view.kindProvider = providerId;
		view.kindSelected = Math.max(0, choice.kinds.indexOf(choice.defaultKind));
		if (choice.kinds.length === 1) {
			this.createPool(providerId, choice.defaultKind);
			return;
		}
		view.poolsMode = "kind";
	}

	/** A chosen pool kind: keys open the import card, accounts capture the current login. */
	private createPool(providerId: string, kind: PoolKind): void {
		if (kind === "keys") this.openDialog({ kind: "import-mode", provider: providerId, creating: true, selected: 0 });
		else this.run(() => this.session.createOAuthPool(this.ctx, providerId));
	}

	private async pinEntry(provider: string, entry: string): Promise<void> {
		const result = await this.session.controller.pinEntry(this.ctx, provider, entry);
		if (!result.ok) this.setStatus("error", result.error ?? "Could not switch entry.");
		else this.setStatus("success", result.alreadyUsing ? `Already using ${entry}.` : `Switched ${provider} to ${entry}.`);
	}

	private async captureOAuth(provider: string): Promise<void> {
		const result = await this.session.controller.captureOAuthAccount(this.ctx, provider);
		if (!result.ok) {
			this.setStatus("error", result.error ?? "Could not capture the current login.");
			return;
		}
		const text =
			result.action === "added"
				? `Captured ${result.name}.`
				: result.action === "updated"
					? `Updated ${result.name}.`
					: `${result.name} is already in the pool.`;
		this.setStatus("success", text);
	}

	private async enableExhausted(provider: string, name?: string): Promise<void> {
		const result = await this.session.controller.enableExhausted(this.ctx, provider, name);
		if (!result.ok) {
			this.setStatus("error", result.error ?? "Could not re-enable.");
			return;
		}
		if (result.cleared === 0) {
			this.setStatus("info", name ? `${name} is not exhausted.` : "No exhausted entries in this pool.");
			return;
		}
		this.setStatus("success", name ? `Re-enabled ${name}.` : `Re-enabled ${result.cleared} exhausted entries.`);
	}

	private async renameEntry(provider: string, oldName: string, newName: string): Promise<void> {
		const trimmed = newName.trim();
		if (trimmed === "") {
			this.setStatus("warning", "Entry name cannot be empty.");
			return;
		}
		if (trimmed === oldName) {
			this.setStatus("info", "Name unchanged.");
			return;
		}
		const result = await this.session.controller.renameEntry(this.ctx, provider, oldName, trimmed);
		if (!result.ok) {
			this.setStatus("error", result.error ?? "Could not rename entry.");
			return;
		}
		this.setStatus("success", `Renamed ${oldName} → ${result.name ?? trimmed}.`);
	}

	private async moveEntry(
		provider: string,
		entryName: string,
		toIndex: number,
		loginOffset: number,
		totalCount: number,
	): Promise<void> {
		const result = await this.session.controller.moveEntry(this.ctx, provider, entryName, toIndex);
		if (!result.ok) {
			this.setStatus("error", result.error ?? "Could not reorder entry.");
			return;
		}
		const nextIndex = result.index ?? toIndex;
		this.session.view.detailSelected = loginOffset + nextIndex;
		this.setStatus("success", `Moved ${entryName} to position ${nextIndex + 1} of ${totalCount}.`);
	}

	// -- Dialogs --------------------------------------------------------------

	private openDialog(dialog: TuiDialog): void {
		this.pasteTail = undefined;
		this.session.view.dialog = dialog;
		this.session.view.status = undefined;
	}

	/**
	 * Bracketed paste arrives wrapped in `\u001b[200~ … \u001b[201~`, sometimes split across
	 * inputs: its text is inserted verbatim and must never be read as key presses.
	 */
	private handleDialogInput(data: string): void {
		if (this.pasteTail !== undefined) {
			const end = data.indexOf(PASTE_END);
			const text = this.pasteTail + (end === -1 ? data : data.slice(0, end));
			this.pasteTail = end === -1 ? text : undefined;
			if (end === -1) return;
			this.insertText(text);
			const rest = data.slice(end + PASTE_END.length);
			if (rest !== "") this.handleDialogInput(rest);
			return;
		}
		const start = data.indexOf(PASTE_START);
		if (start === -1) {
			this.handleDialogKey(data);
			return;
		}
		const before = data.slice(0, start);
		const after = data.slice(start + PASTE_START.length);
		const end = after.indexOf(PASTE_END);
		if (before !== "") this.handleDialogKey(before);
		if (end === -1) {
			this.pasteTail = after;
			return;
		}
		this.insertText(after.slice(0, end));
		const rest = after.slice(end + PASTE_END.length);
		if (rest !== "") this.handleDialogInput(rest);
	}

	private insertText(raw: string): void {
		const dialog = this.session.view.dialog;
		if (dialog === undefined || !("buffer" in dialog)) return;
		const text = pasteText(raw);
		const multi = dialog.kind === "bulk-paste" || dialog.kind === "bulk-raw";
		dialog.buffer += multi ? text : firstLine(text);
	}

	private handleDialogKey(data: string): void {
		const view = this.session.view;
		const dialog = view.dialog;
		if (dialog === undefined) return;
		if (matchesKey(data, "escape")) {
			this.closeDialog(dialog);
			return;
		}
		if (!("buffer" in dialog)) {
			if (dialog.kind === "import-mode") {
				this.moveImportMode(dialog, data);
			} else if (matchesKey(data, "enter") || matchesKey(data, "y")) {
				view.dialog = undefined;
				this.run(() => this.session.removeEntry(this.ctx, dialog.provider, dialog.entry));
			} else if (matchesKey(data, "n")) {
				this.closeDialog(dialog);
			}
			return;
		}
		const text = typedText(data);
		const multi = dialog.kind === "bulk-paste" || dialog.kind === "bulk-raw";
		if (matchesKey(data, "enter")) {
			if (multi) dialog.buffer += "\n";
			else this.submitDialog(dialog);
		} else if (multi && (matchesKey(data, "ctrl+s") || matchesKey(data, "ctrl+d"))) {
			this.submitDialog(dialog);
		} else if (matchesKey(data, "backspace")) {
			dialog.buffer = [...dialog.buffer].slice(0, -1).join("");
		} else if (text !== undefined) {
			dialog.buffer += multi ? text : firstLine(text);
		}
	}

	private moveImportMode(dialog: Extract<TuiDialog, { kind: "import-mode" }>, data: string): void {
		const modes = importModes(dialog.creating);
		if (matchesKey(data, "up")) dialog.selected = wrap(dialog.selected - 1, modes.length);
		else if (matchesKey(data, "down")) dialog.selected = wrap(dialog.selected + 1, modes.length);
		else if (matchesKey(data, "home")) dialog.selected = 0;
		else if (matchesKey(data, "end")) dialog.selected = Math.max(0, modes.length - 1);
		else if (matchesKey(data, "enter") || matchesKey(data, "space")) {
			const mode = modes[clamp(dialog.selected, 0, Math.max(0, modes.length - 1))];
			if (mode === undefined) return;
			if (mode === "single" && this.session.snapshot.config.promptKeyName === true) {
				this.openDialog({ kind: "single-key-name", provider: dialog.provider, buffer: "", back: { ...dialog } });
				return;
			}
			const kind =
				mode === "paste" ? "bulk-paste" : mode === "raw" ? "bulk-raw" : mode === "file" ? "import-file" : "single-key";
			this.openDialog({ kind, provider: dialog.provider, buffer: "", back: { ...dialog } });
		}
	}

	private closeDialog(dialog: TuiDialog): void {
		const view = this.session.view;
		if ("back" in dialog && dialog.back !== undefined) {
			view.dialog = dialog.back;
			return;
		}
		view.dialog = undefined;
		if (dialog.kind === "import-mode") {
			this.setStatus("info", dialog.creating ? "No keys added — pool not created." : "Bulk add cancelled — nothing changed.");
		} else if (dialog.kind === "single-key" || dialog.kind === "single-key-name") {
			this.setStatus("info", "No key added.");
		} else if (dialog.kind === "rename-entry") {
			this.setStatus("info", "Rename cancelled.");
		} else if (dialog.kind === "confirm-remove") {
			this.setStatus("info", "Nothing removed.");
		}
	}

	private submitDialog(
		dialog: Extract<TuiDialog, { kind: "bulk-paste" | "bulk-raw" | "import-file" | "single-key-name" | "single-key" | "rename-entry" }>,
	): void {
		if (dialog.kind === "single-key-name") {
			const label = dialog.buffer.trim();
			this.openDialog({
				kind: "single-key",
				provider: dialog.provider,
				buffer: "",
				...(label !== "" ? { name: label } : {}),
				back: { ...dialog },
			});
			return;
		}
		if (dialog.kind === "rename-entry") {
			const { provider, entry, buffer } = dialog;
			this.session.view.dialog = undefined;
			this.run(() => this.renameEntry(provider, entry, buffer));
			return;
		}
		const mode: ImportMode =
			dialog.kind === "bulk-paste" ? "paste" : dialog.kind === "bulk-raw" ? "raw" : dialog.kind === "import-file" ? "file" : "single";
		const { provider, buffer } = dialog;
		const label = dialog.kind === "single-key" ? dialog.name : undefined;
		this.session.view.dialog = undefined;
		this.run(async () => {
			if (await this.session.importKeys(this.ctx, provider, mode, buffer, label)) {
				// Open the provider pi resolved, not the pool's configured spelling of its name.
				this.session.openDetail(this.session.controller.findPool(this.ctx, provider)?.providerId ?? provider);
			}
		});
	}

	// -- Triggers -------------------------------------------------------------

	private handleTriggersInput(data: string): void {
		const view = this.session.view;
		const snapshot = this.session.snapshot;
		const rows = triggerRows(snapshot, view);
		const pools = providerPools(snapshot);
		if (matchesKey(data, "up")) view.triggersSelected = wrap(view.triggersSelected - 1, rows.length);
		else if (matchesKey(data, "down")) view.triggersSelected = wrap(view.triggersSelected + 1, rows.length);
		else if (matchesKey(data, "home")) view.triggersSelected = 0;
		else if (matchesKey(data, "end")) view.triggersSelected = Math.max(0, rows.length - 1);
		else if (matchesKey(data, "left")) view.triggersProvider = wrap(view.triggersProvider - 1, pools.length);
		else if (matchesKey(data, "right")) view.triggersProvider = wrap(view.triggersProvider + 1, pools.length);
		else if (this.isClose(data)) this.done(undefined);
		else if (matchesKey(data, "enter") || matchesKey(data, "space")) {
			const row = rows[clamp(view.triggersSelected, 0, Math.max(0, rows.length - 1))];
			if (row) this.run(() => this.applyTrigger(row));
		}
	}

	private async applyTrigger(pressed: TriggerRow): Promise<void> {
		const controller = this.session.controller;
		// The row was read when the key was pressed. Actions are queued, and the one before
		// this one has already saved and refreshed by now, so the row is read again here: two
		// quick Enters are two toggles, not the same toggle twice. It is looked up by what it
		// names — not by the selection — so moving between the presses changes nothing.
		const snapshot = this.session.snapshot;
		const pool =
			pressed.scope === "provider"
				? providerPools(snapshot).find((candidate) => candidate.name === pressed.provider)
				: undefined;
		const row = triggerRowsFor(snapshot, pool).find(
			(candidate) => candidate.scope === pressed.scope && candidate.key === pressed.key,
		);
		// The pool this was pressed on is gone.
		if (!row) return;
		const global = row.scope === "global";
		// The name `global` in any case selects the global defaults (the CLI dispatcher lowercases
		// the operand), so a pool that happens to carry that name cannot be addressed: only the
		// global card may write it.
		if (!global && (row.provider ?? "").toLowerCase() === "global") {
			this.setStatus(
				"warning",
				`"${row.provider}" is a pool here, but that name (in any case) belongs to the global defaults — rename the pool in pi-keygate.json to give it overrides of its own.`,
			);
			return;
		}
		const value = global ? !row.effective : cycleTriggerOverride(row.override);
		const result = await controller.setTrigger(this.ctx, global ? "global" : (row.provider ?? "global"), row.key, value);
		if (!result.ok) {
			this.setStatus("error", result.error ?? "Could not save the trigger.");
			return;
		}
		// An inherited override reports the global default it falls back to, never the
		// override it just left.
		const defaultValue = this.session.snapshot.config.triggers[row.key] === true;
		const shown = global ? (value ? "ON" : "OFF") : formatTriggerOverride(defaultValue, value);
		this.setStatus("success", global ? `${row.label} → ${shown}` : `${row.provider} · ${row.label} → ${shown}`);
	}

	// -- Settings -------------------------------------------------------------

	private handleSettingsInput(data: string): void {
		const view = this.session.view;
		const snapshot = this.session.snapshot;
		const rows = settingsRows(snapshot, view);
		const pools = providerPools(snapshot);
		if (matchesKey(data, "up")) view.settingsSelected = wrap(view.settingsSelected - 1, rows.length);
		else if (matchesKey(data, "down")) view.settingsSelected = wrap(view.settingsSelected + 1, rows.length);
		else if (matchesKey(data, "home")) view.settingsSelected = 0;
		else if (matchesKey(data, "end")) view.settingsSelected = Math.max(0, rows.length - 1);
		else if (matchesKey(data, "left")) view.settingsProvider = wrap(view.settingsProvider - 1, pools.length);
		else if (matchesKey(data, "right")) view.settingsProvider = wrap(view.settingsProvider + 1, pools.length);
		else if (this.isClose(data)) {
			this.done(undefined);
		} else if (matchesKey(data, "enter") || matchesKey(data, "space")) {
			const row = rows[clamp(view.settingsSelected, 0, Math.max(0, rows.length - 1))];
			if (!row) return;
			if (row.action.type === "number") {
				view.editing = { rowId: `${row.section}.${row.id}`, buffer: "" };
				return;
			}
			if (row.action.type === "none") {
				this.setStatus("info", row.action.reason);
				return;
			}
			const pool = providerPools(snapshot)[view.settingsProvider];
			this.run(() => this.applySetting(row, pool?.name));
		}
	}

	private handleEditInput(data: string): void {
		const view = this.session.view;
		const editing = view.editing;
		if (!editing) return;
		const row = settingsRows(this.session.snapshot, view).find(
			(candidate) => `${candidate.section}.${candidate.id}` === editing.rowId,
		);
		if (matchesKey(data, "escape") || !row || row.action.type !== "number") {
			view.editing = undefined;
			return;
		}
		if (matchesKey(data, "enter")) {
			view.editing = undefined;
			if (editing.buffer.trim() === "") return;
			const action = row.action;
			const value = parseSettingNumber(editing.buffer, action);
			if (value === undefined) {
				const range = numberRange(action.min, action.max, action.unit);
				this.setStatus("error", `${row.label} must be a whole number, ${range}.`);
				return;
			}
			const id = action.id;
			const shown = action.unit === "seconds" ? `${value / 1000} s` : String(value);
			this.run(async () => {
				const result = await this.session.controller.setGlobalSetting(this.ctx, { [id]: value });
				if (!result.ok) this.setStatus("error", result.error ?? "Could not save the setting.");
				else this.setStatus("success", `${row.label} → ${shown}.`);
			});
			return;
		}
		if (matchesKey(data, "backspace")) {
			editing.buffer = editing.buffer.slice(0, -1);
			return;
		}
		const ch = printableChar(data);
		if (ch !== undefined && /^[0-9]$/.test(ch)) editing.buffer += ch;
	}

	private async applySetting(pressed: SettingsRow, providerName: string | undefined): Promise<void> {
		const controller = this.session.controller;
		// The row was read when the key was pressed. Actions are queued, and the one before
		// this one has already saved and refreshed by now, so the row is read again here: two
		// quick Enters are two toggles, not the same toggle twice. It is looked up by what it
		// names — not by the selection — so moving between the presses changes nothing.
		const snapshot = this.session.snapshot;
		const pool =
			providerName === undefined ? undefined : providerPools(snapshot).find((candidate) => candidate.name === providerName);
		const row = settingsRowsFor(snapshot, pool).find(
			(candidate) => candidate.section === pressed.section && candidate.id === pressed.id,
		);
		// The pool, or the row itself, is gone.
		if (!row) return;
		const config = snapshot.config;
		const fail = (error: string | undefined, fallback: string) => this.setStatus("error", error ?? fallback);
		const saved = (text: string) => this.setStatus("success", text);

		switch (row.action.type) {
			case "cycle-notifications": {
				const current = config.notifications ?? "all";
				const next = NOTIFICATION_LEVELS[wrap(NOTIFICATION_LEVELS.indexOf(current) + 1, NOTIFICATION_LEVELS.length)] ?? "all";
				const result = await controller.setNotifications(this.ctx, next);
				if (!result.ok) fail(result.error, "Could not save notifications.");
				else saved(`Notifications → ${next}.`);
				return;
			}
			case "toggle-global-leases": {
				const next = !config.leases;
				const result = await controller.setGlobalSetting(this.ctx, { leases: next });
				if (!result.ok) fail(result.error, "Could not save leases.");
				else saved(`Multi-window leases → ${next ? "ON" : "OFF"}.`);
				return;
			}
			case "cycle-strategy": {
				if (!providerName) return;
				const options = row.action.options;
				if (options.length === 0) return;
				const current = row.value;
				const next = options[wrap(options.indexOf(current as RotationStrategy) + 1, options.length)];
				const result = await controller.setProviderSetting(this.ctx, providerName, { strategy: next });
				if (!result.ok) fail(result.error, "Could not save the strategy.");
				else saved(`${providerName} strategy → ${next}.`);
				return;
			}
			case "cycle-provider-leases": {
				if (!providerName) return;
				const next = cycleTriggerOverride(pool?.leases);
				if (next === undefined) {
					if (await this.clearProviderLeaseOverride(providerName)) saved(`${providerName} leases → Inherit.`);
					return;
				}
				const result = await controller.setProviderSetting(this.ctx, providerName, { leases: next });
				if (!result.ok) fail(result.error, "Could not save leases.");
				else saved(`${providerName} leases → ${next ? "ON" : "OFF"}.`);
				return;
			}
			case "toggle-takeover-oauth": {
				if (!providerName) return;
				const result = await controller.setProviderSetting(this.ctx, providerName, {
					takeoverOAuth: row.value !== "ON",
				});
				if (!result.ok) fail(result.error, "Could not save takeover OAuth.");
				else saved(`${providerName} takeover OAuth → ${row.value === "ON" ? "OFF" : "ON"}.`);
				return;
			}
			case "toggle-quota-footer": {
				if (!providerName) return;
				const result = await controller.setProviderSetting(this.ctx, providerName, {
					quotaFooter: row.value !== "ON",
				});
				if (!result.ok) fail(result.error, "Could not save the quota footer.");
				else saved(`${providerName} quota footer → ${row.value === "ON" ? "OFF" : "ON"}.`);
				return;
			}
			case "toggle-global-login-first": {
				const next = !(config.useStoredLoginFirst ?? true);
				const result = await controller.setGlobalSetting(this.ctx, { useStoredLoginFirst: next });
				if (!result.ok) fail(result.error, "Could not save the setting.");
				else saved(`Prioritize auth.json → ${next ? "ON" : "OFF"}.`);
				return;
			}
			case "cycle-provider-login-first": {
				if (!providerName) return;
				const next = cycleTriggerOverride(pool?.useStoredLoginFirst);
				const result = await controller.setProviderSetting(this.ctx, providerName, { useStoredLoginFirst: next });
				if (!result.ok) fail(result.error, "Could not save the setting.");
				else saved(`${providerName} Prioritize auth.json → ${next === undefined ? "Inherit" : next ? "ON" : "OFF"}.`);
				return;
			}
			case "toggle-global-show-full-keys": {
				const next = !(config.showFullKeys === true);
				const result = await controller.setGlobalSetting(this.ctx, { showFullKeys: next });
				if (!result.ok) fail(result.error, "Could not save the setting.");
				else saved(`Show full keys → ${next ? "ON" : "OFF"}.`);
				return;
			}
			case "toggle-global-startup-notice": {
				const next = !(config.startupNotice === true);
				const result = await controller.setGlobalSetting(this.ctx, { startupNotice: next });
				if (!result.ok) fail(result.error, "Could not save the setting.");
				else saved(`Startup notice → ${next ? "ON" : "OFF"}.`);
				return;
			}
			case "toggle-global-prompt-key-name": {
				const next = !(config.promptKeyName === true);
				const result = await controller.setGlobalSetting(this.ctx, { promptKeyName: next });
				if (!result.ok) fail(result.error, "Could not save the setting.");
				else saved(`Prompt for key name → ${next ? "ON" : "OFF"}.`);
				return;
			}
			case "none": {
				// It was actionable when the key was pressed; an earlier queued action changed that.
				this.setStatus("info", row.action.reason);
				return;
			}
			default:
				return;
		}
	}

	/** Drop a pool's `leases` override so it inherits the global default again. */
	private async clearProviderLeaseOverride(providerName: string): Promise<boolean> {
		const result = updateConfigFile((parsed) => {
			const providers = Array.isArray(parsed.providers) ? (parsed.providers as unknown[]) : [];
			const target = providers.find(
				(candidate): candidate is Record<string, unknown> =>
					typeof candidate === "object" && candidate !== null && (candidate as { name?: unknown }).name === providerName,
			);
			if (!target || !("leases" in target)) return false;
			delete target["leases"];
			return true;
		});
		if ("error" in result) {
			this.setStatus("error", result.error);
			return false;
		}
		await this.session.controller.reloadAll(this.ctx);
		return true;
	}

}

/** Open the tabbed TUI; resolves when the user closes it. */
export async function openKeyGateTui(ctx: ExtensionContext, controller: KeyGateController): Promise<void> {
	if (typeof ctx.ui?.custom !== "function") {
		ctx.ui?.notify?.("keygate: the interactive TUI needs an interactive terminal — use /keygate help.", "warning");
		return;
	}
	await new KeyGateTuiSession(controller).open(ctx);
}

// ---------------------------------------------------------------------------
// Masked key entry (shared by the TUI's own cards and `/keygate add`)
// ---------------------------------------------------------------------------

export interface MaskedKeyPromptOptions {
	/** What the key is for, e.g. `API key for fireworks/key-1`. */
	title: string;
	/** One line under the title; the default says what "masked" means. */
	hint?: string;
}

/** How a masked prompt ended. `unavailable` means no interactive terminal took the prompt. */
export type MaskedKeyResult = { status: "entered"; value: string } | { status: "cancelled" } | { status: "unavailable" };

/**
 * One-line key entry that shows nothing of what is entered, not even its last characters:
 * a rolling suffix would let a recording of the frames rebuild the key. The whole line is the
 * key. Pasted text — bracketed paste, even split across several inputs — is inserted as
 * text and never read as key presses. Deliberately NOT `ctx.ui.input`: that renders its
 * value as typed, so a key would sit on screen, in scrollback and in recordings.
 */
export class MaskedKeyInput implements Component {
	#value = "";
	#pasteTail: string | undefined;
	readonly #host: TuiHost | undefined;
	readonly #theme: TuiTheme;
	readonly #options: MaskedKeyPromptOptions;
	readonly #done: (value: string | undefined) => void;

	constructor(
		host: TuiHost | undefined,
		theme: TuiTheme,
		options: MaskedKeyPromptOptions,
		done: (value: string | undefined) => void,
	) {
		this.#host = host;
		this.#theme = theme;
		this.#options = options;
		this.#done = done;
	}

	handleInput(data: string): void {
		if (this.#pasteTail !== undefined) {
			const end = data.indexOf(PASTE_END);
			const text = this.#pasteTail + (end === -1 ? data : data.slice(0, end));
			this.#pasteTail = end === -1 ? text : undefined;
			if (end === -1) return;
			this.#insert(text);
			const rest = data.slice(end + PASTE_END.length);
			if (rest !== "") this.handleInput(rest);
			return;
		}
		const start = data.indexOf(PASTE_START);
		if (start === -1) {
			this.#key(data);
			return;
		}
		const before = data.slice(0, start);
		const after = data.slice(start + PASTE_START.length);
		const end = after.indexOf(PASTE_END);
		if (before !== "") this.#key(before);
		if (end === -1) {
			this.#pasteTail = after;
			return;
		}
		this.#insert(after.slice(0, end));
		const rest = after.slice(end + PASTE_END.length);
		if (rest !== "") this.handleInput(rest);
	}

	/** Nothing is cached, so an invalidated frame is simply redrawn. */
	invalidate(): void {
		this.#host?.requestRender();
	}

	render(width: number): string[] {
		const fit = (line: string): string => truncateToWidth(line, Math.max(1, width));
		const shown = this.#value === "" ? "" : EDITING_MASK;
		return [
			this.#theme.fg("text", this.#options.title),
			this.#theme.fg(
				"muted",
				this.#options.hint ?? "Nothing of the key is shown while you type — its last four characters appear once it is stored.",
			),
			`${this.#theme.fg("text", shown)}${this.#theme.fg("accent", "▏")}`,
			this.#theme.fg("dim", "[Enter] Add   [Esc] Cancel"),
		].map(fit);
	}

	/** The raw value entered so far — for tests; the UI only ever renders it masked. */
	get value(): string {
		return this.#value;
	}

	#insert(raw: string): void {
		this.#value += firstLine(pasteText(raw));
	}

	#key(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.#done(undefined);
			return;
		}
		if (matchesKey(data, "enter")) {
			this.#done(this.#value.trim());
			return;
		}
		if (matchesKey(data, "backspace")) {
			this.#value = [...this.#value].slice(0, -1).join("");
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.#value = "";
			return;
		}
		const text = typedText(data);
		if (text !== undefined) this.#value += text;
	}
}

/**
 * Ask for one key through the masked prompt. Never falls back to `ctx.ui.input`: when no
 * interactive terminal can host the prompt the result is `unavailable`, and the caller
 * says so instead of asking for the secret in the clear.
 */
export async function promptMaskedKey(ctx: ExtensionContext, options: MaskedKeyPromptOptions): Promise<MaskedKeyResult> {
	if (typeof ctx.ui?.custom !== "function") return { status: "unavailable" };
	let answered = false;
	try {
		const value = await ctx.ui.custom<string | undefined>((host, theme, _keybindings, done) =>
			new MaskedKeyInput(
				host,
				theme,
				options,
				(result) => {
					answered = true;
					done(result);
				},
			),
		);
		if (!answered) return { status: "unavailable" };
		return value === undefined ? { status: "cancelled" } : { status: "entered", value };
	} catch {
		return { status: "unavailable" };
	}
}
