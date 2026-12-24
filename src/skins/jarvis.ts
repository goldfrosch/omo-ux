import type { CoreScene, Ink, PanelSkin, Role } from "../panel-skin.ts";
import { fit, joinEnds } from "../ui.ts";

const CORE_COLUMNS = 12;
const CORE_ROWS = 6;
const TAU = Math.PI * 2;
/** Bits of a braille cell by dot row and column. */
const DOTS = [
	[0x01, 0x08],
	[0x02, 0x10],
	[0x04, 0x20],
	[0x40, 0x80],
] as const;

interface Mood {
	readonly word: string;
	readonly role: Role;
	readonly says: string;
}

/** An arc reactor that turns while anything runs, beside what the assistant is coordinating. */
export const jarvis: PanelSkin = {
	name: "jarvis",
	background: "#040a12",
	colors: {
		glow: "#d4f8ff",
		primary: "#35d0ff",
		line: "#1f7391",
		text: "#d6eef6",
		muted: "#86b4c4",
		dim: "#5a8a9c",
		accent: "#ffb648",
		success: "#3fe0b0",
		warning: "#ffd166",
		error: "#ff6b6b",
	},
	borders: {
		calm: ["╭", "╮", "╰", "╯", "─", "│", "┤", "┬"],
		live: ["┏", "┓", "┗", "┛", "━", "┃", "┫", "┳"],
		waiting: ["╭", "╮", "╰", "╯", "╌", "┆", "┤", "┬"],
	},
	stemColumn: (compact) => (compact ? 1 : CORE_COLUMNS / 2),
	core(scene, ink, width, compact) {
		const mood = moodOf(scene);
		const name = ink.bold("primary", "J.A.R.V.I.S");
		const word = ink.bold(mood.role, mood.word);
		if (compact) {
			const eye = ink(scene.frame % 8 < 4 || !scene.busy ? "glow" : "primary", "◉");
			return [joinEnds(` ${eye} ${name}  ${word}`, tally(scene, ink), width)];
		}
		const side = [
			name,
			word,
			ink("text", mood.says),
			scene.doing === undefined ? "" : ink("muted", scene.doing),
			scene.total === 0 ? "" : progress(scene, ink, Math.min(16, width - CORE_COLUMNS - 12)),
			scene.elapsed === undefined ? "" : ink("dim", scene.elapsed),
		];
		const room = Math.max(0, width - CORE_COLUMNS - 2);
		return reactor(scene, mood, ink).map((row, index) => `${row}  ${fit(side[index] ?? "", room)}`);
	},
};

function moodOf({ busy, doing, running, done, failed, total }: CoreScene): Mood {
	const agents = `${running} ${running === 1 ? "agent" : "agents"}`;
	if (running > 0 && busy) return { word: "ORCHESTRATING", role: "accent", says: `Coordinating ${agents}.` };
	if (running > 0) return { word: "AWAITING REPORTS", role: "accent", says: `${agents} in the field.` };
	if (busy && doing !== undefined) return { word: "WORKING", role: "primary", says: "Handling this one myself." };
	if (busy) return { word: "THINKING", role: "primary", says: "Considering the next step." };
	if (failed > 0) return { word: "ATTENTION", role: "error", says: `${failed} of ${total} did not make it.` };
	if (total > 0 && done === total) return { word: "COMPLETE", role: "success", says: "All reports are in." };
	return { word: "STANDBY", role: "muted", says: "At your service." };
}

function tally({ done, total }: CoreScene, ink: Ink): string {
	return total === 0 ? "" : ink("success", `${done}/${total} `);
}

function progress({ done, failed, running, total }: CoreScene, ink: Ink, length: number): string {
	const cells = (count: number) => Math.round((count / total) * length);
	const good = cells(done);
	const bad = Math.min(length - good, cells(failed));
	const live = Math.min(length - good - bad, cells(running));
	const rest = length - good - bad - live;
	const bar = `${ink("success", "▰".repeat(good))}${ink("error", "▰".repeat(bad))}${ink("accent", "▰".repeat(live))}${ink("line", "▱".repeat(rest))}`;
	return `${bar} ${ink("text", `${done}/${total}`)}`;
}

/** Rings drawn on a grid of braille dots; each cell takes the colour of the ring most of its dots belong to. */
function reactor(scene: CoreScene, mood: Mood, ink: Ink): string[] {
	const middleX = CORE_COLUMNS - 0.5;
	const middleY = CORE_ROWS * 2 - 0.5;
	const turn = scene.frame / 40;
	const heart = 2.6 + (scene.busy || scene.running > 0 ? Math.sin(scene.frame / 3) * 0.7 : 0);
	const rows: string[] = [];
	for (let row = 0; row < CORE_ROWS; row++) {
		let line = "";
		for (let column = 0; column < CORE_COLUMNS; column++) {
			let bits = 0;
			let reach = 0;
			let lit = 0;
			DOTS.forEach((pair, dotY) => {
				pair.forEach((bit, dotX) => {
					const x = column * 2 + dotX - middleX;
					const y = row * 4 + dotY - middleY;
					const radius = Math.hypot(x, y);
					if (!isLit(radius, Math.atan2(y, x) / TAU, turn, heart)) return;
					bits |= bit;
					reach += radius;
					lit++;
				});
			});
			line += lit === 0 ? " " : ink(ringRole(reach / lit, mood), String.fromCharCode(0x2800 + bits));
		}
		rows.push(line);
	}
	return rows;
}

function isLit(radius: number, angle: number, turn: number, heart: number): boolean {
	if (radius <= heart) return true;
	if (Math.abs(radius - 5.4) < 0.55) return true;
	if (Math.abs(radius - 8.2) < 0.6) return fraction((angle - turn * 1.5) * 10) < 0.5;
	return Math.abs(radius - 11) < 0.65 && fraction((angle + turn) * 3) < 0.8;
}

function ringRole(radius: number, mood: Mood): Role {
	if (radius < 4) return "glow";
	if (radius < 6.8) return "primary";
	return radius < 9.6 ? "line" : mood.role;
}

const fraction = (value: number): number => value - Math.floor(value);
