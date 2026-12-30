// commands.ts — /keygate CLI parsing, completions, planners, and command handlers.

import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_TRIGGERS,
	STRATEGIES,
	configPath,
	ensureProviderPool,
	loadBulkKeysFromFile,
	loadConfig,
	uniquePoolEntryName,
	writeBackPoolEntry,
} from "./config.ts";
import { accountNameLabel, attributeCredential, checkTripwire } from "./identity.ts";
import type { KeyGateController } from "./index.ts";
import { leaseOwner } from "./lease.ts";
import { maskKey } from "./notification.ts";
import { captureCredential, credentialStore } from "./oauth.ts";
import {
	formatAmount,
	formatQuotaTable,
	formatRemaining,
	isBucketSpent,
	isRankableBucket,
	primaryBucket,
	quotaHasSource,
	sanitizeErrorText,
	type QuotaRow,
} from "./quota.ts";
import { compareQuotaUrgency, initAccountStates, isAvailable } from "./rotation.ts";
import type {
	AccountEntry,
	NotificationLevel,
	OAuthCredential,
	ProviderConfig,
	TriggerPolicy,
} from "./types.ts";
import { STORED_LOGIN_ALIASES, STORED_LOGIN_LABEL, STORED_LOGIN_NAME, STORED_LOGIN_SHORT } from "./types.ts";

// ---------------------------------------------------------------------------
// Subcommands & parsing
// ---------------------------------------------------------------------------

export const SUBCOMMANDS = [
	"status",
	"account",
	"add",
	"import",
	"enable",
	"remove",
	"strategy",
	"triggers",
	"quota",
	"notifications",
	"reset",
	"reload",
	"help",
] as const;

export type Subcommand = (typeof SUBCOMMANDS)[number];

const USAGE: Record<Subcommand | "tui", string> = {
	tui: "",
	status: "status [provider]",
	account: "account <provider> [name|index]",
	add: "add <provider> [name]",
	import: "import <provider> <filePath> [--raw]",
	enable: "enable <provider> [name|--all]",
	remove: "remove <provider> <name|index>",
	strategy: "strategy <provider> [strategy]",
	triggers: "triggers [provider] [quota|rateLimit|authError|refreshFailed] [on|off|inherit]",
	quota: "quota [provider] [--all]",
	notifications: "notifications [all|quiet|silent]",
	reset: "reset",
	reload: "reload",
	help: "help",
};

export interface ParsedCommandArgs {
	sub: Subcommand | "tui";
	args: string[];
	usage: string;
	/** Set when the text cannot be read as a command; the dispatcher reports it and stops. */
	error?: string;
}

/** Words already closed by whitespace, plus the word still open at the very end of the text. */
interface ScannedArgs {
	words: string[];
	trailing?: { text: string; unterminated: boolean };
}

/**
 * Split command text into words. A word wrapped in `"` or `'` stays one word, so a pool or
 * entry name and a file path may contain spaces; inside quotes `\` escapes that quote or
 * itself and is literal otherwise (Windows paths). Quotes inside an unquoted word are literal.
 *
 * Names may contain spaces (bulk import keeps `label=key` labels whole), and a name that
 * arrived unquoted as two words must never be read as its first word alone — the handlers
 * refuse extra words instead.
 */
function scanArgs(text: string): ScannedArgs {
	const words: string[] = [];
	let index = 0;
	while (index < text.length) {
		while (index < text.length && /\s/.test(text[index] as string)) index += 1;
		if (index >= text.length) break;
		let quote: '"' | "'" | undefined =
			text[index] === '"' || text[index] === "'" ? (text[index] as '"' | "'") : undefined;
		if (quote !== undefined) index += 1;
		let word = "";
		while (index < text.length) {
			const char = text[index] as string;
			if (quote !== undefined) {
				const next = text[index + 1];
				if (char === "\\" && (next === quote || next === "\\")) {
					word += next;
					index += 2;
					continue;
				}
				if (char === quote) {
					quote = undefined;
					index += 1;
					continue;
				}
				word += char;
				index += 1;
				continue;
			}
			if (/\s/.test(char)) break;
			word += char;
			index += 1;
		}
		if (quote !== undefined) return { words, trailing: { text: word, unterminated: true } };
		if (index >= text.length) return { words, trailing: { text: word, unterminated: false } };
		words.push(word);
	}
	return { words };
}

/** Quote a word for a completion value when it would otherwise read as two words. */
function completionWord(value: string): string {
	return /\s/.test(value) ? `"${value.replace(/[\\"]/g, (char) => `\\${char}`)}"` : value;
}

const UNTERMINATED_QUOTE = "unterminated quote";

/** Parse the raw text after `/keygate`; a bare command selects the TUI. */
export function parseCommandArgs(args: string): ParsedCommandArgs {
	const scan = scanArgs(String(args ?? ""));
	const tokens = [...scan.words, ...(scan.trailing === undefined ? [] : [scan.trailing.text])];
	const error = scan.trailing?.unterminated === true ? UNTERMINATED_QUOTE : undefined;
	const first = tokens[0]?.toLowerCase() ?? "";
	if (!first) return { sub: "tui", args: [], usage: USAGE.tui };
	if (first === "--help" || first === "-h") return { sub: "help", args: [], usage: USAGE.help };
	if (!(SUBCOMMANDS as readonly string[]).includes(first)) {
		return { sub: "status", args: tokens, usage: USAGE.status, ...(error === undefined ? {} : { error }) };
	}
	const sub = first as Subcommand;
	return { sub, args: tokens.slice(1), usage: USAGE[sub], ...(error === undefined ? {} : { error }) };
}

export const COMMAND_HELP = [
	{ usage: "", description: "open the interactive tabbed TUI (or show this help when headless)" },
	{ usage: "status [provider]", description: "show live pool state, optionally filtered to one provider" },
	{ usage: "account <provider> [name|index]", description: "pin a specific key or account" },
	{ usage: "add <provider> [name]", description: "add or update a key/account interactively" },
	{
		usage: "import <provider> <filePath> [--raw]",
		description: "bulk-import API keys from a .txt file; --raw keeps every line whole (keys containing '=')",
	},
	{ usage: "enable <provider> [name|--all]", description: "re-enable exhausted key(s)" },
	{ usage: "remove <provider> <name|index>", description: "remove a key or account from a pool" },
	{ usage: "strategy <provider> [strategy]", description: "show or set a pool's rotation strategy" },
	{ usage: "triggers [provider] [key] [on|off|inherit]", description: "show or set global/provider triggers" },
	{ usage: "quota [provider] [--all]", description: "show quota readings; --all probes every entry" },
	{ usage: "notifications [all|quiet|silent]", description: "show or set keygate's notification level" },
	{ usage: "reset", description: "hand providers back to pi's own credentials and pause routing" },
	{ usage: "reload", description: "re-read the config file" },
	{ usage: "help", description: "show this command list" },
] as const;


/** Full command help shown by bare `/keygate` when headless or `/keygate help`. */
export function commandHelpText(): string {
	return [
		"🔑 keygate: command help",
		...COMMAND_HELP.map((entry) =>
			entry.usage ? `  /keygate ${entry.usage} — ${entry.description}` : `  /keygate — ${entry.description}`,
		),
	].join("\n");
}

// ---------------------------------------------------------------------------
// Entry matching & addition planners
// ---------------------------------------------------------------------------

