/** Stands for the assistant itself in `BoardItem.after`. */
export const ROOT = "";

export interface BoardItem {
	readonly id: string;
	/** Neighbours with the same group share a band; items of one group never depend on each other. */
	readonly group: string;
	/** A plate takes a band of its own and reaches over both columns. */
	readonly plate: boolean;
	readonly live: boolean;
	/** Ids of the items it follows, all of them earlier in the list. */
	readonly after: readonly string[];
}

export interface GutterCell {
	readonly glyph: string;
	/** Part of the way to an item that runs now. */
	readonly live: boolean;
}

export interface Band {
	readonly left: string | undefined;
	readonly right: string | undefined;
	readonly plate: string | undefined;
	/** The gutter between the two columns, one list of cells per row of the band. */
	readonly gutter: readonly (readonly GutterCell[])[];
}

export interface BoardLayout {
	readonly gutterWidth: number;
	readonly bands: readonly Band[];
}

/** Rows of a node band: border, input of the left node, input of the right node, outputs, border. */
export const NODE_ROWS = 5;
export const PLATE_ROWS = 3;

const UP = 1;
const RIGHT = 2;
const DOWN = 4;
const LEFT = 8;
const GLYPHS: Readonly<Record<number, string>> = {
	[UP]: "│",
	[DOWN]: "│",
	[UP | DOWN]: "│",
	[RIGHT]: "─",
	[LEFT]: "─",
	[RIGHT | LEFT]: "─",
	[UP | RIGHT]: "╰",
	[UP | LEFT]: "╯",
	[DOWN | RIGHT]: "╭",
	[DOWN | LEFT]: "╮",
	[UP | DOWN | RIGHT]: "├",
	[UP | DOWN | LEFT]: "┤",
	[UP | RIGHT | LEFT]: "┴",
	[DOWN | RIGHT | LEFT]: "┬",
	[UP | DOWN | RIGHT | LEFT]: "┼",
};
const BLANK: GutterCell = { glyph: " ", live: false };

/** Carries the output of every item with the same followers, so one lane can have several sources. */
interface Lane {
	readonly key: string;
	readonly waiting: ReadonlySet<string>;
}

type Lanes = readonly (Lane | undefined)[];

interface Link {
	readonly side: "left" | "right";
	readonly input: boolean;
	readonly lanes: readonly number[];
	readonly live: boolean;
}

interface RowPlan {
	readonly before: Lanes;
	readonly after: Lanes;
	readonly links: readonly Link[];
}

interface BandPlan extends Omit<Band, "gutter"> {
	readonly rows: readonly RowPlan[];
}

/**
 * Items in two columns with their links in the gutter between them. Each lane in the gutter stands for one set of
 * followers, and an item is joined to exactly the lanes that lead to it; a lane that a link only crosses stays an
 * unbroken `│`. So every link can be read off the drawing, also when it skips bands.
 */
export function layoutBoard(items: readonly BoardItem[]): BoardLayout {
	const followers = new Map<string, string[]>();
	for (const item of items) for (const source of item.after) followers.set(source, [...(followers.get(source) ?? []), item.id]);
	const live = new Set(items.filter((item) => item.live).map((item) => item.id));
	const keyOf = (id: string) => followers.get(id)?.join("\n");
	const newLane = (key: string): Lane => ({ key, waiting: new Set(key.split("\n")) });
	const rootKey = keyOf(ROOT);
	let lanes: Lanes = rootKey === undefined ? [] : [newLane(rootKey)];
	const plans: BandPlan[] = [];
	for (const band of pairUp(items)) {
		const [first, second] = band;
		const start = lanes;
		if (first.plate) {
			lanes = without(lanes, [first.id]);
			const key = keyOf(first.id);
			if (key !== undefined) lanes = replaced(lanes, freeLane(lanes, -1), newLane(key));
			plans.push({ left: undefined, right: undefined, plate: first.id, rows: [passing(start), passing([]), passing(lanes)] });
			continue;
		}
		const settled = without(lanes, second === undefined ? [first.id] : [first.id, second.id]);
		const [left, right] = second !== undefined && mustSwap(settled, keyOf(first.id), keyOf(second.id)) ? [second, first] : [first, second];
		const inputOf = (item: BoardItem, side: Link["side"]): Link => ({ side, input: true, lanes: lanesTo(start, item.id), live: item.live });
		const leftIn = inputOf(left, "left");
		const rightIn = right === undefined ? undefined : inputOf(right, "right");
		const together = rightIn !== undefined && rightIn.lanes.join() === leftIn.lanes.join();
		const afterFirst = together ? settled : without(start, [left.id]);
		const outputs: Link[] = [];
		lanes = settled;
		let taken = -1;
		for (const [item, side] of [[left, "left"], [right, "right"]] as const) {
			const key = item === undefined ? undefined : keyOf(item.id);
			if (item === undefined || key === undefined) continue;
			const existing = lanes.findIndex((lane) => lane?.key === key);
			taken = existing >= 0 ? existing : freeLane(lanes, taken);
			if (existing < 0) lanes = replaced(lanes, taken, newLane(key));
			outputs.push({ side, input: false, lanes: [taken], live: key.split("\n").some((id) => live.has(id)) });
		}
		plans.push({
			left: left.id,
			right: right?.id,
			plate: undefined,
			rows: [
				passing(start),
				{ before: start, after: afterFirst, links: together ? [leftIn, rightIn] : [leftIn] },
				{ before: afterFirst, after: settled, links: together || rightIn === undefined ? [] : [rightIn] },
				{ before: settled, after: lanes, links: outputs },
				passing(lanes),
			],
		});
	}
	const count = Math.max(1, ...plans.flatMap((plan) => plan.rows.flatMap((row) => [row.before.length, row.after.length])));
	return {
		gutterWidth: count * 2 + 1,
		bands: plans.map(({ rows, ...band }) => ({ ...band, gutter: rows.map((row) => drawRow(row, count, live)) })),
	};
}

