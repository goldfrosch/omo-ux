import type { ExtensionContext, SessionEntry } from "@code-yeongyu/senpi";
import { cleanText, isRecord, time } from "./dag-state.ts";
import { callHint } from "./main-activity.ts";

/** senpi's todo tool appends the whole list as one of these entries after every change. */
const TODO_STATE = "senpi.todo-state";
const BEFORE_PLANS = -1;
/** Requests show on one line; a pasted document needs no cleaning past this many characters. */
const REQUEST_CHARS = 400;

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export interface PlanItem {
	readonly content: string;
	readonly status: TodoStatus;
}

export interface PlanPhase {
	readonly name: string;
	readonly items: readonly PlanItem[];
}

export interface Plan {
	readonly index: number;
	readonly request: string | undefined;
	readonly startedAt: number;
	readonly phases: readonly PlanPhase[];
}

/** A plan and the item in progress in it: `item` is undefined between items, `plan` is -1 before the first list. */
export interface Slot {
	readonly plan: number;
	readonly item: string | undefined;
}

/** Tool calls the main session made itself while one slot was current. */
export interface Work {
	readonly calls: number;
	readonly byTool: ReadonlyMap<string, number>;
}

/** A user message and the tool calls the main session made until the next one. */
export interface Request {
	/** Undefined for work found before the first user message. */
	readonly text: string | undefined;
	readonly at: number;
	readonly calls: readonly Call[];
}

export interface Call {
	readonly tool: string;
	readonly hint: string | undefined;
	readonly at: number;
}

export type BranchSource = Pick<ExtensionContext["sessionManager"], "getBranch" | "getFullBranch">;

interface TimedSlot extends Slot {
	readonly from: number;
}

interface Tally {
	calls: number;
	readonly byTool: Map<string, number>;
}

interface OpenRequest extends Request {
	readonly calls: Call[];
}

interface TodoList {
	readonly phases: readonly PlanPhase[];
	readonly askId: string | undefined;
	readonly askText: string | undefined;
}

const BEFORE: TimedSlot = { plan: BEFORE_PLANS, item: undefined, from: Number.NEGATIVE_INFINITY };

/**
 * The main session's own side of the work, read from its entries: the user's requests with the tool calls
 * made for each, one plan per todo list (a new request starts a new list), which item was in progress when,
 * and the tool calls made meanwhile. The whole branch is read once; later refreshes read only the entries
 * appended since.
 */
export class SessionLog {
	private asked: OpenRequest[] = [];
	private plans: Plan[] = [];
	private slots: TimedSlot[] = [BEFORE];
	private tallies = new Map<number, Map<string | undefined, Tally>>();
	private askId: string | undefined;
	private lastId: string | undefined;
	private ready = false;
	private stale = true;
	private reading = false;
	private generation = 0;
	private failure: string | undefined;
	private readonly listeners = new Set<() => void>();

	reset(): void {
		this.generation++;
		this.clear();
		this.ready = false;
		this.stale = true;
		this.reading = false;
		this.failure = undefined;
		this.notify();
	}

	markStale(): void {
		this.stale = true;
		this.notify();
	}

	/** Starts reading new entries when some may exist; listeners hear when it is done. */
	refresh(source: BranchSource): void {
		if (this.reading || !this.stale) return;
		this.stale = false;
		this.reading = true;
		const generation = this.generation;
		void this.read(source, generation).finally(() => {
			if (generation !== this.generation) return;
			this.reading = false;
			this.notify();
		});
	}

	isReady(): boolean {
		return this.ready;
	}

	error(): string | undefined {
		return this.failure;
	}

	requests(): readonly Request[] {
		return this.asked;
	}

	allPlans(): readonly Plan[] {
		return this.plans;
	}

	slotAt(at: number): Slot {
		let low = 0;
		let high = this.slots.length - 1;
		while (low < high) {
			const middle = Math.ceil((low + high) / 2);
			if ((this.slots[middle]?.from ?? Number.POSITIVE_INFINITY) <= at) low = middle;
			else high = middle - 1;
		}
		return this.slots[low] ?? BEFORE;
	}