function matchEntryDetailed<T extends { name: string }>(
	entries: readonly T[],
	label: string,
): { entry?: T | undefined; ambiguous: boolean; names: string[] } {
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

/** Exact name, then a unique case-insensitive name, then 1-based ordinal; ambiguous names are refused. */
export function matchEntry<T extends { name: string }>(entries: readonly T[], label: string): T | undefined {
	return matchEntryDetailed(entries, label).entry;
}

export type KeyAdditionPlan =
	| { kind: "update"; name: string }
	| { kind: "duplicate"; name: string }
	| { kind: "ambiguous"; names: string[] }
	| { kind: "add"; name: string };

export function planKeyAddition(args: {
	value: string;
	requestedName?: string | undefined;
	entries: ReadonlyArray<{ name: string; value: string }>;
}): KeyAdditionPlan {
	const { value, requestedName, entries } = args;
	if (requestedName) {
		const exact = entries.find((entry) => entry.name === requestedName);
		if (exact) return { kind: "update", name: exact.name };
		const insensitive = entries.filter(
			(entry) => entry.name.toLowerCase() === requestedName.toLowerCase(),
		);
		if (insensitive.length > 1) {
			return { kind: "ambiguous", names: insensitive.map((entry) => entry.name) };
		}
		const only = insensitive[0];
		if (only) return { kind: "update", name: only.name };
	}
	const duplicate = entries.find((entry) => entry.value === value);
	if (duplicate) return { kind: "duplicate", name: duplicate.name };
	return { kind: "add", name: requestedName ?? `key-${entries.length + 1}` };
}

export type OAuthAdditionPlan =
	| { kind: "update"; target: AccountEntry }
	| { kind: "duplicate"; name: string }
	| {
			kind: "prompt";
			target: AccountEntry;
			updateOption: string;
			addOption: string;
			cancelOption: string;
			addName: string | undefined;
	  }
	| { kind: "ambiguous"; names: string[] }
	| { kind: "add"; name: string | undefined };

function sameOAuthCredential(a: OAuthCredential | undefined, b: OAuthCredential | undefined): boolean {
	if (!a || !b) return a === b;
	return a.access === b.access && a.refresh === b.refresh && a.expires === b.expires;
}

export function planOAuthAddition(args: {
	credential: OAuthCredential;
	accounts: ReadonlyArray<AccountEntry>;
	requestedName?: string | undefined;
	identityPath?: string | undefined;
}): OAuthAdditionPlan {
	const { credential, accounts, requestedName, identityPath } = args;
	const exactTarget = requestedName
		? accounts.find((account) => account.name === requestedName)
		: undefined;
	if (exactTarget) return { kind: "update", target: exactTarget };
	const insensitiveTargets = requestedName
		? accounts.filter((account) => account.name.toLowerCase() === requestedName.toLowerCase())
		: [];
	if (insensitiveTargets.length > 1) {
		return { kind: "ambiguous", names: insensitiveTargets.map((account) => account.name) };
	}
	const onlyTarget = insensitiveTargets[0];
	if (onlyTarget) return { kind: "update", target: onlyTarget };

	const duplicate = accounts.find((account) => sameOAuthCredential(account.credential, credential));
	if (duplicate) return { kind: "duplicate", name: duplicate.name };

	const attribution = attributeCredential({
		credential,
		states: accounts,
		activeName: undefined,
		expectedName: undefined,
		installedByUs: false,
		identityPath,
	});
	if (attribution.kind === "ambiguous") return { kind: "ambiguous", names: attribution.names };
	if (attribution.kind === "match") {
		const target = accounts[attribution.index];
		if (target) {
			return {
				kind: "prompt",
				target,
				updateOption: `Update existing account "${target.name}"`,
				addOption: "Add current login as a new account",
				cancelOption: "Cancel",
				addName: requestedName,
			};
		}
	}
	return { kind: "add", name: requestedName };
}

export function alreadyUsingMessage(name: string): string {
	return `pi is already using "${name}". Run \`/login\` to sign in to another account first and then call \`/keygate add\` again.`;
}

// ---------------------------------------------------------------------------
// Completions
// ---------------------------------------------------------------------------

export interface CommandCompletion {
	value: string;
	label: string;
	description?: string;
}

const SUBCOMMAND_DESCRIPTIONS: Record<Subcommand, string> = {
	status: "[provider] — show live pool state, optionally filtered",
	account: "<provider> [name|index] — pin a specific key or account",
	add: "<provider> [name] — add/update a key or account",
	import: "<provider> <filePath> — bulk-import API keys from a file",
	enable: "<provider> [name|--all] — re-enable exhausted keys",
	remove: "<provider> <name|index> — remove a key or account",
	strategy: "<provider> [strategy] — show or set a pool's rotation strategy",
	triggers: "[provider] [key] [on|off|inherit] — show or set triggers",
	quota: "[provider] [--all] — show quota readings; --all probes every entry",
	notifications: "[all|quiet|silent] — show or set keygate's notification level",
	reset: "hand providers back to pi's own credentials and pause routing",
	reload: "re-read the config file",
	help: "show the command list",
};

const NOTIFICATION_LEVELS = ["all", "quiet", "silent"] as const satisfies readonly NotificationLevel[];

const NOTIFICATION_DESCRIPTIONS: Record<NotificationLevel, string> = {
	all: "show every keygate event",
	quiet: "hide routine events; keep alerts that need action",
	silent: "hide rotation and overload notices (pool exhaustion still notifies)",
};

const TRIGGER_KEYS = ["quota", "rateLimit", "authError", "refreshFailed"] as const;
type TriggerKey = (typeof TRIGGER_KEYS)[number];

const TRIGGER_DESCRIPTIONS: Record<TriggerKey, string> = {
	quota: "credit/quota exhaustion",
	rateLimit: "rate-limit (429) responses",
	authError: "auth errors (401/403)",
	refreshFailed: "OAuth refresh failures",
};

const TRIGGER_VALUES = ["on", "off", "inherit"] as const;
type TriggerValue = (typeof TRIGGER_VALUES)[number];

const TRIGGER_VALUE_DESCRIPTIONS: Record<TriggerValue, string> = {
	on: "enable this trigger",
	off: "disable this trigger",
	inherit: "inherit the global setting",
};

const STRATEGY_DESCRIPTIONS: Record<string, string> = {
	failover: "stay on the current entry until it fails",
	"round-robin": "advance one entry at every turn boundary",
	"stalest-first": "pick the account whose token expires soonest",
	"quota-first": "spend the allowance whose window resets soonest",
	random: "pick a uniformly random available entry",
};

function findPoolByLabel(
	pools: readonly ProviderConfig[],
	label: string,
): ProviderConfig | undefined {
	return (
		pools.find((pool) => pool.name === label) ??
		pools.find((pool) => pool.name.toLowerCase() === label.toLowerCase())
	);
}

/** Pure completion candidates for the text after `/keygate`; `null` stops suggesting. */
export function commandCompletions(
	prefix: string,
	pools: readonly ProviderConfig[],
): CommandCompletion[] | null {
	const scan = scanArgs(String(prefix ?? ""));
	const done = scan.words;
	const current = (scan.trailing?.text ?? "").toLowerCase();
	const items = (matches: CommandCompletion[]) => (matches.length > 0 ? matches : null);
	const poolItems = (sub: string): CommandCompletion[] =>
		pools
			.filter((pool) => pool.name.toLowerCase().startsWith(current))
			.map((pool) => ({
				value: `${sub} ${completionWord(pool.name)} `,
				label: pool.name,
				description: pool.kind === "oauth" ? "oauth pool" : "keys pool",
			}));

	if (done.length === 0) {
		return items(
			SUBCOMMANDS.filter((candidate) => candidate.startsWith(current)).map((candidate) => ({
				value: `${candidate} `,
				label: candidate,
				description: SUBCOMMAND_DESCRIPTIONS[candidate],
			})),
		);
	}

	const sub = done[0]?.toLowerCase();
	if (sub === "notifications") {
		if (done.length > 1) return null;
		return items(
			NOTIFICATION_LEVELS.filter((value) => value.startsWith(current)).map((value) => ({
				value: `notifications ${value}`,
				label: value,
				description: NOTIFICATION_DESCRIPTIONS[value],
			})),
		);
	}
	if (sub === "triggers") {
		if (done.length === 1) {
			const candidates = [
				{ name: "global", description: "global trigger defaults" },
				// A pool whose name is `global` in any case cannot be addressed: the dispatcher
				// lowercases the operand, so that name always selects the global defaults.
				...pools.filter((pool) => pool.name.toLowerCase() !== "global").map((pool) => ({
					name: pool.name,
					description: pool.kind === "oauth" ? "oauth pool" : "keys pool",
				})),
			];
			return items(
				candidates
					.filter((candidate) => candidate.name.toLowerCase().startsWith(current))
					.map((candidate) => ({
						value: `triggers ${completionWord(candidate.name)} `,
						label: candidate.name,
						description: candidate.description,
					})),
			);
		}
		if (done.length === 2) {
			const provider = completionWord(done[1] ?? "");
			return items(
				TRIGGER_KEYS.filter((key) => key.toLowerCase().startsWith(current)).map((key) => ({
					value: `triggers ${provider} ${key} `,
					label: key,
					description: TRIGGER_DESCRIPTIONS[key],
				})),
			);
		}
		if (done.length === 3) {
			// The provider word is already closed, but it is re-inserted raw below, so a name
			// with spaces must be quoted again or the parser would see two operands.
			const provider = completionWord(done[1] ?? "");
			const key = done[2] ?? "";
			return items(
				TRIGGER_VALUES.filter((value) => value.startsWith(current)).map((value) => ({
					value: `triggers ${provider} ${key} ${value}`,
					label: value,
					description: TRIGGER_VALUE_DESCRIPTIONS[value],
				})),
			);
		}
		return null;
	}
	if (sub === "import") {
		return done.length === 1 ? items(poolItems("import")) : null;
	}
	if (sub === "enable") {
		if (done.length === 1) return items(poolItems("enable"));
		if (done.length > 2) return null;
		const pool = findPoolByLabel(pools, done[1] ?? "");
		if (!pool) return null;
		const entries = pool.kind === "oauth" ? (pool.accounts ?? []) : (pool.keys ?? []);
		const candidates = [
			...entries.map((entry) => ({
				value: `enable ${completionWord(pool.name)} ${completionWord(entry.name)}`,
				label: entry.name,
				description: pool.kind === "oauth" ? "existing account" : "existing key",
			})),
			{
				value: `enable ${completionWord(pool.name)} --all`,
				label: "--all",
				description: "re-enable every exhausted entry",
			},
		];
		return items(candidates.filter((item) => item.label.toLowerCase().startsWith(current)));
	}

	if (
		sub !== "status" &&
		sub !== "quota" &&
		sub !== "account" &&
		sub !== "strategy" &&
		sub !== "add" &&
		sub !== "remove"
	) {
		return null;
	}
	if (done.length > 2) return null;
	if (done.length === 1) {
		// `quota --all` without a provider is valid too: it probes every pool that declares an endpoint.
		if (sub === "quota" && "--all".startsWith(current)) {
			return items([
				...poolItems(sub),
				{ value: "quota --all", label: "--all", description: "probe every pool's entries for fresh readings" },
			]);
		}
		return items(poolItems(sub));
	}

	const pool = findPoolByLabel(pools, done[1] ?? "");
	if (!pool) return null;
	if (sub === "status") return null;
	if (sub === "quota") {
		if (!"--all".startsWith(current)) return null;
		return items([
			{
				value: `quota ${completionWord(pool.name)} --all`,
				label: "--all",
				description: "probe every entry for fresh readings",
			},
		]);
	}
	if (sub === "strategy") {
		return items(
			[...STRATEGIES]
				.filter((value) => !(value === "stalest-first" && pool.kind === "keys"))
				.filter((value) => !(value === "quota-first" && pool.quota === undefined))
				.filter((value) => value.startsWith(current))
				.map((value) => ({
					value: `strategy ${completionWord(pool.name)} ${value}`,
					label: value,
					description: STRATEGY_DESCRIPTIONS[value],
				})),
		);
	}

	const entries = pool.kind === "oauth" ? (pool.accounts ?? []) : (pool.keys ?? []);
	return items(
		entries
			.filter((entry) => entry.name.toLowerCase().startsWith(current))
			.map((entry) => ({
				value: `${sub} ${completionWord(pool.name)} ${completionWord(entry.name)}`,
				label: entry.name,
				description:
					sub === "add" ? (pool.kind === "oauth" ? "existing account" : "existing key") : undefined,
			})),
	);
}

// ---------------------------------------------------------------------------
// Handler helpers
// ---------------------------------------------------------------------------

export type OpenKeyGateTui = (
	ctx: ExtensionContext,
	controller: KeyGateController,
) => Promise<void>;

function emit(
	ctx: ExtensionContext,
	message: string,
	kind: "info" | "warning" | "error" = "info",
	options?: { preserveSecrets?: boolean },
): void {
	try {
		const text = options?.preserveSecrets === true ? message : sanitizeErrorText(message);
		ctx.ui.notify(text, kind);
	} catch {
		// No UI available (print mode, headless).
	}
}

function notify(
	ctx: ExtensionContext,
	message: string,
	kind: "info" | "warning" | "error" = "info",
	options?: { preserveSecrets?: boolean },
): void {
	emit(ctx, `🔑 keygate: ${message}`, kind, options);
}

function usageWarning(ctx: ExtensionContext, parsed: ParsedCommandArgs, detail?: string): void {
	notify(ctx, `usage — /keygate ${parsed.usage}${detail === undefined ? "" : ` (${detail})`}`, "warning");
}

const SPACED_WORD_HINT = 'quote a name or path that contains spaces, e.g. "work west"';

/**
 * Refuse extra words instead of reading the first one as the name. Every command with
 * operands gates on this: a name like `work west` must never land on an entry called `work`.
 */
function tooManyArgs(ctx: ExtensionContext, parsed: ParsedCommandArgs, max: number): boolean {
	if (parsed.args.length <= max) return false;
	usageWarning(ctx, parsed, `got ${parsed.args.length} arguments; ${SPACED_WORD_HINT}`);
	return true;
}

function onOff(value: boolean): string {
	return value ? "on" : "off";
}

function resolveTriggerKey(token: string | undefined): TriggerKey | undefined {
	if (!token) return undefined;
	const lower = token.toLowerCase();
	return TRIGGER_KEYS.find((key) => key.toLowerCase() === lower);
}

function parseTriggerValue(
	token: string | undefined,
): { ok: true; value: boolean | undefined } | { ok: false } {
	const lower = token?.toLowerCase();
	if (lower === "on") return { ok: true, value: true };
	if (lower === "off") return { ok: true, value: false };
	if (lower === "inherit") return { ok: true, value: undefined };
	return { ok: false };
}

interface ProviderAuthInfo {
	apiKey?: unknown;
	oauth?: unknown;
}

function resolveProviderInfo(
	ctx: ExtensionContext,
	name: string,
): { id: string; auth?: ProviderAuthInfo } {
	const registry = ctx.modelRegistry as unknown as {
		getProvider?: (id: string) => { auth?: ProviderAuthInfo } | undefined;
		getRegisteredProviderIds?: () => string[];
	};
	try {
		const direct = registry.getProvider?.(name);
		if (direct) return { id: name, auth: direct.auth };
		const ids = registry.getRegisteredProviderIds?.() ?? [];
		const id = ids.find((candidate) => candidate.toLowerCase() === name.toLowerCase()) ?? name;
		const provider = registry.getProvider?.(id);
		return provider ? { id, auth: provider.auth } : { id };
	} catch {
		return { id: name };
	}
}

function authSource(ctx: ExtensionContext, providerId: string): string {
	try {
		const status = ctx.modelRegistry.getProviderAuthStatus(providerId) as
			| { source?: string }
			| undefined;
		return status?.source ?? "none";
	} catch {
		return "none";
	}
}

type PoolEntryInput = {
	name: string;
	value?: string;
	credential?: OAuthCredential;
	/** The credential this call planned against; an account update verifies it under the write lock. */
	expected?: OAuthCredential | undefined;
};

interface CommitOutcome {
	ok: boolean;
	updated?: number;
	error?: string;
}

/** Shared add/update write-back used by both API-key and OAuth entries. */
async function commitPoolEntry(
	ctx: ExtensionContext,
	controller: KeyGateController,
	poolName: string,
	action: "add" | "update",
	entry: PoolEntryInput,
	opts?: { identityPath?: string | undefined },
): Promise<CommitOutcome> {
	const result = writeBackPoolEntry(poolName, action, entry, opts);
	if ("error" in result) return { ok: false, error: result.error };
	if (result.updated > 0) await controller.reloadAll(ctx);
	return { ok: true, updated: result.updated };
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleStatus(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
): Promise<void> {
	const wanted = parsed.args[0];
	if (tooManyArgs(ctx, parsed, 1)) return;
	if (wanted?.startsWith("--")) {
		usageWarning(ctx, parsed);
		return;
	}
	let providerId: string | undefined;
	if (wanted) {
		const found = controller.findPool(ctx, wanted);
		if (!found) {
			const names = (controller.getConfig()?.providers ?? []).map((pool) => pool.name);
			notify(
				ctx,
				`no provider named "${wanted}" in ${configPath()}. ` +
					(names.length > 0 ? `Pools: ${names.join(", ")}.` : "No pools are configured."),
				"warning",
			);
			return;
		}
		providerId = found.providerId;
	}
	await controller.prepare(ctx);
	const config = controller.getConfig();
	const runtimes = controller.getRuntimes();
	if (providerId && !runtimes.has(providerId)) {
		notify(ctx, `provider "${wanted}" is configured but has no active runtime state.`, "warning");
		return;
	}
	if (!config || config.providers.length === 0) {
		notify(
			ctx,
			`not active — no config found (expected at ${configPath()}). Config is user-level only, never project-scoped.`,
			"warning",
		);
		return;
	}
	// Capability warnings are owned by controller.prepare/ensurePrepared; never duplicate them here.
	const levelSuffix =
		config.notifications && config.notifications !== "all"
			? ` (notifications: ${config.notifications})`
			: "";
	const pausedSuffix = controller.isPaused() ? ", paused" : "";
	const lines: string[] = [
		`active (${config.providers.length} provider(s))${levelSuffix}${pausedSuffix}`,
	];
	const now = Date.now();
	const showFullKeys = config.showFullKeys === true;
	const displayKey = (value: string) => (showFullKeys ? value : maskKey(value));
	for (const [provider, rt] of runtimes) {
		if (providerId && provider !== providerId) continue;
		// `installed` is the credential in effect; `currentIndex` is only the last selection
		// (a rotation anchor), and must never read as active on its own.
		const current = rt.keys.find((key) => key.name === rt.installed?.name);
		const source = authSource(ctx, provider);
		const login = rt.storedLogin;
		const onLogin = login !== undefined && rt.installed?.name === STORED_LOGIN_NAME;
		const installed = onLogin || current !== undefined;
		// For a keys pool the source line says in words where the key in use comes from.
		const sourceLabel =
			rt.kind === "keys" ? (onLogin ? STORED_LOGIN_LABEL : installed ? "pool (pi-keygate.json)" : source) : source;
		const activeName = onLogin ? STORED_LOGIN_SHORT : current?.name;
		const strategySuffix = rt.strategy !== "failover" ? `, strategy: ${rt.strategy}` : "";
		const pinnedSuffix = rt.pinned ? ", pinned" : "";
		lines.push("");
		lines.push(
			`  ${provider} (${rt.kind}, active: ${activeName ?? "(none)"}, ` +
				`installed: ${installed ? "yes" : "no"}, source: ${sourceLabel}${strategySuffix}${pinnedSuffix})`,
		);
		if (login) {
			const marker = onLogin ? "→" : "•";
			const loginStatus = login.exhausted
				? `exhausted (${sanitizeErrorText(login.exhausted.reason)})`
				: `status=${login.lastStatus}`;
			const loginBench = login.exhausted === undefined && !isAvailable(login, now) ? " (cooldown)" : "";
			lines.push(
				`    ${marker} ${STORED_LOGIN_LABEL}  ${displayKey(login.value)}  uses=${login.uses} fails=${login.failures} ${loginStatus}${loginBench}`,
			);
		}
		for (let index = 0; index < rt.keys.length; index++) {
			const key = rt.keys[index];
			if (!key) continue;
			const marker = key === current ? "→" : "•";
			let identity: string;
			if (rt.kind === "keys") {
				identity = `  ${displayKey(key.value)}`;
			} else {
				const expires = key.credential?.expires;
				if (typeof expires === "number" && Number.isFinite(expires)) {
					const ms = expires - now;
					const hasRefresh =
						typeof key.credential?.refresh === "string" &&
						key.credential.refresh.trim().length > 0;
					identity =
						ms <= 0
							? `  expires=${hasRefresh ? "auto-refresh" : "expired"}`
							: `  expires=in ${Math.max(1, Math.round(ms / 60_000))}m`;
				} else {
					identity = "  expires=unknown";
				}
			}
			const available = isAvailable(key, now) ? "" : " (cooldown)";
			const status = key.exhausted
				? `exhausted (${sanitizeErrorText(key.exhausted.reason)})`
				: `status=${key.lastStatus}`;
			const inFlight = rt.busy.filter((busyIndex) => busyIndex === index).length;
			const owner =
				rt.kind === "keys" && rt.leases ? leaseOwner(rt.providerId, key.name) : undefined;
			const lease =
				inFlight > 0
					? ` lease=in-flight(${inFlight})`
					: owner === process.pid
						? " lease=this-session"
						: owner !== undefined
							? ` lease=pid ${owner}`
							: "";
			lines.push(
				`    ${marker} ${key.name}${identity}  uses=${key.uses} fails=${key.failures} ${status}${available}${lease}`,
			);
		}
		const reading = onLogin ? login?.quota : current?.quota;
		if (reading) {
			const primary = primaryBucket(reading);
			const usage =
				primary?.usedPct === undefined
					? `remaining ${formatAmount(primary?.remaining, primary?.unit ?? "")}`
					: `${Math.round(primary.usedPct)}% used`;
			const bucket = primary ? ` (${primary.id})` : "";
			const resets =
				primary?.resetAt === undefined
					? ""
					: `, resets in ${formatRemaining(primary.resetAt - now)}`;
			lines.push(
				`    quota: ${usage}${bucket}${resets}, ${reading.source}${isBucketSpent(primary) ? ", EXHAUSTED" : ""}`,
			);
		}
	}
	notify(ctx, lines.join("\n"), "info", { preserveSecrets: showFullKeys });
}

async function handleAccount(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
): Promise<void> {
	const [wanted, label] = parsed.args;
	if (tooManyArgs(ctx, parsed, 2)) return;
	if (!wanted) {
		usageWarning(ctx, parsed);
		return;
	}
	const found = controller.findPool(ctx, wanted);
	if (!found) {
		const names = (controller.getConfig()?.providers ?? []).map((pool) => pool.name);
		notify(
			ctx,
			`"${wanted}" is not an active pool. ` +
				(names.length > 0 ? `Active: ${names.join(", ")}.` : "No pools are active."),
			"warning",
		);
		return;
	}
	const rt = controller.getRuntimes().get(found.providerId);
	if (!rt) {
		notify(ctx, `"${found.pool.name}" is configured but has no active runtime state.`, "warning");
		return;
	}
	if (!label) {
		// The credential in effect, not the last selection.
		const active = rt.installed?.name === STORED_LOGIN_NAME ? STORED_LOGIN_SHORT : rt.installed?.name;
		notify(
			ctx,
			`${found.providerId} (${rt.kind}) — active: ${active ?? "(none)"}\n` +
				`Choose one: /keygate account ${found.providerId} <${rt.keys.map((key) => key.name).join("|")}>`,
			"info",
		);
		return;
	}
	const matched = matchEntryDetailed(rt.keys, label);
	if (!matched.entry) {
		if (matched.ambiguous) {
			notify(
				ctx,
				`"${label}" is ambiguous in ${found.providerId} (${matched.names.join(", ")}). Name one entry explicitly.`,
				"warning",
			);
		} else {
			notify(
				ctx,
				`no entry "${label}" in ${found.providerId}. Available: ${rt.keys.map((key) => key.name).join(", ")}`,
				"warning",
			);
		}
		return;
	}
	// pinEntry claims the lease before installing and restores it if installation fails.
	const result = await controller.pinEntry(ctx, found.pool.name, matched.entry.name);
	if (!result.ok) {
		notify(ctx, `could not switch ${found.providerId}: ${result.error ?? `no entry "${label}"`}`, "warning");
		return;
	}
	const name = result.entryName ?? matched.entry.name;
	if (result.alreadyUsing) {
		notify(
			ctx,
			`${found.providerId} is already using ${name}; pinned until a failure, reload, reset, another manual pick or a new session.`,
			"info",
		);
		return;
	}
	const kind = result.kind ?? rt.kind;
	const noun = kind === "oauth" ? "account" : "key";
	const previous = result.previousName ? ` (was ${result.previousName})` : "";
	notify(
		ctx,
		`${found.providerId} now using ${noun} ${name}${previous}. Pinned until a failure, reload, reset, another manual pick or a new session.`,
		"info",
	);
}

async function handleKeysAdd(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
	poolName: string,
	existing: ReadonlyArray<{ name: string; value: string }>,
	isNewPool: boolean,
): Promise<void> {
	const requestedName = parsed.args[1]?.trim() || undefined;
	// Never `ctx.ui.input` for a secret: it renders what is typed, so the key would sit on
	// screen, in scrollback and in recordings. The masked prompt shows nothing of the key
	// while it is entered; the whole line is the key — one containing `=` is never cut in two.
	// Loaded on demand so headless commands (/keygate status, etc.) never pull in the TUI.
	const { promptMaskedKey } = await import("./tui.ts");
	const prompt = await promptMaskedKey(ctx, {
		title: `API key for ${poolName}${requestedName ? `/${requestedName}` : ""}`,
	});
	if (prompt.status === "unavailable") {
		notify(
			ctx,
			`interactive key entry is not available here — nothing was added. Use /keygate import ${poolName} <filePath> to add keys from a file.`,
			"warning",
		);
		return;
	}
	if (prompt.status === "cancelled") {
		notify(ctx, "cancelled — nothing was added.", "info");
		return;
	}
	const value = prompt.value.trim();
	if (!value) {
		notify(ctx, "cancelled — the key was empty.", "info");
		return;
	}
	const plan = planKeyAddition({ value, requestedName, entries: existing });
	if (plan.kind === "ambiguous") {
		notify(
			ctx,
			`"${requestedName}" matches more than one entry in ${poolName} (${plan.names.join(", ")}). Rename one of them first.`,
			"warning",
		);
		return;
	}
	if (plan.kind === "duplicate") {
		notify(
			ctx,
			`"${plan.name}" in ${poolName} already holds that key — nothing added. Use /keygate add ${poolName} ${plan.name} to replace it.`,
			"warning",
		);
		return;
	}
	let name: string;
	let action: "add" | "update";
	let adjustedFrom: string | undefined;
	if (plan.kind === "update") {
		name = plan.name;
		action = "update";
	} else {
		const generated = uniquePoolEntryName(
			plan.name,
			existing.map((entry) => entry.name),
		);
		name = generated.name;
		action = "add";
		if (generated.adjusted) adjustedFrom = plan.name;
	}
	if (isNewPool) {
		const ensured = ensureProviderPool(poolName, "keys");
		if ("error" in ensured) {
			notify(ctx, `could not create pool ${poolName} — ${ensured.error}.`, "warning");
			return;
		}
	}
	const result = await commitPoolEntry(ctx, controller, poolName, action, { name, value });
	if (!result.ok) {
		notify(ctx, `could not update ${configPath()} — ${result.error}.`, "warning");
		return;
	}
	if (result.updated === 0) {
		notify(
			ctx,
			action === "update"
				? `"${name}" in ${poolName} is already up to date.`
				: `nothing was added to ${poolName}.`,
			"info",
		);
		return;
	}
	if (action === "update") {
		notify(ctx, `updated ${name} in ${poolName}.`, "info");
		return;
	}
	if (adjustedFrom !== undefined) {
		notify(
			ctx,
			`adjusted the generated name to "${name}" because "${adjustedFrom}" is already in use.`,
			"warning",
		);
	}
	notify(ctx, `added ${name} to ${poolName}. It joins the pool on the next turn.`, "info");
}

async function handleOAuthAdd(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
	poolName: string,
	providerId: string,
	pool: ProviderConfig,
	isNewPool: boolean,
): Promise<void> {
	const requestedName = parsed.args[1]?.trim() || undefined;
	const store = credentialStore(ctx.modelRegistry);
	if (!store) {
		notify(ctx, "pi's credential store is unavailable in this build — cannot capture an account.", "warning");
		return;
	}
	const credential = await captureCredential(store, providerId);
	if (!credential) {
		notify(ctx, `pi has no login for ${providerId}. Run /login first, then /keygate add ${poolName}.`, "warning");
		return;
	}
	const accounts = pool.accounts ?? [];
	const identityPath = pool.identityPath;

	const updateAccount = async (target: AccountEntry): Promise<void> => {
		const targetState = initAccountStates([target])[0];
		if (targetState) {
			const tripwire = checkTripwire({ target: targetState, credential, identityPath });
			if (!tripwire.ok) {
				const confirmed = await ctx.ui.confirm(
					`Replace account "${target.name}" in ${poolName}?`,
					"pi's current login has a different account identity. Confirming replaces that entry with pi's current credential.",
				);
				if (!confirmed) {
					notify(ctx, "nothing changed.", "info");
					return;
				}
			}
		}
		const updated = await commitPoolEntry(
			ctx,
			controller,
			poolName,
			"update",
			// The guard proves this write still targets the credential the plan was made against:
			// disk holding `expected` is this write, and anything else must be the same account
			// (read through this pool's `identityPath`).
			{ name: target.name, credential, expected: target.credential },
			{ identityPath },
		);
		if (!updated.ok) {
			notify(ctx, `could not update ${configPath()} — ${updated.error}.`, "warning");
			return;
		}
		if (updated.updated === 0) {
			notify(ctx, `"${target.name}" in ${poolName} is already up to date.`, "info");
			return;
		}
		notify(ctx, `updated ${target.name} in ${poolName}.`, "info");
	};

	const addAccount = async (explicitName?: string): Promise<void> => {
		const label = accountNameLabel(credential, identityPath);
		const base =
			explicitName ??
			(label && /^[A-Za-z0-9._@+-]{1,40}$/.test(label) ? label : `account-${accounts.length + 1}`);
		const generated = uniquePoolEntryName(
			base,
			accounts.map((account) => account.name),
		);
		if (isNewPool) {
			const ensured = ensureProviderPool(poolName, "oauth");
			if ("error" in ensured) {
				notify(ctx, `could not create pool ${poolName} — ${ensured.error}.`, "warning");
				return;
			}
		}
		const added = await commitPoolEntry(
			ctx,
			controller,
			poolName,
			"add",
			{ name: generated.name, credential },
			{ identityPath },
		);
		if (!added.ok) {
			notify(ctx, `could not update ${configPath()} — ${added.error}.`, "warning");
			return;
		}
		if (added.updated === 0) {
			notify(ctx, `nothing was added to ${poolName}.`, "info");
			return;
		}
		if (generated.adjusted) {
			notify(
				ctx,
				`adjusted the generated name to "${generated.name}" because "${base}" is already in use.`,
				"warning",
			);
		}
		notify(ctx, `added ${generated.name} to ${poolName}. It joins the pool on the next turn.`, "info");
	};

	const plan = planOAuthAddition({ credential, accounts, requestedName, identityPath });
	if (plan.kind === "update") {
		await updateAccount(plan.target);
		return;
	}
	if (plan.kind === "duplicate") {
		notify(ctx, alreadyUsingMessage(plan.name), "warning");
		return;
	}
	if (plan.kind === "ambiguous") {
		notify(
			ctx,
			`pi's current login for ${providerId} matches more than one account (${plan.names.join(", ")}). ` +
				"Name the account to update explicitly, or set identityPath for this provider.",
			"warning",
		);
		return;
	}
	if (plan.kind === "prompt") {
		const choice = await ctx.ui.select(
			`pi's current ${poolName} login matches account "${plan.target.name}". What should /keygate add do?`,
			[plan.updateOption, plan.addOption, plan.cancelOption],
		);
		if (choice === plan.updateOption) {
			await updateAccount(plan.target);
			return;
		}
		if (choice === plan.addOption) {
			await addAccount(plan.addName);
			return;
		}
		notify(ctx, "cancelled — nothing was added.", "info");
		return;
	}
	await addAccount(plan.name);
	return;
}

async function handleAdd(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
): Promise<void> {
	const wanted = parsed.args[0];
	if (tooManyArgs(ctx, parsed, 2)) return;
	if (!wanted) {
		usageWarning(ctx, parsed);
		return;
	}
	const found = controller.findPool(ctx, wanted);
	if (found) {
		if (found.pool.kind === "oauth") {
			await handleOAuthAdd(parsed, ctx, controller, found.pool.name, found.providerId, found.pool, false);
		} else {
			await handleKeysAdd(parsed, ctx, controller, found.pool.name, found.pool.keys ?? [], false);
		}
		return;
	}
	const info = resolveProviderInfo(ctx, wanted);
	const kind = info.auth?.oauth && !info.auth?.apiKey ? "oauth" : "keys";
	if (kind === "oauth") {
		const pool: ProviderConfig = { name: wanted, kind: "oauth", accounts: [] };
		await handleOAuthAdd(parsed, ctx, controller, wanted, info.id, pool, true);
	} else {
		await handleKeysAdd(parsed, ctx, controller, wanted, [], true);
	}
}

async function handleImport(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
): Promise<void> {
	// `--raw` reads every line as one whole key (keeping `=` and `#`); without it the
	// labeled parser reads `key` or `label=key` and skips `#` comments.
	const raw = parsed.args.includes("--raw");
	const operands = parsed.args.filter((arg) => arg !== "--raw");
	if (operands.length > 2) {
		usageWarning(ctx, parsed, `got ${operands.length} arguments; ${SPACED_WORD_HINT}`);
		return;
	}
	const [wanted, filePath] = operands;
	if (!wanted || !filePath) {
		usageWarning(ctx, parsed);
		return;
	}
	const found = controller.findPool(ctx, wanted);
	if (found && found.pool.kind !== "keys") {
		notify(ctx, `"${found.pool.name}" is not a keys pool.`, "warning");
		return;
	}
	const poolName = found?.pool.name ?? wanted;
	const loaded = loadBulkKeysFromFile(filePath, found?.pool.keys ?? [], { raw });
	if ("error" in loaded) {
		notify(ctx, `could not import keys — ${loaded.error}.`, "warning");
		return;
	}
	const parseSkipped: string[] = [];
	if (loaded.duplicates.length > 0) parseSkipped.push(`${loaded.duplicates.length} duplicate(s)`);
	if (loaded.invalid > 0) parseSkipped.push(`${loaded.invalid} invalid line(s)`);
	const suffixWith = (extra: string[]): string => {
		const all = [...parseSkipped, ...extra];
		return all.length > 0 ? ` (${all.join(", ")} skipped)` : "";
	};
	if (loaded.added.length === 0) {
		notify(ctx, `no keys added to ${poolName}${suffixWith([])}.`, "info");
		return;
	}
	const result = await controller.addKeysBulk(ctx, poolName, loaded.added);
	if (!result.ok) {
		notify(ctx, `could not import keys — ${result.error ?? "unknown error"}.`, "warning");
		return;
	}
	const collisions = result.skipped?.length ?? Math.max(0, loaded.added.length - result.added);
	const suffix = suffixWith(collisions > 0 ? [`${collisions} collision(s)`] : []);
	if (result.added === 0) {
		notify(ctx, `no keys added to ${poolName}${suffix}.`, "info");
		return;
	}
	notify(ctx, `imported ${result.added} key(s) to ${poolName}${suffix}.`, "info");
}

async function handleEnable(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
): Promise<void> {
	const wanted = parsed.args[0];
	if (tooManyArgs(ctx, parsed, 2)) return;
	if (!wanted) {
		usageWarning(ctx, parsed);
		return;
	}
	const labelArg = parsed.args[1];
	const name = labelArg === "--all" ? undefined : labelArg;
	if (name !== undefined && STORED_LOGIN_ALIASES.includes(name)) {
		// The controller reads these names as pi's /login key. When the pool really holds an
		// entry with that name, re-enabling by name would hit the wrong credential.
		const found = controller.findPool(ctx, wanted);
		const entries = found
			? found.pool.kind === "oauth"
				? (found.pool.accounts ?? [])
				: (found.pool.keys ?? [])
			: [];
		if (entries.some((entry) => entry.name === name)) {
			notify(
				ctx,
				`"${name}" is also a pool key in ${found?.pool.name}: that name reaches pi's auth.json key, so nothing was re-enabled. ` +
					`Use /keygate enable ${wanted} --all (every exhausted entry, this one included) or rename the pool key.`,
				"warning",
			);
			return;
		}
	}
	const result = await controller.enableExhausted(ctx, wanted, name);
	if (!result.ok) {
		notify(ctx, `could not re-enable entries in ${wanted}: ${result.error ?? "unknown error"}.`, "warning");
		return;
	}
	if (result.cleared === 0) {
		notify(ctx, `no exhausted entries to re-enable in ${wanted}.`, "info");
		return;
	}
	notify(ctx, `cleared ${result.cleared} exhausted entry(ies) in ${wanted}.`, "info");
}

async function handleTriggers(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
): Promise<void> {
	const args = parsed.args;
	if (args.length > 3) {
		usageWarning(ctx, parsed);
		return;
	}
	await controller.prepare(ctx);
	const config = controller.getConfig();
	const globalTriggers: TriggerPolicy = config?.triggers ?? DEFAULT_TRIGGERS;
	const first = args[0];
	const shadowingPool = (config?.providers ?? []).find((pool) => pool.name.toLowerCase() === "global");
	if (first?.toLowerCase() === "global" && shadowingPool !== undefined) {
		// The name addresses the global defaults in any case; a pool carrying it can never be
		// reached here, so say what this command did and did not change.
		notify(
			ctx,
			`a pool named "${shadowingPool.name}" exists: this command edits the global defaults, never that pool — its own overrides can only be set in pi-keygate.json.`,
			"warning",
		);
	}
	if (!first) {
		const lines = [
			`global: ${TRIGGER_KEYS.map((key) => `${key}=${onOff(globalTriggers[key])}`).join(" ")}`,
		];
		for (const pool of config?.providers ?? []) {
			const overrides = pool.triggers ?? {};
			const parts = TRIGGER_KEYS.map(
				(key) =>
					`${key}=${overrides[key] === undefined ? "inherit" : onOff(overrides[key] as boolean)}`,
			);
			lines.push(`  ${pool.name}: ${parts.join(" ")}`);
		}
		notify(ctx, `triggers\n${lines.join("\n")}`, "info");
		return;
	}
	let providerArg: string;
	let pool: ProviderConfig | undefined;
	let scopeLabel: string;
	if (first.toLowerCase() === "global") {
		providerArg = "global";
		scopeLabel = "global";
	} else {
		const found = controller.findPool(ctx, first);
		if (!found) {
			notify(ctx, `no pool named "${first}".`, "warning");
			return;
		}
		providerArg = found.pool.name;
		pool = found.pool;
		scopeLabel = found.pool.name;
	}
	const keyToken = args[1];
	if (!keyToken) {
		if (providerArg === "global") {
			notify(
				ctx,
				`global triggers: ${TRIGGER_KEYS.map((key) => `${key}=${onOff(globalTriggers[key])}`).join(" ")}`,
				"info",
			);
			return;
		}
		const overrides = pool?.triggers ?? {};
		const parts = TRIGGER_KEYS.map(
			(key) =>
				`${key}=${overrides[key] === undefined ? `inherit (effective ${onOff(globalTriggers[key])})` : onOff(overrides[key] as boolean)}`,
		);
		notify(ctx, `${scopeLabel} triggers: ${parts.join(", ")}`, "info");
		return;
	}
	const key = resolveTriggerKey(keyToken);
	if (!key) {
		notify(
			ctx,
			`"${keyToken}" is not a trigger. Valid: ${TRIGGER_KEYS.join(", ")}.`,
			"warning",
		);
		return;
	}
	const valueToken = args[2];
	if (valueToken === undefined) {
		if (providerArg === "global") {
			notify(ctx, `global ${key}: ${onOff(globalTriggers[key])}`, "info");
			return;
		}
		const override = pool?.triggers?.[key];
		notify(
			ctx,
			`${scopeLabel} ${key}: ${
				override === undefined
					? `inherit (effective ${onOff(globalTriggers[key])})`
					: onOff(override)
			}`,
			"info",
		);
		return;
	}
	const parsedValue = parseTriggerValue(valueToken);
	if (!parsedValue.ok) {
		notify(
			ctx,
			`"${valueToken}" is not a trigger value. Valid: ${TRIGGER_VALUES.join(", ")}.`,
			"warning",
		);
		return;
	}
	const result = await controller.setTrigger(ctx, providerArg, key, parsedValue.value);
	if (!result.ok) {
		notify(ctx, `could not set ${scopeLabel} ${key}: ${result.error ?? "unknown error"}.`, "warning");
		return;
	}
	const shown = parsedValue.value === undefined ? "inherit" : onOff(parsedValue.value);
	notify(
		ctx,
		`${scopeLabel} trigger ${key}: ${shown}${result.updated === 0 ? " (unchanged)" : ""}.`,
		"info",
	);
}

async function handleRemove(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
): Promise<void> {
	const [wanted, label] = parsed.args;
	if (tooManyArgs(ctx, parsed, 2)) return;
	if (!wanted) {
		usageWarning(ctx, parsed);
		return;
	}
	const found = controller.findPool(ctx, wanted);
	if (!found) {
		const names = (controller.getConfig()?.providers ?? []).map((pool) => pool.name);
		notify(
			ctx,
			`no pool named "${wanted}" in ${configPath()}. ` +
				(names.length > 0 ? `Pools: ${names.join(", ")}.` : "No pools are configured."),
			"warning",
		);
		return;
	}
	const entries: ReadonlyArray<{ name: string }> =
		found.pool.kind === "oauth" ? (found.pool.accounts ?? []) : (found.pool.keys ?? []);
	if (!label) {
		notify(
			ctx,
			`usage — /keygate ${parsed.usage}\nEntries in ${found.pool.name}: ${entries.map((entry) => entry.name).join(", ") || "(none)"}`,
			"warning",
		);
		return;
	}
	const matched = matchEntryDetailed(entries, label);
	if (!matched.entry) {
		notify(
			ctx,
			matched.ambiguous
				? `"${label}" is ambiguous (${matched.names.join(", ")}).`
				: `no entry "${label}" in ${found.pool.name}.`,
			"warning",
		);
		return;
	}
	const isLast = entries.length === 1;
	const confirmed = await ctx.ui.confirm(
		`Remove ${matched.entry.name} from ${found.pool.name}?`,
		isLast
			? "The credential is deleted from pi-keygate.json. This is the pool's last entry — after removal keygate has nothing to install for this provider, so pi uses its own credential again."
			: "The credential is deleted from pi-keygate.json. keygate keeps managing this provider, so pi keeps using the pool's credential for it.",
	);
	if (!confirmed) {
		notify(ctx, "nothing removed.", "info");
		return;
	}
	const result = await controller.removeEntry(ctx, found.pool.name, matched.entry.name);
	if (!result.ok) {
		notify(ctx, `could not remove ${matched.entry.name}: ${result.error ?? "unknown error"}.`, "warning");
		return;
	}
	notify(
		ctx,
		`removed ${result.name ?? matched.entry.name} from ${found.pool.name}.${isLast ? " The pool is empty now — pi uses its own credential for this provider." : ""}`,
		"info",
	);
}

async function handleStrategy(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
): Promise<void> {
	const [wanted, tokenRaw] = parsed.args;
	if (tooManyArgs(ctx, parsed, 2)) return;
	if (!wanted) {
		await controller.prepare(ctx);
		const lines: string[] = [];
		for (const [providerId, rt] of controller.getRuntimes()) {
			lines.push(`  ${providerId} (${rt.kind}): ${rt.strategy}`);
		}
		notify(
			ctx,
			lines.length > 0
				? `strategies\n${lines.join("\n")}\nSet one: /keygate strategy <provider> <${[...STRATEGIES].join("|")}>`
				: "no pools are active.",
			"info",
		);
		return;
	}
	const found = controller.findPool(ctx, wanted);
	if (!found) {
		const names = (controller.getConfig()?.providers ?? []).map((pool) => pool.name);
		notify(
			ctx,
			`"${wanted}" is not an active pool. ` +
				(names.length > 0 ? `Active: ${names.join(", ")}.` : "No pools are active."),
			"warning",
		);
		return;
	}
	if (!tokenRaw) {
		const rt = controller.getRuntimes().get(found.providerId);
		notify(
			ctx,
			rt
				? `${found.providerId} (${rt.kind}) — strategy: ${rt.strategy}\nChoose one: /keygate strategy ${found.providerId} <${[...STRATEGIES].join("|")}>`
				: `${found.pool.name} has no active runtime state.`,
			rt ? "info" : "warning",
		);
		return;
	}
	const token = tokenRaw.toLowerCase();
	if (!STRATEGIES.has(token)) {
		notify(ctx, `"${token}" is not a strategy. Valid: ${[...STRATEGIES].join(", ")}.`, "warning");
		return;
	}
	const result = await controller.setStrategy(ctx, found.pool.name, token);
	for (const warning of result.warnings ?? []) notify(ctx, warning, "warning");
	if (!result.ok) {
		notify(ctx, `could not set strategy: ${result.error ?? "unknown error"}.`, "warning");
		return;
	}
	if (result.effective === result.previous) {
		notify(ctx, `${found.providerId} is already on strategy ${result.effective}.`, "info");
		return;
	}
	notify(
		ctx,
		`${found.providerId} strategy: ${result.previous ?? "?"} -> ${result.effective ?? token} (applies from the next turn boundary).`,
		"info",
	);
}

async function handleNotifications(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
): Promise<void> {
	const requested = parsed.args[0];
	const file = configPath();
	if (!requested) {
		const config = controller.getConfig() ?? loadConfig();
		const current = config.notifications ?? "all";
		const exists = existsSync(file);
		notify(
			ctx,
			exists
				? `notification level: ${current} — ${NOTIFICATION_DESCRIPTIONS[current]}`
				: `notification level: ${current}${controller.getConfig() ? "" : " (default)"}; no config file found at ${file} — ${NOTIFICATION_DESCRIPTIONS[current]}`,
			exists ? "info" : "warning",
		);
		return;
	}
	if (parsed.args.length !== 1 || !(NOTIFICATION_LEVELS as readonly string[]).includes(requested)) {
		notify(ctx, "invalid notification level. Valid values: all, quiet, silent.", "warning");
		return;
	}
	const level = requested as NotificationLevel;
	const result = await controller.setNotifications(ctx, level);
	if (!result.ok) {
		notify(ctx, `could not save the notification level to ${file} — ${result.error ?? "unknown error"}. The level was not changed.`, "error");
		return;
	}
	notify(
		ctx,
		`notification level: ${level}${result.updated === 0 ? " (unchanged)" : ""} — ${NOTIFICATION_DESCRIPTIONS[level]}`,
		"info",
	);
}

async function handleReset(ctx: ExtensionContext, controller: KeyGateController): Promise<void> {
	const result = await controller.resetAll(ctx);
	if (!result.ok) {
		notify(ctx, `could not reset: ${result.error ?? "unknown error"}.`, "warning");
		return;
	}
	notify(
		ctx,
		result.providers > 0
			? "overrides cleared — pi is using your own credentials again. keygate stays off until you call /keygate reload (or start a new session)."
			: "nothing to reset (not active).",
		"info",
	);
}

async function handleQuota(
	parsed: ParsedCommandArgs,
	ctx: ExtensionContext,
	controller: KeyGateController,
): Promise<void> {
	const flags = parsed.args.filter((arg) => arg.startsWith("--"));
	const operands = parsed.args.filter((arg) => !arg.startsWith("--"));
	if (operands.length > 1) {
		usageWarning(ctx, parsed, `got ${operands.length} arguments; ${SPACED_WORD_HINT}`);
		return;
	}
	const wanted = operands[0];
	if (flags.some((flag) => flag !== "--all")) {
		usageWarning(ctx, parsed);
		return;
	}
	await controller.prepare(ctx);
	let wantedId: string | undefined;
	if (wanted) {
		const found = controller.findPool(ctx, wanted);
		if (!found) {
			notify(ctx, `"${wanted}" is not an active pool.`, "warning");
			return;
		}
		wantedId = found.providerId;
	}
	const forceAll = flags.includes("--all");
	// Always adopt the latest shared readings first (even for an inactive pool);
	// only `--all` talks to providers.
	await controller.seedQuotaFromCache?.();
	if (forceAll) {
		// A provider operand scopes the refresh itself, not just the table: without it `--all`
		// contacts every pool's endpoint, spending quota on credentials this command never shows.
		// Widening the options type keeps the call valid whether or not the controller declares
		// `provider`; a controller that ignores it falls back to refreshing every pool.
		type RefreshOptions = Parameters<KeyGateController["refreshQuota"]>[1] & { provider?: string };
		const refreshOptions: RefreshOptions = {
			force: true,
			all: true,
			...(wantedId === undefined ? {} : { provider: wantedId }),
		};
		await controller.refreshQuota(ctx, refreshOptions);
	}
	const quotaPools = [...controller.getRuntimes().values()].filter((rt) => rt.quota !== undefined);
	const pools = quotaPools.filter(
		(rt) =>
			wantedId === undefined || rt.providerId === wantedId || rt.configName === wanted,
	);
	if (pools.length === 0) {
		notify(
			ctx,
			wanted
				? `"${wanted}" is not an active pool with a quota block.` +
						(quotaPools.length > 0
							? ` Pools with quota: ${quotaPools.map((rt) => rt.providerId).join(", ")}.`
							: "")
				: `no pool declares quota — add a "quota" block to a provider in ${configPath()}.`,
			"warning",
		);
		return;
	}
	const now = Date.now();
	const lines: string[] = [];
	let missing = false;
	for (const rt of pools) {
		lines.push(
			`  ${rt.providerId} (${rt.kind})` +
				(rt.quotaError ? ` — last probe failed: ${sanitizeErrorText(rt.quotaError)}` : ""),
		);
		const login = rt.storedLogin;
		const onLogin = login !== undefined && rt.installed?.name === STORED_LOGIN_NAME;
		const keyRows: QuotaRow[] = rt.keys.map((key) => ({
			name: key.name,
			active: rt.installed?.name === key.name,
			snapshot: key.quota,
			error: (() => {
				const raw = controller.quotaErrorFor?.(rt.providerId, key.name);
				return raw === undefined ? undefined : sanitizeErrorText(raw);
			})(),
		}));
		// `--all` probes pool keys only — pi's auth.json key is never sent to a quota endpoint —
		// and it probes through an endpoint, so a pool that declares none has nothing it can
		// answer for. Only a pool key without a reading in a pool with an endpoint source is
		// something another `--all` can fetch; anything else must not make the hint promise it.
		if (rt.quota !== undefined && quotaHasSource(rt.quota, "endpoint") && keyRows.some((row) => row.snapshot === undefined)) {
			missing = true;
		}
		const rows: QuotaRow[] = [
			// pi's own /login key is not a pool entry, but while it is in effect its reading is
			// the one that counts, so it is listed and marked. It carries no error of its own:
			// probing never targets auth.json, and `rt.quotaError` belongs to whichever pool entry
			// failed last, so it says nothing about this credential.
			...(onLogin ? [{ name: STORED_LOGIN_LABEL, active: true, snapshot: login?.quota }] : []),
			// `installed` is the credential in effect; `currentIndex` is only the last selection.
			...keyRows,
		];
		// Rank only when at least two rows carry a rankable reading; otherwise keep
		// the pool's config order (see compareQuotaUrgency/isRankableBucket).
		const rankable = rows.filter((row) => isRankableBucket(primaryBucket(row.snapshot), now)).length;
		if (rankable >= 2) {
			rows.sort((left, right) =>
				compareQuotaUrgency(primaryBucket(left.snapshot), primaryBucket(right.snapshot), now),
			);
		}
		lines.push(...formatQuotaTable(rows, now));
	}
	if (missing) {
		lines.push(
			"  cached readings only — /keygate quota" +
				(wanted ? ` ${wanted}` : "") +
				" --all fetches fresh ones.",
		);
	}
	notify(ctx, `quota\n${lines.join("\n")}`, "info");
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

/** Run one `/keygate` command; bare calls open the TUI when interactive and available. */
export async function handleKeyGateCommand(
	args: string,
	ctx: ExtensionContext,
	controller: KeyGateController,
	openTui?: OpenKeyGateTui,
): Promise<void> {
	const parsed = parseCommandArgs(args);
	if (parsed.error !== undefined) {
		notify(ctx, `${parsed.error} — nothing was changed (usage — /keygate ${parsed.usage}; ${SPACED_WORD_HINT})`, "warning");
		return;
	}
	switch (parsed.sub) {
		case "tui":
			if (openTui && ctx.mode === "tui" && ctx.hasUI !== false) {
				await openTui(ctx, controller);
				return;
			}
			emit(ctx, commandHelpText(), "info");
			return;
		case "help":
			emit(ctx, commandHelpText(), "info");
			return;
		case "status":
			await handleStatus(parsed, ctx, controller);
			return;
		case "account":
			await handleAccount(parsed, ctx, controller);
			return;
		case "add":
			await handleAdd(parsed, ctx, controller);
			return;
		case "import":
			await handleImport(parsed, ctx, controller);
			return;
		case "enable":
			await handleEnable(parsed, ctx, controller);
			return;
		case "remove":
			await handleRemove(parsed, ctx, controller);
			return;
		case "strategy":
			await handleStrategy(parsed, ctx, controller);
			return;
		case "triggers":
			await handleTriggers(parsed, ctx, controller);
			return;
		case "quota":
			await handleQuota(parsed, ctx, controller);
			return;
		case "notifications":
			await handleNotifications(parsed, ctx, controller);
			return;
		case "reset":
			await handleReset(ctx, controller);
			return;
		case "reload": {
			await controller.reloadAll(ctx, { resume: true });
			const count = controller.getConfig()?.providers.length ?? 0;
			notify(ctx, `reloaded (${count} provider(s))`, "info");
			return;
		}
		default:
			notify(ctx, `Usage: /keygate [${SUBCOMMANDS.join("|")}]`, "info");
			return;
	}
}
