#!/usr/bin/env node
// unit-tui.mjs — tabbed /keygate TUI: pool filtering, tab/trigger cycling, masked
// rendering at narrow widths, and bulk-import flows with zero secret leakage.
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
	renderTui,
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
			activeName: "alice@example.com",
		},
		{
			providerId: "fireworks",
			hasPool: true,
			poolKind: "keys",
			authKind: "api_key",
			loggedIn: true,
			liveCount: 3,
			exhaustedCount: 1,
			activeName: "key-2",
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
	};
}

function createCtx(answers = {}) {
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
			select: async (title, options) => {
				dialogs.select.push({ title, options });
				return answers.select ? answers.select(title, options) : options[0];
			},
			confirm: async (title, message) => {
				dialogs.confirm.push({ title, message });
				return answers.confirm ? answers.confirm(title, message) : true;
			},
			input: async (title, placeholder) => {
				dialogs.input.push({ title, placeholder });
				return answers.input ? answers.input(title, placeholder) : undefined;
			},
			editor: async (title, prefill) => {
				dialogs.editor.push({ title, prefill });
				return answers.editor ? answers.editor(title, prefill) : undefined;
			},
			notify: () => {},
		},
	};
}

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
				detail.includes("live") &&
				detail.includes("cooldown") &&
				detail.includes("exhausted") &&
				detail.includes("402 credits depleted") &&
				!leaked(detail),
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
		const paste = `# spare keys\r\n${KEY_ONE}\r\n\r\nteam-b=sk-paste-2222\r\nshort\r\n`;
		const ctx = createCtx({ editor: () => paste, select: () => "Paste multiple keys" });
		session.refresh(ctx);
		await session.handleIntent(ctx, { kind: "bulk-add", provider: "fireworks" });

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
			!leaked(status?.text ?? "") && !leaked(rendered) && !leaked(JSON.stringify(ctx.dialogs)),
		);
	}

	{
		const session = new KeyGateTuiSession(controller);
		const file = join(root, "keys.txt");
		writeFileSync(file, `sk-file-0001\r\n${KEY_TWO}\r\nbad\r\n`, "utf8");
		const ctx = createCtx({ select: () => "Import from .txt file", input: () => file });
		session.refresh(ctx);
		await session.handleIntent(ctx, { kind: "bulk-add", provider: "fireworks" });
		check(
			"bulk .txt import adds valid keys and counts duplicate + invalid lines",
			JSON.stringify(controller.calls.addKeysBulk.at(-1)?.[1]) === JSON.stringify([{ name: "key-5", value: "sk-file-0001" }]) &&
				session.view.status?.text === "Added 1 key · 1 duplicate skipped · 1 invalid",
			`${JSON.stringify(controller.calls.addKeysBulk.at(-1))} | ${session.view.status?.text}`,
		);

		const missing = createCtx({ select: () => "Import from .txt file", input: () => join(root, "nope.txt") });
		const before = controller.calls.addKeysBulk.length;
		await session.handleIntent(missing, { kind: "bulk-add", provider: "fireworks" });
		check(
			"missing .txt file reports a sanitized error and adds nothing",
			session.view.status?.tone === "error" &&
				/cannot read/.test(session.view.status.text) &&
				controller.calls.addKeysBulk.length === before,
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
		const ctx = createCtx({ editor: () => "newlabel=sk-new-0001\n" });
		session.refresh(ctx);
		await session.handleIntent(ctx, { kind: "bulk-add", provider: "fireworks" });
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
				inheritRow?.hint === "Use global setting" &&
				offRow?.value === "Inherit (OFF)",
			JSON.stringify({ inheritRow, offRow }),
		);
	}

	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const ctx = createCtx({ editor: () => `${KEY_ONE}\nsk-two-0002\nsk-two-0002\ntiny\n` });
		session.refresh(ctx);
		await session.handleIntent(ctx, { kind: "create-pool", provider: "groq", poolKind: "keys" });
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

		const cancelled = createCtx({ select: () => undefined });
		const before = local.calls.addKeysBulk.length;
		await session.handleIntent(cancelled, { kind: "create-pool", provider: "river", poolKind: "keys" });
		check(
			"cancelling the bulk step creates no pool and says so",
			local.calls.addKeysBulk.length === before && session.view.status?.tone !== "success",
			session.view.status?.text,
		);

		const oauthCtx = createCtx();
		await session.handleIntent(oauthCtx, { kind: "create-pool", provider: "anthropic", poolKind: "oauth" });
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
				addText.includes("openai-codex") &&
			addText,
		);

		for (const ch of "riv") component.handleInput(ch);
		const filtered = render(session);
		check(
			"typing filters the picker and offers a custom provider id",
			session.view.addFilter === "riv" && filtered.includes("river") && !filtered.includes("groq") && filtered.includes('"riv"'),
			session.view.addFilter,
		);

		component.handleInput("\r");
		check(
			"river defaults to an API-key pool without a kind prompt",
			JSON.stringify(intents.at(-1)) === JSON.stringify({ kind: "create-pool", provider: "river", poolKind: "keys" }),
			JSON.stringify(intents.at(-1)),
		);

		component.handleInput("\u001b");
		component.handleInput("a");
		for (const ch of "groq") component.handleInput(ch);
		component.handleInput("\r");
		const kindMode = session.view.poolsMode === "kind";
		component.handleInput("\r");
		const keysIntent = intents.at(-1);
		component.handleInput("\u001b");
		component.handleInput("a");
		for (const ch of "groq") component.handleInput(ch);
		component.handleInput("\r");
		component.handleInput("\u001b[B");
		component.handleInput("\r");
		const oauthIntent = intents.at(-1);
		check(
			"dual-auth providers prompt for keys vs accounts (keys preselected)",
			kindMode &&
				JSON.stringify(keysIntent) === JSON.stringify({ kind: "create-pool", provider: "groq", poolKind: "keys" }) &&
				JSON.stringify(oauthIntent) === JSON.stringify({ kind: "create-pool", provider: "groq", poolKind: "oauth" }),
			`${JSON.stringify(keysIntent)} | ${JSON.stringify(oauthIntent)}`,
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
		check(
			"[d] hands removal to a confirm dialog instead of deleting silently",
			JSON.stringify(intents.at(-1)) === JSON.stringify({ kind: "remove-entry", provider: "fireworks", entry: "key-3" }),
			JSON.stringify(intents.at(-1)),
		);

		const declinedCtx = createCtx({ confirm: () => false });
		await session.handleIntent(declinedCtx, { kind: "remove-entry", provider: "fireworks", entry: "key-2" });
		const confirmedCtx = createCtx({ confirm: () => true });
		await session.handleIntent(confirmedCtx, { kind: "remove-entry", provider: "fireworks", entry: "key-3" });
		check(
			"declining removal deletes nothing; confirming removes the entry",
			JSON.stringify(local.calls.removeEntry) === JSON.stringify([["fireworks", "key-3"]]) &&
				session.view.status?.tone === "success" &&
				/removed/i.test(session.view.status.text),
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

		for (let i = 0; i < 2; i += 1) component.handleInput("\u001b[B");
		component.handleInput("\r");
		await component.flush();
		check(
			"settings: per-provider strategy cycles to the next strategy",
			JSON.stringify(local.calls.setProviderSetting.at(-1)) === JSON.stringify(["fireworks", { strategy: "round-robin" }]),
			JSON.stringify(local.calls.setProviderSetting),
		);

		for (let i = 0; i < 3; i += 1) component.handleInput("\u001b[A");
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

	// ------------------------------------------------------------------------
	// 8. Settings edge cases and the mount loop
	// ------------------------------------------------------------------------
	{
		const local = createController();
		const session = new KeyGateTuiSession(local);
		const { component } = mount(session, createCtx());
		component.handleInput("\u001b[Z");
		component.handleInput("\r");
		component.handleInput("9");
		component.handleInput("9");
		component.handleInput("\r");
		await component.flush();
		check(
			"settings: out-of-range numbers are rejected with the allowed range",
			local.calls.setGlobalSetting.length === 0 &&
				session.view.editing === undefined &&
				session.view.status?.tone === "error" &&
				/0–10/.test(session.view.status.text),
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
			for (let i = 0; i < 6; i += 1) component.handleInput("\u001b[B");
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
		const ctx = createCtx({ select: () => "Paste multiple keys", editor: () => "sk-loop-0001\n" });
		const mounts = [];
		ctx.ui.custom = (factory) =>
			new Promise((resolve) => {
				const component = factory({ requestRender() {}, terminal: { rows: 30 } }, plainTheme, {}, resolve);
				mounts.push({ component, resolve });
			});
		const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
		const opened = openKeyGateTui(ctx, local);
		await tick();
		const mountedOnce = mounts.length === 1;
		mounts[0].resolve({ kind: "bulk-add", provider: "fireworks" });
		await tick();
		await tick();
		const remounted = mounts.length === 2 && local.calls.addKeysBulk.length === 1;
		mounts[1].resolve(undefined);
		await opened;
		check(
			"openKeyGateTui mounts, runs a dialog-backed intent, and re-mounts until closed",
			mountedOnce && remounted && mounts.length === 2,
			`${mounts.length} mounts, ${local.calls.addKeysBulk.length} bulk calls`,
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
} finally {
	rmSync(root, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} tui checks pass`);
process.exit(failures === 0 ? 0 : 1);
