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

import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import { sanitizeErrorText } from "./quota.ts";
import type { OAuthCredential } from "./types.ts";

export type { OAuthCredential };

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
	} catch (error) {
		return { kind: "error", error: sanitizeErrorText(error) };
	}
}

/** What pi's credential store holds when only a stored API key is of interest. */
export type StoredApiKey =
	| { kind: "api-key"; key: string }
	| { kind: "absent" }
	| { kind: "other" }
	| { kind: "error"; error: string };

/**
 * Read pi's stored `/login` API key for a provider.
 *
 * An OAuth login is `other`, never a key: an accounts pool owns that case, and a keys
 * pool must not mistake it for one. The value goes to the caller and nowhere else.
 */
function classifyStoredApiKey(current: unknown): StoredApiKey {
	if (current === undefined || current === null) return { kind: "absent" };
	if (typeof current !== "object" || Array.isArray(current)) return { kind: "other" };
	const candidate = current as { type?: unknown; key?: unknown };
	if (candidate.type !== "api_key") return { kind: "other" };
	if (typeof candidate.key !== "string" || candidate.key === "") return { kind: "absent" };
	return { kind: "api-key", key: candidate.key };
}

/**
 * Read pi's stored `/login` API key for a provider through pi's credential store.
 *
 * An OAuth login is `other`, never a key: an accounts pool owns that case, and a keys
 * pool must not mistake it for one. The value goes to the caller and nowhere else.
 */
export async function readStoredApiKey(store: CredentialStoreApi, providerId: string): Promise<StoredApiKey> {
	try {
		return classifyStoredApiKey(await store.read(providerId));
	} catch (error) {
		// A fixed description: a store error can quote the credential it choked on.
		return { kind: "error", error: "pi's credential could not be read" };
	}
}

/**
 * The same answer straight from pi's auth.json, for when `read()` cannot show it.
 *
 * `ModelRegistry.runtime.credentials.read()` answers with the RUNTIME OVERRIDE while one
 * is installed (pi's RuntimeCredentials.read returns the override), so with a pool key in
 * effect that call shows keygate's own key instead of pi's stored `/login` key. pi's own
 * one-off reader sees the stored file, which is all that is needed here; it writes nothing.
 */
export function readStoredApiKeyFromFile(providerId: string, authPath?: string): StoredApiKey {
	try {
		return classifyStoredApiKey(authPath === undefined ? readStoredCredential(providerId) : readStoredCredential(providerId, authPath));
	} catch (error) {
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
		return {
			ok: false,
			error: sanitizeErrorText(error, [credential.access, credential.refresh]),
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
		return readStoredCredential(providerId)?.type === "oauth";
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
