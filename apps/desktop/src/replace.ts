// Replace buildings (pure part): a random part of the selected buildings gets models of a list. Local meters (x east, y north). The
// same seed gives the same plan.
// Fit: the footprint centers are at the same point, and the new model turns in steps of 90 degrees, so that its door is on the side of
// the old door and its walls stay parallel to the old walls. A new building goes past the old footprint by the overhang at most, is not
// much smaller, does not go into other objects more than the old building, and does not go off the platform under it (for example a
// terrace) more than the old building.
// Spread: the buildings are divided into local groups of the same size, and one building of each group is replaced. Each new building
// gets the model with the fewest copies near it, then the model with the fewest copies in the plan.
import type { BuildingInfo } from "./data";
import { boxOf, Grid, outlineOf } from "./footprints";
import { random } from "./shapes";

// The smallest area of a new footprint, as a part of the area of the old footprint.
const MIN_AREA = 0.6;
// A model counts as a copy near a building within this distance (meters).
const NEAR = 150;
// A new building can go into another object (or off its platform) by this area more than the old building (square meters).
const TOUCH = 0.5;

// A selected building: its transform (12 values, see store.ts) and its model data.
export interface Old {
	t: ArrayLike<number>;
	info: BuildingInfo;
}

export interface Candidate {
	model: string;
	info: BuildingInfo;
}

export interface ReplaceSettings {
	seed: number;
	// The part of the buildings with a model that fits to replace (0 to 1).
	amount: number;
	// The largest distance that a new building goes past each side of the old footprint (meters).
	over: number;
}

// One new building: the index of the old building and of the model, the turn (steps of 90 degrees, clockwise), and its outline.
export interface NewHouse {
	old: number;
	model: number;
	turn: number;
	ring: number[][];
}

export interface ReplacePlan {
	houses: NewHouse[];
	// The old buildings without a model that fits.
	none: number[];
}

// The transform with the horizontal axes turned clockwise by `turn` steps of 90 degrees around the up axis of the object, and with the
// footprint center of the new model at the footprint center of the old model. The height is the height of the old center.
function turned(t: ArrayLike<number>, from: BuildingInfo, to: BuildingInfo, turn: number): Float32Array {
	const [c, s] = [[1, 0], [0, 1], [-1, 0], [0, -1]][turn];
	const out = Float32Array.from(t);
	const mid = (f: number[]) => [(f[0] + f[2]) / 2, (f[1] + f[3]) / 2];
	const [a, b] = [mid(from.footprint), mid(to.footprint)];
	for (let k = 0; k < 3; k++) {
		out[k] = t[k] * c - t[6 + k] * s;
		out[6 + k] = t[6 + k] * c + t[k] * s;
	}
	for (const k of [0, 2]) out[9 + k] = t[9 + k] + t[k] * a[0] + t[6 + k] * a[1] - out[k] * b[0] - out[6 + k] * b[1];
	return out;
}

// The transform of a new building. The offsets are the model offsets (see p3d.rs): the zero height of the new model (z = 0 in TB) is at
// the zero height of the old one, so a building on a terrace stays on it.
export function placeNew(t: ArrayLike<number>, from: BuildingInfo, fromOff: ArrayLike<number>, to: BuildingInfo, toOff: ArrayLike<number>, turn: number): Float32Array {
	const out = turned(t, from, to, turn);
	const up = (m: ArrayLike<number>, o: ArrayLike<number>) => m[1] * o[0] + m[4] * o[1] + m[7] * o[2];
	out[10] += up(out, toOff) - up(t, fromOff);
	return out;
}

const ringOf = (info: BuildingInfo, t: ArrayLike<number>) => outlineOf(info).map(([x, z]) => [t[0] * x + t[6] * z + t[9], t[2] * x + t[8] * z + t[11]]);

// The signed area of a ring (counterclockwise is positive).
const signed = (r: number[][]) => r.reduce((s, p, i) => s + p[0] * r[(i + 1) % r.length][1] - r[(i + 1) % r.length][0] * p[1], 0) / 2;
export const areaOf = (r: number[][]) => Math.abs(signed(r));

// The area where two convex rings overlap (b cuts a, side by side).
export function common(a: number[][], b: number[][]): number {
	const dir = Math.sign(signed(b));
	let out = a;
	for (let i = 0; i < b.length && out.length; i++) {
		const [p, q] = [b[i], b[(i + 1) % b.length]];
		const side = (v: number[]) => dir * ((q[0] - p[0]) * (v[1] - p[1]) - (q[1] - p[1]) * (v[0] - p[0]));
		const next: number[][] = [];
		out.forEach((v, k) => {
			const w = out[(k + 1) % out.length];
			const [d, e] = [side(v), side(w)];
			if (d >= 0) next.push(v);
			if (d * e < 0) next.push([v[0] + ((w[0] - v[0]) * d) / (d - e), v[1] + ((w[1] - v[1]) * d) / (d - e)]);
		});
		out = next;
	}
	return areaOf(out);
}

// The turns that fit by size, the smallest overhang first. When the two models have a door: only the turn with the two doors on one side.
export function turns(from: BuildingInfo, to: BuildingInfo, scale: number, over: number): number[] {
	const size = (i: BuildingInfo) => [i.footprint[2] - i.footprint[0], i.footprint[3] - i.footprint[1]];
	const [[ax, az], [bx, bz]] = [size(from), size(to)];
	if (bx * bz < MIN_AREA * ax * az) return [];
	const past = (turn: number) => ((turn % 2 ? Math.max(bz - ax, bx - az) : Math.max(bx - ax, bz - az)) / 2) * scale;
	const door = ((Math.round((from.front - to.front) / 90) % 4) + 4) % 4;
	const list = from.doors.length && to.doors.length ? [door] : [0, 1, 2, 3];
	return list.filter((k) => past(k) <= over + 1e-6).sort((a, b) => past(a) - past(b));
}

