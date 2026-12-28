// Provider adapter registry and trigger-gated error classification.
import type {
	ErrorAction,
	ErrorClassification,
	PoolKind,
	ProviderAdapter,
	RotationTriggerReason,
	TriggerPolicy,
} from "./types.ts";

interface ClassifiedError {
	action: ErrorAction;
	status: number;
	reason: string;
	cooldownMs?: number;
	persistentExhaust: boolean;
}

const OVERLOADED_RE = /overloaded/i;
const REFRESH_FAILED_RE = /OAuth refresh failed|token refresh failed|token refresh error|OAuth token request failed|re-?authenticate|refresh[_ ]token|token has been revoked|invalid_grant|token_expired|invalid_client/i;
const REFRESH_TERMINAL_RE = /invalid_grant|invalid_refresh_token|token_expired|refresh_token_expired|refresh_token_invalidated|refresh_token_reused|invalid_client/i;
const REFRESH_TRANSIENT_RE = /ECONN[A-Z0-9_]*|ETIMEDOUT|timed out|fetch failed|network error|\b(?:500|502|503|504)\b|service unavailable/i;
const REFRESH_TERMINAL_STATUS_RE = /\b(?:401|403)\b/;
const BILLING_DEPLETED_RE = /insufficient_quota|insufficient[_\s]+credits?|credit_balance_exhausted|(?:credit|available)\s+balance\s+(?:is\s+)?(?:too\s+low|exhausted|zero|depleted|empty|\$?0+(?:\.0+)?(?![\d.]))|insufficient\s+available\s+balance|no\s+available\s+balance|out\s+of\s+credits?|out of budget|insufficient budget|billing\s+(?:account\s+)?(?:depleted|exhausted|disabled|hard limit)|billing hard limit|account\s+(?:is\s+)?(?:depleted|in arrears)|no\s+credits?\s+(?:remaining|left|available|on\s+(?:your|the)\s+account|in\s+(?:your|the)\s+account|for\s+(?:this|the)\s+(?:request|account))/i;
const TRANSIENT_LIMIT_RE = /(?:requests?|tokens?|queries|calls?)\s*(?:\/|per\s+)(?:min|minute|sec|second|hour|day)|\b(?:rpm|tpm|rpd|tpd)\b|too many requests|rate.?limit/i;

