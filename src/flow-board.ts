import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type Band, type BoardItem, layoutBoard, NODE_ROWS, PLATE_ROWS, ROOT } from "./board-graph.ts";
import { doingLine, duration, joinParts, modelName, nodeElapsed, stateIcon, taskCounts } from "./dag-graph.ts";
import { type DagNode, type DagRun, type DagState, isRunActive, isTaskActive, type TaskInfo } from "./dag-state.ts";
import { type CurrentWork, type Handoff, nestedTasks, nodeRow, ownCalls, runRow, runsOf, taskRow, tasksOf, waitingFor } from "./flow-model.ts";
import type { MainNow } from "./main-activity.ts";
import type { Border, CoreScene, Ink, PanelSkin, Role } from "./panel-skin.ts";
import { fit, joinEnds } from "./ui.ts";
import { clock, plural } from "./view-parts.ts";
import { wrapWords } from "./wrap.ts";

const MIN_NODE_COLUMNS = 15;
const TITLE_LINES = 2;
const RECENT_CALLS = 8;
const SCAN_LENGTH = 3;
const SIGNAL_GAP = 7;

export interface BoardInput {
	readonly state: DagState;
	readonly main: MainNow;
	readonly skin: PanelSkin;
	readonly ink: Ink;
	readonly width: number;
	readonly now: number;
	readonly frame: number;
	readonly selected: string | undefined;
	readonly work: CurrentWork;
}

/** A band of the board. The panel shows whole bands only, so a node is never cut in half. */
export interface BoardBlock {
	readonly ids: readonly string[];
	readonly height: number;
	/** `y` is the row on the panel, which signals on the lines travel along. */
	paint(line: number, y: number): string;
	hit(x: number): string | undefined;
}

export interface Board {
	readonly blocks: readonly BoardBlock[];
	/** Column of the line that comes down from the head. */
	readonly trunk: number;
}

const directTrunk = (width: number): number => Math.floor(width / 2);

interface Node {
	readonly id: string;
	readonly state: string;
	readonly label: string;
	readonly title: string;
	readonly status: string;
	readonly right: string;
}

export function flowBoard(input: BoardInput): Board {
	const { width } = input;
	const { handoffs } = input.work;
	if (handoffs.length === 0) return { blocks: [directWork(input)], trunk: directTrunk(width) };
	const items = handoffs.flatMap((handoff) => ("task" in handoff ? [agentItem(handoff.task)] : runItems(handoff.run)));
	const nodes = new Map(handoffs.flatMap((handoff) => nodesOf(input, handoff)).map((node) => [node.id, node]));
	const runs = new Map(runsOf(handoffs).map((run) => [runRow(run.id), run]));
	let layout = layoutBoard(items);
	// Too many lanes for this width: no lines inside workflows is better than wrong or squeezed ones.
	if (width - layout.gutterWidth < MIN_NODE_COLUMNS * 2) layout = layoutBoard(items.map((item) => (item.after[0] === ROOT ? item : { ...item, after: [] })));
	const nodeWidth = Math.floor((width - layout.gutterWidth) / 2);
	return {
		blocks: layout.bands.map((band) => bandBlock(input, band, nodeWidth, nodes, runs)),
		trunk: nodeWidth + 1,
	};
}

export function coreScene({ main, frame, now, work: { handoffs } }: BoardInput): CoreScene {
	const nodes = runsOf(handoffs).flatMap((run) => run.nodes);
	const states = [...tasksOf(handoffs).map((task) => task.status), ...nodes.map((node) => node.state)];
	const count = (...wanted: string[]) => states.filter((status) => wanted.includes(status)).length;
	return {
		frame,
		busy: main.busy,
		doing: main.tool === undefined ? undefined : `${main.tool.name} ${main.tool.hint ?? ""}`.trim(),
		elapsed: main.tool === undefined ? undefined : duration(now - main.tool.startedAt),
		running: tasksOf(handoffs).filter(isTaskActive).length + nodes.filter((node) => node.state === "running").length,
		done: count("completed"),
		failed: count("failed", "error", "lost"),
		total: states.length,
	};
}

