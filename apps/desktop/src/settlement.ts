// Settlement generator (pure part): plots along the roads near a point, with a shared fence between two plots, and the use of each plot
// (home, town house, shop, church, farm, industrial hall, orchard). The content of one plot is in plot.ts, the models of a region are in
// settlestyles.ts, and the prop scenes are in settlescenes.ts. Local meters (x east, y north), yaw in degrees clockwise from north. The
// same seed gives the same result, and each part of a plot has its own random numbers: a change of the props does not move the houses.
// The plots come first: a plot is a quad between two lines that go from the road into the land. Two plots that follow each other have
// the same line between them, also along a curve. The roads come from the shapes (lines with a RoadsLib ID); each road ID has a tier
// (main, side, track), and the settings choose the tiers that get plots. The settlement goes up to a radius, or it stays in a boundary (see
// boundary.ts).
import { Boundary, EDGE, triangles } from "./boundary";
import { grow, lineLength, nearest, overlap, pointAt, type Placement, type Road } from "./buildings";
import { clash, entrance, households, onGrid, outline, type Drawn } from "./drawn";
import { cornerPiece, fenceRun, onePole, PAST, TEE, whole } from "./fences";
import { boxOf, Grid } from "./footprints";
import { buildPlot, gateWidth, inward, panel, thick, type Item, type PlotPlan, type Spec } from "./plot";
import { across, band, byWeight, choose, has, inset, stand } from "./plotframe";
import { FACE, JOBS, type Use } from "./settlescenes";
import type { Kit, Pick, Style, WallKit } from "./settlestyles";
import { random } from "./shapes";
import { merge } from "./toolstate";
import { alleys, between, BLUNT, bump, fields, leaning, stepped } from "./village";
import { merged, onSide, type Join } from "./walled";

export type Tier = "main" | "side" | "track" | "none";
export type Kind = "village" | "town" | "farms" | "industrial";

export interface SettleSettings {
	kind: Kind;
	// The style (see STYLES in settlestyles.ts).
	style: string;
	// Where the buildings go: along the roads near the point, or in the footprint polygons of a shape group (see footprints.ts).
	source: "roads" | "footprints";
	// Footprints: the shape group (all its polygons), the largest size error (0 to 1), division of long footprints, and a random model
	// of the list for a footprint without a model in the tolerance.
	footGroup: string;
	footTol: number;
	footSplit: boolean;
	footFallback: boolean;
	// Footprints: a weighted random model of the list for each footprint (the size is not compared).
	footByWeight: boolean;
	// Footprints: turn the Y- side of each building to the nearest road, a random turn (degrees, plus or minus), and the smallest
	// distance between two buildings (meters, 0: no overlap only).
	footRoad: boolean;
	footTurn: number;
	footGap: number;
	// The settlement goes up to the radius around the point, or it stays in a shape (SettleSaved.shape).
	area: "radius" | "shape";
	radius: number;
	// The shape group whose polygons are drawn compounds ("": none), for the styles with walled compounds. The number of buildings in them
	// (1: usual).
	compounds: string;
	compoundFill: number;
	seed: number;
	// 0 to 1: the part of the road sides with a plot, the wealth of the households, and the condition of the yards and the fences.
	density: number;
	// The distance from the road edge to the front side of a plot (meters: smallest, largest). -1: the usual distance of the style.
	setbackMin: number;
	setbackMax: number;
	wealth: number;
	condition: number;
	// The tiers that get plots, and plots on the two sides of each road.
	tiers: Tier[];
	both: boolean;
	// A connector road from the point to the nearest road, and side roads. Their road type is this ID (-1: the narrowest road type).
	connect: boolean;
	lanes: boolean;
	connectId: number;
	// The size of the plots (1: usual), the part of the homes with a fence, and the number of props and plants (1: usual, 0: none).
	plotSize: number;
	fences: number;
	props: number;
	plants: number;
	// Decals on the drives and the paths, and street lamps.
	decals: boolean;
	lamps: boolean;
	// The largest random turn of a house that is not parallel to the road (degrees), and the steepest ground under a building (degrees).
	turn: number;
	maxSlope: number;
	// The fence pieces stand straight up (pitch and roll 0). Off: they turn to the slope.
	fenceUpright: boolean;
	// Terrain: flatten each plot with its buildings, or only the ground under each building (footprint plus the margin), with the feather.
	// The ground on the roads that are there can stay. Cut and fill on the new roads.
	flatten: boolean;
	flattenLots: boolean;
	keepRoads: boolean;
	margin: number;
	feather: number;
	// Mask: paint the yards, the worn ground (drives, paths, in front of the sheds), and the new roads. Palette indices (-1: no paint,
	// -2: the layer with a fitting name, see autoLayer).
	paint: boolean;
	yardColor: number;
	wornColor: number;
	roadColor: number;
	// The mask layer of the fields and the gardens of a walled village.
	fieldColor: number;
	// Delete the objects that are there within this distance of each new object (meters; a negative value keeps them).
	clear: number;
}

export const DEFAULT_SETTLE: SettleSettings = {
	kind: "village",
	style: "livonia",
	source: "roads",
	footGroup: "buildings",
	footTol: 0.35,
	footSplit: true,
	footFallback: true,
	footByWeight: false,
	footRoad: false,
	footTurn: 0,
	footGap: 0,
	area: "radius",
	radius: 150,
	compounds: "",
	compoundFill: 1,
	seed: 1,
	density: 0.7,
	setbackMin: -1,
	setbackMax: -1,
	wealth: 0.5,
	condition: 0.6,
	tiers: ["main", "side", "track"],
	both: true,
	connect: false,
	lanes: false,
	connectId: -1,
	plotSize: 1,
	fences: 0.9,
	props: 1,
	plants: 1,
	decals: true,
	lamps: true,
	turn: 8,
	maxSlope: 15,
	fenceUpright: true,
	flatten: true,
	flattenLots: true,
	keepRoads: true,
	margin: 2,
	feather: 20,
	paint: true,
	yardColor: -2,
	wornColor: -2,
	roadColor: -2,
	fieldColor: -2,
	clear: 1,
};

// The radius and the density of a type.
export const KIND_PRESETS: Record<Kind, Partial<SettleSettings>> = {
	village: { radius: 150, density: 0.7 },
	town: { radius: 250, density: 0.9 },
	farms: { radius: 300, density: 0.35 },
	industrial: { radius: 250, density: 0.6 },
};

// The mask layer that fits a use by its name, or -1. A layer name is the name of its RVMAT or texture, for example `gdt_mud`.
export function autoLayer(names: string[], use: "yard" | "worn" | "road" | "field"): number {
	const find = (...tests: RegExp[]) => tests.reduce((k, t) => (k >= 0 ? k : names.findIndex((n) => t.test(n))), -1);
	if (use === "yard") return find(/yard|village|garden|lawn|settl/i, /grass.*(short|cut|mow|green)|(short|cut|mow|green).*grass/i);
	// "Pole" is "field" in the layer names of Takistan and Chernarus.
	if (use === "field") return find(/field|crop|wheat|plough|plow|farm/i, /(^|_)pole($|_)/i);
	const worn = find(/worn|trample|path/i, /dirt/i, /mud|soil|gravel/i);
	return use === "worn" ? worn : find(/road|track/i, /gravel/i) >= 0 ? find(/road|track/i, /gravel/i) : worn;
}

export interface SettleRoad extends Road {
	tier: Tier;
	// An alley of a walled village: worn ground, not a road shape.
	alley?: boolean;
	// It ends at a road or at a different alley.
	through?: boolean;
}

export interface SettlePlan {
	// The main buildings, and the outbuildings (sheds, garages, barns).
	houses: Placement[];
	sheds: Placement[];
	// The plots (local meters) that have a yard, with their use.
	yards: number[][][];
	uses: Use[];
	fences: Item[];
	props: Item[];
	plants: Item[];
	decals: Item[];
	worn: number[][][];
	// The fields and the gardens, for the mask, and the number of fields.
	beds: number[][][];
	fields: number;
	// The new roads: the connector road and the side roads (local meters).
	roads: number[][][];
	// The drives that are roads: from the middle of the road to the gate.
	driveways: number[][][];
	// The number of drawn compounds, and the ones that are not used.
	compounds: number;
	refused: { ring: number[][]; why: string }[];
	// The largest height difference of the ground in a drawn compound (meters).
	fall: number;
	// Footprints: the footprints without a building, the footprints with a random model, and the number of parts without space (each model overlaps a building, or no space for the gap).
	missed?: number[][][];
	poor?: number[][][];
	skipped?: number;
}

