// quota-probe.ts — lazily loaded quota endpoint probing (the only network path).
//
// Single-flight per entry, never on the request path, every attempt double-bounded
// (AbortController + timeout race), failures keep the previous snapshot. No timers
// at rest; freshness is checked by callers at pi lifecycle boundaries.

import {
	EXHAUSTION_CAP_MS,
	endpointTimeout,
	endpointTtl,
	interpolate,
	isSnapshotFresh,
	parseRetryAfterMs,
	readSnapshotFromBody,
	retryPolicy,
	sanitizeErrorText,
	type RetryStep,
} from "./quota.ts";

import type {
	OAuthCredential,
	PoolKind,
	QuotaConfig,
	QuotaInterpolation,
	QuotaProbeResult,
	QuotaSnapshot,
} from "./types.ts";

export type ReadableBody = {
	getReader(): {
		read(): Promise<{ done: boolean; value?: Uint8Array }>;
		cancel?: () => Promise<unknown>;
	};
	cancel?: () => Promise<unknown>;
};

/** Minimal fetch shape, so tests can inject a fake without a server. */
export type FetchLike = (
	url: string,
	init: {
		method: string;
		headers: Record<string, string>;
		body?: string;
		signal?: AbortSignal;
		/** "manual" for credential-bearing probes: keygate reads every redirect itself. */
		redirect?: "manual" | "follow";
	},
) => Promise<{
	ok: boolean;
	status: number;
	/** Absent on a transport that does not expose headers (tests); real fetch has them. */
	headers?: { get(name: string): string | null };
	/** Present on real fetch responses; tests may omit it and only implement text(). */
	body?: ReadableBody | null;
	json(): Promise<unknown>;
	text(): Promise<string>;
}>;

/** The authentication modes an endpoint may name; anything else sends no credential. */
const AUTH_MODES: ReadonlySet<string> = new Set(["key", "oauth", "env", "none"]);
/** One pool entry, reduced to what a probe needs. */
export interface ProbeEntry {
	name: string;
	/** API-key pools: the key. OAuth pools: "". */
	value: string;
	credential?: OAuthCredential | undefined;
}

/** Everything one probe attempt needs. */
export interface ProbeContext {
	providerId: string;
	poolKind: PoolKind;
	entry: ProbeEntry;
	cfg: QuotaConfig;
}

/** Credential for a probe: default key for "keys", access for "oauth"; blank counts as missing. */
export function resolveCredential(
	cfg: QuotaConfig,
	poolKind: PoolKind,
	entry: ProbeEntry,
	env: Record<string, string | undefined>,
): string | undefined {
	const configured = cfg.endpoint?.authFrom;
	// An explicit mode keygate does not understand supplies no credential (fail closed)
	// rather than falling through to the pool's own key or token.
	if (configured !== undefined && !AUTH_MODES.has(configured)) return undefined;
	const from = configured ?? (poolKind === "oauth" ? "oauth" : "key");
	if (from === "none") return undefined;
	let candidate: string | undefined;
	if (from === "env") {
		candidate = cfg.endpoint?.authEnv ? env[cfg.endpoint.authEnv] : undefined;
	} else if (from === "oauth") {
		const access = entry.credential?.access;
		candidate = typeof access === "string" ? access : undefined;
	} else {
		candidate = entry.value;
	}
	return candidate !== undefined && candidate.trim().length > 0 ? candidate : undefined;
}

/** One request to send, plus whether it carries anything that must not be leaked. */
export interface ProbeRequest {
	url: string;
	init: { method: string; headers: Record<string, string>; body?: string; redirect: "manual" | "follow" };
	/** A credential is attached or interpolated anywhere (auth header, url, header, body). */
	credentialBearing: boolean;
}