const agentItem = (task: TaskInfo): BoardItem => ({
	id: taskRow(task.id),
	group: "agents",
	plate: false,
	live: isTaskActive(task),
	after: [ROOT],
});

function runItems(run: DagRun): BoardItem[] {
	const byId = new Map(run.nodes.map((node) => [node.id, node]));
	const plate: BoardItem = { id: runRow(run.id), group: run.id, plate: true, live: isRunActive(run), after: [ROOT] };
	const inner = run.waves.flatMap((wave, index) =>
		wave.flatMap((id): BoardItem[] => {
			const node = byId.get(id);
			if (node === undefined) return [];
			const sources = run.edges.flatMap((edge) => {
				const source = edge.to === id ? byId.get(edge.from) : undefined;
				return source === undefined ? [] : [nodeRow(run, source)];
			});
			const after = sources.length > 0 ? sources : [plate.id];
			return [{ id: nodeRow(run, node), group: `${run.id}/${index}`, plate: false, live: node.state === "running", after }];
		}),
	);
	return [plate, ...inner];
}

function nodesOf(input: BoardInput, handoff: Handoff): Node[] {
	const { state, now } = input;
	if ("task" in handoff) return [taskNode(input, handoff.task)];
	return handoff.run.nodes.map((node) => {
		const task = state.task(node.taskId);
		const running = node.state === "running";
		return {
			id: nodeRow(handoff.run, node),
			state: node.state,
			label: agentLabel(task?.agent ?? "step"),
			title: node.label,
			status: running ? doing(task) : stateWord(node.state),
			right: nodeElapsed(node, now) ?? "",
		};
	});
}

function taskNode({ state, now }: BoardInput, task: TaskInfo): Node {
	const active = isTaskActive(task);
	const took = active ? (task.startedAt === undefined ? undefined : now - task.startedAt) : task.runtimeMs;
	const nested = state.children(task).length;
	return {
		id: taskRow(task.id),
		state: task.status,
		label: agentLabel(task.agent ?? "agent"),
		title: task.title,
		status: `${active ? doing(task) : stateWord(task.status)}${nested > 0 ? ` ↳${nested}` : ""}`,
		right: took === undefined ? "" : duration(took),
	};
}

const agentLabel = (agent: string): string => agent.replace(/^omo-native-/, "").toUpperCase();
const doing = (task: TaskInfo | undefined): string => `▸ ${task?.tool ?? task?.activity ?? "working"}`;

function stateWord(state: string): string {
	if (state === "completed") return "done";
	if (state === "error") return "failed";
	return state === "pending" ? "waiting" : state;
}

function bandBlock(
	input: BoardInput,
	band: Band,
	nodeWidth: number,
	nodes: ReadonlyMap<string, Node>,
	runs: ReadonlyMap<string, DagRun>,
): BoardBlock {
	const { ink, frame, width } = input;
	const gutterWidth = band.gutter[0]?.length ?? 0;
	const card = (id: string | undefined, side: "left" | "right"): string[] => {
		const node = id === undefined ? undefined : nodes.get(id);
		if (node === undefined) return Array.from({ length: NODE_ROWS }, () => " ".repeat(nodeWidth));
		const edge = band.gutter.map((cells) => cells[side === "left" ? 0 : cells.length - 1]?.glyph === "─");
		return drawNode(input, node, nodeWidth, side, edge);
	};
	const run = band.plate === undefined ? undefined : runs.get(band.plate);
	const left = card(band.left, "left");
	const right = card(band.right, "right");
	return {
		ids: [band.left, band.right, band.plate].flatMap((id) => id ?? []),
		height: run === undefined ? NODE_ROWS : PLATE_ROWS,
		paint(line, y) {
			if (run !== undefined && line === 1) return drawPlate(input, run, width);
			const gutter = (band.gutter[line] ?? []).map((cell) => (cell.glyph === " " ? " " : ink(cell.live ? signal(y - frame) : "line", cell.glyph)));
			return (left[line] ?? " ".repeat(nodeWidth)) + gutter.join("") + (right[line] ?? "");
		},
		hit(x) {
			if (band.plate !== undefined) return band.plate;
			if (x < nodeWidth) return band.left;
			return x >= nodeWidth + gutterWidth && x < nodeWidth * 2 + gutterWidth ? band.right : undefined;
		},
	};
}

