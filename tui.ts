// tui.ts — full-fledged 3-tab /keygate TUI (Pools · Triggers · Settings).
//
// Pure, exported seams (list building, entry badges, row models, rendering) are unit
// tested; the component only maps keys to state changes. Dialogs (editor/input/
// select/confirm) run between component mounts because pi replaces the editor area
// while a dialog is open, so the TUI re-mounts with its view state preserved.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { type Component, decodeKittyPrintable, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	defaultConfig,
	loadBulkKeysFromFile,
	parseBulkKeys,
	STRATEGIES,
	updateConfigFile,
	type BulkKeyParseResult,
} from "./config.ts";
import type { DiscoveredProviderInfo, KeyGateController, ProviderRuntime } from "./index.ts";
import { maskKey } from "./notification.ts";
import { formatRemaining } from "./quota.ts";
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
	quota: "out of credits or balance",
	rateLimit: "slow down, key still funded",
	authError: "invalid or revoked credential",
	refreshFailed: "dead OAuth refresh",
};

const NOTIFICATION_LEVELS = ["all", "quiet", "silent"] as const;
const NOTIFICATION_HINTS: Record<NotificationLevel, string> = {
	all: "every rotation",
	quiet: "failures only",
	silent: "none",
};

const STRATEGY_ORDER = ["failover", "round-robin", "stalest-first", "random", "quota-first"] as const;
const STRATEGY_HINTS: Record<string, string> = {
	failover: "first live entry",
	"round-robin": "rotate on every use",
	"stalest-first": "least recently used",
	random: "random live entry",
	"quota-first": "most quota left",
};

export type AuthKind = "api_key" | "oauth" | "dual" | "none";
const AUTH_LABELS: Record<AuthKind, string> = {
	api_key: "api key",
	oauth: "oauth",
	dual: "api key + oauth",
	none: "unknown auth",
};

export type StatusTone = "success" | "warning" | "error" | "info";
export interface TuiStatus {
	tone: StatusTone;
	text: string;
}

export interface TuiTheme {
	fg(color: string, text: string): string;
	bold?(text: string): string;
}

export interface TuiHost {
	requestRender(): void;
	terminal?: { rows: number };
}

export interface RenderOptions {
	width: number;
	height: number;
	theme: TuiTheme;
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
	activeName?: string;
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
	/** Exhausted reason or remaining cooldown. */
	reason: string;
	active: boolean;
	pinned: boolean;
	exhausted: boolean;
}

