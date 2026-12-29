#!/usr/bin/env node
// unit-adapters.mjs — provider adapter rules and trigger-gated error classification.
// Run: node test/unit-adapters.mjs

const { getProviderAdapter, classifyProviderError, shouldAllowKeysOverStoredOAuth } = await import("../src/adapters.ts");

let checks = 0;
let failures = 0;
const check = (label, ok, detail) => {
	checks += 1;
	if (ok) {
		console.log(`PASS  ${label}`);
	} else {
		failures += 1;
		console.log(`FAIL  ${label}${detail ? `  (${detail})` : ""}`);
	}
};

const ALL_ON = { quota: true, rateLimit: true, authError: true, refreshFailed: true };
const ALL_OFF = { quota: false, rateLimit: false, authError: false, refreshFailed: false };
const MINUTE = 60_000;

const classify = (providerId, poolKind, errorMessage, triggers = ALL_ON, customTriggers) =>
	classifyProviderError({ providerId, poolKind, errorMessage, triggers, customTriggers });

const is = (label, result, expected) => {
	const ok =
		result !== undefined &&
		Object.entries(expected).every(([key, want]) =>
			typeof want === "function" ? want(result[key]) : result[key] === want,
		);
	check(label, ok, result === undefined ? "undefined" : JSON.stringify(result));
};

// --- registry & keys-over-stored-OAuth policy
is("registry: river adapter found", getProviderAdapter("river"), { id: "river", allowKeysOverStoredOAuth: true });
is("registry: lookup is case-insensitive", getProviderAdapter("NEURALWATT"), { id: "neuralwatt" });
is("registry: lookup covers fireworks", getProviderAdapter("FireWorks"), { id: "fireworks" });
is("registry: lookup covers openai-codex", getProviderAdapter("OpenAI-Codex"), { id: "openai-codex" });
is("registry: lookup covers openai", getProviderAdapter("OpenAI"), { id: "openai" });
is("registry: lookup covers deepseek", getProviderAdapter("DeepSeek"), { id: "deepseek" });
check("registry: unknown provider has no adapter", getProviderAdapter("gemini") === undefined);
check("registry: empty provider has no adapter", getProviderAdapter("") === undefined);
check("policy: river allows keys over stored pseudo-OAuth", shouldAllowKeysOverStoredOAuth("river", false) === true);
check("policy: river lookup is case-insensitive", shouldAllowKeysOverStoredOAuth("RIVER", false) === true);
check("policy: fireworks does not bypass stored OAuth by default", shouldAllowKeysOverStoredOAuth("fireworks", false) === false);
check("policy: unknown provider does not bypass stored OAuth by default", shouldAllowKeysOverStoredOAuth("gemini", false) === false);
check("policy: takeoverOAuth=true always allows keys", shouldAllowKeysOverStoredOAuth("gemini", true) === true);

// --- river
is("river: 402 is quota (persistent on keys)", classify("river", "keys", "402 Payment Required"), {
	action: "quota",
	status: 402,
	persistentExhaust: true,
});
is("river: 402 on oauth pool is non-persistent quota", classify("river", "oauth", "402 Payment Required"), {
	action: "quota",
	status: 402,
	persistentExhaust: false,
});
is("river: 429 is rate-limited", classify("river", "keys", "429 Too Many Requests"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
});
is("river: 503 is provider-wide overloaded", classify("river", "keys", "503 Service Unavailable"), {
	action: "overloaded",
	status: 503,
	persistentExhaust: false,
});
is("river: 401 is unauthorized", classify("river", "keys", "401 Unauthorized"), {
	action: "unauthorized",
	status: 401,
	persistentExhaust: false,
});
is("river: 403 is unauthorized", classify("river", "keys", "403 Forbidden"), {
	action: "unauthorized",
	status: 403,
	persistentExhaust: false,
});

// --- neuralwatt
is("neuralwatt: 402 credit_balance_exhausted is quota", classify("neuralwatt", "keys", "402 credit_balance_exhausted"), {
	action: "quota",
	status: 402,
	persistentExhaust: true,
});
is("neuralwatt: 402 Insufficient budget is quota", classify("neuralwatt", "keys", "402 Insufficient budget"), {
	action: "quota",
	status: 402,
	persistentExhaust: true,
});
is("neuralwatt: 402 API key allowance reached is rate-limited", classify("neuralwatt", "keys", "402 API key allowance reached"), {
	action: "rate-limited",
	status: 402,
	persistentExhaust: false,
});
is("neuralwatt: other 402 payment required is quota", classify("neuralwatt", "keys", "402 Payment Required"), {
	action: "quota",
	status: 402,
	persistentExhaust: true,
});
is("neuralwatt: 402 economic_hold_exceeded is ignored", classify("neuralwatt", "keys", "402 economic_hold_exceeded"), {
	action: "ignore",
	status: 402,
	persistentExhaust: false,
});
is(
	"neuralwatt: 402 X-Economic-Hold-Exceeded header text is ignored",
	classify("neuralwatt", "keys", "402 Payment Required X-Economic-Hold-Exceeded: true"),
	{ action: "ignore", status: 402, persistentExhaust: false },
);
is("neuralwatt: 402 reserved by in-flight requests is ignored", classify("neuralwatt", "keys", "402 budget reserved by in-flight requests"), {
	action: "ignore",
	status: 402,
	persistentExhaust: false,
});
is("neuralwatt: 402 Session allowance exhausted is ignored", classify("neuralwatt", "keys", "402 Session allowance exhausted"), {
	action: "ignore",
	status: 402,
	persistentExhaust: false,
});
is("neuralwatt: 402 exceeds request allowance is ignored", classify("neuralwatt", "keys", "402 request exceeds request allowance"), {
	action: "ignore",
	status: 402,
	persistentExhaust: false,
});
is("neuralwatt: 429 concurrent_budget_exceeded is rate-limited", classify("neuralwatt", "keys", "429 concurrent_budget_exceeded"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
});
is("neuralwatt: 429 mentioning quota/budget is rate-limited, never quota", classify("neuralwatt", "keys", "429 budget quota exceeded"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
});
is("neuralwatt: 429 budget text is rate-limited", classify("neuralwatt", "keys", "429 budget_exceeded"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
});
is("neuralwatt: 503 is rate-limited", classify("neuralwatt", "keys", "503 Service Unavailable"), {
	action: "rate-limited",
	status: 503,
	persistentExhaust: false,
});
is("neuralwatt: 401 invalid_api_key is unauthorized", classify("neuralwatt", "keys", "401 invalid_api_key"), {
	action: "unauthorized",
	status: 401,
	persistentExhaust: false,
});
is("neuralwatt: 403 forbidden is unauthorized", classify("neuralwatt", "keys", "403 forbidden"), {
	action: "unauthorized",
	status: 403,
	persistentExhaust: false,
});

// --- fireworks
const lowBalance = '402 {"type":"error","error":{"type":"billing_error","message":"Your account balance is running low. To prevent overspending, requests are rate limited. Please add credits to continue."}}';
for (const message of [lowBalance, "402 Your account balance is running low", "402 Requests are rate limited"]) {
	is(`fireworks: ${message} is a temporary throttle`, classify("fireworks", "keys", message), {
		action: "rate-limited", status: 402, persistentExhaust: false, reason: "402 low balance — rate limited",
	});
}
is("fireworks: disabling rateLimit suppresses low-balance rotation even with quota enabled",
	classify("fireworks", "keys", lowBalance, { ...ALL_ON, rateLimit: false }), { action: "ignore", persistentExhaust: false });
is("fireworks: explicit depletion wins over throttle wording",
	classify("fireworks", "keys", "402 No credits remaining; requests are rate limited"), { action: "quota", persistentExhaust: true });
is("fireworks: depleted credits are not a soft limit",
	classify("fireworks", "keys", "402 Credits depleted; requests are rate limited"), { action: "quota", persistentExhaust: true });
is("fireworks low-balance exception is provider-specific", classify("river", "keys", lowBalance), {
	action: "quota", persistentExhaust: true,
});
is("fireworks: 402 is quota (persistent on keys)", classify("fireworks", "keys", "402 Payment Required"), {
	action: "quota",
	status: 402,
	persistentExhaust: true,
});
is(
	"fireworks: 402 JSON error envelope is quota",
	classify("fireworks", "keys", '402 {"error":{"code":"payment_required","message":"Payment Required"}}'),
	{ action: "quota", status: 402, persistentExhaust: true },
);
is(
	"fireworks: 412 Account suspended is quota",
	classify("fireworks", "keys", "412 Account foo is suspended, possibly due to reaching the monthly spending limit"),
	{ action: "quota", status: 412, persistentExhaust: true },
);
is("fireworks: 412 Account is suspended is quota", classify("fireworks", "keys", "412 Account is suspended"), {
	action: "quota",
	status: 412,
	persistentExhaust: true,
});
is("fireworks: other 412 (LoRA load failure) is ignored", classify("fireworks", "keys", "412 LoRA adapter failed to load"), {
	action: "ignore",
	status: 412,
	persistentExhaust: false,
});
is("fireworks: other 412 is ignored", classify("fireworks", "keys", "412 Precondition Failed: model not ready"), {
	action: "ignore",
	status: 412,
	persistentExhaust: false,
});
is("fireworks: 429 quota_exceeded insufficient credits is rate-limited", classify("fireworks", "keys", "429 quota_exceeded insufficient credits"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
});
is("fireworks: 503 is rate-limited", classify("fireworks", "keys", "503 Service Unavailable"), {
	action: "rate-limited",
	status: 503,
	persistentExhaust: false,
});
is("fireworks: 401 is unauthorized", classify("fireworks", "keys", "401 Unauthorized"), {
	action: "unauthorized",
	status: 401,
	persistentExhaust: false,
});
is("fireworks: 403 is unauthorized", classify("fireworks", "keys", "403 Forbidden"), {
	action: "unauthorized",
	status: 403,
	persistentExhaust: false,
});

