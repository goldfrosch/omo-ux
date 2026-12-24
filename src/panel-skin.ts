import type { Theme } from "@code-yeongyu/senpi";

export type Role = "glow" | "primary" | "line" | "text" | "muted" | "dim" | "accent" | "success" | "warning" | "error";

/** Top left, top right, bottom left, bottom right, horizontal, vertical, joined on the left, joined on the right. */
export type Border = readonly [string, string, string, string, string, string, string, string];

export interface Ink {
	(role: Role, text: string): string;
	bold(role: Role, text: string): string;
	/** Opening sequence of the panel's own background. */
	readonly background: string;
}

export interface CoreScene {
	/** Counts up while something runs and stands still otherwise. */
	readonly frame: number;
	readonly busy: boolean;
	readonly doing: string | undefined;
	readonly elapsed: string | undefined;
	/** Subagents and workflow nodes of the newest request. */
	readonly running: number;
	readonly done: number;
	readonly failed: number;
	readonly total: number;
}

/** Everything that makes one look of the flow panel. A new look is one more object of this shape. */
export interface PanelSkin {
	readonly name: string;
	readonly background: string;
	readonly colors: Readonly<Record<Role, string>>;
	readonly borders: { readonly calm: Border; readonly live: Border; readonly waiting: Border };
	/** The pinned head, any number of rows of at most `width` columns; `compact` asks for as few as possible. */
	core(scene: CoreScene, ink: Ink, width: number, compact: boolean): string[];
	/** Column of the head's last row that the line to the nodes starts from. */
	stemColumn(compact: boolean): number;
}

export function createInk(skin: PanelSkin, theme: Theme): Ink {
	const truecolor = theme.getColorMode() === "truecolor";
	const color = (layer: 38 | 48, hex: string) => {
		const channels = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
		if (truecolor) return `\x1b[${layer};2;${channels.join(";")}m`;
		const [red = 0, green = 0, blue = 0] = channels.map((channel) => Math.round((channel / 255) * 5));
		return `\x1b[${layer};5;${16 + 36 * red + 6 * green + blue}m`;
	};
	const paint = (role: Role, text: string) => (text === "" ? "" : `${color(38, skin.colors[role])}${text}\x1b[39m`);
	return Object.assign(paint, {
		bold: (role: Role, text: string) => `\x1b[1m${paint(role, text)}\x1b[22m`,
		background: color(48, skin.background),
	});
}