const BILLING_PAYMENT_REQUIRED_RE = /\bpayment required\b/i;
// Informational wording ("no credits were charged", "no payment required") says nothing
// was billed, so it is removed before depletion is read; real wording ("no credits
// remaining", "payment required") has no such verb and stays.
const BILLING_NEGATED_RE = /\bno\s+(?:credits?|payments?|charges?|fees?)\b(?:\s+[A-Za-z]+){0,4}?\s+(?:charged|required|applied|deducted|billed|incurred|debited|used|consumed|spent|taken|collected|assessed)\b/gi;
const OAUTH_USAGE_LIMIT_RE = /quota exceeded|usage limit/i;
const RATE_LIMITED_RE = /rate.?limit|too many requests/i;
const UNAUTHORIZED_RE = /unauthorized|forbidden|invalid_api_key/i;
const GENERIC_402_IGNORE_RE = /economic_hold_exceeded|X-Economic-Hold-Exceeded\s*:\s*true|reserved by in-flight requests|\btemporary hold\b/i;
const STATUS_RES = [
	/^(?:HTTP(?:\/[\d.]+)?\s+)?(400|401|402|403|404|405|408|409|410|412|413|415|422|424|429|500|502|503|504|520|529)\b/i,
	/\bHTTP\s+(400|401|402|403|404|405|408|409|410|412|413|415|422|424|429|500|502|503|504|520|529)\b/i,
	/^[^\n:]{0,100}\((400|401|402|403|404|405|408|409|410|412|413|415|422|424|429|500|502|503|504|520|529)\)\s*:/i,
	/\bstatus(?:\s+code|Code)?["']?\s*[:=]\s*"?(400|401|402|403|404|405|408|409|410|412|413|415|422|424|429|500|502|503|504|520|529)\b/i,
];
const NW_REQUEST_TOO_LARGE_RE = /tpm_uncached_request_too_large/i;
const NW_FLEET_CAPACITY_RE = /fleet_capacity|model_overloaded/i;
const NW_IGNORE_RE = /economic_hold_exceeded|X-Economic-Hold-Exceeded\s*:\s*true|reserved by in-flight requests|session allowance exhausted|exceeds request allowance/i;
const NW_QUOTA_RE = /credit_balance_exhausted|insufficient budget|api key allowance reached|payment required/i;
const FW_LOW_BALANCE_RE = /\bbalance\s+is\s+running\s+low\b|\brequests\s+are\s+rate[ -]limited\b/i;
const FW_EMPTY_RE = /\b(?:credits?|balance)\s+(?:(?:is|are)\s+)?(?:depleted|exhausted|zero|empty)\b/i;
const FW_SUSPENDED_RE = /Account (?:\S+ )?is suspended/i;
const CODEX_USAGE_LIMIT_RE = /usage_limit_reached|spend_limit_reached|usage_not_included|credit_balance_exhausted|organization_usage_limit_exceeded|(?:api_key|project|organization)_spend_limit_exceeded|billing_not_active|billing_hard_limit_reached|insufficient_quota|exceeded your current quota|You have hit your ChatGPT usage limit/i;
const OPENAI_SUBSCRIPTION_LIMIT_RE = /subscription_sharing_(?:workplace_individual_)?usage_limit_exceeded/i;
const OPENAI_BILLING_LIMIT_RE = /credit_balance_exhausted|billing_not_active|(?:api_key|project|organization)_spend_limit_exceeded|organization_usage_limit_exceeded|billing_hard_limit_reached|insufficient_quota|exceeded your current quota/i;
const OPENAI_POLICY_403_RE = /subscription_sharing_user_not_eligible|subscription_sharing_route_not_supported|chatpass_v2_scope_not_authorized|chatpass_v2_invalid_authorization_context|unsupported_country_region_territory|country(?:\s*\/\s*|\s*,\s*|\s+(?:or\s+)?)region(?:\s*,?\s*or\s+territory)?\s+not\s+supported/i;
const DEEPSEEK_BALANCE_RE = /insufficient[_\s]+balance/i;
const DEEPSEEK_AUTH_RE = /authentication fails|authentication_error/i;
const DEEPSEEK_RATE_LIMIT_RE = /rate_limit_reached/i;
const DEEPSEEK_OVERLOADED_RE = /overloaded_error|server_overloaded|server overloaded|server is busy/i;

const parseStatus = (msg: string): number => {
	for (const pattern of STATUS_RES) {
		const match = msg.match(pattern);
		if (match) return Number(match[1]);
	}
	return 0;
};

/**
 * Explicit depletion evidence. Informational wording is removed first, and inside a 429
 * "payment required" is only the 402 reason phrase quoted by a rate-limit message, never
 * proof of a spent balance.
 */
const billingDepleted = (msg: string, status: number): boolean => {
	const text = msg.replace(BILLING_NEGATED_RE, " ");
	return BILLING_DEPLETED_RE.test(text) || (status !== 429 && BILLING_PAYMENT_REQUIRED_RE.test(text));
};

const makeResult = (
	action: ErrorAction,
	status: number,
	reason: string,
	poolKind: PoolKind,
	cooldownMs?: number,
): ClassifiedError => ({
	action,
	status,
	reason,
	...(cooldownMs !== undefined ? { cooldownMs } : {}),
	persistentExhaust: action === "quota" && poolKind === "keys",
});

const parseCodexCooldown = (msg: string): number | undefined => {
	const now = Date.now();
	let cooldown: number | undefined;
	const bump = (candidate: number | undefined) => {
		if (candidate !== undefined && Number.isFinite(candidate) && candidate > 0) {
			cooldown = cooldown === undefined ? candidate : Math.max(cooldown, candidate);
		}
	};

	const resetsAt = msg.match(/resets_at"?\s*[:=]\s*"?([^",}\s]+)/i);
	if (resetsAt?.[1]) {
		const raw = resetsAt[1];
		if (/^\d+$/.test(raw)) {
			const value = Number(raw);
			bump((raw.length >= 13 || value > 1e12 ? value : value * 1000) - now);
		} else {
			const parsed = Date.parse(raw);
			if (Number.isFinite(parsed)) bump(parsed - now);
		}
	}

	const resetsIn = msg.match(/resets_in_seconds"?\s*[:=]\s*"?(\d+(?:\.\d+)?)/i);
	if (resetsIn?.[1]) bump(Number(resetsIn[1]) * 1000);

	const retry = msg.match(/Try again in\s*~?\s*(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i);
	if (retry?.[1] && retry[2]) {
		const unit = retry[2].toLowerCase();
		const unitMs =
			unit.startsWith("ms") || unit.startsWith("milli")
				? 1
				: unit.startsWith("h")
					? 3_600_000
					: unit.startsWith("m")
						? 60_000
						: 1_000;
		bump(Number(retry[1]) * unitMs);
	}
	return cooldown;
};

const RIVER: ProviderAdapter = {
	id: "river",
	allowKeysOverStoredOAuth: true,
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		if (status === 402) return makeResult("quota", 402, "402 credits depleted", poolKind);
		if (status === 503) return makeResult("overloaded", 503, "provider overloaded", poolKind);
		if (status === 429) return makeResult("rate-limited", 429, "429 rate limited", poolKind);
		if (status === 401 || status === 403) return makeResult("unauthorized", status, `${status} unauthorized`, poolKind);
		// Status-loss fallbacks for stripped/streamed River error bodies.
		if (status === 0) {
			if (/insufficient_funds/i.test(msg)) return makeResult("quota", 402, "credits depleted", poolKind);
			if (/invalid api key|missing or invalid authorization header/i.test(msg)) {
				return makeResult("unauthorized", 401, "401 unauthorized", poolKind);
			}
		}
		return undefined;
	},
};

const NEURALWATT: ProviderAdapter = {
	id: "neuralwatt",
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		if (NW_REQUEST_TOO_LARGE_RE.test(msg)) return makeResult("ignore", status || 429, "non-retryable oversized request", poolKind);
		if (NW_FLEET_CAPACITY_RE.test(msg)) return makeResult("overloaded", status || 503, "provider capacity overload", poolKind);
		if (status === 429 || status === 503) return makeResult("rate-limited", status, `${status} rate limited`, poolKind);
		if (status === 401 || status === 403) return makeResult("unauthorized", status, `${status} unauthorized`, poolKind);
		// 429 always wins above; holds and session/request caps are temporary, not dead keys.
		if (status === 402) {
			if (NW_IGNORE_RE.test(msg)) return makeResult("ignore", 402, "temporary hold or scoped allowance", poolKind);
			return makeResult("quota", 402, "402 credit balance exhausted", poolKind);
		}
		if (NW_IGNORE_RE.test(msg)) return makeResult("ignore", status, "temporary hold or scoped allowance", poolKind);
		// Negated/informational wording ("no payment required") is not depletion evidence.
		if (NW_QUOTA_RE.test(msg.replace(BILLING_NEGATED_RE, " "))) return makeResult("quota", status || 402, "credit balance exhausted", poolKind);
		return undefined;
	},
};

const FIREWORKS: ProviderAdapter = {
	id: "fireworks",
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		if (status === 402) {
			// Fireworks also uses billing_error for throttling accounts with credits left.
			if (FW_LOW_BALANCE_RE.test(msg) && !FW_EMPTY_RE.test(msg) && !BILLING_DEPLETED_RE.test(msg)) {
				return makeResult("rate-limited", 402, "402 low balance — rate limited", poolKind);
			}
			return makeResult("quota", 402, "402 credits depleted", poolKind);
		}
		if (status === 412) {
			if (FW_SUSPENDED_RE.test(msg)) return makeResult("quota", 412, "412 account suspended", poolKind);
			return makeResult("ignore", 412, "ignored 412 precondition", poolKind);
		}
		if (status === 429 || status === 503) return makeResult("rate-limited", status, `${status} rate limited`, poolKind);
		if (status === 401 || status === 403) return makeResult("unauthorized", status, `${status} unauthorized`, poolKind);
		return undefined;
	},
};

const OPENAI_CODEX: ProviderAdapter = {
	id: "openai-codex",
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		if (OPENAI_POLICY_403_RE.test(msg)) return makeResult("ignore", status || 403, "policy or region restriction", poolKind);
		if (CODEX_USAGE_LIMIT_RE.test(msg)) {
			return makeResult("quota", status || 429, "ChatGPT usage limit reached", poolKind, parseCodexCooldown(msg));
		}
		if (status === 429) return makeResult("rate-limited", 429, "429 rate limited", poolKind);
		if (status === 401 || status === 403) return makeResult("unauthorized", status, `${status} unauthorized`, poolKind);
		if (/rate_limit_exceeded/i.test(msg)) return makeResult("rate-limited", status || 429, "rate limited", poolKind);
		return undefined;
	},
};

const OPENAI: ProviderAdapter = {
	id: "openai",
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		if (OPENAI_POLICY_403_RE.test(msg)) return makeResult("ignore", status || 403, "policy or region restriction", poolKind);
		if (status === 429) {
			if (OPENAI_SUBSCRIPTION_LIMIT_RE.test(msg)) {
				return makeResult("quota", 429, "ChatGPT subscription usage limit reached", poolKind);
			}
			if (OPENAI_BILLING_LIMIT_RE.test(msg)) return makeResult("quota", 429, "429 insufficient quota", poolKind);
			return makeResult("rate-limited", 429, "429 rate limited", poolKind);
		}
		if (OPENAI_SUBSCRIPTION_LIMIT_RE.test(msg)) {
			return makeResult("quota", status || 429, "ChatGPT subscription usage limit reached", poolKind);
		}
		if (OPENAI_BILLING_LIMIT_RE.test(msg)) {
			return makeResult("quota", status || 429, "insufficient quota", poolKind);
		}
		if (status === 401 || status === 403) return makeResult("unauthorized", status, `${status} unauthorized`, poolKind);
		return undefined;
	},
};

