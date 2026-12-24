import type { Theme, ThemeColor } from "@code-yeongyu/senpi";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	type Cells,
	doingLine,
	duration,
	type GraphRow,
	graphRows,
	joinParts,
	modelName,
	nodeElapsed,
	stateColor,
	stateIcon,
	taskCounts,
} from "./dag-graph.ts";
import { type DagRun, type DagState, isRunActive, isTaskActive, type TaskInfo } from "./dag-state.ts";
import {
	type Handoff,
	handoffsByRequest,
	isHandoffActive,
	mainRow,
	nestedTasks,
	nodeRow,
	ownCalls,
	requestRow,
	requestsOf,
	runRow,
	runsOf,
	type Step,
	stepsOf,
	taskRow,
	tasksOf,
	waitingFor,
} from "./flow-model.ts";
import { countCalls, type Request } from "./session-log.ts";
import {
	type Block,
	type Body,
	clock,
	fitRow,
	type Group,
	joinStyled,
	mainDoing,
	materialize,
	mostAtOnce,
	plural,
	toolBreakdown,
	type ViewInput,
	type ViewSelection,
} from "./view-parts.ts";
import { wrapWords } from "./wrap.ts";

const MAX_DEPTH = 3;
const RESULT_LINES = 8;
const PROMPT_LINES = 3;
const BREAKDOWN_TOOLS = 4;
const CALL_LINES = 12;
/** `branch` opens a row, `guide` runs down beside its detail lines and everything nested in it. */
interface Rails {
	readonly branch: string;
	readonly guide: string;
}

/**
 * The session as one line of work, oldest first: each user request, the main session's own steps on the spine,
 * and every subagent and workflow branching off where it was handed out.
 */
export function flowBody(input: ViewInput, selection: ViewSelection): Body {
	const { log, state, theme, width } = input;
	const blocks: Block[] = [];
	const note = (text: string) => blocks.push({ lines: () => [truncateToWidth(text, width)] });
	const failure = log.error();
	if (failure !== undefined) note(theme.fg("error", `Cannot read the session history: ${failure}`));
	else if (!log.isReady()) note(theme.fg("muted", "Reading this session's history…"));
	const requests = requestsOf(log);
	const handed = handoffsByRequest(requests, state);
	if (log.requests().length === 0 && handed.size === 0) {
		if (log.isReady()) note(theme.fg("muted", "Nothing has run in this session yet."));
		return materialize(blocks, selection, []);
	}
	requests.forEach((request, index) => {
		blocks.push(...requestBlocks(input, selection, request, index, handed.get(index) ?? [], index === requests.length - 1));
	});
	return materialize(blocks, selection, preferredRows(state, requests.length));
}

function preferredRows(state: DagState, requests: number): string[] {
	const run = state.runs().find(isRunActive);
	const node = run?.nodes.find((candidate) => candidate.state === "running");
	const task = state.rootTasks().find(isTaskActive);
	return [
		...(run !== undefined && node !== undefined ? [nodeRow(run, node)] : []),
		...(task === undefined ? [] : [taskRow(task.id)]),
		requestRow(requests - 1),
	];
}

