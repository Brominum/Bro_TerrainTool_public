// Settlement generator (pure part): plots along the roads near a point, with a shared fence between two plots, and the use of each plot
// (home, town house, shop, church, farm, industrial hall, orchard). The content of one plot is in plot.ts, the models of a region are in
// settlestyles.ts, and the prop scenes are in settlescenes.ts. Local meters (x east, y north), yaw in degrees clockwise from north. The
// same seed gives the same result, and each part of a plot has its own random numbers: a change of the props does not move the houses.
// The plots come first: a plot is a quad between two lines that go from the road into the land. Two plots that follow each other have
// the same line between them, also along a curve. The roads come from the shapes (lines with a RoadsLib ID); each road ID has a tier
// (main, side, track), and the settings choose the tiers that get plots.
import { grow, lineLength, nearest, overlap, pointAt, type Placement, type Road } from "./buildings";
import { cornerPiece, fenceRun, onePole, whole } from "./fences";
import { boxOf, Grid } from "./footprints";
import { buildPlot, gateWidth, panel, thick, type Item, type PlotPlan, type Spec } from "./plot";
import { across, byWeight, choose, inset, stand } from "./plotframe";
import { FACE, JOBS, type Use } from "./settlescenes";
import type { Kit, Pick, WallKit } from "./settlestyles";
import { random } from "./shapes";
import { merge } from "./toolstate";
import { alleys, between, BLUNT, fields, leaning, stepped } from "./village";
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
	radius: number;
	seed: number;
	// 0 to 1: the part of the road sides with a plot, the wealth of the households, and the condition of the yards and the fences.
	density: number;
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
	// Terrain: flatten under each building (footprint plus the margin), with the feather. The ground on the roads that are there can stay.
	// Cut and fill on the new roads.
	flatten: boolean;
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
	radius: 150,
	seed: 1,
	density: 0.7,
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
	keepRoads: true,
	margin: 1,
	feather: 4,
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
	// Footprints: the footprints without a building, the footprints with a random model, and the number of parts without space (each model overlaps a building, or no space for the gap).
	missed?: number[][][];
	poor?: number[][][];
	skipped?: number;
}

export const emptyPlan = (): SettlePlan => ({ houses: [], sheds: [], yards: [], uses: [], fences: [], props: [], plants: [], decals: [], worn: [], beds: [], fields: 0, roads: [] });

