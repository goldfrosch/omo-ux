import type { ExtensionAPI, ExtensionContext } from "@code-yeongyu/senpi";
import { type GuardConfig, loadGuardConfig } from "./config.ts";
import { editLimit } from "./limit-dialog.ts";
import { GUARDED_WINDOWS, judge, type Verdict } from "./policy.ts";
import { usageOf } from "./readings.ts";

export interface GuardStatus {
	account: string;
	limit: number;
	verdict: Verdict;
}

export interface UsageGuard {
	/** Reads the config again; throws when it is invalid, leaving no account guarded. */
	load(ctx: ExtensionContext): void;
	status(): GuardStatus[];
	/** Lets the user set one account's limit; it applies at once in this session. */
	edit(ctx: ExtensionContext): Promise<void>;
}

/**
 * Refuses a conversation request about to go out on a guarded account that is over its limit. The refusal is worded
 * as a usage limit, so omo's own pool pauses that account until the reset and sends the same request on the next
 * one. Every other account, and every request whose account is not certain, goes through untouched.
 */
export function registerUsageGuard(pi: ExtensionAPI): UsageGuard {
	const { PROVIDER_REQUEST_REFUSAL_CAPABILITY, ProviderRequestRefusedError } = pi.engine ?? {};
	if (!PROVIDER_REQUEST_REFUSAL_CAPABILITY) throw new Error("this senpi cannot refuse provider requests");

	let config: GuardConfig | undefined;
	let agentDir = "";
	const told = new Set<string>();

	const verdictOf = (account: string, maxUsedPercent: number, maxAgeMs: number): Verdict =>
		judge(account.slice(0, account.indexOf("/")), usageOf(pi, agentDir, account), { maxUsedPercent, maxAgeMs }, Date.now());

	const load = (ctx: ExtensionContext) => {
		config = undefined;
		told.clear();
		agentDir = ctx.agentDir;
		config = loadGuardConfig(agentDir);
	};

	const tellOnce = (ctx: ExtensionContext, message: string) => {
		if (told.has(message)) return;
		told.add(message);
		if (ctx.hasUI) ctx.ui.notify(`omo-ux: ${message}`, "warning");
		else console.error(`omo-ux: ${message}`);
	};

	pi.on(
		"before_provider_request",
		(event, ctx) => {
			const provider = event.model?.provider;
			if (!config || config.limits.size === 0 || !provider || !Object.hasOwn(GUARDED_WINDOWS, provider)) return;
			// omo records the serving account for conversation requests only. During a title, summary or image request the
			// record still names an earlier account, and refusing on it would pause a healthy one.
			if (ctx.isIdle() || !isConversation(event.payload)) return;
			const name = ctx.modelRegistry.modelRuntime?.getActiveCredentialAccount?.(provider, ctx.sessionManager.getSessionId());
			if (name === undefined) {
				tellOnce(ctx, "usage guard cannot tell which account is in use; requests are not held");
				return;
			}
			const account = `${provider}/${name}`;
			const limit = config.limits.get(account);
			if (limit === undefined) return;
			const verdict = verdictOf(account, limit, config.maxAgeMs);
			if (verdict.kind === "unknown") tellOnce(ctx, `usage guard is not holding ${name}: ${verdict.reason}`);
			if (verdict.kind !== "over") return;
			const { window, until } = verdict;
			tellOnce(ctx, `usage guard paused ${name} until ${new Date(until).toLocaleString()} (${window.label} limit)`);
			// omo's pool reads "usage limit reached" and "Resets at <ISO time>"; other wording would fail the turn instead.
			throw new ProviderRequestRefusedError(
				`omo-ux usage guard: usage limit reached for this account (${window.label} ${window.usedPercent}%, guard ${limit}%). Resets at ${new Date(until).toISOString()}`,
			);
		},
		{ providers: Object.keys(GUARDED_WINDOWS) },
	);

	return {
		load,
		status() {
			if (!config) return [];
			const { limits, maxAgeMs } = config;
			return [...limits].map(([account, limit]) => ({ account, limit, verdict: verdictOf(account, limit, maxAgeMs) }));
		},
		async edit(ctx) {
			if (await editLimit(pi, ctx)) load(ctx);
		},
	};
}

/**
 * Conversation requests offer the model tools; side requests send none, forbid their use, or end in a compaction
 * trigger. The payload decides because omo delivers turn_start and message events after the request has gone out.
 */
function isConversation(payload: unknown): boolean {
	const { tools, tool_choice, input } = (payload ?? {}) as { tools?: unknown; tool_choice?: unknown; input?: unknown };
	if (!Array.isArray(tools) || tools.length === 0 || tool_choice === "none") return false;
	return !Array.isArray(input) || input.at(-1)?.type !== "compaction_trigger";
}
