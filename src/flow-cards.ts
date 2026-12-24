import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type Cells, doingLine, duration, graphRows, type GraphRow, joinParts, modelName, nodeElapsed, stateIcon, taskCounts } from "./dag-graph.ts";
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
import type { MainNow } from "./main-activity.ts";
import type { Border, CoreScene, Ink, PanelSkin, Role } from "./panel-skin.ts";
import { countCalls, type Request, type SessionLog } from "./session-log.ts";
import { fit, joinEnds } from "./ui.ts";
import { clock, mostAtOnce, plural, toolBreakdown, type ViewSelection } from "./view-parts.ts";
import { wrapWords } from "./wrap.ts";

const MAX_DEPTH = 3;
const RECENT_CALLS = 4;
const RESULT_LINES = 6;
const PROMPT_LINES = 3;
const BREAKDOWN_TOOLS = 4;
const SCAN_LENGTH = 3;
/** Glyphs right of a node, changed so that the row runs on to the node's card. */
const TO_CARD: Readonly<Record<string, string>> = { " ": "─", "┘": "┴", "┤": "┼" };

export interface CardInput {
	readonly log: SessionLog;
	readonly state: DagState;
	readonly main: MainNow;
	readonly skin: PanelSkin;
	readonly ink: Ink;
	/** Columns right of the spine. */
	readonly width: number;
	readonly now: number;
	readonly frame: number;
}

export interface CardRow {
	/** The spine's own column, which the panel paints; `├` where a card hangs on it. */
	readonly spine: "│" | "├";
	readonly text: string;
}

/** One node with its links. The panel scrolls by whole blocks, so a node is never cut in half. */
export interface CardBlock {
	readonly id?: string;
	readonly open?: boolean;
	/** Signals travel down the spine as far as the last running node. */
	readonly live: boolean;
	readonly rows: readonly CardRow[];
}

interface Card {
	readonly state: string;
	readonly icon: string;
	readonly label: string;
	readonly right: string;
	readonly body: readonly string[];
	readonly role?: Role;
	/** Draws the joint for nested cards that hang below this one. */
	readonly opensBelow?: boolean;
}

/** What stands left of a card: beside its top border, on the row that links to it, and beside the rest. */
interface Link {
	readonly above: string;
	readonly joint: string;
	readonly guide: string;
	readonly onSpine: boolean;
}

export function flowCards(input: CardInput, selection: ViewSelection): CardBlock[] {
	const { log, state, ink, width } = input;
	const blocks: CardBlock[] = [];
	const note = (role: Role, text: string) =>
		blocks.push({ live: false, rows: wrapWords(text, width - 2).map((line) => ({ spine: "│", text: ` ${ink(role, line)}` })) });
	const failure = log.error();
	if (failure !== undefined) note("error", `Cannot read the session history: ${failure}`);
	else if (!log.isReady()) note("muted", "Reading this session's history…");
	const requests = requestsOf(log);
	const handed = handoffsByRequest(requests, state);
	if (log.requests().length === 0 && handed.size === 0) {
		if (log.isReady()) note("muted", "Nothing has run in this session yet.");
		return blocks;
	}
	requests.forEach((request, index) => {
		blocks.push(...requestCards(input, selection, request, index, handed.get(index) ?? [], index === requests.length - 1));
	});
	return blocks;
}

/** Counts only the newest request: the head tells what is being coordinated now, not the session's history. */
export function coreScene({ log, state, main, frame, now }: CardInput): CoreScene {
	const requests = requestsOf(log);
	const handoffs = handoffsByRequest(requests, state).get(requests.length - 1) ?? [];
	const states = [...tasksOf(handoffs).map((task) => task.status), ...runsOf(handoffs).flatMap((run) => run.nodes.map((node) => node.state))];
	const count = (...wanted: string[]) => states.filter((status) => wanted.includes(status)).length;
	const { runningNodes, activeTasks } = state.summary();
	return {
		frame,
		busy: main.busy,
		doing: main.tool === undefined ? undefined : `${main.tool.name} ${main.tool.hint ?? ""}`.trim(),
		elapsed: main.tool === undefined ? undefined : duration(now - main.tool.startedAt),
		running: runningNodes + activeTasks,
		done: count("completed"),
		failed: count("failed", "error", "lost"),
		total: states.length,
	};
}