function requestBlocks(
	input: ViewInput,
	selection: ViewSelection,
	request: Request,
	index: number,
	handoffs: readonly Handoff[],
	newest: boolean,
): Block[] {
	const { theme, width } = input;
	const id = requestRow(index);
	const open = selection.open.get(id) ?? (newest || handoffs.some(isHandoffActive));
	const calls = ownCalls(request);
	const group: Group = {
		work: countCalls(calls),
		agents: tasksOf(handoffs),
		runs: runsOf(handoffs),
	};
	const blocks: Block[] = [
		{
			id,
			open,
			lines: (chosen) => {
				const text = request.text ?? "work before the first request";
				const title = chosen || newest ? theme.bold(theme.fg("text", text)) : theme.fg("muted", text);
				const at = Number.isFinite(request.at) ? `${theme.fg("dim", clock(request.at))} ` : "";
				const head = `${marker(theme, chosen)}${theme.fg("accent", open ? "▾" : "▸")} ${at}${title}`;
				return [fitRow(head, requestTags(theme, group), (parts) => joinStyled(theme, parts), width)];
			},
		},
	];
	if (!open) return blocks;
	const steps = stepsOf(calls, handoffs);
	steps.forEach((step, at) => {
		const runsOn = newest || at < steps.length - 1 || step.handoffs.length > 0;
		blocks.push(mainBlock(input, selection, step, mainRow(index, at), newest && at === steps.length - 1, runsOn));
		step.handoffs.forEach((handoff, position) => {
			const last = !newest && at === steps.length - 1 && position === step.handoffs.length - 1;
			const rails: Rails = last ? { branch: "└─", guide: "  " } : { branch: "├─", guide: "│ " };
			blocks.push(
				...("task" in handoff
					? taskBlocks(input, selection, handoff.task, rails, 0)
					: runBlocks(input, selection, handoff.run, rails, newest)),
			);
		});
	});
	if (newest) blocks.push({ lines: () => [nowLine(input, group.agents.filter(isTaskActive).length + group.runs.filter(isRunActive).length)] });
	return blocks;
}

function requestTags(theme: Theme, { agents, runs, work }: Group): string[] {
	return [
		agents.length > 0 ? theme.fg("accent", plural(agents.length, "agent")) : "",
		runs.length > 0 ? theme.fg("success", plural(runs.length, "workflow")) : "",
		work === undefined ? "" : theme.fg("dim", `main ${work.calls}`),
	];
}

/** The step in progress starts unfolded, so a session that hands nothing out still shows what it is doing. */
function mainBlock(input: ViewInput, selection: ViewSelection, step: Step, id: string, current: boolean, runsOn: boolean): Block {
	const { theme, width } = input;
	if (step.calls.length === 0) return { lines: () => [mainLine(input, step, false)] };
	const open = selection.open.get(id) ?? current;
	const lines = (chosen: boolean): string[] => {
		const rows = [mainLine(input, step, chosen)];
		if (!open) return rows;
		const lead = ` ${rail(theme, runsOn ? "│ " : "  ")}`;
		const earlier = step.calls.length - CALL_LINES;
		if (earlier > 0) rows.push(`${lead}${theme.fg("dim", `${earlier} earlier`)}`);
		for (const call of step.calls.slice(-CALL_LINES)) {
			const text = `${lead}${theme.fg("dim", call.tool)}${call.hint === undefined ? "" : ` ${theme.fg("muted", call.hint)}`}`;
			rows.push(fitRow(text, [theme.fg("dim", clock(call.at))], (parts) => joinStyled(theme, parts), width));
		}
		return rows;
	};
	return { id, open, lines };
}

function mainLine(input: ViewInput, step: Step, chosen: boolean): string {
	const { theme, width, now } = input;
	const work = countCalls(step.calls);
	const together = mostAtOnce(tasksOf(step.handoffs), now);
	const tools = work === undefined ? "" : ` ${theme.fg("dim", toolBreakdown(work, BREAKDOWN_TOOLS))}`;
	const right = [
		together > 1 ? theme.fg("accent", `${together} at once`) : "",
		work === undefined ? "" : theme.fg("dim", plural(work.calls, "call")),
	];
	return fitRow(`${marker(theme, chosen)}${theme.fg("borderAccent", "◆")} ${theme.fg("muted", "main")}${tools}`, right, (parts) => joinStyled(theme, parts), width);
}

function nowLine(input: ViewInput, running: number): string {
	const { theme, main, width, now } = input;
	const elapsed = main.tool === undefined ? "" : theme.fg("dim", duration(now - main.tool.startedAt));
	const waiting = running > 0 ? `waiting for ${running} running` : undefined;
	return fitRow(` ${mainDoing(theme, main, waiting)}`, [elapsed], (parts) => joinStyled(theme, parts), width);
}

