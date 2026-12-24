import type { ExtensionContext, Theme } from "@code-yeongyu/senpi";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { DagState } from "./dag-state.ts";
import { type BoardBlock, coreScene, flowBoard, nodeDetail } from "./flow-board.ts";
import { type CurrentWork, currentWork } from "./flow-model.ts";
import type { MainActivity } from "./main-activity.ts";
import { overlayOpen } from "./overlay.ts";
import { lineOn } from "./paint.ts";
import { createInk, type Ink, type PanelSkin } from "./panel-skin.ts";
import { DAG_KEY } from "./profile.ts";
import type { BranchSource, SessionLog } from "./session-log.ts";
import { jarvis } from "./skins/jarvis.ts";
import { joinEnds } from "./ui.ts";
import { clock, plural } from "./view-parts.ts";

const SKIN: PanelSkin = jarvis;
const FRAME_MS = 120;
/** Panels at least this high get the skin's full head. */
const FULL_HEAD_HEIGHT = 18;
const MIN_TERMINAL_COLUMNS = 100;
const MIN_COLUMNS = 42;
const SHARE_PERCENT = 38;
/** Rows left free at the bottom for the input box and the footer. */
const FREE_ROWS = 5;

export interface Sources {
	readonly state: DagState;
	readonly log: SessionLog;
	readonly main: MainActivity;
	readonly branch: BranchSource;
}

export interface FlowPanel {
	/** False when the terminal is too narrow to spare the columns. */
	fits(columns: number): boolean;
	toggle(ctx: ExtensionContext): void;
	/** Takes the panel down with its session; `restore` puts it back in the next one. */
	suspend(): void;
	restore(ctx: ExtensionContext): void;
	/** Columns at the right edge that the open panel hides. */
	coveredColumns(): number;
}

/** The node whose details are open; outlives closing the panel. */
interface PanelSelection {
	id: string | undefined;
}

export function createFlowPanel(state: DagState, log: SessionLog, main: MainActivity): FlowPanel {
	let wanted = false;
	let shown: { readonly tui: TUI; close(): void } | undefined;
	let selection: PanelSelection = { id: undefined };

	/** Chat text wraps around the panel (see `coveredColumns`), so opening and closing lay the whole chat out again. */
	const relayout = (tui: TUI) => {
		tui.invalidate();
		tui.requestRender();
	};
	const show = (ctx: ExtensionContext) => {
		if (shown !== undefined) return;
		ctx.ui
			.custom<void>(
				(tui, theme, _keybindings, done) => {
					const panel = new PanelView({ state, log, main, branch: ctx.sessionManager }, selection, tui, theme);
					shown = {
						tui,
						close() {
							shown = undefined;
							panel.dispose();
							done();
							relayout(tui);
						},
					};
					relayout(tui);
					return panel;
				},
				{
					overlay: true,
					overlayOptions: {
						anchor: "top-right",
						width: `${SHARE_PERCENT}%`,
						minWidth: MIN_COLUMNS,
						nonCapturing: true,
						visible: (columns) => fits(columns) && !overlayOpen(),
					},
				},
			)
			.catch((error: unknown) => {
				shown = undefined;
				wanted = false;
				ctx.ui.notify(`omo-ux: flow panel closed (${error instanceof Error ? error.message : String(error)})`, "warning");
			});
	};
	return {
		fits,
		toggle(ctx) {
			wanted = shown === undefined;
			if (wanted) show(ctx);
			else shown?.close();
		},
		suspend() {
			shown?.close();
			selection = { id: undefined };
		},
		restore(ctx) {
			if (wanted) show(ctx);
		},
		coveredColumns() {
			const columns = shown?.tui.terminal.columns ?? 0;
			return fits(columns) ? panelColumns(columns) : 0;
		},
	};
}

const fits = (columns: number): boolean => columns >= MIN_TERMINAL_COLUMNS;
const panelColumns = (columns: number): number => Math.max(MIN_COLUMNS, Math.floor((columns * SHARE_PERCENT) / 100));

interface Line {
	readonly block: BoardBlock;
	readonly at: number;
}

/**
 * What runs now, beside the chat and without taking the keyboard: the newest request, the skin's head, and the
 * nodes it coordinates, each in the place it got when it was handed out. A click opens a node's details below.
 */
class PanelView implements Component {
	private readonly sources: Sources;
	private readonly selection: PanelSelection;
	private readonly tui: TUI;
	private readonly ink: Ink;
	private readonly unsubscribe: readonly (() => void)[];
	private readonly clock: ReturnType<typeof setInterval>;
	private frame = 0;
	private first = 0;
	private boardTop = 0;
	private board: readonly Line[] = [];
	/** Stays on the newest nodes until the user scrolls up. */
	private following = true;
	private reveal = false;

