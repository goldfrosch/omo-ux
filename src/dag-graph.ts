import type { ThemeColor } from "@code-yeongyu/senpi";
import type { DagNode, DagRun, TaskInfo } from "./dag-state.ts";

const ICONS: Readonly<Record<string, string>> = {
	pending: "○",
	blocked: "◌",
	scheduled: "◷",
	running: "●",
	paused: "‖",
	completed: "✓",
	failed: "✗",
	error: "✗",
	cancelled: "−",
	interrupted: "−",
	skipped: "·",
	lost: "?",
};

const COLORS: Readonly<Record<string, ThemeColor>> = {
	running: "accent",
	scheduled: "accent",
	completed: "success",
	failed: "error",
	error: "error",
	blocked: "warning",
	paused: "warning",
	interrupted: "warning",
	lost: "warning",
};

export const stateIcon = (state: string): string => ICONS[state] ?? "?";
export const stateColor = (state: string): ThemeColor => COLORS[state] ?? "muted";

export function duration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor(seconds / 60) % 60;
	if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
	if (minutes > 0) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${seconds}s`;
}

export function nodeElapsed(node: DagNode, now: number): string | undefined {
	const end = node.completedAt ?? (node.state === "running" ? now : undefined);
	return node.startedAt === undefined || end === undefined ? undefined : duration(end - node.startedAt);
}

export function joinParts(parts: readonly (string | undefined)[]): string {
	return parts.filter((part) => part !== undefined && part !== "").join(" · ");
}

export function taskCounts(task: TaskInfo | undefined): string[] {
	if (task === undefined) return [];
	return [
		task.turns === undefined ? "" : `${task.turns} turns`,
		task.toolCalls === undefined ? "" : `${task.toolCalls} tools`,
	];
}

export const modelName = (task: TaskInfo): string | undefined => task.model?.replace(/^[^/\s]+\//, "");

/** `[tool] last assistant line`, or omo's activity word when the task wrote nothing yet. */
export function doingLine(task: TaskInfo): string | undefined {
	const now = task.line ?? task.activity;
	return task.tool === undefined ? now : `[${task.tool}]${now === undefined ? "" : ` ${now}`}`;
}

/** One character per column; `owners` names the node each line character belongs to. */
export interface Cells {
	readonly glyphs: readonly string[];
	readonly owners: readonly (string | undefined)[];
}

export interface GraphRow {
	readonly node: DagNode;
	/** Index of the node's own glyph in `line`. */
	readonly column: number;
	/** The lanes that come down to the node. */
	readonly above: Cells;
	/** First node of a wave that follows another: views leave a row of `above` between the two. */
	readonly opensWave: boolean;
	readonly line: Cells;
	/** The lanes that run on below the node, for the node's detail lines. */
	readonly rest: Cells;
}

/**
 * One row per node, like `git log --graph`: a node's output runs down its own lane until the last node that
 * depends on it, and each node is joined to exactly the lanes it depends on. A lane that is only crossed stays
 * an unbroken `│`, so every edge can be read off the drawing, including edges that skip waves.
 */
export function graphRows(run: DagRun): GraphRow[] {
	const byId = new Map(run.nodes.map((node) => [node.id, node]));
	const targets = new Map<string, Set<string>>();
	const sources = new Map<string, Set<string>>();
	for (const { from, to } of run.edges) {
		targets.set(from, (targets.get(from) ?? new Set()).add(to));
		sources.set(to, (sources.get(to) ?? new Set()).add(from));
	}
	const lanes: (string | undefined)[] = [];
	const rows: GraphRow[] = [];
	run.waves.forEach((wave, waveIndex) => {
		wave.forEach((id, index) => {
			const node = byId.get(id);
			if (node === undefined) return;
			const above = verticals(lanes);
			const joined = new Set<number>();
			const ended = new Set<number>();
			lanes.forEach((source, lane) => {
				if (source === undefined || !sources.get(id)?.has(source)) return;
				joined.add(lane);
				const left = targets.get(source);
				left?.delete(id);
				if (left?.size === 0) ended.add(lane);
			});
			const free = lanes.indexOf(undefined);
			const own = ended.size > 0 ? Math.min(...ended) : free >= 0 ? free : lanes.length;
			const line = nodeLine(id, own, lanes, joined, ended);
			for (const lane of ended) lanes[lane] = undefined;
			lanes[own] = (targets.get(id)?.size ?? 0) > 0 ? id : undefined;
			while (lanes.length > 0 && lanes.at(-1) === undefined) lanes.pop();
			rows.push({ node, column: own * 2, above, opensWave: waveIndex > 0 && index === 0, line, rest: verticals(lanes) });
		});
	});
	return rows;
}

function verticals(lanes: readonly (string | undefined)[]): Cells {
	return {
		glyphs: lanes.flatMap((source) => [source === undefined ? " " : "│", " "]),
		owners: lanes.flatMap((source) => [source, undefined]),
	};
}

function nodeLine(
	id: string,
	own: number,
	lanes: readonly (string | undefined)[],
	joined: ReadonlySet<number>,
	ended: ReadonlySet<number>,
): Cells {
	const first = Math.min(own, ...joined);
	const last = Math.max(own, ...joined);
	const glyphs: string[] = [];
	const owners: (string | undefined)[] = [];
	for (let lane = 0; lane < Math.max(lanes.length, own + 1); lane++) {
		const between = lane > first && lane < last;
		if (lane === own) {
			glyphs.push("●");
			owners.push(id);
		} else if (joined.has(lane)) {
			glyphs.push(joint(ended.has(lane), lane > first, lane < last));
			owners.push(id);
		} else if (lanes[lane] !== undefined) {
			glyphs.push("│");
			owners.push(lanes[lane]);
		} else {
			glyphs.push(between ? "─" : " ");
			owners.push(between ? id : undefined);
		}
		const bridge = lane >= first && lane < last;
		glyphs.push(bridge ? "─" : " ");
		owners.push(bridge ? id : undefined);
	}
	return { glyphs, owners };
}

/** A lane comes from above; it may run on below, and the row may join it on either side. */
function joint(ends: boolean, left: boolean, right: boolean): string {
	if (left && right) return ends ? "┴" : "┼";
	if (left) return ends ? "┘" : "┤";
	return ends ? "└" : "├";
}
