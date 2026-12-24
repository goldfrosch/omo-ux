import type { ExtensionContext, Theme, ThemeBg } from "@code-yeongyu/senpi";
import { type Component, matchesKey, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { DagState, DagSummary } from "./dag-state.ts";
import { BASE_BG } from "./decision-layout.ts";
import type { Sources } from "./flow-panel.ts";
import { requestRowOf, runRow, taskRow } from "./flow-model.ts";
import { flowBody } from "./flow-view.ts";
import type { MainActivity } from "./main-activity.ts";
import { holdOverlay } from "./overlay.ts";
import { solidLine } from "./paint.ts";
import { DAG_KEY } from "./profile.ts";
import type { SessionLog } from "./session-log.ts";
import { sessionBody } from "./session-view.ts";
import { joinEnds } from "./ui.ts";
import type { Body, ViewSelection } from "./view-parts.ts";

const BAR_BG: ThemeBg = "userMessageBg";
const STATUS_KEY = "dag";

type Kind = "flow" | "plan";

interface Selection {
	view: Kind;
	readonly flow: ViewSelection;
	readonly plan: ViewSelection;
}

export interface DagView {
	open(ctx: ExtensionContext): Promise<void>;
	reset(): void;
}

export function createDagView(state: DagState, log: SessionLog, main: MainActivity): DagView {
	const fresh = (): Selection => ({ view: "flow", flow: { open: new Map() }, plan: { open: new Map() } });
	let selection = fresh();
	return {
		open: (ctx) =>
			holdOverlay(() =>
				ctx.ui.custom<void>(
					(tui, theme, _keybindings, done) =>
						new DagScreen({ state, log, main, branch: ctx.sessionManager }, selection, { tui, theme, done }),
					{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } },
				),
			),
		reset() {
			selection = fresh();
		},
	};
}

/** Keeps a one-line summary in the footer while runs or tasks are unfinished. Returns the unsubscribe. */
export function installDagStatus(ctx: ExtensionContext, state: DagState): () => void {
	let shown = statusText(state.summary(), ctx.ui.theme);
	ctx.ui.setStatus(STATUS_KEY, shown);
	return state.onChange(() => {
		const text = statusText(state.summary(), ctx.ui.theme);
		if (text === shown) return;
		shown = text;
		ctx.ui.setStatus(STATUS_KEY, text);
	});
}

function statusText(summary: DagSummary, theme: Theme): string | undefined {
	const parts: string[] = [];
	if (summary.activeRuns > 0) {
		parts.push(
			`${theme.fg("muted", "dag")} ${theme.fg("accent", `●${summary.runningNodes}`)} ${theme.fg("success", `✓${summary.doneNodes}/${summary.totalNodes}`)}`,
		);
	}
	if (summary.activeTasks > 0) parts.push(`${theme.fg("muted", "tasks")} ${theme.fg("accent", `●${summary.activeTasks}`)}`);
	return parts.length === 0 ? undefined : `${theme.fg("dim", DAG_KEY)} ${parts.join(" ")}`;
}

interface ScreenDeps {
	readonly tui: TUI;
	readonly theme: Theme;
	readonly done: () => void;
}

class DagScreen implements Component {
	private readonly sources: Sources;
	private readonly selection: Selection;
	private readonly deps: ScreenDeps;
	private readonly unsubscribe: readonly (() => void)[];
	private readonly clock: ReturnType<typeof setInterval>;
	private body: Body | undefined;
	private offset = 0;
	private viewport = 1;
	private reveal = true;

	constructor(sources: Sources, selection: Selection, deps: ScreenDeps) {
		this.sources = sources;
		this.selection = selection;
		this.deps = deps;
		const rerender = () => deps.tui.requestRender();
		this.unsubscribe = [sources.state.onChange(rerender), sources.log.onChange(rerender), sources.main.onChange(rerender)];
		// Snapshots arrive only on changes, but elapsed times have to keep counting in between.
		this.clock = setInterval(() => {
			if (sources.state.isBusy() || sources.main.now().busy) rerender();
		}, 1000);
		sources.log.markStale();
	}