export const emptyPlan = (): SettlePlan => ({ houses: [], sheds: [], yards: [], uses: [], fences: [], props: [], plants: [], decals: [], worn: [], beds: [], fields: 0, roads: [], driveways: [], compounds: 0, refused: [], fall: 0 });

// The arc intervals of a line that are within `r` meters of p.
export const within = (line: number[][], p: number[], r: number) => spans(line, (q) => Math.hypot(q[0] - p[0], q[1] - p[1]) <= r);

// The arc intervals of a line where `ok` is true for its points (in steps of `step` meters).
function spans(line: number[][], ok: (q: number[]) => boolean, step = 4): number[][] {
	const len = lineLength(line);
	const out: number[][] = [];
	let start: number | null = null;
	let last = 0;
	for (let a = 0; a <= len + step; a += step) {
		const at = Math.min(a, len);
		const ins = ok(pointAt(line, at).q);
		if (ins) {
			if (start === null) start = at;
			last = at;
		}
		if ((!ins || at >= len) && start !== null) {
			out.push([start, last]);
			start = null;
		}
		if (at >= len) break;
	}
	return out;
}

// The end points of the segment p to q: the distance to the segment a to b (0 when they cross).
function segments(p: number[], q: number[], a: number[], b: number[]): number {
	const side = (o: number[], u: number[], v: number[]) => (u[0] - o[0]) * (v[1] - o[1]) - (u[1] - o[1]) * (v[0] - o[0]);
	if (side(p, q, a) * side(p, q, b) < 0 && side(a, b, p) * side(a, b, q) < 0) return 0;
	return Math.min(toSegment(p, a, b), toSegment(q, a, b), toSegment(a, p, q), toSegment(b, p, q));
}

function toSegment(p: number[], a: number[], b: number[]): number {
	const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
	const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
	return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t);
}

// The smallest distance from a (convex, counterclockwise) quad to a line. 0: the line goes through the quad.
function quadToLine(quad: number[][], line: number[][], max: number): number {
	const xs = quad.map((q) => q[0]);
	const ys = quad.map((q) => q[1]);
	const box = [Math.min(...xs) - max, Math.min(...ys) - max, Math.max(...xs) + max, Math.max(...ys) + max];
	let best = max;
	for (let i = 0; i + 1 < line.length; i++) {
		const [a, b] = [line[i], line[i + 1]];
		if (Math.max(a[0], b[0]) < box[0] || Math.min(a[0], b[0]) > box[2] || Math.max(a[1], b[1]) < box[1] || Math.min(a[1], b[1]) > box[3]) continue;
		if (inset(quad, a) >= 0) return 0;
		for (let k = 0; k < 4; k++) best = Math.min(best, segments(quad[k], quad[(k + 1) % 4], a, b));
	}
	return best;
}

// The range of the distance from the road edge to the plots (meters).
export function setbackOf(s: SettleSettings, style: Style): [number, number] {
	// A wall does not stand on the road edge.
	const min = s.setbackMin < 0 ? style.verge[0] : Math.max(0.5, s.setbackMin);
	return [min, Math.max(min, s.setbackMax < 0 ? style.verge[1] : s.setbackMax)];
}
// A plot that is farther from the road than this has a drive on open ground, and no other plot stands on it.
const DRIVE = 3;
// With the side roads on, the drive of a plot that is at least this far from the road is a road too, with cut and fill. Its mean grade is not
// more than GRADE.
const ROADWAY = 15;
const GRADE = 0.2;

// The use, the main building, and the size of a plot at the distance `t` (0 at the point, 1 at the radius).
function spec(use: Use, kit: Kit, s: SettleSettings, rnd: () => number): Spec | null {
	const near = (v: number) => Math.max(0, Math.min(1, v + (rnd() + rnd() - 1) * 0.35));
	const [wealth, condition] = [near(s.wealth), near(s.condition)];
	const st = kit.style;
	const [v0, v1] = setbackOf(s, st);
	const sp: Spec = { use, face: 180, width: 0, depth: 0, wealth, condition, job: choose(JOBS, (j) => j[1], rnd)![0], setback: 0, beside: 0, roadway: 0, verge: v0 + (v1 - v0) * rnd() };
	const fence = (list: WallKit[]) => choose(list, (k) => (wealth >= k.wealth[0] && wealth <= k.wealth[1] ? k.weight : 0), rnd) ?? choose(list, (k) => k.weight, rnd);
	const walled = st.walled && (use === "home" || use === "farm" || use === "block");
	// Almost each compound has a wall.
	const part = walled ? s.fences / 0.9 : s.fences;
	const role = { home: kit.roles.house, farm: kit.roles.house, block: kit.roles.block, shop: kit.roles.shop, civic: kit.roles.civic, hall: kit.roles.hall, orchard: [] as Pick[] }[use];
	const town = s.kind === "town" ? 0.75 : 1;
	if (use !== "orchard") {
		sp.main = byWeight(role, rnd);
		if (!sp.main) return null;
	}
	const info = sp.main?.info;
	if (use === "home" || use === "farm") {
		// On the official maps, the entrance looks to the road at 4 of 10 houses, to a side at 4 to 5, and away from it at the others.
		const r = rnd();
		sp.face = r < 0.4 ? 180 : r < 0.63 ? 90 : r < 0.86 ? 270 : 0;
		// A wide house stands with its short side to the road.
		if (sp.face % 180 === 0 && across(info!, info!.front).width > 17) sp.face = rnd() < 0.5 ? 90 : 270;
		if (rnd() < part || use === "farm") sp.wall = fence(use === "farm" && !walled && rnd() < 0.4 ? kit.site : kit.walls);
	} else if (use === "civic" || use === "orchard") sp.wall = fence(kit.walls);
	else if (use === "hall") sp.wall = fence(kit.site);
	else if (use === "block") sp.wall = walled && rnd() < part ? fence(kit.walls) : undefined;
	const size = info ? across(info, info.front + sp.face - 180) : { width: 0, depth: 0 };
	const k = s.plotSize;
	const far = rnd() ** 2;
	sp.setback = st.setback[0] + (st.setback[1] - st.setback[0]) * far * k * town;
	const more = (a: number, b: number) => (a + (b - a) * rnd()) * k;
	if (walled) {
		// The families of one compound: often more than one house (the next generation builds in the same yard). A farm has a barn too.
		const n = use === "block" ? (rnd() < 0.7 ? 1 : 2) : choose([1, 2, 3, 4], (x) => [0.2, 0.38, 0.28, 0.14][x - 1], rnd)!;
		const add = (l: Pick[]) => byWeight(l, rnd) ?? [];
		sp.family = [sp.main!, ...Array.from({ length: n - 1 }, () => add(role)), ...(use === "farm" ? [add(kit.roles.barn)] : [])].flat();
		const list = sp.family.map((p) => across(p.info!, p.info!.front)).sort((a, b) => b.depth - a.depth);
		// The buildings fill about half of the wall line, and there is a yard between two rows of them.
		const half = list.reduce((t, q) => t + q.width, 0) / 1.1 + 6 + more(0, use === "farm" ? 16 : 6);
		const a = 0.44 + 0.13 * rnd();
		// Next to a building in a wall, there is a panel and a corner piece.
		const end = (panel(sp.wall) + Math.max(...(sp.wall?.corner?.arms ?? [0]))) * 2 + 0.5;
		const least = Math.max(...list.map((q) => Math.max(q.width + end, q.depth + 6)));
		const two = list.length > 1 ? list[0].depth + list[1].depth + 5 : 0;
		const wide = rnd() < 0.5;
		[sp.width, sp.depth] = [Math.max(least, half * a, wide || n > 2 ? two : 0), Math.max(least, half * (1 - a), !wide || n > 2 ? two : 0)];
	} else if (use === "home") [sp.width, sp.depth] = [size.width + 5.4 + more(1, 9) * town, sp.setback + size.depth + more(12, 25) * town];
	else if (use === "farm") [sp.width, sp.depth] = [size.width + 6 + more(16, 34), sp.setback + size.depth + more(32, 52)];
	else if (use === "orchard") [sp.width, sp.depth] = [more(16, 34), more(20, 40)];
	else if (use === "block") {
		sp.setback = rnd() < 0.7 ? 0.3 : more(1, 3);
		[sp.width, sp.depth] = [size.width + (rnd() < 0.55 ? 0.8 : 5), sp.setback + size.depth + more(6, 14)];
	} else if (use === "shop") {
		sp.setback = more(3, 7);
		[sp.width, sp.depth] = [size.width + 5 + more(2, 8), sp.setback + size.depth + more(7, 14)];
	} else if (use === "civic") {
		sp.setback = more(6, 12);
		[sp.width, sp.depth] = [size.width + more(9, 16), sp.setback + size.depth + more(7, 14)];
	} else [sp.width, sp.depth] = [Math.max(24, size.width + 6 + more(6, 24)), size.depth + 3 + more(18, 34)];
	if (use === "civic") sp.wealth = Math.max(0.7, wealth);
	// Behind a fence, there is space between the entrance and the fence.
	if (sp.wall && sp.face === 180 && !walled && use !== "hall") {
		const space = Math.max(0, 1.7 + thick(sp.wall) - sp.setback);
		sp.setback += space;
		sp.depth += space;
	}
	if (sp.wall) {
		// The house and the gate stand next to each other.
		if (!walled && (use === "home" || use === "farm")) sp.width = Math.max(sp.width, size.width + gateWidth(sp.wall) + Math.max(...(sp.wall.corner?.arms ?? [0])) + 1.9);
		// Whole panels along the front side (next to the gate) and along the sides.
		sp.width = whole(sp.width, sp.wall, gateWidth(sp.wall), 2);
		sp.depth = whole(sp.depth, sp.wall);
	}
	return sp;
}

