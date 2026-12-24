import { stripVTControlCharacters } from "node:util";

/** senpi forwards every `pi.rpc.emit(name, data)` to the shared extension event bus on this channel. */
export const RPC_EVENT_CHANNEL = "senpi:extension-rpc-event";

/**
 * omo re-emits the extension events of child sessions this process hosts on this bus channel, directly rather
 * than through `pi.rpc.emit`, as `{ parent_session_id, root_session_id, event }` with the child's
 * `{ type: "extension_event", name, data }` as `event`. A subagent's own task snapshots arrive this way.
 */
export const CHILD_EVENT_CHANNEL = "omo.task.child_extension_event";

export interface DagNode {
	readonly id: string;
	readonly label: string;
	readonly state: string;
	readonly attempt: number;
	readonly prompt?: string;
	readonly taskId?: string;
	readonly startedAt?: number;
	readonly completedAt?: number;
	readonly error?: string;
}

export interface DagEdge {
	readonly from: string;
	readonly to: string;
}

export interface DagRun {
	readonly id: string;
	readonly name: string;
	readonly status: string;
	readonly createdAt: number;
	readonly nodes: readonly DagNode[];
	readonly edges: readonly DagEdge[];
	/** Node ids per wave in scheduling order; every node sits in exactly one wave. */
	readonly waves: readonly (readonly string[])[];
}

export interface TaskInfo {
	readonly id: string;
	readonly title: string;
	readonly summary?: string;
	readonly status: string;
	readonly agent?: string;
	readonly model?: string;
	readonly startedAt?: number;
	readonly createdAt?: number;
	/** Run time omo measured, kept after the task finishes. */
	readonly runtimeMs?: number;
	readonly tool?: string;
	readonly line?: string;
	readonly activity?: string;
	readonly turns?: number;
	readonly toolCalls?: number;
	readonly error?: string;
	/** The answer it handed back, as far as omo's snapshot carries it. */
	readonly result?: string;
	readonly childSessionId?: string;
}

export interface DagSummary {
	readonly activeRuns: number;
	readonly runningNodes: number;
	readonly doneNodes: number;
	readonly totalNodes: number;
	/** Unfinished tasks of this session that no DAG node runs. */
	readonly activeTasks: number;
}

const RUN_FINISHED = new Set(["completed", "failed", "cancelled"]);
const TASK_FINISHED = new Set(["completed", "error", "cancelled", "interrupted", "lost"]);

export const isRunActive = (run: DagRun): boolean => !RUN_FINISHED.has(run.status);
export const isTaskActive = (task: TaskInfo): boolean => !TASK_FINISHED.has(task.status);

interface TaskEntry {
	readonly task: TaskInfo;
	/** The session that spawned the task: this session for direct children, a child's session for nested ones. */
	readonly parentSessionId: string;
}

/**
 * This session's DAG runs and tasks, taken from the snapshots omo's task extension publishes
 * (`omo.dag.updated`, `omo.task.updated`). Nothing is read from disk: a run or task shows up once omo
 * reports it, and the state lives as long as the extension.
 */
export class DagState {
	private sessionId: string | undefined;
	private readonly runsBySession = new Map<string, readonly DagRun[]>();
	private readonly tasks = new Map<string, TaskEntry>();
	private readonly listeners = new Set<() => void>();

	receive(event: unknown): void {
		if (!isRecord(event)) return;
		const changed =
			event.name === "omo.dag.updated"
				? this.receiveRuns(event.data)
				: event.name === "omo.task.updated"
					? this.receiveTasks(event.data)
					: false;
		if (changed) this.notify();
	}

	receiveForwarded(payload: unknown): void {
		if (isRecord(payload)) this.receive(payload.event);
	}