// `n` of the points, spread evenly by their density: the points are divided along the longer side of their box into groups of the same
// size, and each group gives one point. It is the farthest of some random points of the group from the points before it.
export function spread(points: number[][], n: number, rnd: () => number): number[] {
	const out: number[] = [];
	const go = (list: number[], k: number) => {
		if (k <= 0) return;
		if (k === 1) {
			// shortcut: compares with the last 1000 points only, to stay fast with many thousand buildings. Use a grid when that shows.
			const last = out.slice(-1000);
			let [best, far] = [-1, -1];
			const some = list.map((i) => [rnd(), i]).sort((a, b) => a[0] - b[0]).slice(0, Math.max(1, Math.round(list.length * 0.6)));
			for (const [, i] of some) {
				const d = last.reduce((m, j) => Math.min(m, Math.hypot(points[i][0] - points[j][0], points[i][1] - points[j][1])), Infinity);
				if (d > far) [best, far] = [i, d];
			}
			out.push(best);
			return;
		}
		const box = boxOf(list.map((i) => points[i]));
		const axis = box[2] - box[0] >= box[3] - box[1] ? 0 : 1;
		const sorted = [...list].sort((a, b) => points[a][axis] - points[b][axis]);
		const half = Math.floor(k / 2);
		const cut = Math.round((sorted.length * half) / k);
		go(sorted.slice(0, cut), half);
		go(sorted.slice(cut), k - half);
	};
	go(points.map((_, i) => i), Math.min(n, points.length));
	return out;
}

// The plan. `others`: the outlines of the objects near the buildings that are not in the selection. `there`: the objects on the map
// that have a model of the list (its index), so that a second plan does not put copies next to them.
export function replacePlan(olds: Old[], list: Candidate[], others: number[][][], there: { model: number; x: number; y: number }[], s: ReplaceSettings): ReplacePlan {
	const rnd = random(s.seed);
	const rings = olds.map((o) => ringOf(o.info, o.t));
	// `was`: the outline before the plan. `now`: the outline in the plan. They are different for a building that is replaced.
	const things = [...rings, ...others].map((was) => ({ was, now: was }));
	const grid = new Grid<(typeof things)[number]>(32);
	for (const o of things) grid.add(boxOf(o.was), o);
	// True when building i can have this outline.
	const free = (i: number, ring: number[][]) => {
		const old = rings[i];
		const area = areaOf(old);
		const c = [0, 1].map((k) => old.reduce((a, p) => a + p[k], 0) / old.length);
		for (const o of grid.near(boxOf(ring))) {
			if (o === things[i]) continue;
			const more = common(ring, o.now) - common(old, o.was);
			// A larger object with the building in it is a platform.
			const platform = areaOf(o.was) >= area && common([[c[0] - 0.1, c[1] - 0.1], [c[0] + 0.1, c[1] - 0.1], [c[0] + 0.1, c[1] + 0.1], [c[0] - 0.1, c[1] + 0.1]], o.was) > 0.02;
			if (platform ? areaOf(ring) - area - more > TOUCH : more > TOUCH) return false;
		}
		return true;
	};
	const ringNew = (i: number, m: number, turn: number) => ringOf(list[m].info, turned(olds[i].t, olds[i].info, list[m].info, turn));
	const fits = olds.map((o, i) => {
		const scale = Math.hypot(o.t[0], o.t[1], o.t[2]);
		return list.flatMap((x, model) => {
			const turn = turns(o.info, x.info, scale, s.over).find((k) => free(i, ringNew(i, model, k)));
			return turn === undefined ? [] : [{ model, turn }];
		});
	});
	const able = olds.map((_, i) => i).filter((i) => fits[i].length);
	const at = (i: number) => [olds[i].t[9], olds[i].t[11]];
	const picks = spread(able.map(at), Math.round(able.length * s.amount), rnd).map((k) => able[k]);
	const copies = new Grid<{ model: number; x: number; y: number }>(NEAR);
	const put = (q: { model: number; x: number; y: number }) => copies.add([q.x, q.y, q.x, q.y], q);
	there.forEach(put);
	const used = list.map(() => 0);
	const houses: NewHouse[] = [];
	for (const i of picks) {
		const [x, y] = at(i);
		const near = list.map(() => 0);
		for (const q of copies.near([x - NEAR, y - NEAR, x + NEAR, y + NEAR])) if (Math.hypot(q.x - x, q.y - y) <= NEAR) near[q.model]++;
		const order = fits[i].map((f) => ({ ...f, r: rnd() })).sort((a, b) => near[a.model] - near[b.model] || used[a.model] - used[b.model] || a.r - b.r);
		for (const { model, turn } of order) {
			const ring = ringNew(i, model, turn);
			// Again: a building next to it can have a new outline now.
			if (!free(i, ring)) continue;
			houses.push({ old: i, model, turn, ring });
			things[i].now = ring;
			grid.add(boxOf(ring), things[i]);
			used[model]++;
			put({ model, x, y });
			break;
		}
	}
	return { houses, none: olds.map((_, i) => i).filter((i) => !fits[i].length) };
}