function taskBlocks(input: ViewInput, selection: ViewSelection, task: TaskInfo, rails: Rails, depth: number): Block[] {
	const { state, theme, width, now } = input;
	const id = taskRow(task.id);
	const open = selection.open.get(id) ?? false;
	const active = isTaskActive(task);
	const nested = depth < MAX_DEPTH ? nestedTasks(state, task) : [];
	const lines = (chosen: boolean): string[] => {
		const title = chosen ? theme.bold(theme.fg("text", task.title)) : theme.fg("text", task.title);
		const head = `${marker(theme, chosen)}${rail(theme, rails.branch)}${theme.fg(stateColor(task.status), stateIcon(task.status))} ${title}`;
		const took = active ? (task.startedAt === undefined ? undefined : now - task.startedAt) : task.runtimeMs;
		const right = [took === undefined ? task.status : duration(took), task.agent];
		const rows = [fitRow(head, right, (parts) => theme.fg("dim", joinParts(parts)), width)];
		const lead = ` ${rail(theme, rails.guide + (nested.length > 0 ? "│ " : "  "))}`;
		const detail = detailWriter(rows, lead, theme, width);
		if (open) detail(joinParts([task.agent, modelName(task), ...taskCounts(task)]), "dim");
		const doing = active ? doingLine(task) : undefined;
		if (doing !== undefined) detail(doing, "muted");
		if (task.error !== undefined && (task.status === "error" || open)) detail(`✗ ${task.error}`, "error");
		if (open) {
			if (task.summary !== undefined && task.summary !== task.title) detail(task.summary, "dim");
			if (task.result !== undefined) detail(`→ ${task.result}`, "text", RESULT_LINES);
			detail(`${task.id} · ${task.status}`, "dim");
		}
		return rows;
	};
	return [
		{ id, open, lines },
		...nested.flatMap((child, index) => {
			const last = index === nested.length - 1;
			const inner: Rails = {
				branch: rails.guide + (last ? "└─" : "├─"),
				guide: rails.guide + (last ? "  " : "│ "),
			};
			return taskBlocks(input, selection, child, inner, depth + 1);
		}),
	];
}

function runBlocks(input: ViewInput, selection: ViewSelection, run: DagRun, rails: Rails, newest: boolean): Block[] {
	const { theme, width } = input;
	const id = runRow(run.id);
	const open = selection.open.get(id) ?? (newest || isRunActive(run));
	const count = (state: string) => run.nodes.filter((node) => node.state === state).length;
	const lines = (chosen: boolean): string[] => {
		const name = chosen ? theme.bold(theme.fg("text", run.name)) : theme.fg("text", run.name);
		const icon = theme.fg(stateColor(run.status), stateIcon(run.status));
		const head = `${marker(theme, chosen)}${rail(theme, rails.branch)}${icon} ${theme.fg("muted", "workflow")} ${name}`;
		const right = [
			theme.fg("success", `✓${count("completed")}/${run.nodes.length}`),
			count("running") > 0 ? theme.fg("accent", `●${count("running")}`) : "",
			count("failed") > 0 ? theme.fg("error", `✗${count("failed")}`) : "",
		];
		return [fitRow(head, right, (parts) => joinStyled(theme, parts), width)];
	};
	const blocks: Block[] = [{ id, open, lines }];
	if (!open) return blocks;
	const rows = graphRows(run);
	const graphWidth = Math.min(Math.floor(width / 2), Math.max(0, ...rows.map((row) => row.line.glyphs.length)));
	const lead = `${rail(theme, rails.guide)}  `;
	return [...blocks, ...rows.map((row) => nodeBlock(input, selection, run, row, lead, graphWidth))];
}