function requestCards(
	input: CardInput,
	selection: ViewSelection,
	request: Request,
	index: number,
	handoffs: readonly Handoff[],
	newest: boolean,
): CardBlock[] {
	const { ink, width, main } = input;
	const id = requestRow(index);
	const open = selection.open.get(id) ?? (newest || handoffs.some(isHandoffActive));
	const calls = ownCalls(request);
	const tasks = tasksOf(handoffs);
	const runs = runsOf(handoffs);
	const text = request.text ?? "work before the first request";
	const at = Number.isFinite(request.at) ? `${ink("dim", clock(request.at))} ` : "";
	const title = open ? ink.bold("glow", text) : ink("muted", text);
	const tags = [
		tasks.length > 0 ? ink("accent", plural(tasks.length, "agent")) : "",
		runs.length > 0 ? ink("success", plural(runs.length, "workflow")) : "",
		tasks.length + runs.length === 0 && calls.length > 0 ? ink("dim", plural(calls.length, "call")) : "",
	].filter((tag) => tag !== "");
	const head = `${ink(open ? "accent" : "line", open ? "◈" : "◇")} ${at}${title}`;
	const heading: CardBlock = {
		id,
		open,
		live: false,
		rows: [
			{ spine: "│", text: "" },
			{ spine: "├", text: `${ink("line", "─")}${joinEnds(head, tags.join(ink("dim", " · ")), width - 1)}` },
		],
	};
	if (!open) return [heading];
	const steps = stepsOf(calls, handoffs);
	return [
		heading,
		...steps.flatMap((step, position) => {
			const current = newest && position === steps.length - 1;
			return [
				mainCard(input, selection, step, mainRow(index, position), current, current && main.busy),
				...step.handoffs.flatMap((handoff) =>
					"task" in handoff ? taskCards(input, selection, handoff.task, spineLink(ink), 0) : runCards(input, selection, handoff.run, newest),
				),
			];
		}),
	];
}

function mainCard(input: CardInput, selection: ViewSelection, step: Step, id: string, current: boolean, live: boolean): CardBlock {
	const { ink, now } = input;
	const open = selection.open.get(id) ?? current;
	const work = countCalls(step.calls);
	const together = mostAtOnce(tasksOf(step.handoffs), now);
	const inner = cardInner(input, spineLink(ink));
	const calls = step.calls
		.slice(-RECENT_CALLS)
		.map((call) => joinEnds(`${ink("accent", call.tool)} ${ink("muted", call.hint ?? "")}`, ink("dim", clock(call.at)), inner));
	const handsOut = ink("muted", `hands out ${plural(step.handoffs.length, "job")}`);
	const card: Card = {
		state: live ? "running" : "completed",
		icon: "◆",
		label: "MAIN",
		role: "accent",
		right: joinParts([together > 1 ? `${together} at once` : undefined, work === undefined ? undefined : plural(work.calls, "call")]),
		body: work === undefined ? [handsOut] : open ? calls : [ink("muted", toolBreakdown(work, BREAKDOWN_TOOLS))],
	};
	return { id, open, live, rows: linked(input, card, spineLink(ink)) };
}

