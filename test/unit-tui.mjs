#!/usr/bin/env node
// unit-tui.mjs — tabbed /keygate TUI: pool filtering, tab/trigger cycling, masked
// rendering at narrow widths, in-shell import and removal cards, card descriptions and
// adaptive spacing — with zero secret leakage.
// Run: node test/unit-tui.mjs

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

const {
	TUI_TABS,
	KeyGateTuiSession,
	buildEntryViews,
	buildPoolListItems,
	cycleTab,
	cycleTriggerOverride,
	formatBulkSummary,
	formatTriggerOverride,
	openKeyGateTui,
	EDITING_MASK,
	renderTui,
	parseSettingNumber,
	triggerRows,
	settingsRows,
} = await import("../src/tui.ts");
let checks = 0;
let failures = 0;
const check = (label, ok, detail) => {
	checks += 1;
	const pass = Boolean(ok);
	if (!pass) failures += 1;
	console.log(`${pass ? "PASS" : "FAIL"}  ${label}${pass || detail === undefined ? "" : `  (${detail})`}`);
};

const NOW = Date.now();
const KEY_ONE = "sk-live-AAAA1111";
const KEY_TWO = "sk-live-BBBB2222";
const KEY_THREE = "sk-live-CCCC3333";
const KEY_FOUR = "sk-live-DDDD4444";
const ACCESS_TOKEN = "tok-ACCESS-SECRET";
const REFRESH_TOKEN = "tok-REFRESH-SECRET";
const SECRETS = [KEY_ONE, KEY_TWO, KEY_THREE, KEY_FOUR, ACCESS_TOKEN, REFRESH_TOKEN];
const leaked = (value) => SECRETS.some((secret) => String(value).includes(secret));

/** Frame chrome around a masked row: borders, padding, the caret and the clip ellipsis. */
const CHROME = /^[\s│╭╮╰╯─▏…]*$/;
/**
 * True when a masked row shows anything but its bullets: text after the mask (a rolling
 * "last four" suffix), or — in a raw row, where the whole line is the key — text before it.
 * Applied to every frame of a sequence, it is what a recording of that sequence would see.
 * Labeled rows may show `label=` before the mask; that label is not the secret.
 */
const maskShows = (frame, labeled = false) =>
	frame.split("\n").some((line) => {
		const at = line.indexOf("•");
		if (at === -1) return false;
		return !CHROME.test(line.slice(at).replace(/^•+/, "")) || !(labeled || CHROME.test(line.slice(0, at)));
	});
const plainTheme = { fg: (_color, text) => text, bold: (text) => text };
const ANSI = { accent: 36, muted: 90, success: 32, warning: 33, error: 31, dim: 2, text: 37, border: 90 };
const ansiTheme = {
	fg: (color, text) => `\u001b[${ANSI[color] ?? 37}m${text}\u001b[39m`,
	bold: (text) => `\u001b[1m${text}\u001b[22m`,
};

const keyState = (name, value, extra = {}) => ({
	name,
	value,
	lastStatus: "ok",
	cooldownUntil: 0,
	overloadedUntil: 0,
	uses: 0,
	failures: 0,
	...extra,
});

function createController() {
	const config = {
		providers: [
			{
				name: "fireworks",
				kind: "keys",
				keys: [
					{ name: "key-1", value: KEY_ONE },
					{ name: "key-2", value: KEY_TWO },
					{ name: "key-3", value: KEY_THREE },
					{ name: "key-4", value: KEY_FOUR },
				],
				strategy: "failover",
				leases: true,
			},
			{
				name: "openai",
				kind: "oauth",
				accounts: [
					{
						name: "alice@example.com",
						credential: { type: "oauth", access: ACCESS_TOKEN, refresh: REFRESH_TOKEN, expires: NOW + 7_200_000 },
					},
				],
				quota: { from: "headers", quotas: [{ id: "plan" }], footer: false },
			},
		],
		triggers: { quota: true, rateLimit: false, authError: true, refreshFailed: true },
		maxRetries: 3,
		cooldownMs: 60_000,
		overloadedCooldownMs: 30_000,
		leases: true,
		notifications: "all",
	};
	const state = {
		version: 1,
		providers: {
			fireworks: {
				active: "key-2",
				exhausted: { "key-3": { at: NOW - 60_000, reason: "402 credits depleted", status: 402 } },
			},
		},
	};
	const runtimes = new Map();
	runtimes.set("fireworks", {
		providerId: "fireworks",
		configName: "fireworks",
		kind: "keys",
		keys: [
			keyState("key-1", KEY_ONE),
			keyState("key-2", KEY_TWO),
			keyState("key-3", KEY_THREE, {
				lastStatus: "exhausted",
				exhausted: { at: NOW - 60_000, reason: "402 credits depleted", status: 402 },
			}),
			keyState("key-4", KEY_FOUR, { lastStatus: "rate-limited", cooldownUntil: NOW + 120_000 }),
		],
		currentIndex: 1,
		resumeIndex: 1,
		installed: { name: "key-2", owned: true },
		pinned: true,
	});
	runtimes.set("openai", {
		providerId: "openai",
		configName: "openai",
		kind: "oauth",
		keys: [
			keyState("alice@example.com", "", {
				credential: { type: "oauth", access: ACCESS_TOKEN, refresh: REFRESH_TOKEN, expires: NOW + 7_200_000 },
			}),
		],
		currentIndex: 0,
		resumeIndex: 0,
		pinned: false,
		installed: { name: "alice@example.com", owned: true },
	});

	const discovered = [
		{ providerId: "anthropic", hasPool: false, authKind: "oauth", loggedIn: true, liveCount: 0, exhaustedCount: 0 },
		{ providerId: "google", hasPool: false, authKind: "api_key", loggedIn: false, liveCount: 0, exhaustedCount: 0 },
		{
			providerId: "openai",
			hasPool: true,
			poolKind: "oauth",
			authKind: "dual",
			loggedIn: true,
			liveCount: 1,
			exhaustedCount: 0,
			activeName: "alice@example.com", activeSource: "pool",
		},
		{
			providerId: "fireworks",
			hasPool: true,
			poolKind: "keys",
			authKind: "api_key",
			loggedIn: true,
			liveCount: 3,
			exhaustedCount: 1,
			activeName: "key-2", activeSource: "pool", activeMasked: "••••2222",
		},
		{ providerId: "mistral", hasPool: false, authKind: "api_key", loggedIn: false, liveCount: 0, exhaustedCount: 0 },
	];

	const registered = [
		"anthropic",
		"fireworks",
		"google",
		"groq",
		"mistral",
		"openai",
		"openai-codex",
		"river",
		...Array.from({ length: 24 }, (_, index) => `unused-provider-${String(index + 1).padStart(2, "0")}`),
	];

	const calls = {
		setTrigger: [],
		setNotifications: [],
		setGlobalSetting: [],
		setProviderSetting: [],
		addKeysBulk: [],
		captureOAuthAccount: [],
		removeEntry: [],
		renameEntry: [],
		moveEntry: [],
		pinEntry: [],
		enableExhausted: [],
		reloadAll: 0,
	};
	const poolByName = (name) => config.providers.find((pool) => pool.name === name);

	return {
		config,
		state,
		runtimes,
		discovered,
		registered,
		calls,
		getConfig: () => config,
		getState: () => state,
		getRuntimes: () => runtimes,
		isPaused: () => false,
		findPool: (_ctx, provider) => {
			const pool = poolByName(provider);
			return pool ? { providerId: provider, pool } : undefined;
		},
		discoverProviders: () => discovered,
		listAllRegisteredProviders: () => registered,
		reloadAll: async () => {
			calls.reloadAll += 1;
		},
		pinEntry: async (_ctx, provider, label) => {
			calls.pinEntry.push([provider, label]);
			return { ok: true, entryName: label };
		},
		enableExhausted: async (_ctx, provider, name) => {
			calls.enableExhausted.push([provider, name]);
			return { ok: true, cleared: 1 };
		},
		setTrigger: async (_ctx, provider, key, value) => {
			calls.setTrigger.push([provider, key, value]);
			if (provider === "global") {
				config.triggers = { ...config.triggers, [key]: value === undefined ? true : value };
			} else {
				const pool = poolByName(provider);
				if (pool) {
					const next = { ...(pool.triggers ?? {}) };
					if (value === undefined) delete next[key];
					else next[key] = value;
					if (Object.keys(next).length === 0) delete pool.triggers;
					else pool.triggers = next;
				}
			}
			return { ok: true, updated: 1 };
		},
		setNotifications: async (_ctx, level) => {
			calls.setNotifications.push([level]);
			config.notifications = level;
			return { ok: true, updated: 1 };
		},
		setGlobalSetting: async (_ctx, patch) => {
			calls.setGlobalSetting.push(patch);
			Object.assign(config, patch);
			return { ok: true, updated: 1 };
		},
		setProviderSetting: async (_ctx, provider, patch) => {
			calls.setProviderSetting.push([provider, patch]);
			const pool = poolByName(provider);
			if (pool && patch.strategy !== undefined) pool.strategy = patch.strategy;
			if (pool && typeof patch.leases === "boolean") pool.leases = patch.leases;
			if (pool && typeof patch.takeoverOAuth === "boolean") pool.takeoverOAuth = patch.takeoverOAuth;
			if (pool?.quota && typeof patch.quotaFooter === "boolean") pool.quota.footer = patch.quotaFooter;
			if (pool && "useStoredLoginFirst" in patch) {
				if (patch.useStoredLoginFirst === undefined) delete pool.useStoredLoginFirst;
				else pool.useStoredLoginFirst = patch.useStoredLoginFirst;
			}
			return { ok: true, updated: 1 };
		},
		addKeysBulk: async (_ctx, provider, keys) => {
			calls.addKeysBulk.push([provider, keys.map((entry) => ({ ...entry }))]);
			let pool = poolByName(provider);
			if (!pool) {
				pool = { name: provider, kind: "keys", keys: [] };
				config.providers.push(pool);
			}
			pool.keys.push(...keys.map((entry) => ({ ...entry })));
			return { ok: true, added: keys.length };
		},
		captureOAuthAccount: async (_ctx, provider, name) => {
			calls.captureOAuthAccount.push([provider, name]);
			const pool = { name: provider, kind: "oauth", accounts: [] };
			config.providers.push(pool);
			return { ok: true, action: "added", name: name ?? "captured-account", updated: 1 };
		},
		removeEntry: async (_ctx, provider, name) => {
			calls.removeEntry.push([provider, name]);
			const pool = poolByName(provider);
			if (pool?.keys) pool.keys = pool.keys.filter((entry) => entry.name !== name);
			return { ok: true, name, updated: 1 };
		},
		renameEntry: async (_ctx, provider, oldName, newName) => {
			calls.renameEntry.push([provider, oldName, newName]);
			const pool = poolByName(provider);
			const list = pool?.kind === "oauth" ? pool.accounts : pool?.keys;
			const entry = list?.find((item) => item.name === oldName);
			if (!entry) return { ok: false, error: `no entry "${oldName}" in ${provider}.` };
			entry.name = newName;
			const rt = runtimes.get(provider);
			const rtEntry = rt?.keys.find((item) => item.name === oldName);
			if (rtEntry) rtEntry.name = newName;
			if (rt?.installed?.name === oldName) rt.installed = { ...rt.installed, name: newName };
			return { ok: true, name: newName, previousName: oldName, updated: 1 };
		},
		moveEntry: async (_ctx, provider, name, toIndex) => {
			calls.moveEntry.push([provider, name, toIndex]);
			const pool = poolByName(provider);
			const list = pool?.kind === "oauth" ? pool.accounts : pool?.keys;
			if (!list) return { ok: false, error: `no pool named "${provider}".` };
			const fromIndex = list.findIndex((item) => item.name === name);
			if (fromIndex < 0) return { ok: false, error: `no entry "${name}" in ${provider}.` };
			const targetIndex = Math.max(0, Math.min(list.length - 1, Math.floor(toIndex)));
			if (targetIndex !== fromIndex) {
				const [item] = list.splice(fromIndex, 1);
				list.splice(targetIndex, 0, item);
			}
			const rt = runtimes.get(provider);
			if (rt) {
				const rtFrom = rt.keys.findIndex((item) => item.name === name);
				if (rtFrom >= 0 && rtFrom !== targetIndex) {
					const [item] = rt.keys.splice(rtFrom, 1);
					rt.keys.splice(targetIndex, 0, item);
				}
			}
			return { ok: true, name, index: targetIndex, updated: targetIndex === fromIndex ? 0 : 1 };
		},
	};
}

function createCtx() {
	const dialogs = { select: [], confirm: [], input: [], editor: [] };
	const providerAuth = {
		openai: { apiKey: true, oauth: true },
		"openai-codex": { oauth: true },
		anthropic: { oauth: true },
		river: { apiKey: true, oauth: true },
		groq: { apiKey: true, oauth: true },
		mistral: { apiKey: true },
	};
	return {
		dialogs,
		modelRegistry: {
			getProvider: (id) => {
				const auth = providerAuth[id];
				return auth ? { id, auth } : undefined;
			},
		},
		ui: {
			// Every built-in popup records its call: the TUI must never open one.
			select: async (title, options) => {
				dialogs.select.push({ title, options });
				return undefined;
			},
			confirm: async (title, message) => {
				dialogs.confirm.push({ title, message });
				return false;
			},
			input: async (title, placeholder) => {
				dialogs.input.push({ title, placeholder });
				return undefined;
			},
			editor: async (title, prefill) => {
				dialogs.editor.push({ title, prefill });
				return undefined;
			},
			notify: () => {},
		},
	};
}

/** How many built-in Pi popups a context was asked to open. */
const popups = (ctx) =>
	ctx.dialogs.select.length + ctx.dialogs.confirm.length + ctx.dialogs.input.length + ctx.dialogs.editor.length;

function mount(session, ctx, rows = 40) {
	const intents = [];
	const component = session.createComponent(
		ctx,
		plainTheme,
		{ requestRender() {}, terminal: { rows, columns: 100 } },
		(intent) => {
			intents.push(intent);
		},
	);
	return { component, intents };
}

/** One bracketed-paste chunk, exactly as pi hands pasted text to a component. */
const pasted = (value) => `\u001b[200~${value}\u001b[201~`;
const typed = (component, value) => {
	for (const ch of value) component.handleInput(ch);
};

const text = (lines) => lines.join("\n");
const ids = (items) => items.map((item) => item.providerId);
const render = (session, width = 100, height = 40, theme = plainTheme) =>
	text(renderTui(session.snapshot, session.view, { width, height, theme }));

const root = mkdtempSync(join(tmpdir(), "kg-unit-tui-"));

