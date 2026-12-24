import type { ExtensionContext, Theme } from "@code-yeongyu/senpi";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { DagState } from "./dag-state.ts";
import { type CardBlock, type CardRow, coreScene, flowCards } from "./flow-cards.ts";
import type { MainActivity } from "./main-activity.ts";
import { overlayOpen } from "./overlay.ts";
import { lineOn } from "./paint.ts";
import { createInk, type Ink, type PanelSkin, type Role } from "./panel-skin.ts";
import { DAG_KEY } from "./profile.ts";
import type { BranchSource, SessionLog } from "./session-log.ts";
import { jarvis } from "./skins/jarvis.ts";
import type { ViewSelection } from "./view-parts.ts";

const SKIN: PanelSkin = jarvis;
const FRAME_MS = 120;
const SIGNAL_GAP = 7;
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

export function createFlowPanel(state: DagState, log: SessionLog, main: MainActivity): FlowPanel {
	let wanted = false;
	let shown: { readonly tui: TUI; close(): void } | undefined;
	let selection: ViewSelection = { open: new Map() };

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
			selection = { open: new Map() };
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

interface Visible {
	readonly rows: readonly CardRow[];
	/** Block each row belongs to, for clicks. */
	readonly owners: readonly CardBlock[];
	readonly next: number;
}

/**
 * Shows the flow beside the chat without taking the keyboard. The skin's head stays pinned and every node hangs on
 * the line that starts there; the wheel moves node by node and a click unfolds one.
 */
class PanelView implements Component {
	private readonly sources: Sources;
	private readonly selection: ViewSelection;
	private readonly tui: TUI;
	private readonly ink: Ink;
	private readonly unsubscribe: readonly (() => void)[];
	private readonly clock: ReturnType<typeof setInterval>;
	private frame = 0;
	private first = 0;
	private headRows = 0;
	private owners: readonly CardBlock[] = [];
	/** Stays on the newest nodes until the user scrolls up. */
	private following = true;

	constructor(sources: Sources, selection: ViewSelection, tui: TUI, theme: Theme) {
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
		const height = Math.max(8, this.tui.terminal.rows - FREE_ROWS);
		const compact = height < FULL_HEAD_HEIGHT;
		const inner = width - 2;
		const input = { log, state, main: main.now(), skin: SKIN, ink, width: inner - 1, now: Date.now(), frame };
		const head = SKIN.core(coreScene(input), ink, inner, compact);
		this.headRows = head.length + 1;
		const room = height - this.headRows;
		const blocks = flowCards(input, this.selection);
		const last = lastPage(blocks, room);
		this.first = this.following ? last : Math.min(this.first, last);
		this.following = this.first === last;
		const { rows, owners, next } = visibleFrom(blocks, this.first, room);
		this.owners = owners;
		const signalTo = blocks.slice(next).some((block) => block.live) ? room : lastLive(owners);
		const lines = Array.from({ length: room }, (_, at) => {
			const row = rows[at];
			const spine = row?.spine ?? (next < blocks.length ? "│" : " ");
			return ink(at <= signalTo ? signal(at - frame) : "line", spine) + (row?.text ?? "");
		});
		return [...head, this.divider(inner, compact, blocks.length - next), ...lines].map((line) =>
			lineOn(ink.background, "\x1b[49m", ` ${line}`, width),
		);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.wheelDelta !== undefined) {
			this.first = Math.max(0, this.first + Math.sign(event.wheelDelta));
			this.following = false;
		} else if (event.type === "click") {
			const block = this.owners[event.y - this.headRows];
			if (block?.id !== undefined && block.open !== undefined) {
				this.selection.open.set(block.id, !block.open);
				// Nodes grow or shrink below the clicked one, which has to stay under the pointer.
				this.following = false;
			}
		}
		return { handled: true };
	}

	invalidate(): void {}

	dispose(): void {
		for (const stop of this.unsubscribe) stop();
		clearInterval(this.clock);
	}

	private divider(width: number, compact: boolean, below: number): string {
		const { ink } = this;
		const hidden = [this.first > 0 ? `▲ ${this.first}` : "", below > 0 ? `▼ ${below}` : "", `${DAG_KEY} close`];
		const label = ` ${hidden.filter((part) => part !== "").join("  ")} `;
		const stem = SKIN.stemColumn(compact);
		const line = `╭${"─".repeat(Math.max(0, stem - 1))}┴${"─".repeat(Math.max(0, width - stem - 2 - label.length))}─`;
		return ink("line", line.slice(0, width - label.length)) + ink("dim", label);
	}
}

/** Index of the first block to show so that the last one still fits whole. */
function lastPage(blocks: readonly CardBlock[], room: number): number {
	let first = blocks.length;
	for (let used = 0; first > 0; first--) {
		used += blocks[first - 1]?.rows.length ?? 0;
		if (used > room) break;
	}
	return Math.max(0, Math.min(first, blocks.length - 1));
}

/** Whole blocks only; one that is taller than the panel alone loses rows above its bottom border. */
function visibleFrom(blocks: readonly CardBlock[], first: number, room: number): Visible {
	const rows: CardRow[] = [];
	const owners: CardBlock[] = [];
	let next = first;
	for (; next < blocks.length; next++) {
		const block = blocks[next];
		if (block === undefined || (rows.length > 0 && rows.length + block.rows.length > room)) break;
		const fitting = block.rows.length <= room ? block.rows : [...block.rows.slice(0, room - 1), ...block.rows.slice(-1)];
		for (const row of fitting) {
			rows.push(row);
			owners.push(block);
		}
	}
	return { rows, owners, next };
}

/** A bright spot running down the line, with a short tail. */
function signal(distance: number): Role {
	const phase = ((distance % SIGNAL_GAP) + SIGNAL_GAP) % SIGNAL_GAP;
	if (phase === 0) return "glow";
	return phase === SIGNAL_GAP - 1 ? "primary" : "line";
}

function lastLive(owners: readonly CardBlock[]): number {
	return owners.reduce((last, block, at) => (block.live ? at : last), -1);
}
