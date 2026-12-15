// Building placement along roads for the settlement (local meters, x east, y north). A building goes next to a road, at the setback from the road
// edge, with its front to the road. A row fills one side of a road with buildings, one after the other, with a gap between them.
// Model space is centered: x right, z forward. Yaw and front are degrees clockwise (yaw from north, front from model +z).
import type { BuildingInfo } from "./data";

export interface Road {
	line: number[][];
	width: number;
}

export interface Placement {
	model: string;
	// The centered model origin and the yaw (as an object of the store).
	x: number;
	y: number;
	yaw: number;
	// The footprint corners, and a line from the footprint center to the middle of the front edge.
	ring: number[][];
	tip: number[][];
}

export interface RowSettings {
	setback: number;
	gap: number;
	// The part of the places that get a building (0 to 1, default 1). `fillAt` (optional) gives it for each place (the road point).
	fill?: number;
	fillAt?: (q: number[]) => number;
	// Random change of the setback (meters, plus or minus) and of the yaw (degrees, plus or minus), and of the gap (meters, plus).
	vary?: number;
	gapVary?: number;
	jitter?: number;
	// Random numbers from 0 to 1 for fill, vary, and jitter (default Math.random).
	rnd?: () => number;
}

const deg = 180 / Math.PI;

// A model point (x right, z forward) in local meters, for an origin and a yaw.
export function toWorld(p: number[], o: number[], yaw: number): number[] {
	const a = yaw / deg;
	return [o[0] + p[0] * Math.cos(a) + p[1] * Math.sin(a), o[1] - p[0] * Math.sin(a) + p[1] * Math.cos(a)];
}

// A convex ring grown by `m` meters (each corner moves away from the center).
export function grow(ring: number[][], m: number): number[][] {
	const c = [ring.reduce((s, p) => s + p[0], 0) / ring.length, ring.reduce((s, p) => s + p[1], 0) / ring.length];
	return ring.map((p) => {
		const d = Math.hypot(p[0] - c[0], p[1] - c[1]) || 1;
		return [p[0] + ((p[0] - c[0]) / d) * m * Math.SQRT2, p[1] + ((p[1] - c[1]) / d) * m * Math.SQRT2];
	});
}

// Two convex rings overlap (separating axis test).
export function overlap(a: number[][], b: number[][]): boolean {
	for (const r of [a, b]) {
		for (let i = 0; i < r.length; i++) {
			const [p, q] = [r[i], r[(i + 1) % r.length]];
			const ax = [q[1] - p[1], p[0] - q[0]];
			const proj = (s: number[][]) => s.map((v) => v[0] * ax[0] + v[1] * ax[1]);
			const [pa, pb] = [proj(a), proj(b)];
			if (Math.max(...pa) <= Math.min(...pb) || Math.max(...pb) <= Math.min(...pa)) return false;
		}
	}
	return true;
}

// Distance from a point to a line.
function lineDist(p: number[], line: number[][]): number {
	let best = Infinity;
	for (let i = 0; i + 1 < line.length; i++) {
		const [a, b] = [line[i], line[i + 1]];
		const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
		const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
		best = Math.min(best, Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t));
	}
	return best;
}

// The point of the roads nearest to p: the road, its arc position, the point, the unit direction, the distance, and the side
// (1: p is on the left of the road direction, -1: on the right).
interface Near {
	road: number;
	at: number;
	q: number[];
	dir: number[];
	dist: number;
	side: number;
}
export function nearest(roads: Road[], p: number[]): Near | null {
	let best: Near | null = null;
	roads.forEach((r, k) => {
		let at = 0;
		for (let i = 0; i + 1 < r.line.length; i++) {
			const [a, b] = [r.line[i], r.line[i + 1]];
			const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
			const len = Math.hypot(dx, dy);
			if (len > 0) {
				const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (len * len)));
				const q = [a[0] + dx * t, a[1] + dy * t];
				const dist = Math.hypot(p[0] - q[0], p[1] - q[1]);
				if (!best || dist < best.dist) best = { road: k, at: at + len * t, q, dir: [dx / len, dy / len], dist, side: dx * (p[1] - a[1]) - dy * (p[0] - a[0]) >= 0 ? 1 : -1 };
			}
			at += len;
		}
	});
	return best;
}