	handleInput(data: string): void {
		if (data === "q" || matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || matchesKey(data, DAG_KEY)) this.close();
		else if (matchesKey(data, "tab")) this.setView(this.selection.view === "flow" ? "plan" : "flow");
		else if (matchesKey(data, "enter")) this.openSelected();
		else if (matchesKey(data, "up") || data === "k") this.moveItem(-1);
		else if (matchesKey(data, "down") || data === "j") this.moveItem(1);
		else {
			const step = this.scrollStep(data);
			if (step !== undefined) this.scrollBy(step);
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel" || event.wheelDelta === undefined) return undefined;
		this.scrollBy(event.wheelDelta);
		return { handled: true };
	}

	render(width: number): string[] {
		const { theme, tui } = this.deps;
		const { state, log, main, branch } = this.sources;
		log.refresh(branch);
		const input = { log, state, main: main.now(), theme, width: Math.max(20, width - 2), now: Date.now() };
		const body = this.selection.view === "flow" ? flowBody(input, this.selection.flow) : sessionBody(input, this.selection.plan);
		this.body = body;
		this.viewport = Math.max(3, tui.terminal.rows - 2);
		if (this.reveal && log.isReady()) this.revealSelection(body);
		this.offset = Math.min(Math.max(0, body.rows.length - this.viewport), this.offset);
		const position = theme.fg("dim", `${this.position(body.rows.length)} `);
		const screen = [solidLine(theme, BAR_BG, joinEnds(this.title(), position, width), width)];
		for (let line = 0; line < this.viewport; line++) {
			const row = body.rows[this.offset + line];
			screen.push(solidLine(theme, row?.background ?? BASE_BG, ` ${row?.text ?? ""}`, width));
		}
		screen.push(solidLine(theme, BAR_BG, theme.fg("dim", ` ${this.hints()}`), width));
		return screen;
	}

	invalidate(): void {}

	dispose(): void {
		for (const stop of this.unsubscribe) stop();
		clearInterval(this.clock);
	}

	private close(): void {
		this.dispose();
		this.deps.done();
	}

	private title(): string {
		const { theme } = this.deps;
		const tab = (view: Kind, label: string) =>
			this.selection.view === view ? theme.fg("accent", theme.bold(label)) : theme.fg("muted", label);
		return ` ${tab("flow", "Flow")}  ${tab("plan", "Plan")}`;
	}

	private hints(): string {
		const other = this.selection.view === "flow" ? "tab plan" : "tab flow";
		return ["↑↓ select", "enter open", other, "pgup/pgdn scroll", `${DAG_KEY}/esc close`].join(" · ");
	}

	private position(total: number): string {
		if (total <= this.viewport) return "";
		return `${this.offset + 1}-${Math.min(total, this.offset + this.viewport)} / ${total}`;
	}

	private current(): ViewSelection {
		return this.selection[this.selection.view];
	}

	private moveItem(delta: number): void {
		const selectable = this.body?.selectable ?? [];
		const selection = this.current();
		const index = selection.selected === undefined ? -1 : selectable.indexOf(selection.selected);
		const next = selectable[Math.min(selectable.length - 1, Math.max(0, index + delta))];
		if (next === undefined) return;
		selection.selected = next;
		this.reveal = true;
		this.deps.tui.requestRender();
	}

	private setView(view: Kind): void {
		this.selection.view = view;
		this.offset = 0;
		this.reveal = true;
		this.deps.tui.requestRender();
	}

	/** Folds the selected row; a subagent or workflow in the plan opens at its place in the flow instead. */
	private openSelected(): void {
		const selection = this.current();
		const id = selection.selected;
		if (id === undefined) return;
		const open = this.body?.folds.get(id);
		if (open !== undefined) {
			selection.open.set(id, !open);
			this.reveal = true;
			this.deps.tui.requestRender();
		} else if (this.selection.view === "plan" && (id.startsWith(taskRow("")) || id.startsWith(runRow("")))) {
			const request = requestRowOf(this.sources.log, this.sources.state, id);
			if (request !== undefined) this.selection.flow.open.set(request, true);
			this.selection.flow.open.set(id, true);
			this.selection.flow.selected = id;
			this.setView("flow");
		}
	}

	private revealSelection(body: Body): void {
		this.reveal = false;
		const selected = this.current().selected;
		const span = selected === undefined ? undefined : body.spans.get(selected);
		if (span === undefined) return;
		const [start, end] = span;
		if (start < this.offset) this.offset = start;
		else if (end > this.offset + this.viewport) this.offset = Math.min(start, end - this.viewport);
	}

	private scrollStep(data: string): number | undefined {
		const page = Math.max(1, this.viewport - 1);
		if (matchesKey(data, "pageUp") || data === "b") return -page;
		if (matchesKey(data, "pageDown") || matchesKey(data, "space") || data === "f") return page;
		if (matchesKey(data, "home") || data === "g") return Number.NEGATIVE_INFINITY;
		if (matchesKey(data, "end") || data === "G") return Number.POSITIVE_INFINITY;
		return undefined;
	}

	private scrollBy(step: number): void {
		this.offset = Math.max(0, this.offset + step);
		this.deps.tui.requestRender();
	}
}
