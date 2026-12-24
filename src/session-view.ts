import type { Theme, ThemeColor } from "@code-yeongyu/senpi";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { doingLine, duration, joinParts, modelName, stateColor, stateIcon, taskCounts } from "./dag-graph.ts";
import { type DagRun, type DagState, isTaskActive, type TaskInfo } from "./dag-state.ts";
import { mergeWork, type Plan, type PlanItem, type SessionLog, type TodoStatus, type Work } from "./session-log.ts";
import { joinEnds } from "./ui.ts";
import {
	type Block,
	type Body,
	clock,
	fitRow,
	type Group,
	joinStyled,
	mainDoing,
	materialize,
	plural,
	tagParts,
	toolBreakdown,
	type ViewInput,
	type ViewSelection,
} from "./view-parts.ts";

const BREAKDOWN_TOOLS = 6;
const TODO_ICONS: Readonly<Record<TodoStatus, string>> = { pending: "○", in_progress: "●", completed: "✓", abandoned: "−" };
const TODO_COLORS: Readonly<Record<TodoStatus, ThemeColor>> = {
	pending: "muted",
	in_progress: "accent",
	completed: "success",
	abandoned: "dim",
};

interface Handed {
	readonly agents: TaskInfo[];
	readonly runs: DagRun[];
}

type HandedBySlot = Map<number, Map<string | undefined, Handed>>;

const NOTHING: Group = { work: undefined, agents: [], runs: [] };

/**
 * Todo plans newest first; under each item, the tool calls the main session made itself while the item was in
 * progress and the subagents and workflow runs started meanwhile. Row ids: `plan:<n>`, `item:<n>:<text>`,
 * `other:<n>` (`-1` before the first plan), `task:<id>`, `run:<id>`.
 */
export function sessionBody(input: ViewInput, selection: ViewSelection): Body {
	const { log, state, theme, width, now } = input;
	const plans = log.allPlans();
	const handed = handedBySlot(log, state);
	const blocks: Block[] = [];
	const note = (text: string) => blocks.push({ lines: () => [truncateToWidth(text, width)] });
	const everything: Group = {
		work: mergeWork([-1, ...plans.map((plan) => plan.index)].flatMap((plan) => [...log.workIn(plan).values()])),
		agents: state.rootTasks(),
		runs: state.runs(),
	};
	note(`${theme.fg("dim", "work")}  ${joinStyled(theme, tagParts(theme, everything, now)) || theme.fg("muted", "nothing yet")}`);
	blocks.push({ lines: () => [nowLine(input)] });
	note("");
	if (!log.isReady()) note(theme.fg("muted", "Reading this session's history…"));
	const failure = log.error();
	if (failure !== undefined) note(theme.fg("error", `Cannot read the session history: ${failure}`));
	if (log.isReady() && plans.length === 0) note(theme.fg("muted", "No todo plan in this session yet."));
	for (const plan of [...plans].reverse()) blocks.push(...planBlocks(input, plan, plans.length, handed, selection));
	const before = groupOf(log.workIn(-1).get(undefined), handed.get(-1)?.get(undefined));
	if (!isEmpty(before)) {
		const label = plans.length > 0 ? "· before the first plan" : "· all work so far";
		blocks.push({ id: "other:-1", lines: (chosen) => groupLines(input, label, before, chosen, 0) });
		blocks.push(...handedBlocks(input, before, 2));
	}
	return materialize(blocks, selection, preferredRows(plans));
}

