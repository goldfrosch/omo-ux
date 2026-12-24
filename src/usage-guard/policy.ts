/** When an account counts as used up. Pure: no host imports, so tests run under plain bun. */

export interface UsageWindow {
	id: string;
	label: string;
	usedPercent: number;
	resetsAt?: string;
}

export interface UsageReading {
	windows: readonly UsageWindow[];
	/** Epoch ms the provider reported these numbers. */
	readAt: number;
}

export interface GuardRule {
	maxUsedPercent: number;
	maxAgeMs: number;
}

export type Verdict =
	| { kind: "ok" }
	| { kind: "over"; window: UsageWindow; until: number }
	| { kind: "unknown"; reason: string };

/**
 * Providers the guard can hold, with the account-wide windows it watches. A provider belongs here only if omo moves
 * to its next account when a request is refused; Claude picks accounts in its own lane, so it is left alone.
 */
export const GUARDED_WINDOWS: Readonly<Record<string, readonly string[]>> = {
	"chatgpt-subscription": ["codex:primary", "codex:secondary"],
};

/** The account is over while any watched window is at the limit; `until` is when the last of those resets. */
export function judge(provider: string, reading: UsageReading | undefined, rule: GuardRule, now: number): Verdict {
	if (!reading) return { kind: "unknown", reason: "no usage reading" };
	if (now - reading.readAt > rule.maxAgeMs) return { kind: "unknown", reason: "usage reading is out of date" };
	const watched = reading.windows.filter((window) => GUARDED_WINDOWS[provider]?.includes(window.id));
	if (watched.length === 0) return { kind: "unknown", reason: "usage reading has no 5h or 7d window" };
	let over: { window: UsageWindow; until: number } | undefined;
	let missingReset = false;
	for (const window of watched) {
		if (window.usedPercent < rule.maxUsedPercent) continue;
		const until = Date.parse(window.resetsAt ?? "");
		if (Number.isNaN(until)) missingReset = true;
		else if (until > now && until > (over?.until ?? 0)) over = { window, until };
	}
	if (over) return { kind: "over", ...over };
	return missingReset ? { kind: "unknown", reason: "over the limit, but no reset time was reported" } : { kind: "ok" };
}
