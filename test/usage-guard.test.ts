import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@code-yeongyu/senpi";
import { loadGuardConfig, parseGuardConfig, saveLimit } from "../src/usage-guard/config.ts";
import { registerUsageGuard } from "../src/usage-guard/guard.ts";
import { editLimit } from "../src/usage-guard/limit-dialog.ts";
import { judge, type UsageReading } from "../src/usage-guard/policy.ts";

const GPT = "chatgpt-subscription";
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-24T00:00:00.000Z");
const RULE = { maxUsedPercent: 90, maxAgeMs: 10 * 60_000 };

function reading(fiveHour: number, week: number, now = NOW, fiveHourReset = now + 2 * HOUR): UsageReading {
	return {
		readAt: now,
		windows: [
			{ id: "codex:primary", label: "5h", usedPercent: fiveHour, resetsAt: new Date(fiveHourReset).toISOString() },
			{ id: "codex:secondary", label: "7d", usedPercent: week, resetsAt: new Date(now + 90 * HOUR).toISOString() },
		],
	};
}

describe("judge", () => {
	const untilOf = (value: UsageReading, now = NOW) => {
		const verdict = judge(GPT, value, RULE, now);
		return verdict.kind === "over" ? verdict.until - NOW : verdict.kind;
	};

	test("the 5h window at 90% pauses until its reset", () => assert.equal(untilOf(reading(90, 10)), 2 * HOUR));
	test("the 7d window at 90% pauses until its reset", () => assert.equal(untilOf(reading(10, 90)), 90 * HOUR));
	test("both windows over pause until the later reset", () => assert.equal(untilOf(reading(95, 95)), 90 * HOUR));
	test("both windows under 90% are allowed", () => assert.equal(untilOf(reading(89.9, 89.9)), "ok"));
	test("a passed reset releases the account", () => {
		const value = reading(100, 10, NOW, NOW + 60_000);
		assert.equal(untilOf(value, NOW + 59_999), 60_000);
		assert.equal(untilOf(value, NOW + 60_000), "ok");
	});
	test("an out-of-date, missing or resetless reading never pauses", () => {
		assert.equal(untilOf(reading(100, 100), NOW + RULE.maxAgeMs + 1), "unknown");
		assert.equal(judge(GPT, undefined, RULE, NOW).kind, "unknown");
		const resetless = { readAt: NOW, windows: [{ id: "codex:primary", label: "5h", usedPercent: 100 }] };
		assert.equal(untilOf(resetless), "unknown");
	});
});

describe("config", () => {
	test("no section guards nothing", () => assert.equal(parseGuardConfig({}).limits.size, 0));
	test("a provider the guard cannot hold is rejected", () => {
		assert.throws(() => parseGuardConfig({ usageGuard: { limits: { "anthropic-subscription/work": 90 } } }));
	});
	test("a limit outside 0-100 is rejected", () => {
		assert.throws(() => parseGuardConfig({ usageGuard: { limits: { [`${GPT}/work`]: 900 } } }));
	});
});

describe("guard", () => {
	let agentDir: string;
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "omo-ux-guard-"));
	});
	afterEach(() => rmSync(agentDir, { recursive: true, force: true }));

	test("saving one account's limit keeps the others and the rest of the file", () => {
		const path = join(agentDir, "omo-ux.json");
		writeFileSync(path, JSON.stringify({ other: 1, usageGuard: { maxAgeMinutes: 5, limits: { [`${GPT}/a`]: 70, [`${GPT}/b`]: 80 } } }));
		saveLimit(agentDir, `${GPT}/a`, 95);
		saveLimit(agentDir, `${GPT}/b`, undefined);
		assert.deepEqual([...loadGuardConfig(agentDir).limits], [[`${GPT}/a`, 95]]);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { other: 1, usageGuard: { maxAgeMinutes: 5, limits: { [`${GPT}/a`]: 95 } } });
	});

	test("a just-added account can get a limit before this session has its usage", async () => {
		let offered: string[] = [];
		const ctx = {
			agentDir,
			modelRegistry: { authStorage: { read: async () => ({ accounts: [{ name: "old", displayName: "Work" }, { name: "new" }] }) } },
			ui: {
				select: async (_title: string, options: string[]) => {
					offered = options;
					return options[1];
				},
				input: async () => "75",
				notify: () => {},
			},
		} as unknown as ExtensionContext;
		assert.equal(await editLimit({ getSubscriptionLimits: () => [] }, ctx), true);
		assert.equal(offered.length, 2);
		assert.deepEqual([...loadGuardConfig(agentDir).limits], [[`${GPT}/new`, 75]]);
	});

	const conversation = { tools: [{ name: "read" }], tool_choice: "auto" };

	class Refused extends Error {}

	/** A session whose "spent" account is at 95% and "spare" at 20%. */
	function session(limits = { spent: 90, spare: 90 }) {
		const now = Date.now();
		const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
		const usage = { spent: reading(95, 10, now), spare: reading(20, 10, now) };
		const pi = {
			engine: { PROVIDER_REQUEST_REFUSAL_CAPABILITY: "test", ProviderRequestRefusedError: Refused },
			on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
			getSubscriptionLimits: () =>
				Object.entries(usage).map(([account, { windows }]) => ({
					provider: GPT,
					account,
					windows,
					reportedAt: new Date(now).toISOString(),
				})),
		} as unknown as ExtensionAPI;
		let serving: string | undefined = "spent";
		let idle = false;
		const ctx = {
			agentDir,
			hasUI: true,
			isIdle: () => idle,
			ui: { notify: () => {} },
			sessionManager: { getSessionId: () => "s1" },
			modelRegistry: { modelRuntime: { getActiveCredentialAccount: () => serving } },
		} as unknown as ExtensionContext;
		writeFileSync(join(agentDir, "omo-ux.json"), JSON.stringify({ usageGuard: { limits: { [`${GPT}/spent`]: limits.spent, [`${GPT}/spare`]: limits.spare } } }));
		registerUsageGuard(pi).load(ctx);
		return {
			rest: () => {
				idle = true;
			},
			serve: (account: string | undefined) => {
				serving = account;
			},
			request: (payload: unknown = conversation, provider = GPT) =>
				handlers.get("before_provider_request")?.({ payload, model: { provider } }, ctx),
		};
	}

	test("refuses the spent account and lets the next account take the same turn", () => {
		const { serve, request } = session();
		assert.throws(() => request(), Refused);
		serve("spare");
		request();
	});
	test("each account stops at its own limit", () => {
		const { serve, request } = session({ spent: 96, spare: 20 });
		request();
		serve("spare");
		assert.throws(() => request(), Refused);
	});
	test("never holds a Claude request", () => {
		const { request } = session();
		request(conversation, "anthropic-subscription");
	});
	test("lets side requests through: their account is not known", () => {
		const { rest, request } = session();
		request({ tools: [] });
		request({ ...conversation, tool_choice: "none" });
		request({ ...conversation, input: [{ type: "compaction_trigger" }] });
		rest();
		request();
	});
	test("lets a request through when omo names no account", () => {
		const { serve, request } = session();
		serve(undefined);
		request();
	});
});