	workIn(plan: number): ReadonlyMap<string | undefined, Work> {
		return this.tallies.get(plan) ?? new Map();
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** `getBranch()` mirrors only the latest compaction window, so a missing anchor means reading the full path. */
	private async read(source: BranchSource, generation: number): Promise<void> {
		try {
			const recent = this.lastId === undefined ? undefined : await source.getBranch();
			const anchor = recent?.findIndex((entry) => entry.id === this.lastId) ?? -1;
			const entries = recent !== undefined && anchor >= 0 ? recent.slice(anchor + 1) : await source.getFullBranch();
			if (generation !== this.generation) return;
			if (anchor < 0) this.clear();
			for (const entry of entries) this.apply(entry);
			this.ready = true;
			this.failure = undefined;
		} catch (error) {
			if (generation === this.generation) this.failure = error instanceof Error ? error.message : String(error);
		}
	}

	private clear(): void {
		this.asked = [];
		this.plans = [];
		this.slots = [BEFORE];
		this.tallies = new Map();
		this.askId = undefined;
		this.lastId = undefined;
	}

	private apply(entry: SessionEntry): void {
		this.lastId = entry.id;
		const at = time(entry.timestamp);
		if (entry.type === "custom") {
			if (entry.customType === TODO_STATE && at !== undefined) this.applyTodo(entry.data, at);
			return;
		}
		if (entry.type !== "message") return;
		if (entry.message.role === "user") {
			if (at !== undefined) this.asked.push({ text: requestText(entry.message.content), at, calls: [] });
			return;
		}
		if (entry.message.role !== "assistant") return;
		for (const part of entry.message.content) {
			if (part.type !== "toolCall" || part.name === "todo") continue;
			const tool = cleanText(part.name) ?? "?";
			this.tally(tool);
			if (at === undefined) continue;
			if (this.asked.length === 0) this.asked.push({ text: undefined, at, calls: [] });
			this.asked.at(-1)?.calls.push({ tool, hint: callHint(part.arguments), at });
		}
	}

	private applyTodo(data: unknown, at: number): void {
		const list = readTodoList(data);
		if (list === undefined) return;
		const items = list.phases.flatMap((phase) => phase.items);
		const current = this.plans.at(-1);
		if (items.length > 0) {
			if (current === undefined || !this.continues(current, list, items)) {
				this.plans.push({ index: this.plans.length, request: list.askText, startedAt: at, phases: list.phases });
				this.askId = list.askId;
			} else {
				this.plans[current.index] = { ...current, phases: list.phases };
			}
		}
		const item = items.find((candidate) => candidate.status === "in_progress")?.content;
		this.enter({ plan: this.plans.length - 1, item }, at);
	}

	/** The same request keeps its plan; without a recorded request, a list sharing no item with the last one is new. */
	private continues(plan: Plan, list: TodoList, items: readonly PlanItem[]): boolean {
		if (list.askId !== undefined) return list.askId === this.askId;
		const known = new Set(plan.phases.flatMap((phase) => phase.items.map((item) => item.content)));
		return items.some((item) => known.has(item.content));
	}

	private enter(slot: Slot, at: number): void {
		const last = this.slots.at(-1);
		if (last !== undefined && last.plan === slot.plan && last.item === slot.item) return;
		this.slots.push({ ...slot, from: at });
	}

	private tally(tool: string): void {
		const slot = this.slots.at(-1) ?? BEFORE;
		const byItem = this.tallies.get(slot.plan) ?? new Map<string | undefined, Tally>();
		this.tallies.set(slot.plan, byItem);
		const tally = byItem.get(slot.item) ?? { calls: 0, byTool: new Map<string, number>() };
		byItem.set(slot.item, tally);
		tally.calls++;
		tally.byTool.set(tool, (tally.byTool.get(tool) ?? 0) + 1);
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}
}

function requestText(content: string | readonly { type: string; text?: string }[]): string | undefined {
	const text = typeof content === "string" ? content : content.map((part) => part.text ?? "").join(" ");
	return cleanText(text.slice(0, REQUEST_CHARS)) ?? (typeof content !== "string" && content.some((part) => part.type === "image") ? "(image)" : undefined);
}

export function countCalls(calls: readonly Call[]): Work | undefined {
	const byTool = new Map<string, number>();
	for (const { tool } of calls) byTool.set(tool, (byTool.get(tool) ?? 0) + 1);
	return calls.length === 0 ? undefined : { calls: calls.length, byTool };
}

export function mergeWork(works: readonly (Work | undefined)[]): Work | undefined {
	let calls = 0;
	const byTool = new Map<string, number>();
	for (const work of works) {
		if (work === undefined) continue;
		calls += work.calls;
		for (const [tool, count] of work.byTool) byTool.set(tool, (byTool.get(tool) ?? 0) + count);
	}
	return calls === 0 ? undefined : { calls, byTool };
}

function readTodoList(data: unknown): TodoList | undefined {
	if (!isRecord(data) || !Array.isArray(data.phases)) return undefined;
	const phases: PlanPhase[] = [];
	for (const phase of data.phases) {
		if (!isRecord(phase) || !Array.isArray(phase.tasks)) continue;
		const items: PlanItem[] = [];
		for (const task of phase.tasks) {
			if (!isRecord(task)) continue;
			const content = cleanText(task.content);
			const status = todoStatus(task.status);
			if (content !== undefined && status !== undefined) items.push({ content, status });
		}
		phases.push({ name: cleanText(phase.name) ?? "", items });
	}
	const ask = isRecord(data.ask) ? data.ask : {};
	return { phases, askId: typeof ask.entryId === "string" ? ask.entryId : undefined, askText: cleanText(ask.text) };
}

/** senpi reads a legacy "cancelled" as "abandoned". */
function todoStatus(value: unknown): TodoStatus | undefined {
	if (value === "cancelled") return "abandoned";
	return value === "pending" || value === "in_progress" || value === "completed" || value === "abandoned" ? value : undefined;
}
