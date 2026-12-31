// Geometry of buildings and roads for the settlement and the footprints (local meters, x east, y north). Model space is centered: x right, z forward. Yaw and front are degrees clockwise (yaw from north, front from model +z).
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
			const x = q[1] - p[1];
			const y = p[0] - q[0];
			let [a0, a1, b0, b1] = [Infinity, -Infinity, Infinity, -Infinity];
			for (const v of a) {
				const d = v[0] * x + v[1] * y;
				if (d < a0) a0 = d;
				if (d > a1) a1 = d;
			}
			for (const v of b) {
				const d = v[0] * x + v[1] * y;
				if (d < b0) b0 = d;
				if (d > b1) b1 = d;
			}
			if (a1 <= b0 || b1 <= a0) return false;
		}
	}
	return true;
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
// `max`: only the points nearer than this (meters).
export function nearest(roads: Road[], p: number[], max = Infinity): Near | null {
	let best: Near | null = null;
	roads.forEach((r, k) => {
		let at = 0;
		const boxes = r.line.length > RUN + 1 ? runs(r.line) : null;
		for (let i = 0; i + 1 < r.line.length; i++) {
			if (boxes && i % RUN === 0) {
				// All of a run is farther than the best point.
				const b = boxes[i / RUN];
				const d = best?.dist ?? max;
				const [x, y] = [Math.max(b[0] - p[0], 0, p[0] - b[2]), Math.max(b[1] - p[1], 0, p[1] - b[3])];
				if (x * x + y * y > d * d * 1.000001) {
					at = b[4];
					i += RUN - 1;
					continue;
				}
			}
			const [a, b] = [r.line[i], r.line[i + 1]];
			const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
			const len = Math.hypot(dx, dy);
			if (len > 0) {
				const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (len * len)));
				const q = [a[0] + dx * t, a[1] + dy * t];
				const dist = Math.hypot(p[0] - q[0], p[1] - q[1]);
				if (dist < (best?.dist ?? max)) best = { road: k, at: at + len * t, q, dir: [dx / len, dy / len], dist, side: dx * (p[1] - a[1]) - dy * (p[0] - a[0]) >= 0 ? 1 : -1 };
			}
			at += len;
		}
	});
	return best;
}

// The box of each run of segments of a long line, with the arc position of its end. A line that is longer now gets new ones.
const RUN = 8;
const boxesOf = new WeakMap<number[][], { n: number; list: number[][] }>();
function runs(line: number[][]): number[][] {
	const old = boxesOf.get(line);
	if (old?.n === line.length) return old.list;
	const list: number[][] = [];
	let at = 0;
	for (let i = 0; i + 1 < line.length; i += RUN) {
		const b = [line[i][0], line[i][1], line[i][0], line[i][1], 0];
		for (let k = i + 1; k <= i + RUN && k < line.length; k++) {
			const [[px, py], [x, y]] = [line[k - 1], line[k]];
			b[0] = Math.min(b[0], x);
			b[1] = Math.min(b[1], y);
			b[2] = Math.max(b[2], x);
			b[3] = Math.max(b[3], y);
			at += Math.hypot(x - px, y - py);
		}
		b[4] = at;
		list.push(b);
	}
	boxesOf.set(line, { n: line.length, list });
	return list;
}

// The arc position of each point of a line. A line does not change after its first use here.
const arcs = new WeakMap<number[][], number[]>();
function arc(line: number[][]): number[] {
	let r = arcs.get(line);
	if (!r) {
		r = [0];
		for (let i = 1; i < line.length; i++) r.push(r[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
		arcs.set(line, r);
	}
	return r;
}

// The point and the unit direction at an arc position of a line.
export function pointAt(line: number[][], at: number): { q: number[]; dir: number[] } {
	const s = arc(line);
	// The first segment (with a length) that ends at the position or after it, else the last one.
	let [lo, hi] = [1, line.length - 1];
	while (lo < hi) {
		const m = (lo + hi) >> 1;
		if (s[m] >= at && s[m] > 0) hi = m;
		else lo = m + 1;
	}
	while (lo > 1 && s[lo] === s[lo - 1]) lo--;
	const len = s[lo] - s[lo - 1];
	if (!(len > 0)) return { q: line[line.length - 1], dir: [1, 0] };
	const [a, b] = [line[lo - 1], line[lo]];
	const t = Math.min(1, Math.max(0, (at - s[lo - 1]) / len));
	return { q: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], dir: [(b[0] - a[0]) / len, (b[1] - a[1]) / len] };
}

export const lineLength = (line: number[][]) => arc(line)[line.length - 1] ?? 0;