function taskCards(input: CardInput, selection: ViewSelection, task: TaskInfo, link: Link, depth: number): CardBlock[] {
	const { state, ink, now } = input;
	const id = taskRow(task.id);
	const open = selection.open.get(id) ?? false;
	const active = isTaskActive(task);
	const nested = depth < MAX_DEPTH ? nestedTasks(state, task) : [];
	const took = active ? (task.startedAt === undefined ? undefined : now - task.startedAt) : task.runtimeMs;
	const card: Card = {
		state: task.status,
		icon: stateIcon(task.status),
		label: (task.agent ?? "agent").toUpperCase(),
		right: took === undefined ? task.status : duration(took),
		body: [ink(active ? "glow" : "text", task.title), ...taskBody(ink, task, cardInner(input, link), active, open)],
		opensBelow: nested.length > 0,
	};
	return [
		{ id, open, live: active, rows: linked(input, card, link) },
		...nested.flatMap((child, index) => {
			const last = index === nested.length - 1;
			const inner: Link = {
				above: `${link.guide} ${ink("line", "│ ")}`,
				joint: `${link.guide} ${ink("line", last ? "╰─" : "├─")}`,
				guide: `${link.guide} ${ink("line", last ? "  " : "│ ")}`,
				onSpine: false,
			};
			return taskCards(input, selection, child, inner, depth + 1);
		}),
	];
}

function taskBody(ink: Ink, task: TaskInfo | undefined, width: number, active: boolean, open: boolean): string[] {
	if (task === undefined) return [];
	const doing = active ? doingLine(task) : undefined;
	const lines = doing === undefined ? [] : [`${ink("accent", "▸")} ${ink("muted", doing)}`];
	if (task.error !== undefined && (task.status === "error" || open)) lines.push(ink("error", task.error));
	if (!open) return lines;
	lines.push(ink("dim", joinParts([modelName(task), ...taskCounts(task)]) || task.status));
	if (task.result !== undefined) lines.push(...clipped(task.result, width, RESULT_LINES).map((line) => ink("text", line)));
	return lines;
}

function runCards(input: CardInput, selection: ViewSelection, run: DagRun, newest: boolean): CardBlock[] {
	const { ink, width } = input;
	const id = runRow(run.id);
	const active = isRunActive(run);
	const open = selection.open.get(id) ?? (newest || active);
	const done = run.nodes.filter((node) => node.state === "completed").length;
	const card: Card = {
		state: run.status,
		icon: stateIcon(run.status),
		label: "WORKFLOW",
		right: `${done}/${run.nodes.length}`,
		body: [ink(active ? "glow" : "text", run.name)],
	};
	const head: CardBlock = { id, open, live: active, rows: linked(input, card, spineLink(ink)) };
	if (!open) return [head];
	const rows = graphRows(run);
	const graphWidth = Math.min(Math.floor(width / 3), Math.max(0, ...rows.map((row) => row.line.glyphs.length)));
	return [head, ...rows.map((row) => nodeCard(input, selection, run, row, graphWidth))];
}

function nodeCard(input: CardInput, selection: ViewSelection, run: DagRun, row: GraphRow, graphWidth: number): CardBlock {
	const { state, ink, now } = input;
	const { node } = row;
	const id = nodeRow(run, node);
	const open = selection.open.get(id) ?? false;
	const active = node.state === "running";
	const task = state.task(node.taskId);
	const lanes = (cells: Cells) => `  ${fit(ink("line", cells.glyphs.join("")), graphWidth)}`;
	const link: Link = { above: lanes(row.above), joint: `  ${jointCells(input, row, graphWidth)}`, guide: lanes(row.rest), onSpine: false };
	const inner = cardInner(input, link);
	const waits = waitingFor(run, node);
	const body = [ink(active ? "glow" : "text", node.label), ...taskBody(ink, task, inner, active, open)];
	if (node.error !== undefined) body.push(ink("error", node.error));
	if (open && waits.length > 0) body.push(ink("warning", `waits on ${waits.join(", ")}`));
	if (open && node.prompt !== undefined) body.push(...clipped(node.prompt, inner, PROMPT_LINES).map((line) => ink("dim", line)));
	const card: Card = {
		state: node.state,
		icon: stateIcon(node.state),
		label: (task?.agent ?? "node").toUpperCase(),
		right: nodeElapsed(node, now) ?? node.state,
		body,
	};
	const wave: CardRow[] = row.opensWave ? [{ spine: "│", text: link.above }] : [];
	return { id, open, live: active, rows: [...wave, ...linked(input, card, link)] };
}