const DEEPSEEK: ProviderAdapter = {
	id: "deepseek",
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		if (status === 403) return makeResult("ignore", 403, "403 permission or policy error", poolKind);
		if (status === 402) return makeResult("quota", 402, "402 insufficient balance", poolKind);
		if (status === 401) return makeResult("unauthorized", 401, "401 unauthorized", poolKind);
		if (status === 429) return makeResult("rate-limited", 429, "429 rate limited", poolKind);
		if (status === 503) return makeResult("overloaded", 503, "503 server overloaded", poolKind);
		// Status-loss fallbacks for stripped/streamed DeepSeek error bodies.
		if (status === 0) {
			if (DEEPSEEK_BALANCE_RE.test(msg)) return makeResult("quota", 402, "insufficient balance", poolKind);
			if (DEEPSEEK_AUTH_RE.test(msg)) return makeResult("unauthorized", 401, "authentication failed", poolKind);
			if (DEEPSEEK_RATE_LIMIT_RE.test(msg)) return makeResult("rate-limited", 429, "rate limit reached", poolKind);
			if (DEEPSEEK_OVERLOADED_RE.test(msg)) return makeResult("overloaded", 503, "server overloaded", poolKind);
		}
		return undefined;
	},
};

const ADAPTERS: readonly ProviderAdapter[] = [RIVER, NEURALWATT, FIREWORKS, OPENAI_CODEX, OPENAI, DEEPSEEK];
const ADAPTER_BY_ID = new Map<string, ProviderAdapter>();
for (const adapter of ADAPTERS) {
	ADAPTER_BY_ID.set(adapter.id.toLowerCase(), adapter);
	for (const alias of adapter.aliases ?? []) ADAPTER_BY_ID.set(alias.toLowerCase(), adapter);
}

