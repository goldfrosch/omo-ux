import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GUARDED_WINDOWS } from "./policy.ts";

const CONFIG_FILENAME = "omo-ux.json";
/** omo polls ChatGPT usage every 2.5 minutes, so this allows a few missed polls. */
const DEFAULT_MAX_AGE_MINUTES = 10;

export interface GuardConfig {
	/** "<provider>/<account id>" (the key format of omo's subscription-usage.json) to the used percent it stops at. */
	limits: ReadonlyMap<string, number>;
	/** Older readings never pause an account. */
	maxAgeMs: number;
}

/** Reads `usageGuard` from omo-ux.json. No file or no section means no guarded accounts; a bad value throws. */
export function loadGuardConfig(agentDir: string): GuardConfig {
	return parseGuardConfig(readRoot(agentDir));
}

/** Sets one account's limit, or removes it when `limit` is undefined. Everything else in the file is kept. */
export function saveLimit(agentDir: string, account: string, limit: number | undefined): void {
	const root = readRoot(agentDir);
	parseGuardConfig(root);
	const section = (root.usageGuard ?? {}) as { limits?: Record<string, number> };
	const { [account]: _previous, ...others } = section.limits ?? {};
	const limits = limit === undefined ? others : { ...others, [account]: limit };
	const next = { ...root, usageGuard: { ...section, limits } };
	parseGuardConfig(next);
	writeFileSync(join(agentDir, CONFIG_FILENAME), `${JSON.stringify(next, null, 2)}\n`);
}

export function parseGuardConfig(root: unknown): GuardConfig {
	const section = record(record(root, CONFIG_FILENAME).usageGuard ?? {}, "usageGuard");
	const limits = new Map<string, number>();
	for (const [account, limit] of Object.entries(record(section.limits ?? {}, "usageGuard.limits"))) {
		if (!Object.hasOwn(GUARDED_WINDOWS, account.slice(0, account.indexOf("/")))) {
			throw new Error(`usageGuard.limits keys must look like ${Object.keys(GUARDED_WINDOWS).join(" or ")}/<account id>`);
		}
		if (!isLimit(limit)) throw new Error("usageGuard.limits values must be above 0 and at most 100");
		limits.set(account, limit);
	}
	const minutes = section.maxAgeMinutes ?? DEFAULT_MAX_AGE_MINUTES;
	if (typeof minutes !== "number" || !(minutes > 0)) throw new Error("usageGuard.maxAgeMinutes must be above 0");
	return { limits, maxAgeMs: minutes * 60_000 };
}

export function isLimit(value: unknown): value is number {
	return typeof value === "number" && value > 0 && value <= 100;
}

function readRoot(agentDir: string): Record<string, unknown> {
	let text: string;
	try {
		text = readFileSync(join(agentDir, CONFIG_FILENAME), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	return record(JSON.parse(text), CONFIG_FILENAME);
}

function record(value: unknown, name: string): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be a JSON object`);
	return value as Record<string, unknown>;
}
