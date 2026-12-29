// notification.ts — compact, gated user-facing notifications.

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { formatAmount, formatRemaining, primaryBucket } from "./quota.ts";
import type {
	NotificationLevel,
	QuotaSnapshot,
	RotationEvent,
	RotationReason,
	RotationStrategy,
} from "./types.ts";

/** Mask a key or id, showing only its last four characters. */
export function maskKey(value: string): string {
	const suffix = value.length > 4 ? value.slice(-4) : "";
	return `••••${suffix}`;
}

/**
 * Rotation notification gate. Quiet hides routine rate-limit rotations but keeps
 * non-self-healing failures (unauthorized/quota/refresh-failed); silent hides all.
 */
export function rotationIsNotifiable(
	level: NotificationLevel | undefined,
	reason: RotationReason,
): boolean {
	const resolved = level ?? "all";
	if (resolved === "silent") return false;
	if (resolved === "quiet") return reason !== "rate-limited";
	return true;
}

/** Routine notices (overloads, strategy advances) only show at the default level. */
export function isRoutineNotifiable(level: NotificationLevel | undefined): boolean {
	return (level ?? "all") === "all";
}

/** One-line rotation notice: "🔑 keygate: <provider> <from> → <to> (<reason>, <N> left)". */
export function notifyRotation(
	ui: ExtensionUIContext,
	event: RotationEvent,
	level: NotificationLevel | undefined = "all",
): void {
	if (!rotationIsNotifiable(level, event.reason)) return;
	const left = event.remainingLive === undefined ? "" : `, ${event.remainingLive} left`;
	const text =
		`🔑 keygate: ${event.provider} ${event.fromKey} → ${event.toKey} ` +
		`(${event.reason}${left})`;
	try {
		ui.notify(text, "warning");
	} catch {
		// No UI available (print mode, headless).
	}
}

/** One-line provider overload notice (no key change). */
export function notifyOverloaded(
	ui: ExtensionUIContext,
	provider: string,
	cooldownMs: number,
	level: NotificationLevel | undefined = "all",
): void {
	if (!isRoutineNotifiable(level)) return;
	const seconds = Math.max(1, Math.ceil(cooldownMs / 1000));
	const text = `🔑 keygate: ${provider} overloaded — cooldown ${seconds}s (no key change)`;
	try {
		ui.notify(text, "warning");
	} catch {
		// No UI available.
	}
}

/** Pool exhaustion is never gated: the user's request is the one that fails. */
export function notifyExhausted(
	ui: ExtensionUIContext,
	provider: string,
	failedKeys: ReadonlyArray<string>,
	kind: "keys" | "oauth" = "keys",
	temporary = false,
): void {
	const list = failedKeys.length > 0 ? failedKeys.join(", ") : "(none)";
	const noun = kind === "oauth" ? "accounts" : "keys";
	const text = temporary
		? `🔑 keygate: ${provider} — all ${noun} cooled down or unavailable (${list}). Surfacing original error.`
		: `🔑 keygate: ${provider} — all ${noun} exhausted (${list}). Surfacing original error.`;
	try {
		ui.notify(text, "error");
	} catch {
		// No UI available.
	}
}

/** One-time capability notice; never gated by notifications. */
export function notifyOAuthUnsupported(ui: ExtensionUIContext, detail: string): void {
	try {
		ui.notify(
			`🔑 keygate: OAuth account pools are unavailable in this pi build — ${detail}. ` +
				`API-key pools are unaffected.`,
			"warning",
		);
	} catch {
		// No UI available.
	}
}

/** A strategy swap: the pool moved to another entry without a failure. */
export interface AdvanceEvent {
	provider: string;
	fromKey: string;
	toKey: string;
	strategy: RotationStrategy;
	detail?: string | undefined;
}

/** One-line strategy-swap notice. */
export function notifyAdvance(
	ui: ExtensionUIContext,
	event: AdvanceEvent,
	level: NotificationLevel | undefined = "all",
): void {
	if (!isRoutineNotifiable(level)) return;
	const text =
		`🔑 keygate: ${event.provider} ${event.fromKey} → ${event.toKey} ` +
		`(${event.strategy}${event.detail ? `, ${event.detail}` : ""})`;
	try {
		ui.notify(text, "info");
	} catch {
		// No UI available.
	}
}

/** Short description of the entry a swap landed on, from its primary bucket. */
export function advanceDetail(snapshot: QuotaSnapshot | undefined, now: number): string | undefined {
	const bucket = primaryBucket(snapshot);
	if (!bucket) return undefined;
	const parts: string[] = [];
	if (bucket.usedPct !== undefined) {
		parts.push(`${bucket.id} ${Math.round(bucket.usedPct)}%`);
	} else if (bucket.remaining !== undefined) {
		parts.push(`${bucket.id} ${formatAmount(bucket.remaining, bucket.unit)} left`);
	}
	if (bucket.resetAt !== undefined && bucket.resetAt > now) {
		parts.push(`resets in ${formatRemaining(bucket.resetAt - now)}`);
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}
