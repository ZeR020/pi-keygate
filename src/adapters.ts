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
const REFRESH_FAILED_RE = /OAuth refresh failed|token refresh failed|token refresh error|OAuth token request failed|token has been revoked|invalid_grant|invalid_client/i;
const REFRESH_WRAPPER_RE = /OAuth refresh failed|token refresh failed|token refresh error|OAuth token request failed/i;
const REFRESH_TERMINAL_RE = /invalid_grant|invalid_refresh_token|refresh_token_expired|refresh_token_invalidated|refresh_token_reused|invalid_client/i;
const REFRESH_TRANSIENT_RE = /ECONN[A-Z0-9_]*|ETIMEDOUT|timed out|fetch failed|network error|\b(?:429|500|502|503|504)\b|service unavailable/i;
const REFRESH_TERMINAL_STATUS_RE = /\b(?:401|403)\b/;
const BILLING_DEPLETED_RE = /insufficient_quota|insufficient[_\s]+credits?|insufficient[_\s]+balance|credit_balance_exhausted|(?:credit|available)\s+balance\s+(?:is\s+)?(?:too\s+low|exhausted|zero|depleted|empty|\$?0+(?:\.0+)?(?![\d.]))|insufficient\s+available\s+balance|no\s+available\s+balance|out\s+of\s+(?:credits?|budget)|insufficient\s+budget|billing\s+(?:account\s+)?(?:depleted|exhausted|disabled|hard\s+limit)|billing\s+hard\s+limit|account\s+(?:is\s+)?(?:depleted|in\s+arrears)|no\s+credits?\s+(?:remaining|left|available|on\s+(?:your|the)\s+account|in\s+(?:your|the)\s+account|for\s+(?:this|the)\s+(?:request|account))/i;
const TRANSIENT_LIMIT_RE = /(?:requests?|tokens?|queries|calls?)\s*(?:\/|per\s+)(?:min|minute|sec|second|hour|day)|\b(?:rpm|tpm|rpd|tpd)\b|too many requests|rate.?limit/i;