function drawPlate({ ink, selected }: BoardInput, run: DagRun, width: number): string {
	const done = run.nodes.filter((node) => node.state === "completed").length;
	const role = roleOf(run.status);
	const tally = `${done}/${run.nodes.length}`;
	const name = truncateToWidth(run.name, Math.max(4, width - tally.length - 20), "…");
	const chosen = selected === runRow(run.id);
	const text = ` ${ink(role === "line" ? "success" : role, stateIcon(run.status))} ${ink.bold(chosen ? "glow" : "primary", "WORKFLOW")} ${ink("text", name)} ${ink("dim", tally)} `;
	const side = Math.max(0, width - visibleWidth(text));
	const before = Math.floor(side / 2);
	const rule = chosen ? "glow" : "line";
	return `${ink(rule, "═".repeat(before))}${text}${ink(rule, "═".repeat(side - before))}`;
}

function drawNode({ skin, ink, frame, selected }: BoardInput, node: Node, width: number, side: "left" | "right", linked: readonly boolean[]): string[] {
	const role = roleOf(node.state);
	const [topLeft, topRight, bottomLeft, bottomRight, across, down, joinedLeft, joinedRight] = borderOf(skin, role);
	const live = node.state === "running";
	const finished = node.state === "completed";
	const chosen = selected === node.id;
	const edge: Role = chosen ? "glow" : role;
	const inner = Math.max(1, width - 4);
	const iconRole: Role = finished ? "success" : role;
	const head = ` ${ink(iconRole, stateIcon(node.state))} ${ink.bold(live || chosen ? "glow" : "muted", truncateToWidth(node.label, Math.max(1, width - 7), "…"))} `;
	const fill = Math.max(0, width - 3 - visibleWidth(head));
	const scan = live ? frame % (fill + SCAN_LENGTH) : -1;
	const bar = Array.from({ length: fill }, (_, at) => ink(at <= scan && at > scan - SCAN_LENGTH ? "glow" : edge, across)).join("");
	const title = clipped(node.title, inner, TITLE_LINES).map((line) => ink(finished ? "muted" : "text", line));
	const status = joinEnds(ink(live ? "accent" : iconRole, node.status), ink(live ? "glow" : "dim", node.right), inner);
	const body = [title[0] ?? "", title[1] ?? "", status];
	const wall = (row: number, at: "left" | "right") =>
		ink(edge, at !== side && linked[row] ? (at === "right" ? joinedRight : joinedLeft) : down);
	return [
		`${ink(edge, topLeft + across)}${head}${bar}${ink(edge, topRight)}`,
		...body.map((line, at) => `${wall(at + 1, "left")} ${fit(line, inner)} ${wall(at + 1, "right")}`),
		ink(edge, `${bottomLeft}${across.repeat(Math.max(0, width - 2))}${bottomRight}`),
	];
}

function roleOf(state: string): Role {
	switch (state) {
		case "running":
			return "primary";
		case "completed":
			return "line";
		case "failed":
		case "error":
		case "lost":
			return "error";
		case "pending":
		case "blocked":
		case "scheduled":
		case "paused":
			return "dim";
		default:
			return "warning";
	}
}

function borderOf({ borders }: PanelSkin, role: Role): Border {
	if (role === "primary") return borders.live;
	return role === "dim" ? borders.waiting : borders.calm;
}