	constructor(sources: Sources, selection: PanelSelection, tui: TUI, theme: Theme) {
		this.sources = sources;
		this.selection = selection;
		this.tui = tui;
		this.ink = createInk(SKIN, theme);
		const rerender = () => tui.requestRender();
		this.unsubscribe = [sources.state.onChange(rerender), sources.log.onChange(rerender), sources.main.onChange(rerender)];
		this.clock = setInterval(() => {
			if (sources.state.isBusy() || sources.main.now().busy) {
				this.frame++;
				rerender();
			}
		}, FRAME_MS);
		sources.log.markStale();
	}

	render(width: number): string[] {
		const { state, log, main, branch } = this.sources;
		const { ink, frame } = this;
		log.refresh(branch);
		const height = Math.max(10, this.tui.terminal.rows - FREE_ROWS);
		const compact = height < FULL_HEAD_HEIGHT;
		const inner = width - 2;
		const work = currentWork(log, state);
		const input = { state, main: main.now(), skin: SKIN, ink, width: inner, now: Date.now(), frame, selected: this.selection.id, work };
		const head = [this.title(work, inner), ...SKIN.core(coreScene(input), ink, inner, compact)];
		const foot = work.earlier > 0 ? [ink("dim", `◇ ${plural(work.earlier, "earlier request")} · /ux dag`)] : [];
		const free = height - head.length - 1 - foot.length;
		const detail = nodeDetail(input, Math.floor(free / 2));
		const room = free - detail.length;
		const { blocks, trunk } = flowBoard(input);
		const last = lastPage(blocks, room);
		this.first = this.following ? last : Math.min(this.first, last);
		const chosen = blocks.findIndex((block) => this.selection.id !== undefined && block.ids.includes(this.selection.id));
		if (this.reveal && chosen >= 0) {
			while (this.first < chosen && this.first + shownFrom(blocks, this.first, room).count <= chosen) this.first++;
			this.first = Math.min(this.first, chosen);
		}
		this.reveal = false;
		this.following = this.first === last;
		const { lines, count } = shownFrom(blocks, this.first, room);
		this.board = lines;
		this.boardTop = head.length + 1;
		const rows = Array.from({ length: room }, (_, y) => {
			const line = lines[y];
			return line === undefined ? "" : line.block.paint(line.at, y);
		});
		return [...head, this.stem(trunk, compact, inner, blocks.length - this.first - count), ...rows, ...detail, ...foot].map((line) =>
			lineOn(ink.background, "\x1b[49m", ` ${line}`, width),
		);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.wheelDelta !== undefined) {
			this.first = Math.max(0, this.first + Math.sign(event.wheelDelta));
			this.following = false;
		} else if (event.type === "click") {
			const id = this.board[event.y - this.boardTop]?.block.hit(event.x - 1);
			this.selection.id = id === this.selection.id ? undefined : id;
			// The details take room from the board, which has to keep showing the node they belong to.
			this.following = false;
			this.reveal = true;
		}
		return { handled: true };
	}

	invalidate(): void {}

	dispose(): void {
		for (const stop of this.unsubscribe) stop();
		clearInterval(this.clock);
	}

	private title({ request }: CurrentWork, width: number): string {
		const { ink } = this;
		const at = Number.isFinite(request.at) ? `${ink("dim", clock(request.at))} ` : "";
		const text = request.text === undefined ? ink("muted", "no request yet") : ink("text", request.text);
		return joinEnds(`${ink("accent", "◈")} ${at}${text}`, ink("dim", `${DAG_KEY} close`), width);
	}

	/** Leads the head's line over to the board's, with the number of bands hidden above and below. */
	private stem(trunk: number, compact: boolean, width: number, below: number): string {
		const { ink } = this;
		const from = SKIN.stemColumn(compact);
		const [left, right] = [Math.min(from, trunk), Math.max(from, trunk)];
		const corners = from < trunk ? ["╰", "╮"] : ["╭", "╯"];
		const line = from === trunk ? "│" : `${corners[0]}${"─".repeat(right - left - 1)}${corners[1]}`;
		const hidden = [this.first > 0 ? `▲ ${this.first}` : "", below > 0 ? `▼ ${below}` : ""].filter((part) => part !== "").join("  ");
		return joinEnds(`${" ".repeat(left)}${ink("line", line)}`, ink("dim", hidden), width);
	}
}

/** Index of the first band to show so that the last one still fits whole. */
function lastPage(blocks: readonly BoardBlock[], room: number): number {
	let first = blocks.length;
	for (let used = 0; first > 0; first--) {
		used += blocks[first - 1]?.height ?? 0;
		if (used > room) break;
	}
	return Math.max(0, Math.min(first, blocks.length - 1));
}

/** Whole bands only; one that is taller than the panel alone loses rows above its last one. */
function shownFrom(blocks: readonly BoardBlock[], first: number, room: number): { lines: Line[]; count: number } {
	const lines: Line[] = [];
	let next = first;
	for (; next < blocks.length; next++) {
		const block = blocks[next];
		if (block === undefined || (lines.length > 0 && lines.length + block.height > room)) break;
		const shown = Math.min(block.height, room);
		for (let at = 0; at < shown; at++) lines.push({ block, at: at === shown - 1 ? block.height - 1 : at });
	}
	return { lines, count: next - first };
}