/** The node's row of the graph, drawn on to its card; a lane it only crosses keeps its unbroken `│`. */
function jointCells({ skin, ink }: CardInput, { node, line, column }: GraphRow, columns: number): string {
	const { role } = cardRole(skin, node.state);
	const cells = Array.from({ length: Math.max(columns, line.glyphs.length) }, (_, at) => {
		if (at === column) return ink(role, stateIcon(node.state));
		const glyph = line.glyphs[at] ?? " ";
		return ink("line", at > column ? (TO_CARD[glyph] ?? glyph) : glyph);
	});
	return fit(cells.join(""), columns);
}

const spineLink = (ink: Ink): Link => ({ above: " ", joint: ink("line", "─"), guide: " ", onSpine: true });

const cardInner = (input: CardInput, link: Link): number => Math.max(4, input.width - visibleWidth(link.guide) - 4);

function linked(input: CardInput, card: Card, link: Link): CardRow[] {
	return drawCard(input, card, input.width - visibleWidth(link.guide)).map((line, at) => {
		if (at === 0) return { spine: "│", text: link.above + line };
		if (at === 1) return { spine: link.onSpine ? "├" : "│", text: link.joint + line };
		return { spine: "│", text: link.guide + line };
	});
}

function cardRole(skin: PanelSkin, state: string): { readonly border: Border; readonly role: Role } {
	const { calm, live, waiting } = skin.borders;
	switch (state) {
		case "running":
			return { border: live, role: "primary" };
		case "completed":
			return { border: calm, role: "line" };
		case "failed":
		case "error":
		case "lost":
			return { border: calm, role: "error" };
		case "pending":
		case "blocked":
		case "scheduled":
		case "paused":
			return { border: waiting, role: "dim" };
		default:
			return { border: calm, role: "warning" };
	}
}

function drawCard({ skin, ink, frame }: CardInput, card: Card, width: number): string[] {
	const { border, role } = cardRole(skin, card.state);
	const [topLeft, topRight, bottomLeft, bottomRight, across, down, joined, below] = border;
	const live = card.state === "running";
	const iconRole = card.role ?? (card.state === "completed" ? "success" : role);
	const right = card.right === "" ? "" : ` ${ink(live ? "glow" : "dim", card.right)} `;
	const label = truncateToWidth(card.label, Math.max(1, width - visibleWidth(right) - 9), "…");
	const head = ` ${ink(iconRole, card.icon)} ${ink.bold(card.role ?? (live ? "glow" : "muted"), label)} `;
	const fill = Math.max(0, width - 4 - visibleWidth(head) - visibleWidth(right));
	const scan = live ? frame % (fill + SCAN_LENGTH) : -1;
	const bar = Array.from({ length: fill }, (_, at) => ink(at <= scan && at > scan - SCAN_LENGTH ? "glow" : role, across)).join("");
	const inner = width - 4;
	return [
		`${ink(role, topLeft + across)}${head}${bar}${right}${ink(role, across + topRight)}`,
		...card.body.map((line, at) => `${ink(role, at === 0 ? joined : down)} ${fit(line, inner)} ${ink(role, down)}`),
		ink(role, `${bottomLeft}${card.opensBelow ? below : across}${across.repeat(Math.max(0, width - 3))}${bottomRight}`),
	];
}

function clipped(text: string, width: number, max: number): string[] {
	const lines = wrapWords(text, width);
	if (lines.length <= max) return lines;
	return [...lines.slice(0, max - 1), `${truncateToWidth(lines[max - 1] ?? "", width - 1, "")}…`];
}
