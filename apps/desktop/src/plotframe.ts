// The frame of a plot, the size and the place of a model, and weighted picks (pure part of the settlement generator).
// The frame: the origin is in the middle of the front side, u goes to the right (seen from the road), and v goes into the plot.
import { toWorld, type Placement } from "./buildings";
import type { BuildingInfo } from "./data";
import type { Item } from "./plot";
import type { Pick } from "./settlestyles";

export type Rnd = () => number;
export const deg = 180 / Math.PI;
export const norm = (a: number) => ((a % 360) + 360) % 360;
export const range = (rnd: Rnd, a: number, b: number) => a + (b - a) * rnd();

// A weighted pick. Undefined for an empty list, or without a positive weight.
export function choose<T>(list: T[], weight: (x: T) => number, rnd: Rnd): T | undefined {
	const total = list.reduce((s, x) => s + Math.max(0, weight(x)), 0);
	if (total <= 0) return undefined;
	let r = rnd() * total;
	for (const x of list) if ((r -= Math.max(0, weight(x))) < 0) return x;
	return list[list.length - 1];
}

export const byWeight = <T extends { weight: number }>(l: T[], rnd: Rnd) => choose(l, (x) => x.weight, rnd);

// The size of a model across and along its front direction (degrees clockwise from +z).
export function across(info: BuildingInfo, front: number): { width: number; depth: number } {
	const f = info.footprint;
	const [sx, sz] = [f[2] - f[0], f[3] - f[1]];
	return norm(front) % 180 === 0 ? { width: sx, depth: sz } : { width: sz, depth: sx };
}

// The local frame of a plot.
export class Frame {
	readonly c: number[];
	readonly r: number[];
	readonly n: number[];
	readonly yaw: number;
	readonly width: number;
	constructor(readonly quad: number[][]) {
		const [a, b] = quad;
		this.width = Math.hypot(b[0] - a[0], b[1] - a[1]);
		this.c = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
		this.r = [(b[0] - a[0]) / this.width, (b[1] - a[1]) / this.width];
		this.n = [-this.r[1], this.r[0]];
		this.yaw = Math.atan2(this.n[0], this.n[1]) * deg;
	}
	at(u: number, v: number): number[] {
		return [this.c[0] + this.r[0] * u + this.n[0] * v, this.c[1] + this.r[1] * u + this.n[1] * v];
	}
	local(p: number[]): number[] {
		const d = [p[0] - this.c[0], p[1] - this.c[1]];
		return [d[0] * this.r[0] + d[1] * this.r[1], d[0] * this.n[0] + d[1] * this.n[1]];
	}
	// A box with its center at (u, v): half its size across and along the local angle a.
	box(u: number, v: number, a: number, across: number, along: number): number[][] {
		const [s, c] = [Math.sin(a / deg), Math.cos(a / deg)];
		return [[-across, -along], [across, -along], [across, along], [-across, along]].map(([x, z]) => this.at(u + x * c + z * s, v - x * s + z * c));
	}
}

// A model on the map: its footprint center is at the world point c.
export function stand(p: Pick, c: number[], yaw: number, front: number): Placement {
	const f = p.info!.footprint;
	const m = [(f[0] + f[2]) / 2, (f[1] + f[3]) / 2];
	const w = toWorld(m, [0, 0], yaw);
	const o = [c[0] - w[0], c[1] - w[1]];
	const half = across(p.info!, front).depth / 2;
	return {
		model: p.model,
		x: o[0],
		y: o[1],
		yaw: norm(yaw),
		ring: [[f[0], f[1]], [f[2], f[1]], [f[2], f[3]], [f[0], f[3]]].map((q) => toWorld(q, o, yaw)),
		tip: [c, toWorld([m[0] + Math.sin(front / deg) * half, m[1] + Math.cos(front / deg) * half], o, yaw)],
	};
}

