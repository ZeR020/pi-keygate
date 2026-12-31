// oauth.ts — install/capture OAuth credentials through Pi's credential store.
//
// Pi owns OAuth flows, storage, refresh, and /login. We only copy credential
// blobs through `modify` (serialized + cached); writing auth.json out of band
// would clobber concurrent logins and bypass Pi's revision cache.
//
// Do NOT use the runtime api_key overlay for OAuth: verified against Pi 1.0.0
// that on openai-codex an overlay makes getAuth() return undefined while
// getProviderAuthStatus() still says source=runtime, and on dual-auth providers
// it freezes Pi's OAuth refresh.

import { execSync } from "node:child_process";
import { statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { OAuthCredential } from "./types.ts";


/** Structural view of Pi's credential store; capability-checked so field moves degrade inert. */
export interface CredentialStoreApi {
	read(providerId: string, options?: { signal?: AbortSignal }): Promise<unknown>;
	modify(
		providerId: string,
		fn: (current: unknown) => Promise<unknown>,
		options?: { signal?: AbortSignal },
	): Promise<unknown>;
}

/** Reach Pi's live credential store through the ModelRegistry.runtime facade. */
export function credentialStore(registry: unknown): CredentialStoreApi | undefined {
	const runtime = (registry as { runtime?: { credentials?: Partial<CredentialStoreApi> } } | undefined)
		?.runtime;
	const store = runtime?.credentials;
	if (!store || typeof store.modify !== "function" || typeof store.read !== "function") {
		return undefined;
	}
	return store as CredentialStoreApi;
}

/** True when a value looks like a usable stored OAuth credential. */
export function isOAuthCredential(value: unknown): value is OAuthCredential {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		candidate["type"] === "oauth" &&
		typeof candidate["access"] === "string" &&
		candidate["access"].length > 0 &&
		typeof candidate["refresh"] === "string" &&
		typeof candidate["expires"] === "number"
	);
}

/**
 * What pi's credential store holds for a provider, told apart.
 *
 * "no credential", "a credential that is not an OAuth login (a stored API key, say)",
 * "the read failed" and "an OAuth login" are four different situations. Collapsing them
 * into one `undefined` is how a `/logout` came to be undone by an install.
 */
export type StoredCredential =
	| { kind: "oauth"; credential: OAuthCredential }
	| { kind: "absent" }
	| { kind: "non-oauth" }
	| { kind: "error"; error: string };

/** Read pi's store once and say which of the four situations it is. */
export async function readCredential(
	store: CredentialStoreApi,
	providerId: string,
): Promise<StoredCredential> {
	try {
		const current = await store.read(providerId);
		if (current === undefined || current === null) return { kind: "absent" };
		return isOAuthCredential(current) ? { kind: "oauth", credential: current } : { kind: "non-oauth" };
	} catch {
		// Never echo the store's exception: an opaque refresh/access token can appear in it.
		return { kind: "error", error: "pi's credential could not be read" };
	}
}

/** What pi's credential store holds when only a stored API key is of interest. */
export type StoredApiKey =
	| { kind: "api-key"; key: string }
	| { kind: "absent" }
	| { kind: "other" }
	| { kind: "error"; error: string };

/** Raw stored API-key config values resolve like pi's own store (env/template/command-backed). */
const COMMAND_RESULT_TTL_MS = 5_000;
type CommandResultEntry = { value: string; expiresAt: number; sourceStamp?: string };
const commandResultCache = new Map<string, CommandResultEntry>();
/** Drop cached `!command` resolutions (e.g. after reloads or significant state changes). */
export function clearCommandResultCache(): void {
	commandResultCache.clear();
}
function resolveEnvConfigValue(name: string, env?: Record<string, string>): string | undefined {
	return env?.[name] || process.env[name] || undefined;
}
function resolveApiKeyConfig(
	config: string,
	env?: Record<string, string>,
	sourceStamp?: string,
): string | undefined {
	if (config.startsWith("!")) {
		const cached = commandResultCache.get(config);
		if (cached) {
			if (sourceStamp !== undefined && cached.sourceStamp !== undefined) {
				if (cached.sourceStamp === sourceStamp) return cached.value;
				commandResultCache.delete(config);
			} else if (cached.expiresAt > Date.now()) {
				return cached.value;
			} else {
				commandResultCache.delete(config);
			}
		}
		let result: string | undefined;
		try {
			const output = execSync(config.slice(1), {
				encoding: "utf-8",
				timeout: 10_000,
				stdio: ["ignore", "pipe", "ignore"],
			});
			const trimmed = output.trim();
			result = trimmed || undefined;
		} catch {
			result = undefined;
		}
		if (result !== undefined) {
			commandResultCache.set(config, {
				value: result,
				expiresAt: Date.now() + COMMAND_RESULT_TTL_MS,
				sourceStamp,
			});
		}
		return result;
	}
	let out = "";
	let index = 0;
	while (index < config.length) {
		const dollar = config.indexOf("$", index);
		if (dollar < 0) {
			out += config.slice(index);
			break;
		}
		out += config.slice(index, dollar);
		const next = config[dollar + 1];
		if (next === "$" || next === "!") {
			out += next;
			index = dollar + 2;
			continue;
		}
		if (next === "{") {
			const end = config.indexOf("}", dollar + 2);
			if (end < 0) {
				out += "$";
				index = dollar + 1;
				continue;
			}
			const name = config.slice(dollar + 2, end);
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
				out += config.slice(dollar, end + 1);
				index = end + 1;
				continue;
			}
			const value = resolveEnvConfigValue(name, env);
			if (value === undefined) return undefined;
			out += value;
			index = end + 1;
			continue;
		}
		const match = config.slice(dollar + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/);
		if (match) {
			const value = resolveEnvConfigValue(match[0], env);
			if (value === undefined) return undefined;
			out += value;
			index = dollar + 1 + match[0].length;
			continue;
		}
		out += "$";
		index = dollar + 1;
	}
	return out;
}