// The arc intervals of a line that are within `r` meters of p (in steps of `step` meters).
export function within(line: number[][], p: number[], r: number, step = 4): number[][] {
	const len = lineLength(line);
	const out: number[][] = [];
	let start: number | null = null;
	let last = 0;
	for (let a = 0; a <= len + step; a += step) {
		const at = Math.min(a, len);
		const { q } = pointAt(line, at);
		const ins = Math.hypot(q[0] - p[0], q[1] - p[1]) <= r;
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

// The use, the main building, and the size of a plot at the distance `t` (0 at the point, 1 at the radius).
function spec(use: Use, kit: Kit, s: SettleSettings, rnd: () => number): Spec | null {
	const near = (v: number) => Math.max(0, Math.min(1, v + (rnd() + rnd() - 1) * 0.35));
	const [wealth, condition] = [near(s.wealth), near(s.condition)];
	const st = kit.style;
	const sp: Spec = { use, face: 180, width: 0, depth: 0, wealth, condition, job: choose(JOBS, (j) => j[1], rnd)![0], setback: 0, beside: 0, verge: st.verge[0] + (st.verge[1] - st.verge[0]) * rnd() };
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

// The use of the next plot of a kind of settlement. `count` has the number of plots of each use up to now.
function useAt(kind: Kind, t: number, radius: number, count: Record<Use, number>, kit: Kit, rnd: () => number): Use {
	const has = (r: Pick[]) => r.length > 0;
	const r = rnd();
	const { shop, civic, barn, hall, block } = kit.roles;
	if (kind === "industrial") return has(hall) && (r < 0.85 || t < 0.5) ? "hall" : "home";
	if (kind === "farms") return has(barn) && (count.farm < Math.max(1, Math.round(radius / 110)) && (!count.farm || r < 0.6)) ? "farm" : r < 0.25 ? "orchard" : "home";
	const homes = count.home + count.block;
	if (has(civic) && radius >= 110 && count.civic < Math.max(1, Math.floor(radius / 260)) && homes >= 3 && t < 0.6 && r < 0.4) return "civic";
	if (kind === "town") {
		if (has(shop) && t < 0.65 && r < 0.12) return "shop";
		if (has(block) && rnd() < 1.15 - 1.35 * t) return "block";
		if (has(hall) && t > 0.75 && r > 0.92) return "hall";
		return "home";
	}
	if (has(shop) && radius >= 90 && count.shop < Math.max(1, Math.floor(radius / 200)) && homes >= 1 && t < 0.5 && r < 0.5) return "shop";
	if (has(barn) && t > 0.6 && r < 0.2) return "farm";
	return r > 0.95 ? "orchard" : "home";
}

// The use of a plot at an alley: homes and town houses, and some walled gardens.
function alleyUse(kind: Kind, t: number, kit: Kit, rnd: () => number): Use {
	return rnd() < 0.05 ? "orchard" : kind === "town" && kit.roles.block.length && rnd() < 0.7 - 0.8 * t ? "block" : "home";
}

// A part of an alley from a to b, for the mask.
function band(a: number[], b: number[], width: number): number[][] {
	const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
	const [x, y] = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
	const [e, w] = [width / 4, width / 2 + 0.3];
	return [[-e, w], [-e, -w], [l + e, -w], [l + e, w]].map(([u, v]) => [a[0] + x * u - y * v, a[1] + y * u + x * v]);
}

// The side roads: from the roads into the land, about at right angles, with a small curve. They stay away from the other roads.
function sideRoads(p: number[], s: SettleSettings, roads: SettleRoad[], width: number, clear: (q: number[]) => boolean, height: (x: number, y: number) => number | null, rnd: () => number): SettleRoad[] {
	const out: SettleRoad[] = [];
	for (const r of roads) {
		if (!s.tiers.includes(r.tier) || r.tier === "none") continue;
		for (const [a0, a1] of within(r.line, p, s.radius * 0.85)) {
			let side = rnd() < 0.5 ? 1 : -1;
			for (let a = a0 + 25 + rnd() * 40; a < a1 - 20; a += (75 + rnd() * 45) * Math.sqrt(s.plotSize), side = -side) {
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
	const s = merge({ ...DEFAULT_SETTLE, ...(old && { density: saved.densityCenter ?? DEFAULT_SETTLE.density, fences: saved.compound ?? DEFAULT_SETTLE.fences, wornColor: -1 }) }, saved);
	return { ...s, kind: s.kind in KIND_PRESETS ? s.kind : DEFAULT_SETTLE.kind };
}

// The settlement plan for a point. `height` gives the terrain (null outside), `existing` the footprints of the buildings that are there,
// `newWidth` the width of the new roads. `extra`: props of
// the user, for the homes.
export function plan(p: number[], wanted: SettleSettings, given: SettleRoad[], kit: Kit, extra: Pick[], height: (x: number, y: number) => number | null, existing: number[][][], newWidth: number): SettlePlan {
	// Smaller plots have no space for a house, and a size of 0 has no end.
	const s = { ...wanted, plotSize: Math.max(0.25, wanted.plotSize) };
	const out = emptyPlan();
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
	if (s.lanes) {
		const far = (q: number[]) => !existing.some((e) => inset(e, q) > -8 || e.some((c) => Math.hypot(c[0] - q[0], c[1] - q[1]) < 8));
		const lanes = sideRoads(p, s, roads, newWidth, far, height, random(s.seed ^ 0x51de));
		out.roads.push(...lanes.map((l) => l.line));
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
	const fill = (t: number) => Math.max(0.05, Math.min(1, s.density + 0.25 - 0.6 * t * (1.2 - s.density)));
	if (kit.style.walled && (s.kind === "village" || s.kind === "town")) {
		const rnd = random(s.seed ^ 0x2f6b);
		const used = roads.filter((r) => s.tiers.includes(r.tier) && r.tier !== "none");
		const near = roads.filter((r) => (nearest([r], p)?.dist ?? Infinity) < s.radius + 60);
		const clear = (q: number[]) => at(q) < 1 && !existing.some((e) => Math.abs(e[0][0] - q[0]) < 40 && Math.abs(e[0][1] - q[1]) < 40 && inset(e, q) > -3);
		const rise = (a: number[], b: number[]) => {
			const [h0, h1] = [height(a[0], a[1]), height(b[0], b[1])];
			return h0 !== null && h1 !== null && h1 > 0.5 && Math.abs(h1 - h0) <= 0.22 * Math.hypot(b[0] - a[0], b[1] - a[1]);
		};
		const list = alleys(used.flatMap((road) => within(road.line, p, s.radius * 0.9).map(([a0, a1]) => ({ road, a0, a1 }))), near, s.kind === "town" ? 110 : 85, Math.sqrt(s.plotSize), (q) => rnd() < fill(at(q)) + 0.1, clear, rise, rnd);
		roads.push(...list.map((a): SettleRoad => ({ ...a, tier: "side", alley: true })));
	}
	// The plots, the footprints that are there, and the roads (in parts of 8 segments) in grids.
	const quads = new Grid<number[][]>(64);
	const blocks = new Grid<number[][]>(64);
	for (const e of existing) blocks.add(boxOf(e), e);
	const parts = new Grid<{ road: SettleRoad; line: number[][] }>(32);
	const wide = (box: number[], m: number) => [box[0] - m, box[1] - m, box[2] + m, box[3] + m];
	for (const road of roads) for (let i = 0; i + 1 < road.line.length; i += 8) {
		const line = road.line.slice(i, i + 9);
		parts.add(wide(boxOf(line), road.width / 2), { road, line });
	}
	// True when a ring is `m` meters or more from the edge of each road. `m` can be different for each road.
	const offRoads = (ring: number[][], m: (o: SettleRoad) => number) => [...parts.near(wide(boxOf(ring), 1))].every((o) => quadToLine(ring, o.line, o.road.width / 2 + 1) >= o.road.width / 2 + m(o.road));
	// `left` and `right`: the wall on the side of a plot. Two plots that follow each other have only one fence between them.
	const plots: { plan: PlotPlan; left?: WallKit; right?: WallKit }[] = [];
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
			if ([...quads.near(box)].some((o) => inset(o, e) > 0) || [...blocks.near(box)].some((o) => inset(o, e) > 0) || [...parts.near(box)].some((o) => (nearest([{ line: o.line, width: 0 }], e)?.dist ?? Infinity) < o.road.width / 2 + 0.5)) return d;
		}
		return max;
	};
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
		for (const [a0, a1] of within(r.line, p, s.radius)) {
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
						if (rnd() >= fill(t) + (r.alley ? 0.15 : 0)) {
							a += dir * (r.alley ? 4 + rnd() * 6 : 8 + rnd() * 16) * s.plotSize;
							last = alley = null;
							continue;
						}
						const use = tiny || r.alley ? alleyUse(s.kind, t, kit, rnd) : useAt(s.kind, t, s.radius, count, kit, rnd);
						const sp = tiny ? [0, 1, 2].map(() => spec(use, kit, s, rnd)).reduce((x, y) => (x && y && y.width < x.width ? y : (x ?? y))) : spec(use, kit, s, rnd);
						if (!sp) {
							// No model for this use: the next pick can have another one.
							a += dir * 2;
							continue;
						}
						// The front wall stands at the alley.
						if (r.alley) sp.verge = 0.3 + rnd() * 0.4;
						// About each second compound has an alley next to it: 2 to 4 m wide, for people and carts.
						if (last && sp.family && last.plan.spec.family && rnd() < 0.5) {
							const q = last.plan.quad;
							alley = q;
							last = null;
							// The end of the last compound along the road, also when its side leans over the alley.
							const [front, back] = side * dir > 0 ? [q[1], q[2]] : [q[0], q[3]];
							const { dir: d } = pointAt(r.line, a);
							a += dir * (2 + rnd() * 2 + Math.max(0, ((back[0] - front[0]) * d[0] + (back[1] - front[1]) * d[1]) * dir));
						}
						// Plots in a row have the same front line.
						if (last) [sp.verge, sp.beside] = [verge, thick(last.plan.spec.wall)];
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
							const b = a + dir * sp.width;
							if (dir > 0 ? b > a1 + sp.width / 2 || b > total : b < a0 - sp.width / 2 || b < 0) return false;
							const first = side * dir > 0;
							const line: Join | undefined = last ? [last.plan.quad[first ? 1 : 0], last.plan.quad[first ? 2 : 3]] : undefined;
							const form = (v: number) => {
								const q = quadOf(a, b, side, depth, v, skew);
								// The side next to the last plot is a part of its side line.
								if (sp.family) return leaning(q, depth, lean, [0, 1].map((i) => (i === longer ? step : 0)), first ? 0 : 1, line);
								return last?.plan.spec.family ? leaning(q, depth, [0, 0], skew, first ? 0 : 1, line) : q;
							};
							let quad = form(sp.verge);
							// On the inner side of a curve, the front line comes too near to the road.
							const short = r.width / 2 + Math.min(1, sp.verge) - [...parts.near(wide(boxOf(quad), 1))].reduce((d, o) => (o.road === r ? Math.min(d, quadToLine(quad, o.line, d)) : d), r.width / 2 + 1);
							if (short > 0.05) {
								if (last || short > 4) return false;
								quad = form(sp.verge + short);
							}
							const [front, back] = [Math.hypot(quad[1][0] - quad[0][0], quad[1][1] - quad[0][1]), Math.hypot(quad[2][0] - quad[3][0], quad[2][1] - quad[3][1])];
							if (back < front * (sp.family ? 0.5 : 0.6) || back > front * 1.7 || front < sp.width * 0.85) return false;
							const small = grow(quad, -0.15);
							// Between two plots that do not have the same side line, there is space for two fences.
							const large = grow(quad, 0.5);
							const box = boxOf(large);
							if ([...quads.near(box)].some((q) => overlap(q, last?.plan.quad === q ? small : large)) || [...blocks.near(box)].some((e) => overlap(e, large))) return false;
							if (!offRoads(quad, (o) => (o === r ? 0.3 : 0.8))) return false;
							if (!level(quad, slope * 1.4)) return false;
							// A step only on a side that no other plot has: the next plot gets an alley then.
							const ring = sp.family && sp.wall ? stepped(quad, sp.wall, notched, last || (a === start && dir > 0) ? (first ? [1, 2] : [0, 3]) : [0, 1, 2, 3]) : quad;
							const made = buildPlot({ ...sp, depth, last: line && { side: line, wall: last!.plan.spec.wall } }, quad, ring, [...joins.near(wide(boxOf(quad), 1))], [...buildings.near(boxOf(quad))], kit, place, (layer) => random((seed ^ [...layer].reduce((h, c) => Math.imul(h, 31) + c.charCodeAt(0), 7)) >>> 0), use === "home" ? extra : [], (ring) => level(ring, slope), (ring) => offRoads(ring, () => 0.05));
							if (!made) return false;
							quads.add(boxOf(quad), quad);
							for (const j of made.joins) joins.add(boxOf(j), j);
							for (const h of [...made.houses, ...made.sheds]) buildings.add(boxOf(h.ring), h.ring);
							if (alley) made.worn.push(between(alley, quad, first));
							alley = null;
							const plot: (typeof plots)[number] = { plan: made, left: sp.wall, right: sp.wall };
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
	// The worn ground of the alleys, up to the last compound or to the road at their end.
	for (const { r } of order) {
		if (!r.alley) continue;
		const n = r.line.length;
		const used = r.line.map((q) => [...quads.near([q[0] - 5, q[1] - 5, q[0] + 5, q[1] + 5])].some((o) => inset(o, q) > -r.width / 2 - 2));
		const end = r.through && used.includes(true) ? n - 1 : Math.min(n - 1, used.lastIndexOf(true) + 1);
		// Not on the roads.
		const free = (q: number[]) => ![...parts.near([...q, ...q])].some((o) => !o.road.alley && nearest([{ line: o.line, width: 0 }], q)!.dist < o.road.width / 2 + 0.5);
		for (let i = 0; i < end; i++) {
			const [a, b] = [r.line[i], r.line[i + 1]];
			if (free(a) && free(b)) out.worn.push(band(a, b, r.width));
			else for (let t = 0; t < 4; t++) {
				const [c, d] = [t, t + 1].map((k) => a.map((v, j) => v + ((b[j] - v) * k) / 4));
				if (free(c) && free(d)) out.worn.push(band(c, d, r.width));
			}
		}
	}
	// The fields of a walled village: against the outer walls of the compounds.
	if (kit.field.length && s.kind !== "industrial") {
		const rnd = random(s.seed ^ 0x7e1d);
		const list = plots.filter((x) => x.plan.spec.family).map((x) => x.plan);
		const fits = (q: number[][]) => {
			const large = grow(q, 0.5);
			const box = boxOf(large);
			return at(q[2]) < 1.15 && ![...quads.near(box)].some((o) => overlap(o, q)) && ![...blocks.near(box)].some((o) => overlap(o, large)) && offRoads(q, () => 1.6) && level(q, slope * 1.4) && (quads.add(boxOf(q), q), true);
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
		out.worn.push(...q.worn);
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
			const off = Math.hypot(a[0] - quad[0][0], a[1] - quad[0][1]);
			const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
			const gates = i ? [] : q.gaps.map((g) => ({ ...g, from: g.from - off, to: g.to - off }));
			const built = merged([...joins.near(wide(boxOf([a, b]), 1))].flatMap((j) => [onSide(a, b, j) ?? []]).filter((x): x is [number, number] => x.length > 0));
			return [...gates, ...built.map(([from, to]) => ({ from: from < 0.05 ? 0 : from + 0.1, to: to > l - 0.05 ? l : to - 0.1, models: [] as Pick[] }))];
		});
		const length = ring.map((a, i) => Math.hypot(ring[(i + 1) % n][0] - a[0], ring[(i + 1) % n][1] - a[1]));
		// The lengths that a corner piece fills, on the side before each corner and on the side after it. A corner piece stands between two
		// sides of this plot with the same wall. There is none next to a building or a gate at the corner.
		const arms = ring.map((c, i): number[] => {
			const p = (i + n - 1) % n;
			const k = sides[i];
			const before = sides[p];
			const own = k ?? before;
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
	if (s.lamps) lamps(p, s, order.filter((x) => !x.r.alley).map((x) => x.r), plots.map((x) => x.plan), roads, kit, out);
	return out;
}

// Street lamps along the roads with plots: on one side, near the road edge, nearer to each other near the point. A lamp does not stand in
// front of a gate or on another road.
function lamps(p: number[], s: SettleSettings, used: SettleRoad[], plots: PlotPlan[], roads: SettleRoad[], kit: Kit, out: SettlePlan) {
	const list = kit.parts.lamp ?? [];
	const reach = { village: 0.65, town: 1, farms: 0.2, industrial: 0.9 }[s.kind];
	if (!list.length || !plots.length) return;
	const rnd = random(s.seed ^ 0x1a3f);
	const one = byWeight(list, rnd)!;
	const gates = plots.flatMap((q) => {
		const [a, b] = q.quad;
		const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
		return q.gaps.map((g) => ({ c: [a[0] + ((b[0] - a[0]) * (g.from + g.to)) / 2 / l, a[1] + ((b[1] - a[1]) * (g.from + g.to)) / 2 / l], r: (g.to - g.from) / 2 + 0.8 }));
	});
	const front = FACE[one.model.split(/[\\/]/).pop()!.replace(/\.p3d$/i, "").toLowerCase()] ?? 180;
	for (const r of used) {
		const side = rnd() < 0.5 ? 1 : -1;
		for (const [a0, a1] of within(r.line, p, s.radius * reach)) {
			for (let a = a0 + 6 + rnd() * 10; a < a1; a += 34 + rnd() * 8) {
				for (const shift of [0, 3, -3, 6, -6, 9]) {
					if (a + shift < a0 || a + shift > a1) continue;
					const { q, dir } = pointAt(r.line, a + shift);
					const n = [-dir[1] * side, dir[0] * side];
					const off = r.width / 2 + 0.75 - Math.max(0, across(one.info!, front).depth / 2 - 0.35);
					const c = [q[0] + n[0] * off, q[1] + n[1] * off];
					// The pole is at the end of the lamp that is away from the road. It does not stand in a fence.
					const foot = off + Math.max(0, across(one.info!, front).depth / 2 - 0.35);
					const pole = [q[0] + n[0] * foot, q[1] + n[1] * foot];
					if (plots.some((x) => x.spec.wall && inset(x.quad, pole) > -thick(x.spec.wall) - 0.15)) continue;
					// Only in the settlement: a plot is near.
					if (!plots.some((x) => inset(x.quad, c) > -14) || gates.some((g) => Math.hypot(g.c[0] - c[0], g.c[1] - c[1]) < g.r + 1.2)) continue;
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