/** Tokens that put a credential into a request wherever they are interpolated. */
const SECRET_TOKEN = /\{\{\s*(?:key\s*\}\}|credential\.|env\.)/;
/** Header names that conventionally carry a credential, even with authFrom: "none". */
const SENSITIVE_HEADER_NAME =
	/(?:^|[-_])(?:authorization|proxy[-_]?authorization|auth(?:orization)?|authentication|api[-_]?key|x[-_]key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|credential|cookie)(?:$|[-_])/i;

function headerCarriesSecret(name: string, value: unknown): boolean {
	if (typeof value !== "string" || value.trim().length === 0) return false;
	if (SENSITIVE_HEADER_NAME.test(name)) return true;
	return /^(?:bearer|basic|token)\s+\S+/i.test(value.trim());
}

/** Query parameter names that conventionally carry a credential, even with authFrom: "none". */
const SENSITIVE_QUERY_NAME =
	/(?:^|[-_.])(?:api[-_.]?key|access[-_.]?token|refresh[-_.]?token|id[-_.]?token|key|token|auth|secret|password|credential)(?:$|[-_.])/i;
/** The same words as one part of a camelCase name, which the pattern above sees as one word. */
const SENSITIVE_QUERY_WORD = /^(?:key|token|auth|secret|password|credential)$/i;

/**
 * Whether a resolved URL already carries a credential: userinfo, or a query parameter whose
 * name says it is one. The value is never inspected — a literal secret in the address has no
 * token to recognize, so the name decides.
 */
function urlCarriesSecret(url: URL): boolean {
	if (url.username !== "" || url.password !== "") return true;
	for (const name of url.searchParams.keys()) {
		if (SENSITIVE_QUERY_NAME.test(name)) return true;
		// "clientSecret" and "authToken" have no separator to bound the word. Split a camelCase
		// name into its words instead; "monkey", "keyword" and "tokenizer" stay single words.
		if (name.split(/[-_.]|(?<=[A-Za-z0-9])(?=[A-Z][a-z])/).some((word) => SENSITIVE_QUERY_WORD.test(word))) return true;
	}
	return false;
}