try {
	// ------------------------------------------------------------------------
	// 1. Pool list filtering: existing pools + logged-in providers only
	// ------------------------------------------------------------------------
	const controller = createController();
	const discovered = controller.discoverProviders();
	const poolList = buildPoolListItems(discovered);

	check(
		"pool list keeps existing pools and logged-in providers, pools first",
		JSON.stringify(ids(poolList)) === JSON.stringify(["fireworks", "openai", "anthropic"]),
		JSON.stringify(ids(poolList)),
	);
	check(
		"pool list excludes providers that are neither pooled nor logged in",
		!ids(poolList).includes("google") && !ids(poolList).includes("mistral"),
		JSON.stringify(ids(poolList)),
	);
	{
		const session = new KeyGateTuiSession(controller);
		session.refresh(createCtx());
		const listText = render(session);
		check(
			"pools tab renders only pooled/logged-in providers (never 30+ unused providers)",
			listText.includes("fireworks") &&
				listText.includes("openai") &&
				listText.includes("anthropic") &&
				!/(google|mistral|unused-provider)/.test(listText),
		);
	}
	const duplicated = buildPoolListItems([
		...discovered,
		{ providerId: "fireworks", hasPool: false, authKind: "api_key", loggedIn: true, liveCount: 0, exhaustedCount: 0 },
		{ providerId: "anthropic", hasPool: false, authKind: "oauth", loggedIn: true, liveCount: 0, exhaustedCount: 0 },
	]);
	check(
		"pool list de-duplicates provider ids and prefers the pooled entry",
		duplicated.filter((item) => item.providerId === "fireworks").length === 1 &&
			duplicated.filter((item) => item.providerId === "anthropic").length === 1 &&
			duplicated.find((item) => item.providerId === "fireworks")?.hasPool === true,
		JSON.stringify(duplicated),
	);

	// ------------------------------------------------------------------------
	// 2. Tab cycling
	// ------------------------------------------------------------------------
	check(
		"Tab cycles pools → triggers → settings → pools",
		cycleTab("pools", 1) === "triggers" &&
			cycleTab("triggers", 1) === "settings" &&
			cycleTab("settings", 1) === "pools" &&
			TUI_TABS.length === 3,
	);
	check(
		"Shift+Tab cycles pools ← triggers ← settings ← pools",
		cycleTab("pools", -1) === "settings" &&
			cycleTab("settings", -1) === "triggers" &&
			cycleTab("triggers", -1) === "pools",
	);

	{
		const session = new KeyGateTuiSession(controller);
		const { component } = mount(session, createCtx());
		component.handleInput("\t");
		const first = session.view.tab;
		component.handleInput("\t");
		const second = session.view.tab;
		component.handleInput("\t");
		const third = session.view.tab;
		check(
			"Tab key input moves through all three tabs and wraps",
			first === "triggers" && second === "settings" && third === "pools",
			`${first} → ${second} → ${third}`,
		);
		component.handleInput("\u001b[Z");
		component.handleInput("\u001b[Z");
		check("Shift+Tab key input walks backwards", session.view.tab === "triggers", session.view.tab);
	}

	// ------------------------------------------------------------------------
	// 3. Trigger cycling
	// ------------------------------------------------------------------------
	check(
		"trigger override cycles inherit → on → off → inherit",
		cycleTriggerOverride(undefined) === true &&
			cycleTriggerOverride(true) === false &&
			cycleTriggerOverride(false) === undefined,
	);
	check(
		"override labels show what inherit resolves to",
		formatTriggerOverride(true, undefined) === "Inherit (ON)" &&
			formatTriggerOverride(false, undefined) === "Inherit (OFF)" &&
			formatTriggerOverride(false, true) === "ON" &&
			formatTriggerOverride(true, false) === "OFF",
		`${formatTriggerOverride(true, undefined)} | ${formatTriggerOverride(false, undefined)} | ${formatTriggerOverride(false, true)} | ${formatTriggerOverride(true, false)}`,
	);

	{
		const session = new KeyGateTuiSession(controller);
		const { component } = mount(session, createCtx());
		component.handleInput("\t");
		component.handleInput("\r");
		await component.flush();
		check(
			"Enter on a global trigger toggles it and saves live",
			JSON.stringify(controller.calls.setTrigger) === JSON.stringify([["global", "quota", false]]) &&
				session.snapshot.config.triggers.quota === false,
			JSON.stringify(controller.calls.setTrigger),
		);

		for (let i = 0; i < 4; i += 1) component.handleInput("\u001b[B");
		component.handleInput("\r");
		await component.flush();
		component.handleInput("\r");
		await component.flush();
		component.handleInput("\r");
		await component.flush();
		check(
			"Enter on a per-provider override cycles inherit → ON → OFF → inherit",
			JSON.stringify(controller.calls.setTrigger.slice(1)) ===
				JSON.stringify([
					["fireworks", "quota", true],
					["fireworks", "quota", false],
					["fireworks", "quota", undefined],
				]),
			JSON.stringify(controller.calls.setTrigger.slice(1)),
		);

		component.handleInput("\u001b[C");
		component.handleInput("\r");
		await component.flush();
		check(
			"Right arrow switches the override target pool",
			JSON.stringify(controller.calls.setTrigger.at(-1)) === JSON.stringify(["openai", "quota", true]),
			JSON.stringify(controller.calls.setTrigger.at(-1)),
		);
	}

	// ------------------------------------------------------------------------
	// 4. Masked rendering and narrow-terminal truncation
	// ------------------------------------------------------------------------
	{
		const session = new KeyGateTuiSession(controller);
		session.refresh(createCtx());
		const views = buildEntryViews(session.snapshot, "fireworks", NOW);
		check(
			"entry view-model masks every key to ••••last4",
			views.length === 4 && views[0]?.masked === "••••1111" && views[1]?.masked === "••••2222" && !leaked(JSON.stringify(views)),
			JSON.stringify(views),
		);
		check(
			"entry view-model marks active, pinned, cooldown and exhausted entries with reasons",
			views[1]?.active === true &&
				views[1]?.pinned === true &&
				views[1]?.state === "live" &&
				views[3]?.state === "cooldown" &&
				views[2]?.state === "exhausted" &&
				views[2]?.reason === "402 credits depleted",
			JSON.stringify(views),
		);

		const accounts = buildEntryViews(session.snapshot, "openai", NOW);
		check(
			"OAuth account rows expose no tokens and show expiry",
			accounts.length === 1 &&
				accounts[0]?.masked === "" &&
				/expir/i.test(accounts[0]?.expiry ?? "") &&
				!leaked(JSON.stringify(accounts)),
			JSON.stringify(accounts),
		);

		session.view.poolsMode = "detail";
		session.view.detailProvider = "fireworks";
		const detail = render(session, 100, 40);
		check(
			"provider detail shows masked keys with status badges and the exhausted reason",
			detail.includes("••••1111") &&
				detail.includes("active") &&
				detail.includes("pinned") &&
				detail.includes("○ idle") &&
				!detail.includes("○ ok") &&
				detail.includes("2 idle · 1 rate limited · 1 exhausted") &&
				!detail.includes("cooldown") &&
				!detail.includes("ready") &&
				!detail.includes("○ live") &&
				!detail.includes("API keys") &&
				detail.includes("Strategy: failover") &&
				/◔ rate limited · \d+[smh]/.test(detail) &&
				detail.includes("exhausted") &&
				detail.includes("402 credits depleted") &&
				!leaked(detail),
			detail,
		);

		const shapes = [
			{ tab: "pools", poolsMode: "list" },
			{ tab: "triggers", poolsMode: "list" },
			{ tab: "settings", poolsMode: "list" },
			{ tab: "pools", poolsMode: "detail", detailProvider: "openai" },
			{ tab: "pools", poolsMode: "add", addFilter: "provider" },
			{ tab: "pools", poolsMode: "kind", kindProvider: "groq" },
		];
		const longReason = "402 Payment Required: account balance depleted";
		const longRuntime = new Map([
			[
				"fireworks",
				{
					providerId: "fireworks",
					configName: "fireworks",
					kind: "keys",
					pinned: false,
					currentIndex: -1,
					keys: [
						keyState("backup-key", KEY_FOUR, {
							lastStatus: "exhausted",
							exhausted: { at: NOW - 60_000, reason: longReason, status: 402 },
						}),
					],
				},
			],
		]);
		const longDetail = text(
			renderTui(
				{ ...session.snapshot, runtimes: longRuntime },
				{ ...session.view, poolsMode: "detail", detailProvider: "fireworks" },
				{ width: 84, height: 24, theme: plainTheme },
			),
		);
		check(
			"long exhausted reasons never squeeze out the entry name or its masked key",
			longDetail.includes("backup-key") && longDetail.includes("••••4444") && longDetail.includes("exhausted"),
			longDetail,
		);

		let maxOverflow = 0;
		let secretLeak = false;
		for (const shape of shapes) {
			const view = { ...session.view, ...shape };
			for (const width of [36, 48, 60, 80, 120]) {
				for (const theme of [plainTheme, ansiTheme]) {
					for (const line of renderTui(session.snapshot, view, { width, height: 24, theme })) {
						maxOverflow = Math.max(maxOverflow, visibleWidth(line) - width);
						if (leaked(line)) secretLeak = true;
					}
				}
			}
		}
		check(
			"every rendered line fits the terminal width (36..120 cols, plain + ANSI themes)",
			maxOverflow <= 0,
			`max overflow ${maxOverflow}`,
		);
		check("no rendered line exposes a raw key or token at any width", !secretLeak);

		const shortRows = renderTui(
			session.snapshot,
			{ ...session.view, tab: "triggers", triggersSelected: 6 },
			{ width: 44, height: 12, theme: plainTheme },
		).filter((line) => /Credit \/ quota|Rate limit|Auth error|OAuth refresh/.test(line));
		check("short terminals keep list rows instead of letting the legend crowd them out", shortRows.length >= 3, `${shortRows.length} rows`);
	}

	// ------------------------------------------------------------------------
	// 5. Bulk import summary with zero secret leakage
	// ------------------------------------------------------------------------
	check(
		"bulk summary reports added, duplicate, collision and invalid counts",
		formatBulkSummary({ added: 2, duplicates: 1, invalid: 1 }) === "Added 2 keys · 1 duplicate skipped · 1 invalid" &&
			formatBulkSummary({ added: 1, duplicates: 0, invalid: 0 }) === "Added 1 key" &&
			formatBulkSummary({ added: 0, duplicates: 0, invalid: 0 }) === "No keys found" &&
			formatBulkSummary({ added: 1, duplicates: 0, invalid: 0, skipped: 1 }) === "Added 1 key · 1 collision skipped",
		`${formatBulkSummary({ added: 2, duplicates: 1, invalid: 1 })} | ${formatBulkSummary({ added: 1, duplicates: 0, invalid: 0 })} | ${formatBulkSummary({ added: 0, duplicates: 0, invalid: 0 })} | ${formatBulkSummary({ added: 1, duplicates: 0, invalid: 0, skipped: 1 })}`,
	);

	{
		const session = new KeyGateTuiSession(controller);
		const ctx = createCtx();
		const { component } = mount(session, ctx);
		component.handleInput("\r"); // open the fireworks pool
		component.handleInput("b"); // bulk add → import-mode card
		component.handleInput("\r"); // Paste multiple keys
		const chunk = `# spare keys\r\n${KEY_ONE}\r\n\r\nteam-b=sk-paste-2222\r\nshort\r\n`;
		component.handleInput(pasted(chunk));
		const preview = render(session);
		component.handleInput("\u0013"); // Ctrl+S imports
		await component.flush();

		const status = session.view.status;
		const rendered = render(session);
		check(
			"bulk paste adds only valid unique keys and reports exact counts",
			controller.calls.addKeysBulk.length === 1 &&
				controller.calls.addKeysBulk[0]?.[0] === "fireworks" &&
				JSON.stringify(controller.calls.addKeysBulk[0]?.[1]) === JSON.stringify([{ name: "team-b", value: "sk-paste-2222" }]) &&
				status?.tone === "success" &&
				status.text === "Added 1 key · 1 duplicate skipped · 1 invalid",
			`${JSON.stringify(controller.calls.addKeysBulk)} | ${status?.text}`,
		);
		check(
			"bulk paste feedback never echoes a raw key",
			!leaked(status?.text ?? "") && !leaked(rendered) && !leaked(preview),
		);
		check(
			"the paste and the import never leave the shell",
			session.view.dialog === undefined && popups(ctx) === 0,
			`${JSON.stringify(session.view.dialog)} | ${popups(ctx)} popups`,
		);
	}

	{
		const session = new KeyGateTuiSession(controller);
		const { component } = mount(session, createCtx());
		const file = join(root, "keys.txt");
		writeFileSync(file, `sk-file-0001\r\n${KEY_TWO}\r\nbad\r\n`, "utf8");
		component.handleInput("\r");
		component.handleInput("b");
		component.handleInput("\u001b[B");
		component.handleInput("\r");
		const placeholder = render(session);
		typed(component, file);
		const typedPath = render(session);
		check(
			"the .txt card shows its placeholder, then the typed path",
			placeholder.includes("~/keys.txt") && typedPath.includes(file) && session.view.dialog?.kind === "import-file",
			typedPath,
		);
		component.handleInput("\r");
		await component.flush();
		check(
			"bulk .txt import adds valid keys and counts duplicate + invalid lines",
			JSON.stringify(controller.calls.addKeysBulk.at(-1)?.[1]) === JSON.stringify([{ name: "key-5", value: "sk-file-0001" }]) &&
				session.view.status?.text === "Added 1 key · 1 duplicate skipped · 1 invalid",
			`${JSON.stringify(controller.calls.addKeysBulk.at(-1))} | ${session.view.status?.text}`,
		);

		const before = controller.calls.addKeysBulk.length;
		component.handleInput("b");
		component.handleInput("\u001b[B");
		component.handleInput("\r");
		typed(component, join(root, "nope.txt"));
		component.handleInput("\r");
		await component.flush();
		check(
			"missing .txt file reports a sanitized error and adds nothing",
			session.view.status?.tone === "error" &&
				/cannot read/.test(session.view.status.text) &&
				controller.calls.addKeysBulk.length === before &&
				session.view.dialog === undefined,
			session.view.status?.text,
		);
	}

	// #11 authoritative persisted counts: a controller collision is reported, never "Added 1".
	{
		const local = createController();
		local.addKeysBulk = async (_ctx, provider, keys) => {
			local.calls.addKeysBulk.push([provider, keys.map((entry) => ({ ...entry }))]);
			return {
				ok: true,
				added: 0,
				skipped: [{ name: keys[0]?.name ?? "key", reason: "name" }],
			};
		};
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("\r");
		component.handleInput("b");
		component.handleInput("\r");
		component.handleInput(pasted("newlabel=sk-new-0001\n"));
		component.handleInput("\u0004"); // Ctrl+D imports too
		await component.flush();
		check(
			"#11 bulk import reports authoritative zero saved and skipped collisions instead of success",
			local.calls.addKeysBulk.length === 1 &&
				session.view.status?.tone === "warning" &&
				session.view.status?.text === "No keys added · 1 collision skipped" &&
				!leaked(session.view.status?.text ?? ""),
			session.view.status?.text,
		);
	}

	// #12 inherited provider leases display the live global default instead of losing inheritance.
	{
		const local = createController();
		local.config.providers[0].leases = undefined;
		const session = new KeyGateTuiSession(local);
		const ctx = createCtx();
		session.refresh(ctx);
		const view = { ...session.view, settingsProvider: 0 };
		const inheritRow = settingsRows(session.snapshot, view).find(
			(row) => row.section === "provider" && row.id === "leases",
		);
		local.config.leases = false;
		session.refresh(ctx);
		const offRow = settingsRows(session.snapshot, { ...session.view, settingsProvider: 0 }).find(
			(row) => row.section === "provider" && row.id === "leases",
		);
		check(
			"#12 provider leases row shows inherited global value and updates when global changes",
			inheritRow?.value === "Inherit (ON)" &&
				inheritRow?.tone === "dim" &&
				inheritRow?.hint === "Isolate keys per window" &&
				offRow?.value === "Inherit (OFF)",
			JSON.stringify({ inheritRow, offRow }),
		);
	}

	// ------------------------------------------------------------------------
	// 10. Descriptions on both cards: label · description · value, one grid
	// ------------------------------------------------------------------------
	{
		const local = createController();
		local.config.providers[0].triggers = { quota: true };
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());

		/** Card rows of a form frame with the column each description and value lands in. */
		const columns = (view, width, height = 40) => {
			const rows = [];
			for (const line of renderTui(session.snapshot, view, { width, height, theme: plainTheme })) {
				const bare = stripTerminalSequences(line);
				const inner = /^│ {2}│ {2}[▸ ] /.exec(bare);
				if (!inner) continue;
				const content = bare.slice(inner[0].length).replace(/\s*│ {2}│$/, "");
				const parts = /^(\S.*?) {2,}(.*?) {2,}(\S.*?)\s*$/.exec(content);
				if (!parts) continue;
				rows.push({
					label: parts[1],
					hint: parts[2],
					value: parts[3],
					hintColumn: content.indexOf(parts[2]),
					valueEnd: content.trimEnd().length,
				});
			}
			return rows;
		};

		// An accounts pool (1) has no Takeover OAuth row: the setting only exists for keys pools.
		const settingsHints = (quota, pool) =>
			[
				["Max retries", "Failover attempts per turn"],
				["Cooldown", "Pause duration after error"],
				["Overload cooldown", "Backoff on 529 responses"],
				["Notifications", "All rotations"],
				["Multi-window leases", "Isolate keys per window"],
				["Prioritize auth.json", "Use auth.json before pool"],
				["Show full keys", "Display unmasked in TUI"],
				["Startup notice", "Show summary on startup"],
				["Prompt for key name", "Ask for label on add key"],
				["Strategy", "Sticky; keeps prompt cache"],
				["Leases", "Isolate keys per window"],
				...(pool === 1
					? []
					: [
							["Takeover OAuth", "Override saved OAuth"],
							["Prioritize auth.json", "Use auth.json before pool"],
						]),
				["Quota footer", quota],
			];
		const settingsView = (overrides = {}) => ({ ...session.view, tab: "settings", ...overrides });
		const triggersView = (overrides = {}) => ({ ...session.view, tab: "triggers", ...overrides });
		const pairs = (rows) => JSON.stringify(rows.map((row) => [row.label, row.hint]));

		for (const [pool, quota] of [
			[0, "Requires quota config"],
			[1, "Show usage bar in footer"],
		]) {
			const view = settingsView({ settingsProvider: pool });
			const rows = columns(view, 100);
			check(
				`settings pool ${pool}: every global and per-provider row explains itself in plain English`,
				pairs(rows) === JSON.stringify(settingsHints(quota, pool)),
				pairs(rows),
			);
			for (const width of [84, 88, 100]) {
				const grid = columns(view, width);
				check(
					`settings pool ${pool}: label, description and value share one untruncated column grid at ${width} cols`,
					grid.length === (pool === 1 ? 12 : 14) &&
						pairs(grid) === JSON.stringify(settingsHints(quota, pool)) &&
						grid.every((row) => row.hintColumn === grid[0].hintColumn && row.valueEnd === grid[0].valueEnd),
					JSON.stringify(grid.map((row) => [row.hintColumn, row.valueEnd])),
				);
			}
		}

		const triggerRowsSeen = columns(triggersView(), 100);
		check(
			"triggers: global defaults and per-provider overrides both carry their description",
			pairs(triggerRowsSeen) ===
				JSON.stringify([
					["Credit / quota exhausted", "Balance or quota depleted"],
					["Rate limit (429)", "Too many requests"],
					["Auth error (401 / 403)", "Invalid or revoked key"],
					["OAuth refresh failed", "Token renewal rejected"],
					["Credit / quota exhausted", "Balance or quota depleted"],
					["Rate limit (429)", "Too many requests"],
					["Auth error (401 / 403)", "Invalid or revoked key"],
					["OAuth refresh failed", "Token renewal rejected"],
				]),
			pairs(triggerRowsSeen),
		);

		const overrideSettings = columns(settingsView({ settingsSelected: 10 }), 100).find((row) => row.label === "Leases");
		const overrideTrigger = columns(triggersView({ triggersSelected: 4 }), 100)[4];
		check(
			"a selected override row keeps its description instead of a pool name",
			overrideSettings?.hint === "Isolate keys per window" &&
				overrideSettings.value === "[ON]" &&
				overrideTrigger?.hint === "Balance or quota depleted",
			JSON.stringify({ overrideSettings, overrideTrigger }),
		);
	}

	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("a");
		typed(component, "groq");
		component.handleInput("\r"); // kind chooser
		component.handleInput("\r"); // API keys pool
		component.handleInput("\r"); // Paste multiple keys
		component.handleInput(pasted(`${KEY_ONE}\nsk-two-0002\nsk-two-0002\ntiny\n`));
		component.handleInput("\u0013");
		await component.flush();
		check(
			"creating a keys pool from bulk paste writes the new pool and summarizes",
			local.calls.addKeysBulk.length === 1 &&
				local.calls.addKeysBulk[0]?.[0] === "groq" &&
				local.calls.addKeysBulk[0]?.[1].length === 2 &&
				session.view.status?.text === "Added 2 keys · 1 duplicate skipped · 1 invalid" &&
				session.view.poolsMode === "detail" &&
				session.view.detailProvider === "groq",
			`${JSON.stringify(local.calls.addKeysBulk)} | ${session.view.status?.text}`,
		);

		const before = local.calls.addKeysBulk.length;
		component.handleInput("\u001b"); // back to the pool list
		component.handleInput("a");
		typed(component, "river");
		component.handleInput("\r"); // keys-only provider: straight to the import card
		const riverCard = session.view.dialog;
		component.handleInput("\u001b"); // close the import card
		component.handleInput("\u001b"); // leave the provider picker
		check(
			"cancelling the import card creates no pool and says so",
			riverCard?.kind === "import-mode" &&
				riverCard.creating === true &&
				local.calls.addKeysBulk.length === before &&
				session.view.dialog === undefined &&
				session.view.status?.tone === "info",
			`${JSON.stringify(riverCard)} | ${session.view.status?.text}`,
		);

		component.handleInput("a");
		typed(component, "anthropic");
		component.handleInput("\r");
		await component.flush();
		check(
			"creating an accounts pool captures the current /login credential",
			JSON.stringify(local.calls.captureOAuthAccount) === JSON.stringify([["anthropic", undefined]]) &&
				session.view.status?.tone === "success" &&
				session.view.detailProvider === "anthropic",
			`${JSON.stringify(local.calls.captureOAuthAccount)} | ${session.view.status?.text}`,
		);
	}

	// ------------------------------------------------------------------------
	// 6. Add-provider picker, pool kind prompt, detail actions
	// ------------------------------------------------------------------------
	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const ctx = createCtx();
		const { component, intents } = mount(session, ctx);

		component.handleInput("a");
		const addText = render(session);
		check(
			"[a] opens a provider picker listing registered providers without a pool",
			session.view.poolsMode === "add" &&
				addText.includes("groq") &&
				addText.includes("river") &&
				!addText.includes("fireworks") &&
				addText.includes("openai-codex"),
			addText,
		);

		typed(component, "riv");
		const filtered = render(session);
		check(
			"typing filters the picker and offers a custom provider id",
			session.view.addFilter === "riv" && filtered.includes("river") && !filtered.includes("groq") && filtered.includes('"riv"'),
			session.view.addFilter,
		);

		component.handleInput("\r");
		const riverCard = session.view.dialog;
		check(
			"river defaults to an API-key pool without a kind prompt",
			JSON.stringify(riverCard) === JSON.stringify({ kind: "import-mode", provider: "river", creating: true, selected: 0 }),
			JSON.stringify(riverCard),
		);

		component.handleInput("\u001b"); // close the import card
		component.handleInput("\u001b"); // leave the provider picker
		component.handleInput("a");
		typed(component, "groq");
		component.handleInput("\r");
		const kindMode = session.view.poolsMode === "kind";
		component.handleInput("\r");
		const keysCard = session.view.dialog;
		component.handleInput("\u001b");
		const backToKind = session.view.poolsMode === "kind" && session.view.dialog === undefined;
		component.handleInput("\u001b[B");
		component.handleInput("\r");
		await component.flush();
		check(
			"dual-auth providers prompt for keys vs accounts (keys preselected)",
			kindMode &&
				keysCard?.kind === "import-mode" &&
				keysCard.provider === "groq" &&
				backToKind &&
				JSON.stringify(local.calls.captureOAuthAccount) === JSON.stringify([["groq", undefined]]),
			`${JSON.stringify(keysCard)} | ${JSON.stringify(local.calls.captureOAuthAccount)}`,
		);

		component.handleInput("\u001b");
		component.handleInput("\r");
		const detailOpen = session.view.poolsMode === "detail" && session.view.detailProvider === "fireworks";
		component.handleInput("\r");
		await component.flush();
		check(
			"Enter opens a pooled provider's detail view and Enter on an entry switches/pins it",
			detailOpen && JSON.stringify(local.calls.pinEntry) === JSON.stringify([["fireworks", "key-2"]]),
			JSON.stringify(local.calls.pinEntry),
		);

		component.handleInput("\u001b[B");
		component.handleInput("r");
		await component.flush();
		component.handleInput("R");
		await component.flush();
		check(
			"[r] re-enables the selected exhausted key and [R] every exhausted key",
			JSON.stringify(local.calls.enableExhausted) ===
				JSON.stringify([
					["fireworks", "key-3"],
					["fireworks", undefined],
				]),
			JSON.stringify(local.calls.enableExhausted),
		);

		component.handleInput("d");
		const confirmCard = session.view.dialog;
		const confirmText = render(session);
		check(
			"[d] asks for confirmation in-shell instead of deleting silently",
			JSON.stringify(confirmCard) === JSON.stringify({ kind: "confirm-remove", provider: "fireworks", entry: "key-3" }) &&
				local.calls.removeEntry.length === 0 &&
				confirmText.includes("key-3") &&
				confirmText.includes("fireworks") &&
				confirmText.includes("[Enter] Confirm") &&
				confirmText.includes("[y] Confirm") &&
				confirmText.includes("[Esc] Cancel"),
			confirmText,
		);

		component.handleInput("\u001b");
		const declined = local.calls.removeEntry.length === 0 && session.view.dialog === undefined && session.view.status?.tone === "info";
		component.handleInput("d");
		component.handleInput("y");
		await component.flush();
		check(
			"declining removal deletes nothing; confirming removes the entry",
			declined &&
				JSON.stringify(local.calls.removeEntry) === JSON.stringify([["fireworks", "key-3"]]) &&
				session.view.status?.tone === "success" &&
				/removed/i.test(session.view.status.text) &&
				popups(ctx) === 0,
			`${JSON.stringify(local.calls.removeEntry)} | ${session.view.status?.text}`,
		);

		component.handleInput("\u001b");
		const backToList = session.view.poolsMode === "list";
		const beforeClose = intents.length;
		component.handleInput("q");
		check(
			"Esc backs out of detail and q closes the TUI",
			backToList && intents.length === beforeClose + 1 && intents.at(-1) === undefined,
			JSON.stringify(intents.at(-1)),
		);
	}

	// ------------------------------------------------------------------------
	// 7. Settings tab edits
	// ------------------------------------------------------------------------
	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("\u001b[Z");
		const settingsTab = session.view.tab === "settings";
		for (let i = 0; i < 3; i += 1) component.handleInput("\u001b[B");
		component.handleInput("\r");
		await component.flush();
		component.handleInput("\r");
		await component.flush();
		check(
			"settings: notifications cycles all → quiet → silent and saves live",
			settingsTab && JSON.stringify(local.calls.setNotifications) === JSON.stringify([["quiet"], ["silent"]]),
			JSON.stringify(local.calls.setNotifications),
		);

		for (let i = 0; i < 6; i += 1) component.handleInput("\u001b[B");
		component.handleInput("\r");
		await component.flush();
		check(
			"settings: per-provider strategy cycles to the next strategy",
			JSON.stringify(local.calls.setProviderSetting.at(-1)) === JSON.stringify(["fireworks", { strategy: "round-robin" }]),
			JSON.stringify(local.calls.setProviderSetting),
		);

		for (let i = 0; i < 7; i += 1) component.handleInput("\u001b[A");
		component.handleInput("\r");
		component.handleInput("7");
		component.handleInput("\r");
		await component.flush();
		check(
			"settings: numeric fields edit inline and save in milliseconds",
			JSON.stringify(local.calls.setGlobalSetting) === JSON.stringify([{ overloadedCooldownMs: 7000 }]) &&
				session.snapshot.config.overloadedCooldownMs === 7000,
			JSON.stringify(local.calls.setGlobalSetting),
		);
	}