// Below this density, the plots become sparse quickly: single homes with a lot of land between them. Below LONELY, there is no shop and no
// church: there is no village around them.
const SPARSE = 0.3;
const LONELY = 0.15;

// The chance (0 to 1) of a plot at each place along a road, at the distance `t` from the point (0) to the radius (1). A sparse settlement has
// no center: its homes are about as frequent at the edge as at the point.
export function chance(density: number, t: number): number {
	const full = (d: number) => Math.max(0.05, Math.min(1, d + 0.25 - 0.6 * t * (1.2 - d)));
	const q = Math.max(0, density) / SPARSE;
	return q >= 1 ? full(density) : q ** 1.2 * (q * full(SPARSE) + (1 - q) * 0.11);
}

// The parts of a road that are in the settlement: in this part of the radius, and in the boundary or next to it.
type Along = (road: Road, part: number) => number[][];

// The use of the next plot of a kind of settlement. `radius`: the size of the settlement. `count` has the number of plots of each use up to now. `lonely`: no shop and no church.
function useAt(kind: Kind, t: number, radius: number, lonely: boolean, count: Record<Use, number>, kit: Kit, rnd: () => number): Use {
	const has = (r: Pick[]) => r.length > 0;
	const r = rnd();
	const { shop, civic, barn, hall, block } = kit.roles;
	if (kind === "industrial") return has(hall) && (r < 0.85 || t < 0.5) ? "hall" : "home";
	if (kind === "farms") return has(barn) && (count.farm < Math.max(1, Math.round(radius / 110)) && (!count.farm || r < 0.6)) ? "farm" : r < 0.25 ? "orchard" : "home";
	const homes = count.home + count.block;
	if (has(civic) && !lonely && radius >= 110 && count.civic < Math.max(1, Math.floor(radius / 260)) && homes >= 3 && t < 0.6 && r < 0.4) return "civic";
	if (kind === "town") {
		if (has(shop) && !lonely && t < 0.65 && r < 0.12) return "shop";
		if (has(block) && rnd() < 1.15 - 1.35 * t) return "block";
		if (has(hall) && t > 0.75 && r > 0.92) return "hall";
		return "home";
	}
	if (has(shop) && !lonely && radius >= 90 && count.shop < Math.max(1, Math.floor(radius / 200)) && homes >= 1 && t < 0.5 && r < 0.5) return "shop";
	if (has(barn) && t > 0.6 && r < 0.2) return "farm";
	return r > 0.95 ? "orchard" : "home";
}

// The use of a plot at an alley: homes and town houses, and some walled gardens.
function alleyUse(kind: Kind, t: number, kit: Kit, rnd: () => number): Use {
	return rnd() < 0.05 ? "orchard" : kind === "town" && kit.roles.block.length && rnd() < 0.7 - 0.8 * t ? "block" : "home";
}

// The side roads: from the roads into the land, about at right angles, with a small curve. They stay away from the other roads.
function sideRoads(p: number[], s: SettleSettings, roads: SettleRoad[], along: Along, width: number, clear: (q: number[]) => boolean, height: (x: number, y: number) => number | null, rnd: () => number): SettleRoad[] {
	const out: SettleRoad[] = [];
	for (const r of roads) {
		if (!s.tiers.includes(r.tier) || r.tier === "none") continue;
		for (const [a0, a1] of along(r, 0.85)) {
			let side = rnd() < 0.5 ? 1 : -1;
			for (let a = a0 + 25 + rnd() * 40; a < a1 - 20; a += (75 + rnd() * 45) * Math.sqrt(s.plotSize), side = -side) {
				// A sparse settlement has fewer side roads.
				if (s.density < SPARSE && rnd() * SPARSE >= s.density) continue;
				const { q, dir } = pointAt(r.line, a);
				let yaw = Math.atan2(-dir[1] * side, dir[0] * side) + (rnd() - 0.5) * 0.4;
				const bend = (rnd() - 0.5) * 0.09;
				const line = [q];
				const length = 60 + rnd() * 90;
				for (let l = 0; l < length; l += 10, yaw += bend) {
					const e = line[line.length - 1];
					const n = [e[0] + Math.sin(yaw) * 10, e[1] + Math.cos(yaw) * 10];
					const [h0, h1] = [height(e[0], e[1]), height(n[0], n[1])];
					const near = nearest([...roads.filter((x) => x !== r), ...out], n);
					if (h0 === null || h1 === null || h1 < 0.5 || Math.abs(h1 - h0) > 1.6 || !clear(n) || (near && near.dist < 45) || Math.hypot(n[0] - p[0], n[1] - p[1]) > s.radius * 1.1) break;
					line.push(n);
				}
				if (line.length >= 5) out.push({ line, width, tier: "side" });
			}
		}
	}
	return out;
}

// The plot of a grid wall: a rectangle of an exact size on the front corners of a quad. With the side line of the last plot, it continues
// from there in the same direction. `first`: the last plot is on the left.
function square(q: number[][], width: number, depth: number, first: boolean, line?: Join): number[][] {
	const turn = ([x, y]: number[]) => (first ? [y, -x] : [-y, x]);
	const one = (a: number[], b: number[]) => [(b[0] - a[0]) / Math.hypot(b[0] - a[0], b[1] - a[1]), (b[1] - a[1]) / Math.hypot(b[0] - a[0], b[1] - a[1])];
	const start = line?.[0] ?? q[first ? 0 : 1];
	// `n`: into the land. `x`: along the front side, away from the start.
	const x = line ? turn(one(line[0], line[1])) : one(start, q[first ? 1 : 0]);
	const n = first ? [-x[1], x[0]] : [x[1], -x[0]];
	const at = (u: number, v: number) => [start[0] + x[0] * u + n[0] * v, start[1] + x[1] * u + n[1] * v];
	const [near, far] = [[line?.[0] ?? at(0, 0), at(0, depth)], [at(width, 0), at(width, depth)]];
	return first ? [near[0], far[0], far[1], near[1]] : [far[0], near[0], near[1], far[1]];
}

// A ring with ragged sides, for the mask: a point each 1.5 m at most, moved by up to `m` meters.
export function rough(ring: number[][], m: number, rnd: () => number): number[][] {
	return ring.flatMap((a, i) => {
		const b = ring[(i + 1) % ring.length];
		const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
		const n = Math.max(1, Math.ceil(l / 1.5));
		return Array.from({ length: n }, (_, k) => {
			const d = (rnd() + rnd() - 1) * m;
			return [a[0] + ((b[0] - a[0]) * k) / n - ((b[1] - a[1]) / (l || 1)) * d, a[1] + ((b[1] - a[1]) * k) / n + ((b[0] - a[0]) / (l || 1)) * d];
		});
	});
}