/** Whether `url` may carry a credential: https, or plain http to loopback only. */
function credentialSafe(url: URL): boolean {
	if (url.protocol === "https:") return true;
	if (url.protocol !== "http:") return false;
	const host = url.hostname.toLowerCase();
	return host === "localhost" || host === "::1" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Whether any string in a template document interpolates a credential. */
function mentionsSecret(value: unknown): boolean {
	if (typeof value === "string") return SECRET_TOKEN.test(value);
	if (Array.isArray(value)) return value.some((element) => mentionsSecret(element));
	if (value !== null && typeof value === "object") return Object.values(value).some((inner) => mentionsSecret(inner));
	return false;
}

/**
 * Decide what one probe sends, or why it sends nothing. Every refusal here is closed:
 * an unknown authentication mode, a missing credential, an unusable url, or a
 * credential-bearing request that would leave secure transport.
 */
export function planRequest(
	ctx: ProbeContext,
	env: Record<string, string | undefined>,
): { ok: true; request: ProbeRequest } | { ok: false; error: string } {
	const endpoint = ctx.cfg.endpoint;
	if (!endpoint?.url) return { ok: false, error: "quota endpoint is not usable (missing url or credential)" };
	if (endpoint.authFrom !== undefined && !AUTH_MODES.has(endpoint.authFrom)) {
		return { ok: false, error: "quota endpoint authFrom is not a mode keygate understands — nothing was sent" };
	}
	const credential = resolveCredential(ctx.cfg, ctx.poolKind, ctx.entry, env);
	// `authFrom: "none"` is the only config that may probe without one; for every
	// other value a missing credential means the pool cannot supply what the
	// config asked for, so the request is refused instead of sent anonymous — an
	// anonymous call comes back a 401 and reads as a provider failure.
	if (credential === undefined && endpoint.authFrom !== "none") {
		return { ok: false, error: "quota endpoint is not usable (missing url or credential)" };
	}

	const scope: QuotaInterpolation = {
		key: ctx.entry.value,
		credential: ctx.entry.credential as Record<string, unknown> | undefined,
		env,
	};
	const headers: Record<string, string> = {};
	// Generated auth comes first so explicit endpoint.headers can override it.
	if (credential !== undefined) {
		headers[endpoint.authHeader ?? "Authorization"] = `${endpoint.authPrefix ?? "Bearer "}${credential}`;
	}
	for (const [name, value] of Object.entries(endpoint.headers ?? {})) {
		const lower = name.toLowerCase();
		for (const existing of Object.keys(headers)) {
			if (existing !== name && existing.toLowerCase() === lower) delete headers[existing];
		}
		headers[name] = interpolate(value, scope);
	}
	const method = endpoint.method ?? "GET";
	let body: string | undefined;
	if (method === "POST" && endpoint.body !== undefined) {
		body = JSON.stringify(interpolateDeep(endpoint.body, scope));
		const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === "content-type");
		if (!hasContentType) headers["Content-Type"] = "application/json";
	}
	const url = interpolate(endpoint.url, scope);

	let target: URL;
	try {
		target = new URL(url);
	} catch {
		return { ok: false, error: "quota endpoint url is not an absolute http(s) address — nothing was sent" };
	}
	const credentialBearing =
		credential !== undefined ||
		mentionsSecret(endpoint.url) ||
		urlCarriesSecret(target) ||
		Object.entries(endpoint.headers ?? {}).some(
			([name, value]) => mentionsSecret(value) || headerCarriesSecret(name, value),
		) ||
		(method === "POST" && mentionsSecret(endpoint.body));
	if (credentialBearing && !credentialSafe(target)) {
		return {
			ok: false,
			error: "quota endpoint carries a credential and must use https (plain http is allowed for loopback only) — nothing was sent",
		};
	}
	return {
		ok: true,
		request: {
			url,
			init: { method, headers, ...(body !== undefined ? { body } : {}), redirect: credentialBearing ? "manual" : "follow" },
			credentialBearing,
		},
	};
}

/** Build a probe request; undefined when URL or required credential is missing. */
export function buildRequest(ctx: ProbeContext, env: Record<string, string | undefined>): ProbeRequest | undefined {
	const plan = planRequest(ctx, env);
	return plan.ok ? plan.request : undefined;
}

/** `interpolate` over a JSON document's strings. Non-strings pass through. */
export function interpolateDeep(value: unknown, ctx: QuotaInterpolation): unknown {
	if (typeof value === "string") return interpolate(value, ctx);
	if (Array.isArray(value)) return value.map((element) => interpolateDeep(element, ctx));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
			out[key] = interpolateDeep(inner, ctx);
		}
		return out;
	}
	return value;
}

/** Grace after abort for transports that ignore their signal. */
const TIMEOUT_GRACE_MS = 250;

/** Cap on buffered response bodies so a hostile or broken endpoint cannot exhaust memory. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

class ResponseTooLargeError extends Error {
	constructor() {
		super("quota response exceeded 1 MB limit");
		this.name = "ResponseTooLargeError";
	}
}

async function readTextBounded(
	response: { body?: ReadableBody | null; text(): Promise<string> },
	guard: Promise<never>,
): Promise<string> {
	const stream = response.body;
	if (stream && typeof stream.getReader === "function") {
		const reader = stream.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const { done, value } = await Promise.race([reader.read(), guard]);
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > MAX_RESPONSE_BYTES) {
				try {
					await reader.cancel?.();
				} catch {
					// Cancellation is best effort; the error below is the verdict.
				}
				throw new ResponseTooLargeError();
			}
			chunks.push(value);
		}
		return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf-8");
	}
	const text = await Promise.race([response.text(), guard]);
	if (Buffer.byteLength(text, "utf-8") > MAX_RESPONSE_BYTES) throw new ResponseTooLargeError();
	return text;
}

/** How many credential-bearing hops one attempt may follow before it stops. */
const MAX_REDIRECTS = 3;