// ---------------------------------------------------------------------------
// 7b. Queued actions read their row when they RUN, not when the key was pressed
// ---------------------------------------------------------------------------
{
	const local = createController();
	const session = new KeyGateTuiSession(local);
	const { component } = mount(session, createCtx());
	component.handleInput("\t");
	component.handleInput("\r");
	component.handleInput("\r");
	await component.flush();
	check(
		"queued: two rapid Enters on a global trigger toggle it ON → OFF → ON",
		JSON.stringify(local.calls.setTrigger) === JSON.stringify([["global", "quota", false], ["global", "quota", true]]) &&
			session.snapshot.config.triggers.quota === true,
		JSON.stringify(local.calls.setTrigger),
	);

	for (let i = 0; i < 4; i += 1) component.handleInput("\u001b[B");
	component.handleInput("\r");
	component.handleInput("\r");
	component.handleInput("\r");
	await component.flush();
	check(
		"queued: three rapid Enters on a provider override cycle inherit → ON → OFF → inherit",
		JSON.stringify(local.calls.setTrigger.slice(2)) ===
			JSON.stringify([
				["fireworks", "quota", true],
				["fireworks", "quota", false],
				["fireworks", "quota", undefined],
			]),
		JSON.stringify(local.calls.setTrigger.slice(2)),
	);

	// Moving between the presses: each action still acts on the row it was pressed on.
	component.handleInput("\u001b[A");
	component.handleInput("\r");
	component.handleInput("\u001b[A");
	component.handleInput("\r");
	await component.flush();
	const perRow = local.calls.setTrigger.slice(5);
	check(
		"queued: an action acts on the row it was pressed on, not on the selection at run time",
		JSON.stringify(perRow) === JSON.stringify([["global", "refreshFailed", false], ["global", "authError", false]]),
		JSON.stringify(perRow),
	);
}