function sanitizeReason(raw: unknown): string {
	return String(raw ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
}

function expiryLabel(credential: OAuthCredential | undefined, now: number): string {
	if (!credential) return "no credential";
	const expires = credential.expires;
	if (typeof expires !== "number" || !Number.isFinite(expires)) return "";
	return expires > now ? `expires in ${formatRemaining(expires - now)}` : "expired";
}

interface EntryInput {
	name: string;
	kind: PoolKind;
	value: string;
	credential: OAuthCredential | undefined;
	exhausted: { at: number; reason: string; status?: number } | undefined;
	benchUntil: number;
	active: boolean;
	pinned: boolean;
	now: number;
}

function toEntryView(input: EntryInput): EntryView {
	let state: EntryState = "live";
	let reason = "";
	if (input.exhausted !== undefined) {
		state = "exhausted";
		reason = sanitizeReason(input.exhausted.reason);
	} else if (input.benchUntil > input.now) {
		state = "cooldown";
		reason = formatRemaining(input.benchUntil - input.now);
	}
	return {
		name: input.name,
		kind: input.kind,
		masked: input.kind === "keys" && input.value !== "" ? maskKey(input.value) : "",
		expiry: input.kind === "oauth" ? expiryLabel(input.credential, input.now) : "",
		state,
		reason,
		active: input.active,
		pinned: input.pinned,
		exhausted: state === "exhausted",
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
	editing: { rowId: string; buffer: string } | undefined;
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
		editing: undefined,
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

	if (runtime) {
		return (runtime.keys ?? []).map((entry, index) =>
			toEntryView({
				name: entry.name,
				kind: runtime.kind,
				value: entry.value ?? "",
				credential: entry.credential,
				exhausted: entry.exhausted ?? persisted[entry.name],
				benchUntil: Math.max(entry.cooldownUntil || 0, entry.overloadedUntil || 0, entry.quotaExhaustedUntil || 0),
				active: runtime.currentIndex === index,
				pinned: runtime.pinned === true && runtime.currentIndex === index,
				now,
			}),
		);
	}
	if (!pool) return [];
	const activeName = snapshot.state.providers?.[providerId]?.active;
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
			active: activeName === entry.name,
			pinned: false,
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
	const pool = providerPools(snapshot)[view.triggersProvider];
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

export function strategyOptions(): RotationStrategy[] {
	return STRATEGY_ORDER.filter((strategy): strategy is RotationStrategy => STRATEGIES.has(strategy));
}

export function settingsRows(snapshot: TuiSnapshot, view: TuiViewState): SettingsRow[] {
	const config = snapshot.config;
	const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;
	const rows: SettingsRow[] = [
		{
			section: "global",
			id: "maxRetries",
			label: "Max retries",
			hint: "retries per request (0–10)",
			value: String(config.maxRetries),
			tone: "text",
			action: { type: "number", id: "maxRetries", unit: "count", min: 0, max: 10 },
		},
		{
			section: "global",
			id: "cooldownMs",
			label: "Cooldown",
			hint: "bench after a failed key",
			value: seconds(config.cooldownMs),
			tone: "text",
			action: { type: "number", id: "cooldownMs", unit: "seconds", min: 1, max: 86_400 },
		},
		{
			section: "global",
			id: "overloadedCooldownMs",
			label: "Overload cooldown",
			hint: "provider-wide backoff",
			value: seconds(config.overloadedCooldownMs),
			tone: "text",
			action: { type: "number", id: "overloadedCooldownMs", unit: "seconds", min: 1, max: 86_400 },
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
		hint: "coordinate with other pi windows",
		value: config.leases ? "ON" : "OFF",
		tone: config.leases ? "success" : "muted",
		action: { type: "toggle-global-leases" },
	});

	const pool = providerPools(snapshot)[view.settingsProvider];
	if (!pool) return rows;

	const strategy = pool.strategy ?? "failover";
	rows.push({
		section: "provider",
		id: "strategy",
		label: "Strategy",
		hint: STRATEGY_HINTS[strategy] ?? "",
		value: strategy,
		tone: "text",
		action: { type: "cycle-strategy", options: strategyOptions() },
	});
	const leases = pool.leases;
	rows.push({
		section: "provider",
		id: "leases",
		label: "Leases",
		hint: "override for this pool",
		value: leases === undefined ? formatTriggerOverride(config.leases, undefined) : leases ? "ON" : "OFF",
		tone: leases === undefined ? "dim" : leases ? "success" : "muted",
		action: { type: "cycle-provider-leases" },
	});
	const takeover = pool.takeoverOAuth === true;
	rows.push({
		section: "provider",
		id: "takeoverOAuth",
		label: "Takeover OAuth",
		hint: "keys win over a stored OAuth login",
		value: takeover ? "ON" : "OFF",
		tone: takeover ? "success" : "muted",
		action: { type: "toggle-takeover-oauth" },
	});
	const quota = pool.quota;
	rows.push({
		section: "provider",
		id: "quotaFooter",
		label: "Quota footer",
		hint: quota ? "usage bar under the editor" : "needs a quota block in config",
		value: !quota ? "—" : quota.footer === true ? "ON" : "OFF",
		tone: !quota ? "dim" : quota.footer === true ? "success" : "muted",
		action: quota ? { type: "toggle-quota-footer" } : { type: "none", reason: `${pool.name} has no quota block in pi-keygate.json.` },
	});
	return rows;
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
export function formatBulkSummary(counts: { added: number; duplicates: number; invalid: number }): string {
	const extra: string[] = [];
	if (counts.duplicates > 0) extra.push(`${counts.duplicates} duplicate${counts.duplicates === 1 ? "" : "s"} skipped`);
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

const GUTTER = "  ";
const GUTTER_WIDTH = 2;
const STATUS_ICON: Record<StatusTone, string> = { success: "✓", warning: "!", error: "✗", info: "›" };

function strong(theme: TuiTheme, text: string): string {
	return theme.bold ? theme.bold(text) : text;
}

function fit(line: string, width: number): string {
	return visibleWidth(line) <= width ? line : truncateToWidth(line, Math.max(0, width));
}

function padTo(text: string, columns: number): string {
	const missing = columns - visibleWidth(text);
	return missing > 0 ? `${text}${" ".repeat(missing)}` : text;
}

function clamp(value: number, low: number, high: number): number {
	if (high <= low) return low;
	return Math.min(high, Math.max(low, value));
}

function wrap(value: number, count: number): number {
	return count <= 0 ? 0 : ((value % count) + count) % count;
}

/** Left content with an optional right note; the note disappears before the left is cut. */
function row(left: string, right: string | undefined, width: number, minGap = 2): string {
	const avail = width - GUTTER_WIDTH;
	if (avail <= 0) return "";
	if (right === undefined || right === "") return fit(`${GUTTER}${left}`, width);
	const leftWidth = visibleWidth(left);
	const rightWidth = visibleWidth(right);
	if (leftWidth + minGap + rightWidth <= avail) {
		return `${GUTTER}${left}${" ".repeat(avail - leftWidth - rightWidth)}${right}`;
	}
	return fit(`${GUTTER}${left}`, width);
}

function sectionTitle(title: string, note: string | undefined, width: number, theme: TuiTheme): string {
	return row(theme.fg("dim", title.toUpperCase()), note ? theme.fg("dim", note) : undefined, width);
}

/** Marker + label (+ hint) with a right-aligned value that survives narrow widths. */
function labeledRow(input: {
	marker: string;
	label: string;
	hint: string;
	value: string;
	labelWidth: number;
	width: number;
}): string {
	const avail = input.width - GUTTER_WIDTH;
	const head = `${input.marker} `;
	const headWidth = visibleWidth(head);
	const valueWidth = visibleWidth(input.value);
	const layout = (includeHint: boolean): string | undefined => {
		const label = padTo(truncateToWidth(input.label, input.labelWidth), input.labelWidth);
		const left = `${head}${label}${includeHint && input.hint !== "" ? `  ${input.hint}` : ""}`;
		const leftWidth = visibleWidth(left);
		if (leftWidth + 2 + valueWidth > avail) return undefined;
		return `${GUTTER}${left}${" ".repeat(avail - leftWidth - valueWidth)}${input.value}`;
	};
	const withHint = layout(true);
	if (withHint !== undefined) return withHint;
	const withoutHint = layout(false);
	if (withoutHint !== undefined) return withoutHint;
	const labelBudget = avail - headWidth - 2 - valueWidth;
	if (labelBudget >= 6) {
		const label = truncateToWidth(input.label, labelBudget);
		const used = headWidth + visibleWidth(label) + valueWidth;
		return fit(`${GUTTER}${head}${label}${" ".repeat(Math.max(2, avail - used))}${input.value}`, input.width);
	}
	return fit(`${GUTTER}${head}${input.value}`, input.width);
}

export interface LegendEntry {
	keys: string;
	label: string;
}

export function renderLegend(entries: readonly LegendEntry[], width: number, theme: TuiTheme): string[] {
	const separator = theme.fg("dim", "  ·  ");
	const avail = Math.max(8, width - GUTTER_WIDTH);
	const lines: string[] = [];
	let current = "";
	for (const entry of entries) {
		const segment = `${theme.fg("accent", entry.keys)} ${theme.fg("muted", entry.label)}`;
		const candidate = current === "" ? segment : `${current}${separator}${segment}`;
		if (current !== "" && visibleWidth(candidate) > avail) {
			lines.push(fit(`${GUTTER}${current}`, width));
			current = segment;
		} else {
			current = candidate;
		}
	}
	if (current !== "") lines.push(fit(`${GUTTER}${current}`, width));
	return lines;
}

/** Keep the focused line visible; dim "more" markers appear only when there is room for them. */
function windowLines(lines: string[], focus: number, budget: number, theme: TuiTheme): string[] {
	if (lines.length <= budget) return lines;
	const markers = budget >= 8 ? 2 : 0;
	const room = Math.max(1, budget - markers);
	const start = clamp(focus - Math.floor(room / 2), 0, Math.max(0, lines.length - room));
	const end = Math.min(lines.length, start + room);
	const out: string[] = [];
	if (markers > 0 && start > 0) out.push(`${GUTTER}${theme.fg("dim", `↑ ${start} more`)}`);
	out.push(...lines.slice(start, end));
	if (markers > 0 && end < lines.length) out.push(`${GUTTER}${theme.fg("dim", `↓ ${lines.length - end} more`)}`);
	return out.slice(0, Math.max(1, budget));
}

function renderBorder(width: number, theme: TuiTheme, color: string): string {
	return new DynamicBorder((text) => theme.fg(color, text)).render(Math.max(1, width))[0] ?? "";
}

function renderHeader(active: TuiTab, width: number, theme: TuiTheme, compact: boolean): string[] {
	const lines: string[] = [];
	lines.push(renderBorder(width, theme, "accent"));
	if (!compact) lines.push("");
	const title = `🔑 ${strong(theme, theme.fg("accent", "keygate"))}`;
	const subtitle = theme.fg("muted", "every change saves instantly — no JSON editing");
	lines.push(fit(`${GUTTER}${title}  ${theme.fg("dim", "·")}  ${subtitle}`, width));
	if (!compact) lines.push("");

	const gap = 4;
	const offsets: number[] = [];
	const chunks: string[] = [];
	let column = GUTTER_WIDTH;
	for (const tab of TUI_TABS) {
		offsets.push(column);
		column += TAB_LABELS[tab].length + gap;
		chunks.push(tab === active ? strong(theme, theme.fg("accent", TAB_LABELS[tab])) : theme.fg("muted", TAB_LABELS[tab]));
	}
	lines.push(row(chunks.join(" ".repeat(gap)), theme.fg("dim", "Tab / Shift+Tab"), width, 4));
	const offset = offsets[TUI_TABS.indexOf(active)] ?? GUTTER_WIDTH;
	const label = TAB_LABELS[active];
	lines.push(fit(`${GUTTER}${" ".repeat(Math.max(0, offset - GUTTER_WIDTH))}${theme.fg("accent", "━".repeat(label.length))}`, width));
	return lines.map((line) => fit(line, width));
}

function renderStatus(status: TuiStatus, width: number, theme: TuiTheme): string {
	const color = status.tone === "info" ? "muted" : status.tone;
	return fit(`${GUTTER}${theme.fg(color, `${STATUS_ICON[status.tone]} ${status.text}`)}`, width);
}

// ---------------------------------------------------------------------------
// Pools tab views
// ---------------------------------------------------------------------------

function renderPoolRow(
	item: DiscoveredProviderItem,
	selected: boolean,
	nameWidth: number,
	width: number,
	theme: TuiTheme,
): string {
	const marker = selected ? theme.fg("accent", "▸") : " ";
	const name = selected ? strong(theme, theme.fg("accent", item.providerId)) : theme.fg("text", item.providerId);
	if (!item.hasPool) {
		const left = `${marker} ${padTo(truncateToWidth(name, nameWidth), nameWidth)}  ${theme.fg("muted", AUTH_LABELS[item.authKind])}`;
		return row(left, theme.fg("dim", "Enter starts a pool"), width, 3);
	}
	const tag = item.poolKind === "oauth" ? "oauth" : "keys";
	const counts = item.exhaustedCount > 0 ? `${item.liveCount} live · ${item.exhaustedCount} exhausted` : `${item.liveCount} live`;
	const left = `${marker} ${padTo(truncateToWidth(name, nameWidth), nameWidth)}  ${padTo(theme.fg("muted", tag), 5)}  ${theme.fg(
		item.exhaustedCount > 0 && item.liveCount === 0 ? "warning" : "text",
		counts,
	)}`;
	const right = item.activeName ? theme.fg("dim", `active ${item.activeName}`) : undefined;
	return row(left, right, width, 3);
}

export function renderPoolsList(snapshot: TuiSnapshot, view: TuiViewState, opts: RenderOptions): string[] {
	const { width, theme } = opts;
	const items = snapshot.pools;
	if (items.length === 0) {
		return [
			fit(`${GUTTER}${theme.fg("muted", "No pools yet.")}`, width),
			fit(`${GUTTER}${theme.fg("dim", "Press a to add a provider, or run /login and reopen.")}`, width),
		];
	}
	const pooled = items.filter((item) => item.hasPool);
	const loggedIn = items.filter((item) => !item.hasPool);
	const nameWidth = clamp(
		items.reduce((max, item) => Math.max(max, visibleWidth(item.providerId)), 0),
		8,
		26,
	);
	const selected = clamp(view.selected, 0, items.length - 1);
	const lines: string[] = [];
	let focus = 0;
	if (snapshot.paused) {
		lines.push(fit(`${GUTTER}${theme.fg("warning", "! Routing is paused — run /keygate reload to resume.")}`, width));
	}
	const pushSection = (title: string, note: string, group: DiscoveredProviderItem[]) => {
		if (group.length === 0) return;
		if (lines.length > 0) lines.push("");
		lines.push(sectionTitle(title, note, width, theme));
		for (const item of group) {
			if (item === items[selected]) focus = lines.length;
			lines.push(renderPoolRow(item, item === items[selected], nameWidth, width, theme));
		}
	};
	pushSection("keygate pools", `${pooled.length} configured`, pooled);
	pushSection("logged in · no pool yet", loggedIn.length > 0 ? `${loggedIn.length} ready` : "", loggedIn);
	return windowLines(lines, focus, Math.max(1, opts.height), theme);
}

function renderEntryStatus(entry: EntryView, theme: TuiTheme): string {
	if (entry.state === "exhausted") {
		return theme.fg("error", entry.reason !== "" ? `exhausted — ${entry.reason}` : "exhausted");
	}
	if (entry.state === "cooldown") {
		return theme.fg("warning", entry.reason !== "" ? `cooldown ${entry.reason}` : "cooldown");
	}
	if (entry.active) return strong(theme, theme.fg("accent", entry.pinned ? "active · pinned" : "active"));
	return theme.fg("success", "live");
}

function renderEntryRow(entry: EntryView, selected: boolean, nameWidth: number, width: number, theme: TuiTheme): string {
	const marker = selected ? theme.fg("accent", "▸") : " ";
	const glyph =
		entry.state === "exhausted"
			? theme.fg("error", "✗")
			: entry.state === "cooldown"
				? theme.fg("warning", "◔")
				: entry.active
					? theme.fg("accent", "●")
					: theme.fg("success", "○");
	const name = selected ? strong(theme, theme.fg("accent", entry.name)) : theme.fg("text", entry.name);
	const detail = theme.fg("muted", entry.masked !== "" ? entry.masked : entry.expiry);
	const status = renderEntryStatus(entry, theme);

	const head = `${marker} ${glyph} `;
	const avail = width - GUTTER_WIDTH - visibleWidth(head);
	if (avail <= 0) return fit(`${GUTTER}${head}${status}`, width);
	const gap = 2;
	const detailWidth = visibleWidth(detail);
	const statusWidth = visibleWidth(status);
	// Name and masked value keep their columns; the status/reason yields first.
	const statusFloor = Math.min(statusWidth, 24);
	const nameColumns = clamp(avail - detailWidth - statusFloor - gap * 2, 6, nameWidth);
	const statusColumns = avail - nameColumns - detailWidth - gap * 2;
	const statusShown = statusColumns >= statusWidth ? status : truncateToWidth(status, Math.max(0, statusColumns));
	const line = `${GUTTER}${head}${padTo(truncateToWidth(name, nameColumns), nameColumns)}${" ".repeat(gap)}${detail}${" ".repeat(gap)}${statusShown}`;
	return fit(line, width);
}

export function renderDetailView(snapshot: TuiSnapshot, view: TuiViewState, opts: RenderOptions): string[] {
	const { width, theme } = opts;
	const providerId = view.detailProvider;
	if (providerId === undefined) {
		return [fit(`${GUTTER}${theme.fg("muted", "No provider selected.")}`, width)];
	}
	const pool = poolFor(snapshot, providerId);
	const kind: PoolKind = pool?.kind ?? snapshot.pools.find((item) => item.providerId === providerId)?.poolKind ?? "keys";
	const entries = buildEntryViews(snapshot, providerId, snapshot.now);
	const live = entries.filter((entry) => entry.state === "live").length;
	const exhausted = entries.filter((entry) => entry.exhausted).length;
	const meta = [
		kind === "oauth" ? "accounts pool" : "keys pool",
		`strategy ${pool?.strategy ?? "failover"}`,
		`${live} live`,
		...(exhausted > 0 ? [`${exhausted} exhausted`] : []),
	].join(" · ");

	const lines: string[] = [];
	lines.push(fit(`${GUTTER}${strong(theme, theme.fg("accent", providerId))}  ${theme.fg("dim", meta)}`, width));
	lines.push("");
	if (entries.length === 0) {
		lines.push(
			fit(
				`${GUTTER}${theme.fg("muted", kind === "oauth" ? "No accounts yet." : "No keys yet.")}`,
				width,
			),
		);
		lines.push(
			fit(
				`${GUTTER}${theme.fg("dim", kind === "oauth" ? "Press n to capture your current /login." : "Press n to add one key, or b to bulk add.")}`,
				width,
			),
		);
		return lines;
	}
	const nameWidth = clamp(
		entries.reduce((max, entry) => Math.max(max, visibleWidth(entry.name)), 0),
		6,
		28,
	);
	const selected = clamp(view.detailSelected, 0, entries.length - 1);
	let focus = 0;
	entries.forEach((entry, index) => {
		if (index === selected) focus = lines.length;
		lines.push(renderEntryRow(entry, index === selected, nameWidth, width, theme));
	});
	if (pool?.quota) lines.push(fit(`${GUTTER}${theme.fg("dim", "quota footer " + (pool.quota.footer === true ? "ON" : "OFF"))}`, width));
	return windowLines(lines, focus, Math.max(1, opts.height), theme);
}

export function renderAddProvider(snapshot: TuiSnapshot, view: TuiViewState, opts: RenderOptions): string[] {
	const { width, theme } = opts;
	const candidates = addCandidates(snapshot, view.addFilter);
	const query = view.addFilter;
	const lines: string[] = [];
	lines.push(
		sectionTitle(
			"add provider",
			query === "" ? `${candidates.length} available` : `${candidates.length} matching "${query.trim()}"`,
			width,
			theme,
		),
	);
	const cursor = theme.fg("accent", "▏");
	const search =
		query === ""
			? `${cursor} ${theme.fg("dim", "type a provider name…")}`
			: `${theme.fg("text", query)}${cursor}`;
	lines.push(row(`${theme.fg("muted", "Search")}  ${search}`, undefined, width));
	lines.push("");

	if (candidates.length === 0) {
		lines.push(fit(`${GUTTER}${theme.fg("muted", "No provider matches — press Esc and try another name.")}`, width));
		return lines;
	}
	const nameWidth = clamp(
		candidates.reduce((max, candidate) => Math.max(max, visibleWidth(candidate.providerId)), 0),
		8,
		28,
	);
	const selected = clamp(view.addSelected, 0, candidates.length - 1);
	let focus = 0;
	candidates.forEach((candidate, index) => {
		const isSelected = index === selected;
		if (isSelected) focus = lines.length;
		const marker = isSelected ? theme.fg("accent", "▸") : " ";
		const label = candidate.custom ? `"${candidate.providerId}"` : candidate.providerId;
		const name = isSelected ? strong(theme, theme.fg("accent", label)) : theme.fg("text", label);
		const tag = candidate.custom
			? "use as a custom provider id"
			: `${AUTH_LABELS[candidate.authKind]}${candidate.loggedIn ? " · logged in" : ""}`;
		const left = `${marker} ${padTo(truncateToWidth(name, nameWidth + 2), nameWidth + 2)}  ${theme.fg("dim", tag)}`;
		lines.push(fit(`${GUTTER}${left}`, width));
	});
	return windowLines(lines, focus, Math.max(1, opts.height), theme);
}

const KIND_LABEL: Record<PoolKind, string> = { keys: "API keys pool", oauth: "OAuth accounts pool" };
const KIND_HINT: Record<PoolKind, string> = {
	keys: "rotate several API keys — paste or import in bulk",
	oauth: "pool the accounts you sign in with via /login",
};

export function renderKindChooser(snapshot: TuiSnapshot, view: TuiViewState, opts: RenderOptions): string[] {
	const { width, theme } = opts;
	const providerId = view.kindProvider;
	if (providerId === undefined) return [fit(`${GUTTER}${theme.fg("muted", "No provider selected.")}`, width)];
	const choice = poolKindOptions(snapshot, providerId);
	const lines: string[] = [];
	lines.push(sectionTitle("new pool", undefined, width, theme));
	lines.push(fit(`${GUTTER}${theme.fg("muted", choice.summary)}`, width));
	lines.push("");
	const selected = clamp(view.kindSelected, 0, choice.kinds.length - 1);
	choice.kinds.forEach((kind, index) => {
		const isSelected = index === selected;
		const marker = isSelected ? theme.fg("accent", "▸") : " ";
		const label = isSelected ? strong(theme, theme.fg("accent", KIND_LABEL[kind])) : theme.fg("text", KIND_LABEL[kind]);
		const left = `${marker} ${padTo(label, 20)}  ${theme.fg("dim", KIND_HINT[kind])}`;
		lines.push(fit(`${GUTTER}${left}`, width));
	});
	return lines;
}

// ---------------------------------------------------------------------------
// Triggers and settings tabs
// ---------------------------------------------------------------------------

function renderTriggerValue(item: TriggerRow, theme: TuiTheme): string {
	if (item.scope === "global") return theme.fg(item.effective ? "success" : "muted", item.effective ? "ON" : "OFF");
	if (item.override === undefined) {
		return `${theme.fg("dim", "Inherit")} ${theme.fg("muted", `(${item.effective ? "ON" : "OFF"})`)}`;
	}
	return theme.fg(item.override ? "success" : "muted", item.override ? "ON" : "OFF");
}

function providerSwitcher(pools: readonly ProviderConfig[], index: number, theme: TuiTheme): string | undefined {
	const pool = pools[clamp(index, 0, Math.max(0, pools.length - 1))];
	if (!pool) return undefined;
	const position = pools.length > 1 ? `  ${index + 1}/${pools.length}` : "";
	return `${theme.fg("accent", "‹")} ${pool.name} ${theme.fg("accent", "›")}${theme.fg("dim", position)}`;
}

export function renderTriggersTab(snapshot: TuiSnapshot, view: TuiViewState, opts: RenderOptions): string[] {
	const { width, theme } = opts;
	const rows = triggerRows(snapshot, view);
	const pools = providerPools(snapshot);
	const selected = clamp(view.triggersSelected, 0, Math.max(0, rows.length - 1));
	const labelWidth = rows.reduce((max, item) => Math.max(max, visibleWidth(item.label)), 0);

	const lines: string[] = [];
	let focus = 0;
	const pushRow = (item: TriggerRow, index: number) => {
		const isSelected = index === selected;
		if (isSelected) focus = lines.length;
		lines.push(
			labeledRow({
				marker: isSelected ? theme.fg("accent", "▸") : " ",
				label: isSelected ? strong(theme, theme.fg("accent", item.label)) : theme.fg("text", item.label),
				hint: theme.fg("dim", item.hint),
				value: renderTriggerValue(item, theme),
				labelWidth,
				width,
			}),
		);
	};

	lines.push(sectionTitle("global defaults", "applies to every pool", width, theme));
	rows.filter((item) => item.scope === "global").forEach((item, index) => pushRow(item, index));
	lines.push("");
	lines.push(sectionTitle("per-provider overrides", providerSwitcher(pools, view.triggersProvider, theme), width, theme));
	const providerRows = rows.filter((item) => item.scope === "provider");
	if (providerRows.length === 0) {
		lines.push(fit(`${GUTTER}${theme.fg("muted", "No pools yet — add one in the Pools tab to override triggers.")}`, width));
	} else {
		providerRows.forEach((item, index) => pushRow(item, TRIGGER_KEYS.length + index));
	}
	return windowLines(lines, focus, Math.max(1, opts.height), theme);
}

const TONE_COLOR: Record<ValueTone, string> = { success: "success", muted: "muted", dim: "dim", text: "text" };

export function renderSettingsTab(snapshot: TuiSnapshot, view: TuiViewState, opts: RenderOptions): string[] {
	const { width, theme } = opts;
	const rows = settingsRows(snapshot, view);
	const pools = providerPools(snapshot);
	const selected = clamp(view.settingsSelected, 0, Math.max(0, rows.length - 1));
	const labelWidth = rows.reduce((max, item) => Math.max(max, visibleWidth(item.label)), 0);

	const lines: string[] = [];
	let focus = 0;
	const pushRow = (item: SettingsRow, index: number) => {
		const isSelected = index === selected;
		if (isSelected) focus = lines.length;
		const editing = view.editing !== undefined && view.editing.rowId === `${item.section}.${item.id}`;
		const value = editing
			? `${theme.fg("accent", `${view.editing?.buffer ?? ""}▏`)}${view.editing?.buffer ? "" : theme.fg("dim", ` ${item.value} now`)}`
			: theme.fg(TONE_COLOR[item.tone], item.value);
		lines.push(
			labeledRow({
				marker: isSelected ? theme.fg("accent", "▸") : " ",
				label: isSelected ? strong(theme, theme.fg("accent", item.label)) : theme.fg("text", item.label),
				hint: theme.fg("dim", item.hint),
				value,
				labelWidth,
				width,
			}),
		);
	};

	lines.push(sectionTitle("global settings", "applies to every pool", width, theme));
	const globalRows = rows.filter((item) => item.section === "global");
	globalRows.forEach((item, index) => pushRow(item, index));
	lines.push("");
	lines.push(sectionTitle("per-provider settings", providerSwitcher(pools, view.settingsProvider, theme), width, theme));
	const providerRows = rows.filter((item) => item.section === "provider");
	if (providerRows.length === 0) {
		lines.push(fit(`${GUTTER}${theme.fg("muted", "No pools yet — add one in the Pools tab to configure it.")}`, width));
	} else {
		providerRows.forEach((item, index) => pushRow(item, globalRows.length + index));
	}
	return windowLines(lines, focus, Math.max(1, opts.height), theme);
}

// ---------------------------------------------------------------------------
// Full frame
// ---------------------------------------------------------------------------

function legendFor(view: TuiViewState): LegendEntry[] {
	const tabs: LegendEntry[] = [
		{ keys: "Tab", label: "next tab" },
		{ keys: "Shift+Tab", label: "previous tab" },
	];
	const close: LegendEntry = { keys: "q", label: "close" };
	if (view.editing) {
		return [
			{ keys: "0-9", label: "type value" },
			{ keys: "Enter", label: "save" },
			{ keys: "Esc", label: "cancel" },
		];
	}
	if (view.tab === "pools") {
		switch (view.poolsMode) {
			case "detail":
				return [
					{ keys: "↑↓", label: "move" },
					{ keys: "Enter", label: "switch / pin" },
					{ keys: "n", label: "add" },
					{ keys: "b", label: "bulk add" },
					{ keys: "r / R", label: "re-enable" },
					{ keys: "d", label: "remove" },
					{ keys: "Esc", label: "back" },
					...tabs,
				];
			case "add":
				return [
					{ keys: "type", label: "filter" },
					{ keys: "↑↓", label: "move" },
					{ keys: "Enter", label: "choose" },
					{ keys: "Esc", label: "cancel" },
				];
			case "kind":
				return [
					{ keys: "↑↓", label: "move" },
					{ keys: "Enter", label: "choose" },
					{ keys: "Esc", label: "cancel" },
				];
			default:
				return [
					{ keys: "↑↓", label: "move" },
					{ keys: "Enter", label: "open" },
					{ keys: "a", label: "add provider" },
					...tabs,
					close,
				];
		}
	}
	return [
		{ keys: "↑↓", label: "move" },
		{ keys: "←→", label: "provider" },
		{ keys: "Enter", label: view.tab === "triggers" ? "toggle" : "change" },
		...tabs,
		close,
	];
}

function renderBody(snapshot: TuiSnapshot, view: TuiViewState, opts: RenderOptions): string[] {
	if (view.tab === "triggers") return renderTriggersTab(snapshot, view, opts);
	if (view.tab === "settings") return renderSettingsTab(snapshot, view, opts);
	switch (view.poolsMode) {
		case "detail":
			return renderDetailView(snapshot, view, opts);
		case "add":
			return renderAddProvider(snapshot, view, opts);
		case "kind":
			return renderKindChooser(snapshot, view, opts);
		default:
			return renderPoolsList(snapshot, view, opts);
	}
}

/** Render one full frame; every line is guaranteed to fit `width`. */
export function renderTui(snapshot: TuiSnapshot, view: TuiViewState, opts: RenderOptions): string[] {
	const width = Math.max(1, Math.floor(opts.width));
	const theme = opts.theme;
	const compact = opts.height < 18;
	const header = renderHeader(view.tab, width, theme, compact);
	// Short terminals keep list rows: the legend may use at most a sixth of the height.
	const legendLimit = clamp(Math.floor(opts.height / 6), 2, 4);
	const legend = renderLegend(legendFor(view), width, theme).slice(0, legendLimit);
	const statusRows = view.status ? 1 : 0;
	const budget = Math.max(2, Math.floor(opts.height) - header.length - legend.length - statusRows - 3);
	const body = renderBody(snapshot, view, { width, height: budget, theme });

	const lines: string[] = [...header, ""];
	lines.push(...body);
	while (lines.length < header.length + 1 + budget) lines.push("");
	lines.push("");
	if (view.status) lines.push(renderStatus(view.status, width, theme));
	lines.push(...legend);
	lines.push(renderBorder(width, theme, "border"));
	return lines.map((line) => fit(line, width));
}

// ---------------------------------------------------------------------------
// Intents: anything that needs a pi dialog leaves the component first
// ---------------------------------------------------------------------------

export type TuiIntent =
	| { kind: "create-pool"; provider: string; poolKind: PoolKind }
	| { kind: "bulk-add"; provider: string }
	| { kind: "add-key"; provider: string }
	| { kind: "remove-entry"; provider: string; entry: string };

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
>;

const OPTION_PASTE = "Paste multiple keys";
const OPTION_FILE = "Import from .txt file";
const OPTION_SINGLE = "Add a single key";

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

/** Owns the snapshot + view state across component mounts, and runs dialog-backed actions. */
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
		done: (intent: TuiIntent | undefined) => void,
	): KeyGateTuiComponent {
		this.refresh(ctx);
		return new KeyGateTuiComponent(this, ctx, theme, host, done);
	}

	/** Run one dialog-backed action, then refresh so the next frame shows the result. */
	async handleIntent(ctx: ExtensionContext, intent: TuiIntent): Promise<void> {
		try {
			switch (intent.kind) {
				case "create-pool":
					await this.createPool(ctx, intent.provider, intent.poolKind);
					break;
				case "bulk-add":
					await this.bulkAdd(ctx, intent.provider);
					break;
				case "add-key":
					if (await this.importKeys(ctx, intent.provider, "single")) this.openDetail(intent.provider);
					break;
				case "remove-entry":
					await this.removeEntry(ctx, intent.provider, intent.entry);
					break;
			}
		} catch {
			this.view.status = { tone: "error", text: "Unexpected error — nothing was changed." };
		}
		this.refresh(ctx);
	}

	/** Mount the TUI, run each dialog-backed intent, and re-mount until the user closes it. */
	async open(ctx: ExtensionContext): Promise<void> {
		for (;;) {
			const intent = await ctx.ui.custom<TuiIntent | undefined>((tui, theme, _keybindings, done) =>
				this.createComponent(ctx, theme, tui, done),
			);
			if (!intent) return;
			await this.handleIntent(ctx, intent);
		}
	}

	openDetail(providerId: string): void {
		this.view.tab = "pools";
		this.view.poolsMode = "detail";
		this.view.detailProvider = providerId;
		const entries = buildEntryViews(this.snapshot, providerId, this.snapshot.now);
		const active = entries.findIndex((entry) => entry.active);
		this.view.detailSelected = active >= 0 ? active : 0;
	}

	private async createPool(ctx: ExtensionContext, provider: string, poolKind: PoolKind): Promise<void> {
		if (poolKind === "keys") {
			const mode = await this.pickImportMode(ctx, `Add API keys to ${provider}`, [
				OPTION_PASTE,
				OPTION_FILE,
				OPTION_SINGLE,
			]);
			if (mode === undefined) {
				this.view.status = { tone: "info", text: "No keys added — pool not created." };
				return;
			}
			if (await this.importKeys(ctx, provider, mode)) this.openDetail(provider);
			return;
		}
		const result = await this.controller.captureOAuthAccount(ctx, provider);
		if (!result.ok) {
			this.view.status = { tone: "error", text: result.error ?? "Could not capture the current login." };
			return;
		}
		const text =
			result.action === "added"
				? `Captured ${result.name} into a new accounts pool.`
				: result.action === "updated"
					? `Updated ${result.name}.`
					: `${result.name} is already in the pool.`;
		this.view.status = { tone: "success", text };
		this.openDetail(provider);
	}

	private async bulkAdd(ctx: ExtensionContext, provider: string): Promise<void> {
		const mode = await this.pickImportMode(ctx, `Bulk add API keys to ${provider}`, [OPTION_PASTE, OPTION_FILE]);
		if (mode === undefined) {
			this.view.status = { tone: "info", text: "Bulk add cancelled — nothing changed." };
			return;
		}
		if (await this.importKeys(ctx, provider, mode)) this.openDetail(provider);
	}

	private async pickImportMode(
		ctx: ExtensionContext,
		title: string,
		options: string[],
	): Promise<"paste" | "file" | "single" | undefined> {
		const choice = await ctx.ui.select(title, options);
		if (choice === OPTION_PASTE) return "paste";
		if (choice === OPTION_FILE) return "file";
		if (choice === OPTION_SINGLE) return "single";
		return undefined;
	}

	private async importKeys(
		ctx: ExtensionContext,
		provider: string,
		mode: "paste" | "file" | "single",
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
			const text = await ctx.ui.editor(`Paste API keys for ${provider} — one per line, optionally label=key`);
			if (text === undefined) {
				this.view.status = { tone: "info", text: "Bulk add cancelled — nothing changed." };
				return false;
			}
			parsed = parseBulkKeys(text, existing);
		} else if (mode === "file") {
			const path = await ctx.ui.input(`Import API keys into ${provider} from a .txt file`, "~/keys.txt");
			if (path === undefined || path.trim() === "") {
				this.view.status = { tone: "info", text: "Bulk add cancelled — nothing changed." };
				return false;
			}
			parsed = loadBulkKeysFromFile(path, existing);
		} else {
			const line = await ctx.ui.input(`Add an API key to ${provider}`, "key, or label=key");
			if (line === undefined || line.trim() === "") {
				this.view.status = { tone: "info", text: "No key added." };
				return false;
			}
			parsed = parseBulkKeys(line, existing);
		}

		if ("error" in parsed) {
			this.view.status = { tone: "error", text: `Import failed: ${parsed.error}` };
			return false;
		}
		const counts = { added: parsed.added.length, duplicates: parsed.duplicates.length, invalid: parsed.invalid };
		if (parsed.added.length === 0) {
			const text =
				mode === "single"
					? parsed.invalid > 0
						? "Key not added — it must be at least 8 characters."
						: "Key not added — that key is already in this pool."
					: formatBulkSummary(counts);
			this.view.status = { tone: "warning", text };
			return false;
		}
		const result = await this.controller.addKeysBulk(ctx, provider, parsed.added);
		if (!result.ok) {
			this.view.status = { tone: "error", text: result.error ?? "Could not save the keys." };
			return false;
		}
		this.view.status = { tone: "success", text: formatBulkSummary(counts) };
		return true;
	}

	private async removeEntry(ctx: ExtensionContext, provider: string, entry: string): Promise<void> {
		const confirmed = await ctx.ui.confirm(
			`Remove "${entry}" from ${provider}?`,
			"The entry is deleted from pi-keygate.json. You can re-add it later.",
		);
		if (!confirmed) {
			this.view.status = { tone: "info", text: "Nothing removed." };
			return;
		}
		const result = await this.controller.removeEntry(ctx, provider, entry);
		this.view.status = result.ok
			? { tone: "success", text: `Removed ${entry} from ${provider}.` }
			: { tone: "error", text: result.error ?? "Could not remove the entry." };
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

export class KeyGateTuiComponent implements Component {
	private pending: Promise<void> = Promise.resolve();
	private readonly session: KeyGateTuiSession;
	private readonly ctx: ExtensionContext;
	private readonly theme: TuiTheme;
	private readonly host: TuiHost | undefined;
	private readonly done: (intent: TuiIntent | undefined) => void;

	constructor(
		session: KeyGateTuiSession,
		ctx: ExtensionContext,
		theme: TuiTheme,
		host: TuiHost | undefined,
		done: (intent: TuiIntent | undefined) => void,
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
			height: Math.max(12, rows - 1),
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
		this.session.view.status = { tone, text };
	}

	private switchTab(direction: 1 | -1): void {
		const view = this.session.view;
		view.tab = cycleTab(view.tab, direction);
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
				const selected = entries[clamp(view.detailSelected, 0, Math.max(0, entries.length - 1))];
				const target = pool?.name ?? providerId;
				if (matchesKey(data, "escape")) {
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
					else this.run(() => this.pinEntry(target, selected.name));
				} else if (matchesKey(data, "n")) {
					if (!pool || pool.kind === "keys") this.done({ kind: "add-key", provider: target });
					else this.run(() => this.captureOAuth(target));
				} else if (matchesKey(data, "b")) {
					if (!pool || pool.kind === "keys") this.done({ kind: "bulk-add", provider: target });
					else this.setStatus("warning", "Bulk add is for API-key pools — press n to capture an OAuth login.");
				} else if (matchesKey(data, "r")) {
					if (!selected) this.setStatus("info", "No entry selected.");
					else if (!selected.exhausted) this.setStatus("info", `${selected.name} is not exhausted.`);
					else this.run(() => this.enableExhausted(target, selected.name));
				} else if (matchesKey(data, "shift+r")) {
					if (!entries.some((entry) => entry.exhausted)) this.setStatus("info", "No exhausted entries in this pool.");
					else this.run(() => this.enableExhausted(target));
				} else if (matchesKey(data, "d")) {
					if (!selected) this.setStatus("info", "No entry selected.");
					else this.done({ kind: "remove-entry", provider: target, entry: selected.name });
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
					if (kind) this.done({ kind: "create-pool", provider: providerId, poolKind: kind });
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
			this.done({ kind: "create-pool", provider: providerId, poolKind: choice.defaultKind });
			return;
		}
		view.poolsMode = "kind";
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

	private async applyTrigger(row: TriggerRow): Promise<void> {
		const controller = this.session.controller;
		const global = row.scope === "global";
		const value = global ? !row.effective : cycleTriggerOverride(row.override);
		const result = await controller.setTrigger(this.ctx, global ? "global" : (row.provider ?? "global"), row.key, value);
		if (!result.ok) {
			this.setStatus("error", result.error ?? "Could not save the trigger.");
			return;
		}
		const shown = global ? (value ? "ON" : "OFF") : formatTriggerOverride(row.effective, value);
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
				const range = `${action.min}–${action.max}`;
				this.setStatus("error", `${row.label} must be a whole number between ${range}.`);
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

	private async applySetting(row: SettingsRow, providerName: string | undefined): Promise<void> {
		const controller = this.session.controller;
		const config = this.session.snapshot.config;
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
				const pool = providerPools(this.session.snapshot).find((candidate) => candidate.name === providerName);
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