const BILLING_PAYMENT_REQUIRED_RE = /\bpayment required\b/i;
// Informational wording ("no credits were charged", "no payment required") says nothing
// was billed, so it is removed before depletion is read; real wording ("no credits
// remaining", "payment required") has no such verb and stays.
const BILLING_NEGATED_RE = /\bno\s+(?:credits?|payments?|charges?|fees?)\b(?:\s+[A-Za-z]+){0,4}?\s+(?:charged|required|applied|deducted|billed|incurred|debited|used|consumed|spent|taken|collected|assessed)\b/gi;
const BILLING_NOT_DEPLETED_RE = /\b(?:not|never|no|without|isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+(?:(?:an?|the|due\s+to|caused\s+by|because\s+of)\s+){0,2}(?:insufficient_quota|insufficient[_\s]+credits?|insufficient[_\s]+balance|credit_balance_exhausted|(?:credit|available)\s+balance\s+(?:is\s+)?(?:too\s+low|exhausted|zero|depleted|empty|\$?0+(?:\.0+)?(?![\d.]))|insufficient\s+available\s+balance|no\s+available\s+balance|out\s+of\s+(?:credits?|budget)|insufficient\s+budget|billing\s+(?:account\s+)?(?:depleted|exhausted|disabled|hard\s+limit)|billing\s+hard\s+limit|account\s+(?:is\s+)?(?:depleted|in\s+arrears)|no\s+credits?\s+(?:remaining|left|available|on\s+(?:your|the)\s+account|in\s+(?:your|the)\s+account|for\s+(?:this|the)\s+(?:request|account))|payment[_\s]+required)\b/gi;
const STRUCTURED_DEPLETION_RE = /\b(?:insufficient_quota|insufficient_funds|credit_balance_exhausted|insufficient_balance|billing_hard_limit_reached|billing_not_active)\b/i;
const OAUTH_USAGE_LIMIT_RE = /quota exceeded|usage limit/i;
const RATE_LIMITED_RE = /rate.?limit|too many requests/i;
const UNAUTHORIZED_RE = /unauthorized|forbidden|invalid_api_key/i;
const GENERIC_402_IGNORE_RE = /economic_hold_exceeded|X-Economic-Hold-Exceeded\s*:\s*true|reserved by in-flight requests|\btemporary hold\b|requires more credits|fewer max_tokens|can only afford/i;
const STATUS_RES = [
	/^(?:HTTP(?:\/[\d.]+)?\s+)?(400|401|402|403|404|405|408|409|410|412|413|415|422|424|429|500|502|503|504|520|524|529)\b/i,
	/\bHTTP\s+(400|401|402|403|404|405|408|409|410|412|413|415|422|424|429|500|502|503|504|520|524|529)\b/i,
	/^[^\n:]{0,100}\((400|401|402|403|404|405|408|409|410|412|413|415|422|424|429|500|502|503|504|520|524|529)\)\s*:/i,
	/\bstatus(?:\s+code|Code)?["']?\s*[:=]\s*"?(400|401|402|403|404|405|408|409|410|412|413|415|422|424|429|500|502|503|504|520|524|529)\b/i,
];
const NW_REQUEST_TOO_LARGE_RE = /tpm_uncached_request_too_large/i;
const NW_FLEET_CAPACITY_RE = /fleet_capacity|model_overloaded/i;
const NW_IGNORE_RE = /economic_hold_exceeded|X-Economic-Hold-Exceeded\s*:\s*true|reserved by in-flight requests|session allowance exhausted|exceeds request allowance/i;
const NW_QUOTA_RE = /credit_balance_exhausted|insufficient budget|payment required/i;
const NW_SCOPED_CAP_RE = /api key allowance reached|session spending cap|monthly overage spending limit/i;
const FW_LOW_BALANCE_RE = /\bbalance\s+is\s+(?:running\s+|getting\s+)?low\b|\brequests\s+(?:are|may\s+be)(?:\s+being)?\s+rate[ -]limited\b/i;
const FW_EMPTY_RE = /\b(?:(?:credits?|balance)\s+(?:(?:is|are|has\s+been|have\s+been)\s+)?(?:depleted|exhausted|zero|empty|\$?0+(?:\.0+)?(?![\d.]))|no\s+credits?\s+(?:remaining|left|available))\b/i;
const FW_SUSPENDED_RE = /Account (?:\S+ )?is suspended/i;
const CODEX_USAGE_LIMIT_RE = /usage_limit_reached|spend_limit_reached|usage_not_included|credit_balance_exhausted|organization_usage_limit_exceeded|(?:api_key|project|organization)_spend_limit_exceeded|billing_not_active|billing_hard_limit_reached|insufficient_quota|exceeded your current quota|You have hit your ChatGPT usage limit/i;
const OPENAI_SUBSCRIPTION_LIMIT_RE = /subscription_sharing_(?:workplace_individual_)?usage_limit_exceeded/i;
const OPENAI_BILLING_LIMIT_RE = /credit_balance_exhausted|billing_not_active|insufficient_quota|exceeded your current quota/i;
const OPENAI_SCOPED_CAP_RE = /(?:api_key|project|organization)_spend_limit_exceeded|organization_usage_limit_exceeded|subscription_sharing_(?:workplace_individual_)?usage_limit_exceeded|billing_hard_limit_reached/i;
const OPENAI_POLICY_403_RE = /subscription_sharing_user_not_eligible|subscription_sharing_route_not_supported|chatpass_v2_scope_not_authorized|chatpass_v2_invalid_authorization_context|unsupported_country_region_territory|country(?:\s*\/\s*|\s*,\s*|\s+(?:or\s+)?)region(?:\s*,?\s*or\s+territory)?\s+not\s+supported/i;
const DEEPSEEK_BALANCE_RE = /insufficient[_\s]+balance/i;
const DEEPSEEK_AUTH_RE = /authentication fails|authentication_error/i;
const DEEPSEEK_RATE_LIMIT_RE = /rate_limit_reached/i;
const DEEPSEEK_OVERLOADED_RE = /overloaded_error|server_overloaded|server overloaded|server is busy/i;
const ANTHROPIC_SPEND_LIMIT_RE = /enforced_spend_limit_reached|contract_spend_limit_reached/i;
const ANTHROPIC_USAGE_LIMIT_RE = /You have reached your specified API usage limits|workspace API usage limits/i;
const ANTHROPIC_BALANCE_LOW_RE = /credit balance is too low/i;
const ANTHROPIC_CORS_RE = /CORS requests are not allowed for this Organization/i;
const ANTHROPIC_AUTH_RE = /authentication_error|invalid x-api-key|x-api-key header is required|OAuth access token is (?:invalid|expired)/i;
const ANTHROPIC_POLICY_403_RE = /linked_billing_required|user_profile_billing_not_authorized|user_profile_not_billable|organization_media_urls_disabled|sandbox_egress_restricted/i;
const OVERLOADED_ERROR_RE = /overloaded_error/i;

const OR_ERROR_TYPE_RE = /"error_type"\s*:\s*"([^"]+)"/;
const OR_LIMIT_SOURCE_RE = /"limit_source"\s*:\s*"([^"]+)"/;
const OR_REASON_RE = /"reason"\s*:\s*"([^"]+)"/;
const OR_PROVIDER_CODE_RE = /"provider_code"\s*:\s*(?:"([^"]+)"|(\d+))/;
const OR_IGNORE_402_RE = /openrouter_in_flight_budget|in_flight_budget_exhausted|weight_exceeds_budget|requires more credits|fewer max_tokens|can only afford/i;
const OR_KEY_LIMIT_RE = /openrouter_key_limit/i;
const OR_RESETS_AT_RE = /"resets_at"\s*:\s*(?:"(?!null)[^"]+"|\d+)|\bresets\s+\d{4}-\d{2}-\d{2}T|\bresets\s+(?:daily|weekly|monthly|hourly|tomorrow|in\s+\d+)\b/i;
const OR_MESSAGE_RESET_RE = /\bresets\s+(\d{4}-\d{2}-\d{2}T[^\s,}"']+)/i;
const OR_STATUSLESS_AUTH_RE = /\bauthentication(?:_error)?\b|Invalid API key|User not found\.|No API key in the Authorization header|Missing Authentication header|API key expired|Malformed authentication credential|No cookie auth credentials found/i;
const OR_STATUSLESS_QUOTA_RE = /\bpayment_required\b|\bbilling_error\b|Insufficient credits/i;
const OR_STATUSLESS_RATE_RE = /\brate_limit_(?:exceeded|error)\b/i;
const OR_OVERLOAD_RE = /provider_overloaded|overloaded_error/i;
const OR_ROUTING_503_RE = /no available model provider|routing requirements|no eligible (?:model )?(?:provider|endpoint)|no endpoints found/i;
const OR_NON_RETRYABLE_429_RE = /X-Should-Retry["']?\s*[:=]\s*["']?false\b|request[-_ ]too[-_ ]large|\brequest\s+(?:is\s+)?(?:too\s+large|larger\s+than)\b|\brequest\s+cannot\s+fit\b|"retry_after_seconds"\s*:\s*null\b/i;
const OR_IGNORE_STATUSES = new Set([400, 404, 408, 412, 413, 422, 500, 502, 504, 524]);

const GOOGLE_CODE_RE = /"code"\s*:\s*(?:(\d{3})|"([^"]+)")/;
const GOOGLE_STATUS_FIELD_RE = /"status"\s*:\s*"([^"]+)"/;
const GOOGLE_REASON_RE = /"reason"\s*:\s*"([^"]+)"/;
const GOOGLE_QUOTA_RE = /"(?:quotaId|quotaMetric)"\s*:\s*"([^"]+)"/;
const GOOGLE_RETRY_DELAY_FIELD_RE = /"retryDelay"\s*:\s*"([^"]+)"/;
const GOOGLE_PREFIX_STATUS_RE = /got status:\s*([A-Z_]+)/i;
const GOOGLE_PER_DAY_RE = /PerDay|daily quota/i;
const GOOGLE_API_KEY_INVALID_RE = /API_KEY_INVALID|API key not valid/i;
const GOOGLE_LEAKED_OR_BLOCKED_RE = /reported as leaked|API_KEY_[A-Z_]*BLOCKED/i;
const GOOGLE_FREE_TIER_VERIFICATION_RE = /FREE_TIER_VERIFICATION_REQUIRED/i;
const GOOGLE_FREE_TIER_COUNTRY_RE = /free tier is not available in your country/i;
const GOOGLE_PREPAY_DEPLETED_RE = /prepayment credits are depleted|prepay credit balance is depleted/i;
const GOOGLE_MONTHLY_CAP_RE = /monthly spending cap/i;
const GOOGLE_LIMIT_ZERO_RE = /limit["']?\s*:\s*0\b/i;
const GOOGLE_BILLING_OR_DENIED_RE = /billing account has a payment|denied access/i;
const GOOGLE_OVERLOAD_RE = /experiencing high demand|overloaded/i;
const GOOGLE_IGNORE_STATUSES = new Set([400, 404, 408, 409, 499, 500, 501, 502, 504]);
const GOOGLE_CODE_STATUS: Record<string, number> = {
	invalid_request: 400,
	failed_precondition: 400,
	authentication: 401,
	payment_required: 402,
	permission_denied: 403,
	not_found: 404,
	model_not_found: 404,
	rate_limit_exceeded: 429,
	quota_exceeded: 429,
	too_many_requests: 429,
	api_error: 500,
	service_unavailable: 503,
	deadline_exceeded: 504,
};
const GOOGLE_GRPC_STATUS: Record<string, number> = {
	INVALID_ARGUMENT: 400,
	FAILED_PRECONDITION: 400,
	UNAUTHENTICATED: 401,
	PERMISSION_DENIED: 403,
	NOT_FOUND: 404,
	ALREADY_EXISTS: 409,
	ABORTED: 409,
	CANCELLED: 499,
	UNKNOWN: 500,
	INTERNAL: 500,
	UNIMPLEMENTED: 501,
	RESOURCE_EXHAUSTED: 429,
	UNAVAILABLE: 503,
	DEADLINE_EXCEEDED: 504,
};
const GOOGLE_DURATION_RE = /^(\d+(?:\.\d+)?)s$/;
const GOOGLE_RETRY_IN_MSG_RE = /Please retry in\s+(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|s)\b/i;
const GOOGLE_MAX_RETRY_MS = 60 * 60 * 1000;
const GOOGLE_MAX_DAILY_MS = 24 * 60 * 60 * 1000;
let pacificTimeFormat: Intl.DateTimeFormat | undefined;
const getPacificTimeFormat = (): Intl.DateTimeFormat =>
	(pacificTimeFormat ??= new Intl.DateTimeFormat("en-US", {
		timeZone: "America/Los_Angeles",
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}));
const CODEX_MAX_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const IMPLAUSIBLE_RESET_MS = 365 * 24 * 60 * 60 * 1000;

const XAI_BILLING_RE = /(?:used|exhausted|depleted)\s+(?:all\s+)?(?:your\s+|the\s+|its\s+)?available\s+credits|run(?:ning)?\s+out\s+of\s+(?:available\s+)?(?:credits?|resources)|(?:have|has)?\s*(?:run\s+)?out\s+of\s+credits?|free-usage-exhausted|doesn['’]?t\s+have\s+any\s+credits|does\s+not\s+have\s+any\s+credits/i;
const XAI_PERIODIC_CAP_RE = /\bmonthly\s+spending\s+limit\b|(?:reached|exceeded|hit)\s+(?:your\s+|its\s+|the\s+)?(?:monthly\s+)?spending\s+limit|monthly\s+spending\s+limit\s+(?:reached|exceeded)|personal-team-blocked:spending-limit|spending\s+limit\s+reached/i;
const XAI_INVALID_KEY_RE = /incorrect api key|invalid api key/i;
const XAI_ZERO_RPM_RE = /Requests per Minute\s*\(actual\/limit\)\s*:\s*0\s*\/\s*0/i;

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
const isBillingStatus = (status: number): boolean => status === 0 || status === 402 || status === 429;

const stripBillingNegations = (msg: string): string =>
	msg.replace(BILLING_NEGATED_RE, " ").replace(BILLING_NOT_DEPLETED_RE, " ");

const billingDepleted = (msg: string, status: number): boolean => {
	if (!isBillingStatus(status)) return false;
	const text = stripBillingNegations(msg);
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
			const clamped = Math.min(candidate, CODEX_MAX_COOLDOWN_MS);
			cooldown = cooldown === undefined ? clamped : Math.max(cooldown, clamped);
		}
	};

	const resetsAt = msg.match(/resets_at"?\s*[:=]\s*"?([^",}\s]+)/i);
	if (resetsAt?.[1]) {
		const raw = resetsAt[1];
		if (/^\d+$/.test(raw)) {
			if (raw.length <= 13) {
				const value = Number(raw);
				const ms = raw.length >= 13 || value > 1e12 ? value : value * 1000;
				const delta = ms - now;
				if (delta > 0 && delta <= IMPLAUSIBLE_RESET_MS) bump(delta);
			}
		} else {
			const parsed = Date.parse(raw);
			const delta = parsed - now;
			if (Number.isFinite(delta) && delta > 0 && delta <= IMPLAUSIBLE_RESET_MS) bump(delta);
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

	const regain = msg.match(/regain access on\s+(\d{4}-\d{2}-\d{2})(?:\s+at\s+(\d{2}:\d{2})(?::(\d{2}))?(?:\s+([A-Z]{2,5}))?)?/i);
	if (regain?.[1]) {
		const time = regain[2] ? `${regain[2]}${regain[3] ? `:${regain[3]}` : ""}` : "00:00";
		const zone = regain[4] ? ` ${regain[4].toUpperCase()}` : "";
		const parsed = Date.parse(`${regain[1]} ${time}${zone}`);
		const delta = parsed - now;
		if (Number.isFinite(delta) && delta > 0 && delta <= IMPLAUSIBLE_RESET_MS) bump(delta);
	}

	const proseResetsIn = msg.match(/\bresets\s+in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\b/i);
	if (proseResetsIn?.[1] && proseResetsIn[2]) {
		const unit = proseResetsIn[2].toLowerCase();
		const unitMs =
			unit.startsWith("ms") || unit.startsWith("milli")
				? 1
				: unit.startsWith("d")
					? 86_400_000
					: unit.startsWith("h")
						? 3_600_000
						: unit.startsWith("m")
							? 60_000
							: 1_000;
		bump(Number(proseResetsIn[1]) * unitMs);
	}
	return cooldown;
};

type JsonObject = Record<string, unknown>;
const asJsonObject = (value: unknown): JsonObject | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;

const readJsonField = (msg: string, pattern: RegExp): string => {
	const match = msg.match(pattern);
	return match?.[1] ?? match?.[2] ?? "";
};

const parseOpenRouterReset = (msg: string): number | undefined => {
	const fromJson = parseCodexCooldown(msg);
	if (fromJson !== undefined) return fromJson;
	const match = msg.match(OR_MESSAGE_RESET_RE);
	if (!match?.[1]) return undefined;
	let raw = match[1];
	while (raw.endsWith(".") || raw.endsWith(";")) raw = raw.slice(0, -1);
	const parsed = Date.parse(raw);
	const delta = parsed - Date.now();
	return Number.isFinite(delta) && delta > 0 && delta <= IMPLAUSIBLE_RESET_MS ? Math.min(delta, CODEX_MAX_COOLDOWN_MS) : undefined;
};

interface PacificParts {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}
const readPacificParts = (instant: number): PacificParts => {
	const parts = getPacificTimeFormat().formatToParts(new Date(instant));
	let year = 0;
	let month = 0;
	let day = 0;
	let hour = 0;
	let minute = 0;
	let second = 0;
	for (const part of parts) {
		if (part.type === "year") year = Number(part.value);
		else if (part.type === "month") month = Number(part.value);
		else if (part.type === "day") day = Number(part.value);
		else if (part.type === "hour") hour = Number(part.value) % 24;
		else if (part.type === "minute") minute = Number(part.value);
		else if (part.type === "second") second = Number(part.value);
	}
	return { year, month, day, hour, minute, second };
};

const nextPacificMidnightCooldown = (): number => {
	const now = Date.now();
	const parts = readPacificParts(now);
	const offsetNow =
		Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
		Math.floor(now / 1000) * 1000;
	const targetLocal = Date.UTC(parts.year, parts.month - 1, parts.day + 1, 0, 0, 0);
	let target = targetLocal - offsetNow;
	for (let i = 0; i < 2; i++) {
		const targetParts = readPacificParts(target);
		const offsetTarget =
			Date.UTC(targetParts.year, targetParts.month - 1, targetParts.day, targetParts.hour, targetParts.minute, targetParts.second) -
			Math.floor(target / 1000) * 1000;
		const adjusted = targetLocal - offsetTarget;
		if (adjusted === target) break;
		target = adjusted;
	}
	return Math.min(Math.max(target - now, 1000), GOOGLE_MAX_DAILY_MS);
};

const parseGoogleRetryCooldown = (retryDelay: string, msg: string): number | undefined => {
	let seconds: number | undefined;
	const delayField = retryDelay || msg.match(GOOGLE_RETRY_DELAY_FIELD_RE)?.[1] || "";
	const duration = delayField.match(GOOGLE_DURATION_RE);
	if (duration?.[1]) {
		seconds = Number(duration[1]);
	} else {
		const retry = msg.match(GOOGLE_RETRY_IN_MSG_RE);
		if (retry?.[1]) {
			const unit = retry[2]?.toLowerCase() ?? "s";
			seconds = Number(retry[1]) * (unit.startsWith("m") ? 0.001 : 1);
		}
	}
	if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined;
	return Math.min(Math.max(seconds * 1000, 1000), GOOGLE_MAX_RETRY_MS);
};

interface GoogleErrorInfo {
	code: number;
	codeName: string;
	statusName: string;
	message: string;
	reason: string;
	quota: string;
	retryDelay: string;
}
const googleStatusFromNames = (codeName: string, statusName: string): number => {
	if (codeName) {
		const mapped = GOOGLE_CODE_STATUS[codeName.toLowerCase()];
		if (mapped !== undefined) return mapped;
	}
	if (statusName) {
		const mapped = GOOGLE_GRPC_STATUS[statusName.toUpperCase()];
		if (mapped !== undefined) return mapped;
	}
	return 0;
};
const readGoogleError = (msg: string): GoogleErrorInfo | undefined => {
	if (!msg.includes("{")) return undefined;
	const start = msg.indexOf("{");
	const end = msg.lastIndexOf("}");
	let root: JsonObject | undefined;
	if (start >= 0 && end > start) {
		try {
			root = asJsonObject(JSON.parse(msg.slice(start, end + 1)));
		} catch {
			root = undefined;
		}
	}
	const err = root ? asJsonObject(root.error) ?? root : undefined;
	let numericCode = 0;
	let codeName = "";
	let statusName = "";
	let message = "";
	let reason = "";
	let quota = "";
	let retryDelay = "";
	if (err) {
		const rawCode = err.code;
		if (typeof rawCode === "number" && Number.isFinite(rawCode)) {
			numericCode = rawCode;
		} else if (typeof rawCode === "string") {
			if (/^\d{3}$/.test(rawCode)) numericCode = Number(rawCode);
			else codeName = rawCode;
		}
		if (typeof err.status === "string") statusName = err.status.toUpperCase();
		if (typeof err.message === "string") message = err.message;
		const details = Array.isArray(err.details) ? err.details : undefined;
		if (details) {
			for (const item of details) {
				const detail = asJsonObject(item);
				if (!detail) continue;
				if (!reason && typeof detail.reason === "string") reason = detail.reason;
				if (!retryDelay && typeof detail.retryDelay === "string") retryDelay = detail.retryDelay;
				const violations = Array.isArray(detail.violations) ? detail.violations : undefined;
				if (!violations) continue;
				for (const item2 of violations) {
					const violation = asJsonObject(item2);
					if (!violation) continue;
					if (typeof violation.quotaId === "string") quota += ` ${violation.quotaId}`;
					if (typeof violation.quotaMetric === "string") quota += ` ${violation.quotaMetric}`;
				}
			}
		}
	} else {
		const codeMatch = msg.match(GOOGLE_CODE_RE);
		if (codeMatch?.[1]) numericCode = Number(codeMatch[1]);
		else if (codeMatch?.[2]) codeName = codeMatch[2];
		const statusMatch = msg.match(GOOGLE_STATUS_FIELD_RE);
		if (statusMatch?.[1]) statusName = statusMatch[1].toUpperCase();
		const reasonMatch = msg.match(GOOGLE_REASON_RE);
		if (reasonMatch?.[1]) reason = reasonMatch[1];
		const quotaMatch = msg.match(GOOGLE_QUOTA_RE);
		if (quotaMatch?.[1]) quota = quotaMatch[1];
		const retryMatch = msg.match(GOOGLE_RETRY_DELAY_FIELD_RE);
		if (retryMatch?.[1]) retryDelay = retryMatch[1];
	}
	if (!statusName) {
		const prefixMatch = msg.match(GOOGLE_PREFIX_STATUS_RE);
		if (prefixMatch?.[1]) statusName = prefixMatch[1].toUpperCase();
	}
	if (!numericCode) numericCode = googleStatusFromNames(codeName, statusName);
	return { code: numericCode, codeName, statusName, message, reason, quota, retryDelay };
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
		const text = stripBillingNegations(msg);
		if (NW_REQUEST_TOO_LARGE_RE.test(msg)) return makeResult("ignore", status || 429, "non-retryable oversized request", poolKind);
		if (NW_FLEET_CAPACITY_RE.test(msg)) return makeResult("overloaded", status || 503, "provider capacity overload", poolKind);
		if (status === 429 || status === 503) return makeResult("rate-limited", status, `${status} rate limited`, poolKind);
		if (status === 401 || status === 403) return makeResult("unauthorized", status, `${status} unauthorized`, poolKind);
		if (isBillingStatus(status) && NW_SCOPED_CAP_RE.test(text)) {
			return makeResult("rate-limited", status || 402, "Neuralwatt scoped cap resets", poolKind, parseCodexCooldown(msg));
		}
		// 429 always wins above; holds and session/request caps are temporary, not dead keys.
		if (status === 402) {
			if (NW_IGNORE_RE.test(text)) return makeResult("ignore", 402, "temporary hold or scoped allowance", poolKind);
			return makeResult("quota", 402, "402 credit balance exhausted", poolKind);
		}
		if (NW_IGNORE_RE.test(text)) return makeResult("ignore", status, "temporary hold or scoped allowance", poolKind);
		if (isBillingStatus(status) && NW_QUOTA_RE.test(text)) return makeResult("quota", status || 402, "credit balance exhausted", poolKind);
		return undefined;
	},
};

const FIREWORKS: ProviderAdapter = {
	id: "fireworks",
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		if (status === 402) {
			// Fireworks also uses billing_error for throttling accounts with credits left.
			const text = stripBillingNegations(msg);
			const explicitEmpty = FW_EMPTY_RE.test(text);
			if (FW_LOW_BALANCE_RE.test(text) && !explicitEmpty) {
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
		const text = stripBillingNegations(msg);
		const scopedCap = OPENAI_SCOPED_CAP_RE.test(text) || OPENAI_SUBSCRIPTION_LIMIT_RE.test(text);
		if (isBillingStatus(status)) {
			if (scopedCap) {
				return makeResult("rate-limited", status || 429, "OpenAI scoped spend cap resets", poolKind, parseCodexCooldown(msg));
			}
			if (OPENAI_BILLING_LIMIT_RE.test(text)) {
				return makeResult("quota", status || 429, status === 429 ? "429 insufficient quota" : "insufficient quota", poolKind);
			}
			if (status === 429) return makeResult("rate-limited", 429, "429 rate limited", poolKind);
		}
		if (status === 401 || status === 403) return makeResult("unauthorized", status, `${status} unauthorized`, poolKind);
		return undefined;
	},
};

const DEEPSEEK: ProviderAdapter = {
	id: "deepseek",
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		const text = stripBillingNegations(msg);
		if (status === 403) return makeResult("ignore", 403, "403 permission or policy error", poolKind);
		if (status === 402) return makeResult("quota", 402, "402 insufficient balance", poolKind);
		if (status === 401) return makeResult("unauthorized", 401, "401 unauthorized", poolKind);
		if (status === 429) return makeResult("rate-limited", 429, "429 rate limited", poolKind);
		if (status === 503) return makeResult("overloaded", 503, "503 server overloaded", poolKind);
		// Status-loss fallbacks for stripped/streamed DeepSeek error bodies.
		if (status === 0) {
			if (DEEPSEEK_BALANCE_RE.test(text)) return makeResult("quota", 402, "insufficient balance", poolKind);
			if (DEEPSEEK_AUTH_RE.test(msg)) return makeResult("unauthorized", 401, "authentication failed", poolKind);
			if (DEEPSEEK_RATE_LIMIT_RE.test(msg)) return makeResult("rate-limited", 429, "rate limit reached", poolKind);
			if (DEEPSEEK_OVERLOADED_RE.test(msg)) return makeResult("overloaded", 503, "server overloaded", poolKind);
		}
		return undefined;
	},
};

const ANTHROPIC: ProviderAdapter = {
	id: "anthropic",
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		if (
			(status === 429 || status === 0 || status === 400) &&
			(ANTHROPIC_SPEND_LIMIT_RE.test(msg) || ANTHROPIC_USAGE_LIMIT_RE.test(msg))
		) {
			return makeResult("rate-limited", status || 429, "Anthropic usage or spend limit resets", poolKind, parseCodexCooldown(msg));
		}
		if (status === 400 && ANTHROPIC_BALANCE_LOW_RE.test(msg)) {
			return makeResult("quota", 400, "Anthropic credit balance low", poolKind);
		}
		if (status === 402) return makeResult("quota", 402, "402 billing error", poolKind);
		if (status === 401 && ANTHROPIC_CORS_RE.test(msg)) {
			return makeResult("ignore", 401, "organization CORS restriction", poolKind);
		}
		if (status === 401 || (status === 0 && ANTHROPIC_AUTH_RE.test(msg))) {
			return makeResult("unauthorized", 401, "Anthropic authentication error", poolKind);
		}
		if (status === 403) {
			if (ANTHROPIC_POLICY_403_RE.test(msg)) {
				return makeResult("ignore", 403, "Anthropic policy or entitlement restriction", poolKind);
			}
			return makeResult("unauthorized", 403, "403 unauthorized", poolKind);
		}
		if (status === 429) return makeResult("rate-limited", 429, "429 rate limited", poolKind);
		if (status === 529 || OVERLOADED_ERROR_RE.test(msg)) {
			return makeResult("overloaded", status || 529, "provider overloaded", poolKind);
		}
		return undefined;
	},
};

const OPENROUTER: ProviderAdapter = {
	id: "openrouter",
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		const text = stripBillingNegations(msg);
		const hasJson = msg.includes("{");
		const errorType = hasJson ? readJsonField(msg, OR_ERROR_TYPE_RE) : "";
		const limitSource = hasJson ? readJsonField(msg, OR_LIMIT_SOURCE_RE) : "";
		const reason = hasJson ? readJsonField(msg, OR_REASON_RE) : "";
		const providerCode = hasJson ? readJsonField(msg, OR_PROVIDER_CODE_RE) : "";
		if (status === 401 || (status === 0 && (errorType === "authentication" || OR_STATUSLESS_AUTH_RE.test(msg)))) {
			return makeResult("unauthorized", 401, "401 unauthorized", poolKind);
		}
		if (status === 402) {
			if (
				limitSource === "openrouter_in_flight_budget" ||
				reason === "in_flight_budget_exhausted" ||
				reason === "weight_exceeds_budget" ||
				OR_IGNORE_402_RE.test(msg)
			) {
				return makeResult("ignore", 402, "non-depletion 402 budget or request error", poolKind);
			}
			return makeResult("quota", 402, "402 credits depleted", poolKind);
		}
		if (status === 403) {
			const keyLimit = limitSource === "openrouter_key_limit" || OR_KEY_LIMIT_RE.test(msg);
			if (keyLimit && !OR_IGNORE_402_RE.test(msg)) {
				if (OR_RESETS_AT_RE.test(msg)) {
					return makeResult("rate-limited", 403, "OpenRouter key limit resets", poolKind, parseOpenRouterReset(msg));
				}
				return makeResult("quota", 403, "OpenRouter key limit exhausted", poolKind);
			}
			return makeResult("ignore", 403, "OpenRouter 403 request or policy error", poolKind);
		}
		if (status === 429) {
			if (OR_NON_RETRYABLE_429_RE.test(msg)) {
				return makeResult("ignore", 429, "non-retryable 429 request", poolKind);
			}
			if (providerCode) return makeResult("overloaded", 429, "upstream provider rate limited", poolKind);
			return makeResult("rate-limited", 429, "429 rate limited", poolKind);
		}
		if (status === 503) {
			if (errorType === "provider_overloaded" || OR_OVERLOAD_RE.test(msg)) {
				return makeResult("overloaded", 503, "provider overloaded", poolKind);
			}
			if (OR_ROUTING_503_RE.test(msg)) return makeResult("ignore", 503, "no eligible provider", poolKind);
			return undefined;
		}
		if (OR_IGNORE_STATUSES.has(status)) {
			return makeResult("ignore", status, `${status} non-rotating error`, poolKind);
		}
		if (status === 0) {
			if (
				limitSource === "openrouter_in_flight_budget" ||
				reason === "in_flight_budget_exhausted" ||
				reason === "weight_exceeds_budget" ||
				OR_IGNORE_402_RE.test(msg)
			) {
				return makeResult("ignore", 402, "non-depletion 402 budget or request error", poolKind);
			}
			if (errorType === "payment_required" || OR_STATUSLESS_QUOTA_RE.test(text)) {
				return makeResult("quota", 402, "credits depleted", poolKind);
			}
			if (errorType === "rate_limit_exceeded" || OR_STATUSLESS_RATE_RE.test(msg)) {
				return makeResult("rate-limited", 429, "rate limited", poolKind);
			}
			if (errorType === "provider_overloaded" || OR_OVERLOAD_RE.test(msg)) {
				return makeResult("overloaded", 529, "provider overloaded", poolKind);
			}
		}
		return undefined;
	},
};

const GOOGLE: ProviderAdapter = {
	id: "google",
	classifyError(msg, poolKind) {
		const info = readGoogleError(msg);
		const status = info?.code || parseStatus(msg);
		const statusName = info?.statusName ?? "";
		const codeLower = (info?.codeName ?? "").toLowerCase();
		const reason = info?.reason ?? "";
		const text = stripBillingNegations(msg);
		if (status === 401 || statusName === "UNAUTHENTICATED" || codeLower === "authentication") {
			return makeResult("unauthorized", 401, "Google authentication error", poolKind);
		}
		if (status === 400 && (reason === "API_KEY_INVALID" || GOOGLE_API_KEY_INVALID_RE.test(msg))) {
			return makeResult("unauthorized", 400, "Google API key invalid", poolKind);
		}
		if (
			status === 403 &&
			(reason === "API_KEY_SERVICE_BLOCKED" || reason === "API_KEY_INVALID" || GOOGLE_LEAKED_OR_BLOCKED_RE.test(msg))
		) {
			return makeResult("unauthorized", 403, "Google API key blocked or leaked", poolKind);
		}
		if (reason === "FREE_TIER_VERIFICATION_REQUIRED" || GOOGLE_FREE_TIER_VERIFICATION_RE.test(msg)) {
			return makeResult("ignore", status || 403, "Google free-tier verification required", poolKind);
		}
		if (status === 400 && GOOGLE_FREE_TIER_COUNTRY_RE.test(msg)) {
			return makeResult("ignore", 400, "Google free tier unavailable in country", poolKind);
		}
		if (status === 402 || (isBillingStatus(status) && GOOGLE_PREPAY_DEPLETED_RE.test(text))) {
			return makeResult("quota", status || 402, "Google prepay credits depleted", poolKind);
		}
		if (status === 429 && GOOGLE_MONTHLY_CAP_RE.test(text)) {
			return makeResult("rate-limited", 429, "Google monthly spending cap resets", poolKind, parseGoogleRetryCooldown(info?.retryDelay ?? "", msg));
		}
		if (status === 403 && GOOGLE_BILLING_OR_DENIED_RE.test(msg)) {
			return makeResult("ignore", 403, "Google project or billing restriction", poolKind);
		}
		if (status === 429 && GOOGLE_LIMIT_ZERO_RE.test(msg)) {
			return makeResult("ignore", 429, "Google limit: 0 model quota", poolKind);
		}
		if (
			status === 429 ||
			statusName === "RESOURCE_EXHAUSTED" ||
			codeLower === "quota_exceeded" ||
			codeLower === "rate_limit_exceeded" ||
			codeLower === "too_many_requests"
		) {
			const perDay = GOOGLE_PER_DAY_RE.test(info?.quota ?? "") || GOOGLE_PER_DAY_RE.test(msg);
			if (perDay) {
				return makeResult("rate-limited", 429, "Google daily quota rate limited", poolKind, nextPacificMidnightCooldown());
			}
			const cooldownMs = parseGoogleRetryCooldown(info?.retryDelay ?? "", msg);
			return makeResult("rate-limited", 429, "Google rate limited", poolKind, cooldownMs);
		}
		if (
			status === 503 ||
			statusName === "UNAVAILABLE" ||
			codeLower === "service_unavailable" ||
			((status === 0 || status === 503) && GOOGLE_OVERLOAD_RE.test(msg))
		) {
			return makeResult("overloaded", 503, "Google provider overloaded", poolKind);
		}
		if (status === 403) return makeResult("ignore", 403, "Google permission or project restriction", poolKind);
		if (GOOGLE_IGNORE_STATUSES.has(status)) {
			return makeResult("ignore", status, `${status} non-rotating error`, poolKind);
		}
		return undefined;
	},
};

const XAI: ProviderAdapter = {
	id: "xai",
	classifyError(msg, poolKind) {
		const status = parseStatus(msg);
		const text = stripBillingNegations(msg);
		const billingStatus = status === 0 || status === 402 || status === 403 || status === 429;
		const billingWording = XAI_BILLING_RE.test(text);
		const periodicCap = XAI_PERIODIC_CAP_RE.test(text);
		if (billingStatus && billingWording) {
			return makeResult("quota", status || 402, "xAI credits exhausted", poolKind);
		}
		if (billingStatus && periodicCap) {
			return makeResult("rate-limited", status || 402, "xAI periodic spending cap resets", poolKind, parseCodexCooldown(msg));
		}
		if (!billingStatus && (billingWording || periodicCap) && status !== 401) {
			if (status === 400 && XAI_INVALID_KEY_RE.test(text)) {
				return makeResult("unauthorized", 400, "400 invalid API key", poolKind);
			}
			return makeResult("ignore", status, "billing wording on non-billing status", poolKind);
		}
		if ((status === 400 || status === 0) && XAI_INVALID_KEY_RE.test(text)) {
			return makeResult("unauthorized", 400, "400 invalid API key", poolKind);
		}
		if (status === 401 || status === 403) {
			return makeResult("unauthorized", status, `${status} unauthorized`, poolKind);
		}
		if (status === 429) {
			if (XAI_ZERO_RPM_RE.test(text)) return makeResult("rate-limited", 429, "xAI zero rate-limit tier", poolKind);
			return makeResult("rate-limited", 429, "429 rate limited", poolKind);
		}
		return undefined;
	},
};

const ADAPTERS: readonly ProviderAdapter[] = [
	RIVER,
	NEURALWATT,
	FIREWORKS,
	OPENAI_CODEX,
	OPENAI,
	DEEPSEEK,
	ANTHROPIC,
	OPENROUTER,
	GOOGLE,
	XAI,
];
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

	if (status === 529) {
		return makeResult("overloaded", 529, "provider overloaded", poolKind);
	}
	const classifyRefreshFailure = (): ClassifiedError => {
		const terminal = REFRESH_TERMINAL_RE.test(msg) || REFRESH_TERMINAL_STATUS_RE.test(msg);
		if (!terminal && REFRESH_TRANSIENT_RE.test(msg)) {
			return makeResult("ignore", status, "transient OAuth refresh failure", poolKind);
		}
		return gate(makeResult("refresh-failed", status === 401 ? 401 : 403, "OAuth refresh failed", poolKind), triggers);
	};

	const providerResult = getProviderAdapter(providerId)?.classifyError(msg, poolKind);
	let ignoredProvider: ClassifiedError | undefined;
	if (providerResult) {
		const normalized = normalize(providerResult, poolKind);
		if (normalized.action !== "ignore") {
			if (poolKind === "oauth" && REFRESH_FAILED_RE.test(msg) && REFRESH_WRAPPER_RE.test(msg)) {
				return classifyRefreshFailure();
			}
			return gate(normalized, triggers);
		}
		ignoredProvider = normalized;
	}
	if (!ignoredProvider && poolKind === "oauth" && REFRESH_FAILED_RE.test(msg)) {
		return classifyRefreshFailure();
	}
	if (!ignoredProvider && OVERLOADED_RE.test(msg)) {
		return makeResult("overloaded", status || 529, "provider overloaded", poolKind);
	}

	const custom = customTriggers?.find((trigger) => {
		const pattern = trigger.pattern;
		if (pattern.global || pattern.sticky) pattern.lastIndex = 0;
		return pattern.test(msg);
	});
	if (custom) return customResult(custom.reason, msg, poolKind);
	if (ignoredProvider) return ignoredProvider;

	if ((status === 402 || status === 0) && GENERIC_402_IGNORE_RE.test(msg)) {
		return makeResult("ignore", status || 402, "temporary hold", poolKind);
	}
	// Generic split: explicit billing depletion is persistent; transient RPM/TPM
	// and rate-limit wording wins over generic "plan and billing details" advice.
	const stripped = stripBillingNegations(msg);
	const depleted = billingDepleted(msg, status);
	if (status === 429 && TRANSIENT_LIMIT_RE.test(msg)) {
		if (!depleted || !STRUCTURED_DEPLETION_RE.test(stripped)) {
			return gate(makeResult("rate-limited", 429, "rate limited", poolKind), triggers);
		}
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
	const authStatusAllowed = status === 0 || status === 401 || status === 403;
	if (status === 401 || status === 403 || ((authStatusAllowed || /invalid_api_key/i.test(msg)) && UNAUTHORIZED_RE.test(msg))) {
		const authStatus = status === 401 ? 401 : 403;
		return gate(makeResult("unauthorized", authStatus, `${authStatus} unauthorized`, poolKind), triggers);
	}
	return makeResult("ignore", status, "unrecognized error", poolKind);
}