{
	const local = createController();
	// A controller that answers with a fresh config object after each save, the way one that
	// reloaded from disk does: a queued action holding the previous object would be stale.
	let config = local.getConfig();
	local.setGlobalSetting = async (_ctx, patch) => {
		local.calls.setGlobalSetting.push(patch);
		config = { ...config, ...patch };
		return { ok: true, updated: 1 };
	};
	local.getConfig = () => config;
	const session = new KeyGateTuiSession(local);
	const { component } = mount(session, createCtx());
	component.handleInput("\u001b[Z");
	for (let i = 0; i < 4; i += 1) component.handleInput("\u001b[B"); // global leases
	component.handleInput("\r");
	component.handleInput("\r");
	await component.flush();
	check(
		"queued: two rapid Enters on a global setting toggle it ON → OFF → ON",
		JSON.stringify(local.calls.setGlobalSetting) === JSON.stringify([{ leases: false }, { leases: true }]),
		JSON.stringify(local.calls.setGlobalSetting),
	);

	for (let i = 0; i < 5; i += 1) component.handleInput("\u001b[B"); // provider strategy
	component.handleInput("\r");
	component.handleInput("\r");
	await component.flush();
	check(
		"queued: two rapid Enters on the strategy row advance twice from the current value",
		JSON.stringify(local.calls.setProviderSetting) ===
			JSON.stringify([
				["fireworks", { strategy: "round-robin" }],
				["fireworks", { strategy: "random" }],
			]),
		JSON.stringify(local.calls.setProviderSetting),
	);

	for (let i = 0; i < 2; i += 1) component.handleInput("\u001b[B"); // provider takeover OAuth
	component.handleInput("\r");
	component.handleInput("\r");
	await component.flush();
	check(
		"queued: two rapid Enters on a provider toggle flip it OFF → ON → OFF",
		JSON.stringify(local.calls.setProviderSetting.slice(2)) ===
			JSON.stringify([
				["fireworks", { takeoverOAuth: true }],
				["fireworks", { takeoverOAuth: false }],
			]),
		JSON.stringify(local.calls.setProviderSetting.slice(2)),
	);

	// Row 11 under fireworks is "Takeover OAuth"; openai has no such row, so the same row 11 is
	// its quota footer.
	component.handleInput("\u001b[C");
	component.handleInput("\r");
	component.handleInput("\r");
	await component.flush();
	check(
		"queued: two rapid Enters on the quota footer row flip OFF → ON → OFF",
		JSON.stringify(local.calls.setProviderSetting.slice(4)) ===
			JSON.stringify([
				["openai", { quotaFooter: true }],
				["openai", { quotaFooter: false }],
			]),
		JSON.stringify(local.calls.setProviderSetting.slice(4)),
	);
}

	// ------------------------------------------------------------------------
	// 8. Settings edge cases and the mount loop
	// ------------------------------------------------------------------------
	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("\u001b[Z");
		component.handleInput("\r");
		for (const digit of "9007199254740993") component.handleInput(digit);
		component.handleInput("\r");
		await component.flush();
		check(
			"settings: numbers beyond the safe whole-number range are rejected, with the range",
			local.calls.setGlobalSetting.length === 0 &&
				session.view.editing === undefined &&
				session.view.status?.tone === "error" &&
				/whole number, 0 or more/.test(session.view.status.text),
			`${JSON.stringify(local.calls.setGlobalSetting)} | ${session.view.status?.text}`,
		);
	}

	{
		const configFile = join(root, "pi-keygate.json");
		writeFileSync(configFile, JSON.stringify({ providers: [{ name: "fireworks", kind: "keys", keys: [], leases: true }] }), "utf8");
		const previous = process.env.PI_KEYGATE_CONFIG;
		process.env.PI_KEYGATE_CONFIG = configFile;
		try {
			const local = createController();
			const session = new KeyGateTuiSession(local);
			const { component } = mount(session, createCtx());
			component.handleInput("\u001b[Z");
			for (let i = 0; i < 10; i += 1) component.handleInput("\u001b[B");
			component.handleInput("\r");
			await component.flush();
			component.handleInput("\r");
			await component.flush();
			const parsed = JSON.parse(readFileSync(configFile, "utf8"));
			check(
				"settings: per-provider leases can return to Inherit",
				parsed.providers[0].leases === undefined &&
					local.calls.reloadAll === 1 &&
					JSON.stringify(local.calls.setProviderSetting) === JSON.stringify([["fireworks", { leases: false }]]) &&
					session.view.status?.tone === "success",
				`${JSON.stringify(parsed.providers[0])} | ${JSON.stringify(local.calls.setProviderSetting)} | ${session.view.status?.text}`,
			);
		} finally {
			if (previous === undefined) delete process.env.PI_KEYGATE_CONFIG;
			else process.env.PI_KEYGATE_CONFIG = previous;
		}
	}

	{
		const local = createController();
		const ctx = createCtx();
		const mounts = [];
		ctx.ui.custom = (factory) =>
			new Promise((resolve) => {
				const component = factory({ requestRender() {}, terminal: { rows: 30 } }, plainTheme, {}, (result) => resolve(result));
				mounts.push({ component, resolve });
			});
		const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
		const opened = openKeyGateTui(ctx, local);
		await tick();
		const mountedOnce = mounts.length === 1;
		const component = mounts[0].component;
		component.handleInput("\r"); // open the fireworks pool
		component.handleInput("b");
		component.handleInput("\r");
		component.handleInput(pasted("sk-loop-0001\n"));
		component.handleInput("\u0013");
		await component.flush();
		component.handleInput("d");
		component.handleInput("\r");
		await component.flush();
		const actedInShell = local.calls.addKeysBulk.length === 1 && local.calls.removeEntry.length === 1;
		const stillMounted = mounts.length === 1;
		component.handleInput("q");
		await opened;
		check(
			"openKeyGateTui mounts once and runs import and removal without remounting or a Pi popup",
			mountedOnce && actedInShell && stillMounted && mounts.length === 1 && popups(ctx) === 0,
			`${mounts.length} mounts, ${local.calls.addKeysBulk.length} bulk calls, ${local.calls.removeEntry.length} removals, ${popups(ctx)} popups`,
		);
	}
	// ------------------------------------------------------------------------
	// 9. Frame geometry: exact cell widths, aligned rails, height budget
	// ------------------------------------------------------------------------
	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const shapes = [
			{ tab: "pools", poolsMode: "list" },
			{ tab: "pools", poolsMode: "detail", detailProvider: "fireworks", detailSelected: 2 },
			{ tab: "pools", poolsMode: "add", addFilter: "riv" },
			{ tab: "pools", poolsMode: "kind", kindProvider: "groq" },
			{ tab: "triggers", triggersSelected: 5 },
			{ tab: "settings", settingsSelected: 1, editing: { rowId: "global.cooldownMs", buffer: "90" } },

			{
				tab: "pools",
				poolsMode: "detail",
				detailProvider: "fireworks",
				dialog: { kind: "import-mode", provider: "fireworks", creating: true, selected: 1 },
			},
			{
				tab: "pools",
				poolsMode: "detail",
				detailProvider: "fireworks",
				dialog: { kind: "bulk-paste", provider: "fireworks", buffer: "sk-live-AAAA1111\nteam-b=sk-live-BBBB2222" },
			},
			{
				tab: "pools",
				poolsMode: "detail",
				detailProvider: "fireworks",
				dialog: { kind: "import-file", provider: "fireworks", buffer: "~/keys.txt" },
			},
			{
				tab: "pools",
				poolsMode: "detail",
				detailProvider: "fireworks",
				dialog: { kind: "single-key", provider: "fireworks", buffer: "team-c=sk-live-CCCC3333" },
			},
			{
				tab: "pools",
				poolsMode: "detail",
				detailProvider: "fireworks",
				dialog: { kind: "confirm-remove", provider: "fireworks", entry: "key-3" },
			},
		];
		const snapshots = [
			session.snapshot,
			{ ...session.snapshot, pools: [], runtimes: new Map() },
		];
		const statuses = [
			undefined,
			{ tone: "success", text: "Added 2 keys · 1 duplicate skipped · 1 invalid" },
			{ tone: "error", text: "Import failed: cannot read /very/long/path/that/does/not/exist.txt" },
		];
		const SHELL_OPEN = new Set(["╭", "│", "╰"]);
		const SHELL_CLOSE = new Set(["╮", "│", "╯"]);
		let widthProblems = 0;
		let railProblems = 0;
		let heightProblems = 0;
		let escapeLeaks = 0;
		let frames = 0;
		let drawn = 0;
		for (const [themeName, theme] of [
			["plain", plainTheme],
			["ansi", ansiTheme],
		]) {
			for (const width of [60, 80, 84, 88, 100]) {
				for (const height of [12, 23, 40]) {
					for (const snapshot of snapshots) {
						for (const shape of shapes) {
							for (const status of statuses) {
								const view = { ...session.view, ...shape, status };
								const lines = renderTui(snapshot, view, { width, height, theme });
								frames += 1;
								drawn += lines.length;
								const pad = width >= 76 ? 2 : 1;
								if (lines.length > height) heightProblems += 1;
								for (const line of lines) {
									if (visibleWidth(line) !== width) widthProblems += 1;
									const bare = stripTerminalSequences(line);
									const cell = (column) => sliceByColumn(bare, column, 1, true);
									if (!SHELL_OPEN.has(cell(0)) || !SHELL_CLOSE.has(cell(width - 1))) railProblems += 1;
									const left = cell(1 + pad);
									const right = cell(width - 2 - pad);
									if (SHELL_OPEN.has(left) !== SHELL_CLOSE.has(right)) railProblems += 1;
									if (themeName === "plain" && line.includes("\u001b")) escapeLeaks += 1;
								}
								const last = lines[lines.length - 1] ?? "";
								if (sliceByColumn(stripTerminalSequences(lines[0] ?? ""), 0, 1, true) !== "╭") heightProblems += 1;
								if (sliceByColumn(stripTerminalSequences(last), 0, 1, true) !== "╰") heightProblems += 1;
							}
						}
					}
				}
			}
		}
		check(
			"every framed line is exactly the terminal width (60/80/84/88/100 cols, 12/23/40 rows, plain + ANSI)",
			widthProblems === 0,
			`${widthProblems} bad lines in ${drawn} lines`,
		);
		check(
			"shell and card rails stay on their own columns in every frame",
			railProblems === 0,
			`${railProblems} rail problems in ${frames} frames`,
		);
		check(
			"frames stay inside the height budget and close with a bottom rail",
			heightProblems === 0,
			`${heightProblems} frames`,
		);
		check("plain-theme frames never carry terminal escapes", escapeLeaks === 0, `${escapeLeaks} leaks`);
	}

	// ------------------------------------------------------------------------
	// 11. In-shell dialogs: one rounded shell, masked input, exact keycaps
	// ------------------------------------------------------------------------
	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const detail = { tab: "pools", poolsMode: "detail", detailProvider: "fireworks" };
		const dialogs = {
			"import-mode": { ...detail, dialog: { kind: "import-mode", provider: "fireworks", creating: true, selected: 0 } },
			"bulk-paste": {
				...detail,
				dialog: { kind: "bulk-paste", provider: "fireworks", buffer: `# spare keys\n# ${KEY_ONE}\n${KEY_ONE}\nteam-b=${KEY_TWO}\nshort\n` },
			},
			"import-file": { ...detail, dialog: { kind: "import-file", provider: "fireworks", buffer: "~/keys.txt" } },
			"single-key": { ...detail, dialog: { kind: "single-key", provider: "fireworks", buffer: `team-c=${KEY_THREE}` } },
			"confirm-remove": { ...detail, dialog: { kind: "confirm-remove", provider: "fireworks", entry: "key-3" } },
		};
		const frame = (view, width = 100, height = 40, theme = plainTheme) =>
			renderTui(session.snapshot, { ...session.view, ...view }, { width, height, theme });
		const LEGENDS = {
			"import-mode": ["[↑↓] Move", "[Enter] Choose", "[Esc] Cancel"],
			"bulk-paste": ["[Enter] New line", "[Ctrl+S] Import", "[Esc] Cancel"],
			"import-file": ["[Enter] Import", "[Esc] Cancel"],
			"single-key": ["[Enter] Add", "[Esc] Cancel"],
			"confirm-remove": ["[Enter] Confirm", "[y] Confirm", "[Esc] Cancel"],
		};

		let widthProblems = 0;
		let railProblems = 0;
		let heightProblems = 0;
		let cardProblems = 0;
		let secretLeaks = 0;
		let frames = 0;
		for (const [kind, shape] of Object.entries(dialogs)) {
			for (const theme of [plainTheme, ansiTheme]) {
				for (const width of [60, 80, 84, 88, 100]) {
					for (const height of [12, 23, 40]) {
						const lines = frame(shape, width, height, theme);
						frames += 1;
						const pad = width >= 76 ? 2 : 1;
						const cell = (line, column) => sliceByColumn(stripTerminalSequences(line), column, 1, true);
						if (lines.length > height) heightProblems += 1;
						if (cell(lines[0] ?? "", 0) !== "╭" || cell(lines[lines.length - 1] ?? "", 0) !== "╰") heightProblems += 1;
						let tops = 0;
						let bottoms = 0;
						for (const line of lines) {
							if (visibleWidth(line) !== width) widthProblems += 1;
							const close = cell(line, width - 1);
							if (close !== "│" && close !== "╮" && close !== "╯") railProblems += 1;
							if (cell(line, 1 + pad) === "╭") tops += 1;
							if (cell(line, 1 + pad) === "╰") bottoms += 1;
							// single-key intentionally shows the typed key while adding; all other dialogs stay masked.
							if (kind !== "single-key" && leaked(line)) secretLeaks += 1;
						}
						if (tops !== 1 || bottoms !== 1) cardProblems += 1;
					}
				}
			}
		}
		check(
			"every dialog frame is exactly the terminal width in the shared rounded shell",
			widthProblems === 0 && railProblems === 0,
			`${widthProblems} bad widths, ${railProblems} broken rails in ${frames} frames`,
		);
		check(
			"every dialog stays a complete rounded card inside the height budget (60/80/84/88/100 × 12/23/40, plain + ANSI)",
			cardProblems === 0 && heightProblems === 0,
			`${cardProblems} card problems, ${heightProblems} height problems`,
		);
		check("no masked dialog frame shows a raw key, even one pasted inside a comment", secretLeaks === 0, `${secretLeaks} leaking lines`);

		const footers = Object.fromEntries(
			Object.entries(dialogs).map(([kind, shape]) => [kind, stripTerminalSequences(frame(shape).at(-2) ?? "")]),
		);
		const missingKeycaps = Object.entries(LEGENDS).flatMap(([kind, chips]) =>
			chips.filter((chip) => !footers[kind].includes(chip)).map((chip) => `${kind}: ${chip}`),
		);
		check("each dialog footer shows its exact keycaps", missingKeycaps.length === 0, JSON.stringify(footers));

		const pasteFrame = text(frame(dialogs["bulk-paste"]));
		const singleFrame = text(frame(dialogs["single-key"]));
		const menuFrame = text(frame(dialogs["import-mode"]));
		check(
			"pasted lines preview as a fixed mask with no key characters, while comments stay readable; single-key shows typed input minimally",
			pasteFrame.includes("••••••••") &&
				pasteFrame.includes("team-b=••••••••") &&
				pasteFrame.includes("# comment") &&
				!pasteFrame.includes("short") &&
				singleFrame.includes(`team-c=${KEY_THREE}`) &&
				!singleFrame.includes("It stays masked.") &&
				!leaked(pasteFrame) &&
				!maskShows(pasteFrame, true),
			pasteFrame,
		);
		check(
			"the import menu, file prompt and confirmation name what they act on",
			menuFrame.includes("Paste multiple keys") &&
				menuFrame.includes("Import from .txt file") &&
				menuFrame.includes("Add a single key") &&
				text(frame(dialogs["import-file"])).includes("~/keys.txt") &&
				text(frame(dialogs["confirm-remove"])).includes("key-3") &&
				text(frame(dialogs["confirm-remove"])).includes("fireworks"),
			menuFrame,
		);

		/** A mounted session with the fireworks pool open, exactly as Enter on the pool list leaves it. */
		const opened = (controller) => {
			const live = new KeyGateTuiSession(controller);
			const mounted = mount(live, createCtx());
			mounted.component.handleInput("\r");
			return { session: live, ...mounted };
		};
		const liveFrame = (live) => text(renderTui(live.snapshot, live.view, { width: 100, height: 40, theme: plainTheme }));
		const bufferOf = (live) => (live.view.dialog !== undefined && "buffer" in live.view.dialog ? live.view.dialog.buffer : undefined);

		{
			const ctl = createController();
			const { session: live, component } = opened(ctl);
			component.handleInput("b");
			const bulkMenu = liveFrame(live);
			component.handleInput("\u001b[B");
			const second = live.view.dialog?.kind === "import-mode" ? live.view.dialog.selected : -1;
			component.handleInput("\u001b[B");
			component.handleInput("\r");
			const rawOpen = live.view.dialog?.kind === "bulk-raw";
			component.handleInput("\u001b");
			const backToMenu = live.view.dialog?.kind === "import-mode";
			component.handleInput("\u001b[B");
			const wrapped = live.view.dialog?.kind === "import-mode" ? live.view.dialog.selected : -1;
			component.handleInput("\u001b[B");
			component.handleInput("\r");
			const fileOpen = live.view.dialog?.kind === "import-file";
			component.handleInput("\u001b");
			component.handleInput("\u001b");
			check(
				"the import menu moves, wraps, opens its choice and cancels back to the pool",
				bulkMenu.includes("Paste multiple keys") &&
					bulkMenu.includes("Import from .txt file") &&
					bulkMenu.includes("Raw keys (no labels)") &&
					!bulkMenu.includes("Add a single key") &&
					second === 1 &&
					rawOpen &&
					wrapped === 0 &&
					fileOpen &&
					backToMenu &&
					live.view.dialog === undefined &&
					live.view.status?.tone === "info" &&
					ctl.calls.addKeysBulk.length === 0,
				`${second}/${wrapped} ${JSON.stringify(live.view.dialog)}`,
			);
		}

		{
			const ctl = createController();
			const { session: live, component } = opened(ctl);
			component.handleInput("b");
			component.handleInput("\r");
			const typedFrames = [liveFrame(live)];
			for (const ch of "sk-typed-0001") {
				component.handleInput(ch);
				typedFrames.push(liveFrame(live));
			}
			component.handleInput("\r");
			component.handleInput(pasted("team-b=sk-paste-0002\r\n# note\r\n"));
			component.handleInput("\u007f"); // backspace removes the pasted line break
			const buffer = bufferOf(live);
			const whileEditing = liveFrame(live);
			component.handleInput("\u001b");
			const backToMenu = live.view.dialog?.kind === "import-mode";
			component.handleInput("\r");
			const reopened = live.view.dialog?.kind === "bulk-paste" && bufferOf(live) === "";
			component.handleInput(pasted("sk-typed-0001\nteam-b=sk-paste-0002\n# note"));
			component.handleInput("\u0013");
			await component.flush();
			component.handleInput("b");
			component.handleInput("\r");
			component.handleInput(pasted("sk-second-0003"));
			component.handleInput("\u0004");
			await component.flush();
			check(
				"the paste card edits lines, imports with Ctrl+S and Ctrl+D, and no frame sequence reveals a key",
				buffer === "sk-typed-0001\nteam-b=sk-paste-0002\n# note" &&
					backToMenu &&
					reopened &&
					JSON.stringify(ctl.calls.addKeysBulk) ===
						JSON.stringify([
							["fireworks", [{ name: "key-5", value: "sk-typed-0001" }, { name: "team-b", value: "sk-paste-0002" }]],
							["fireworks", [{ name: "key-6", value: "sk-second-0003" }]],
						]) &&
					!leaked(whileEditing) &&
					!typedFrames.some((frame) => maskShows(frame, true)) &&
					!maskShows(whileEditing, true) &&
					live.view.dialog === undefined &&
					live.view.status?.tone === "success",
				`${JSON.stringify(buffer)} | ${JSON.stringify(ctl.calls.addKeysBulk)} | ${live.view.status?.text}`,
			);
		}

		{
			const ctl = createController();
			const { session: live, component } = opened(ctl);
			component.handleInput("n");
			const seen = [liveFrame(live)];
			for (const ch of KEY_FOUR) {
				component.handleInput(ch);
				seen.push(liveFrame(live));
			}
			const typingShown = liveFrame(live).includes(KEY_FOUR);
			component.handleInput("\u001b");
			const cancelled = live.view.dialog === undefined && ctl.calls.addKeysBulk.length === 0 && live.view.status?.text === "No key added.";
			component.handleInput("n");
			component.handleInput("\r");
			await component.flush();
			const empty = live.view.dialog === undefined && ctl.calls.addKeysBulk.length === 0 && live.view.status?.text === "No key added.";
			component.handleInput("n");
			component.handleInput(pasted("solo=sk-single-0009\nignored-second-line"));
			component.handleInput("\r");
			await component.flush();
			// Stored: the runtime now knows the key, and it displays masked as ••••0009.
			ctl.runtimes.get("fireworks").keys.push(keyState("key-5", "solo=sk-single-0009"));
			live.refresh(createCtx());
			const stored = liveFrame(live);
			check(
				"the single-key card shows the typed key while adding, stores it whole, and masks it once stored",
				typingShown &&
					cancelled &&
					empty &&
					JSON.stringify(ctl.calls.addKeysBulk) ===
						JSON.stringify([["fireworks", [{ name: "key-5", value: "solo=sk-single-0009" }]]]) &&
					live.view.status?.tone === "success" &&
					stored.includes("••••0009") &&
					!stored.includes("solo=sk-single-0009"),
				`typingShown=${typingShown} cancelled=${cancelled} empty=${empty} ${JSON.stringify(ctl.calls.addKeysBulk)} | ${live.view.status?.text}`,
			);
		}

		{
			const ctl = createController();
			const { session: live, component, intents } = opened(ctl);
			component.handleInput("b");
			component.handleInput("\r");
			component.handleInput("\u001b[200~sk-split-00");
			const midPaste = bufferOf(live) === "" && live.view.dialog?.kind === "bulk-paste";
			component.handleInput("01\r\nteam-b=sk-split-0002");
			component.handleInput("\u001b[201~");
			typed(component, "é");
			component.handleInput("\u007f");
			const buffer = bufferOf(live);
			component.handleInput("\u0013");
			await component.flush();
			component.handleInput("n");
			component.handleInput("\u0003");
			check(
				"a paste split across inputs imports whole, edits by code point, and Ctrl+C still closes",
				midPaste &&
					buffer === "sk-split-0001\nteam-b=sk-split-0002" &&
					JSON.stringify(ctl.calls.addKeysBulk) ===
						JSON.stringify([["fireworks", [{ name: "key-5", value: "sk-split-0001" }, { name: "team-b", value: "sk-split-0002" }]]]) &&
					live.view.dialog?.kind === "single-key" &&
					intents.at(-1) === undefined,
				`${JSON.stringify(buffer)} | ${JSON.stringify(ctl.calls.addKeysBulk)} | ${JSON.stringify(intents.at(-1))}`,
			);
		}

		{
			const ctl = createController();
			const { session: live, component } = opened(ctl);
			component.handleInput("d");
			component.handleInput(pasted("y\r"));
			const pasteIgnored = ctl.calls.removeEntry.length === 0 && live.view.dialog?.kind === "confirm-remove";
			component.handleInput("n");
			const declined = ctl.calls.removeEntry.length === 0 && live.view.dialog === undefined && live.view.status?.text === "Nothing removed.";
			component.handleInput("d");
			component.handleInput("\u001b");
			const escaped = ctl.calls.removeEntry.length === 0 && live.view.dialog === undefined;
			component.handleInput("d");
			component.handleInput("\r");
			await component.flush();
			const entered = JSON.stringify(ctl.calls.removeEntry) === JSON.stringify([["fireworks", "key-2"]]);
			component.handleInput("d");
			component.handleInput("y");
			await component.flush();
			check(
				"confirmation takes Enter and y, cancels on Esc and n, and ignores pasted text",
				pasteIgnored && declined && escaped && entered && ctl.calls.removeEntry.length === 2 && live.view.status?.tone === "success",
				JSON.stringify(ctl.calls.removeEntry),
			);
		}
	}

	// ------------------------------------------------------------------------
	// 12. Breathing room: padded cards on tall terminals, compact on short ones
	// ------------------------------------------------------------------------
	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const detail = { tab: "pools", poolsMode: "detail", detailProvider: "fireworks" };
		const shapes = [
			{ tab: "pools", poolsMode: "list" },
			detail,
			{ tab: "triggers" },
			{ tab: "settings" },
			{ ...detail, dialog: { kind: "import-mode", provider: "fireworks", creating: true, selected: 0 } },
			{ ...detail, dialog: { kind: "bulk-paste", provider: "fireworks", buffer: "" } },
			{ ...detail, dialog: { kind: "import-file", provider: "fireworks", buffer: "" } },
			{ ...detail, dialog: { kind: "single-key", provider: "fireworks", buffer: "" } },
			{ ...detail, dialog: { kind: "confirm-remove", provider: "fireworks", entry: "key-3" } },
		];
		const padding = (view, width, height) => {
			const pad = width >= 76 ? 2 : 1;
			const inner = (line) => sliceByColumn(stripTerminalSequences(line), 1 + pad, 1, true);
			const blank = (line) => line !== undefined && /^[\s│]*$/.test(stripTerminalSequences(line));
			const lines = renderTui(session.snapshot, { ...session.view, ...view }, { width, height, theme: plainTheme });
			let cards = 0;
			let padded = 0;
			for (const [index, line] of lines.entries()) {
				if (inner(line) === "╭") {
					cards += 1;
					if (blank(lines[index + 1])) padded += 1;
				}
				if (inner(line) === "╰" && blank(lines[index - 1])) padded += 1;
			}
			return { cards, padded, lines: lines.length, height };
		};
		let tallProblems = 0;
		let shortProblems = 0;
		let overflow = 0;
		let paddedCards = 0;
		for (const shape of shapes) {
			for (const width of [60, 80, 84, 88, 100]) {
				const tall = padding(shape, width, 40);
				const medium = padding(shape, width, 23);
				const short = padding(shape, width, 12);
				paddedCards += tall.cards;
				if (tall.cards === 0 || tall.padded !== tall.cards * 2) tallProblems += 1;
				if (medium.padded !== 0 || short.padded !== 0) shortProblems += 1;
				for (const fit of [tall, medium, short]) if (fit.lines > fit.height) overflow += 1;
			}
		}
		check(
			"tall terminals pad every card above and below its content",
			tallProblems === 0 && paddedCards >= shapes.length,
			`${tallProblems} unpadded frames`,
		);
		check(
			"short terminals (12 and 23 rows) drop the padding and never overflow",
			shortProblems === 0 && overflow === 0,
			`${shortProblems} padded frames, ${overflow} overflowing frames`,
		);

	{
		// L3: the raw card keeps every line whole — padding and internal '=' included.
		const padded = "QUJDREVGR0hJSktMTU5PUA==";
		const internal = "ab=cd=ef=ghijklmnop";
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("\r"); // open the fireworks pool
		component.handleInput("b"); // bulk add → import-mode card
		component.handleInput("\u001b[B"); // Import from .txt file
		component.handleInput("\u001b[B"); // Raw keys
		component.handleInput("\r");
		const rawDialog = session.view.dialog?.kind;
		component.handleInput(pasted(`${padded}\n${internal}\n#not-a-comment\n`));
		const preview = render(session);
		component.handleInput("\u0013"); // Ctrl+S imports
		await component.flush();
		const bulk = local.calls.addKeysBulk.at(-1);
		check(
			"L3: the raw card stores padded and '='-bearing keys whole, under generated names",
			rawDialog === "bulk-raw" &&
				bulk?.[0] === "fireworks" &&
				JSON.stringify(bulk[1].map((entry) => entry.value)) === JSON.stringify([padded, internal, "#not-a-comment"]) &&
				bulk[1].every((entry) => /^key-\d+$/.test(entry.name)) &&
				!leaked(session.view.status?.text ?? ""),
			`${rawDialog} | ${JSON.stringify(bulk)} | ${session.view.status?.text}`,
		);
		check(
			"L3: the raw preview shows a fixed mask for every line and no part of any of them",
			!preview.includes("QUJD") &&
				!preview.includes("ab=") &&
				!preview.includes("not-a") &&
				!preview.includes("#not-a-comment") &&
				!preview.includes("UA==") &&
				!preview.includes("mnop") &&
				preview.includes("••••••••") &&
				!maskShows(preview),
			preview,
		);
	}

	{
		// L3: the single-key card stores what was pasted whole, never splitting a prefix off.
		const padded = "QUJDREVGR0hJSktMTU5PUA==";
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("\r");
		component.handleInput("n");
		component.handleInput(pasted(`${padded}\nignored-second-line`));
		const preview = render(session);
		component.handleInput("\r");
		await component.flush();
		const bulk = local.calls.addKeysBulk.at(-1);
		check(
			"L3: the single-key card stores a padded key whole",
			bulk?.[0] === "fireworks" &&
				bulk[1].length === 1 &&
				bulk[1][0].value === padded &&
				/^key-\d+$/.test(bulk[1][0].name),
			JSON.stringify(bulk),
		);
		check(
			"L3: the single-key card shows the typed padded key visibly and ignores pasted extra lines",
			preview.includes(padded) && !preview.includes("ignored") && !preview.includes("It stays masked."),
			preview,
		);
	}
	}

	{
		// L5: the provider settings page offers only what the pool kind can actually use.
		const session = new KeyGateTuiSession(createController());
		session.refresh(createCtx());
		const rowsFor = (snap, kind) =>
			settingsRows(snap, { ...session.view, settingsProvider: snap.config.providers.findIndex((pool) => pool.kind === kind) });
		const strategies = (rows) => rows.find((row) => row.id === "strategy")?.action;
		const keysRows = rowsFor(session.snapshot, "keys");
		const oauthRows = rowsFor(session.snapshot, "oauth");
		check(
			"L5: Takeover OAuth is offered for a keys pool and not for an accounts pool",
			keysRows.some((row) => row.id === "takeoverOAuth") && !oauthRows.some((row) => row.id === "takeoverOAuth"),
			JSON.stringify({ keys: keysRows.map((row) => row.id), oauth: oauthRows.map((row) => row.id) }),
		);
		check(
			"L5: a keys pool without a quota block offers neither stalest-first nor quota-first",
			JSON.stringify(strategies(keysRows)?.options) === JSON.stringify(["failover", "round-robin", "random"]),
			JSON.stringify(strategies(keysRows)),
		);
		check(
			"L5: an accounts pool with a quota block offers every strategy",
			JSON.stringify(strategies(oauthRows)?.options) === JSON.stringify(["failover", "round-robin", "stalest-first", "random", "quota-first"]),
			JSON.stringify(strategies(oauthRows)),
		);

		const bare = createController();
		bare.config.providers[bare.config.providers.findIndex((pool) => pool.kind === "oauth")].quota = undefined;
		const bareSession = new KeyGateTuiSession(bare);
		bareSession.refresh(createCtx());
		const bareRows = rowsFor(bareSession.snapshot, "oauth");
		check(
			"L5: an accounts pool without a quota block offers stalest-first but not quota-first",
			JSON.stringify(strategies(bareRows)?.options) === JSON.stringify(["failover", "round-robin", "stalest-first", "random"]),
			JSON.stringify(strategies(bareRows)),
		);
	}

	// ------------------------------------------------------------------------
	// useStoredLoginFirst: the Pools row and the detail view name the source
	// ------------------------------------------------------------------------
	{
		const LOGIN_KEY = "opaque-login-key-9f3a";
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const ctx = createCtx();
		session.refresh(ctx);
		const fireworks = session.snapshot.pools.find((item) => item.providerId === "fireworks");
		const openai = { ...session.snapshot.pools.find((item) => item.providerId === "openai"), activeSource: "pool" };
		const onLogin = { ...fireworks, activeName: "/login", activeSource: "login", activeMasked: "••••9f3a", liveCount: 5 };
		const onPool = { ...fireworks, activeName: "key-2", activeSource: "pool", activeMasked: "••••2222" };
		const frameOf = (pools, width) => renderTui({ ...session.snapshot, pools }, session.view, { width, height: 40, theme: plainTheme });

		check(
			"login: the Pools row shows the /login source with its masked key",
			text(frameOf([onLogin, openai], 100)).includes("● auth.json ••••9f3a") && !text(frameOf([onLogin, openai], 100)).includes(LOGIN_KEY),
			text(frameOf([onLogin, openai], 100)),
		);
		check(
			"login: another pool key in effect reads as a pool source with its masked key",
			text(frameOf([onPool, openai], 100)).includes("● pool: key-2 ••••2222"),
			text(frameOf([onPool, openai], 100)),
		);
		check(
			"login: an OAuth account row names the pool as its source",
			text(frameOf([onLogin, openai], 100)).includes("● pool: alice@example.com"),
			text(frameOf([onLogin, openai], 100)),
		);

		let overflow = 0;
		let cutMask = false;
		for (const width of [36, 44, 52, 60, 72, 84, 100]) {
			for (const line of frameOf([onLogin, onPool, openai], width)) {
				overflow = Math.max(overflow, visibleWidth(line) - width);
				if (/••••(?!2222|9f3a)/.test(line)) cutMask = true;
			}
		}
		check(
			"login: the row fits every width (36..100) and never shows a half-cut masked key",
			overflow <= 0 && !cutMask,
			`overflow ${overflow}`,
		);

		// Detail view: pi's /login key is the first, read-only row.
		const runtime = local.runtimes.get("fireworks");
		runtime.storedLogin = keyState("__stored_login__", LOGIN_KEY, { lastStatus: "untried" });
		runtime.installed = { name: "__stored_login__", fingerprint: "f", owned: false };
		runtime.currentIndex = -1;
		runtime.pinned = false;
		session.refresh(ctx);
		const views = buildEntryViews(session.snapshot, "fireworks", session.snapshot.now);
		check(
			"login: the detail view lists /login (auth.json) first, read-only, active and masked",
			views.length === 5 &&
				views[0]?.name === "auth.json" &&
				views[0]?.masked === "••••9f3a" &&
				views[0]?.readOnly === true &&
				views[0]?.active === true &&
				views[0]?.state === "live" &&
				!JSON.stringify(views).includes(LOGIN_KEY),
			JSON.stringify(views),
		);

		runtime.currentIndex = 1;
		runtime.pinned = true;
		session.refresh(ctx);
		const anchored = buildEntryViews(session.snapshot, "fireworks", session.snapshot.now);
		check(
			"login: while /login is in effect no pool key is marked active or pinned",
			anchored[0]?.active === true &&
				anchored.filter((view) => view.active).length === 1 &&
				anchored.slice(1).every((view) => view.active === false && view.pinned === false),
			JSON.stringify(anchored.map((view) => [view.name, view.active, view.pinned])),
		);
		runtime.currentIndex = -1;
		runtime.pinned = false;
		runtime.storedLogin.overloadedUntil = session.snapshot.now + 60_000;
		session.refresh(ctx);
		const cooling = buildEntryViews(session.snapshot, "fireworks", session.snapshot.now)[0];
		check(
			"login: a cooling /login row does not promise a re-enable key that would do nothing",
			cooling?.state === "cooldown" && cooling.hint === "Primary source" && !String(cooling.hint).includes("[r]"),
			JSON.stringify({ state: cooling?.state, hint: cooling?.hint }),
		);
		runtime.storedLogin.overloadedUntil = 0;
		session.refresh(ctx);
		session.view.poolsMode = "detail";
		session.view.detailProvider = "fireworks";
		session.view.detailSelected = 0;
		const detail = render(session);
		check(
			"login: the /login row reads active with consistent casing, its hint, and no raw key",
			detail.includes("auth.json") &&
				detail.includes("••••9f3a") &&
				detail.includes("● active") &&
				!detail.includes("● ACTIVE") &&
				detail.includes("Primary source") &&
				!detail.includes("Used first · auth.json") &&
				!detail.includes(LOGIN_KEY),
			detail,
		);

		const mounted = new KeyGateTuiSession(local);
		const { component } = mount(mounted, ctx);
		component.handleInput("\r"); // open the fireworks pool
		component.handleInput("\r"); // Enter on the /login row
		await component.flush();
		const afterPin = mounted.view.status?.text ?? "";
		component.handleInput("d"); // Remove on the /login row
		await component.flush();
		const afterRemove = mounted.view.status?.text ?? "";
		check(
			"login: the /login row cannot be pinned or removed",
			local.calls.pinEntry.length === 0 &&
				local.calls.removeEntry.length === 0 &&
				mounted.view.dialog === undefined &&
				/cannot be pinned/.test(afterPin) &&
				/cannot be removed/.test(afterRemove),
			JSON.stringify({ afterPin, afterRemove, pin: local.calls.pinEntry, remove: local.calls.removeEntry }),
		);

		for (const reason of ["412 account suspended", "402 credits depleted"]) {
			runtime.storedLogin.exhausted = { at: session.snapshot.now - 1_000, reason, status: parseInt(reason, 10), pool: "login" };
			mounted.refresh(ctx);
			const benched = render(mounted, 140);
			check(
				`login: exhausted shows ${reason} consistently with no inline [r] re-enable and footer offers Re-enable`,
				benched.includes(`× exhausted · ${reason}`) &&
					!benched.includes("EXHAUSTED") &&
					!benched.includes("[r] re-enable") &&
					!benched.includes("Benched") &&
					benched.includes("[r] Re-enable"),
				benched,
			);
		}
		component.handleInput("r");
		await component.flush();
		check(
			"login: r on the benched /login row re-enables that entry",
			JSON.stringify(local.calls.enableExhausted) === JSON.stringify([["fireworks", "auth.json"]]),
			JSON.stringify(local.calls.enableExhausted),
		);

		// Settings: one global toggle (ON by default) and a keys-pool-only override.
		const rows = settingsRows(mounted.snapshot, { ...mounted.view, tab: "settings", settingsProvider: 0 });
		const globalRow = rows.find((row) => row.section === "global" && row.id === "useStoredLoginFirst");
		const poolRow = rows.find((row) => row.section === "provider" && row.id === "useStoredLoginFirst");
		const oauthRows = settingsRows(mounted.snapshot, { ...mounted.view, tab: "settings", settingsProvider: 1 });
		check(
			"login: Settings offers Use /login first globally (ON by default) and per keys pool only",
			globalRow?.label === "Prioritize auth.json" &&
				globalRow.hint === "Use auth.json before pool" &&
				globalRow.value === "ON" &&
				poolRow?.label === "Prioritize auth.json" &&
				poolRow.value === "Inherit (ON)" &&
				!oauthRows.some((row) => row.section === "provider" && row.id === "useStoredLoginFirst"),
			JSON.stringify({ globalRow, poolRow, oauth: oauthRows.map((row) => `${row.section}.${row.id}`) }),
		);

		const settingsController = createController();
		const settingsSession = new KeyGateTuiSession(settingsController);
		const { component: settingsComponent } = mount(settingsSession, createCtx());
		settingsComponent.handleInput("\t");
		settingsComponent.handleInput("\t");
		for (let i = 0; i < 5; i += 1) settingsComponent.handleInput("\u001b[B");
		settingsComponent.handleInput("\r");
		await settingsComponent.flush();
		check(
			"login: Enter on the global toggle turns it off",
			JSON.stringify(settingsController.calls.setGlobalSetting) === JSON.stringify([{ useStoredLoginFirst: false }]),
			JSON.stringify(settingsController.calls.setGlobalSetting),
		);
		for (let i = 0; i < 7; i += 1) settingsComponent.handleInput("\u001b[B");
		for (let i = 0; i < 3; i += 1) {
			settingsComponent.handleInput("\r");
			await settingsComponent.flush();
		}
		check(
			"login: Enter on a keys-pool override cycles inherit → ON → OFF → inherit",
			JSON.stringify(settingsController.calls.setProviderSetting) ===
				JSON.stringify([
					["fireworks", { useStoredLoginFirst: true }],
					["fireworks", { useStoredLoginFirst: false }],
					["fireworks", { useStoredLoginFirst: undefined }],
				]),
			JSON.stringify(settingsController.calls.setProviderSetting),
		);
	}
	// ------------------------------------------------------------------------
	// showFullKeys: OFF by default; ON reveals full API keys only in local TUI
	// ------------------------------------------------------------------------
	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const rowOf = (snap) =>
			settingsRows(snap, { ...session.view, tab: "settings", settingsProvider: 0 }).find(
				(candidate) => candidate.section === "global" && candidate.id === "showFullKeys",
			);
		const offRow = rowOf(session.snapshot);
		check(
			"showFullKeys: Settings exposes a global Show full keys toggle, OFF by default",
			offRow?.label === "Show full keys" &&
				offRow.hint === "Display unmasked in TUI" &&
				offRow.value === "OFF" &&
				offRow.tone === "muted" &&
				offRow.action.type === "toggle-global-show-full-keys",
			JSON.stringify(offRow),
		);
		const maskedViews = buildEntryViews(session.snapshot, "fireworks", NOW);
		check(
			"showFullKeys false: Provider Detail masks every key",
			maskedViews.length === 4 &&
				maskedViews[0]?.masked === "••••1111" &&
				maskedViews[1]?.masked === "••••2222" &&
				!leaked(JSON.stringify(maskedViews)),
			JSON.stringify(maskedViews),
		);

		// Toggle it on through the Settings card: the controller persists and the snapshot applies live.
		const settingsController = createController();
		const settingsSession = new KeyGateTuiSession(settingsController);
		const { component } = mount(settingsSession, createCtx());
		component.handleInput("\t");
		component.handleInput("\t");
		const globalRows = settingsRows(settingsSession.snapshot, {
			...settingsSession.view,
			tab: "settings",
			settingsProvider: 0,
		}).filter((candidate) => candidate.section === "global");
		const targetIndex = globalRows.findIndex((candidate) => candidate.id === "showFullKeys");
		for (let i = 0; i < targetIndex; i += 1) component.handleInput("\u001b[B");
		component.handleInput("\r");
		await component.flush();
		const onRow = settingsRows(settingsSession.snapshot, {
			...settingsSession.view,
			tab: "settings",
			settingsProvider: 0,
		}).find((candidate) => candidate.section === "global" && candidate.id === "showFullKeys");
		check(
			"showFullKeys: Enter calls setGlobalSetting and flips the row live to ON",
			JSON.stringify(settingsController.calls.setGlobalSetting) === JSON.stringify([{ showFullKeys: true }]) &&
				settingsController.getConfig().showFullKeys === true &&
				onRow?.value === "ON" &&
				onRow.tone === "success",
			JSON.stringify({ calls: settingsController.calls.setGlobalSetting, onRow, config: settingsController.getConfig() }),
		);

		const fullViews = buildEntryViews(settingsSession.snapshot, "fireworks", NOW);
		check(
			"showFullKeys true: Provider Detail shows full API keys while OAuth tokens stay hidden",
			fullViews.length === 4 &&
				fullViews.some((view) => view.masked === KEY_ONE) &&
				fullViews.some((view) => view.masked === KEY_TWO) &&
				!JSON.stringify(fullViews).includes(ACCESS_TOKEN) &&
				!JSON.stringify(fullViews).includes(REFRESH_TOKEN),
			JSON.stringify(fullViews),
		);

		const poolsFrame = text(
			renderTui(
				settingsSession.snapshot,
				{ ...settingsSession.view, tab: "pools", poolsMode: "list" },
				{ width: 100, height: 40, theme: plainTheme },
			),
		);
		check(
			"showFullKeys true: the Pools row shows the full active key",
			poolsFrame.includes(`● pool: key-2 ${KEY_TWO}`) && !poolsFrame.includes("••••2222"),
			poolsFrame,
		);

		const detailFrame = text(
			renderTui(
				settingsSession.snapshot,
				{ ...settingsSession.view, tab: "pools", poolsMode: "detail", detailProvider: "fireworks" },
				{ width: 100, height: 40, theme: plainTheme },
			),
		);
		check(
			"showFullKeys true: Provider Detail renders the full key values",
			detailFrame.includes(KEY_ONE) &&
				detailFrame.includes(KEY_TWO) &&
				detailFrame.includes(KEY_THREE) &&
				detailFrame.includes(KEY_FOUR) &&
				!detailFrame.includes("••••"),
			detailFrame,
		);

		const oauthFrame = text(
			renderTui(
				settingsSession.snapshot,
				{ ...settingsSession.view, tab: "pools", poolsMode: "detail", detailProvider: "openai" },
				{ width: 100, height: 40, theme: plainTheme },
			),
		);
		check(
			"showFullKeys true: OAuth accounts still expose no access or refresh token",
			oauthFrame.includes("alice@example.com") &&
				!oauthFrame.includes(ACCESS_TOKEN) &&
				!oauthFrame.includes(REFRESH_TOKEN),
			oauthFrame,
		);

		// Single-key add input shows the typed key while adding (status/notifications remain secret-free).
		const inputController = createController();
		inputController.config.showFullKeys = true;
		const inputSession = new KeyGateTuiSession(inputController);
		const { component: inputComponent } = mount(inputSession, createCtx());
		inputComponent.handleInput("\r"); // open the selected pool (fireworks)
		inputComponent.handleInput("n"); // single-key card
		const TYPED_SECRET = "sk-typing-secret-9999";
		typed(inputComponent, TYPED_SECRET);
		const typingFrame = text(inputComponent.render(100));
		check(
			"single-key add input shows the typed key visibly without verbose mask copy",
			typingFrame.includes(TYPED_SECRET) && !typingFrame.includes("It stays masked.") && !typingFrame.includes(EDITING_MASK),
			typingFrame,
		);
	}

	// ------------------------------------------------------------------------
	// M2–M8, L1–L3: usability — the credential in effect, the selected provider, primary actions
	// ------------------------------------------------------------------------

	{
		// M2: nothing in effect, only a last selection: no surface may call it active.
		const local = createController();
		local.runtimes.get("fireworks").installed = undefined;
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const stale = { ...session.snapshot.pools.find((item) => item.providerId === "fireworks"), activeName: "key-2", activeSource: undefined, activeMasked: undefined };
		const frame = (view, pools = session.snapshot.pools) =>
			text(renderTui({ ...session.snapshot, pools }, { ...session.view, ...view }, { width: 100, height: 40, theme: plainTheme }));
		const list = frame({}, [stale, ...session.snapshot.pools.filter((item) => item.providerId !== "fireworks")]);
		check(
			"M2: a last selection alone never reads as an active source",
			!list.includes("● key-2") && !list.includes("● pool: key-2") && list.includes("—"),
			list,
		);
		const views = buildEntryViews(session.snapshot, "fireworks", session.snapshot.now);
		const detail = frame({ poolsMode: "detail", detailProvider: "fireworks" });
		check(
			"M2: with nothing installed no detail row is marked active or pinned",
			views.every((view) => view.active === false && view.pinned === false) && !detail.includes("● active"),
			`${JSON.stringify(views.map((view) => [view.name, view.active, view.pinned]))}\n${detail}`,
		);
	}

	{
		// M3: two identically configured providers — only the selected-provider note tells them apart.
		const local = createController();
		local.config.providers.push({ name: "openai-codex", kind: "keys", keys: [{ name: "key-1", value: KEY_ONE }] });
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const settingsFrame = (provider, width, height) =>
			text(
				renderTui(
					session.snapshot,
					{ ...session.view, tab: "settings", settingsProvider: provider, settingsSelected: 8 },
					{ width, height, theme: plainTheme },
				),
			);
		for (const [width, height] of [
			[44, 24],
			[80, 12],
			[36, 24],
		]) {
			const fireworks = settingsFrame(0, width, height);
			const codex = settingsFrame(2, width, height);
			check(
				`M3: the selected provider stays visible in the narrow settings view (${width}×${height})`,
				fireworks.includes("fireworks") && codex.includes("openai-codex") && fireworks !== codex,
				`${fireworks}\n=====\n${codex}`,
			);
		}
	}

	{
		// M4: a pool literally named `global` must not receive the global defaults' writes.
		const local = createController();
		local.config.providers.push({ name: "global", kind: "keys", keys: [{ name: "key-1", value: KEY_ONE }] });
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("\u001b[Z");
		component.handleInput("\u001b[Z"); // triggers tab
		component.handleInput("\u001b[C"); // provider: the pool named global
		for (let i = 0; i < 4; i += 1) component.handleInput("\u001b[B"); // first per-provider row
		const before = JSON.stringify(local.config.triggers);
		component.handleInput("\r");
		await component.flush();
		check(
			"M4: Enter on a pool named global never changes the global defaults",
			local.calls.setTrigger.length === 0 && JSON.stringify(local.config.triggers) === before && /global/.test(session.view.status?.text ?? ""),
			`${JSON.stringify(local.calls.setTrigger)} | ${session.view.status?.text}`,
		);
	}

	{
		// S3: a pool named `Global` is as unreachable through the Triggers tab as one named `global`.
		const local = createController();
		local.config.providers.push({ name: "Global", kind: "keys", keys: [{ name: "key-1", value: KEY_ONE }] });
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("\u001b[Z");
		component.handleInput("\u001b[Z"); // triggers tab
		component.handleInput("\u001b[C"); // provider: the pool named Global
		for (let i = 0; i < 4; i += 1) component.handleInput("\u001b[B"); // first per-provider row
		const row = triggerRows(session.snapshot, session.view)[session.view.triggersSelected];
		const before = JSON.stringify(local.config.triggers);
		component.handleInput("\r");
		await component.flush();
		check(
			"S3: Enter on a pool named Global never writes a trigger",
			row?.scope === "provider" &&
				row.provider === "Global" &&
				local.calls.setTrigger.length === 0 &&
				JSON.stringify(local.config.triggers) === before &&
				/global/i.test(session.view.status?.text ?? ""),
			`${JSON.stringify(row)} | ${JSON.stringify(local.calls.setTrigger)} | ${session.view.status?.text}`,
		);
	}

	{
		// M5: importing into the mixed-case pool `Fireworks` lands on the provider pi resolved.
		const base = createController();
		base.config.providers[0].name = "Fireworks";
		const runtime = base.runtimes.get("fireworks");
		runtime.storedLogin = keyState("__stored_login__", "opaque-login-key");
		const local = {
			...base,
			findPool: (_ctx, provider) => {
				const pool = base.config.providers.find((candidate) => candidate.name === provider);
				return pool ? { providerId: pool.name.toLowerCase(), pool } : undefined;
			},
		};
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		const frame = () => text(renderTui(session.snapshot, session.view, { width: 100, height: 40, theme: plainTheme }));
		component.handleInput("\r"); // open the pool
		component.handleInput("b");
		component.handleInput("\r"); // paste
		component.handleInput(pasted("sk-imported-0007"));
		component.handleInput("\u0013");
		await component.flush();
		const after = frame();
		check(
			"M5: after an import the detail view opens the canonical provider id",
			session.view.detailProvider === "fireworks" && after.includes("auth.json") && after.includes("● active"),
			`${session.view.detailProvider}\n${after}`,
		);
	}

	{
		// M6: a host with fewer than 12 rows gets a frame that fits it.
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx(), 8);
		const lines = component.render(80);
		const text8 = text(lines);
		check(
			"M6: an 8-row host gets at most 7 rows, with the tabs and the pool summary still on screen",
			lines.length <= 7 && lines.length >= 5 && text8.includes("keygate") && text8.includes("pool") && lines.every((line) => visibleWidth(line) === 80),
			`${lines.length} rows\n${text8}`,
		);
	}

	{
		// M7: the bulk-paste legend keeps its primary action and its escape hatch at narrow widths.
		const local = createController();
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const paste = (width) =>
			text(
				renderTui(
					session.snapshot,
					{ ...session.view, poolsMode: "detail", detailProvider: "fireworks", dialog: { kind: "bulk-paste", provider: "fireworks", buffer: "" } },
					{ width, height: 24, theme: plainTheme },
				),
			);
		for (const width of [36, 33]) {
			const frame = paste(width);
			check(
				`M7: the paste legend keeps [Ctrl+S] Import and [Esc] Cancel at ${width} columns`,
				frame.includes("[Ctrl+S] Import") && frame.includes("[Esc] Cancel"),
				frame,
			);
		}
		const tiny = paste(28);
		check("M7: below that the primary action is still the chip that stays", tiny.includes("[Ctrl+S] Import"), tiny);
	}

	{
		// M8: a pool key literally named `login` is not pi's /login key.
		const local = createController();
		const runtime = local.runtimes.get("fireworks");
		runtime.storedLogin = keyState("__stored_login__", "opaque-login-key");
		runtime.keys.push(
			keyState("login", KEY_TWO, { lastStatus: "exhausted", exhausted: { at: NOW - 1_000, reason: "402 credits depleted", status: 402 } }),
		);
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("\r");
		const entries = buildEntryViews(session.snapshot, "fireworks", session.snapshot.now);
		const row = entries.findIndex((entry) => entry.name === "login");
		while (session.view.detailSelected !== row) component.handleInput("\u001b[B");
		const frame = text(renderTui(session.snapshot, session.view, { width: 100, height: 40, theme: plainTheme }));
		component.handleInput("r");
		await component.flush();
		check(
			"M8: r on a pool key named like pi's /login never re-enables pi's login key",
			row >= 0 &&
				frame.includes("Shares reserved auth.json name") &&
				local.calls.enableExhausted.length === 0 &&
				/reserved auth\.json name/.test(session.view.status?.text ?? ""),
			`${JSON.stringify(local.calls.enableExhausted)} | ${session.view.status?.text}\n${frame}`,
		);
	}

	{
		// L1: clearing an OFF override under an ON default reports what the default is.
		const local = createController();
		local.config.triggers = { quota: true, rateLimit: false, authError: true, refreshFailed: true };
		local.config.providers[0].triggers = { quota: false };
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("\u001b[Z");
		component.handleInput("\u001b[Z");
		for (let i = 0; i < 4; i += 1) component.handleInput("\u001b[B");
		component.handleInput("\r");
		await component.flush();
		check(
			"L1: clearing an OFF override under an ON default reports Inherit (ON)",
			session.view.status?.text === "fireworks · Credit / quota exhausted → Inherit (ON)" &&
				JSON.stringify(local.calls.setTrigger.at(-1)) === JSON.stringify(["fireworks", "quota", undefined]),
			`${session.view.status?.text} | ${JSON.stringify(local.calls.setTrigger.at(-1))}`,
		);
	}

	{
		// L2: the settings editor covers every value the config accepts, and shows them exactly.
		const local = createController();
		local.config.maxRetries = 25;
		local.config.cooldownMs = 1_500;
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const rows = settingsRows(session.snapshot, { ...session.view, tab: "settings", settingsProvider: 0 });
		const retries = rows.find((row) => row.id === "maxRetries");
		const cooldown = rows.find((row) => row.id === "cooldownMs");
		check(
			"L2: valid configuration values are shown exactly, not rounded",
			retries?.value === "25" && cooldown?.value === "1.5 s",
			JSON.stringify([retries, cooldown]),
		);
		check(
			"L2: the editor accepts every value the config accepts",
			parseSettingNumber("0", cooldown.action) === 0 &&
				parseSettingNumber("25", retries.action) === 25 &&
				parseSettingNumber("9007199254740", cooldown.action) === 9_007_199_254_740_000 &&
				parseSettingNumber("9007199254741", cooldown.action) === undefined &&
				parseSettingNumber("9007199254740992", retries.action) === undefined,
			JSON.stringify([cooldown.action, retries.action]),
		);
		const { component } = mount(new KeyGateTuiSession(local), createCtx());
		component.handleInput("\u001b[Z");
		component.handleInput("\u001b[B"); // cooldown
		component.handleInput("\r");
		component.handleInput("0");
		component.handleInput("\r");
		await component.flush();
		check(
			"L2: a zero-second cooldown saves as 0 ms",
			JSON.stringify(local.calls.setGlobalSetting.at(-1)) === JSON.stringify({ cooldownMs: 0 }),
			JSON.stringify(local.calls.setGlobalSetting),
		);
		local.config.providers[1].strategy = "quota-first";
		const quotaFirst = settingsRows(session.snapshot, { ...session.view, tab: "settings", settingsProvider: 1 }).find(
			(row) => row.id === "strategy",
		);
		check(
			"the quota-first hint states the real order and warns about prompt caches",
			quotaFirst?.hint === "Quota; resets prompt cache",
			JSON.stringify(quotaFirst),
		);
	}

	{
		// S6: every hint states what the runtime does.
		const local = createController();
		local.config.providers[1].strategy = "stalest-first"; // accounts pool
		local.config.notifications = "silent";
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const rowsFor = (pool) => settingsRows(session.snapshot, { ...session.view, tab: "settings", settingsProvider: pool });
		const hintFor = (pool, id) => rowsFor(pool).find((row) => row.id === id)?.hint;
		check(
			"S6: stalest-first names the earliest OAuth token expiry and warns about prompt caches",
			hintFor(1, "strategy") === "Expiry; resets prompt cache",
			hintFor(1, "strategy"),
		);
		check(
			"S6: silent notifications still show exhaustion errors, so the hint is not `None`",
			hintFor(0, "notifications") === "Exhaustion only",
			hintFor(0, "notifications"),
		);

		local.config.providers[1].strategy = "round-robin";
		session.refresh(createCtx());
		check(
			"S6: round-robin names the turn boundary it advances at and warns about prompt caches",
			hintFor(1, "strategy") === "Cycles; resets prompt cache",
			hintFor(1, "strategy"),
		);
		const roundRobinFrame = text(
			renderTui(
				session.snapshot,
				{ ...session.view, tab: "settings", settingsProvider: 1, settingsSelected: rowsFor(1).findIndex((row) => row.id === "strategy") },
				{ width: 100, height: 40, theme: plainTheme },
			),
		);
		check(
			"S6: the longest new hint fits the description column untruncated at 100 columns",
			roundRobinFrame.includes("Cycles; resets prompt cache"),
			roundRobinFrame,
		);
	}

	{
		// L3: a provider with a credential but no pool is not necessarily a /login.
		const local = createController();
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const list = text(renderTui(session.snapshot, session.view, { width: 100, height: 40, theme: plainTheme }));
		check(
			"L3: providers without a pool are grouped as having a credential, not as /login, with summary on the card rail and no Tab hints",
			list.includes("Configured · no pool yet") &&
				list.includes("4 idle · 1 exhausted") &&
				list.includes("3 idle · 1 exhausted") &&
				!list.includes("2 pools ·") &&
				!list.includes("ok ·") &&
				!list.includes("rate limited") &&
				!list.includes("cooldown") &&
				list.includes("╭─ Pools") &&
				!list.includes("ready") &&
				!list.includes("3 live") &&
				!list.includes("[Tab]") &&
				!list.includes("[Shift+Tab]") &&
				!list.includes("Logged in · no pool yet"),
			list,
		);
	}

	{
		// H4: the Active column keeps ••••last4 at 80–88 columns; full keys wrap instead of disappearing.
		const local = createController();
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const poolsOf = (width, snap = session.snapshot) =>
			text(renderTui(snap, { ...session.view, tab: "pools", poolsMode: "list" }, { width, height: 40, theme: plainTheme }));
		const activeMissing = [];
		for (const width of [80, 84, 88]) {
			if (!poolsOf(width).includes("● pool: key-2 ••••2222")) activeMissing.push(width);
		}
		check(
			"H4: the Pools Active column keeps ● source ••••last4 at 80–88 columns",
			activeMissing.length === 0,
			`missing at ${JSON.stringify(activeMissing)}`,
		);
		const loginPools = session.snapshot.pools.map((item) =>
			item.providerId === "fireworks"
				? { ...item, activeName: "/login", activeSource: "login", activeMasked: "••••9f3a" }
				: item,
		);
		const loginSnap = { ...session.snapshot, pools: loginPools };
		const loginMissing = [];
		for (const width of [80, 84, 88]) {
			if (!poolsOf(width, loginSnap).includes("● auth.json ••••9f3a")) loginMissing.push(width);
		}
		check(
			"H4: auth.json's masked key stays visible at 80–88 columns",
			loginMissing.length === 0,
			`missing at ${JSON.stringify(loginMissing)}`,
		);

		const LONG_KEY = `K${"0123456789".repeat(10)}Z`; // 102 chars
		const full = createController();
		full.config.showFullKeys = true;
		full.config.providers.find((pool) => pool.name === "fireworks").keys[1].value = LONG_KEY;
		full.runtimes.get("fireworks").keys[1].value = LONG_KEY;
		const fullSession = new KeyGateTuiSession(full);
		fullSession.refresh(createCtx());
		const pureKeyChunks = (frame) =>
			frame
				.split("\n")
				.map((line) => stripTerminalSequences(line).replace(/^[│╭╮╰╯─\s]+|[│╭╮╰╯─\s]+$/g, ""))
				.filter((part) => part.length >= 2 && /^[A-Za-z0-9]+$/.test(part) && LONG_KEY.includes(part))
				.join("");

		let poolsFullOk = true;
		let poolsDetail = "";
		for (const width of [80, 84, 88, 100]) {
			const frame = text(
				renderTui(fullSession.snapshot, { ...fullSession.view, tab: "pools", poolsMode: "list" }, { width, height: 40, theme: plainTheme }),
			);
			if (!frame.includes("● pool: key-2") || frame.includes("••••2222") || pureKeyChunks(frame) !== LONG_KEY) {
				poolsFullOk = false;
				poolsDetail += `\n--- ${width} ---\n${frame}`;
			}
		}
		check("H4: showFullKeys wraps the full active key in the Pools row at 80–100 columns", poolsFullOk, poolsDetail);

		let detailOk = true;
		let detailShot = "";
		for (const width of [80, 84, 88, 100]) {
			const frame = text(
				renderTui(
					fullSession.snapshot,
					{ ...fullSession.view, tab: "pools", poolsMode: "detail", detailProvider: "fireworks" },
					{ width, height: 40, theme: plainTheme },
				),
			);
			const chunks = pureKeyChunks(frame);
			let prefix = 0;
			for (let length = LONG_KEY.length; length >= 4; length -= 1) {
				if (frame.includes(LONG_KEY.slice(0, length))) {
					prefix = length;
					break;
				}
			}
			if (prefix < 16 || LONG_KEY.slice(0, prefix) + chunks !== LONG_KEY || frame.includes("••••")) {
				detailOk = false;
				detailShot += `\n--- ${width} (prefix ${prefix}, chunks ${chunks.length}) ---\n${frame}`;
			}
		}
		check("H4: showFullKeys wraps the full key in Provider Detail at 80–100 columns", detailOk, detailShot);

		const maskedFrame = text(
			renderTui(
				session.snapshot,
				{ ...session.view, tab: "pools", poolsMode: "detail", detailProvider: "fireworks" },
				{ width: 80, height: 40, theme: plainTheme },
			),
		);
		check(
			"H4: showFullKeys OFF still masks keys and never reveals a raw value",
			maskedFrame.includes("••••2222") && !maskedFrame.includes(KEY_TWO) && !leaked(maskedFrame),
			maskedFrame,
		);
	}

	{
		// L1: bulk paste preview prints only short human labels before '='; token-like text is masked.
		const local = createController();
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());
		const buffer = [
			"team-b=sk-live-BBBB2222",
			"QUJDREVGR0hJSktMTU5PUA=abcdefghijklmnop",
			"sk-live-AAAA1111=sk-live-CCCC3333",
			"ABCDEFGHIJKLMNOP=sk-live-DDDD4444",
		].join("\n");
		const frame = text(
			renderTui(
				session.snapshot,
				{ ...session.view, tab: "pools", poolsMode: "detail", detailProvider: "fireworks", dialog: { kind: "bulk-paste", provider: "fireworks", buffer } },
				{ width: 100, height: 40, theme: plainTheme },
			),
		);
		check(
			"L1: bulk paste preview shows a short human label but masks token-like text before '='",
			frame.includes("team-b=••••••••") &&
				frame.includes("••••••••") &&
				!frame.includes("QUJDREVGR0hJSktMTU5PUA") &&
				!frame.includes("abcdefghijklmnop") &&
				!frame.includes("sk-live-AAAA1111") &&
				!frame.includes("ABCDEFGHIJKLMNOP"),
			frame,
		);
	}

	{
		// H2/Perf: rotating strategy hints carry the prompt-cache warning; failover keeps the cache.
		const expected = {
			failover: "Sticky; keeps prompt cache",
			"round-robin": "Cycles; resets prompt cache",
			"stalest-first": "Expiry; resets prompt cache",
			random: "Random; resets prompt cache",
			"quota-first": "Quota; resets prompt cache",
		};
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const hintFor = (strategy) => {
			local.config.providers[1].strategy = strategy;
			session.refresh(createCtx());
			return settingsRows(session.snapshot, { ...session.view, tab: "settings", settingsProvider: 1 }).find(
				(row) => row.id === "strategy",
			)?.hint;
		};
		const wrong = Object.entries(expected).filter(([strategy, hint]) => hintFor(strategy) !== hint);
		check(
			"Perf prompt cache: rotating strategies warn about prompt caches while failover keeps them",
			wrong.length === 0 &&
				["round-robin", "random", "stalest-first", "quota-first"].every((strategy) => hintFor(strategy)?.includes("prompt cache")) &&
				hintFor("failover")?.includes("prompt cache"),
			JSON.stringify(wrong),
		);
	}

	// ------------------------------------------------------------------------
	// v0.2.4 QoL: promptKeyName, rename-entry, reorder (K/J and Shift+Up/Down)
	// ------------------------------------------------------------------------
	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		session.refresh(createCtx());
		const globalRows = settingsRows(session.snapshot, { ...session.view, tab: "settings", settingsProvider: 0 });
		const startupRow = globalRows.find((r) => r.id === "startupNotice");
		const promptRow = globalRows.find((r) => r.id === "promptKeyName");
		check(
			"v024: Settings exposes Startup notice and Prompt for key name toggles, both OFF by default",
			startupRow?.label === "Startup notice" &&
				startupRow.value === "OFF" &&
				promptRow?.label === "Prompt for key name" &&
				promptRow.value === "OFF",
			JSON.stringify({ startupRow, promptRow }),
		);

		// promptKeyName ON -> [n] opens single-key-name first, then single-key carrying label.
		local.config.promptKeyName = true;
		session.refresh(createCtx());
		component.handleInput("\r"); // open fireworks detail
		component.handleInput("n");
		const nameOpen = session.view.dialog?.kind === "single-key-name";
		typed(component, "prod");
		const nameFrame = render(session);
		component.handleInput("\r");
		const keyOpen = session.view.dialog?.kind === "single-key" && session.view.dialog.name === "prod";
		typed(component, "sk-prod-9999");
		const keyFrame = render(session);
		component.handleInput("\r");
		await component.flush();
		check(
			"v024: promptKeyName ON prompts for optional label and shows typed key in single-key dialog",
			nameOpen &&
				nameFrame.includes("Name key for") &&
				keyOpen &&
				keyFrame.includes("Label: prod") &&
				!keyFrame.includes("stays masked") &&
				keyFrame.includes("sk-prod-9999") &&
				JSON.stringify(local.calls.addKeysBulk.at(-1)?.[1]) === JSON.stringify([{ name: "prod", value: "sk-prod-9999" }]),
			JSON.stringify({ nameOpen, keyOpen, added: local.calls.addKeysBulk.at(-1), status: session.view.status }),
		);

		// Rename entry via [e]
		const entriesBefore = buildEntryViews(session.snapshot, "fireworks", session.snapshot.now);
		session.view.detailSelected = entriesBefore.findIndex((e) => e.name === "key-1");
		component.handleInput("e");
		const renameOpen = session.view.dialog?.kind === "rename-entry" && session.view.dialog.entry === "key-1";
		for (let i = 0; i < 5; i += 1) component.handleInput("\x7f"); // backspace "key-1"
		typed(component, "primary");
		component.handleInput("\r");
		await component.flush();
		check(
			"v024: [e] opens rename dialog pre-filled and renames the selected entry",
			renameOpen &&
				JSON.stringify(local.calls.renameEntry) === JSON.stringify([["fireworks", "key-1", "primary"]]) &&
				session.view.status?.text === "Renamed key-1 → primary.",
			JSON.stringify({ renameOpen, calls: local.calls.renameEntry, status: session.view.status }),
		);

		// Pick-and-drop reorder via [m] + arrow keys + Enter/Space (Esc cancels)
		const runtime = local.runtimes.get("fireworks");
		runtime.storedLogin = keyState("__stored_login__", "opaque-v024-login", { lastStatus: "untried" });
		session.refresh(createCtx());
		const withLogin = buildEntryViews(session.snapshot, "fireworks", session.snapshot.now);
		session.view.detailSelected = withLogin.findIndex((e) => e.name === "key-2"); // pool index 1 (detail index 2)
		component.handleInput("m"); // grab key-2
		const grabbedFrame = render(session, 100, 40);
		component.handleInput("\u001b[A"); // Up to pool index 0 (ahead of primary, still after auth.json)
		component.handleInput("\u001b[A"); // Up again clamps at pool index 0 — never crosses auth.json
		const previewFrame = render(session, 100, 40);
		component.handleInput("\r"); // Place
		await component.flush();
		const afterDrop = local.config.providers[0].keys.map((k) => k.name);
		const cursorAfterDrop = session.view.detailSelected;
		// Cancel with Esc leaves order unchanged
		component.handleInput("m");
		component.handleInput("\u001b[B"); // Down preview
		component.handleInput("\u001b"); // Cancel
		await component.flush();
		const afterCancel = local.config.providers[0].keys.map((k) => k.name);
		const cursorAfterCancel = session.view.detailSelected;
		// Place with Space
		component.handleInput("m");
		component.handleInput("\u001b[B"); // Down to pool index 1
		component.handleInput(" "); // Space places
		await component.flush();
		const afterSpace = local.config.providers[0].keys.map((k) => k.name);
		check(
			"v025: pick-and-drop reorder ([m] + ↑↓ + Enter/Space, Esc cancels) keeps auth.json pinned first",
			grabbedFrame.includes("↕") &&
				grabbedFrame.includes("Moving key-2") &&
				grabbedFrame.includes("[Enter] Place") &&
				previewFrame.includes("1/") &&
				afterDrop[0] === "key-2" &&
				afterDrop[1] === "primary" &&
				cursorAfterDrop === 1 &&
				afterCancel[0] === "key-2" &&
				cursorAfterCancel === 1 &&
				afterSpace[0] === "primary" &&
				afterSpace[1] === "key-2" &&
				session.view.detailSelected === 2,
			JSON.stringify({
				hasArrow: grabbedFrame.includes("↕"),
				hasMoving: grabbedFrame.includes("Moving key-2"),
				hasPlace: grabbedFrame.includes("[Enter] Place"),
				hasPreview: previewFrame.includes("1/"),
				afterDrop,
				cursorAfterDrop,
				afterCancel,
				cursorAfterCancel,
				afterSpace,
				detailSelected: session.view.detailSelected,
			}),
		);

		// Insert/shift semantics across a 20-key list: #20 placed at #5 shifts #5 → #6
		{
			const bigCtl = createController();
			const bigKeys = Array.from({ length: 20 }, (_, i) => ({ name: `k-${i + 1}`, value: `sk-big-${String(i + 1).padStart(4, "0")}` }));
			bigCtl.config.providers[0].keys = bigKeys.map((k) => ({ ...k }));
			bigCtl.runtimes.get("fireworks").keys = bigKeys.map((k) => keyState(k.name, k.value));
			const bigSession = new KeyGateTuiSession(bigCtl);
			const { component: bigComp } = mount(bigSession, createCtx());
			bigComp.handleInput("\r"); // open fireworks
			bigSession.view.detailSelected = 19; // k-20 (#20)
			bigComp.handleInput("m");
			for (let i = 0; i < 15; i += 1) bigComp.handleInput("\u001b[A"); // move to index 4 (#5)
			bigComp.handleInput("\r");
			await bigComp.flush();
			const names = bigCtl.config.providers[0].keys.map((k) => k.name);
			const expected = [
				"k-1", "k-2", "k-3", "k-4", "k-20",
				"k-5", "k-6", "k-7", "k-8", "k-9", "k-10", "k-11", "k-12", "k-13", "k-14",
				"k-15", "k-16", "k-17", "k-18", "k-19",
			];
			check(
				"v025: pick-and-drop uses insert/shift semantics (#20 → #5 shifts #5 → #6)",
				JSON.stringify(names) === JSON.stringify(expected) && bigSession.view.detailSelected === 4,
				JSON.stringify({ names, detailSelected: bigSession.view.detailSelected }),
			);
		}

		// auth.json refuses rename and reorder
		session.view.detailSelected = 0;
		component.handleInput("e");
		const renameLoginMsg = session.view.status?.text ?? "";
		component.handleInput("m");
		const reorderLoginMsg = session.view.status?.text ?? "";
		check(
			"v024: auth.json row refuses rename and reorder",
			session.view.dialog === undefined &&
				/cannot be renamed/.test(renameLoginMsg) &&
				/cannot be reordered/.test(reorderLoginMsg),
			JSON.stringify({ renameLoginMsg, reorderLoginMsg }),
		);

		// Detail legend shows Rename and Reorder
		session.view.detailSelected = 1;
		const detailRendered = render(session, 100, 40);
		check(
			"v025: detail legend shows [e] Rename and [m] Reorder",
			detailRendered.includes("[e] Rename") && detailRendered.includes("[m] Reorder"),
			detailRendered,
		);
	}

	// ------------------------------------------------------------------------
	// v025 follow-up: idle label, OAuth auto-refresh, rail summary, rate-limited/cooldown
	// ------------------------------------------------------------------------
	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		session.refresh(createCtx());

		// OAuth expiry: past expires + refresh -> auto-refresh; past expires without refresh -> expired
		const oauthRt = {
			providerId: "openai",
			configName: "openai",
			kind: "oauth",
			pinned: false,
			currentIndex: 0,
			resumeIndex: 0,
			installed: { name: "with-refresh", owned: true },
			keys: [
				keyState("with-refresh", "", {
					credential: { type: "oauth", access: "a1", refresh: "r1", expires: NOW - 60_000 },
				}),
				keyState("empty-refresh", "", {
					credential: { type: "oauth", access: "a2", refresh: "   ", expires: NOW - 60_000 },
				}),
				keyState("future-token", "", {
					credential: { type: "oauth", access: "a3", refresh: "r3", expires: NOW + 3_600_000 },
				}),
			],
		};
		const oauthSnap = { ...session.snapshot, runtimes: new Map([["openai", oauthRt]]) };
		const oauthViews = buildEntryViews(oauthSnap, "openai", NOW);
		check(
			"v025 follow-up: OAuth expiryLabel shows auto-refresh when refresh token exists and expired otherwise",
			oauthViews[0]?.expiry === "auto-refresh" &&
				oauthViews[1]?.expiry === "expired" &&
				oauthViews[2]?.expiry.startsWith("expires in "),
			JSON.stringify(oauthViews.map((v) => [v.name, v.expiry])),
		);
		const oauthDetail = text(
			renderTui(oauthSnap, { ...session.view, poolsMode: "detail", detailProvider: "openai" }, { width: 100, height: 40, theme: plainTheme }),
		);
		check(
			"v025 follow-up: OAuth detail renders auto-refresh, expired, and omits zero cooldown/exhausted counts",
			oauthDetail.includes("auto-refresh") &&
				oauthDetail.includes("expired") &&
				oauthDetail.includes("3 idle") &&
				!oauthDetail.includes("0 exhausted") &&
				!oauthDetail.includes("rate limited") &&
				!oauthDetail.includes("cooldown"),
			oauthDetail,
		);

		// Pools rail omits N pools · prefix and omits zero counts cleanly
		const onlyExhausted = {
			...session.snapshot,
			pools: [
				{
					providerId: "fireworks",
					hasPool: true,
					poolKind: "keys",
					authKind: "api_key",
					loggedIn: true,
					liveCount: 0,
					exhaustedCount: 2,
				},
			],
		};
		const exhaustedFrame = text(renderTui(onlyExhausted, session.view, { width: 100, height: 40, theme: plainTheme }));
		const exhaustedRail = exhaustedFrame.split("\n").find((line) => line.includes("╭─ Pools")) ?? "";
		check(
			"v025 follow-up: Pools rail drops N pools · and omits 0 idle",
			exhaustedRail.includes("2 exhausted") &&
				!exhaustedRail.includes("0 idle") &&
				!exhaustedRail.includes("1 pool") &&
				!exhaustedRail.includes("rate limited") &&
				!exhaustedRail.includes("cooldown"),
			exhaustedRail,
		);

		// Pools overview surfaces rate limited and cooldown only when non-zero, wrapping overflow at 80 cols
		const busyPools = {
			...session.snapshot,
			pools: [
				{
					providerId: "fireworks",
					hasPool: true,
					poolKind: "keys",
					authKind: "api_key",
					loggedIn: true,
					liveCount: 1,
					rateLimitedCount: 1,
					cooldownCount: 1,
					exhaustedCount: 1,
					activeName: "key-2",
					activeSource: "pool",
					activeMasked: "••••2222",
				},
			],
		};
		const busyFrame80 = text(renderTui(busyPools, session.view, { width: 80, height: 40, theme: plainTheme }));
		const busyRail80 = busyFrame80.split("\n").find((line) => line.includes("╭─ Pools")) ?? "";
		check(
			"v025 follow-up: Pools overview shows rate limited and cooldown on rail and row without clipping at 80 cols",
			busyRail80.includes("1 idle · 1 rate limited · 1 cooldown · 1 exhausted") &&
				busyFrame80.includes("1 idle") &&
				busyFrame80.includes("1 rate limited") &&
				busyFrame80.includes("1 cooldown") &&
				busyFrame80.includes("1 exhausted") &&
				busyFrame80.includes("● pool: key-2 ••••2222"),
			busyFrame80,
		);

		// Pool Detail distinguishes rate limited, overloaded cooldown, and quota cooldown
		const benchRt = {
			providerId: "fireworks",
			configName: "fireworks",
			kind: "keys",
			pinned: false,
			currentIndex: 0,
			resumeIndex: 0,
			installed: { name: "k-ok", owned: true },
			keys: [
				keyState("k-ok", KEY_ONE),
				keyState("k-429", KEY_TWO, { lastStatus: "rate-limited", cooldownUntil: NOW + 120_000 }),
				keyState("k-529", KEY_THREE, { overloadedUntil: NOW + 60_000 }),
				keyState("k-quota", KEY_FOUR, { quotaExhaustedUntil: NOW + 3_600_000 }),
			],
		};
		const benchSnap = { ...session.snapshot, now: NOW, runtimes: new Map([["fireworks", benchRt]]) };
		const benchDetail = text(
			renderTui(benchSnap, { ...session.view, poolsMode: "detail", detailProvider: "fireworks" }, { width: 100, height: 40, theme: plainTheme }),
		);
		check(
			"v025 follow-up: Pool Detail distinguishes rate limited, overloaded, and quota cooldowns",
			benchDetail.includes("1 idle · 1 rate limited · 2 cooldown") &&
				benchDetail.includes("◔ rate limited · 2m") &&
				benchDetail.includes("◔ cooldown · overloaded · 1m") &&
				benchDetail.includes("◔ cooldown · quota · 1h") &&
				!benchDetail.includes("0 exhausted"),
			benchDetail,
		);
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} tui checks pass`);
process.exit(failures === 0 ? 0 : 1);
