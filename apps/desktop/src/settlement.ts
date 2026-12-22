// Settlement generator (pure part): buildings along the roads near a point, compounds with fences and a gate to the road, and props
// in the yards. Local meters (x east, y north), yaw in degrees clockwise from north. The same seed gives the same result.
// The roads come from the shapes (lines with a RoadsLib ID); each road ID has a tier (main, side, track), and the settings choose
// the tiers that get buildings. Without a road near the point, an optional connector road goes from the point to the nearest road.
import type { BuildingInfo } from "./data";
import { fencePlaces, type FencePiece } from "./fencetool";
import { lineLength, nearest, overlap, pointAt, rowAlong, type Placement, type Road } from "./buildings";
import { inside, random } from "./shapes";

export type Tier = "main" | "side" | "track" | "none";
export type Kind = "village" | "town" | "industrial";

export interface SettleSettings {
	kind: Kind;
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
	// The tiers that get buildings.
	tiers: Tier[];
	// A connector road from the point to the nearest road (when no road is within `connectMin` meters), with this road ID.
	connect: boolean;
	connectId: number;
	// The part of the plots with a building at the point and at the radius (0 to 1, linear between).
	densityCenter: number;
	densityEdge: number;
	// Gap between buildings (plus a random part), setback from the road edge (plus or minus a random part), random turn (degrees).
	gap: number;
	gapVary: number;
	setback: number;
	setbackVary: number;
	turn: number;
	// The steepest ground under a building (degrees), and buildings on the two sides of each road.
	maxSlope: number;
	both: boolean;
	// Compounds: the part of the buildings with a fenced yard, the yard depth behind and the yard width at each side, the gate width.
	compound: number;
	yardBack: number;
	yardSide: number;
	gate: number;
	// The fence pieces stand straight up (pitch and roll 0). Off: they turn to the slope.
	fenceUpright: boolean;
	// Props: the number for each building (min and max), in its yard, or within `propDist` meters of a building without a yard.
	propsMin: number;
	propsMax: number;
	propDist: number;
	// Terrain: flatten under each building (footprint plus the margin), with the feather. Cut and fill on the connector road.
	flatten: boolean;
	margin: number;
	feather: number;
	// Mask: paint the yards (and the pads of the buildings without a yard) and the connector road, with these palette indices (-1: no).
	yardColor: number;
	roadColor: number;
	// Delete the objects that are there within this distance of each new object (meters; a negative value keeps them).
	clear: number;
}

export const DEFAULT_SETTLE: SettleSettings = {
	kind: "village",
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
	tiers: ["main", "side", "track"],
	connect: false,
	connectId: -1,
	densityCenter: 0.9,
	densityEdge: 0.35,
	gap: 4,
	gapVary: 6,
	setback: 3,
	setbackVary: 2,
	turn: 6,
	maxSlope: 15,
	both: true,
	compound: 0.6,
	yardBack: 12,
	yardSide: 4,
	gate: 4,
	fenceUpright: true,
	propsMin: 1,
	propsMax: 4,
	propDist: 8,
	flatten: true,
	margin: 1,
	feather: 4,
	yardColor: -1,
	roadColor: -1,
	clear: 1,
};

// The values that a type preset sets (Balkan or Greek village; town; industrial area). Each one stays editable.
export const KIND_PRESETS: Record<Kind, Partial<SettleSettings>> = {
	village: { radius: 150, densityCenter: 0.9, densityEdge: 0.35, gap: 4, gapVary: 6, setback: 3, setbackVary: 2, turn: 6, compound: 0.6, yardBack: 12, yardSide: 4, gate: 4, propsMin: 1, propsMax: 4, propDist: 8 },
	town: { radius: 250, densityCenter: 1, densityEdge: 0.6, gap: 2, gapVary: 2, setback: 2, setbackVary: 0.5, turn: 2, compound: 0.25, yardBack: 8, yardSide: 2, gate: 3, propsMin: 0, propsMax: 2, propDist: 5 },
	industrial: { radius: 300, densityCenter: 0.7, densityEdge: 0.4, gap: 15, gapVary: 10, setback: 8, setbackVary: 3, turn: 0, compound: 0.8, yardBack: 25, yardSide: 10, gate: 8, propsMin: 2, propsMax: 6, propDist: 15 },
};

export interface Weighted<T> {
	model: string;
	weight: number;
	info: T;
}

// A fence model with its piece length and long axis (see fencetool.ts).
export interface FenceModel {
	model: string;
	length: number;
	xLong: boolean;
}

export interface SettleRoad extends Road {
	tier: Tier;
}

export interface Prop {
	model: string;
	x: number;
	y: number;
	yaw: number;
}