function planBlocks(
	input: ViewInput,
	plan: Plan,
	count: number,
	handed: HandedBySlot,
	selection: ViewSelection,
): Block[] {
	const { log, theme, width, now } = input;
	const id = `plan:${plan.index}`;
	const newest = plan.index === count - 1;
	const open = selection.open.get(id) ?? newest;
	const { items, other } = splitPlan(plan, log, handed);
	const listed = plan.phases.flatMap((phase) => phase.items);
	const done = listed.filter((item) => item.status === "completed").length;
	const request = plan.request ?? `plan ${plan.index + 1}`;
	const summary = [
		theme.fg("success", `✓${done}/${listed.length}`),
		...tagParts(theme, mergeGroups([...items.values(), other]), now),
	];
	const blocks: Block[] = [
		{
			id,
			open,
			lines: (chosen) => {
				const title = chosen || newest ? theme.bold(theme.fg("text", request)) : theme.fg("muted", request);
				const head = `${marker(theme, chosen)}${theme.fg("accent", open ? "▾" : "▸")} ${theme.fg("dim", clock(plan.startedAt))} ${title}`;
				return [fitRow(head, summary, (parts) => joinStyled(theme, parts), width)];
			},
		},
	];
	if (!open) return blocks;
	for (const phase of plan.phases) {
		const finished = phase.items.filter((item) => item.status === "completed").length;
		if (phase.name !== "") {
			const name = `    ${theme.bold(theme.fg("muted", phase.name))}`;
			blocks.push({ lines: () => [joinEnds(name, theme.fg("dim", `${finished}/${phase.items.length}`), width)] });
		}
		for (const item of phase.items) {
			const group = items.get(item.content) ?? NOTHING;
			blocks.push({ id: `item:${plan.index}:${item.content}`, lines: (chosen) => itemLines(input, item, group, chosen) });
			blocks.push(...handedBlocks(input, group, 6));
		}
	}
	if (!isEmpty(other)) {
		blocks.push({ id: `other:${plan.index}`, lines: (chosen) => groupLines(input, "· no item in progress", other, chosen, 4) });
		blocks.push(...handedBlocks(input, other, 6));
	}
	blocks.push({ lines: () => [""] });
	return blocks;
}

function preferredRows(plans: readonly Plan[]): string[] {
	const newest = plans.at(-1);
	if (newest === undefined) return [];
	const active = newest.phases.flatMap((phase) => phase.items).find((item) => item.status === "in_progress");
	return [...(active === undefined ? [] : [`item:${newest.index}:${active.content}`]), `plan:${newest.index}`];
}

/** Subagents and workflow runs go to the slot that was current when omo created them. */
function handedBySlot(log: SessionLog, state: DagState): HandedBySlot {
	const handed: HandedBySlot = new Map();
	const at = (time: number | undefined): Handed => {
		const slot = log.slotAt(time ?? Number.NEGATIVE_INFINITY);
		const byItem = handed.get(slot.plan) ?? new Map<string | undefined, Handed>();
		handed.set(slot.plan, byItem);
		const group = byItem.get(slot.item) ?? { agents: [], runs: [] };
		byItem.set(slot.item, group);
		return group;
	};
	for (const task of state.rootTasks()) at(task.createdAt ?? task.startedAt).agents.push(task);
	for (const run of state.runs()) at(run.createdAt).runs.push(run);
	return handed;
}

/** Work under an item no longer on the list (removed or replaced) counts as "no item in progress". */
function splitPlan(plan: Plan, log: SessionLog, handed: HandedBySlot): { items: Map<string, Group>; other: Group } {
	const listed = new Set(plan.phases.flatMap((phase) => phase.items.map((item) => item.content)));
	const work = log.workIn(plan.index);
	const given = handed.get(plan.index);
	const items = new Map<string, Group>();
	const rest: Group[] = [];
	for (const key of new Set([...work.keys(), ...(given?.keys() ?? [])])) {
		const group = groupOf(work.get(key), given?.get(key));
		if (key !== undefined && listed.has(key)) items.set(key, group);
		else rest.push(group);
	}
	return { items, other: mergeGroups(rest) };
}

function groupOf(work: Work | undefined, handed: Handed | undefined): Group {
	return { work, agents: handed?.agents ?? [], runs: handed?.runs ?? [] };
}

function mergeGroups(groups: readonly Group[]): Group {
	return {
		work: mergeWork(groups.map((group) => group.work)),
		agents: groups.flatMap((group) => group.agents),
		runs: groups.flatMap((group) => group.runs),
	};
}

function isEmpty(group: Group): boolean {
	return (group.work?.calls ?? 0) === 0 && group.agents.length === 0 && group.runs.length === 0;
}

function handedBlocks(input: ViewInput, group: Group, indent: number): Block[] {
	const agents = [...group.agents].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
	return [
		...agents.map((task): Block => ({ id: `task:${task.id}`, lines: (chosen) => agentLines(input, task, chosen, indent) })),
		...group.runs.map((run): Block => ({ id: `run:${run.id}`, lines: (chosen) => runLines(input, run, chosen, indent) })),
	];
}

