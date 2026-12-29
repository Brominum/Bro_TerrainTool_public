// Buildings in footprints (pure part): each footprint polygon (for example OSM buildings from a SHP file) gets a weighted random
// building model of the models within the size tolerance (or of all the models, with byWeight). Local meters (x east, y north), yaw in degrees clockwise from north. The same seed gives the same result.
// A footprint becomes its smallest turned rectangle. A long footprint (a row of houses in one polygon) can become 2 or more parts
// along its long side. The model turns with its long side along the long side of the part, and its front to the nearest road.
// The large footprints come first. A building must not overlap (visual LOD outline) a building that is there or a new building.
// With `gap`, a new building moves away from the buildings near it (see nudge).
import type { BuildingInfo } from "./data";
import { toWorld, overlap, type Placement } from "./buildings";
import { byWeight } from "./plotframe";
import { random } from "./shapes";

export interface FootSettings {
	seed: number;
	// The largest size error of a model (0.35 is 35 % of the length or of the width).
	tolerance: number;
	// Divide long footprints into parts.
	split: boolean;
	// A road within this distance turns the front of the building to the road.
	reach: number;
	// A footprint without a model in the tolerance gets a random model of the list (in the full footprint, not divided).
	fallback?: boolean;
	// Pick by weight only: each footprint gets a weighted random model of the list, the size is not compared (no division).
	byWeight?: boolean;
	// Turn each building freely, so that its Y- side (Blender; model -z) points at the nearest road. The footprint angle is not used.
	faceRoad?: boolean;
	// A random turn of each building (degrees, plus or minus).
	turn?: number;
	// The smallest distance between two buildings (meters).
	gap?: number;
}

// With faceRoad, a road can be farther than `reach`, up to this distance (meters).
const FACE_REACH = 500;

// A building model of the list, with its weight.
interface House {
	model: string;
	weight: number;
	info: BuildingInfo;
}

// A turned rectangle: the center, the unit vector of the long side, the length (long side) and the width.
export interface Rect {
	c: number[];
	u: number[];
	len: number;
	wid: number;
}

export interface FootPlan {
	houses: Placement[];
	// The footprints without a building (too small, or no model in the tolerance and no fallback).
	missed: number[][][];
	// The footprints with a random model (no model in the tolerance, with the fallback).
	poor: number[][][];
	// The parts where each model of the list overlaps a building (one that is there, or a new one), or without space for the gap.
	skipped: number;
}

const deg = 180 / Math.PI;

// The convex hull of the points (monotone chain), counterclockwise.
export function hull(points: number[][]): number[][] {
	const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	if (p.length < 3) return p;
	const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
	const half = (list: number[][]) => {
		const h: number[][] = [];
		for (const q of list) {
			while (h.length >= 2 && cross(h[h.length - 2], h[h.length - 1], q) <= 0) h.pop();
			h.push(q);
		}
		h.pop();
		return h;
	};
	return [...half(p), ...half([...p].reverse())];
}

// The smallest turned rectangle around the polygon (one side of the rectangle is on one side of the hull).
export function minRect(poly: number[][]): Rect | null {
	const h = hull(poly);
	if (h.length < 3) return null;
	let best: Rect | null = null;
	let area = Infinity;
	for (let i = 0; i < h.length; i++) {
		const [a, b] = [h[i], h[(i + 1) % h.length]];
		const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (l < 1e-9) continue;
		const e = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
		const n = [-e[1], e[0]];
		let [e0, e1, n0, n1] = [Infinity, -Infinity, Infinity, -Infinity];
		for (const q of h) {
			const pe = q[0] * e[0] + q[1] * e[1];
			const pn = q[0] * n[0] + q[1] * n[1];
			[e0, e1, n0, n1] = [Math.min(e0, pe), Math.max(e1, pe), Math.min(n0, pn), Math.max(n1, pn)];
		}
		const [se, sn] = [e1 - e0, n1 - n0];
		if (se * sn >= area) continue;
		area = se * sn;
		const [me, mn] = [(e0 + e1) / 2, (n0 + n1) / 2];
		const c = [e[0] * me + n[0] * mn, e[1] * me + n[1] * mn];
		best = se >= sn ? { c, u: e, len: se, wid: sn } : { c, u: n, len: sn, wid: se };
	}
	return best;
}

// The rectangle in n equal parts along its long side. A part can be shorter than wide: then its long side is the other side.
export function parts(r: Rect, n: number): Rect[] {
	const step = r.len / n;
	const v = [-r.u[1], r.u[0]];
	return Array.from({ length: n }, (_, i) => {
		const t = -r.len / 2 + step * (i + 0.5);
		const c = [r.c[0] + r.u[0] * t, r.c[1] + r.u[1] * t];
		return step >= r.wid ? { c, u: r.u, len: step, wid: r.wid } : { c, u: v, len: r.wid, wid: step };
	});
}