// The settings of a saved settlement or recipe. A value of a wrong type becomes the default. One from before the styles has other names for the density and the fences.
export function openSettings(saved: Partial<SettleSettings> & { densityCenter?: number; compound?: number }): SettleSettings {
	const old = saved.style === undefined;
	// Settings from before the flat plots keep the pads under the buildings.
	const s = merge({ ...DEFAULT_SETTLE, flattenLots: false, ...(old && { density: saved.densityCenter ?? DEFAULT_SETTLE.density, fences: saved.compound ?? DEFAULT_SETTLE.fences, wornColor: -1 }) }, saved);
	return { ...s, kind: s.kind in KIND_PRESETS ? s.kind : DEFAULT_SETTLE.kind };
}

// The settlement plan for a point. `height` gives the terrain (null outside), `existing` the footprints of the buildings that are there,
// `newWidth` the width of the new roads. `extra`: props of
// the user, for the homes. `area`: the boundary. The settlement is then as dense at the point, and as sparse at the corner that is farthest
// from it, as at the center and the edge of a radius. Only the distance to the point counts: a long and narrow shape is not sparse along
// its sides, and a road can be the boundary. `drawn`: the drawn compounds. They come before the other plots, which leave their ground free.
export function plan(p: number[], wanted: SettleSettings, given: SettleRoad[], kit: Kit, extra: Pick[], height: (x: number, y: number) => number | null, existing: number[][][], newWidth: number, area?: Boundary, drawn: Drawn[] = []): SettlePlan {
	// Smaller plots have no space for a house, and a size of 0 has no end.
	const s = { ...wanted, plotSize: Math.max(0.25, wanted.plotSize), ...(area && { radius: area.reach(p) }) };
	const [v0, v1] = setbackOf(s, kit.style);
	const along: Along = (r, part) => (area ? spans(r.line, (q) => area.near(q, r.width / 2 + v0 + EDGE)) : within(r.line, p, s.radius * part));
	const out = emptyPlan();
	// The drawn compounds of this settlement: more than half of the outline is in it.
	const zones = (kit.style.walled ? drawn : []).flatMap((d) => {
		const shape = new Boundary(d.ring);
		const part = shape.sides.filter(([q]) => (area ? area.near(q) : Math.hypot(q[0] - p[0], q[1] - p[1]) < s.radius)).length / shape.sides.length;
		if (part > 0 && part <= 0.5) out.refused.push({ ring: d.ring, why: "most of it is outside of the settlement" });
		return part > 0.5 ? [{ ...d, shape }] : [];
	});
	// The drawn compounds that have their place.
	const placed: Boundary[] = [];
	const apart = (q: number[], d: number) => !zones.some((z) => z.shape.near(q, d));
	const roads = [...given];
	const main = random(s.seed);
	// The connector road: when no road is near, a straight road from the point to the nearest point of a road.
	const near = nearest(roads, p);
	if (s.connect && near && near.dist > Math.max(10, roads[near.road].width)) {
		const n = Math.max(1, Math.ceil(near.dist / 10));
		const line = Array.from({ length: n + 1 }, (_, i) => [p[0] + ((near.q[0] - p[0]) * i) / n, p[1] + ((near.q[1] - p[1]) * i) / n]);
		out.roads.push(line);
		roads.push({ line, width: newWidth, tier: "side" });
	}
	let lanes: SettleRoad[] = [];
	if (s.lanes) {
		const far = (q: number[]) => (!area || area.near(q)) && apart(q, newWidth / 2 + 5) && !existing.some((e) => inset(e, q) > -8 || e.some((c) => Math.hypot(c[0] - q[0], c[1] - q[1]) < 8));
		lanes = sideRoads(p, s, roads, along, newWidth, far, height, random(s.seed ^ 0x51de));
		roads.push(...lanes);
	}
	const slope = Math.tan((s.maxSlope * Math.PI) / 180);
	const level = (ring: number[][], limit: number) => {
		const h = ring.map((c) => height(c[0], c[1]));
		if (h.some((v) => v === null || v <= 0.2)) return false;
		return ring.every((a, i) => ring.every((b, k) => k <= i || Math.abs(h[i]! - h[k]!) <= limit * Math.hypot(a[0] - b[0], a[1] - b[1])));
	};
	// The alleys of a walled village. More of them start near the point.
	const at = (q: number[]) => Math.hypot(q[0] - p[0], q[1] - p[1]) / Math.max(1, s.radius);
	const fill = (t: number) => chance(s.density, t);
	// A sparse settlement also has fewer alleys, and fewer compounds along them.
	const more = Math.min(1, s.density / SPARSE);
	if (kit.style.walled && (s.kind === "village" || s.kind === "town")) {
		const rnd = random(s.seed ^ 0x2f6b);
		const used = roads.filter((r) => s.tiers.includes(r.tier) && r.tier !== "none");
		const near = roads.filter((r) => (nearest([r], p)?.dist ?? Infinity) < s.radius + 60);
		const clear = (q: number[]) => (area ? area.near(q) : at(q) < 1) && apart(q, 3) && !existing.some((e) => Math.abs(e[0][0] - q[0]) < 40 && Math.abs(e[0][1] - q[1]) < 40 && inset(e, q) > -3);
		const rise = (a: number[], b: number[]) => {
			const [h0, h1] = [height(a[0], a[1]), height(b[0], b[1])];
			return h0 !== null && h1 !== null && h1 > 0.5 && Math.abs(h1 - h0) <= 0.22 * Math.hypot(b[0] - a[0], b[1] - a[1]);
		};
		const list = alleys(used.flatMap((road) => along(road, 0.9).map(([a0, a1]) => ({ road, a0, a1 }))), near, s.kind === "town" ? 110 : 85, Math.sqrt(s.plotSize), (q) => rnd() < fill(at(q)) + 0.1 * more, clear, rise, rnd);
		// An alley does not leave the boundary, or go through a drawn compound, to go to a road.
		const out = ({ line }: (typeof list)[number]) => {
			const [q, e] = line.slice(-2);
			return (area && !area.near(e, EDGE)) || zones.some((z) => z.shape.crosses(q, e));
		};
		roads.push(...list.map((a): SettleRoad => ({ ...a, ...(out(a) && { line: a.line.slice(0, -1), through: false }), tier: "side", alley: true })));
	}
	// The plots, the footprints that are there, and the roads (in parts of 8 segments) in grids.
	const quads = new Grid<number[][]>(64);
	const blocks = new Grid<number[][]>(64);
	for (const e of existing) blocks.add(boxOf(e), e);
	const parts = new Grid<{ road: SettleRoad; line: number[][]; box: number[] }>(32);
	const wide = (box: number[], m: number) => [box[0] - m, box[1] - m, box[2] + m, box[3] + m];
	for (const road of roads) for (let i = 0; i + 1 < road.line.length; i += 8) {
		const line = road.line.slice(i, i + 9);
		// `box`: the ground near the part (see ahead).
		parts.add(wide(boxOf(line), road.width / 2), { road, line, box: wide(boxOf(line), road.width / 2 + 0.6) });
	}
	// True when a ring is `m` meters or more from the edge of each road. `m` can be different for each road.
	const offRoads = (ring: number[][], m: (o: SettleRoad) => number) => [...parts.near(wide(boxOf(ring), 1))].every((o) => quadToLine(ring, o.line, o.road.width / 2 + 1) >= o.road.width / 2 + m(o.road));
	// `left` and `right`: the wall on the side of a plot. Two plots that follow each other have only one fence between them.
	const plots: { plan: PlotPlan; road?: SettleRoad; left?: WallKit; right?: WallKit }[] = [];
	// The buildings in the wall lines.
	const joins = new Grid<Join>(32);
	const buildings = new Grid<number[][]>(32);
	const count: Record<Use, number> = { home: 0, block: 0, shop: 0, civic: 0, farm: 0, hall: 0, orchard: 0 };
	const place = { props: s.props, plants: s.plants, decals: s.decals, lamps: s.lamps, turn: s.turn };
	// The free distance from the point q in the direction n (up to `max` meters): to a plot, a road, or a building.
	const ahead = (q: number[], n: number[], max: number) => {
		for (let d = 1; d < max; d++) {
			const e = [q[0] + n[0] * d, q[1] + n[1] * d];
			const box = [...e, ...e];
			if ([...quads.near(box)].some((o) => has(o, e)) || [...blocks.near(box)].some((o) => has(o, e)) || [...parts.near(box)].some((o) => e[0] > o.box[0] && e[1] > o.box[1] && e[0] < o.box[2] && e[1] < o.box[3] && nearest([{ line: o.line, width: 0 }], e, o.road.width / 2 + 0.5))) return d;
		}
		return max;
	};
	const streams = (seed: number) => (layer: string) => random((seed ^ [...layer].reduce((h, c) => Math.imul(h, 31) + c.charCodeAt(0), 7)) >>> 0);
	// The ends of the drives of the drawn compounds, at the middle of the road or the alley.
	const ends: number[][] = [];
	for (const z of zones) {
		const why = compound(z);
		if (why) out.refused.push({ ring: z.ring, why });
		else {
			out.compounds++;
			placed.push(z.shape);
			const h = z.shape.sides.map(([q]) => height(q[0], q[1]) ?? 0);
			out.fall = Math.max(out.fall, h.reduce((a, b) => Math.max(a, b)) - h.reduce((a, b) => Math.min(a, b)));
		}
	}
	// The nearest roads come first: the shop and the church stand near the point. The alleys come after the roads.
	const order = roads.map((r, k) => ({ r, k, d: nearest([r], p)?.dist ?? Infinity })).filter((x) => x.r.tier !== "none" && (x.r.alley || s.tiers.includes(x.r.tier)) && x.d < s.radius).sort((a, b) => Number(!!a.r.alley) - Number(!!b.r.alley) || a.d - b.d);
	// A walled village: a second pass with small compounds fills the free parts of the alleys.
	const passes = order.map((x) => ({ ...x, small: false })).concat(order.some((x) => x.r.alley) ? order.map((x) => ({ ...x, small: true })) : []);
	for (const { r, k, small: tiny } of passes) {
		const total = lineLength(r.line);
		const mid = nearest([r], p)!.at;
		// The unit direction of the road at an arc position, from the points 5 m before and after it.
		const normal = (a: number, side: number) => {
			const [q0, q1] = [pointAt(r.line, Math.max(0, a - 5)).q, pointAt(r.line, Math.min(total, a + 5)).q];
			const l = Math.hypot(q1[0] - q0[0], q1[1] - q0[1]) || 1;
			return [(-(q1[1] - q0[1]) / l) * side, ((q1[0] - q0[0]) / l) * side];
		};
		const quadOf = (a: number, b: number, side: number, depth: number, verge: number, skew: number[]) => {
			// Side 1 is the left side of the road direction. Seen from the road, the arc position goes up to the right there.
			const [l, e] = side * (b - a) > 0 ? [a, b] : [b, a];
			const corner = (x: number, d: number) => {
				const { q } = pointAt(r.line, x);
				const n = normal(x, side);
				return [q[0] + n[0] * (r.width / 2 + d), q[1] + n[1] * (r.width / 2 + d)];
			};
			return [corner(l, verge), corner(e, verge), corner(e, verge + depth + skew[1]), corner(l, verge + depth + skew[0])];
		};
		for (const [a0, a1] of along(r, 1)) {
			for (const side of s.both ? [1, -1] : [1]) {
				const start = Math.max(a0, Math.min(a1, mid));
				// The first plot of the first row, when it begins at the start: the row to the other side can share its fence.
				const begin: { plot: (typeof plots)[number]; verge: number }[] = [];
				for (const dir of [1, -1]) {
					const rnd = random((s.seed ^ (k * 7919 + side * 104729 + dir * 1299709 + (tiny ? 15485863 : 0))) >>> 0);
					let a = start;
					// The last plot of the row, when the next plot can share its side fence.
					let last: (typeof plots)[number] | null = begin[0]?.plot ?? null;
					let verge = begin[0]?.verge ?? 0;
					// Walled compounds: the last one, when there is an alley between it and the next one.
					let alley: number[][] | null = null;
					for (let guard = 0; guard < 2000 && (dir > 0 ? a < a1 : a > a0); guard++) {
						const t = at(pointAt(r.line, a).q);
						if (rnd() >= fill(t) + (r.alley ? 0.15 * more : 0)) {
							a += dir * (r.alley ? 4 + rnd() * 6 : 8 + rnd() * 16) * s.plotSize;
							last = alley = null;
							continue;
						}
						const use = tiny || r.alley ? alleyUse(s.kind, t, kit, rnd) : useAt(s.kind, t, area?.size ?? s.radius, s.density < LONELY, count, kit, rnd);
						const sp = tiny ? [0, 1, 2].map(() => spec(use, kit, s, rnd)).reduce((x, y) => (x && y && y.width < x.width ? y : (x ?? y))) : spec(use, kit, s, rnd);
						if (!sp) {
							// No model for this use: the next pick can have another one.
							a += dir * 2;
							continue;
						}
						// The front wall stands at the alley.
						if (r.alley) sp.verge = 0.3 + rnd() * 0.4;
						// About each second compound has an alley next to it: 2 to 4 m wide, for people and carts.
						// A grid wall shares a side only with the same type of wall: neighbors build with the same one.
						const other = last?.plan.spec.wall;
						if (sp.wall && other && !sp.wall.grid !== !other.grid) {
							sp.wall = other;
							if (!other.grid) [sp.width, sp.depth] = [whole(sp.width, other, gateWidth(other), 2), whole(sp.depth, other)];
						}
						const grid = !!sp.wall?.grid;
						if (last && (grid !== !!last.plan.spec.wall?.grid || (sp.family && last.plan.spec.family && rnd() < 0.5))) {
							const q = last.plan.quad;
							alley = q;
							last = null;
							// The end of the last compound along the road, also when its side leans over the alley.
							const [front, back] = side * dir > 0 ? [q[1], q[2]] : [q[0], q[3]];
							const { dir: d } = pointAt(r.line, a);
							a += dir * (2 + rnd() * 2 + Math.max(0, ((back[0] - front[0]) * d[0] + (back[1] - front[1]) * d[1]) * dir));
						}
						// Plots in a row have the same front line. With a wide range of the setback, the rows are short.
						if (last && !sp.family && v1 - v0 > DRIVE && rnd() < 0.5) {
							a += dir * (1 + rnd() * 3);
							last = null;
						}
						if (last) [sp.verge, sp.beside] = [verge, thick(last.plan.spec.wall)];
						// The size of a plot with a grid wall is a number of whole pieces.
						const [unit, arm] = [panel(sp.wall), Math.max(0, ...(sp.wall?.corner?.arms ?? []))];
						if (grid) {
							const fixed = gateWidth(sp.wall) + arm + (last ? TEE : arm);
							sp.width = fixed + Math.max(2, Math.ceil((sp.width - fixed) / unit - 0.01)) * unit;
							sp.ends = [arm, arm];
							if (last) sp.ends[side * dir > 0 ? 0 : 1] = TEE;
							sp.shared = last ? (side * dir > 0 ? 3 : 1) : undefined;
						}
						if (s.lanes && sp.verge >= ROADWAY) sp.roadway = newWidth;
						const seed = Math.floor(rnd() * 2 ** 31);
						// The back side of a yard is not always parallel to the road: one side can be longer by some panels.
						const step = sp.wall?.pitch ?? 4;
						const skew = [0, 1].map(() => (!sp.family && (use === "home" || use === "farm" || use === "orchard") && rnd() < 0.45 ? step * Math.max(1, Math.round((rnd() * 6) / step)) : 0));
						// The outline of a compound: sides that lean, a longer side, and a step at a corner.
						const shape = random((seed ^ 0x3c6ef372) >>> 0);
						const lean = [0, 1].map(() => (shape() < 0.45 ? 0 : (shape() * 1.6 - 0.6) * 13));
						const longer = shape() < 0.4 ? (shape() < 0.5 ? 0 : 1) : -1;
						const notched = [0, 1, 2, 3].map(() => shape());
						// The depth of a compound goes up to the compounds behind it, with a passage of 1.5 m or more between them.
						const room = (() => {
							if (!sp.family) return Infinity;
							const list = [0.15, 0.5, 0.85].map((x) => {
								const e = Math.max(0, Math.min(total, a + dir * sp.width * x));
								const n = normal(e, side);
								const o = r.width / 2 + sp.verge;
								return ahead(pointAt(r.line, e).q.map((v, i) => v + n[i] * o), n, sp.depth + 12);
							});
							return Math.min(...list) - 1.5;
						})();
						const fit = room < sp.depth + 10 ? room : 0;
						const made = room > 9 && [fit / sp.depth, 1, 0.8, 0.62].some((f, i) => {
							// Too flat for a yard.
							if (f < (i ? 0 : 0.55)) return false;
							let depth = sp.wall ? whole(sp.depth * f, sp.wall) : sp.depth * f;
							if (!i && sp.wall && depth > fit + 0.01) depth -= panel(sp.wall);
							// Not deeper than the last plot: the side of the last plot is the wall between the two.
							if (grid) {
								const most = last ? Math.hypot(last.plan.quad[2][0] - last.plan.quad[1][0], last.plan.quad[2][1] - last.plan.quad[1][1]) : Infinity;
								depth = 2 * arm + Math.floor((Math.min(most, i ? depth : Math.min(depth, fit)) - 2 * arm) / unit + 0.01) * unit;
								if (depth < 2 * arm + 2 * unit) return false;
							}
							let b = a + dir * sp.width;
							// Far from a road with a curve, the front side has a different length than the part of the road.
							if (sp.verge > DRIVE && !grid) for (let j = 0; j < 4; j++) {
								const [q0, q1] = quadOf(a, b, side, depth, sp.verge, skew);
								b = a + (b - a) * Math.max(0.5, Math.min(2, sp.width / (Math.hypot(q1[0] - q0[0], q1[1] - q0[1]) || 1)));
							}
							if (dir > 0 ? b > a1 + sp.width / 2 || b > total : b < a0 - sp.width / 2 || b < 0) return false;
							const first = side * dir > 0;
							const line: Join | undefined = last ? [last.plan.quad[first ? 1 : 0], last.plan.quad[first ? 2 : 3]] : undefined;
							const form = (v: number) => {
								const q = quadOf(a, b, side, depth, v, skew);
								if (grid) return square(q, sp.width, depth, first, line);
								// The side next to the last plot is a part of its side line.
								if (sp.family) return leaning(q, depth, lean, [0, 1].map((i) => (i === longer ? step : 0)), first ? 0 : 1, line);
								return last?.plan.spec.family ? leaning(q, depth, [0, 0], skew, first ? 0 : 1, line) : q;
							};
							let quad = form(sp.verge);
							if (grid) {
								// The row goes on in a straight line. The road can turn away from it.
								const far = nearest([r], quad[first ? 1 : 0])!;
								if (line && far.dist - r.width / 2 > sp.verge + 2.5) return false;
								if (Math.abs(far.at - a) > 1) b = far.at;
							}
							// On the inner side of a curve, the front line comes too near to the road.
							const short = r.width / 2 + Math.min(1, sp.verge) - [...parts.near(wide(boxOf(quad), 1))].reduce((d, o) => (o.road === r ? Math.min(d, quadToLine(quad, o.line, d)) : d), r.width / 2 + 1);
							if (short > 0.05) {
								if (last || short > 4) return false;
								quad = form(sp.verge + short);
							}
							const [front, back] = [Math.hypot(quad[1][0] - quad[0][0], quad[1][1] - quad[0][1]), Math.hypot(quad[2][0] - quad[3][0], quad[2][1] - quad[3][1])];
							if (back < front * (sp.family ? 0.5 : 0.6) || back > front * 1.7 || front < sp.width * 0.85) return false;
							if (area && !area.holdsPlot(quad)) return false;
							const small = grow(quad, -0.15);
							// Between two plots that do not have the same side line, there is space for two fences.
							const large = grow(quad, 0.5);
							const box = boxOf(large);
							if ([...quads.near(box)].some((q) => overlap(q, last?.plan.quad === q ? small : large)) || [...blocks.near(box)].some((e) => overlap(e, large))) return false;
							if (!offRoads(quad, (o) => (o === r ? 0.3 : 0.8))) return false;
							// The smallest setback also counts for the other roads, for example for the compounds at the start of an alley.
							if (v0 > DRIVE && [...parts.near(wide(box, v0))].some((o) => o.road !== r && !o.road.alley && quadToLine(quad, o.line, o.road.width / 2 + v0) < o.road.width / 2 + v0 - 0.5)) return false;
							if (!level(quad, slope * 1.4)) return false;
							// A step only on a side that no other plot has: the next plot gets an alley then.
							const free = last || (a === start && dir > 0) ? (first ? [1, 2] : [0, 3]) : [0, 1, 2, 3];
							let ring = sp.family && sp.wall && !grid ? stepped(quad, sp.wall, notched, free) : quad;
							const build = (ring: number[][], part?: ReturnType<typeof bump>) => buildPlot({ ...sp, depth: part ? Math.hypot(part.quad[2][0] - part.quad[1][0], part.quad[2][1] - part.quad[1][1]) : depth, blocked: part?.blocked, pass: part?.pass, street: r, last: line && { side: line, wall: last!.plan.spec.wall } }, part?.quad ?? quad, ring, [...joins.near(wide(boxOf(quad), 1))], [...buildings.near(boxOf(quad))], kit, place, streams(seed), use === "home" ? extra : [], (ring) => level(ring, slope), (ring) => offRoads(ring, () => 0.05));
							// A compound with a grid wall: a part that stands out, in place of a step.
							const part = grid && sp.family && shape() < 0.6 ? bump(quad, sp.wall!, notched, free.length > 2 ? [1, 2, 3] : first ? [1, 2] : [2, 3]) : null;
							let made = part && build(part.ring, part);
							if (!part || !made || made.houses.length < sp.family!.length / 2 || made.misfit > 0.01) {
								// The plain rectangle, when the other one has space for less than half of the houses, or when its pieces fit better.
								const plain = build(ring);
								const more = (plain?.houses.length ?? 0) - (made?.houses.length ?? 0);
								if (!made || (plain && (more > 0 || (!more && plain.misfit < made.misfit - 0.01)))) made = plain;
							}
							if (part && made && made.quad === part.quad) [quad, ring] = [part.quad, part.ring];
							if (!made) return false;
							if (sp.verge > DRIVE) {
								// Only the ground up to the road edge: the drives from the two sides meet in the middle of the road.
								const far = 1 - r.width / 2 / (r.width / 2 + sp.verge);
								const drives = made.drives.map(([a, b, c, d]) => [a, b, ...[[b, c], [a, d]].map(([p, q]) => p.map((v, i) => v + (q[i] - v) * far))]).map((q) => ({ q, box: boxOf(q) }));
								if (drives.some(({ q, box }) => [...quads.near(box), ...blocks.near(box)].some((o) => overlap(o, q)) || [...parts.near(box)].some((o) => o.road !== r && quadToLine(q, o.line, 0.1) < 0.1))) return false;
								if (made.roadway) {
									// The flat ground of the plot is at about its mean height.
									const h0 = height(made.roadway[0][0], made.roadway[0][1]);
									const h1 = quad.reduce((t, q) => t + (height(q[0], q[1]) ?? NaN), 0) / 4;
									if (h0 === null || !(Math.abs(h1 - h0) <= GRADE * sp.verge)) return false;
								}
								for (const { q, box } of drives) blocks.add(box, q);
							}
							quads.add(boxOf(quad), quad);
							for (const j of made.joins) joins.add(boxOf(j), j);
							for (const h of [...made.houses, ...made.sheds]) buildings.add(boxOf(h.ring), h.ring);
							if (alley) made.worn.push(between(alley, quad, first));
							alley = null;
							const plot: (typeof plots)[number] = { plan: made, road: r, left: sp.wall, right: sp.wall };
							// The side between this plot and the last one: the longer side has the fence. The props of the last plot are
							// there, so a wall that is thicker than its wall does not come next to them.
							if (last && last.plan.spec.wall && sp.wall) {
								const long = (q: number[][], k: number) => Math.hypot(q[k ? 2 : 3][0] - q[k][0], q[k ? 2 : 3][1] - q[k][1]);
								if (long(last.plan.quad, first ? 1 : 0) >= long(quad, first ? 0 : 1) - 0.1) plot[first ? "left" : "right"] = undefined;
								else {
									last[first ? "right" : "left"] = undefined;
									if (thick(sp.wall) > thick(last.plan.spec.wall)) plot[first ? "left" : "right"] = last.plan.spec.wall;
								}
							}
							plots.push(plot);
							count[use]++;
							// No shared side next to a step.
							const end = quad[first ? 1 : 0];
							last = ring.includes(end) && ring.includes(quad[first ? 2 : 3]) ? plot : null;
							if (!last) alley = quad;
							verge = sp.verge + Math.max(0, short > 0.05 ? short : 0);
							if (a === start && dir > 0) begin.push({ plot, verge });
							a = b + (last ? 0 : dir * (2 + shape() * 2));
							return true;
						});
						if (!made) {
							a += dir * (r.alley ? 2 : 3);
							last = alley = null;
						}
					}
				}
			}
		}
	}
	// A sparse settlement does not keep a side road without a plot.
	const used = new Set(plots.map((x) => x.road));
	out.roads.push(...lanes.filter((l) => s.density >= SPARSE || used.has(l)).map((l) => l.line));
	// The worn ground of the alleys, from the middle of the road up to the last compound or to the middle of the road at their end.
	for (const { r } of order) {
		if (!r.alley) continue;
		const n = r.line.length;
		const used = r.line.map((q, i) => ends.some((e) => toSegment(e, q, r.line[Math.min(i + 1, n - 1)]) < 3) || [...quads.near([q[0] - 5, q[1] - 5, q[0] + 5, q[1] + 5])].some((o) => inset(o, q) > -r.width / 2 - 2));
		const end = r.through && used.includes(true) ? n - 1 : Math.min(n - 1, used.lastIndexOf(true) + 1);
		for (let i = 0; i < end; i++) out.worn.push(band(r.line[i], r.line[i + 1], r.width));
	}
	// The fields of a walled village: against the outer walls of the compounds.
	if (kit.field.length && s.kind !== "industrial") {
		const rnd = random(s.seed ^ 0x7e1d);
		const list = plots.filter((x) => x.plan.spec.family && !x.plan.spec.shape).map((x) => x.plan);
		const fits = (q: number[][]) => {
			const large = grow(q, 0.5);
			const box = boxOf(large);
			return (area ? area.holds(q) : at(q[2]) < 1.15) && ![...quads.near(box)].some((o) => overlap(o, q)) && ![...blocks.near(box)].some((o) => overlap(o, large)) && offRoads(q, () => 1.6) && level(q, slope * 1.4) && (quads.add(boxOf(q), q), true);
		};
		const made = fields(list, Math.round(list.length * { village: 0.45, town: 0.15, farms: 0.9 }[s.kind] * (1.4 - s.density * 0.6)), kit, s.plants, fits, (a, b, wall, gap) => fenceRun(a, b, wall, gap ? [{ from: gap[0], to: gap[1], models: [] }] : [], s.condition, rnd), rnd);
		out.fields = made.length;
		for (const f of made) {
			out.beds.push(f.ring);
			out.fences.push(...f.walls);
			out.plants.push(...f.plants);
		}
	}
	// The corners with a corner piece.
	const corners: number[][] = [];
	for (const { plan: q, left, right } of plots) {
		out.houses.push(...q.houses);
		out.sheds.push(...q.sheds);
		out.yards.push(q.ring);
		out.uses.push(q.spec.use);
		out.props.push(...q.props);
		out.plants.push(...q.plants);
		out.decals.push(...q.decals);
		out.worn.push(...q.worn, ...q.drives);
		if (q.roadway) out.driveways.push(q.roadway);
		out.beds.push(...q.beds);
		for (const { a, b, wall, gap } of q.inner) out.fences.push(...fenceRun(a, b, wall, gap ? [{ from: gap[0], to: gap[1], models: [] }] : [], q.spec.condition, main));
		const w = q.spec.wall;
		if (!w) continue;
		const { quad, ring } = q;
		const n = ring.length;
		// The wall on each side of the ring: the sides of the quad that a neighbor has are not walls of this plot. The first side is the
		// front side.
		const sides = ring.map((a, i) => {
			const b = ring[(i + 1) % n];
			const on = (k: number) => [a, b].every((e) => Math.abs((quad[(k + 1) % 4][0] - quad[k][0]) * (e[1] - quad[k][1]) - (quad[(k + 1) % 4][1] - quad[k][1]) * (e[0] - quad[k][0])) < 0.5);
			return on(1) ? right : on(3) ? left : w;
		});
		// The parts of each side without panels: the gates, and the buildings of this plot and of its neighbors. The wall goes a little into
		// a building.
		const cuts = ring.map((a, i) => {
			const b = ring[(i + 1) % n];
			const off = Math.hypot(a[0] - q.front[0][0], a[1] - q.front[0][1]);
			const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
			const gates = i ? [] : q.gaps.map((g) => ({ ...g, from: g.from - off, to: g.to - off }));
			const built = merged([...joins.near(wide(boxOf([a, b]), 1))].flatMap((j) => [onSide(a, b, j) ?? []]).filter((x): x is [number, number] => x.length > 0));
			return [...gates, ...built.map(([from, to]) => ({ from: from < 0.05 ? 0 : from + 0.1, to: to > l - 0.05 ? l : to - 0.1, models: [] as Pick[], soft: true }))];
		});
		const length = ring.map((a, i) => Math.hypot(ring[(i + 1) % n][0] - a[0], ring[(i + 1) % n][1] - a[1]));
		// The lengths that a corner piece fills, on the side before each corner and on the side after it. A corner piece stands between two
		// sides of this plot with the same wall. There is none next to a building or a gate at the corner.
		const inner = inward(ring);
		const arms = ring.map((c, i): number[] => {
			const p = (i + n - 1) % n;
			const k = sides[i];
			const before = sides[p];
			const own = k ?? before;
			if (own?.grid && !(k && before)) return [TEE, TEE];
			if (own?.grid && q.spec.pass && inner[i]) return q.spec.pass.includes(i) ? [TEE, -PAST] : [-PAST, TEE];
			// A wall that ends at the middle of the wall of a neighbor: the foot of the mud wall does not come out at the other side.
			if (own?.corner && !(k && before)) return across(own.panels[0].info!, 0).width < own.pitch + 0.5 || [...quads.near([...c, ...c])].some((o) => o !== quad && o.some((e) => Math.hypot(e[0] - c[0], e[1] - c[1]) < 0.3)) ? [0, 0] : [0.3, 0.3];
			if (!k?.corner || before !== k) return [0, 0];
			const piece = cornerPiece(ring[p], c, ring[(i + 1) % n], k);
			// A cut corner: the feet of the two walls do not cross.
			if (!piece && across(k.panels[0].info!, 0).width > k.pitch + 0.5) return [BLUNT, BLUNT];
			if (!piece || cuts[i].some((g) => g.from < piece.arms[1] - 0.1) || cuts[p].some((g) => g.to > length[p] - piece.arms[0] + 0.1)) return [0, 0];
			out.fences.push(piece.item);
			corners.push(c);
			return piece.arms;
		});
		sides.forEach((k, i) => k && out.fences.push(...fenceRun(ring[i], ring[(i + 1) % n], k, cuts[i], q.spec.condition, main, [arms[i][1], arms[(i + 1) % n][0]])));
	}
	out.fences = onePole(out.fences, corners, [...kit.walls, ...kit.site, ...kit.inner]);
	if (s.lamps) lamps(s, along, (c) => (!area || area.near(c, EDGE)) && apart(c, 0.5), order.filter((x) => !x.r.alley).map((x) => x.r), plots.map((x) => x.plan), roads, kit, out);
	return out;

	// Make a drawn compound. The result is the reason when it is not used.
	function compound(z: (typeof zones)[number]): string {
		const rnd = random((s.seed ^ Math.imul(z.id, 0x9e3779b1)) >>> 0);
		if (z.full) return "a different settlement is in it";
		if (placed.some((o) => clash(o, z.shape))) return "it overlaps a different compound";
		// A road in it, or a road that its wall would stand on.
		const onRoad = (shape: Boundary) => [...parts.near(wide(boxOf(shape.ring), 1))].some((o) => o.line.slice(1).some((b, i) => {
			const a = o.line[i];
			const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2));
			return Array.from({ length: n + 1 }, (_, k) => a.map((v, j) => v + ((b[j] - v) * k) / n)).some((q) => shape.near(q, o.road.width / 2 - 1));
		}));
		if (onRoad(z.shape)) return "a road is in it or too near to it";
		const box = boxOf(z.ring);
		const near = existing.filter((e) => e.some((q) => q[0] > box[0] - 15 && q[0] < box[2] + 15 && q[1] > box[1] - 15 && q[1] < box[3] + 15));
		const used = roads.filter((r) => r.tier !== "none");
		// The way of a drive is free of the other compounds and of the buildings that are there.
		const clear = (a: number[], b: number[]) => !zones.some((o) => o !== z && (o.shape.crosses(a, b) || o.shape.near(a))) && ![...blocks.near(boxOf([a, b]))].some((e) => overlap([a, b], e));
		const ok = (ring: number[][]) => (s.flatten && s.flattenLots ? ring.every((q) => (height(q[0], q[1]) ?? 0) > 0.2) : level(ring, slope)) && offRoads(ring, () => 0);
		let why = "";
		let best: { made: PlotPlan; road?: SettleRoad; ring: number[][] } | undefined;
		for (let i = 0; i < 6; i++) {
			// The household, with a wall in each case.
			const sp = spec("home", kit, { ...s, fences: 1 }, rnd);
			if (!sp?.wall) return "the style has no walls";
			let ring = outline(z.ring, sp.wall);
			// A grid wall needs an outline that its pieces fit. Else the compound gets a different wall: its posts hide the other angles.
			let square = ring && sp.wall.grid ? onGrid(ring, sp.wall) : null;
			// It is a little different from the outline of the user: it does not go onto a road or into a neighbor.
			const moved = square && new Boundary(square.ring, true);
			if (moved && (onRoad(moved) || placed.some((o) => clash(o, moved)))) square = null;
			if (ring && sp.wall.grid && (!square || i > 3)) {
				const others = kit.walls.filter((k) => !k.grid);
				const wall = choose(others, (k) => (sp.wealth >= k.wealth[0] && sp.wealth <= k.wealth[1] ? k.weight : 0), rnd) ?? choose(others, (k) => k.weight, rnd);
				if (wall) [sp.wall, ring] = [wall, outline(z.ring, wall)];
			} else if (square) ring = square.ring;
			const pass = sp.wall.grid ? square?.pass.map((k) => square!.ring[k]) : undefined;
			const way = ring && entrance(ring, sp.wall, used, clear);
			if (!ring || !way) {
				why = ring ? "no side is long enough for the gate" : "it is too small, or its sides cross";
				continue;
			}
			const [a, b, c] = way.quad;
			const family = households(ring, kit, s.compoundFill, rnd);
			const mean = ring.reduce((t, q) => t + (height(q[0], q[1]) ?? NaN), 0) / ring.length;
			const make = (road?: SettleRoad) => {
				const verge = road ? Math.max(0, way.dist - road.width / 2) : 0;
				const mid = [0, 1].map((k) => (way.ring[0][k] + way.ring[1][k]) / 2);
				const start = road && nearest([road], mid)!.q;
				const h = start && height(start[0], start[1]);
				// As for the other plots: a long drive is a road, when it is not too steep.
				const roadway = s.lanes && road && !road.alley && verge >= ROADWAY && typeof h === "number" && Math.abs(mean - h) <= GRADE * verge ? newWidth : 0;
				const size = { width: Math.hypot(b[0] - a[0], b[1] - a[1]), depth: Math.hypot(c[0] - b[0], c[1] - b[1]) };
				return buildPlot({ ...sp, ...size, main: family[0], family, verge, beside: 0, roadway, street: road, shape: new Boundary(way.ring, true), pass: pass?.map((q) => way.ring.indexOf(q)) }, way.quad, way.ring, [], [...near, ...[...buildings.near(wide(box, 1))]], kit, place, streams(Math.floor(rnd() * 2 ** 31)), extra, ok, (r) => offRoads(r, () => 0.05));
			};
			// The gate is not in the middle of its side: test the way again.
			const free = ({ drives, spec }: PlotPlan) => drives.every(([a, b, c, d]) => {
				const [from, to] = [[a, b], [c, d]].map(([p, q]) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]);
				const l = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1;
				const out = from.map((v, k) => v + ((to[k] - v) / l) * Math.min(l, 1.8));
				return !spec.shape!.crosses(out, to) && clear(out, to);
			});
			let made = make(way.road);
			if (made && !free(made)) made = make();
			if (!made) {
				why = "no building has a place in it";
				continue;
			}
			if (!best || made.misfit < best.made.misfit) best = { made, road: way.road, ring: way.ring };
			if (made.misfit < 0.01) break;
		}
		if (best) {
			const { made, road, ring } = best;
			for (const j of made.joins) joins.add(boxOf(j), j);
			for (const h of [...made.houses, ...made.sheds]) buildings.add(boxOf(h.ring), h.ring);
			// The other plots stay 1.5 m away.
			for (const t of [...triangles(ring), ...ring.map((q, i) => band(q, ring[(i + 1) % ring.length], 2.4)), ...made.drives]) blocks.add(boxOf(t), t);
			for (const [, , c, d] of made.drives) ends.push(c.map((v, k) => (v + d[k]) / 2));
			plots.push({ plan: made, road: made.spec.street && road, left: made.spec.wall, right: made.spec.wall });
			count.home++;
			return "";
		}
		return why;
	}
}

