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

/** Install a credential blob (modify's return value is what writes it). */
export async function installCredential(
	store: CredentialStoreApi,
	providerId: string,
	credential: OAuthCredential,
): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		await store.modify(providerId, async () => credential);
		return { ok: true };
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
	try {
		const current = await store.read(providerId);
		return isOAuthCredential(current) ? current : undefined;
	} catch {
		return undefined;
	}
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