function isRedirect(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** Cap on remembered last results (diagnostics + failure throttle). */
const LAST_RESULT_CAP = 64;

/** Per-process probe bookkeeping (in-flight, last result, provider cooldowns). */
export class QuotaProbes {
	#fetch: FetchLike;
	#env: Record<string, string | undefined>;
	#inFlight = new Map<string, { promise: Promise<QuotaProbeResult>; generation: number }>();
	/**
	 * Bumped by `clear()`. A probe belongs to the configuration that started it: once
	 * that configuration is replaced, its in-flight probe is neither joined by nor
	 * remembered for the new one.
	 */
	#generation = 0;
	#last = new Map<string, QuotaProbeResult>();
	/**
	 * Per provider: the instant until which the provider itself said to stop asking
	 * (a 429 that stated a delay). Pool-wide on purpose — the limits behind a 429 are
	 * usually per address or per account bucket, not per key — and never invented:
	 * a 429 that states no delay sets nothing.
	 */
	#cooldown = new Map<string, number>();

	constructor(options: { fetchImpl?: FetchLike; env?: Record<string, string | undefined> } = {}) {
		this.#fetch = options.fetchImpl ?? ((url, init) => fetch(url, init) as never);
		this.#env = options.env ?? process.env;
	}

/** Whether an entry needs a probe now (single-flight, cooldown, TTL/last attempt, endpoint snapshot). */
	shouldProbe(
		providerId: string,
		entryName: string,
		cfg: QuotaConfig,
		snapshot: QuotaSnapshot | undefined,
		now: number,
	): boolean {
		const key = probeKey(providerId, entryName);
		if (this.#inFlight.get(key)?.generation === this.#generation) return false;
		// A delay the provider stated binds before any TTL does, including TTL 0.
		if (this.cooldownBlocks(providerId, cfg, now) > 0) return false;
		const ttl = endpointTtl(cfg);
		if (ttl <= 0) return true;
		const last = this.#last.get(key);
		if (last && now - last.at < ttl) return false;
		// Only a reading this probe would actually replace counts: a header-sourced
		// snapshot is a different source answering a different question.
		if (snapshot?.source !== "endpoint") return true;
		return !isSnapshotFresh(snapshot, ttl, now);
	}

/** Remaining provider-stated cooldown ms that blocks probes (0 when a wait policy can sleep it out). */
	cooldownBlocks(providerId: string, cfg: QuotaConfig, now: number): number {
		const remaining = (this.#cooldown.get(providerId) ?? 0) - now;
		if (remaining <= 0) return 0;
		return canWaitOutCooldown(cfg, remaining) ? 0 : remaining;
	}

	/** The instant (epoch ms) until which the provider said to stop asking, or 0. */
	cooldownUntil(providerId: string): number {
		return this.#cooldown.get(providerId) ?? 0;
	}

/** Adopt another session's cooldown (capped at EXHAUSTION_CAP_MS). */
	seedCooldown(providerId: string, until: number): void {
		const ms = until - Date.now();
		if (Number.isFinite(ms) && ms > 0) this.#coolDown(providerId, Math.min(ms, EXHAUSTION_CAP_MS));
	}

	/** Whether a probe for this entry is currently running. */
	isInFlight(providerId: string, entryName: string): boolean {
		return this.#inFlight.get(probeKey(providerId, entryName))?.generation === this.#generation;
	}

	/** The previous result for an entry, for diagnostics. */
	lastResult(providerId: string, entryName: string): QuotaProbeResult | undefined {
		return this.#last.get(probeKey(providerId, entryName));
	}

/** Run one probe, joining an identical in-flight one (same promise; never throws). */
	probe(ctx: ProbeContext, now: number): Promise<QuotaProbeResult> {
		const key = probeKey(ctx.providerId, ctx.entry.name);
		const existing = this.#inFlight.get(key);
		// Join only a probe of the CURRENT configuration. After `clear()` the slot may
		// hold a probe started with the credential, endpoint or buckets that were just
		// replaced, and handing its result to the new configuration would answer a
		// question the new one never asked.
		if (existing && existing.generation === this.#generation) return existing.promise;
		const generation = this.#generation;

		// The stored promise IS what a joining caller receives, so a burst of turns
		// shares one request and one result. `finally` releases the slot even if a
		// future edit lets an exception escape `#run`: a key stuck in flight would
		// silently disable that entry's probes for the rest of the session.
		const run = this.#run(ctx, now, generation)
			.then((result) => {
				// A run that outlived its configuration is answered to its own caller and
				// dropped: nothing it learned is remembered for the configuration that replaced it.
				if (generation === this.#generation) this.#remember(key, result);
				return result;
			})
			.finally(() => {
				if (this.#inFlight.get(key)?.promise === run) this.#inFlight.delete(key);
			});
		this.#inFlight.set(key, { promise: run, generation });
		return run;
	}

	/** Store a result, keeping the map at the `LAST_RESULT_CAP` newest keys. */
	#remember(key: string, result: QuotaProbeResult): void {
		// Re-inserting moves the key to the newest end of the map's insertion order,
		// which is what makes the pruning below evict the stalest entry.
		this.#last.delete(key);
		this.#last.set(key, result);
		while (this.#last.size > LAST_RESULT_CAP) {
			const oldest = this.#last.keys().next().value;
			if (oldest === undefined) break;
			this.#last.delete(oldest);
		}
	}

/** One probe: first attempt, then retries allowed by the pool's onerror policy. */
	async #run(ctx: ProbeContext, now: number, generation: number): Promise<QuotaProbeResult> {
		if (generation !== this.#generation) {
			return { error: "quota probe retired after configuration changed", at: now };
		}
		const endpoint = ctx.cfg.endpoint;
		if (endpoint && (endpoint.method ?? "GET") === "GET" && endpoint.body !== undefined) {
			// Flattened into the result instead of dropped: silently ignoring the body
			// would send a request the user never wrote, and the diagnostics line
			// should name the mistake rather than the 401 it causes.
			return { error: "quota endpoint sends no body on GET; use POST", at: now };
		}
		const requestSecrets: (string | undefined)[] = [
			endpoint?.authFrom === "env" && endpoint.authEnv ? this.#env[endpoint.authEnv] : undefined,
		];
		let plan: ReturnType<typeof planRequest>;
		try {
			// Env values interpolated anywhere in the request are credentials too (authFrom: "none"
			// probes still send them), so they are resolved with the request and redacted with it.
			requestSecrets.push(...requestEnvSecrets(endpoint, this.#env));
			plan = planRequest(ctx, this.#env);
		} catch (error) {
			return { error: errorText(error, ctx, requestSecrets), at: now };
		}
		if (!plan.ok) {
			return { error: plan.error, at: now };
		}
		const request = plan.request;
		// The provider said to stop: answer from memory. This is what a forced pass
		// (which skips `shouldProbe`) gets instead of a request that would only be
		// refused again. A wait policy that can afford the remaining pause sleeps it
		// out first, so attempt 1 is never sent before the known cooldown elapsed.
		const policy = retryPolicy(ctx.cfg);
		let waited = 0;
		const remaining = Math.max(0, (this.#cooldown.get(ctx.providerId) ?? 0) - Date.now());
		if (remaining > 0) {
			const blocked = this.cooldownBlocks(ctx.providerId, ctx.cfg, Date.now());
			if (blocked > 0) return { error: rateLimitedText(blocked), at: now };
			await sleep(remaining);
			if (generation !== this.#generation) {
				return { error: "quota probe retired after configuration changed", at: now };
			}
			waited = remaining;
		}
		let retries = 0;
		let outcome: QuotaProbeResult | Retryable = await this.#attempt(ctx, request, now, requestSecrets, generation);
		while (isRetryable(outcome) && policy && retries < policy.maxRetries) {
			// The configuration this run belongs to was replaced while it slept or failed:
			// it must not spend another request, or be remembered, on its behalf.
			if (generation !== this.#generation) return { error: outcome.error, at: now };
			const step = policy.steps[retries % policy.steps.length];
			if (!step) break;
			if (step.kind === "wait") {
				const ms = waitFor(step, outcome, retries, policy.maxWaitMs - waited);
				if (ms === undefined) break;
				waited += ms;
				if (ms > 0) await sleep(ms);
				if (generation !== this.#generation) return { error: outcome.error, at: now };
			}
			retries += 1;
			// Re-check after any sleep and immediately before dispatch: a retired probe must
			// never send credentials to the endpoint its replacement replaced.
			if (generation !== this.#generation) return { error: outcome.error, at: now };
			outcome = await this.#attempt(ctx, request, now, requestSecrets, generation);
		}
		return isRetryable(outcome) ? { error: outcome.error, at: now } : outcome;
	}

/** One request, bounded twice (abort timer + race guard), classified final or retryable. */
	async #attempt(
		ctx: ProbeContext,
		request: ProbeRequest,
		now: number,
		requestSecrets: readonly (string | undefined)[],
		generation: number,
	): Promise<QuotaProbeResult | Retryable> {
		let abortTimer: ReturnType<typeof setTimeout> | undefined;
		let guardTimer: ReturnType<typeof setTimeout> | undefined;
		// Declared outside the `try` so the `catch` can ask it whether the failure it
		// is looking at is our own abort.
		const controller = new AbortController();
		let bodyText = "";
		try {
			const timeoutMs = endpointTimeout(ctx.cfg);
			abortTimer = setTimeout(() => controller.abort(), timeoutMs);
			const guard = new Promise<never>((_resolve, reject) => {
				guardTimer = setTimeout(() => reject(new Error("timed out")), timeoutMs + TIMEOUT_GRACE_MS);
			});
			if (generation !== this.#generation) return { error: "quota probe retired after configuration changed", at: now };
			let current = request;
			let response = await Promise.race([
				this.#fetch(current.url, { ...current.init, signal: controller.signal }),
				guard,
			]);
			// A credential-bearing probe was asked for redirects instead of followed, so every
			// hop is judged here: same origin and still safe for a credential, or nothing more
			// is sent. The refusal never quotes an address — it may carry a credential.
			for (let hops = 0; current.init.redirect === "manual" && isRedirect(response.status); hops += 1) {
				if (hops >= MAX_REDIRECTS) {
					return { error: "quota endpoint redirected too many times — nothing further was sent", at: now };
				}
				const location = response.headers?.get("location");
				if (!location) {
					return { error: "quota endpoint redirected without a readable target — nothing was forwarded", at: now };
				}
				let next: URL;
				try {
					next = new URL(location, current.url);
				} catch {
					return { error: "quota endpoint redirected to an address keygate cannot read — nothing was forwarded", at: now };
				}
				if (next.origin !== new URL(current.url).origin) {
					return { error: "quota endpoint redirected to another origin — the credential was not forwarded", at: now };
				}
				if (!credentialSafe(next)) {
					return { error: "quota endpoint redirected off secure transport — the credential was not forwarded", at: now };
				}
				// 303, and 301/302 on a POST, become a plain GET like any client would; 307/308 repeat.
				const becomesGet =
					response.status === 303 || ((response.status === 301 || response.status === 302) && current.init.method === "POST");
				const headers = { ...current.init.headers };
				for (const name of Object.keys(headers)) {
					if (becomesGet && name.toLowerCase() === "content-type") delete headers[name];
				}
				current = {
					...current,
					url: next.toString(),
					init: {
						method: becomesGet ? "GET" : current.init.method,
						headers,
						...(becomesGet || current.init.body === undefined ? {} : { body: current.init.body }),
						redirect: "manual",
					},
				};
				await response.body?.cancel?.().catch(() => {});
				if (generation !== this.#generation) return { error: "quota probe retired after configuration changed", at: now };
				response = await Promise.race([
					this.#fetch(current.url, { ...current.init, signal: controller.signal }),
					guard,
				]);
			}
			if (response.status === 429) {
				// The delay is often only in the body, so it is read; failing to read it
				// costs the delay, never the classification.
				let text: string | undefined;
				try {
					text = await readTextBounded(response, guard);
				} catch {
					text = undefined;
				}
				const retryAfterMs = parseRetryAfterMs(
					response.headers?.get("retry-after") ?? undefined,
					text,
					Date.now(),
				);
				// A delay learned by a probe whose configuration was replaced is not adopted.
				if (retryAfterMs !== undefined && generation === this.#generation) this.#coolDown(ctx.providerId, retryAfterMs);
				return {
					retry: true,
					error: rateLimitedText(retryAfterMs),
					...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
				};
			}
			if (!response.ok) {
				return { error: `HTTP ${response.status}`, at: now };
			}
			try {
				bodyText = await readTextBounded(response, guard);
			} catch (error) {
				if (error instanceof ResponseTooLargeError) {
					return { error: "quota response exceeded 1 MB limit", at: now };
				}
				throw error;
			}
		} catch (error) {
			// An abort here is ours by construction (nothing else holds the controller),
			// so a transport's own abort wording is normalized to the same phrase.
			return { retry: true, error: controller.signal.aborted ? "timed out" : errorText(error, ctx, requestSecrets) };
		} finally {
			clearTimeout(abortTimer);
			clearTimeout(guardTimer);
		}
		// From here on nothing is retryable: the provider answered, and what it said
		// is not going to change by asking again.
		let body: unknown;
		try {
			body = JSON.parse(bodyText);
		} catch {
			// A 200 that is not JSON is an HTML error page or a proxy interstitial.
			// The parser's own text ("Unexpected token <") tells the user nothing.
			return { error: "response was not JSON", at: now };
		}
		try {
			const snapshot = readSnapshotFromBody(ctx.cfg, body, now);
			if (!snapshot) return { error: "endpoint returned no recognisable quota fields", at: now };
			return { snapshot, at: now };
		} catch (error) {
			return { error: errorText(error, ctx, requestSecrets), at: now };
		}
	}

	/** Remember a provider-stated delay; a longer one is never shortened by a later one. */
	#coolDown(providerId: string, ms: number): void {
		const until = Date.now() + ms;
		if (until > (this.#cooldown.get(providerId) ?? 0)) this.#cooldown.set(providerId, until);
	}

/**
 * Drop cached results/cooldowns on config reload, and retire every probe still in flight:
 * from here on they belong to a configuration that no longer exists, so a new probe never
 * joins one and nothing an old one learned (result, stated delay) is kept.
 */
clear(): void {
	this.#generation += 1;
	this.#inFlight.clear();
	this.#last.clear();
	// The delay belongs to the config being replaced too (it may point elsewhere).
	this.#cooldown.clear();
}
}

/** A failed attempt worth another try: a 429, or a transport error / timeout. */
interface Retryable {
	retry: true;
	error: string;
	/** What the provider said to wait, when it said. */
	retryAfterMs?: number;
}

function isRetryable(outcome: QuotaProbeResult | Retryable): outcome is Retryable {
	return "retry" in outcome;
}

/** Env values interpolated anywhere in a request template; credentials the error text must not echo. */
function requestEnvSecrets(
	endpoint: QuotaConfig["endpoint"] | undefined,
	env: Record<string, string | undefined>,
): string[] {
	const secrets: string[] = [];
	const collect = (value: unknown): void => {
		if (typeof value === "string") {
			for (const match of value.matchAll(/\{\{\s*env\.([A-Za-z0-9_.-]+)\s*\}\}/g)) {
				const resolved = env[match[1] ?? ""];
				if (typeof resolved === "string" && resolved) secrets.push(resolved);
			}
			return;
		}
		if (Array.isArray(value)) {
			for (const element of value) collect(element);
			return;
		}
		if (value !== null && typeof value === "object") {
			for (const inner of Object.values(value as Record<string, unknown>)) collect(inner);
		}
	};
	collect(endpoint?.url);
	collect(endpoint?.headers);
	collect(endpoint?.body);
	return secrets;
}

/** Every string leaf in a credential is treated as secret, including arbitrary provider fields. */
function credentialSecrets(credential: unknown): string[] {
	const secrets: string[] = [];
	const visit = (value: unknown, depth: number, key?: string): void => {
		if (depth > 6 || value === null || value === undefined) return;
		if (typeof value === "string") {
			if (value) secrets.push(value);
			return;
		}
		if (Array.isArray(value)) {
			for (const element of value) visit(element, depth + 1);
			return;
		}
		if (typeof value === "object") {
			for (const [innerKey, inner] of Object.entries(value as Record<string, unknown>)) {
				if (depth === 0 && innerKey === "type") continue;
				visit(inner, depth + 1, innerKey);
			}
		}
	};
	visit(credential, 0);
	return secrets;
}

function errorText(error: unknown, ctx: ProbeContext | undefined, requestSecrets: readonly (string | undefined)[]): string {
	const secrets: string[] = [];
	if (ctx) {
		if (ctx.entry.value) secrets.push(ctx.entry.value);
		for (const secret of credentialSecrets(ctx.entry.credential)) secrets.push(secret);
	}
	for (const secret of requestSecrets) {
		if (typeof secret === "string" && secret) secrets.push(secret);
	}
	return sanitizeErrorText(error, secrets);
}

/**
 * The error a 429 reports. Universal — no config is needed to stop printing a bare
 * "HTTP 429" — and it names a delay only when the provider gave one.
 */
export function rateLimitedText(retryAfterMs?: number): string {
	if (retryAfterMs === undefined) return "HTTP 429 rate limited";
	return `HTTP 429 rate limited (retry in ${Math.max(1, Math.ceil(retryAfterMs / 1000))}s)`;
}

/** Whether a retry policy can actually sleep out `remaining` within its wait budget and retry count. */
function canWaitOutCooldown(cfg: QuotaConfig, remaining: number): boolean {
	const policy = retryPolicy(cfg);
	if (!policy || policy.maxWaitMs < remaining) return false;
	for (let retry = 0; retry < policy.maxRetries; retry += 1) {
		const step = policy.steps[retry % policy.steps.length];
		if (step?.kind === "wait") return true;
	}
	return false;
}

/**
 * How long a "wait" step sleeps before retry number `retryIndex`, or undefined to
 * stop retrying.
 *
 * `remaining` is what is left of the probe's sleeping budget. A fixed wait is
 * shortened to fit; a backoff is our own guess, so it is shortened too. A delay
 * the PROVIDER stated is different: sleeping part of it only earns another 429, so
 * one that does not fit ends the retries.
 */
function waitFor(
	step: Extract<RetryStep, { kind: "wait" }>,
	failure: Retryable,
	retryIndex: number,
	remaining: number,
): number | undefined {
	if (remaining <= 0) return undefined;
	if (step.ms !== undefined) return Math.min(step.ms, remaining);
	if (failure.retryAfterMs !== undefined) {
		return failure.retryAfterMs <= remaining ? failure.retryAfterMs : undefined;
	}
	return Math.min(1000 * 2 ** retryIndex, remaining);
}

/** The only sleeping in this file: bounded by `maxWaitMs`, and only for a pool that opted in. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Cache key for one pool entry. */
export function probeKey(providerId: string, entryName: string): string {
	return `${providerId}\u0000${entryName}`;
}