export interface SettlePlan {
	houses: Placement[];
	// The yard ring of each compound (local meters), and its fence pieces with the model.
	yards: number[][][];
	fences: (FencePiece & { model: string })[];
	props: Prop[];
	// The connector road (local meters), when one was made.
	connector?: number[][];
	// Footprints: the footprints without a building, the footprints with a random model, and the number of parts without space (each model overlaps a building, or no space for the gap).
	missed?: number[][][];
	poor?: number[][][];
	skipped?: number;
}

// A weighted pick from a list (weights 0 or less are never picked; an empty or zero list gives undefined).
export function weighted<T>(list: Weighted<T>[], rnd: () => number): Weighted<T> | undefined {
	const total = list.reduce((s, w) => s + Math.max(0, w.weight), 0);
	if (total <= 0) return undefined;
	let r = rnd() * total;
	for (const w of list) if ((r -= Math.max(0, w.weight)) < 0) return w;
	return list[list.length - 1];
}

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

// The yard of a building: its footprint grown to the back, to the sides, and to the front up to `front` meters (local axes of the
// building: the front looks along tip). Returns the four corners (front left, front right, back right, back left).
export function yardRing(pl: Placement, back: number, side: number, front: number): number[][] {
	const [c, t] = pl.tip;
	const fl = Math.hypot(t[0] - c[0], t[1] - c[1]) || 1;
	const f = [(t[0] - c[0]) / fl, (t[1] - c[1]) / fl];
	const r = [f[1], -f[0]];
	const pf = pl.ring.map((q) => (q[0] - c[0]) * f[0] + (q[1] - c[1]) * f[1]);
	const pr = pl.ring.map((q) => (q[0] - c[0]) * r[0] + (q[1] - c[1]) * r[1]);
	const [f0, f1, r0, r1] = [Math.min(...pf) - back, Math.max(...pf) + front, Math.min(...pr) - side, Math.max(...pr) + side];
	const at = (a: number, b: number) => [c[0] + f[0] * a + r[0] * b, c[1] + f[1] * a + r[1] * b];
	return [at(f1, r0), at(f1, r1), at(f0, r1), at(f0, r0)];
}

// The fence lines of a yard: the back and the two sides, and the front in two parts with a gate gap of `gate` meters in the middle.
export function fenceLines(yard: number[][], gate: number): number[][][] {
	const [fl, fr, br, bl] = yard;
	const w = Math.hypot(fr[0] - fl[0], fr[1] - fl[1]);
	const g = Math.min(gate, w) / 2 / (w || 1);
	const mid = (t: number) => [fl[0] + (fr[0] - fl[0]) * t, fl[1] + (fr[1] - fl[1]) * t];
	const lines = [[fr, br], [br, bl], [bl, fl]];
	if (g < 0.5) lines.push([fl, mid(0.5 - g)], [mid(0.5 + g), fr]);
	return lines.filter(([a, b]) => Math.hypot(b[0] - a[0], b[1] - a[1]) > 0.5);
}

