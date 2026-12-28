// identity.ts — decide which pool account a credential belongs to.
//
// Attribution is a SEARCH, not an assumption: after a /login under a stale
// `active` slot, stamping the live credential onto the wrong slot would alias
// two accounts and orphan the other slot's refresh token.
//
// Signal order (descending):
//   1. user `identityPath` (authoritative)
//   2. claims decoded from token fields
//   3. known per-account fields on the credential blob
//   4. exact refresh-token equality (least stable when tokens rotate)
//   5. the `active` pointer, only when provably the right slot
//
// `identityPath` is "field" or "field:claim.path". The field value is decoded
// best-effort JWT -> JSON -> base64-wrapped JSON, accepting only decodes that
// yield real JSON (so opaque base64-ish tokens are never misread).
import type { KeyState, OAuthCredential } from "./types.ts";

/** Where an identity value came from. Reported so a decision can be explained. */
export type IdentitySource =
	| "user-path" // the `identityPath` the user configured
	| "refresh-token" // exact refresh-token equality
	| "token-claim" // a claim decoded out of a token field
	| "credential-field"; // a field on the credential blob itself

export interface Identity {
	/** The identifying value. */
	value: string;
	source: IdentitySource;
	/**
	 * The path this value came from, expressed so it can be fed straight back to
	 * `resolveUserPath` — `"refresh"`, `"access:email"` or `"accountId"`. That
	 * makes the pool side of a comparison use the identical lookup, so the two
	 * sides can never be read by different rules.
	 */
	via: string;
}

// -----------------------------------------------------------------------------
// Decoding
// -----------------------------------------------------------------------------

/** String fields that may hold an encoded payload, most likely first. */
const DECODED_FIELDS = ["access", "id_token"];

/**
 * Stable account identifiers searched first inside a decoded payload. A human-facing
 * name (email/preferred_username/upn) is weak: two accounts can share it, so it must
 * never outrank or override a conflicting subject/account identifier.
 */
const STRONG_CLAIM_KEYS = ["sub", "accountId", "userID", "machineID", "projectId"];
const WEAK_CLAIM_KEYS = ["email", "preferred_username", "upn"];
const CLAIM_KEYS = [...STRONG_CLAIM_KEYS, ...WEAK_CLAIM_KEYS];

/** Credential fields that name an account directly, with no decoding. */
const BLOB_PATHS = ["accountId", "projectId", "userID", "machineID"];

/** True when a decoded string is sane text rather than binary. */
function isText(value: string): boolean {
	if (value.length === 0) return false;
	if (value.includes("\uFFFD")) return false;
	for (const ch of value) {
		const code = ch.codePointAt(0) ?? 0;
		// Control characters (other than tab/newline/CR) mean this was binary.
		if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return false;
		if (code === 0x7f) return false;
	}
	return true;
}

function tryJson(text: string): unknown {
	const trimmed = text.trim();
	// Guarded so a bare token can never be misread as JSON.
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		return undefined;
	}
}

function tryJwt(text: string): unknown {
	if (text.split(".").length !== 3) return undefined;
	const payload = Buffer.from(text.split(".")[1] ?? "", "base64url").toString("utf-8");
	if (!isText(payload)) return undefined;
	const parsed = tryJson(payload);
	return typeof parsed === "object" && parsed !== null ? parsed : undefined;
}

/** Accept a base64 payload only when it decodes to JSON (never mojibake). */
function tryBase64Json(text: string): unknown {
	const decoded = Buffer.from(text, "base64url").toString("utf-8");
	if (!isText(decoded)) return undefined;
	return tryJson(decoded);
}

/** Peel one encoding layer; non-strings pass through unchanged. */
export function decodeValue(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const text = value.trim();
	if (!text) return value;
	return tryJwt(text) ?? tryJson(text) ?? tryBase64Json(text) ?? value;
}

/** Read a dotted path out of an object or array. Undefined if any step is absent. */
function readPath(root: unknown, dotted: string): unknown {
	let node: unknown = root;
	for (const part of dotted.split(".")) {
		if (typeof node !== "object" || node === null) return undefined;
		node = (node as Record<string, unknown>)[part];
	}
	return node;
}

