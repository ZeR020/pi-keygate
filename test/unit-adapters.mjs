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
is("neuralwatt: 402 API key allowance reached is quota", classify("neuralwatt", "keys", "402 API key allowance reached"), {
	action: "quota",
	status: 402,
	persistentExhaust: true,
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
	"openai: 429 subscription_sharing_usage_limit_exceeded on accounts is non-persistent quota",
	classify("openai", "oauth", "429 subscription_sharing_usage_limit_exceeded"),
	{ action: "quota", status: 429, persistentExhaust: false },
);
is(
	"openai: 429 subscription_sharing_workplace_individual_usage_limit_exceeded on accounts is non-persistent quota",
	classify("openai", "oauth", "429 subscription_sharing_workplace_individual_usage_limit_exceeded"),
	{ action: "quota", status: 429, persistentExhaust: false },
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
	is("generic: explicit depletion still wins over an RPM 429", classify("gemini", "keys", "429 requests per minute exceeded; insufficient credit balance"), {
		action: "quota",
		status: 429,
		persistentExhaust: true,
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
	is("generic: insufficient credits inside a 429 still exhausts keys", classify("gemini", "keys", "429 requests per minute exceeded; insufficient credits"), {
		action: "quota",
		status: 429,
		persistentExhaust: true,
	});
	is("generic: no credits remaining inside a 429 still exhausts keys", classify("gemini", "keys", "429 requests per minute exceeded; no credits remaining"), {
		action: "quota",
		status: 429,
		persistentExhaust: true,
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
	is("oauth: bare token_expired stays refresh-failed", classify("openai", "oauth", "token_expired"), {
		action: "refresh-failed",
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
	const billingCodes = [
		"credit_balance_exhausted",
		"billing_not_active",
		"api_key_spend_limit_exceeded",
		"project_spend_limit_exceeded",
		"organization_spend_limit_exceeded",
		"organization_usage_limit_exceeded",
		"billing_hard_limit_reached",
		"insufficient_quota",
	];
	for (const code of billingCodes) {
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
		"openai: 429 JSON spend-limit code is quota",
		classify("openai", "keys", 'OpenAI API error (429): {"message":"limit","type":"insufficient_quota","param":null,"code":"api_key_spend_limit_exceeded"}'),
		{ action: "quota", status: 429, persistentExhaust: true },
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
console.log(`\n${checks - failures}/${checks} adapter checks pass`);
if (failures > 0) process.exit(1);