/** Shown while nothing is handed out: the main session's own latest calls in one wide node. */
function directWork({ ink, skin, main, work, width, frame }: BoardInput): BoardBlock {
	const calls = ownCalls(work.request);
	const [topLeft, topRight, bottomLeft, bottomRight, across, down] = main.busy ? skin.borders.live : skin.borders.calm;
	const edge: Role = main.busy ? "primary" : "line";
	const inner = width - 4;
	const head = ` ${ink("accent", "◆")} ${ink.bold("accent", "MAIN")} `;
	const count = ` ${ink("dim", plural(calls.length, "call"))} `;
	const fill = Math.max(0, width - 4 - visibleWidth(head) - visibleWidth(count));
	const body = calls
		.slice(-RECENT_CALLS)
		.map((call) => joinEnds(`${ink("accent", call.tool)} ${ink("muted", call.hint ?? "")}`, ink("dim", clock(call.at)), inner));
	if (body.length === 0) body.push(ink("muted", "Nothing handed out, nothing called yet."));
	const rows = [
		`${ink(edge, topLeft + across)}${head}${ink(edge, across.repeat(fill))}${count}${ink(edge, across + topRight)}`,
		...body.map((line) => `${ink(edge, down)} ${fit(line, inner)} ${ink(edge, down)}`),
		ink(edge, `${bottomLeft}${across.repeat(width - 2)}${bottomRight}`),
	];
	const lead = (y: number) => " ".repeat(directTrunk(width)) + ink(main.busy ? signal(y - frame) : "line", "│");
	return { ids: [], height: rows.length + 1, paint: (line, y) => (line === 0 ? lead(y) : (rows[line - 1] ?? "")), hit: () => undefined };
}

/** What a click on a node opens at the bottom of the panel, at most `max` rows; nothing when the node is gone. */
export function nodeDetail(input: BoardInput, max: number): string[] {
	const { ink, width, state, selected } = input;
	const { handoffs } = input.work;
	const lines: string[] = [];
	const add = (role: Role, text: string | undefined, rows = 1) => {
		if (text !== undefined && text !== "") lines.push(...clipped(text, width, rows).map((line) => ink(role, line)));
	};
	const about = (label: string) => lines.push(`${ink.bold("primary", label)} ${ink("line", "─".repeat(Math.max(0, width - visibleWidth(label) - 9)))} ${ink("dim", "× close")}`);
	const aboutTask = (task: TaskInfo | undefined) => {
		if (task === undefined) return;
		add("dim", joinParts([modelName(task), ...taskCounts(task)]));
		if (isTaskActive(task)) add("accent", doingLine(task), 2);
		add("error", task.error, 3);
		for (const child of nestedTasks(state, task)) add("muted", `↳ ${stateIcon(child.status)} ${child.title}`);
		add("text", task.result, max);
	};
	const aboutNode = (run: DagRun, node: DagNode) => {
		const task = state.task(node.taskId);
		about(agentLabel(task?.agent ?? "step"));
		add("glow", node.label, 2);
		const waits = waitingFor(run, node);
		if (waits.length > 0) add("warning", `waits on ${waits.join(", ")}`, 2);
		add("error", node.error, 3);
		aboutTask(task);
		add("dim", node.prompt, 3);
	};
	for (const task of tasksOf(handoffs)) {
		if (taskRow(task.id) !== selected) continue;
		about(agentLabel(task.agent ?? "agent"));
		add("glow", task.title, 3);
		if (task.summary !== task.title) add("muted", task.summary, 2);
		aboutTask(task);
	}
	for (const run of runsOf(handoffs)) {
		if (runRow(run.id) === selected) {
			about("WORKFLOW");
			add("glow", run.name, 2);
			for (const node of run.nodes) add("muted", `${stateIcon(node.state)} ${node.label}`);
		}
		for (const node of run.nodes) if (nodeRow(run, node) === selected) aboutNode(run, node);
	}
	return lines.length <= max ? lines : [...lines.slice(0, max - 1), ink("dim", "…")];
}

/** A bright spot running down a line, with a short tail. */
export function signal(distance: number): Role {
	const phase = ((distance % SIGNAL_GAP) + SIGNAL_GAP) % SIGNAL_GAP;
	if (phase === 0) return "glow";
	return phase === SIGNAL_GAP - 1 ? "primary" : "line";
}

function clipped(text: string, width: number, max: number): string[] {
	const lines = wrapWords(text, width);
	if (lines.length <= max) return lines;
	return [...lines.slice(0, max - 1), `${truncateToWidth(lines[max - 1] ?? "", width - 1, "")}…`];
}