// The corners of a rectangle.
export function corners(r: Rect): number[][] {
	const v = [-r.u[1], r.u[0]];
	const at = (a: number, b: number) => [r.c[0] + r.u[0] * a + v[0] * b, r.c[1] + r.u[1] * a + v[1] * b];
	return [at(-r.len / 2, -r.wid / 2), at(r.len / 2, -r.wid / 2), at(r.len / 2, r.wid / 2), at(-r.len / 2, r.wid / 2)];
}

// The size error of a model for a rectangle: the larger relative error of the long side and of the short side.
export function sizeError(info: BuildingInfo, len: number, wid: number): number {
	const f = info.footprint;
	const [sx, sz] = [f[2] - f[0], f[3] - f[1]];
	const [a, b] = [Math.max(sx, sz), Math.min(sx, sz)];
	return Math.max(Math.abs(a - len) / len, Math.abs(b - wid) / wid);
}

// The models for a rectangle: the best size error, and all the models within the tolerance, for a weighted random pick. A larger
// tolerance gives more different models.
function fits(houses: House[], r: Rect, tolerance: number): { err: number; list: House[] } {
	const errs = houses.map((h) => sizeError(h.info, r.len, r.wid));
	const err = Math.min(Infinity, ...errs);
	return { err, list: houses.filter((_, i) => errs[i] <= tolerance) };
}

// A grid of items in cells of `size` meters, for a fast search near a point.
export class Grid<T> {
	private cells = new Map<number, T[]>();
	constructor(private size: number) {}
	private key(i: number, j: number) {
		return (i + 32768) * 65536 + (j + 32768);
	}
	add(box: number[], item: T) {
		const s = this.size;
		for (let i = Math.floor(box[0] / s); i <= Math.floor(box[2] / s); i++)
			for (let j = Math.floor(box[1] / s); j <= Math.floor(box[3] / s); j++) {
				const k = this.key(i, j);
				(this.cells.get(k) ?? this.cells.set(k, []).get(k)!).push(item);
			}
	}
	near(box: number[]): Set<T> {
		const s = this.size;
		const out = new Set<T>();
		for (let i = Math.floor(box[0] / s); i <= Math.floor(box[2] / s); i++)
			for (let j = Math.floor(box[1] / s); j <= Math.floor(box[3] / s); j++) for (const t of this.cells.get(this.key(i, j)) ?? []) out.add(t);
		return out;
	}
}

export const boxOf = (pts: number[][]) => pts.reduce((b, q) => [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[0]), Math.max(b[3], q[1])], [Infinity, Infinity, -Infinity, -Infinity]);

// The point of the road segments nearest to p, within `reach` meters (null when there is no road segment so near).
export function nearRoad(grid: Grid<number[][]>, p: number[], reach: number): number[] | null {
	let best: number[] | null = null;
	let bd = reach;
	for (const [a, b] of grid.near([p[0] - reach, p[1] - reach, p[0] + reach, p[1] + reach])) {
		const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
		const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
		const q = [a[0] + dx * t, a[1] + dy * t];
		const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
		if (d <= bd) [best, bd] = [q, d];
	}
	return best;
}

// The outline of a model for the overlap test: the convex hull of the visual LOD, else the corners of the footprint.
export function outlineOf(info: BuildingInfo): number[][] {
	const f = info.footprint;
	return info.outline.length >= 3 ? info.outline : [[f[0], f[1]], [f[2], f[1]], [f[2], f[3]], [f[0], f[3]]];
}

// The model in the rectangle with the yaw: the footprint center of the model on the rectangle center.
export function placeAt(model: string, info: BuildingInfo, c: number[], yaw: number): Placement {
	const f = info.footprint;
	const mc = [(f[0] + f[2]) / 2, (f[1] + f[3]) / 2];
	const cw = toWorld(mc, [0, 0], yaw);
	const o = [c[0] - cw[0], c[1] - cw[1]];
	const front = ((info.front % 360) + 360) % 360;
	const fd = [Math.sin(front / deg), Math.cos(front / deg)];
	const half = front % 180 === 0 ? (f[3] - f[1]) / 2 : (f[2] - f[0]) / 2;
	return {
		model,
		x: o[0],
		y: o[1],
		yaw,
		ring: [[f[0], f[1]], [f[2], f[1]], [f[2], f[3]], [f[0], f[3]]].map((p) => toWorld(p, o, yaw)),
		tip: [c, toWorld([mc[0] + fd[0] * half, mc[1] + fd[1] * half], o, yaw)],
	};
}