function nodeBlock(
	input: ViewInput,
	selection: ViewSelection,
	run: DagRun,
	row: GraphRow,
	indent: string,
	graphWidth: number,
): Block {
	const { state, theme, width, now } = input;
	const { node } = row;
	const id = nodeRow(run, node);
	const open = selection.open.get(id) ?? false;
	const task = state.task(node.taskId);
	const graph = (cells: Cells, icon?: string) => fitCells(paintCells(theme, cells, highlighted(run, selection), row.column, icon), graphWidth);
	const lines = (chosen: boolean): string[] => {
		const rows = row.opensWave ? [` ${indent}${graph(row.above)}`] : [];
		const label = chosen ? theme.bold(theme.fg("text", node.label)) : theme.fg("text", node.label);
		const head = `${marker(theme, chosen)}${indent}${graph(row.line, theme.fg(stateColor(node.state), stateIcon(node.state)))}${label}`;
		const right = [nodeElapsed(node, now) ?? node.state, task?.agent];
		rows.push(fitRow(head, right, (parts) => theme.fg("dim", joinParts(parts)), width));
		const detail = detailWriter(rows, ` ${indent}${graph(row.rest)}`, theme, width);
		if (open) detail(joinParts([task?.agent, task && modelName(task), ...taskCounts(task)]), "dim");
		const doing = task !== undefined && node.state === "running" ? doingLine(task) : undefined;
		if (doing !== undefined) detail(doing, "muted");
		if (node.error !== undefined) detail(`✗ ${node.error}`, "error");
		if (!open) return rows;
		const waits = waitingFor(run, node);
		if (waits.length > 0) detail(`waits on ${waits.join(", ")}`, "warning");
		if (node.attempt > 1) detail(`attempt ${node.attempt}`, "dim");
		if (node.prompt !== undefined) detail(node.prompt, "dim", PROMPT_LINES);
		if (task?.result !== undefined) detail(`→ ${task.result}`, "text", RESULT_LINES);
		for (const child of task === undefined ? [] : state.children(task)) {
			detail(`↳ ${stateIcon(child.status)} ${child.title}`, "muted");
		}
		return rows;
	};
	return { id, open, lines };
}

function highlighted(run: DagRun, selection: ViewSelection): string | undefined {
	return run.nodes.find((node) => nodeRow(run, node) === selection.selected)?.id;
}

/** Lines of the highlighted node stand out: what it waits for on its own row, what waits for it down its lane. */
function paintCells(theme: Theme, cells: Cells, highlight: string | undefined, column: number, icon: string | undefined): string {
	return cells.glyphs
		.map((glyph, index) => {
			if (icon !== undefined && index === column) return icon;
			if (glyph === " ") return glyph;
			const owner = cells.owners[index];
			return theme.fg(owner !== undefined && owner === highlight ? "accent" : "borderAccent", glyph);
		})
		.join("");
}

function fitCells(text: string, width: number): string {
	return visibleWidth(text) > width ? truncateToWidth(text, width) : text + " ".repeat(width - visibleWidth(text));
}

function detailWriter(rows: string[], lead: string, theme: Theme, width: number) {
	return (text: string, color: ThemeColor, maxLines = 1): void => {
		if (text === "") return;
		const room = Math.max(8, width - visibleWidth(lead));
		if (maxLines === 1) {
			rows.push(lead + theme.fg(color, truncateToWidth(text, room)));
			return;
		}
		const wrapped = wrapWords(text, room);
		wrapped.slice(0, maxLines).forEach((line, index) => {
			const cut = index === maxLines - 1 && wrapped.length > maxLines;
			rows.push(lead + theme.fg(color, cut ? `${truncateToWidth(line, room - 1, "")}…` : line));
		});
	};
}

function rail(theme: Theme, glyphs: string): string {
	return theme.fg("borderAccent", glyphs);
}

function marker(theme: Theme, chosen: boolean): string {
	return chosen ? theme.fg("accent", "▌") : " ";
}
