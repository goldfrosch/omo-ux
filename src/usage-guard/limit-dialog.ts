import type { ExtensionAPI, ExtensionContext } from "@code-yeongyu/senpi";
import { isLimit, loadGuardConfig, saveLimit } from "./config.ts";
import { GUARDED_WINDOWS } from "./policy.ts";
import { usageOf } from "./readings.ts";

const DEFAULT_LIMIT = 90;

/** Picks a signed-in account and sets where it stops. Returns true when the config changed. */
export async function editLimit(pi: Pick<ExtensionAPI, "getSubscriptionLimits">, ctx: ExtensionContext): Promise<boolean> {
	const { limits } = loadGuardConfig(ctx.agentDir);
	const labels = await signedInAccounts(ctx);
	for (const account of limits.keys()) if (!labels.has(account)) labels.set(account, `${account}, not signed in`);
	if (labels.size === 0) {
		ctx.ui.notify("omo-ux: no ChatGPT subscription account is signed in", "warning");
		return false;
	}
	const rows = new Map<string, string>();
	for (const [account, label] of labels) {
		const limit = limits.get(account);
		const watched = GUARDED_WINDOWS[account.slice(0, account.indexOf("/"))];
		const usage = usageOf(pi, ctx.agentDir, account)?.windows.filter((window) => watched?.includes(window.id)) ?? [];
		const used = usage.map((window) => `${window.label} ${window.usedPercent}%`).join(", ") || "no usage reading yet";
		rows.set(`${label}  ${limit === undefined ? "no limit" : `stops at ${limit}%`}  [${used}]`, account);
	}
	const picked = await ctx.ui.select("Usage guard: which account?", [...rows.keys()]);
	const account = picked === undefined ? undefined : rows.get(picked);
	if (account === undefined) return false;
	const label = labels.get(account) ?? account;
	const answer = await ctx.ui.input(`Stop ${label} at what % used? (Enter = ${DEFAULT_LIMIT}, off = no limit)`, String(DEFAULT_LIMIT));
	if (answer === undefined) return false;
	const text = answer.trim().replace(/%$/, "");
	const limit = text === "" ? DEFAULT_LIMIT : text === "off" ? undefined : Number(text);
	if (limit !== undefined && !isLimit(limit)) {
		ctx.ui.notify("omo-ux: enter a number above 0 and up to 100, or off", "warning");
		return false;
	}
	saveLimit(ctx.agentDir, account, limit);
	ctx.ui.notify(`omo-ux: ${label} ${limit === undefined ? "has no limit" : `stops at ${limit}%`}`, "info");
	return true;
}

/** Read from omo's account store: a new account has no usage reading in a session that was already open. */
async function signedInAccounts(ctx: ExtensionContext): Promise<Map<string, string>> {
	const labels = new Map<string, string>();
	for (const provider of Object.keys(GUARDED_WINDOWS)) {
		const credential = (await ctx.modelRegistry.authStorage.read(provider)) as { accounts?: StoredAccount[] } | undefined;
		if (!credential) continue;
		for (const { name, displayName, signedOut } of credential.accounts ?? [{ name: "default" }]) {
			if (!signedOut) labels.set(`${provider}/${name}`, displayName ? `${displayName} (${name})` : name);
		}
	}
	return labels;
}

interface StoredAccount {
	name: string;
	displayName?: string;
	signedOut?: boolean;
}