// Street lamps along the roads with plots: on one side, near the road edge, nearer to each other near the point. A lamp does not stand in
// front of a gate or on another road.
function lamps(s: SettleSettings, along: Along, ok: (c: number[]) => boolean, used: SettleRoad[], plots: PlotPlan[], roads: SettleRoad[], kit: Kit, out: SettlePlan) {
	const list = kit.parts.lamp ?? [];
	const reach = { village: 0.65, town: 1, farms: 0.2, industrial: 0.9 }[s.kind];
	if (!list.length || !plots.length) return;
	const rnd = random(s.seed ^ 0x1a3f);
	const one = byWeight(list, rnd)!;
	const gates = plots.flatMap((q) => {
		const [a, b] = q.front;
		const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
		return q.gaps.map((g) => ({ c: [a[0] + ((b[0] - a[0]) * (g.from + g.to)) / 2 / l, a[1] + ((b[1] - a[1]) * (g.from + g.to)) / 2 / l], r: (g.to - g.from) / 2 + 0.8 }));
	});
	// The plots near a place, for the tests below.
	const grid = new Grid<PlotPlan>(64);
	for (const x of plots) {
		const b = boxOf(x.quad);
		grid.add([b[0] - 40, b[1] - 40, b[2] + 40, b[3] + 40], x);
	}
	const front = FACE[one.model.split(/[\\/]/).pop()!.replace(/\.p3d$/i, "").toLowerCase()] ?? 180;
	for (const r of used) {
		const side = rnd() < 0.5 ? 1 : -1;
		for (const [a0, a1] of along(r, reach)) {
			for (let a = a0 + 6 + rnd() * 10; a < a1; a += 34 + rnd() * 8) {
				for (const shift of [0, 3, -3, 6, -6, 9]) {
					if (a + shift < a0 || a + shift > a1) continue;
					const { q, dir } = pointAt(r.line, a + shift);
					const n = [-dir[1] * side, dir[0] * side];
					const off = r.width / 2 + 0.75 - Math.max(0, across(one.info!, front).depth / 2 - 0.35);
					const c = [q[0] + n[0] * off, q[1] + n[1] * off];
					const plots = [...grid.near([...c, ...c])];
					// The pole is at the end of the lamp that is away from the road. It does not stand in a fence.
					const foot = off + Math.max(0, across(one.info!, front).depth / 2 - 0.35);
					const pole = [q[0] + n[0] * foot, q[1] + n[1] * foot];
					if (plots.some((x) => x.spec.wall && inset(x.quad, pole) > -thick(x.spec.wall) - 0.15)) continue;
					// Only in the settlement: a plot is near.
					if (!ok(c) || !plots.some((x) => inset(x.quad, c) > -14) || gates.some((g) => Math.hypot(g.c[0] - c[0], g.c[1] - c[1]) < g.r + 1.2)) continue;
					if (roads.some((o) => o !== r && quadToLine([[c[0] - 0.3, c[1] - 0.3], [c[0] + 0.3, c[1] - 0.3], [c[0] + 0.3, c[1] + 0.3], [c[0] - 0.3, c[1] + 0.3]], o.line, o.width) < o.width / 2 + 0.4)) continue;
					if (out.props.some((x) => Math.hypot(x.x - c[0], x.y - c[1]) < 1.2)) continue;
					const pl = stand(one, c, (Math.atan2(-n[0], -n[1]) * 180) / Math.PI - front, front);
					// A lamp without a long arm: all of it is out of the fences.
					if (across(one.info!, front).depth < 1.2 && plots.some((x) => x.spec.wall && pl.ring.some((e) => inset(x.quad, e) > -thick(x.spec.wall) - 0.05))) continue;
					// The pole stands at the road side, and the arm of the lamp is over the road.
					out.props.push({ model: one.model, x: pl.x, y: pl.y, yaw: pl.yaw });
					break;
				}
			}
		}
	}
}