	setSession(sessionId: string): void {
		if (sessionId === this.sessionId) return;
		this.sessionId = sessionId;
		this.notify();
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	runs(): DagRun[] {
		const runs = [...((this.sessionId !== undefined && this.runsBySession.get(this.sessionId)) || [])];
		return runs.sort((a, b) => Number(isRunActive(b)) - Number(isRunActive(a)) || b.createdAt - a.createdAt);
	}

	task(id: string | undefined): TaskInfo | undefined {
		return id === undefined ? undefined : this.tasks.get(id)?.task;
	}

	/** Tasks this session spawned itself, except the ones a DAG node runs. */
	rootTasks(): TaskInfo[] {
		const owned = new Set(this.runs().flatMap((run) => run.nodes.flatMap((node) => node.taskId ?? [])));
		return this.spawnedBy(this.sessionId).filter((task) => !owned.has(task.id));
	}

	/** Tasks spawned inside `task`'s own session, when that session reports them on this bus. */
	children(task: TaskInfo): TaskInfo[] {
		return this.spawnedBy(task.childSessionId);
	}

	summary(): DagSummary {
		const active = this.runs().filter(isRunActive);
		const nodes = active.flatMap((run) => run.nodes);
		return {
			activeRuns: active.length,
			runningNodes: nodes.filter((node) => node.state === "running").length,
			doneNodes: nodes.filter((node) => node.state === "completed").length,
			totalNodes: nodes.length,
			activeTasks: this.rootTasks().filter(isTaskActive).length,
		};
	}

	isBusy(): boolean {
		const { runningNodes, activeTasks } = this.summary();
		return runningNodes > 0 || activeTasks > 0;
	}

	private spawnedBy(sessionId: string | undefined): TaskInfo[] {
		const tasks: TaskInfo[] = [];
		for (const entry of this.tasks.values()) {
			if (sessionId !== undefined && entry.parentSessionId === sessionId) tasks.push(entry.task);
		}
		return tasks.sort(
			(a, b) => Number(isTaskActive(b)) - Number(isTaskActive(a)) || (b.startedAt ?? 0) - (a.startedAt ?? 0),
		);
	}

	/** A run snapshot lists every run of its session, so it replaces the previous one. */
	private receiveRuns(data: unknown): boolean {
		if (!isRecord(data) || typeof data.parent_session_id !== "string" || !Array.isArray(data.runs)) return false;
		this.runsBySession.set(
			data.parent_session_id,
			data.runs.flatMap((run) => parseRun(run) ?? []),
		);
		return true;
	}

	private receiveTasks(data: unknown): boolean {
		if (!isRecord(data) || typeof data.parent_session_id !== "string" || !Array.isArray(data.tasks)) return false;
		for (const raw of data.tasks) {
			const task = parseTask(raw);
			if (task) this.tasks.set(task.id, { task, parentSessionId: data.parent_session_id });
		}
		return true;
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}
}

function parseRun(raw: unknown): DagRun | undefined {
	if (!isRecord(raw) || typeof raw.run_id !== "string" || !Array.isArray(raw.nodes)) return undefined;
	const nodes: DagNode[] = [];
	const ids = new Set<string>();
	for (const item of raw.nodes) {
		const node = parseNode(item);
		if (node === undefined || ids.has(node.id)) continue;
		ids.add(node.id);
		nodes.push(node);
	}
	const edges: DagEdge[] = [];
	const linked = new Set<string>();
	for (const edge of Array.isArray(raw.edges) ? raw.edges : []) {
		if (!isRecord(edge)) continue;
		const from = text(edge.from);
		const to = text(edge.to);
		if (from === undefined || to === undefined || !ids.has(from) || !ids.has(to) || linked.has(`${from}\n${to}`)) continue;
		linked.add(`${from}\n${to}`);
		edges.push({ from, to });
	}
	return {
		id: raw.run_id,
		name: text(raw.name) ?? text(raw.run_key) ?? text(raw.run_id) ?? "run",
		status: text(raw.status) ?? "pending",
		createdAt: time(raw.created_at) ?? 0,
		nodes,
		edges,
		waves: parseWaves(raw.waves, ids) ?? layers(nodes, edges),
	};
}

function parseNode(raw: unknown): DagNode | undefined {
	if (!isRecord(raw)) return undefined;
	const id = text(raw.id);
	const state = text(raw.state);
	if (id === undefined || state === undefined) return undefined;
	return {
		id,
		label: text(raw.label) ?? id,
		state,
		attempt: count(raw.attempt) ?? 0,
		prompt: text(raw.prompt),
		taskId: text(raw.task_id),
		startedAt: time(raw.started_at),
		completedAt: time(raw.completed_at),
		error: isRecord(raw.last_error) ? text(raw.last_error.message) : undefined,
	};
}

/** omo's own waves, as long as they place every node exactly once. */
function parseWaves(raw: unknown, ids: ReadonlySet<string>): string[][] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const waves = raw
		.filter(isRecord)
		.sort((a, b) => (count(a.index) ?? 0) - (count(b.index) ?? 0))
		.map((wave) => (Array.isArray(wave.node_ids) ? wave.node_ids.flatMap((id) => text(id) ?? []) : []))
		.filter((wave) => wave.length > 0);
	const placed = waves.flat();
	if (placed.length !== ids.size || new Set(placed).size !== ids.size || !placed.every((id) => ids.has(id))) return undefined;
	return waves;
}

/** Layers from the edges for snapshots without usable waves; nodes caught in a cycle share one last layer. */
function layers(nodes: readonly DagNode[], edges: readonly DagEdge[]): string[][] {
	const remaining = new Set(nodes.map((node) => node.id));
	const rows: string[][] = [];
	while (remaining.size > 0) {
		const ready = [...remaining].filter((id) => !edges.some((edge) => edge.to === id && remaining.has(edge.from)));
		const row = ready.length > 0 ? ready : [...remaining];
		rows.push(row);
		for (const id of row) remaining.delete(id);
	}
	return rows;
}

function parseTask(raw: unknown): TaskInfo | undefined {
	if (!isRecord(raw)) return undefined;
	const id = text(raw.task_id);
	const status = text(raw.status);
	if (id === undefined || status === undefined) return undefined;
	const live = isRecord(raw.live_progress) ? raw.live_progress : {};
	const stats = isRecord(raw.run_stats) ? raw.run_stats : {};
	const summary = text(raw.task_summary);
	return {
		id,
		title: text(raw.description) ?? summary ?? text(raw.name) ?? id,
		summary,
		status,
		agent: text(raw.agent_type) ?? text(raw.category),
		model: text(raw.model),
		startedAt: time(live.started_at) ?? time(raw.created_at),
		createdAt: time(raw.created_at),
		tool: text(live.current_tool),
		line: text(live.last_assistant_line),
		activity: text(live.activity),
		turns: count(live.turns) ?? count(stats.turns),
		toolCalls: count(live.tool_calls) ?? count(stats.tool_calls),
		runtimeMs: millis(stats.runtime_ms),
		error: text(raw.error_message) ?? text(raw.failure_reason),
		result: text(raw.final_response),
		childSessionId: typeof raw.child_session_id === "string" ? raw.child_session_id : undefined,
	};
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One display line. Ids, labels and assistant lines come from model output, so escape sequences and line
 * breaks are removed before anything reaches the terminal; ids are compared in this cleaned form too.
 */
function text(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const line = stripVTControlCharacters(value)
		.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, " ")
		.replace(/ {2,}/g, " ")
		.trim();
	return line === "" ? undefined : line;
}

export { text as cleanText };

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function millis(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function time(value: unknown): number | undefined {
	const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isFinite(ms) ? ms : undefined;
}
