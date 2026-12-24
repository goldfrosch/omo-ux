import { type DagNode, type DagRun, type DagState, isRunActive, isTaskActive, type TaskInfo } from "./dag-state.ts";
import type { Call, Request, SessionLog } from "./session-log.ts";

/** Handing work out is drawn as a branch, so the call that did it is not main-session work of its own. */
const HANDOFF_TOOLS = new Set(["task", "workflow"]);
const NO_REQUEST: Request = { text: undefined, at: Number.NEGATIVE_INFINITY, calls: [] };

export type Handoff = { readonly at: number; readonly task: TaskInfo } | { readonly at: number; readonly run: DagRun };

/** One stretch of the main session's own calls and what it then handed out before going on itself. */
export interface Step {
	readonly calls: Call[];
	readonly handoffs: Handoff[];
}

export const taskRow = (id: string): string => `task:${id}`;
export const runRow = (id: string): string => `run:${id}`;
export const nodeRow = (run: DagRun, node: DagNode): string => `node:${run.id}/${node.id}`;
export const requestRow = (index: number): string => `req:${index}`;
export const mainRow = (request: number, step: number): string => `main:${request}/${step}`;

export const spawnedAt = (task: TaskInfo): number => task.createdAt ?? task.startedAt ?? 0;

export const isHandoffActive = (handoff: Handoff): boolean =>
	"task" in handoff ? isTaskActive(handoff.task) : isRunActive(handoff.run);

export const tasksOf = (handoffs: readonly Handoff[]): TaskInfo[] =>
	handoffs.flatMap((handoff) => ("task" in handoff ? [handoff.task] : []));

export const runsOf = (handoffs: readonly Handoff[]): DagRun[] =>
	handoffs.flatMap((handoff) => ("run" in handoff ? [handoff.run] : []));

export const ownCalls = (request: Request): Call[] => request.calls.filter((call) => !HANDOFF_TOOLS.has(call.tool));

/** When its last known work ended; unknown for a task that finished without a measured run time. */
function endedAt(handoff: Handoff): number {
	if ("run" in handoff) return Math.max(...handoff.run.nodes.map((node) => node.completedAt ?? Number.NEGATIVE_INFINITY));
	const { task } = handoff;
	return task.runtimeMs === undefined ? Number.NEGATIVE_INFINITY : (task.startedAt ?? spawnedAt(task)) + task.runtimeMs;
}

export interface CurrentWork {
	readonly request: Request;
	readonly handoffs: readonly Handoff[];
	/** Requests before this one. */
	readonly earlier: number;
}

/**
 * The newest request with everything handed out for it, and what earlier requests left running when it came in:
 * that stays until the next request, so an item never leaves the moment it finishes.
 */
export function currentWork(log: SessionLog, state: DagState): CurrentWork {
	const requests = requestsOf(log);
	const request = requests.at(-1) ?? NO_REQUEST;
	const handoffs = handoffsOf(state).filter(
		(handoff) => handoff.at >= request.at || isHandoffActive(handoff) || endedAt(handoff) >= request.at,
	);
	return { request, handoffs, earlier: requests.length - 1 };
}

export function nestedTasks(state: DagState, task: TaskInfo): TaskInfo[] {
	return state.children(task).sort((a, b) => spawnedAt(a) - spawnedAt(b));
}

/** The request row that has to be unfolded for `row` to show. */
export function requestRowOf(log: SessionLog, state: DagState, row: string): string | undefined {
	for (const [index, handoffs] of handoffsByRequest(requestsOf(log), state)) {
		if (handoffs.some((handoff) => ("task" in handoff ? taskRow(handoff.task.id) : runRow(handoff.run.id)) === row)) {
			return requestRow(index);
		}
	}
	return undefined;
}

/** Subagents can be reported before the history is read; they then hang off one unnamed request. */
export function requestsOf(log: SessionLog): readonly Request[] {
	const requests = log.requests();
	return requests.length > 0 ? requests : [NO_REQUEST];
}

function handoffsOf(state: DagState): Handoff[] {
	return [
		...state.rootTasks().map((task) => ({ at: spawnedAt(task), task })),
		...state.runs().map((run) => ({ at: run.createdAt, run })),
	].sort((a, b) => a.at - b.at);
}

export function handoffsByRequest(requests: readonly Request[], state: DagState): Map<number, Handoff[]> {
	const byRequest = new Map<number, Handoff[]>();
	for (const handoff of handoffsOf(state)) {
		const index = Math.max(0, requests.filter((request) => request.at <= handoff.at).length - 1);
		byRequest.set(index, [...(byRequest.get(index) ?? []), handoff]);
	}
	return byRequest;
}

/** Work handed out with no call of the main session's own in between belongs to one step. */
export function stepsOf(calls: readonly Call[], handoffs: readonly Handoff[]): Step[] {
	const steps: Step[] = [{ calls: [], handoffs: [] }];
	let next = 0;
	const handOutBefore = (at: number) => {
		for (; next < handoffs.length; next++) {
			const handoff = handoffs[next];
			if (handoff === undefined || handoff.at >= at) return;
			steps.at(-1)?.handoffs.push(handoff);
		}
	};
	for (const call of calls) {
		handOutBefore(call.at);
		if ((steps.at(-1)?.handoffs.length ?? 0) > 0) steps.push({ calls: [], handoffs: [] });
		steps.at(-1)?.calls.push(call);
	}
	handOutBefore(Number.POSITIVE_INFINITY);
	return steps.filter((step) => step.calls.length > 0 || step.handoffs.length > 0);
}

export function waitingFor(run: DagRun, node: DagNode): string[] {
	if (node.state !== "pending" && node.state !== "blocked") return [];
	const done = new Set(run.nodes.filter((other) => other.state === "completed").map((other) => other.id));
	return run.edges.filter((edge) => edge.to === node.id && !done.has(edge.from)).map((edge) => edge.from);
}