// --- openai-codex
is("openai-codex: 429 usage_limit_reached is quota", classify("openai-codex", "oauth", "429 usage_limit_reached"), {
	action: "quota",
	status: 429,
	persistentExhaust: false,
});
is("openai-codex: 429 spend_limit_reached is quota", classify("openai-codex", "oauth", "429 spend_limit_reached"), {
	action: "quota",
	status: 429,
	persistentExhaust: false,
});
is("openai-codex: 429 usage_not_included is quota", classify("openai-codex", "oauth", "429 usage_not_included"), {
	action: "quota",
	status: 429,
	persistentExhaust: false,
});
is(
	"openai-codex: usage limit with Try again in ~45 min is quota with cooldown",
	classify("openai-codex", "oauth", "429 You have hit your ChatGPT usage limit (plus plan). Try again in ~45 min."),
	{
		action: "quota",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => typeof v === "number" && Math.abs(v - 45 * MINUTE) < 5000,
	},
);
is(
	"openai-codex: friendly usage limit without 429 still classifies quota",
	classify("openai-codex", "oauth", "You have hit your ChatGPT usage limit (plus plan). Try again in ~45 min."),
	{
		action: "quota",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => typeof v === "number" && Math.abs(v - 45 * MINUTE) < 5000,
	},
);
{
	const resetsAt = Math.floor((Date.now() + 30 * MINUTE) / 1000);
	const result = classify(
		"openai-codex",
		"oauth",
		`429 {"error":{"type":"usage_limit_reached","resets_at":${resetsAt}}}`,
	);
	is("openai-codex: resets_at drives cooldown", result, {
		action: "quota",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => typeof v === "number" && v > 29 * MINUTE && v <= 30 * MINUTE + 5000,
	});
}
is("openai-codex: generic 429 rate_limit_exceeded is rate-limited", classify("openai-codex", "oauth", "429 rate_limit_exceeded"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
	cooldownMs: (v) => v === undefined,
});
is(
	"openai-codex: token refresh failure is refresh-failed",
	classify("openai-codex", "oauth", "OpenAI Codex token refresh failed: invalid_grant"),
	{ action: "refresh-failed", persistentExhaust: false },
);

// --- openai (dual auth)
is(
	"openai: 429 insufficient_quota on keys is persistent quota",
	classify("openai", "keys", "429 You exceeded your current quota, please check your plan and billing details (insufficient_quota)"),
	{ action: "quota", status: 429, persistentExhaust: true },
);
is("openai: 429 insufficient_quota bare on keys is persistent quota", classify("openai", "keys", "429 insufficient_quota"), {
	action: "quota",
	status: 429,
	persistentExhaust: true,
});
is(
	"openai: 429 subscription_sharing_usage_limit_exceeded on accounts is non-persistent rate-limited",
	classify("openai", "oauth", "429 subscription_sharing_usage_limit_exceeded"),
	{ action: "rate-limited", status: 429, persistentExhaust: false },
);
is(
	"openai: 429 subscription_sharing_workplace_individual_usage_limit_exceeded on accounts is non-persistent rate-limited",
	classify("openai", "oauth", "429 subscription_sharing_workplace_individual_usage_limit_exceeded"),
	{ action: "rate-limited", status: 429, persistentExhaust: false },
);
is("openai: generic 429 on keys is rate-limited", classify("openai", "keys", "429 rate_limit_exceeded"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
});
is("openai: generic 429 on accounts is rate-limited", classify("openai", "oauth", "429 rate_limit_exceeded"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
});
is(
	"openai: OAuth token request failure is refresh-failed",
	classify("openai", "oauth", "OpenAI OAuth token request failed (401): refresh_token_reused"),
	{ action: "refresh-failed", persistentExhaust: false },
);
is("openai: 401 is unauthorized", classify("openai", "keys", "401 Unauthorized"), {
	action: "unauthorized",
	status: 401,
	persistentExhaust: false,
});
is("openai: 403 is unauthorized", classify("openai", "keys", "403 Forbidden"), {
	action: "unauthorized",
	status: 403,
	persistentExhaust: false,
});

// --- generic fallback
is("generic: 529 overloaded is provider-wide overload", classify("gemini", "keys", "529 Overloaded"), {
	action: "overloaded",
	status: 529,
	persistentExhaust: false,
});
is("generic: overloaded word is overload", classify("gemini", "keys", "provider overloaded"), {
	action: "overloaded",
	persistentExhaust: false,
});
is("generic: oauth refresh failure is refresh-failed", classify("gemini", "oauth", "OAuth refresh failed: invalid_grant"), {
	action: "refresh-failed",
	persistentExhaust: false,
});
is("generic: keys pool does not classify refresh failure as refresh-failed", classify("gemini", "keys", "OAuth refresh failed: invalid_grant"), {
	action: "ignore",
	persistentExhaust: false,
});
is("generic: 402 is persistent quota on keys", classify("gemini", "keys", "402 Payment Required"), {
	action: "quota",
	status: 402,
	persistentExhaust: true,
});
is("generic: 402 is non-persistent quota on accounts", classify("gemini", "oauth", "402 Payment Required"), {
	action: "quota",
	status: 402,
	persistentExhaust: false,
});
is("generic: insufficient_credits is persistent quota on keys", classify("gemini", "keys", "insufficient_credits"), {
	action: "quota",
	persistentExhaust: true,
});
is("generic: available balance text is quota", classify("gemini", "keys", "available balance is $0"), {
	action: "quota",
	persistentExhaust: true,
});
is("generic: out of budget is quota", classify("gemini", "keys", "out of budget"), {
	action: "quota",
	persistentExhaust: true,
});
is("generic: insufficient budget is quota", classify("gemini", "keys", "insufficient budget"), {
	action: "quota",
	persistentExhaust: true,
});
is("generic: billing depletion takes precedence over 429", classify("gemini", "keys", "429 insufficient_quota"), {
	action: "quota",
	status: 429,
	persistentExhaust: true,
});
is("generic: routine 429 quota exceeded on keys is rate-limited", classify("gemini", "keys", "429 quota exceeded"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
});
is(
	"generic: routine 429 quota exceeded on keys is ignored when rateLimit trigger off",
	classify("gemini", "keys", "429 quota exceeded", { ...ALL_ON, rateLimit: false }),
	{ action: "ignore", status: 429, persistentExhaust: false },
);
is("generic: 429 quota exceeded on accounts is quota", classify("gemini", "oauth", "429 quota exceeded"), {
	action: "quota",
	status: 429,
	persistentExhaust: false,
});
is("generic: usage limit on accounts is quota", classify("gemini", "oauth", "429 You have reached your usage limit"), {
	action: "quota",
	status: 429,
	persistentExhaust: false,
});
is("generic: 429 too many requests is rate-limited", classify("gemini", "keys", "429 Too Many Requests"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
});
is("generic: rate limit wording without status is rate-limited", classify("gemini", "keys", "rate limit exceeded"), {
	action: "rate-limited",
	status: 429,
	persistentExhaust: false,
});
is("generic: 401 is unauthorized", classify("gemini", "keys", "401 Unauthorized"), {
	action: "unauthorized",
	status: 401,
	persistentExhaust: false,
});
is("generic: 403 is unauthorized", classify("gemini", "keys", "403 Forbidden"), {
	action: "unauthorized",
	status: 403,
	persistentExhaust: false,
});
is("generic: invalid_api_key is unauthorized", classify("gemini", "keys", "invalid_api_key"), {
	action: "unauthorized",
	status: 403,
	persistentExhaust: false,
});
is("generic: unknown 500 is ignored", classify("gemini", "keys", "500 Internal Server Error"), {
	action: "ignore",
	status: 500,
	persistentExhaust: false,
});

// --- trigger gating
is(
	"gating: quota off turns quota into ignore",
	classify("gemini", "keys", "402 Payment Required", { ...ALL_ON, quota: false }),
	{ action: "ignore", persistentExhaust: false },
);
is(
	"gating: rateLimit off turns rate-limited into ignore",
	classify("river", "keys", "429 Too Many Requests", { ...ALL_ON, rateLimit: false }),
	{ action: "ignore", status: 429, persistentExhaust: false },
);
is(
	"gating: authError off turns unauthorized into ignore",
	classify("gemini", "keys", "401 Unauthorized", { ...ALL_ON, authError: false }),
	{ action: "ignore", status: 401, persistentExhaust: false },
);
is(
	"gating: refreshFailed off turns refresh-failed into ignore",
	classify("gemini", "oauth", "OAuth refresh failed: invalid_grant", { ...ALL_ON, refreshFailed: false }),
	{ action: "ignore", persistentExhaust: false },
);
is(
	"gating: provider quota classification respects quota off",
	classify("openai-codex", "oauth", "429 usage_limit_reached", { ...ALL_ON, quota: false }),
	{ action: "ignore", status: 429, persistentExhaust: false },
);
is(
	"gating: overloaded is never gated",
	classify("gemini", "keys", "529 Overloaded", ALL_OFF),
	{ action: "overloaded", status: 529, persistentExhaust: false },
);
is(
	"gating: neuralwatt temporary hold stays ignored with triggers on",
	classify("neuralwatt", "keys", "402 economic_hold_exceeded", ALL_ON),
	{ action: "ignore", status: 402, persistentExhaust: false },
);

// --- custom triggers
is(
	"custom: quota custom trigger rotates even when quota trigger off",
	classify("gemini", "keys", "weird custom failure", ALL_OFF, [{ reason: "quota", pattern: /weird custom/ }]),
	{ action: "quota", status: 402, persistentExhaust: true },
);
is(
	"custom: unauthorized custom trigger rotates even when authError off",
	classify("gemini", "keys", "custom auth anomaly", ALL_OFF, [{ reason: "unauthorized", pattern: /auth anomaly/ }]),
	{ action: "unauthorized", status: 403, persistentExhaust: false },
);
is(
	"custom: rate-limited custom trigger rotates even when rateLimit off",
	classify("gemini", "keys", "custom burst", ALL_OFF, [{ reason: "rate-limited", pattern: /burst/ }]),
	{ action: "rate-limited", status: 429, persistentExhaust: false },
);
is(
	"custom: custom trigger can override an adapter ignore",
	classify("fireworks", "keys", "412 LoRA adapter failed to load", ALL_ON, [{ reason: "quota", pattern: /LoRA/ }]),
	{ action: "quota", status: 412, persistentExhaust: true },
);
is(
	"custom: custom trigger on accounts pool quota is non-persistent",
	classify("openai", "oauth", "custom account limit", ALL_OFF, [{ reason: "quota", pattern: /account limit/ }]),
	{ action: "quota", status: 402, persistentExhaust: false },
);
{
	const stateful = /custom-stateful/g;
	const first = classify("gemini", "keys", "custom-stateful error", ALL_OFF, [{ reason: "quota", pattern: stateful }]);
	const second = classify("gemini", "keys", "custom-stateful error", ALL_OFF, [{ reason: "quota", pattern: stateful }]);
	check(
		"custom: global regex lastIndex is reset between classifications",
		first.action === "quota" && second.action === "quota",
		`${first.action}/${second.action}`,
	);
}