/** Normalize a candidate identity. Rejects values too weak to identify anything. */
function normalize(value: unknown): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
}

// -----------------------------------------------------------------------------
// Resolving a path
// -----------------------------------------------------------------------------

/** Structural validation of a configured identityPath at config load. */
export function validateIdentityPath(value: unknown): { ok: true; path: string } | { ok: false; reason: string } {
	if (typeof value !== "string") return { ok: false, reason: "must be a string" };
	const spec = value.trim();
	if (!spec) return { ok: false, reason: "must not be empty" };
	const colon = spec.indexOf(":");
	if (colon === 0) return { ok: false, reason: `"${spec}": nothing before the colon` };
	if (colon === spec.length - 1) return { ok: false, reason: `"${spec}": nothing after the colon` };
	return { ok: true, path: spec };
}

/** Resolve a configured identityPath against one credential; undefined when absent. */
export function resolveUserPath(credential: OAuthCredential, identityPath: string): Identity | undefined {
	const spec = identityPath.trim();
	if (!spec) return undefined;

	const colon = spec.indexOf(":");
	const level1 = colon === -1 ? spec : spec.slice(0, colon).trim();
	const level2 = colon === -1 ? undefined : spec.slice(colon + 1).trim();
	if (!level1) return undefined;

	const raw = readPath(credential, level1);
	if (raw === undefined) return undefined;

	// No `level2`: compare the field's own value. This is "compare the refresh
	// token and nothing else", and equally "compare the accountId directly".
	if (level2 === undefined || level2 === "") {
		// A structured value cannot be compared as an identity; only a scalar can.
		if (typeof raw === "object" && raw !== null) return undefined;
		const value = normalize(raw);
		if (!value) return undefined;
		return { value, source: level1 === "refresh" ? "refresh-token" : "credential-field", via: level1 };
	}

	const decoded = decodeValue(raw);
	if (decoded === undefined) return undefined;
	const found = normalize(readPath(decoded, level2));
	if (!found) return undefined;
	// A decoded string that became structure is a claim; anything else was a
	// plain nested field.
	const source: IdentitySource = typeof raw === "string" && decoded !== raw ? "token-claim" : "credential-field";
	return { value: found, source, via: spec };
}

/** Read one credential's identity through a given path. */
function identityVia(credential: OAuthCredential, via: string): string | undefined {
	return resolveUserPath(credential, via)?.value;
}

// -----------------------------------------------------------------------------
// Automatic detection
// -----------------------------------------------------------------------------

interface IdentityFacet extends Identity {
	/** Logical field name shared between decoded claims and blob fields. */
	field: string;
	/** Stable identifier (sub/accountId/...) rather than a human-facing name. */
	strong: boolean;
}

/** Every identity a credential carries, stable identifiers first, then human-facing names. */
function identityFacets(credential: OAuthCredential): IdentityFacet[] {
	const facets: IdentityFacet[] = [];
	const payloads: Array<{ field: string; payload: unknown }> = [];
	for (const field of DECODED_FIELDS) {
		const raw = credential[field];
		if (typeof raw !== "string" || !raw) continue;
		const payload = decodeValue(raw);
		if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
			payloads.push({ field, payload });
		}
	}
	const seen = new Set<string>();
	const add = (facet: IdentityFacet): void => {
		const key = `${facet.field}::${facet.value}`;
		if (seen.has(key)) return;
		seen.add(key);
		facets.push(facet);
	};
	for (const key of STRONG_CLAIM_KEYS) {
		for (const { field, payload } of payloads) {
			const value = normalize(readPath(payload, key));
			if (value) add({ value, source: "token-claim", via: `${field}:${key}`, field: key, strong: true });
		}
	}
	for (const path of BLOB_PATHS) {
		const value = normalize(readPath(credential, path));
		if (value) add({ value, source: "credential-field", via: path, field: path, strong: true });
	}
	for (const key of WEAK_CLAIM_KEYS) {
		for (const { field, payload } of payloads) {
			const value = normalize(readPath(payload, key));
			if (value) add({ value, source: "token-claim", via: `${field}:${key}`, field: key, strong: false });
		}
	}
	return facets;
}

