// A ring in local meters, convex or not (pure part). It is the boundary of a settlement (the plots, the fields, the alleys, the side roads,
// and the lamps stay in it, see settlement.ts), or the outline of a drawn compound (see drawn.ts).
import { boxOf, Grid } from "./footprints";
import { inside, segDist, simplifyRing } from "./shapes";

// The boundary is often drawn along a road, and not exactly at its edge: the front side of a plot can be this far out of it (meters).
export const EDGE = 5;

const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

// The area of a ring (square meters): positive when it is counterclockwise.
export const signed = (ring: number[][]) => ring.reduce((s, a, i) => s + cross(ring[0], a, ring[(i + 1) % ring.length]), 0) / 2;
export const ringArea = (ring: number[][]) => Math.abs(signed(ring));

// The segments a to b and p to q cross. Segments that only touch do not cross.
export const crossing = (a: number[], b: number[], p: number[], q: number[]) => cross(p, q, a) * cross(p, q, b) < 0 && cross(a, b, p) * cross(a, b, q) < 0;

// A ring as triangles (counterclockwise), for the tests that need convex rings. The ring does not cross itself.
export function triangles(ring: number[][]): number[][][] {
	const left = signed(ring) < 0 ? [...ring].reverse() : [...ring];
	const out: number[][][] = [];
	while (left.length > 3) {
		const n = left.length;
		const at = (i: number) => [left[(i + n - 1) % n], left[i], left[(i + 1) % n]];
		// An ear: a corner to the outside, with no other corner in its triangle.
		const ear = left.findIndex((_, i) => {
			const [a, b, c] = at(i);
			return cross(a, b, c) > 0 && !left.some((q) => q !== a && q !== b && q !== c && cross(a, b, q) >= 0 && cross(b, c, q) >= 0 && cross(c, a, q) >= 0);
		});
		if (ear >= 0) out.push(at(ear));
		left.splice(Math.max(0, ear), 1);
	}
	return [...out, left];
}

export class Boundary {
	readonly ring: number[][];
	// The radius of a circle with the same area.
	readonly size: number;
	// The sides of the ring, in parts of 16 m at most.
	readonly sides: number[][][] = [];
	private grid = new Grid<number[][]>(32);

	// `exact`: keep all the points.
	constructor(ring: number[][], exact = false) {
		this.ring = exact ? ring : simplifyRing(ring, 0.3);
		this.size = Math.sqrt(ringArea(this.ring) / Math.PI);
		this.ring.forEach((a, i) => {
			const b = this.ring[(i + 1) % this.ring.length];
			const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 16);
			const at = (k: number) => (k === n ? b : a.map((v, j) => v + ((b[j] - v) * k) / n));
			for (let k = 0; k < n; k++) this.sides.push([at(k), at(k + 1)]);
		});
		for (const s of this.sides) this.grid.add(boxOf(s), s);
	}

	// The distance from p to the farthest corner.
	reach(p: number[]): number {
		return this.ring.reduce((r, q) => Math.max(r, Math.hypot(q[0] - p[0], q[1] - p[1])), 0);
	}

	// The point is inside, or not more than `d` meters from the boundary.
	near([x, y]: number[], d = 0): boolean {
		return inside(this.ring, x, y) || (d > 0 && [...this.grid.near([x - d, y - d, x + d, y + d])].some(([a, b]) => segDist(x, y, a, b) <= d));
	}

	// The point is inside, and `d` meters or more from the boundary.
	deep([x, y]: number[], d: number): boolean {
		return inside(this.ring, x, y) && ![...this.grid.near([x - d, y - d, x + d, y + d])].some(([a, b]) => segDist(x, y, a, b) < d);
	}

	// The line p to q goes through the boundary.
	crosses(p: number[], q: number[]): boolean {
		return [...this.grid.near(boxOf([p, q]))].some(([a, b]) => crossing(a, b, p, q));
	}

	// All of a ring is inside: a corner is, and no side of the boundary goes through the ring.
	holds(ring: number[][]): boolean {
		const sides = [...this.grid.near(boxOf(ring))];
		return inside(this.ring, ring[0][0], ring[0][1]) && !ring.some((p, i) => sides.some(([a, b]) => crossing(a, b, p, ring[(i + 1) % ring.length])));
	}

	// A plot (its first two corners are the front side) is inside. Its front side can be out by EDGE.
	holdsPlot(quad: number[][]): boolean {
		if (this.holds(quad)) return true;
		const back = (a: number[], b: number[]) => {
			const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
			return a.map((v, i) => v + ((b[i] - v) * Math.min(EDGE, l / 2)) / l);
		};
		return this.holds([back(quad[0], quad[3]), back(quad[1], quad[2]), quad[2], quad[3]]);
	}
}