// --- result shape
{
	const result = classify("gemini", "keys", "402 Payment Required");
	check(
		"shape: reason is a non-empty string and persistentExhaust is boolean",
		typeof result.reason === "string" && result.reason.length > 0 && typeof result.persistentExhaust === "boolean",
		JSON.stringify(result),
	);
}

// --- #4 mixed Gemini-style RPM quota with billing-details advice
{
	const mixed429 =
		"429 Resource exhausted: Quota exceeded for quota metric 'Generate Content API requests per minute' and limit 'GenerateContentRequestsPerMinutePerProjectPerRegion' of service 'generativelanguage.googleapis.com'. Please check your plan and billing details.";
	is("generic: Gemini RPM 429 with billing advice is rate-limited, not persistent quota", classify("gemini", "keys", mixed429), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is(
		"generic: Gemini RPM 429 is ignored (never persistent quota) when rateLimit trigger is off",
		classify("gemini", "keys", mixed429, { ...ALL_ON, rateLimit: false }),
		{ action: "ignore", status: 429, persistentExhaust: false },
	);
	is(
		"generic: Gemini RPM 429 on accounts is rate-limited when the message identifies RPM",
		classify("gemini", "oauth", mixed429),
		{ action: "rate-limited", status: 429, persistentExhaust: false },
	);
	is(
		"generic: explicit TPM quota wording is rate-limited",
		classify("gemini", "keys", "429 Quota exceeded for tokens per minute (TPM); see plan and billing details"),
		{ action: "rate-limited", status: 429, persistentExhaust: false },
	);
}

// --- Wave 8 #5: credit-balance advice is not depletion evidence
{
	const rpmCreditAdvice =
		"429 Resource exhausted: requests per minute quota exceeded. Please check your credit balance and try again.";
	is("generic: RPM 429 with credit-balance advice is rate-limited", classify("gemini", "keys", rpmCreditAdvice), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is(
		"generic: RPM 429 credit-balance advice is ignored when rateLimit is off",
		classify("gemini", "keys", rpmCreditAdvice, { ...ALL_ON, rateLimit: false }),
		{ action: "ignore", status: 429, persistentExhaust: false },
	);
	is("generic: bare 429 credit-balance advice is not permanent quota", classify("gemini", "keys", "429 Please check your credit balance"), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("generic: non-429 credit-balance advice is ignored", classify("gemini", "keys", "Please check your credit balance"), {
		action: "ignore",
		status: 0,
		persistentExhaust: false,
	});
	for (const message of [
		"insufficient credit balance",
		"credit balance is too low",
		"credit balance is exhausted",
		"credit balance is zero",
		"credit balance is depleted",
		"credit balance is empty",
		"credit_balance_exhausted",
		"out of credits",
	]) {
		is(`generic: explicit depletion remains quota: ${message}`, classify("gemini", "keys", message), {
			action: "quota",
			status: 402,
			persistentExhaust: true,
		});
	}
	is("generic: RPM 429 with prose credit-balance wording stays rate-limited", classify("gemini", "keys", "429 requests per minute exceeded; insufficient credit balance"), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
}

// --- Wave 9 #5/#6: anchored statuses, explicit depletion, and Neuralwatt exceptions
{
	const rpmAvailableAdvice = "429 requests per minute exceeded; check your available balance";
	is("generic: RPM 429 with available-balance advice is rate-limited", classify("gemini", "keys", rpmAvailableAdvice), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is(
		"generic: RPM 429 available-balance advice is ignored when rateLimit is off",
		classify("gemini", "keys", rpmAvailableAdvice, { ...ALL_ON, rateLimit: false }),
		{ action: "ignore", status: 429, persistentExhaust: false },
	);
	is("generic: Expected 402 tokens is not an HTTP status", classify("gemini", "keys", "Expected 402 tokens"), {
		action: "ignore",
		status: 0,
		persistentExhaust: false,
	});
	for (const message of ["Expected 401 tokens", "Expected 429 tokens", "Expected 529 tokens"]) {
		is(`generic: arbitrary embedded status-like number is ignored: ${message}`, classify("gemini", "keys", message), {
			action: "ignore",
			status: 0,
			persistentExhaust: false,
		});
	}
	for (const message of ["402 economic_hold_exceeded", "402 X-Economic-Hold-Exceeded: true", "402 budget reserved by in-flight requests"]) {
		is(`generic: real 402 temporary hold is ignored: ${message}`, classify("gemini", "keys", message), {
			action: "ignore",
			status: 402,
			persistentExhaust: false,
		});
	}
	for (const message of [
		"402 Payment Required",
		"402 credit_balance_exhausted",
		"insufficient credits",
		"insufficient available balance",
		"no available balance",
		"available balance is zero",
		"available balance is $0",
	]) {
		is(`generic: real depletion still exhausts keys: ${message}`, classify("gemini", "keys", message), {
			action: "quota",
			persistentExhaust: true,
		});
	}
	for (const [message, action, status] of [
		["HTTP 402 Payment Required", "quota", 402],
		["HTTP/1.1 429 Too Many Requests", "rate-limited", 429],
		['{"status":402,"error":"Payment Required"}', "quota", 402],
		['{"statusCode":402,"error":"Payment Required"}', "quota", 402],
		["status code: 503", "ignore", 503],
		["OpenAI API error (402): Payment Required", "quota", 402],
		["Mistral API error (429): Too Many Requests", "rate-limited", 429],
	]) {
		is(`generic: anchored real HTTP status is preserved: ${message}`, classify("gemini", "keys", message), {
			action,
			status,
			persistentExhaust: action === "quota",
		});
	}

	is("neuralwatt: non-retryable oversized TPM request is ignored", classify("neuralwatt", "keys", "429 tpm_uncached_request_too_large"), {
		action: "ignore",
		status: 429,
		persistentExhaust: false,
	});
	is(
		"neuralwatt: oversized TPM request stays ignored with every trigger off",
		classify("neuralwatt", "keys", "429 tpm_uncached_request_too_large", ALL_OFF),
		{ action: "ignore", status: 429, persistentExhaust: false },
	);
	is("neuralwatt: fleet capacity is provider-wide overloaded", classify("neuralwatt", "keys", "503 fleet_capacity"), {
		action: "overloaded",
		status: 503,
		persistentExhaust: false,
	});
	is(
		"neuralwatt: fleet capacity overload is never trigger-gated",
		classify("neuralwatt", "keys", "503 fleet_capacity", ALL_OFF),
		{ action: "overloaded", status: 503, persistentExhaust: false },
	);
}

// --- Wave 10 #3: negated/informational billing wording, and "payment required" inside a 429
{
	for (const message of [
		"429 RPM exceeded; no credits were charged",
		"429 requests per minute exceeded; no payment required",
		"429 requests per minute exceeded; no payment is required",
		"429 requests per minute exceeded; no charges have been applied",
	]) {
		is(`generic: informational billing wording never exhausts a key: ${message}`, classify("gemini", "keys", message), {
			action: "rate-limited",
			status: 429,
			persistentExhaust: false,
		});
	}
	is("generic: 429 quoting the payment-required phrase is rate-limited", classify("gemini", "keys", "429 Payment Required"), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("generic: real 402 payment required still exhausts keys", classify("gemini", "keys", "402 Payment Required"), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});
	is("generic: insufficient-credits prose inside a 429 stays rate-limited", classify("gemini", "keys", "429 requests per minute exceeded; insufficient credits"), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("generic: no-credits-remaining prose inside a 429 stays rate-limited", classify("gemini", "keys", "429 requests per minute exceeded; no credits remaining"), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("generic: payment required outside a 429 still exhausts keys", classify("gemini", "keys", "payment required"), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});

	is("neuralwatt: negated payment-required wording never exhausts a key", classify("neuralwatt", "keys", "no payment required"), {
		action: "ignore",
		persistentExhaust: false,
	});
	is("neuralwatt: affirmative payment required still exhausts keys", classify("neuralwatt", "keys", "payment required"), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});
}

// --- M6: informational "No credits have been consumed" wording never benches a key
{
	for (const message of [
		"429 Rate limited. No credits have been consumed.",
		"429 Rate limited. No credits were consumed.",
		"429 Rate limited. No charges have been incurred.",
	]) {
		is(
			`generic: informational wording is ignored with rateLimit off: ${message}`,
			classify("gemini", "keys", message, ALL_OFF),
			{ action: "ignore", status: 429, persistentExhaust: false },
		);
		is(
			`generic: informational wording stays rate-limited with rateLimit on: ${message}`,
			classify("gemini", "keys", message),
			{ action: "rate-limited", status: 429, persistentExhaust: false },
		);
	}
	is("generic: no credits remaining still exhausts keys", classify("gemini", "keys", "402 no credits remaining"), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});
}

// --- v0.2.2 adapter hardening: overload, status parsing, OAuth refresh failures
{
	for (const message of ["overloaded_error", "server_overloaded", "server_is_overloaded"]) {
		is(`generic: underscored overload code is provider-wide overload: ${message}`, classify("gemini", "keys", message), {
			action: "overloaded",
			persistentExhaust: false,
		});
	}
	is("generic: 503 server_is_overloaded is overloaded", classify("gemini", "keys", "503 server_is_overloaded"), {
		action: "overloaded",
		status: 503,
		persistentExhaust: false,
	});
	for (const status of [405, 410, 415, 424, 520]) {
		is(`generic: HTTP ${status} parses its status`, classify("gemini", "keys", `${status} Client Error`), {
			action: "ignore",
			status,
			persistentExhaust: false,
		});
	}
}

{
	for (const message of [
		"OAuth refresh failed for openai: fetch failed",
		"OAuth refresh failed for openai: network error",
		"OAuth refresh failed for openai: ETIMEDOUT",
		"OAuth refresh failed for openai: request timed out",
		"OAuth refresh failed for openai: OpenAI OAuth token request failed (500): internal error",
		"OAuth refresh failed for openai: OpenAI OAuth token request failed (502): bad gateway",
		"OAuth refresh failed for openai: OpenAI OAuth token request failed (503): service unavailable",
		"OAuth refresh failed for openai: OpenAI OAuth token request failed (504): gateway timeout",
		"OpenAI Codex token refresh error: ECONNREFUSED",
		"OpenAI Codex token refresh error: service unavailable",
	]) {
		is(`oauth: transient refresh failure is ignored: ${message}`, classify("openai", "oauth", message), {
			action: "ignore",
			persistentExhaust: false,
		});
	}
	for (const code of [
		"invalid_grant",
		"invalid_refresh_token",
		"token_expired",
		"refresh_token_expired",
		"refresh_token_invalidated",
		"refresh_token_reused",
		"invalid_client",
	]) {
		is(`oauth: terminal refresh code stays refresh-failed: ${code}`, classify("openai", "oauth", `OAuth refresh failed for openai: ${code}`), {
			action: "refresh-failed",
			persistentExhaust: false,
		});
	}
	is("oauth: bare token_expired no longer forces refresh-failed", classify("openai", "oauth", "token_expired"), {
		action: "ignore",
		status: 0,
		persistentExhaust: false,
	});
	is("oauth: terminal 403 refresh rejection stays refresh-failed", classify("openai", "oauth", "OpenAI OAuth token request failed (403): forbidden"), {
		action: "refresh-failed",
		persistentExhaust: false,
	});
	is(
		"oauth: wrapped terminal 401 refresh rejection stays refresh-failed",
		classify("openai", "oauth", "OAuth refresh failed for openai: OpenAI OAuth token request failed (401): invalid_grant"),
		{ action: "refresh-failed", persistentExhaust: false },
	);
}

// --- v0.2.2 OpenAI / OpenAI Codex 429 billing codes and non-rotatable 403 policies
{
	const genuineBillingCodes = ["credit_balance_exhausted", "billing_not_active", "insufficient_quota"];
	const scopedCapCodes = [
		"api_key_spend_limit_exceeded",
		"project_spend_limit_exceeded",
		"organization_spend_limit_exceeded",
		"organization_usage_limit_exceeded",
		"billing_hard_limit_reached",
	];
	for (const code of genuineBillingCodes) {
		is(`openai: 429 ${code} is persistent quota on keys`, classify("openai", "keys", `429 ${code}`), {
			action: "quota",
			status: 429,
			persistentExhaust: true,
		});
		is(`openai-codex: 429 ${code} is quota`, classify("openai-codex", "oauth", `429 ${code}`), {
			action: "quota",
			status: 429,
			persistentExhaust: false,
		});
	}
	for (const code of scopedCapCodes) {
		is(`openai: 429 ${code} is non-persistent rate-limited on keys`, classify("openai", "keys", `429 ${code}`), {
			action: "rate-limited",
			status: 429,
			persistentExhaust: false,
		});
		is(`openai-codex: 429 ${code} is quota`, classify("openai-codex", "oauth", `429 ${code}`), {
			action: "quota",
			status: 429,
			persistentExhaust: false,
		});
	}
	is("openai: 429 exceeded your current quota is quota", classify("openai", "keys", "429 You exceeded your current quota, please check your plan and billing details"), {
		action: "quota",
		status: 429,
		persistentExhaust: true,
	});
	is("openai-codex: 429 exceeded your current quota is quota", classify("openai-codex", "oauth", "429 exceeded your current quota"), {
		action: "quota",
		status: 429,
		persistentExhaust: false,
	});
	is(
		"openai: 429 JSON scoped spend-limit code is rate-limited",
		classify("openai", "keys", 'OpenAI API error (429): {"message":"limit","type":"insufficient_quota","param":null,"code":"api_key_spend_limit_exceeded"}'),
		{ action: "rate-limited", status: 429, persistentExhaust: false },
	);
}

{
	const policy403 = [
		"subscription_sharing_user_not_eligible",
		"subscription_sharing_route_not_supported",
		"chatpass_v2_scope_not_authorized",
		"chatpass_v2_invalid_authorization_context",
		"unsupported_country_region_territory",
		"Country/region not supported",
		"Country, region, or territory not supported",
	];
	for (const code of policy403) {
		for (const provider of ["openai", "openai-codex"]) {
			is(`${provider}: 403 ${code} is ignored`, classify(provider, provider === "openai" ? "keys" : "oauth", `403 ${code}`), {
				action: "ignore",
				status: 403,
				persistentExhaust: false,
			});
		}
	}
	is("openai-codex: statusless subscription_sharing_user_not_eligible is ignored", classify("openai-codex", "oauth", "subscription_sharing_user_not_eligible"), {
		action: "ignore",
		persistentExhaust: false,
	});
	is("openai-codex: ordinary 403 remains unauthorized", classify("openai-codex", "oauth", "403 Forbidden"), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});
}

// --- v0.2.2 River status-loss fallbacks and Neuralwatt 503 model_overloaded
{
	is("river: statusless Billing: insufficient_funds is persistent quota", classify("river", "keys", '{"error":{"message":"Billing: insufficient_funds","type":"invalid_request_error"}}'), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});
	is("river: statusless insufficient_funds is quota", classify("river", "keys", "insufficient_funds"), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});
	is("river: statusless Invalid API key is unauthorized", classify("river", "keys", "Invalid API key"), {
		action: "unauthorized",
		status: 401,
		persistentExhaust: false,
	});
	is("river: statusless missing/invalid Authorization header is unauthorized", classify("river", "keys", "Missing or invalid Authorization header. Expected: Bearer <api-key>"), {
		action: "unauthorized",
		status: 401,
		persistentExhaust: false,
	});
	is("river: 503 is provider-wide overloaded even with triggers off", classify("river", "keys", "503 Service Unavailable", ALL_OFF), {
		action: "overloaded",
		status: 503,
		persistentExhaust: false,
	});
	is("neuralwatt: 503 model_overloaded is provider-wide overloaded", classify("neuralwatt", "keys", "503 model_overloaded"), {
		action: "overloaded",
		status: 503,
		persistentExhaust: false,
	});
	is("neuralwatt: statusless model_overloaded is provider-wide overloaded", classify("neuralwatt", "keys", "model_overloaded"), {
		action: "overloaded",
		persistentExhaust: false,
	});
}

// --- v0.2.2 DeepSeek adapter
{
	is("deepseek: 402 is persistent quota on keys", classify("deepseek", "keys", "402 Insufficient Balance"), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});
	for (const message of [
		"insufficient_balance_error",
		"Insufficient Balance",
		'{"error":{"message":"Insufficient Balance","type":"insufficient_balance_error","code":"insufficient_balance_error"}}',
	]) {
		is(`deepseek: statusless balance error is persistent quota: ${message}`, classify("deepseek", "keys", message), {
			action: "quota",
			status: 402,
			persistentExhaust: true,
		});
	}
	is("deepseek: 401 Authentication Fails is unauthorized", classify("deepseek", "keys", "401 Authentication Fails, Your api key: ****heck is invalid"), {
		action: "unauthorized",
		status: 401,
		persistentExhaust: false,
	});
	for (const message of [
		"Authentication Fails, Your api key: ****heck is invalid",
		'{"message":"Authentication Fails, Your api key is invalid","type":"authentication_error"}',
		"authentication_error",
	]) {
		is(`deepseek: statusless auth error is unauthorized: ${message}`, classify("deepseek", "keys", message), {
			action: "unauthorized",
			status: 401,
			persistentExhaust: false,
		});
	}
	is("deepseek: 429 Rate Limit Reached is rate-limited", classify("deepseek", "keys", "429 Rate Limit Reached"), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("deepseek: statusless rate_limit_reached is rate-limited", classify("deepseek", "keys", '{"message":"Rate Limit Reached","type":"rate_limit_error","code":"rate_limit_reached"}'), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	for (const message of ["503 Service Unavailable", "503 Server Overloaded", "503 Server is busy", '503: {"message":"Server is busy, please try again later."}']) {
		is(`deepseek: 503 is overloaded: ${message}`, classify("deepseek", "keys", message), {
			action: "overloaded",
			status: 503,
			persistentExhaust: false,
		});
	}
	for (const message of [
		"overloaded_error",
		"server_overloaded",
		"Server Overloaded",
		"Server is busy",
		'{"message":"The server is currently overloaded. Please try again later.","type":"server_error"}',
	]) {
		is(`deepseek: statusless overload is provider-wide: ${message}`, classify("deepseek", "keys", message), {
			action: "overloaded",
			persistentExhaust: false,
		});
	}
	for (const message of [
		"403 Forbidden",
		"403 permission_error",
		'403 {"type":"error","error":{"type":"permission_error","message":"Fetch request rejected by security policy"}}',
	]) {
		is(`deepseek: 403 is ignored: ${message}`, classify("deepseek", "keys", message), {
			action: "ignore",
			status: 403,
			persistentExhaust: false,
		});
	}
	for (const status of [400, 404, 408, 413, 422, 500, 502, 504]) {
		is(`deepseek: ${status} falls through cleanly to ignore`, classify("deepseek", "keys", `${status} Request error`), {
			action: "ignore",
			status,
			persistentExhaust: false,
		});
	}
}
// --- v0.2.2 popular-provider adapters + pre-adapter fixes
{
	for (const message of [
		"OAuth refresh failed for openai: OpenAI OAuth token request failed (429): rate limited",
		"OAuth refresh failed for anthropic: Anthropic token refresh request failed. url=https://platform.claude.com/v1/oauth/token; details=Error: HTTP request failed. status=429; body={\"error\":\"rate_limit_exceeded\"}",
	]) {
		is(`oauth: transient 429 refresh failure is ignored: ${message}`, classify("openai", "oauth", message), {
			action: "ignore",
			persistentExhaust: false,
		});
	}
	is("oauth: 429 wrapped refresh with invalid_grant remains refresh-failed", classify("anthropic", "oauth", "OAuth refresh failed for anthropic: status=429 body={\"error\":\"invalid_grant\"}"), {
		action: "refresh-failed",
		persistentExhaust: false,
	});
	is("oauth: terminal 401 refresh rejection still wins alongside 429 text", classify("openai", "oauth", "OAuth refresh failed for openai: OpenAI OAuth token request failed (401): invalid_grant (429 retry-after)"), {
		action: "refresh-failed",
		persistentExhaust: false,
	});
}

{
	const moderation = '403: {"code":403,"message":"Input was flagged by moderation","metadata":{"error_type":"content_policy_violation","flagged_input":"a overloaded prompt"}}';
	is("openrouter: 403 moderation containing overloaded wording is ignored", classify("openrouter", "keys", moderation), {
		action: "ignore",
		status: 403,
		persistentExhaust: false,
	});
	const upstream502 = '502: {"code":502,"message":"Provider returned error","metadata":{"error_type":"provider_unavailable","raw":"The model is currently overloaded"}}';
	is("openrouter: 502 metadata echoing overloaded is ignored", classify("openrouter", "keys", upstream502), {
		action: "ignore",
		status: 502,
		persistentExhaust: false,
	});
	is("generic: 529 status remains overloaded before adapters", classify("gemini", "keys", "529 Overloaded"), {
		action: "overloaded",
		status: 529,
		persistentExhaust: false,
	});
	is("generic: overloaded_error still becomes overloaded after adapters", classify("gemini", "keys", "overloaded_error"), {
		action: "overloaded",
		persistentExhaust: false,
	});
}

{
	is("registry: lookup covers anthropic", getProviderAdapter("Anthropic"), { id: "anthropic" });
	is("registry: lookup covers openrouter", getProviderAdapter("OpenRouter"), { id: "openrouter" });
	is("registry: lookup covers google", getProviderAdapter("Google"), { id: "google" });
	is("registry: lookup covers xai", getProviderAdapter("XAI"), { id: "xai" });
	check("registry: gemini alias remains absent", getProviderAdapter("gemini") === undefined);
}

// --- anthropic adapter
{
	const anthropic429Spend =
		'429 {"type":"error","error":{"type":"rate_limit_error","message":"You have reached your API usage limits.","details":{"error_code":"enforced_spend_limit_reached"}}}';
	is("anthropic: 429 enforced_spend_limit_reached is rate-limited", classify("anthropic", "keys", anthropic429Spend), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("anthropic: statusless contract_spend_limit_reached is rate-limited", classify("anthropic", "keys", '{"type":"error","error":{"type":"rate_limit_error","details":{"error_code":"contract_spend_limit_reached"}}}'), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	for (const message of [
		'400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2027-01-01."}}',
		'400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your workspace API usage limits."}}',
	]) {
		is(`anthropic: 400 usage limit is rate-limited: ${message}`, classify("anthropic", "keys", message), {
			action: "rate-limited",
			status: 400,
			persistentExhaust: false,
		});
	}
	is(
		"anthropic: 400 credit balance too low is quota",
		classify("anthropic", "keys", '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}'),
		{ action: "quota", status: 400, persistentExhaust: true },
	);
	is("anthropic: 402 billing_error is quota", classify("anthropic", "keys", '402 {"type":"error","error":{"type":"billing_error"}}'), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});
	is("anthropic: 401 CORS organization restriction is ignored", classify("anthropic", "keys", '401 {"type":"error","error":{"type":"authentication_error","message":"CORS requests are not allowed for this Organization."}}'), {
		action: "ignore",
		status: 401,
		persistentExhaust: false,
	});
	is("anthropic: ordinary 401 is unauthorized", classify("anthropic", "keys", '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'), {
		action: "unauthorized",
		status: 401,
		persistentExhaust: false,
	});
	for (const message of [
		'{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
		'{"type":"error","error":{"type":"authentication_error","message":"x-api-key header is required"}}',
		"invalid x-api-key",
	]) {
		is(`anthropic: statusless auth is unauthorized: ${message}`, classify("anthropic", "keys", message), {
			action: "unauthorized",
			status: 401,
			persistentExhaust: false,
		});
	}
	for (const code of [
		"linked_billing_required",
		"user_profile_billing_not_authorized",
		"user_profile_not_billable",
		"organization_media_urls_disabled",
		"sandbox_egress_restricted",
	]) {
		is(`anthropic: 403 policy code ${code} is ignored`, classify("anthropic", "keys", `403 {"type":"error","error":{"type":"permission_error","details":{"error_code":"${code}"}}}`), {
			action: "ignore",
			status: 403,
			persistentExhaust: false,
		});
	}
	is("anthropic: other 403 remains unauthorized", classify("anthropic", "keys", '403 {"type":"error","error":{"type":"permission_error","message":"Forbidden"}}'), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});
	is("anthropic: ordinary 429 is rate-limited", classify("anthropic", "keys", '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}'), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("anthropic: statusless overloaded_error is overloaded", classify("anthropic", "keys", '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), {
		action: "overloaded",
		persistentExhaust: false,
	});
	is("anthropic: 529 is overloaded", classify("anthropic", "keys", "529 Overloaded"), {
		action: "overloaded",
		status: 529,
		persistentExhaust: false,
	});
	for (const status of [404, 408, 409, 413, 422, 500, 502, 504]) {
		is(`anthropic: ${status} falls through to ignore`, classify("anthropic", "keys", `${status} Request error`), {
			action: "ignore",
			status,
			persistentExhaust: false,
		});
	}
	is("anthropic: oauth pool spend cap is non-persistent rate-limited", classify("anthropic", "oauth", anthropic429Spend), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
}

// --- openrouter adapter
{
	for (const message of [
		'401: {"code":401,"message":"Invalid API key","metadata":{"error_type":"authentication"}}',
		"401 Unauthorized",
		"Invalid API key",
		"User not found.",
		"No API key in the Authorization header",
		"Missing Authentication header",
		"API key expired",
		"Malformed authentication credential",
		"No cookie auth credentials found",
		'{"type":"error","error":{"type":"authentication_error","message":"Invalid credentials","error_type":"authentication"}}',
	]) {
		is(`openrouter: 401/auth is unauthorized: ${message}`, classify("openrouter", "keys", message), {
			action: "unauthorized",
			status: 401,
			persistentExhaust: false,
		});
	}
	const inFlight = '402: {"code":402,"message":"This request would exceed your available credits given your current in-flight requests.","metadata":{"reason":"in_flight_budget_exhausted","limit_source":"openrouter_in_flight_budget"}}';
	is("openrouter: 402 in-flight budget is ignored", classify("openrouter", "keys", inFlight), {
		action: "ignore",
		status: 402,
		persistentExhaust: false,
	});
	is("openrouter: statusless in-flight budget is ignored", classify("openrouter", "keys", '{"type":"error","error":{"type":"billing_error","message":"Retry after in-flight requests settle.","error_type":"payment_required","metadata":{"reason":"in_flight_budget_exhausted","limit_source":"openrouter_in_flight_budget"}}}'), {
		action: "ignore",
		status: 402,
		persistentExhaust: false,
	});
	for (const message of [
		'402: {"code":402,"message":"The request weight exceeds the budget.","metadata":{"reason":"weight_exceeds_budget","limit_source":"openrouter_credits"}}',
		'402: {"code":402,"message":"This request requires more credits, or fewer max_tokens.","metadata":{"limit_source":"openrouter_key_limit"}}',
		'402: {"code":402,"message":"Please use fewer max_tokens."}',
		'402: {"code":402,"message":"You requested up to 1000 tokens, but can only afford 20."}',
	]) {
		is(`openrouter: 402 request affordability is ignored: ${message}`, classify("openrouter", "keys", message), {
			action: "ignore",
			status: 402,
			persistentExhaust: false,
		});
	}
	for (const message of [
		'402: {"code":402,"message":"Insufficient credits. Add more using https://openrouter.ai/settings/credits","metadata":{"error_type":"payment_required"}}',
		'402 {"type":"error","error":{"type":"billing_error","message":"Payment Required","error_type":"payment_required"}}',
		'{"type":"error","error":{"type":"billing_error","message":"Payment Required","error_type":"payment_required"}}',
		"Insufficient credits. Add more",
	]) {
		is(`openrouter: 402 depletion is quota: ${message}`, classify("openrouter", "keys", message), {
			action: "quota",
			status: 402,
			persistentExhaust: true,
		});
	}
	const resetIso = new Date(Date.now() + 30 * MINUTE).toISOString();
	const budget403 = JSON.stringify({
		code: 403,
		message: `$5.00 of $5.00 used; resets ${resetIso}.`,
		metadata: { limit_source: "openrouter_key_limit", scope: "key_limit", resets_at: resetIso },
	});
	is("openrouter: 403 key limit with resets_at is rate-limited with cooldown", classify("openrouter", "keys", `403: ${budget403}`), {
		action: "rate-limited",
		status: 403,
		persistentExhaust: false,
		cooldownMs: (v) => typeof v === "number" && v > 29 * MINUTE && v <= 30 * MINUTE + 5000,
	});
	is("openrouter: 403 key limit with null resets_at is quota", classify("openrouter", "keys", '403: {"code":403,"message":"$5 of $5 used","metadata":{"limit_source":"openrouter_key_limit","resets_at":null}}'), {
		action: "quota",
		status: 403,
		persistentExhaust: true,
	});
	is("openrouter: 403 key limit without reset is quota", classify("openrouter", "keys", '403: {"code":403,"message":"Key limit exhausted","metadata":{"limit_source":"openrouter_key_limit"}}'), {
		action: "quota",
		status: 403,
		persistentExhaust: true,
	});
	for (const message of [
		'403: {"code":403,"message":"Workspace budget exhausted","metadata":{"limit_source":"openrouter_guardrail_budget"}}',
		'403: {"code":403,"message":"Workspace budget exhausted","metadata":{"limit_source":"openrouter_workspace_budget"}}',
		'403: {"code":403,"message":"Input was flagged","metadata":{"error_type":"content_policy_violation","flagged_input":"overloaded"}}',
		'403: {"code":403,"message":"Model refused","metadata":{"error_type":"refusal"}}',
		'403: {"code":403,"message":"Permission policy denied","metadata":{"error_type":"permission_denied"}}',
		'403: {"code":403,"message":"Request blocked: prompt injection patterns detected"}',
		'403: {"code":403,"message":"This model is not available in your region."}',
		"403: unknown policy error",
	]) {
		is(`openrouter: 403 is ignored, never unauthorized: ${message}`, classify("openrouter", "keys", message), {
			action: "ignore",
			status: 403,
			persistentExhaust: false,
		});
	}
	for (const message of [
		'429: {"code":429,"message":"Rate limit exceeded","metadata":{"headers":{"X-Should-Retry":"false"}}}',
		'429: {"code":429,"message":"X-Should-Retry: false"}',
		'429: {"code":429,"message":"Request too large for model capacity"}',
		'429: {"code":429,"message":"Request cannot fit the model limit","metadata":{"retry_after_seconds":null}}',
	]) {
		is(`openrouter: non-retryable 429 is ignored: ${message}`, classify("openrouter", "keys", message), {
			action: "ignore",
			status: 429,
			persistentExhaust: false,
		});
	}
	is("openrouter: 429 with provider_code is overloaded", classify("openrouter", "keys", '429: {"code":429,"message":"Provider returned error","metadata":{"provider_code":"rate_limit_exceeded"}}'), {
		action: "overloaded",
		status: 429,
		persistentExhaust: false,
	});
	is("openrouter: ordinary 429 is rate-limited", classify("openrouter", "keys", '429: {"code":429,"message":"Rate limit exceeded","metadata":{"error_type":"rate_limit_exceeded"}}'), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("openrouter: 429 metadata raw insufficient_quota never becomes persistent quota", classify("openrouter", "keys", '429: {"code":429,"message":"Rate limit exceeded","metadata":{"error_type":"rate_limit_exceeded","raw":"{\\"error\\":{\\"code\\":\\"insufficient_quota\\"}}"}}\n{"error":{"code":"insufficient_quota"}}'), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	for (const message of [
		'503: {"code":503,"message":"Provider returned error","metadata":{"error_type":"provider_overloaded"}}',
		'503 {"type":"error","error":{"type":"overloaded_error","message":"Provider is temporarily overloaded"}}',
	]) {
		is(`openrouter: 503 provider overload is overloaded: ${message}`, classify("openrouter", "keys", message), {
			action: "overloaded",
			status: 503,
			persistentExhaust: false,
		});
	}
	is("openrouter: 503 routing with no provider is ignored", classify("openrouter", "keys", '503: {"code":503,"message":"No available model provider that meets your routing requirements"}'), {
		action: "ignore",
		status: 503,
		persistentExhaust: false,
	});
	for (const status of [400, 404, 408, 412, 413, 422, 500, 502, 504, 524]) {
		is(`openrouter: ${status} is explicitly ignored despite trigger words`, classify("openrouter", "keys", `${status}: {"error":"insufficient_quota overloaded Invalid API key rate limit exceeded"}`), {
			action: "ignore",
			status,
			persistentExhaust: false,
		});
	}
	for (const [label, message, expected] of [
		["payment_required", '{"type":"error","error":{"type":"billing_error","message":"Payment Required","error_type":"payment_required"}}', { action: "quota", status: 402, persistentExhaust: true }],
		["billing_error", '{"type":"error","error":{"type":"billing_error","message":"Billing error"}}', { action: "quota", status: 402, persistentExhaust: true }],
		["rate_limit_exceeded", '{"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded","error_type":"rate_limit_exceeded"}}', { action: "rate-limited", status: 429, persistentExhaust: false }],
		["rate_limit_error", '{"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}', { action: "rate-limited", status: 429, persistentExhaust: false }],
		["provider_overloaded", '{"type":"error","error":{"type":"overloaded_error","message":"Provider is temporarily overloaded","error_type":"provider_overloaded"}}', { action: "overloaded", persistentExhaust: false }],
		["overloaded_error", '{"type":"error","error":{"type":"overloaded_error","message":"Provider is temporarily overloaded"}}', { action: "overloaded", persistentExhaust: false }],
		["authentication", '{"type":"error","error":{"type":"authentication_error","message":"Invalid credentials","error_type":"authentication"}}', { action: "unauthorized", status: 401, persistentExhaust: false }],
		["authentication_error", '{"type":"error","error":{"type":"authentication_error","message":"Invalid credentials"}}', { action: "unauthorized", status: 401, persistentExhaust: false }],
		["Invalid API key", "Invalid API key", { action: "unauthorized", status: 401, persistentExhaust: false }],
	]) {
		is(`openrouter: statusless fallback ${label}`, classify("openrouter", "keys", message), expected);
	}
	is("openrouter: rateLimit off gates rate-limited fallback", classify("openrouter", "keys", "Rate limit exceeded", { ...ALL_ON, rateLimit: false }), {
		action: "ignore",
		status: 429,
		persistentExhaust: false,
	});
}

// --- google adapter
{
	const googleBody = (error) => JSON.stringify({ error });
	const detailsWith = (overrides = {}) => [
		{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", ...(overrides.reason ? { reason: overrides.reason } : {}) },
		...((overrides.violations ?? []).length
			? [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: overrides.violations }]
			: []),
		...(overrides.retryDelay ? [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: overrides.retryDelay }] : []),
	];
	const invalidKey = googleBody({
		code: 400,
		message: "API key not valid. Please pass a valid API key.",
		status: "INVALID_ARGUMENT",
		details: detailsWith({ reason: "API_KEY_INVALID" }),
	});
	is("google: 400 API_KEY_INVALID is unauthorized", classify("google", "keys", invalidKey), {
		action: "unauthorized",
		status: 400,
		persistentExhaust: false,
	});
	is("google: 400 API key not valid message is unauthorized", classify("google", "keys", googleBody({ code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" })), {
		action: "unauthorized",
		status: 400,
		persistentExhaust: false,
	});
	is("google: 401 UNAUTHENTICATED is unauthorized", classify("google", "keys", googleBody({ code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" })), {
		action: "unauthorized",
		status: 401,
		persistentExhaust: false,
	});
	is("google: 403 leaked key is unauthorized", classify("google", "keys", googleBody({ code: 403, message: "Your API key was reported as leaked. Please use another API key.", status: "PERMISSION_DENIED" })), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});
	is("google: 403 API_KEY_SERVICE_BLOCKED is unauthorized", classify("google", "keys", googleBody({ code: 403, message: "API key blocked", status: "PERMISSION_DENIED", details: detailsWith({ reason: "API_KEY_SERVICE_BLOCKED" }) })), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});
	is("google: 402 prepayment credits are depleted is quota", classify("google", "keys", googleBody({ code: 402, message: "Your prepayment credits are depleted. Please go to AI Studio.", status: "RESOURCE_EXHAUSTED" })), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});
	is("google: official Prepay balance depleted wording is quota", classify("google", "keys", googleBody({ code: 402, message: "Your Prepay credit balance is depleted.", status: "RESOURCE_EXHAUSTED" })), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});
	is("google: 429 monthly spending cap is rate-limited", classify("google", "keys", googleBody({ code: 429, message: "Your project has exceeded its monthly spending cap.", status: "RESOURCE_EXHAUSTED" })), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("google: FREE_TIER_VERIFICATION_REQUIRED is ignored", classify("google", "keys", googleBody({ code: 403, message: "Project 1 must be verified before it can use the Gemini API Free tier.", status: "PERMISSION_DENIED", details: detailsWith({ reason: "FREE_TIER_VERIFICATION_REQUIRED" }) })), {
		action: "ignore",
		status: 403,
		persistentExhaust: false,
	});
	is("google: 400 free tier unavailable in country is ignored", classify("google", "keys", googleBody({ code: 400, message: "Gemini API free tier is not available in your country. Please enable billing on your project in Google AI Studio.", status: "FAILED_PRECONDITION" })), {
		action: "ignore",
		status: 400,
		persistentExhaust: false,
	});
	is("google: 429 limit: 0 is ignored", classify("google", "keys", googleBody({ code: 429, message: "You exceeded your current quota. * Quota exceeded for metric: x, limit: 0, model: gemini-2.5-flash\nPlease retry in 3.8s.", status: "RESOURCE_EXHAUSTED", details: detailsWith({ retryDelay: "3s" }) })), {
		action: "ignore",
		status: 429,
		persistentExhaust: false,
	});
	is("google: 403 billing payment issue is ignored", classify("google", "keys", googleBody({ code: 403, message: "Your billing account has a payment or verification issue.", status: "PERMISSION_DENIED" })), {
		action: "ignore",
		status: 403,
		persistentExhaust: false,
	});
	is("google: 403 project denied access is ignored", classify("google", "keys", googleBody({ code: 403, message: "Your project has been denied access. Please contact support.", status: "PERMISSION_DENIED" })), {
		action: "ignore",
		status: 403,
		persistentExhaust: false,
	});
	const perDay = googleBody({
		code: 429,
		message: "You exceeded your current quota. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests. Please retry in 22.9s.",
		status: "RESOURCE_EXHAUSTED",
		details: detailsWith({
			violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier", quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests" }],
			retryDelay: "22s",
		}),
	});
	is("google: 429 PerDay uses midnight Pacific cooldown, not retryDelay", classify("google", "keys", perDay), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => typeof v === "number" && v > 0 && v <= 24 * 60 * MINUTE,
	});
	const perMinute = googleBody({
		code: 429,
		message: "You exceeded your current quota. Please retry in 22.9s.",
		status: "RESOURCE_EXHAUSTED",
		details: detailsWith({
			violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier", quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests" }],
			retryDelay: "22s",
		}),
	});
	is("google: 429 PerMinute uses RetryInfo retryDelay cooldown", classify("google", "keys", perMinute), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => typeof v === "number" && v >= 21_000 && v <= 23_000,
	});
	is("google: 429 TPM parses Please retry in message", classify("google", "keys", googleBody({ code: 429, message: "Quota exceeded for TPM. Please retry in 3.5s.", status: "RESOURCE_EXHAUSTED" })), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => typeof v === "number" && v >= 3_300 && v <= 3_700,
	});
	is("google: legacy 429 Resource exhausted is rate-limited with default cooldown", classify("google", "keys", googleBody({ code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" })), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => v === undefined,
	});
	is("google: normal 429 template is rate-limited", classify("google", "keys", googleBody({ code: 429, message: "You exceeded your current quota, please check your plan and billing details.", status: "RESOURCE_EXHAUSTED" })), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("google: stream prefix error uses inner JSON status and RetryInfo", classify("google", "keys", `got status: RESOURCE_EXHAUSTED. ${googleBody({ code: 429, message: "Quota exceeded", status: "RESOURCE_EXHAUSTED", details: detailsWith({ retryDelay: "12s" }) })}`), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => typeof v === "number" && v >= 11_000 && v <= 13_000,
	});
	for (const message of [
		googleBody({ code: 503, message: "The model is overloaded. Please try again later.", status: "UNAVAILABLE" }),
		googleBody({ code: 503, message: "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.", status: "UNAVAILABLE" }),
		googleBody({ code: 503, message: "Service unavailable", status: "UNAVAILABLE" }),
	]) {
		is(`google: 503 overload is overloaded: ${message}`, classify("google", "keys", message), {
			action: "overloaded",
			status: 503,
			persistentExhaust: false,
		});
	}
	for (const [status, statusName] of [[400, "INVALID_ARGUMENT"], [404, "NOT_FOUND"], [409, "ALREADY_EXISTS"], [499, "CANCELLED"], [500, "INTERNAL"], [501, "UNIMPLEMENTED"], [504, "DEADLINE_EXCEEDED"]]) {
		is(`google: ${status} ${statusName} is ignored`, classify("google", "keys", googleBody({ code: status, message: "Request error", status: statusName })), {
			action: "ignore",
			status,
			persistentExhaust: false,
		});
	}
	is("google: rateLimit off gates 429 to ignore", classify("google", "keys", perMinute, { ...ALL_ON, rateLimit: false }), {
		action: "ignore",
		status: 429,
		persistentExhaust: false,
	});
}

// --- xai adapter
{
	const xaiGenuinePhrases = [
		"Your team 123 has either used all available credits or reached its monthly spending limit.",
		"used all available credits",
		"You have run out of credits",
		"out of credits",
		"You have either run out of available resources or do not have an active Grok subscription.",
		"subscription:free-usage-exhausted",
		"Your newly created team doesn't have any credits",
		"Your team does not have any credits",
	];
	for (const phrase of xaiGenuinePhrases) {
		is(`xai: explicit credit exhaustion is quota: ${phrase}`, classify("xai", "keys", `xai API error (403): 403 "${phrase}"`), {
			action: "quota",
			status: 403,
			persistentExhaust: true,
		});
	}
	const xaiPeriodicPhrases = [
		"reached its monthly spending limit",
		"spending limit reached",
		"personal-team-blocked:spending-limit",
	];
	for (const phrase of xaiPeriodicPhrases) {
		is(`xai: periodic spending cap is rate-limited: ${phrase}`, classify("xai", "keys", `xai API error (403): 403 "${phrase}"`), {
			action: "rate-limited",
			status: 403,
			persistentExhaust: false,
		});
	}
	const xaiNonBillingPhrases = [
		"all available credits",
		"purchase more credits",
		"raise your spending limit",
		"you need a Grok subscription",
	];
	for (const phrase of xaiNonBillingPhrases) {
		is(`xai: billing upsell/subscription wording is unauthorized: ${phrase}`, classify("xai", "keys", `xai API error (403): 403 "${phrase}"`), {
			action: "unauthorized",
			status: 403,
			persistentExhaust: false,
		});
	}
	is("xai: 429 credit exhaustion remains quota", classify("xai", "keys", 'xai API error (429): 429 "Your team has used all available credits or reached its monthly spending limit."'), {
		action: "quota",
		status: 429,
		persistentExhaust: true,
	});
	is("xai: statusless credit exhaustion is quota", classify("xai", "keys", "You have run out of credits or need a Grok subscription."), {
		action: "quota",
		status: 402,
		persistentExhaust: true,
	});
	is("xai: negated billing wording is stripped before billing checks", classify("xai", "keys", 'xai API error (403): 403 "Forbidden; no credits were charged"'), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});
	is("xai: negated payment wording is stripped", classify("xai", "keys", 'xai API error (403): 403 "Forbidden; no payment required"'), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});
	for (const message of [
		'xai API error (400): 400 "Incorrect API key provided: xa***en"',
		'400 {"code":"invalid-argument","error":"Incorrect API key provided."}',
		"invalid api key",
	]) {
		is(`xai: invalid key is unauthorized 400: ${message}`, classify("xai", "keys", message), {
			action: "unauthorized",
			status: 400,
			persistentExhaust: false,
		});
	}
	is("xai: ordinary 401 is unauthorized", classify("xai", "keys", 'xai API error (401): 401 "No credentials presented."'), {
		action: "unauthorized",
		status: 401,
		persistentExhaust: false,
	});
	is("xai: ordinary 403 is unauthorized", classify("xai", "keys", 'xai API error (403): 403 "Your API key or team doesn\'t have permission to perform the action."'), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});
	is("xai: 429 RPM 0/0 is rate-limited, not persistent quota", classify("xai", "keys", 'xai API error (429): 429 "Requests per Minute (actual/limit): 0/0"'), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("xai: ordinary 429 is rate-limited", classify("xai", "keys", 'xai API error (429): 429 "Rate limit exceeded"'), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	for (const status of [404, 422, 500, 502, 503, 504]) {
		is(`xai: ${status} falls through to ignore`, classify("xai", "keys", `xai API error (${status}): ${status} "Server or request error"`), {
			action: "ignore",
			status,
			persistentExhaust: false,
		});
	}
	is("xai: 529 remains overloaded", classify("xai", "keys", 'xai API error (529): 529 "The model is overloaded"'), {
		action: "overloaded",
		status: 529,
		persistentExhaust: false,
	});
}
// --- v0.2.2 worker 1: adapter safety fixes (H2/H3/M1-M4)
{
	const googleShort429 = JSON.stringify({
		error: {
			code: "quota_exceeded",
			message: "Rate limit exceeded, retry in 10s",
			details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "10s" }],
		},
	});
	is("google: short quota_exceeded 429 with retryDelay uses retryDelay, not midnight", classify("google", "keys", googleShort429), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => typeof v === "number" && v >= 9_000 && v <= 11_000,
	});
	is("google: daily quota wording still uses Pacific midnight cooldown", classify("google", "keys", JSON.stringify({ error: { code: 429, message: "You exceeded your current daily quota.", status: "RESOURCE_EXHAUSTED" } })), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => typeof v === "number" && v > 0 && v <= 24 * 60 * MINUTE,
	});

	is("openai: policy 403 mentioning re-authenticate is ignored, not refresh-failed", classify("openai", "oauth", '403 {"code":403,"message":"chatpass_v2_scope_not_authorized: please re-authenticate"}'), {
		action: "ignore",
		status: 403,
		persistentExhaust: false,
	});
	is("openai-codex: policy 403 mentioning re-authenticate is ignored, not refresh-failed", classify("openai-codex", "oauth", '403 {"code":403,"message":"chatpass_v2_scope_not_authorized: please re-authenticate"}'), {
		action: "ignore",
		status: 403,
		persistentExhaust: false,
	});
	is("openai: 400 body quoting refresh_token is ignored, not refresh-failed", classify("openai", "oauth", '400 {"message":"do not re-authenticate; refresh_token is not required"}'), {
		action: "ignore",
		status: 400,
		persistentExhaust: false,
	});
	is("openai: 429 body quoting token_expired stays rate-limited", classify("openai", "oauth", '429 {"message":"rate limit exceeded; token_expired is not the cause"}'), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});

	for (const message of ["500 upstream forbidden content-policy refusal", "400 unauthorized prompt template rejected", "422 forbidden model parameter"]) {
		const status = Number(message.slice(0, 3));
		is(`generic: non-auth status mentioning forbidden/unauthorized is ignored: ${message}`, classify("gemini", "keys", message), {
			action: "ignore",
			status,
			persistentExhaust: false,
		});
	}
	is("generic: invalid_api_key still authorizes on a non-auth status", classify("gemini", "keys", "400 invalid_api_key"), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});
	for (const message of [
		'402 {"error":{"message":"This request requires more credits, or fewer max_tokens."}}',
		'402 {"error":{"message":"Please use fewer max_tokens."}}',
		'402 {"error":{"message":"You requested up to 1000 tokens, but can only afford 20."}}',
	]) {
		is(`generic: request-size 402 is ignored: ${message}`, classify("gemini", "keys", message), {
			action: "ignore",
			status: 402,
			persistentExhaust: false,
		});
	}
	is("generic: 429 RPM with negated insufficient_quota is rate-limited", classify("gemini", "keys", "429 Rate limit exceeded (RPM). This is not insufficient_quota."), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("generic: 429 TPM with negated quota warning is rate-limited", classify("gemini", "keys", "429 Quota exceeded for TPM. This is not an insufficient_quota error."), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});

	for (const message of [
		'xai API error (500): 500 "spending limit"',
		'xai API error (404): 404 "You need a Grok subscription"',
		'xai API error (400): 400 "spending limit"',
	]) {
		is(`xai: billing wording on a non-billing status is ignored: ${message}`, classify("xai", "keys", message), {
			action: "ignore",
			persistentExhaust: false,
		});
	}

	const lowBalanceAdvisory =
		'402 {"type":"error","error":{"type":"billing_error","message":"Your account balance is running low. To prevent overspending, requests are rate limited. Top up to avoid running out of credits."}}';
	is("fireworks: low-balance throttle with advisory out-of-credits wording stays rate-limited", classify("fireworks", "keys", lowBalanceAdvisory), {
		action: "rate-limited",
		status: 402,
		persistentExhaust: false,
	});
	is("fireworks: low-balance throttle with negated billing wording stays rate-limited", classify("fireworks", "keys", "402 requests are rate limited; no credits were charged"), {
		action: "rate-limited",
		status: 402,
		persistentExhaust: false,
	});

	const WEEK_MS = 7 * 24 * 60 * MINUTE;
	const farResetMs = Date.now() + 100 * 24 * 60 * MINUTE;
	is("openai-codex: far-future resets_at is clamped to 7 days", classify("openai-codex", "oauth", `429 {"error":{"type":"usage_limit_reached","resets_at":${farResetMs}}}`), {
		action: "quota",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => v === WEEK_MS,
	});
	is("openai-codex: giant resets_in_seconds is clamped to 7 days", classify("openai-codex", "oauth", '429 {"error":{"type":"usage_limit_reached","resets_in_seconds":999999999}}'), {
		action: "quota",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => v === WEEK_MS,
	});
	is("openai-codex: absurd Try again hours is clamped to 7 days", classify("openai-codex", "oauth", "429 You have hit your ChatGPT usage limit. Try again in ~999999 hours."), {
		action: "quota",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => v === WEEK_MS,
	});
	is("openai-codex: implausible resets_at is ignored", classify("openai-codex", "oauth", '429 {"error":{"type":"usage_limit_reached","resets_at":99999999999999999999}}'), {
		action: "quota",
		status: 429,
		persistentExhaust: false,
		cooldownMs: (v) => v === undefined,
	});
	const farIso = new Date(Date.now() + 100 * 24 * 60 * MINUTE).toISOString();
	const farOpenRouter = JSON.stringify({
		code: 403,
		message: `$5.00 of $5.00 used; resets ${farIso}.`,
		metadata: { limit_source: "openrouter_key_limit", resets_at: farIso },
	});
	is("openrouter: far-future resets_at cooldown is clamped to 7 days", classify("openrouter", "keys", `403: ${farOpenRouter}`), {
		action: "rate-limited",
		status: 403,
		persistentExhaust: false,
		cooldownMs: (v) => v === WEEK_MS,
	});
	const farMessageOnly = JSON.stringify({
		code: 403,
		message: `$5.00 of $5.00 used; resets ${farIso}.`,
		metadata: { limit_source: "openrouter_key_limit" },
	});
	is("openrouter: far-future message reset cooldown is clamped to 7 days", classify("openrouter", "keys", `403: ${farMessageOnly}`), {
		action: "rate-limited",
		status: 403,
		persistentExhaust: false,
		cooldownMs: (v) => v === WEEK_MS,
	});
}