// The settlement plan for a point. `height` gives the terrain (null outside), `existing` the footprints of the buildings that are
// there, `roadOf` the width of a road ID (for the connector).
export function plan(p: number[], s: SettleSettings, roads: SettleRoad[], houses: Weighted<BuildingInfo>[], props: Weighted<BuildingInfo | null>[], fenceModels: FenceModel[], height: (x: number, y: number) => number | null, existing: number[][][], roadWidth: (id: number) => number): SettlePlan {
	const rnd = random(s.seed);
	const out: SettlePlan = { houses: [], yards: [], fences: [], props: [] };
	const all = [...roads];
	// The connector road: when no road is near, a straight road from the point to the nearest point of a road.
	const near = nearest(roads, p);
	if (s.connect && near && near.dist > Math.max(10, roads[near.road].width)) {
		const n = Math.max(1, Math.ceil(near.dist / 10));
		out.connector = Array.from({ length: n + 1 }, (_, i) => [p[0] + ((near.q[0] - p[0]) * i) / n, p[1] + ((near.q[1] - p[1]) * i) / n]);
		all.push({ line: out.connector, width: roadWidth(s.connectId), tier: "side" });
	}
	const list = houses.filter((h) => h.weight > 0);
	if (!list.length) return out;
	const pick = (): [string, BuildingInfo] => {
		const w = weighted(list, rnd)!;
		return [w.model, w.info];
	};
	const slope = Math.tan((s.maxSlope * Math.PI) / 180);
	const ok = (pl: Placement) => {
		const h = pl.ring.map((c) => height(c[0], c[1]));
		if (h.some((v) => v === null || v <= 0)) return false;
		const span = Math.max(...pl.ring.map((a) => Math.max(...pl.ring.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1]))))) || 1;
		const hs = h as number[];
		if ((Math.max(...hs) - Math.min(...hs)) / span > slope) return false;
		return !existing.some((e) => overlap(e, pl.ring)) && !out.houses.some((o) => overlap(o.ring, pl.ring));
	};
	const fillAt = (q: number[]) => {
		const t = Math.min(1, Math.hypot(q[0] - p[0], q[1] - p[1]) / Math.max(1, s.radius));
		return s.densityCenter + (s.densityEdge - s.densityCenter) * t;
	};
	const row = { setback: s.setback, gap: s.gap, gapVary: s.gapVary, vary: s.setbackVary, jitter: s.turn, fillAt, rnd };
	all.forEach((r, k) => {
		if (!s.tiers.includes(r.tier)) return;
		for (const [a0, a1] of within(r.line, p, s.radius)) {
			for (const side of s.both ? [1, -1] : [1]) out.houses.push(...rowAlong(pick, all, k, side, a0, a1, row, 0, ok));
		}
	});
	// Compounds: a yard that touches no other yard, no other building, and no road band.
	const clearOfRoads = (ring: number[][]) => all.every((r) => ring.every((c) => !onRoad(c, r)));
	const yardOf = new Map<Placement, number[][]>();
	for (const h of out.houses) {
		if (rnd() >= s.compound || !fenceModels.length) continue;
		const yard = yardRing(h, s.yardBack, s.yardSide, Math.max(0.5, s.setback - 0.5));
		if (!clearOfRoads(yard) || out.yards.some((y) => overlap(y, yard)) || out.houses.some((o) => o !== h && overlap(o.ring, yard)) || existing.some((e) => overlap(e, yard))) continue;
		out.yards.push(yard);
		yardOf.set(h, yard);
		const fm = fenceModels[Math.floor(rnd() * fenceModels.length) % fenceModels.length];
		const g = (x: number, y: number) => height(x, y) ?? 0;
		for (const line of fenceLines(yard, s.gate)) for (const f of fencePlaces(line, fm.length, fm.xLong, g)) out.fences.push({ ...f, ...(s.fenceUpright ? { pitch: 0, roll: 0 } : {}), model: fm.model });
	}
	// Props: in the yard of the building, else near it; never inside a building footprint (grown by 1 m) or on a road.
	const pl = props.filter((x) => x.weight > 0);
	if (pl.length) {
		for (const h of out.houses) {
			const yard = yardOf.get(h);
			const n = s.propsMin + Math.floor(rnd() * (Math.max(s.propsMin, s.propsMax) - s.propsMin + 1));
			for (let i = 0, tries = 0; i < n && tries < n * 20; tries++) {
				const w = weighted(pl, rnd)!;
				const q = yard ? inYard(yard, rnd) : around(h, s.propDist, rnd);
				if (out.houses.some((o) => inside(grownRing(o.ring, 1), q[0], q[1])) || all.some((r) => onRoad(q, r)) || (height(q[0], q[1]) ?? 0) <= 0) continue;
				out.props.push({ model: w.model, x: q[0], y: q[1], yaw: Math.floor(rnd() * 360) });
				i++;
			}
		}
	}
	return out;
}

function onRoad(q: number[], r: Road): boolean {
	for (let i = 0; i + 1 < r.line.length; i++) {
		const [a, b] = [r.line[i], r.line[i + 1]];
		const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
		const t = Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
		if (Math.hypot(q[0] - a[0] - dx * t, q[1] - a[1] - dy * t) < r.width / 2 + 0.5) return true;
	}
	return false;
}

// A random point in a yard (inset 1 m from the fence).
function inYard(y: number[][], rnd: () => number): number[] {
	const [fl, fr, , bl] = y;
	const [u, v] = [rnd(), rnd()];
	const [w, d] = [Math.hypot(fr[0] - fl[0], fr[1] - fl[1]) || 1, Math.hypot(bl[0] - fl[0], bl[1] - fl[1]) || 1];
	const [a, b] = [Math.min(0.5, 1 / w) + u * Math.max(0, 1 - 2 / w), Math.min(0.5, 1 / d) + v * Math.max(0, 1 - 2 / d)];
	return [fl[0] + (fr[0] - fl[0]) * a + (bl[0] - fl[0]) * b, fl[1] + (fr[1] - fl[1]) * a + (bl[1] - fl[1]) * b];
}

// A random point within `dist` meters of the footprint center of a building.
function around(h: Placement, dist: number, rnd: () => number): number[] {
	const [c] = h.tip;
	const [a, r] = [rnd() * Math.PI * 2, dist * Math.sqrt(rnd())];
	return [c[0] + Math.cos(a) * r, c[1] + Math.sin(a) * r];
}

function grownRing(ring: number[][], m: number): number[][] {
	const c = [ring.reduce((s, p) => s + p[0], 0) / ring.length, ring.reduce((s, p) => s + p[1], 0) / ring.length];
	return ring.map((p) => {
		const d = Math.hypot(p[0] - c[0], p[1] - c[1]) || 1;
		return [p[0] + ((p[0] - c[0]) / d) * m, p[1] + ((p[1] - c[1]) / d) * m];
	});
}
