import { cleanText, isRecord } from "./dag-state.ts";

/** Argument keys that say what a call does, best first: codemode's eval takes a `summary`, task a `task_summary`. */
const HINT_KEYS = ["summary", "task_summary", "description", "command", "path", "file_path", "pattern", "query", "url"];

export interface ToolRun {
	readonly name: string;
	readonly hint: string | undefined;
	readonly startedAt: number;
}

export interface MainNow {
	readonly busy: boolean;
	/** The newest call the main session made itself that is still running. */
	readonly tool: ToolRun | undefined;
}

interface ToolEvent {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly args?: unknown;
	readonly parentToolCallId?: string;
}

export class MainActivity {
	private busy = false;
	private readonly direct = new Map<string, ToolRun>();
	private readonly listeners = new Set<() => void>();

	setBusy(busy: boolean): void {
		this.busy = busy;
		if (!busy) this.direct.clear();
		this.notify();
	}

	/** A call a script (eval) makes for the main session carries `parentToolCallId`; only the script itself counts. */
	toolStarted(event: ToolEvent): void {
		if (event.parentToolCallId !== undefined) return;
		this.direct.set(event.toolCallId, { name: event.toolName, hint: callHint(event.args), startedAt: Date.now() });
		this.notify();
	}

	toolEnded(event: ToolEvent): void {
		if (this.direct.delete(event.toolCallId)) this.notify();
	}

	now(): MainNow {
		return { busy: this.busy, tool: [...this.direct.values()].at(-1) };
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}
}

export function callHint(args: unknown): string | undefined {
	if (!isRecord(args)) return undefined;
	for (const key of HINT_KEYS) {
		const hint = cleanText(args[key]);
		if (hint !== undefined) return key.endsWith("path") ? hint.split(/[\\/]/).slice(-2).join("/") : hint;
	}
	return Array.isArray(args.tasks) ? `${args.tasks.length} tasks` : undefined;
}
