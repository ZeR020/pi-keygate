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
 * Identity keys searched inside a decoded payload, most specific first.
 *
 * A human-facing name comes first because it is what the user would recognise,
 * then the stable subject, then provider-specific account fields.
 */
const CLAIM_KEYS = [
	"email",
	"preferred_username",
	"upn",
	"sub",
	"accountId",
	"userID",
	"machineID",
	"projectId",
];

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

/** Best identity obtainable with no configuration: decoded claims, then blob fields. */
export function detectIdentity(credential: OAuthCredential): Identity | undefined {
	for (const field of DECODED_FIELDS) {
		const raw = credential[field];
		if (typeof raw !== "string" || !raw) continue;
		const payload = decodeValue(raw);
		if (typeof payload !== "object" || payload === null) continue;
		for (const key of CLAIM_KEYS) {
			const value = normalize(readPath(payload, key));
			if (value) return { value, source: "token-claim", via: `${field}:${key}` };
		}
	}
	for (const path of BLOB_PATHS) {
		const value = normalize(readPath(credential, path));
		if (value) return { value, source: "credential-field", via: path };
	}
	return undefined;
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

/** Candidate identities for a credential, strongest first. */
function candidates(credential: OAuthCredential, identityPath?: string): Identity[] {
	const list: Identity[] = [];
	if (identityPath) {
		const fromUser = resolveUserPath(credential, identityPath);
		if (fromUser) list.push({ ...fromUser, source: "user-path" });
	}
	const auto = detectIdentity(credential);
	if (auto) list.push(auto);
	// Last: exact equality, which needs no interpretation at all.
	const refresh = normalize(credential.refresh);
	if (refresh) list.push({ value: refresh, source: "refresh-token", via: "refresh" });
	return list;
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

	for (const candidate of candidates(credential, identityPath)) {
		const matching: number[] = [];
		states.forEach((state, index) => {
			if (!state.credential) return;
			if (identityVia(state.credential, candidate.via) === candidate.value) matching.push(index);
		});

		if (matching.length === 1) {
			const index = matching[0] as number;
			return {
				kind: "match",
				index,
				name: states[index]?.name,
				via: candidate.via,
				source: candidate.source,
				exact: candidate.source === "refresh-token",
			};
		}
		if (matching.length > 1 && !ambiguous) {
			// More than one slot shares this value — two logins to the same account,
			// or a coarse field such as a shared projectId. Remember it and keep
			// going: a later candidate (usually the refresh token) may separate them.
			ambiguous = {
				kind: "ambiguous",
				indexes: matching,
				names: matching.map((i) => states[i]?.name ?? "?"),
				value: candidate.value,
				via: candidate.via,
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
	if (activeName !== undefined && expectedName !== undefined && activeName === expectedName && installedByUs) {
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

	const pick = (from: OAuthCredential): Identity | undefined => {
		if (identityPath) {
			const byPath = resolveUserPath(from, identityPath);
			if (byPath) return byPath;
		}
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