/** Best identity obtainable with no configuration: stable identifiers, then human-facing names. */
export function detectIdentity(credential: OAuthCredential): Identity | undefined {
	const first = identityFacets(credential)[0];
	return first ? { value: first.value, source: first.source, via: first.via } : undefined;
}

type IdentityComparison =
	| { kind: "match"; via: string; source: IdentitySource; strong: boolean }
	| { kind: "conflict"; existingVia: string; incomingVia: string }
	| { kind: "unknown" };

function compareFacetGroup(
	existingFacets: IdentityFacet[],
	incomingFacets: IdentityFacet[],
	strong: boolean,
): IdentityComparison {
	const incomingGroup = incomingFacets.filter((facet) => facet.strong === strong);
	const existingGroup = existingFacets.filter((facet) => facet.strong === strong);
	if (incomingGroup.length === 0 || existingGroup.length === 0) return { kind: "unknown" };
	let match: { incoming: IdentityFacet; existing: IdentityFacet } | undefined;
	let conflict: { incoming: IdentityFacet; existing: IdentityFacet } | undefined;
	for (const incoming of incomingGroup) {
		const sameField = existingGroup.filter((facet) => facet.field === incoming.field);
		for (const existing of sameField) {
			if (existing.value === incoming.value) {
				if (!match) match = { incoming, existing };
			} else if (!conflict) {
				conflict = { incoming, existing };
			}
		}
	}
	if (conflict) {
		return { kind: "conflict", existingVia: conflict.existing.via, incomingVia: conflict.incoming.via };
	}
	if (match) return { kind: "match", via: match.incoming.via, source: match.incoming.source, strong };
	// Different providers spell a field differently; equality across strong fields still proves it.
	for (const incoming of incomingGroup) {
		for (const existing of existingGroup) {
			if (existing.value === incoming.value) {
				return { kind: "match", via: incoming.via, source: incoming.source, strong };
			}
		}
	}
	// Both credentials carry comparable-grade identities and none agrees: refuse to merge.
	return { kind: "conflict", existingVia: existingGroup[0]?.via ?? "identity", incomingVia: incomingGroup[0]?.via ?? "identity" };
}

/**
 * Compare two credentials by every identity they carry. A shared email cannot override a
 * conflicting sub/accountId; a single matching strong field proves the same account only
 * when no other shared strong field disagrees.
 */
function compareCredentialIdentities(
	existing: OAuthCredential,
	incoming: OAuthCredential,
): IdentityComparison {
	const existingFacets = identityFacets(existing);
	const incomingFacets = identityFacets(incoming);
	if (existingFacets.length === 0 || incomingFacets.length === 0) return { kind: "unknown" };
	const existingStrong = existingFacets.find((facet) => facet.strong);
	const incomingStrong = incomingFacets.find((facet) => facet.strong);
	if (existingStrong && incomingStrong) return compareFacetGroup(existingFacets, incomingFacets, true);
	if (existingStrong || incomingStrong) {
		const existingRef = existingStrong ?? existingFacets[0]!;
		const incomingRef = incomingStrong ?? incomingFacets[0]!;
		if (existingRef.value === incomingRef.value) {
			return { kind: "match", via: incomingRef.via, source: incomingRef.source, strong: true };
		}
		return { kind: "conflict", existingVia: existingRef.via, incomingVia: incomingRef.via };
	}
	return compareFacetGroup(existingFacets, incomingFacets, false);
}

/** A short human-readable label for a credential, for state and messages. */
export function identityLabel(credential: OAuthCredential | undefined): string | undefined {
	if (!credential) return undefined;
	return detectIdentity(credential)?.value;
}

const SENSITIVE_IDENTITY_SEGMENTS: ReadonlySet<string> = new Set([
	"access",
	"refresh",
	"token",
	"secret",
	"password",
	"apikey",
	"key",
	"credential",
	"credentials",
	"authorization",
	"cookie",
	"jwt",
	"bearer",
	"code",
]);

