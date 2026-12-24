import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@code-yeongyu/senpi";
import { getKeybindings, type TUI } from "@earendil-works/pi-tui";
import { createAskTools } from "../src/ask-tool.ts";
import { createCommandSource } from "../src/commands.ts";
import { CHILD_EVENT_CHANNEL, DagState, RPC_EVENT_CHANNEL } from "../src/dag-state.ts";
import { createDagView, installDagStatus } from "../src/dag-view.ts";
import { paletteBlockers, showDoctor } from "../src/doctor.ts";
import { installCtrlCExit } from "../src/exit.ts";
import { FeatureLog } from "../src/features.ts";
import { createFlowPanel } from "../src/flow-panel.ts";
import { createFooter } from "../src/footer.ts";
import { MainActivity } from "../src/main-activity.ts";
import { prewrapMarkdown } from "../src/markdown-wrap.ts";
import { createMouseKeeper, mouseCaptureWanted } from "../src/mouse.ts";
import { openPalette } from "../src/palette.ts";
import { DAG_KEY, PALETTE_KEY } from "../src/profile.ts";
import { registerQuestionFlow, type Viewport } from "../src/questions.ts";
import { installReaderKey, readLatest } from "../src/reader.ts";
import { registerReadingRules } from "../src/rules.ts";
import { SessionLog } from "../src/session-log.ts";
import { registerUsageGuard, type UsageGuard } from "../src/usage-guard/guard.ts";

/**
 * omo-ux entry. Only public extension API is used: omo itself is never patched, so an omo update
 * can at worst disable a single feature, which `/ux` then reports.
 */