// The smallest distance from the sides of the (convex, counterclockwise) quad to a point: positive inside.
export function inset(quad: number[][], p: number[]): number {
	let least = Infinity;
	for (let i = 0; i < quad.length; i++) {
		const [a, b] = [quad[i], quad[(i + 1) % quad.length]];
		const [x, y] = [b[0] - a[0], b[1] - a[1]];
		least = Math.min(least, (x * (p[1] - a[1]) - y * (p[0] - a[0])) / (Math.hypot(x, y) || 1));
	}
	return least;
}

// `inset` for many points: a test if a point is more than `d` meters in the quad (a negative d: or not more than that far out of it).
export function insetTest(quad: number[][], d: number): (p: number[]) => boolean {
	const sides = quad.map((a, i) => {
		const b = quad[(i + 1) % quad.length];
		const [x, y] = [b[0] - a[0], b[1] - a[1]];
		return [a[0], a[1], x, y, Math.hypot(x, y) || 1];
	});
	return (p) => {
		for (const [ax, ay, x, y, l] of sides) if (!((x * (p[1] - ay) - y * (p[0] - ax)) / l > d)) return false;
		return true;
	};
}

// A point is in a convex, counterclockwise ring (inset > 0).
export function has(quad: number[][], p: number[]): boolean {
	for (let i = 0; i < quad.length; i++) {
		const [a, b] = [quad[i], quad[i + 1 < quad.length ? i + 1 : 0]];
		if (!((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0)) return false;
	}
	return true;
}

// The ground that a step or a cut at a corner takes from a quad: `ring` is the quad with three or two points in the place of one corner.
// Counterclockwise.
export function notch(quad: number[][], ring: number[][]): number[][][] {
	const c = quad.find((q) => !ring.some((r) => Math.hypot(r[0] - q[0], r[1] - q[1]) < 0.01));
	const i = ring.findIndex((r) => !quad.some((q) => Math.hypot(r[0] - q[0], r[1] - q[1]) < 0.01));
	if (!c || i < 0) return [];
	const n = ring.length;
	// The first of the points: the one before it is a corner of the quad.
	const k = [i, i + 1, i + 2, i + 3, i + 4, i + 5].find((x) => quad.includes(ring[(x + n - 1) % n]) && !quad.includes(ring[x % n]))!;
	const [a, b, d] = [0, 1, 2].map((e) => ring[(k + e) % n]);
	return [n > 5 ? [a, c, d, b] : [a, c, b]];
}

// The ground of a way from a to b, for the mask. It goes a little over its two ends.
export function band(a: number[], b: number[], width: number): number[][] {
	const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
	const [x, y] = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
	const [e, w] = [width / 4, width / 2 + 0.3];
	return [[-e, w], [-e, -w], [l + e, -w], [l + e, w]].map(([u, v]) => [a[0] + x * u - y * v, a[1] + y * u + x * v]);
}

// Rows of plants in a quad: `across` meters between the rows, `along` meters between two plants, `part` of the places have a plant.
export function rows(quad: number[][], across: number, along: number, list: Pick[], part: number, scale: [number, number], rnd: Rnd): Item[] {
	const [p, q, r, s] = quad;
	const size = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
	const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t);
	const [m, n] = [Math.floor(Math.min(size(p, q), size(r, s)) / across), Math.floor(Math.min(size(q, r), size(s, p)) / along)];
	const out: Item[] = [];
	for (let i = 0; i < m; i++) for (let k = 0; k < n; k++) {
		if (rnd() >= part) continue;
		const [u, v] = [(i + 0.5 + range(rnd, -0.08, 0.08)) / m, (k + 0.5 + range(rnd, -0.25, 0.25)) / n];
		const [x, y] = mix(mix(p, q, u), mix(s, r, u), v);
		out.push({ model: byWeight(list, rnd)!.model, x, y, yaw: rnd() * 360, scale: range(rnd, ...scale) });
	}
	return out;
}