// The yaws that put the long side of the model along u: two yaws (or four for a nearly square model, below 10 % difference).
export function yaws(info: BuildingInfo, u: number[]): number[] {
	const f = info.footprint;
	const [sx, sz] = [f[2] - f[0], f[3] - f[1]];
	// Model x goes to (cos a, -sin a), model z goes to (sin a, cos a) (see toWorld).
	const base = sz >= sx ? Math.atan2(u[0], u[1]) * deg : Math.atan2(-u[1], u[0]) * deg;
	const list = Math.abs(sx - sz) < 0.1 * Math.max(sx, sz) ? [0, 90, 180, 270] : [0, 180];
	return list.map((d) => (((base + d) % 360) + 360) % 360);
}

// The pad of an object (see Heights::pads in the core): its outline on the ground, and the level of the ground that the model is made
// for: its origin before the binarizer moved it to the center (`offset`), z = 0 in TB. t: the transforms of the store.
export function padOf(info: BuildingInfo, offset: ArrayLike<number>, t: ArrayLike<number>, i: number): { ring: number[][]; level: number } {
	return {
		ring: outlineOf(info).map(([x, z]) => [t[i] * x + t[i + 6] * z + t[i + 9], t[i + 2] * x + t[i + 8] * z + t[i + 11]]),
		level: t[i + 10] - (t[i + 1] * offset[0] + t[i + 4] * offset[1] + t[i + 7] * offset[2]),
	};
}

// The plan: a model in each footprint (or in each part of it). `existing` are the outlines of the buildings that are there.
export function footPlan(polys: number[][][], houses: House[], roadLines: number[][][], s: FootSettings, existing: number[][][]): FootPlan {
	const rnd = random(s.seed);
	const out: FootPlan = { houses: [], missed: [], poor: [], skipped: 0 };
	const list = houses.filter((h) => h.weight > 0);
	if (!list.length) return out;
	const roads = new Grid<number[][]>(64);
	for (const l of roadLines) for (let i = 0; i + 1 < l.length; i++) roads.add(boxOf([l[i], l[i + 1]]), [l[i], l[i + 1]]);
	const there = new Grid<number[][]>(32);
	for (const e of existing) there.add(boxOf(e), e);
	const maxLen = Math.max(...list.map((h) => Math.max(h.info.footprint[2] - h.info.footprint[0], h.info.footprint[3] - h.info.footprint[1])));
	// The large footprints first: in a dense area the house gets its building, and the small shed next to it gets none.
	const order = polys.map((poly) => ({ poly, r: minRect(poly) })).sort((a, b) => (b.r ? b.r.len * b.r.wid : 0) - (a.r ? a.r.len * a.r.wid : 0));
	for (const { poly, r } of order) {
		if (!r || r.len < 1 || r.wid < 1) {
			out.missed.push(poly);
			continue;
		}
		// The number of parts with the smallest error (a small penalty for each more part, so that a good single fit stays one).
		let best = { n: 1, err: Infinity, rects: [r] };
		const most = s.split && !s.byWeight ? Math.min(12, Math.max(1, Math.ceil((r.len / Math.max(1, maxLen)) * 2))) : 1;
		for (let n = 1; n <= most; n++) {
			const rects = parts(r, n);
			const err = fits(list, rects[0], s.tolerance).err + 0.05 * (n - 1);
			if (err < best.err) best = { n, err, rects };
		}
		const poor = !s.byWeight && best.err - 0.05 * (best.n - 1) > s.tolerance;
		if (poor && !s.fallback) {
			out.missed.push(poly);
			continue;
		}
		if (poor) out.poor.push(poly);
		const any = poor || s.byWeight;
		for (const p of any ? [r] : best.rects) {
			let pool = any ? list : fits(list, p, s.tolerance).list;
			const road = nearRoad(roads, p.c, s.reach) ?? (s.faceRoad ? nearRoad(roads, p.c, FACE_REACH) : null);
			const [dx, dy] = road ? [road[0] - p.c[0], road[1] - p.c[1]] : [0, 0];
			let found: { pl: Placement; ring: number[][] } | undefined;
			// A model that overlaps a building: try an other model of the list, so that a dense area gets a smaller model, not none.
			while (!found && pool.length) {
				const pick = byWeight(pool, rnd);
				if (!pick) break;
				pool = pool.filter((h) => h !== pick);
				const options = yaws(pick.info, p.u).map((yaw) => placeAt(pick.model, pick.info, p.c, yaw));
				let pl = options[Math.floor(rnd() * options.length)];
				// The front to the road: the option with its front direction nearest to the direction to the road.
				if (road) {
					const score = (o: Placement) => {
						const [c, t] = o.tip;
						return ((t[0] - c[0]) * (road[0] - c[0]) + (t[1] - c[1]) * (road[1] - c[1])) / (Math.hypot(t[0] - c[0], t[1] - c[1]) || 1);
					};
					pl = options.reduce((a, b) => (score(b) > score(a) + 1e-9 ? b : a));
				}
				const face = !!s.faceRoad && Math.hypot(dx, dy) > 1e-6;
				const turn = s.turn ? (rnd() * 2 - 1) * s.turn : 0;
				if (face || turn) pl = placeAt(pick.model, face ? { ...pick.info, front: 180 } : pick.info, p.c, ((face ? Math.atan2(-dx, -dy) * deg : pl.yaw) + turn + 360) % 360);
				let ring = outlineOf(pick.info).map((q) => toWorld(q, [pl.x, pl.y], pl.yaw));
				if (s.gap) {
					const d = nudge(ring, there, s.gap);
					if (!d) continue;
					const move = (q: number[]) => [q[0] + d[0], q[1] + d[1]];
					ring = ring.map(move);
					found = { pl: { ...pl, x: pl.x + d[0], y: pl.y + d[1], ring: pl.ring.map(move), tip: pl.tip.map(move) }, ring };
					continue;
				}
				// Shrunk by 0.5 m, so that a touch at an edge is not a hit.
				const small = shrink(ring, 0.5);
				if (![...there.near(boxOf(small))].some((e) => overlap(e, small))) found = { pl, ring };
			}
			if (!found) {
				out.skipped++;
				continue;
			}
			there.add(boxOf(found.ring), found.ring);
			out.houses.push(found.pl);
		}
	}
	return out;
}