// The point and the unit direction at an arc position of a line.
export function pointAt(line: number[][], at: number): { q: number[]; dir: number[] } {
	for (let i = 0; i + 1 < line.length; i++) {
		const [a, b] = [line[i], line[i + 1]];
		const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (len > 0 && (at <= len || i + 2 === line.length)) {
			const t = Math.min(1, Math.max(0, at / len));
			return { q: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], dir: [(b[0] - a[0]) / len, (b[1] - a[1]) / len] };
		}
		at -= len;
	}
	return { q: line[line.length - 1], dir: [1, 0] };
}

export const lineLength = (line: number[][]) => line.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - line[i - 1][0], p[1] - line[i - 1][1]) : 0), 0);

// The front of a model after `turn` (90-degree steps), its depth (front to back) and its width (along the front).
function sizes(info: BuildingInfo, turn: number) {
	const front = (((info.front + turn) % 360) + 360) % 360;
	const f = info.footprint;
	const [sx, sz] = [f[2] - f[0], f[3] - f[1]];
	return front % 180 === 0 ? { front, depth: sz, width: sx } : { front, depth: sx, width: sz };
}

// A building next to the road point q, on the side of the unit normal n (from the road to the building), front to the road.
// Without a road (q undefined), the footprint center is at n and the yaw is 0. `jitter` turns it around its center (degrees).
export function facing(model: string, info: BuildingInfo, q: number[] | undefined, n: number[], roadWidth: number, setback: number, turn: number, jitter = 0): Placement {
	const { front, depth } = sizes(info, turn);
	const f = info.footprint;
	const c = [(f[0] + f[2]) / 2, (f[1] + f[3]) / 2];
	let yaw = 0;
	let center = n;
	if (q) {
		// The front looks along -n (to the road).
		yaw = (((Math.atan2(-n[0], -n[1]) * deg - front) % 360) + 360) % 360;
		const d = roadWidth / 2 + setback + depth / 2;
		center = [q[0] + n[0] * d, q[1] + n[1] * d];
	} else yaw = (((-front + 180) % 360) + 360) % 360;
	yaw = (((yaw + jitter) % 360) + 360) % 360;
	const cw = toWorld(c, [0, 0], yaw);
	const o = [center[0] - cw[0], center[1] - cw[1]];
	const fd = [Math.sin(front / deg), Math.cos(front / deg)];
	const half = front % 180 === 0 ? (f[3] - f[1]) / 2 : (f[2] - f[0]) / 2;
	return {
		model,
		x: o[0],
		y: o[1],
		yaw,
		ring: [[f[0], f[1]], [f[2], f[1]], [f[2], f[3]], [f[0], f[3]]].map((p) => toWorld(p, o, yaw)),
		tip: [center, toWorld([c[0] + fd[0] * half, c[1] + fd[1] * half], o, yaw)],
	};
}

// A row of buildings on one side of a road (side 1: left of the road direction), from arc position a0 to a1. `pick` gives the next
// model. A building is left out where it would touch a road band (half the road width plus 0.5 m, or the setback when it is
// smaller), another building of the row, or where `ok` is false (for example water).
export function rowAlong(pick: () => [string, BuildingInfo], roads: Road[], k: number, side: number, a0: number, a1: number, s: RowSettings, turn: number, ok: (pl: Placement) => boolean = () => true): Placement[] {
	const road = roads[k];
	const end = Math.min(lineLength(road.line), a1);
	const clear = Math.min(0.5, s.setback) - 1e-6;
	const rnd = s.rnd ?? Math.random;
	const out: Placement[] = [];
	let pos = Math.max(0, a0);
	for (let guard = 0; pos < end && guard < 10000; guard++) {
		const [model, info] = pick();
		const { width } = sizes(info, turn);
		if (pos + width > end) break;
		const { q, dir } = pointAt(road.line, pos + width / 2);
		// An empty plot.
		if (rnd() >= (s.fillAt ? s.fillAt(q) : (s.fill ?? 1))) {
			pos += width + s.gap;
			continue;
		}
		const setback = Math.max(0, s.setback + (rnd() * 2 - 1) * (s.vary ?? 0));
		const jitter = (rnd() * 2 - 1) * (s.jitter ?? 0);
		const pl = facing(model, info, q, [-dir[1] * side, dir[0] * side], road.width, setback, turn, jitter);
		const free = roads.every((r) => [...pl.ring, pl.tip[0]].every((c) => lineDist(c, r.line) >= r.width / 2 + clear)) && !out.some((o) => overlap(o.ring, pl.ring)) && ok(pl);
		if (free) {
			out.push(pl);
			pos += width + s.gap + (s.gapVary ? rnd() * s.gapVary : 0);
		} else pos += 2;
	}
	return out;
}