function pairUp(items: readonly BoardItem[]): [BoardItem, BoardItem?][] {
	const bands: [BoardItem, BoardItem?][] = [];
	for (const item of items) {
		const band = bands.at(-1);
		if (band !== undefined && band.length === 1 && !item.plate && !band[0].plate && band[0].group === item.group) band.push(item);
		else bands.push([item]);
	}
	return bands;
}

const passing = (lanes: Lanes): RowPlan => ({ before: lanes, after: lanes, links: [] });

const lanesTo = (lanes: Lanes, id: string): number[] => lanes.flatMap((lane, index) => (lane?.waiting.has(id) ? [index] : []));

function without(lanes: Lanes, ids: readonly string[]): Lanes {
	return lanes.map((lane) => {
		if (lane === undefined || !ids.some((id) => lane.waiting.has(id))) return lane;
		const waiting = new Set([...lane.waiting].filter((id) => !ids.includes(id)));
		return waiting.size === 0 ? undefined : { key: lane.key, waiting };
	});
}

function replaced(lanes: Lanes, index: number, lane: Lane): Lanes {
	return Array.from({ length: Math.max(lanes.length, index + 1) }, (_, at) => (at === index ? lane : lanes[at]));
}

function freeLane(lanes: Lanes, above: number): number {
	const free = lanes.findIndex((lane, index) => index > above && lane === undefined);
	return free >= 0 ? free : Math.max(lanes.length, above + 1);
}

/** Both outputs leave on one row, so the left item's lane has to lie left of the right item's. */
function mustSwap(lanes: Lanes, left: string | undefined, right: string | undefined): boolean {
	if (left === undefined || right === undefined || left === right) return false;
	const leftLane = lanes.findIndex((lane) => lane?.key === left);
	const rightLane = lanes.findIndex((lane) => lane?.key === right);
	if (rightLane < 0) return false;
	return leftLane < 0 ? freeLane(lanes, -1) > rightLane : leftLane > rightLane;
}

function drawRow({ before, after, links }: RowPlan, count: number, live: ReadonlySet<string>): GutterCell[] {
	const leadsToLive = (lane: Lane | undefined) => lane !== undefined && [...lane.waiting].some((id) => live.has(id));
	const width = count * 2 + 1;
	return Array.from({ length: width }, (_, column) => {
		const lane = (column - 1) / 2;
		const onLane = Number.isInteger(lane);
		const above = onLane ? before[lane] : undefined;
		const below = onLane ? after[lane] : undefined;
		let bits = (above === undefined ? 0 : UP) | (below === undefined ? 0 : DOWN);
		let lit = leadsToLive(above) || leadsToLive(below);
		for (const link of links) {
			if (link.lanes.length === 0) continue;
			const fromLeft = link.side === "left";
			const end = (fromLeft ? Math.max(...link.lanes) : Math.min(...link.lanes)) * 2 + 1;
			if (fromLeft ? column > end : column < end) continue;
			if (link.input && column === (fromLeft ? 0 : width - 1)) return { glyph: fromLeft ? "◂" : "▸", live: link.live };
			const joins = onLane && link.lanes.includes(lane);
			if (!joins && bits & (UP | DOWN)) continue;
			bits |= column === end ? (fromLeft ? LEFT : RIGHT) : LEFT | RIGHT;
			lit = joins ? lit || link.live : link.live;
		}
		return bits === 0 ? BLANK : { glyph: GLYPHS[bits] ?? " ", live: lit };
	});
}