export function getProviderAdapter(providerId: string): ProviderAdapter | undefined {
	if (!providerId) return undefined;
	return ADAPTER_BY_ID.get(providerId.trim().toLowerCase());
}

export function shouldAllowKeysOverStoredOAuth(providerId: string, takeoverOAuth: boolean): boolean {
	return takeoverOAuth === true || getProviderAdapter(providerId)?.allowKeysOverStoredOAuth === true;
}

const TRIGGER_FIELD: Partial<Record<ErrorAction, keyof TriggerPolicy>> = {
	quota: "quota",
	"rate-limited": "rateLimit",
	unauthorized: "authError",
	"refresh-failed": "refreshFailed",
};

const normalize = (classification: ErrorClassification, poolKind: PoolKind): ClassifiedError => ({
	action: classification.action,
	status: classification.status,
	reason: classification.reason ?? classification.action,
	...(classification.cooldownMs !== undefined ? { cooldownMs: classification.cooldownMs } : {}),
	persistentExhaust: classification.action === "quota" && poolKind === "keys",
});

const gate = (classification: ClassifiedError, triggers: TriggerPolicy): ClassifiedError => {
	const field = TRIGGER_FIELD[classification.action];
	if (!field || triggers[field]) return classification;
	return { ...classification, action: "ignore", persistentExhaust: false };
};