// --- v0.2.3 exhaustion/attribution hardening (H1-H4, M1)
{
	// H1: status-guarded depletion fallbacks and complete negation stripping.
	is("H1: generic 400 billing wording is ignored", classify("groq", "keys", "400 Bad Request: insufficient credits for this prompt"), {
		action: "ignore",
		status: 400,
		persistentExhaust: false,
	});
	is("H1: generic 500 out-of-budget wording is ignored", classify("together", "keys", "500 Internal Error: out of budget"), {
		action: "ignore",
		status: 500,
		persistentExhaust: false,
	});
	is("H1: generic statusless request-size hold is ignored before depletion", classify("custom", "keys", "insufficient credits: requires more credits, or fewer max_tokens (temporary hold)"), {
		action: "ignore",
		status: 402,
		persistentExhaust: false,
	});
	is("H1: generic 429 transient limit with insufficient_credits stays rate-limited", classify("custom", "keys", "429 rate limit exceeded: insufficient_credits — upgrade plan"), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("H1: generic 429 transient limit with structured insufficient_quota stays quota", classify("custom", "keys", "429 rate limit exceeded: insufficient_quota"), {
		action: "quota",
		status: 429,
		persistentExhaust: true,
	});
	is("H1: generic expanded negation strips out-of-budget wording", classify("custom", "keys", "not out of budget"), {
		action: "ignore",
		status: 0,
		persistentExhaust: false,
	});
	is("H1: generic expanded negation strips credit-balance wording", classify("custom", "keys", "not credit balance is too low"), {
		action: "ignore",
		status: 0,
		persistentExhaust: false,
	});
	is("H1: neuralwatt 400 payment-required flag is ignored", classify("neuralwatt", "keys", "400 Bad Request: payment required flag missing"), {
		action: "ignore",
		status: 400,
		persistentExhaust: false,
	});
	is("H1: neuralwatt 400 negated payment-required is ignored", classify("neuralwatt", "keys", "400 Error: not payment required"), {
		action: "ignore",
		status: 400,
		persistentExhaust: false,
	});
	is("H1: openai 400 quoted insufficient_quota is ignored", classify("openai", "keys", "400 Bad Request: field references insufficient_quota"), {
		action: "ignore",
		status: 400,
		persistentExhaust: false,
	});
	is("H1: openai 429 negated insufficient_quota stays rate-limited", classify("openai", "keys", "429 Rate limit exceeded: not insufficient_quota"), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is("H1: google 400 quoted prepay depletion is ignored", classify("google", "keys", "400 invalid argument: mentions prepayment credits are depleted"), {
		action: "ignore",
		status: 400,
		persistentExhaust: false,
	});
	is("H1: openrouter statusless negated payment_required is ignored", classify("openrouter", "keys", "error: not payment_required"), {
		action: "ignore",
		status: 0,
		persistentExhaust: false,
	});
	is("H1: deepseek statusless negated insufficient balance is ignored", classify("deepseek", "keys", "error: not insufficient balance"), {
		action: "ignore",
		status: 0,
		persistentExhaust: false,
	});
	is("H1: xai 403 negated out-of-credits is unauthorized", classify("xai", "keys", 'xai API error (403): 403 "Error: not out of credits"'), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});

	// H2: resetting/periodic/scoped caps are non-persistent rate limits.
	is(
		"H2: anthropic 429 enforced_spend_limit_reached is rate-limited",
		classify("anthropic", "keys", '429 {"type":"error","error":{"type":"rate_limit_error","message":"You have reached your API usage limits.","details":{"error_code":"enforced_spend_limit_reached"}}}'),
		{ action: "rate-limited", status: 429, persistentExhaust: false },
	);
	is(
		"H2: anthropic statusless contract_spend_limit_reached is rate-limited",
		classify("anthropic", "keys", '{"type":"error","error":{"type":"rate_limit_error","details":{"error_code":"contract_spend_limit_reached"}}}'),
		{ action: "rate-limited", status: 429, persistentExhaust: false },
	);
	is(
		"H2: anthropic 400 usage limit with reset date is rate-limited with cooldown",
		classify("anthropic", "keys", '400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC."}}'),
		{
			action: "rate-limited",
			status: 400,
			persistentExhaust: false,
			cooldownMs: (value) => typeof value === "number" && value > 0 && value <= 7 * 24 * 60 * MINUTE,
		},
	);
	is(
		"H2: anthropic 400 workspace usage limit is rate-limited",
		classify("anthropic", "keys", '400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your workspace API usage limits."}}'),
		{ action: "rate-limited", status: 400, persistentExhaust: false },
	);
	is(
		"H2: anthropic 400 credit balance too low remains quota",
		classify("anthropic", "keys", '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}'),
		{ action: "quota", status: 400, persistentExhaust: true },
	);
	for (const code of [
		"project_spend_limit_exceeded",
		"organization_spend_limit_exceeded",
		"organization_usage_limit_exceeded",
		"api_key_spend_limit_exceeded",
		"billing_hard_limit_reached",
	]) {
		is(`H2: openai 429 ${code} is non-persistent rate-limited`, classify("openai", "keys", `429 ${code}`), {
			action: "rate-limited",
			status: 429,
			persistentExhaust: false,
		});
	}
	is("H2: openai 429 subscription sharing cap is non-persistent rate-limited", classify("openai", "keys", "429 subscription_sharing_usage_limit_exceeded"), {
		action: "rate-limited",
		status: 429,
		persistentExhaust: false,
	});
	is(
		"H2: openai scoped cap with resets_at carries cooldown",
		classify("openai", "keys", `429 project_spend_limit_exceeded {"resets_at":${Date.now() + 30 * MINUTE}}`),
		{
			action: "rate-limited",
			status: 429,
			persistentExhaust: false,
			cooldownMs: (value) => typeof value === "number" && value > 29 * MINUTE && value <= 30 * MINUTE + 5000,
		},
	);
	is("H2: openai credit_balance_exhausted remains persistent quota", classify("openai", "keys", "429 credit_balance_exhausted"), {
		action: "quota",
		status: 429,
		persistentExhaust: true,
	});
	is(
		"H2: google monthly spending cap is rate-limited",
		classify("google", "keys", JSON.stringify({ error: { code: 429, message: "Your project has exceeded its monthly spending cap.", status: "RESOURCE_EXHAUSTED" } })),
		{ action: "rate-limited", status: 429, persistentExhaust: false },
	);
	is(
		"H2: neuralwatt API key allowance reached is rate-limited",
		classify("neuralwatt", "keys", "402 API key allowance reached. Increase the limit in your dashboard."),
		{ action: "rate-limited", status: 402, persistentExhaust: false },
	);
	is(
		"H2: neuralwatt session spending cap is rate-limited",
		classify("neuralwatt", "keys", '402 {"error":{"message":"Session spending cap reached.","code":"payment_required"}}'),
		{ action: "rate-limited", status: 402, persistentExhaust: false },
	);
	is(
		"H2: neuralwatt monthly overage spending limit is rate-limited",
		classify("neuralwatt", "keys", "402 Monthly overage spending limit reached."),
		{ action: "rate-limited", status: 402, persistentExhaust: false },
	);
	is(
		"H2: xai monthly spending limit is rate-limited",
		classify("xai", "keys", 'xai API error (403): 403 "Your team has reached its monthly spending limit."'),
		{ action: "rate-limited", status: 403, persistentExhaust: false },
	);
	is(
		"H2: xai personal-team spending-limit block is rate-limited",
		classify("xai", "keys", 'xai API error (403): 403 "personal-team-blocked:spending-limit"'),
		{ action: "rate-limited", status: 403, persistentExhaust: false },
	);

	// H3: tightened xAI billing matching.
	for (const message of [
		"429 Rate limit reached. Purchase more credits to increase your rate limit.",
		"429 Too many requests. Check your spending limit settings.",
	]) {
		is(`H3: xai 429 upsell stays rate-limited: ${message}`, classify("xai", "keys", message), {
			action: "rate-limited",
			status: 429,
			persistentExhaust: false,
		});
	}
	is("H3: xai subscription-gated 403 is unauthorized, not quota", classify("xai", "keys", 'xai API error (403): 403 "This model requires an active Grok subscription."'), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});
	is("H3: xai bare all-available-credits 403 is unauthorized, not quota", classify("xai", "keys", 'xai API error (403): 403 "all available credits"'), {
		action: "unauthorized",
		status: 403,
		persistentExhaust: false,
	});

	// H4: Fireworks low-balance variants and explicit empty wording.
	for (const message of [
		'402 {"type":"error","error":{"type":"billing_error","message":"Your account balance is low. Please add credits to continue."}}',
		"402 Your balance is getting low. Requests may be rate limited.",
		"402 Your account balance is low and requests are being rate limited.",
	]) {
		is(`H4: fireworks low-balance variant stays rate-limited: ${message}`, classify("fireworks", "keys", message), {
			action: "rate-limited",
			status: 402,
			persistentExhaust: false,
			reason: "402 low balance — rate limited",
		});
	}
	for (const message of [
		"402 Your balance is $0.00; requests are rate limited.",
		"402 Your credits have been exhausted.",
		"402 credits are exhausted",
	]) {
		is(`H4: fireworks explicit empty wording remains quota: ${message}`, classify("fireworks", "keys", message), {
			action: "quota",
			status: 402,
			persistentExhaust: true,
		});
	}

	// M1: OpenRouter prose reset phrasing.
	for (const phrase of ["monthly", "daily", "weekly", "hourly", "tomorrow", "in 30 minutes"]) {
		is(`M1: openrouter key limit with resets ${phrase} is rate-limited`, classify("openrouter", "keys", `403 openrouter_key_limit exceeded; resets ${phrase}`), {
			action: "rate-limited",
			status: 403,
			persistentExhaust: false,
		});
	}
}
console.log(`\n${checks - failures}/${checks} adapter checks pass`);
if (failures > 0) process.exit(1);