function itemLines(input: ViewInput, item: PlanItem, group: Group, chosen: boolean): string[] {
	const { theme, width, now } = input;
	const quiet = item.status === "pending" || item.status === "abandoned";
	const content = chosen ? theme.bold(theme.fg("text", item.content)) : theme.fg(quiet ? "muted" : "text", item.content);
	const head = `${marker(theme, chosen)}    ${theme.fg(TODO_COLORS[item.status], TODO_ICONS[item.status])} ${content}`;
	const lines = [fitRow(head, tagParts(theme, group, now), (parts) => joinStyled(theme, parts), width)];
	if (chosen && group.work !== undefined) lines.push(breakdown(theme, group.work, 8, width));
	return lines;
}

function groupLines(input: ViewInput, label: string, group: Group, chosen: boolean, indent: number): string[] {
	const { theme, width, now } = input;
	const head = `${marker(theme, chosen)}${" ".repeat(indent)}${theme.fg("muted", label)}`;
	const lines = [fitRow(head, tagParts(theme, group, now), (parts) => joinStyled(theme, parts), width)];
	if (chosen && group.work !== undefined) lines.push(breakdown(theme, group.work, indent + 4, width));
	return lines;
}

function breakdown(theme: Theme, work: Work, indent: number, width: number): string {
	return theme.fg("dim", truncateToWidth(`${" ".repeat(indent)}${toolBreakdown(work, BREAKDOWN_TOOLS)}`, width));
}

function agentLines(input: ViewInput, task: TaskInfo, chosen: boolean, indent: number): string[] {
	const { state, theme, width, now } = input;
	const active = isTaskActive(task);
	const title = chosen ? theme.bold(theme.fg("text", task.title)) : theme.fg("text", task.title);
	const head = `${marker(theme, chosen)}${" ".repeat(indent)}${theme.fg(stateColor(task.status), stateIcon(task.status))} ${title}`;
	const took = active ? (task.startedAt === undefined ? undefined : now - task.startedAt) : task.runtimeMs;
	const nested = state.children(task).length;
	const right = [task.agent, took === undefined ? undefined : duration(took), nested > 0 ? `${nested} nested` : undefined, ...taskCounts(task)];
	const lines = [fitRow(head, right, (parts) => theme.fg("dim", joinParts(parts)), width)];
	const detail = " ".repeat(indent + 4);
	const doing = active || chosen ? joinParts([modelName(task), doingLine(task)]) : "";
	if (doing !== "") lines.push(theme.fg("muted", truncateToWidth(`${detail}${doing}`, width)));
	if (task.error !== undefined && (task.status === "error" || chosen)) {
		lines.push(theme.fg("error", truncateToWidth(`${detail}✗ ${task.error}`, width)));
	}
	return lines;
}

function runLines(input: ViewInput, run: DagRun, chosen: boolean, indent: number): string[] {
	const { theme, width } = input;
	const done = run.nodes.filter((node) => node.state === "completed").length;
	const running = run.nodes.filter((node) => node.state === "running").length;
	const name = chosen ? theme.bold(theme.fg("text", run.name)) : theme.fg("text", run.name);
	const head = `${marker(theme, chosen)}${" ".repeat(indent)}${theme.fg(stateColor(run.status), stateIcon(run.status))} ${theme.fg("muted", "workflow")} ${name}`;
	const right = [
		`✓${done}/${run.nodes.length}`,
		running > 0 ? `●${running}` : undefined,
		plural(run.edges.length, "edge"),
		chosen ? "enter: flow" : undefined,
	];
	return [fitRow(head, right, (parts) => theme.fg("dim", joinParts(parts)), width)];
}

function nowLine(input: ViewInput): string {
	const { main, state, theme, width, now } = input;
	const running = state.rootTasks().filter(isTaskActive).length;
	const right = [
		main.tool === undefined ? "" : theme.fg("dim", duration(now - main.tool.startedAt)),
		running > 0 ? theme.fg("accent", `${plural(running, "agent")} running`) : "",
	];
	return fitRow(`${theme.fg("dim", "now")}   ${mainDoing(theme, main, undefined)}`, right, (parts) => joinStyled(theme, parts), width);
}

function marker(theme: Theme, chosen: boolean): string {
	return `${chosen ? theme.fg("accent", "▌") : " "} `;
}