/** True when an identity path names a raw credential/token rather than an account field. */
function hasSensitiveIdentitySegment(path: string): boolean {
	return path.split(/[^a-zA-Z0-9]+/).filter(Boolean).some((part) => {
		// Case-folding catches arbitrary capitalization (ReFrEsH); camel splitting
		// catches camelCase (refreshToken) and acronym prefixes (IDToken, APIToken) exactly.
		if (SENSITIVE_IDENTITY_SEGMENTS.has(part.toLowerCase())) return true;
		return part
			.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
			.replace(/([a-z0-9])([A-Z])/g, "$1.$2")
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.some((segment) => SENSITIVE_IDENTITY_SEGMENTS.has(segment));
	});
}

/** True when an identity path names a raw credential/token rather than an account field. */
export function isSensitiveIdentityVia(via: string): boolean {
	const trimmed = via.trim();
	if (!trimmed) return false;
	const colon = trimmed.indexOf(":");
	if (colon < 0) return hasSensitiveIdentitySegment(trimmed);
	const source = trimmed.slice(0, colon).trim();
	const claimPath = trimmed.slice(colon + 1);
	// Decoded-token source prefixes are not claim names: access:email is safe,
	// but both sides of ordinary field:claim paths must be inspected.
	if (source === "access" || source === "id_token") return hasSensitiveIdentitySegment(claimPath);
	return hasSensitiveIdentitySegment(source) || hasSensitiveIdentitySegment(claimPath);
}

/** A credential value safe to use as a generated account name, if any. */
export function accountNameLabel(
	credential: OAuthCredential | undefined,
	identityPath?: string,
): string | undefined {
	if (!credential) return undefined;
	if (identityPath) {
		const configured = resolveUserPath(credential, identityPath);
		if (configured && !isSensitiveIdentityVia(configured.via)) return configured.value;
	}
	const auto = detectIdentity(credential);
	if (auto && !isSensitiveIdentityVia(auto.via)) return auto.value;
	return undefined;
}

// -----------------------------------------------------------------------------
// Attribution
// -----------------------------------------------------------------------------

function valueForVia(credential: OAuthCredential, via: string): string {
	return resolveUserPath(credential, via)?.value ?? identityFacets(credential).find((facet) => facet.via === via)?.value ?? "";
}

export type Attribution =
	| {
			kind: "match";
			index: number;
			name: string | undefined;
			via: string;
			source: IdentitySource;
			/** True when the match came from exact refresh-token equality. */
			exact: boolean;
	  }
	| {
			kind: "ambiguous";
			indexes: number[];
			names: string[];
			value: string;
			via: string;
	  }
	| { kind: "active-fallback"; index: number; name: string | undefined }
	| { kind: "none"; reason: string };

