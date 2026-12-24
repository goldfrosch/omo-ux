import type { Theme, ThemeBg } from "@code-yeongyu/senpi";
import { visibleWidth } from "@earendil-works/pi-tui";
import { type DagRun, type DagState, isTaskActive, type TaskInfo } from "./dag-state.ts";
import { BASE_BG, type Row } from "./decision-layout.ts";
import type { MainNow } from "./main-activity.ts";
import type { SessionLog, Work } from "./session-log.ts";
import { joinEnds } from "./ui.ts";

const FOCUS_BG: ThemeBg = "selectedBg";
const MIN_LEFT = 30;

export interface ViewInput {
	readonly log: SessionLog;
	readonly state: DagState;
	readonly main: MainNow;
	readonly theme: Theme;
	readonly width: number;
	readonly now: number;
}

export interface ViewSelection {
	selected?: string;
	/** Rows folded or unfolded by hand, by row id; the others follow the view's default. */
	readonly open: Map<string, boolean>;
}

export interface Block {
	readonly id?: string;
	/** Set on rows that fold: whether the row is unfolded now. */
	readonly open?: boolean;
	readonly lines: (chosen: boolean) => string[];
}

export interface Body {
	readonly rows: readonly Row[];
	readonly selectable: readonly string[];
	/** Row span [start, end) of each item, for scrolling the selection into view. */
	readonly spans: ReadonlyMap<string, readonly [number, number]>;
	readonly folds: ReadonlyMap<string, boolean>;
}

export interface Group {
	readonly work: Work | undefined;
	readonly agents: readonly TaskInfo[];
	readonly runs: readonly DagRun[];
}

/** Selects the first of `preferred` that exists when nothing valid is selected. */
export function materialize(blocks: readonly Block[], selection: ViewSelection, preferred: readonly string[]): Body {
	const selectable = blocks.flatMap((block) => (block.id === undefined ? [] : [block.id]));
	if (selection.selected === undefined || !selectable.includes(selection.selected)) {
		selection.selected = preferred.find((id) => selectable.includes(id)) ?? selectable[0];
	}
	const rows: Row[] = [];
	const spans = new Map<string, readonly [number, number]>();
	const folds = new Map<string, boolean>();
	for (const block of blocks) {
		const chosen = block.id !== undefined && block.id === selection.selected;
		const start = rows.length;
		for (const text of block.lines(chosen)) rows.push({ text, background: chosen ? FOCUS_BG : BASE_BG });
		if (block.id === undefined) continue;
		spans.set(block.id, [start, rows.length]);
		if (block.open !== undefined) folds.set(block.id, block.open);
	}
	return { rows, selectable, spans, folds };
}

/** Drops right-hand parts from the end until the left side keeps MIN_LEFT columns; the first part always stays. */
export function fitRow(
	left: string,
	parts: readonly (string | undefined)[],
	join: (parts: readonly string[]) => string,
	width: number,
): string {
	let kept = parts.filter((part): part is string => part !== undefined && part !== "");
	const room = Math.min(visibleWidth(left), MIN_LEFT);
	while (kept.length > 1 && width - visibleWidth(join(kept)) - 1 < room) kept = kept.slice(0, -1);
	return joinEnds(left, join(kept), width);
}

export function joinStyled(theme: Theme, parts: readonly string[]): string {
	return parts.filter((part) => part !== "").join(theme.fg("dim", " · "));
}

export function tagParts(theme: Theme, group: Group, now: number): string[] {
	const calls = group.work?.calls ?? 0;
	const together = mostAtOnce(group.agents, now);
	const nodes = group.runs.reduce((sum, run) => sum + run.nodes.length, 0);
	return [
		calls > 0 ? theme.fg("muted", `main ${calls}`) : "",
		group.agents.length > 0
			? theme.fg("accent", `${plural(group.agents.length, "agent")}${together > 1 ? ` (${together} at once)` : ""}`)
			: "",
		group.runs.length > 0 ? theme.fg("success", `${plural(group.runs.length, "workflow")} (${plural(nodes, "node")})`) : "",
	].filter((part) => part !== "");
}

/** Sweep over start/end points; a finished task without a measured run time cannot be placed and is skipped. */
export function mostAtOnce(tasks: readonly TaskInfo[], now: number): number {
	const points: [number, number][] = [];
	for (const task of tasks) {
		const start = task.startedAt ?? task.createdAt;
		if (start === undefined) continue;
		const end = isTaskActive(task) ? now : task.runtimeMs === undefined ? undefined : start + task.runtimeMs;
		if (end === undefined || end <= start) continue;
		points.push([start, 1], [end, -1]);
	}
	points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let running = 0;
	let most = 0;
	for (const [, change] of points) {
		running += change;
		most = Math.max(most, running);
	}
	return most;
}

/** Tool names by number of calls, e.g. `eval 9 · read 5 · +2 more`. */
export function toolBreakdown(work: Work, max: number): string {
	const tools = [...work.byTool].sort((a, b) => b[1] - a[1]);
	const shown = tools.slice(0, max).map(([tool, calls]) => `${tool} ${calls}`);
	if (tools.length > max) shown.push(`+${tools.length - max} more`);
	return shown.join(" · ");
}

/** What the main session does right now; `waiting` replaces "idle" when it only waits for others. */
export function mainDoing(theme: Theme, main: MainNow, waiting: string | undefined): string {
	if (!main.busy) return theme.fg("muted", `○ ${waiting ?? "idle"}`);
	if (main.tool === undefined) return theme.fg("accent", "● thinking");
	const hint = main.tool.hint === undefined ? "" : ` ${theme.fg("text", main.tool.hint)}`;
	return `${theme.fg("accent", `● ${main.tool.name}`)}${hint}`;
}

export function clock(ms: number): string {
	const date = new Date(ms);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}
