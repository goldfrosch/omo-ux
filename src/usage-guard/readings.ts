import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@code-yeongyu/senpi";
import type { UsageReading, UsageWindow } from "./policy.ts";

/**
 * An account's latest usage. omo's live readings come first; print mode has none, so there the file another omo
 * keeps up to date is read instead. Never written.
 */
export function usageOf(pi: Pick<ExtensionAPI, "getSubscriptionLimits">, agentDir: string, account: string): UsageReading | undefined {
	const live = pi.getSubscriptionLimits().find((limits) => `${limits.provider}/${limits.account}` === account);
	if (live) return { windows: live.windows, readAt: Date.parse(live.reportedAt) };
	return readingFromFile(join(agentDir, "subscription-usage.json"), account);
}

function readingFromFile(path: string, account: string): UsageReading | undefined {
	let parsed: { accounts?: Record<string, { windows?: unknown; updatedAt?: unknown }> } | null;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		// Missing or half-written: the caller reports the account as having no reading.
		return undefined;
	}
	const entry = parsed?.accounts?.[account];
	if (!entry || !Array.isArray(entry.windows) || typeof entry.updatedAt !== "number") return undefined;
	return { windows: entry.windows.filter(isWindow), readAt: entry.updatedAt };
}

function isWindow(value: unknown): value is UsageWindow {
	const window = value as Partial<UsageWindow> | null;
	return typeof window?.id === "string" && typeof window.label === "string" && typeof window.usedPercent === "number";
}