/** A stored `/login` credential, including the OAuth case keys pools must not take over. */
export type StoredLoginCredential =
	| { kind: "api-key"; key: string }
	| { kind: "oauth"; credential: OAuthCredential }
	| { kind: "absent" }
	| { kind: "other" }
	| { kind: "error"; error: string };

function inspectStoredLogin(current: unknown): StoredLoginCredential {
	if (current === undefined || current === null) return { kind: "absent" };
	if (typeof current !== "object" || Array.isArray(current)) return { kind: "other" };
	const candidate = current as Record<string, unknown>;
	if (candidate.type === "oauth") {
		return isOAuthCredential(current) ? { kind: "oauth", credential: current } : { kind: "other" };
	}
	if (candidate.type !== "api_key") return { kind: "other" };
	if (typeof candidate.key !== "string" || candidate.key === "") return { kind: "absent" };
	return { kind: "api-key", key: candidate.key };
}

function inspectRawStoredLogin(current: unknown, sourceStamp?: string): StoredLoginCredential {
	if (current === undefined || current === null) return { kind: "absent" };
	if (typeof current !== "object" || Array.isArray(current)) return { kind: "other" };
	const candidate = current as Record<string, unknown>;
	if (candidate.type === "oauth") {
		return isOAuthCredential(current) ? { kind: "oauth", credential: current } : { kind: "other" };
	}
	if (candidate.type !== "api_key") return { kind: "other" };
	if (typeof candidate.key !== "string" || candidate.key === "") return { kind: "absent" };
	const rawEnv = candidate.env;
	let env: Record<string, string> | undefined;
	if (rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
		const entries = Object.entries(rawEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string");
		if (entries.length > 0) env = Object.fromEntries(entries);
	}
	const resolved = resolveApiKeyConfig(candidate.key, env, sourceStamp);
	if (typeof resolved !== "string" || resolved === "") return { kind: "absent" };
	return { kind: "api-key", key: resolved };
}

function toStoredApiKey(value: StoredLoginCredential): StoredApiKey {
	if (value.kind === "oauth") return { kind: "other" };
	return value;
}

function toStoredCredential(value: StoredLoginCredential): StoredCredential {
	if (value.kind === "oauth") return { kind: "oauth", credential: value.credential };
	if (value.kind === "api-key") return { kind: "non-oauth" };
	if (value.kind === "absent") return { kind: "absent" };
	if (value.kind === "error") return { kind: "error", error: value.error };
	return { kind: "non-oauth" };
}

/** Read one login credential from pi's live store, distinguishing OAuth from API keys. */
export async function inspectStoredCredential(
	store: CredentialStoreApi,
	providerId: string,
): Promise<StoredLoginCredential> {
	try {
		return inspectStoredLogin(await store.read(providerId));
	} catch {
		// A fixed description: a store error can quote the credential it choked on.
		return { kind: "error", error: "pi's credential could not be read" };
	}
}

/** A one-read view of auth.json, shared by every overlaid provider in one reconciliation. */
export interface StoredCredentialFileSnapshot {
	inspect(providerId: string): StoredLoginCredential;
	kind(providerId: string): StoredLoginCredential["kind"];
	apiKey(providerId: string): StoredApiKey;
	credential(providerId: string): StoredCredential;
}

export function readStoredCredentialSnapshot(authPath?: string): StoredCredentialFileSnapshot {
	const resolvedPath = authPath ?? join(getAgentDir(), "auth.json");
	let sourceStamp: string | undefined;
	let data: Record<string, unknown> | undefined;
	try {
		try {
			const stat = statSync(resolvedPath);
			sourceStamp = `${resolvedPath}\0${stat.mtimeMs}\0${stat.size}`;
		} catch {
			sourceStamp = undefined;
		}
		const text = readFileSync(resolvedPath, "utf-8").replace(/^\uFEFF/, "");
		const parsed = JSON.parse(text) as unknown;
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			data = parsed as Record<string, unknown>;
		}
	} catch {
		data = undefined;
		sourceStamp = undefined;
	}
	const rawFor = (providerId: string): unknown =>
		data && Object.hasOwn(data, providerId) ? data[providerId] : undefined;
	const inspect = (providerId: string): StoredLoginCredential => inspectRawStoredLogin(rawFor(providerId), sourceStamp);
	const kind = (providerId: string): StoredLoginCredential["kind"] => {
		const raw = rawFor(providerId);
		if (raw === undefined || raw === null) return "absent";
		if (typeof raw !== "object" || Array.isArray(raw)) return "other";
		const candidate = raw as Record<string, unknown>;
		if (candidate.type === "oauth") return isOAuthCredential(raw) ? "oauth" : "other";
		if (candidate.type !== "api_key") return "other";
		return typeof candidate.key === "string" && candidate.key !== "" ? "api-key" : "absent";
	};
	return {
		inspect,
		kind,
		apiKey: (providerId) => toStoredApiKey(inspect(providerId)),
		credential: (providerId) => toStoredCredential(inspect(providerId)),
	};
}