export default function omoUx(pi: ExtensionAPI): void {
	const features = new FeatureLog();
	const commands = createCommandSource(pi);
	const mouse = createMouseKeeper();
	// getKeybindings() is the host's live manager (set at startup, updated by /reload).
	const footer = createFooter(
		pi,
		() => (paletteBlockers(getKeybindings()).length === 0 ? `${PALETTE_KEY} commands` : undefined),
		mouse,
	);
	const askTools = createAskTools(pi);
	const questions = registerQuestionFlow(pi, () => viewportOf(footer.tui()), askTools.owns);
	const dag = new DagState();
	const sessionLog = new SessionLog();
	const mainActivity = new MainActivity();
	const dagView = createDagView(dag, sessionLog, mainActivity);
	const flowPanel = createFlowPanel(dag, sessionLog, mainActivity);
	let stopCtrlC: (() => void) | undefined;
	let stopReaderKey: (() => void) | undefined;
	let stopDagStatus: (() => void) | undefined;
	let usageGuard: UsageGuard | undefined;

	// Load-time features have no UI to warn in yet; FeatureLog keeps the failure and `/ux` shows it.
	const keptForDoctor = () => undefined;
	features.run(
		"korean word wrap",
		() =>
			pi.registerMarkdownTransformer((markdown, { availableWidth }) => {
				const covered = flowPanel.coveredColumns();
				return prewrapMarkdown(markdown, availableWidth - covered, covered > 0);
			}),
		keptForDoctor,
	);
	features.run("reading rules", () => registerReadingRules(pi), keptForDoctor);
	features.run(
		"usage guard",
		() => {
			usageGuard = registerUsageGuard(pi);
		},
		keptForDoctor,
	);
	// Subscribed at load, before any session starts, so a session's first run and task snapshots are kept.
	features.run(
		"dag events",
		() => {
			pi.events.on(RPC_EVENT_CHANNEL, (event) => dag.receive(event));
			pi.events.on(CHILD_EVENT_CHANNEL, (payload) => dag.receiveForwarded(payload));
		},
		keptForDoctor,
	);
	features.run(
		"session activity",
		() => {
			pi.on("agent_start", () => {
				mainActivity.setBusy(true);
				sessionLog.markStale();
			});
			pi.on("agent_end", () => mainActivity.setBusy(false));
			pi.on("tool_execution_start", (event) => {
				mainActivity.toolStarted(event);
				sessionLog.markStale();
			});
			pi.on("tool_execution_end", (event) => {
				mainActivity.toolEnded(event);
				// The todo tool writes its list as a session entry while it runs.
				if (event.toolName === "todo") sessionLog.markStale();
			});
			pi.on("turn_end", () => sessionLog.markStale());
			pi.on("session_tree", () => sessionLog.reset());
		},
		keptForDoctor,
	);

	pi.registerShortcut(PALETTE_KEY, {
		description: "Command palette: commands and shortcuts (omo-ux)",
		handler: (ctx) => openPalette(ctx, commands),
	});

	pi.registerShortcut(DAG_KEY, {
		description: "Flow panel beside the chat: what the main session, its subagents and workflows do (omo-ux)",
		handler: async (ctx) => {
			if (flowPanel.fits(viewportOf(footer.tui()).columns)) flowPanel.toggle(ctx);
			else await dagView.open(ctx);
		},
	});

	pi.registerCommand("ux", {
		description: "omo-ux: `/ux` checks the setup, `/ux palette` opens the palette, `/ux read` re-reads the last reply, `/ux dag` shows the agent flow full screen, `/ux guard` sets where each GPT account stops",
		getArgumentCompletions: (prefix) =>
			["palette", "read", "dag", "guard", "doctor"].filter((name) => name.startsWith(prefix)).map((name) => ({ value: name, label: name })),
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("omo-ux: /ux needs the interactive TUI", "warning");
				return;
			}
			if (args.trim() === "palette") {
				await openPalette(ctx, commands);
				return;
			}
			if (args.trim() === "read") {
				await readLatest(ctx, questions.pending());
				return;
			}
			if (args.trim() === "dag") {
				await dagView.open(ctx);
				return;
			}
			if (args.trim() === "guard") {
				if (usageGuard) await usageGuard.edit(ctx);
				else ctx.ui.notify("omo-ux: usage guard is not running; /ux shows why", "warning");
				return;
			}
			const list = await commands.list();
			await showDoctor(ctx, features, list.live, usageGuard?.status() ?? [], setupHint());
		},
	});

	pi.on("session_start", (_event, ctx) => {
		const tui = ctx.hasUI && ctx.mode === "tui";
		const report = (name: string) => (message: string) => {
			if (tui) ctx.ui.notify(`omo-ux: ${name} disabled (${message})`, "warning");
		};
		// The question tool stands in for senpi's in every mode; outside the TUI it uses the host's question UI or reports no user.
		features.run(
			"decision screen",
			() => {
				if (!askTools.install(ctx)) throw new Error(`senpi's question window is in use; run ${setupHint()} and restart omo`);
			},
			report("decision screen"),
		);
		const guard = usageGuard;
		// Accounts are guarded in every mode, so a broken config is reported outside the TUI too.
		if (guard) {
			features.run("usage guard", () => guard.load(ctx), (message) => {
				if (ctx.hasUI) ctx.ui.notify(`omo-ux: usage guard disabled (${message})`, "warning");
				else console.error(`omo-ux: usage guard disabled (${message})`);
			});
		}
		dag.setSession(ctx.sessionManager.getSessionId());
		sessionLog.reset();
		mainActivity.setBusy(false);
		dagView.reset();
		if (!tui) return;
		// The host drops footer, autocomplete wrappers and input listeners on every rebind, so all are re-applied here.
		features.run("footer", () => footer.install(ctx), report("footer"));
		features.run("command list", () => commands.attach(ctx), report("command list"));
		features.run(
			"ctrl+c exit",
			() => {
				stopCtrlC?.();
				stopCtrlC = installCtrlCExit(ctx, footer.tui);
			},
			report("ctrl+c exit"),
		);
		features.run(
			"reader key",
			() => {
				stopReaderKey?.();
				stopReaderKey = installReaderKey(ctx, questions.pending);
			},
			report("reader key"),
		);
		features.run(
			"dag status",
			() => {
				stopDagStatus?.();
				stopDagStatus = installDagStatus(ctx, dag);
			},
			report("dag status"),
		);
		features.run("flow panel", () => flowPanel.restore(ctx), report("flow panel"));
		features.run("fullscreen mouse", () => mouse.setWanted(mouseCaptureWanted(ctx.agentDir)), report("fullscreen mouse"));
	});

	pi.on("session_shutdown", () => {
		flowPanel.suspend();
		stopCtrlC?.();
		stopCtrlC = undefined;
		stopReaderKey?.();
		stopReaderKey = undefined;
		stopDagStatus?.();
		stopDagStatus = undefined;
	});
}

function viewportOf(tui: TUI | undefined): Viewport {
	return {
		columns: tui?.terminal.columns ?? process.stdout.columns ?? 80,
		rows: tui?.terminal.rows ?? process.stdout.rows ?? 24,
	};
}

function setupHint(): string {
	const here = fileURLToPath(import.meta.url);
	return `bun "${join(dirname(here), "..", "scripts", "setup.ts")}"`;
}