/** Decide which pool slot a live credential belongs to; expectedName only validates the fallback. */
export function attributeCredential(args: {
	credential: OAuthCredential;
	states: ReadonlyArray<Pick<KeyState, "name" | "credential">>;
	activeName: string | undefined;
	expectedName: string | undefined;
	/** True when keygate itself installed the credential currently in pi. */
	installedByUs: boolean;
	identityPath?: string | undefined;
}): Attribution {
	const { credential, states, activeName, expectedName, installedByUs, identityPath } = args;
	let ambiguous: Attribution | undefined;

	if (identityPath) {
		const fromUser = resolveUserPath(credential, identityPath);
		if (fromUser) {
			const matching: number[] = [];
			states.forEach((state, index) => {
				if (!state.credential) return;
				if (resolveUserPath(state.credential, identityPath)?.value === fromUser.value) matching.push(index);
			});
			if (matching.length === 1) {
				const index = matching[0] as number;
				return {
					kind: "match",
					index,
					name: states[index]?.name,
					via: fromUser.via,
					source: "user-path",
					exact: false,
				};
			}
			if (matching.length > 1 && !ambiguous) {
				ambiguous = {
					kind: "ambiguous",
					indexes: matching,
					names: matching.map((i) => states[i]?.name ?? "?"),
					value: fromUser.value,
					via: fromUser.via,
				};
			}
		}
	}

	const strongMatches: Array<{ index: number; via: string; source: IdentitySource }> = [];
	const weakMatches: Array<{ index: number; via: string; source: IdentitySource }> = [];
	let conflicted = false;
	states.forEach((state, index) => {
		if (!state.credential) return;
		const comparison = compareCredentialIdentities(state.credential, credential);
		if (comparison.kind === "conflict") {
			conflicted = true;
			return;
		}
		if (comparison.kind !== "match") return;
		const target = comparison.strong ? strongMatches : weakMatches;
		target.push({ index, via: comparison.via, source: comparison.source });
	});

	const matches = strongMatches.length > 0 ? strongMatches : weakMatches;
	if (matches.length === 1) {
		const match = matches[0]!;
		return {
			kind: "match",
			index: match.index,
			name: states[match.index]?.name,
			via: match.via,
			source: match.source,
			exact: false,
		};
	}
	if (matches.length > 1 && !ambiguous) {
		const first = matches[0]!;
		ambiguous = {
			kind: "ambiguous",
			indexes: matches.map((match) => match.index),
			names: matches.map((match) => states[match.index]?.name ?? "?"),
			value: valueForVia(credential, first.via),
			via: first.via,
		};
	}

	// Last: exact equality of the refresh token, which needs no interpretation at all.
	const refresh = normalize(credential.refresh);
	if (refresh) {
		const matching: number[] = [];
		states.forEach((state, index) => {
			if (state.credential && normalize(state.credential.refresh) === refresh) matching.push(index);
		});
		if (matching.length === 1) {
			const index = matching[0] as number;
			return {
				kind: "match",
				index,
				name: states[index]?.name,
				via: "refresh",
				source: "refresh-token",
				exact: true,
			};
		}
		if (matching.length > 1 && !ambiguous) {
			ambiguous = {
				kind: "ambiguous",
				indexes: matching,
				names: matching.map((i) => states[i]?.name ?? "?"),
				value: refresh,
				via: "refresh",
			};
		}
	}

	if (ambiguous) return ambiguous;

	// No identity matched. Falling back to the active pointer is safe only when
	// BOTH hold:
	//   - the pointer names the very slot being written, so this is not a guess
	//     about some other slot, and
	//   - keygate installed the credential currently in pi, so the pointer and
	//     the live credential describe the same thing.
	// Without the second condition, a credential the user installed by hand would
	// be stamped onto whatever slot happened to be marked active.
	if (!conflicted && activeName !== undefined && expectedName !== undefined && activeName === expectedName && installedByUs) {
		const index = states.findIndex((s) => s.name === activeName);
		if (index >= 0) return { kind: "active-fallback", index, name: activeName };
	}

	if (!installedByUs) {
		return {
			kind: "none",
			reason: "no identifying field resolved, and pi's credential was not installed by keygate",
		};
	}
	if (expectedName === undefined) {
		return { kind: "none", reason: "no identifying field resolved, and no slot was named to fall back to" };
	}
	return {
		kind: "none",
		reason: `no identifying field resolved, and the active slot does not name ${expectedName}`,
	};
}

/** Refuse to overwrite a slot holding a different account (stable identifiers only; refresh rotates). */
export function checkTripwire(args: {
	target: KeyState;
	credential: OAuthCredential;
	identityPath?: string | undefined;
}): { ok: true } | { ok: false; reason: string } {
	const { target, credential, identityPath } = args;
	// An empty slot cannot be clobbered.
	if (!target.credential) return { ok: true };

	if (identityPath) {
		const pick = (from: OAuthCredential): Identity | undefined => {
			const byPath = resolveUserPath(from, identityPath);
			if (byPath) return byPath;
			return detectIdentity(from);
		};
		const incoming = pick(credential);
		const existing = pick(target.credential);
		// Unprovable is not the same as safe to assume. When either side carries no
		// stable identity there is nothing to compare, so the write proceeds — the
		// alternative would block every provider whose credentials are opaque.
		if (!incoming || !existing) return { ok: true };
		if (incoming.value === existing.value) return { ok: true };
		return {
			ok: false,
			reason: `slot "${target.name}" holds a different account identity (via ${existing.via}); the live credential identifies another account (via ${incoming.via})`,
		};
	}

	const comparison = compareCredentialIdentities(target.credential, credential);
	if (comparison.kind === "match" || comparison.kind === "unknown") return { ok: true };
	return {
		ok: false,
		reason: `slot "${target.name}" holds a different account identity (via ${comparison.existingVia}); the live credential identifies another account (via ${comparison.incomingVia})`,
	};
}