const customResult = (reason: RotationTriggerReason, msg: string, poolKind: PoolKind): ClassifiedError => {
	const parsed = parseStatus(msg);
	const status =
		reason === "rate-limited"
			? 429
			: reason === "unauthorized"
				? parsed === 401 || /\b401\b/.test(msg)
					? 401
					: 403
				: parsed || 402;
	return makeResult(reason, status, `custom trigger matched (${reason})`, poolKind);
};

export function classifyProviderError(args: {
	providerId: string;
	poolKind: PoolKind;
	errorMessage: string;
	triggers: TriggerPolicy;
	customTriggers?: ReadonlyArray<{ reason: RotationTriggerReason; pattern: RegExp }>;
}): {
	action: ErrorAction;
	status: number;
	reason: string;
	cooldownMs?: number;
	persistentExhaust: boolean;
} {
	const { providerId, poolKind, triggers, customTriggers } = args;
	const msg = args.errorMessage ?? "";
	const status = parseStatus(msg);

	if (status === 529 || OVERLOADED_RE.test(msg)) {
		return makeResult("overloaded", status || 529, "provider overloaded", poolKind);
	}
	if (poolKind === "oauth" && REFRESH_FAILED_RE.test(msg)) {
		const terminal = REFRESH_TERMINAL_RE.test(msg) || REFRESH_TERMINAL_STATUS_RE.test(msg);
		if (!terminal && REFRESH_TRANSIENT_RE.test(msg)) {
			return makeResult("ignore", status, "transient OAuth refresh failure", poolKind);
		}
		return gate(makeResult("refresh-failed", status === 401 ? 401 : 403, "OAuth refresh failed", poolKind), triggers);
	}

	const providerResult = getProviderAdapter(providerId)?.classifyError(msg, poolKind);
	let ignoredProvider: ClassifiedError | undefined;
	if (providerResult) {
		const normalized = normalize(providerResult, poolKind);
		if (normalized.action !== "ignore") return gate(normalized, triggers);
		ignoredProvider = normalized;
	}

	const custom = customTriggers?.find((trigger) => {
		const pattern = trigger.pattern;
		if (pattern.global || pattern.sticky) pattern.lastIndex = 0;
		return pattern.test(msg);
	});
	if (custom) return customResult(custom.reason, msg, poolKind);
	if (ignoredProvider) return ignoredProvider;

	if (status === 402 && GENERIC_402_IGNORE_RE.test(msg)) {
		return makeResult("ignore", 402, "temporary hold", poolKind);
	}
	// Generic split: explicit billing depletion is persistent; transient RPM/TPM
	// and rate-limit wording wins over generic "plan and billing details" advice.
	const depleted = billingDepleted(msg, status);
	if (status === 429 && TRANSIENT_LIMIT_RE.test(msg) && !depleted) {
		return gate(makeResult("rate-limited", 429, "rate limited", poolKind), triggers);
	}
	if (depleted || status === 402) {
		return gate(makeResult("quota", status || 402, "billing depleted", poolKind), triggers);
	}
	if (OAUTH_USAGE_LIMIT_RE.test(msg)) {
		if (poolKind === "oauth") {
			return gate(makeResult("quota", status || 429, "usage limit reached", poolKind), triggers);
		}
		if (status === 429) return gate(makeResult("rate-limited", 429, "429 rate limited", poolKind), triggers);
	}
	if (status === 429 || RATE_LIMITED_RE.test(msg)) {
		return gate(makeResult("rate-limited", status || 429, "rate limited", poolKind), triggers);
	}
	if (status === 401 || status === 403 || UNAUTHORIZED_RE.test(msg)) {
		const authStatus = status === 401 ? 401 : 403;
		return gate(makeResult("unauthorized", authStatus, `${authStatus} unauthorized`, poolKind), triggers);
	}
	return makeResult("ignore", status, "unrecognized error", poolKind);
}