/** Read pi's stored `/login` API key through pi's credential store. */
export async function readStoredApiKey(store: CredentialStoreApi, providerId: string): Promise<StoredApiKey> {
	return toStoredApiKey(await inspectStoredCredential(store, providerId));
}

/** Read pi's stored `/login` API key straight from auth.json (for when `read()` returns an overlay). */
export function readStoredApiKeyFromFile(providerId: string, authPath?: string): StoredApiKey {
	try {
		return readStoredCredentialSnapshot(authPath).apiKey(providerId);
	} catch {
		return { kind: "error", error: "pi's credential could not be read" };
	}
}

/**
 * What an install does with the value pi holds at the moment of the write.
 *
 * The decision runs inside `modify`, so it sees the current credential rather than
 * a stale earlier read: `"keep"` leaves pi's store exactly as it is.
 */
export type InstallVerdict = "install" | "keep";
export type InstallGuard = (current: unknown) => InstallVerdict;

/** Install a credential blob (modify's return value is what writes it); a kept store is not an error. */
export async function installCredential(
	store: CredentialStoreApi,
	providerId: string,
	credential: OAuthCredential,
	opts?: { guard?: InstallGuard },
): Promise<{ ok: true; installed: boolean } | { ok: false; error: string }> {
	let kept = false;
	try {
		await store.modify(providerId, async (current) => {
			if (opts?.guard?.(current) === "keep") {
				kept = true;
				return undefined;
			}
			return credential;
		});
		return { ok: true, installed: !kept };
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		return {
			ok: false,
			// Arbitrary store failures may quote the existing credential, an incoming id_token or
			// malformed auth.json contents; only fixed, non-echoing text leaves this function.
			error: /read-only/i.test(message)
				? "pi's credential store is read-only"
				: "could not write pi's credential store",
		};
	}
}

/** Read the live credential back so Pi's in-place refresh token rotation is not lost. */
export async function captureCredential(
	store: CredentialStoreApi,
	providerId: string,
): Promise<OAuthCredential | undefined> {
	const stored = await readCredential(store, providerId);
	return stored.kind === "oauth" ? stored.credential : undefined;
}

/** True when a stored OAuth login exists (read-only, via Pi's own reader). */
export function hasStoredOAuthLogin(providerId: string): boolean {
	try {
		return readStoredCredentialSnapshot().kind(providerId) === "oauth";
	} catch {
		return false;
	}
}

/** Remove a runtime api_key overlay so it cannot shadow/freeze the OAuth credential. */
export async function clearOverlay(
	removeRuntimeApiKey: ((providerId: string) => Promise<void>) | undefined,
	providerId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
	if (typeof removeRuntimeApiKey !== "function") {
		return { ok: false, error: "runtime API-key overlay removal is unavailable in this pi build" };
	}
	try {
		await removeRuntimeApiKey(providerId);
		return { ok: true };
	} catch {
		return { ok: false, error: "could not clear the runtime API-key overlay" };
	}
}