// The distance between two convex rings along the best side normal (negative: they overlap), and that normal (from a to b). Stops at
// the first normal with `gap` or more. Plain loops: a dense town calls this many thousand times for each preview.
function apart(a: number[][], b: number[][], gap: number): { d: number; n: number[] } {
	let best = { d: -Infinity, n: [1, 0] };
	for (const r of [a, b])
		for (let i = 0; i < r.length; i++) {
			const [p, q] = [r[i], r[(i + 1) % r.length]];
			const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
			if (l < 1e-9) continue;
			const nx = (q[1] - p[1]) / l;
			const ny = (p[0] - q[0]) / l;
			let [a0, a1, b0, b1] = [Infinity, -Infinity, Infinity, -Infinity];
			for (const v of a) {
				const t = v[0] * nx + v[1] * ny;
				if (t < a0) a0 = t;
				if (t > a1) a1 = t;
			}
			for (const v of b) {
				const t = v[0] * nx + v[1] * ny;
				if (t < b0) b0 = t;
				if (t > b1) b1 = t;
			}
			const d = Math.max(b0 - a1, a0 - b1);
			if (d > best.d) best = b0 - a1 >= a0 - b1 ? { d, n: [nx, ny] } : { d, n: [-nx, -ny] };
			if (d >= gap) return best;
		}
	return best;
}

// The shift that gives the ring `gap` meters to each ring in `there`, or null when it needs more than 2 times the gap. The limit
// keeps a building near its footprint: in a row of houses that touch, some houses then go away, and the row keeps its length.
export function nudge(ring: number[][], there: Grid<number[][]>, gap: number): number[] | null {
	const at = [0, 0];
	for (let k = 0; k < 20; k++) {
		const now = ring.map((q) => [q[0] + at[0], q[1] + at[1]]);
		const [x0, y0, x1, y1] = boxOf(now);
		const box = [x0 - gap, y0 - gap, x1 + gap, y1 + gap];
		let near = { d: gap, n: [0, 0] };
		for (const e of there.near(box)) {
			const o = boxOf(e);
			if (o[0] >= box[2] || o[2] <= box[0] || o[1] >= box[3] || o[3] <= box[1]) continue;
			const s = apart(now, e, gap);
			if (s.d < near.d - 1e-6) near = s;
		}
		if (near.d >= gap) return at;
		at[0] -= near.n[0] * (gap - near.d);
		at[1] -= near.n[1] * (gap - near.d);
		if (Math.hypot(at[0], at[1]) > 2 * gap + 1e-6) return null;
	}
	return null;
}

// A convex ring made smaller by `m` meters toward its center (at most to the center).
function shrink(ring: number[][], m: number): number[][] {
	const c = [ring.reduce((s, p) => s + p[0], 0) / ring.length, ring.reduce((s, p) => s + p[1], 0) / ring.length];
	return ring.map((p) => {
		const d = Math.hypot(p[0] - c[0], p[1] - c[1]) || 1;
		const k = Math.max(0, 1 - m / d);
		return [c[0] + (p[0] - c[0]) * k, c[1] + (p[1] - c[1]) * k];
	});
}
