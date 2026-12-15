// Ground areas without clutter, as in the game: road bands (the road width along the road line) and the roadway LOD of objects.
// The road segments and the objects go into a grid of buckets, so each clutter point checks only the parts near it. An object keeps its
// transform and the roadway triangles of its model (model x and z): the point goes into model space for the check, so a new grid
// costs one step for each object, not one for each triangle. Each model has a grid of its triangles (model x and z, TRI_CELL meters):
// a rock has about 3000 roadway triangles (all sides of the rock), and a check of all of them for each clutter point was too slow.
import { segDist } from "./shapes";

const BUCKET = 16;
// A roadway surface deeper than this under the terrain does not cut the clutter (meters).
const CUT_BELOW = 0.3;
// Cell size of the triangle grid of a model (meters, model x and z).
const TRI_CELL = 2;

interface TriGrid {
	x0: number;
	z0: number;
	nx: number;
	nz: number;
	// The triangles that touch each cell (cell index i * nz + j).
	cells: number[][];
}
// One grid for each roadway array (the objects of one model share the array).
const triGrids = new WeakMap<number[][][], TriGrid>();
function triGrid(tris: number[][][]): TriGrid {
	let g = triGrids.get(tris);
	if (g) return g;
	let [x0, z0, x1, z1] = [Infinity, Infinity, -Infinity, -Infinity];
	for (const tri of tris) for (const c of tri) [x0, z0, x1, z1] = [Math.min(x0, c[0]), Math.min(z0, c[1]), Math.max(x1, c[0]), Math.max(z1, c[1])];
	if (!tris.length) [x0, z0, x1, z1] = [0, 0, 0, 0];
	const [nx, nz] = [Math.floor((x1 - x0) / TRI_CELL) + 1, Math.floor((z1 - z0) / TRI_CELL) + 1];
	const cells: number[][] = Array.from({ length: nx * nz }, () => []);
	tris.forEach((tri, k) => {
		const xs = tri.map((c) => Math.floor((c[0] - x0) / TRI_CELL));
		const zs = tri.map((c) => Math.floor((c[1] - z0) / TRI_CELL));
		for (let i = Math.min(...xs); i <= Math.max(...xs); i++) for (let j = Math.min(...zs); j <= Math.max(...zs); j++) cells[i * nz + j].push(k);
	});
	g = { x0, z0, nx, nz, cells };
	triGrids.set(tris, g);
	return g;
}

type Part = { seg: number[][]; r: number } | { t: number[]; tris: number[][][]; h?: number[][]; id: number };

export class CutGrid {
	private grid = new Map<number, Part[]>();
	size = 0;

	private put(p: Part, x0: number, y0: number, x1: number, y1: number) {
		for (let i = Math.floor(x0 / BUCKET); i <= Math.floor(x1 / BUCKET); i++) {
			for (let j = Math.floor(y0 / BUCKET); j <= Math.floor(y1 / BUCKET); j++) {
				const k = i * 65536 + j;
				const list = this.grid.get(k);
				if (list) list.push(p);
				else this.grid.set(k, [p]);
			}
		}
		this.size++;
	}

	// A band of half width r along the segment a-b (local meters).
	segment(a: number[], b: number[], r: number) {
		this.put({ seg: [a, b], r }, Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r);
	}

	// An object with the transform t[i..i+12] (see store.ts) and the roadway triangles of its model. `radius`: the largest distance of a
	// triangle corner from the model center, in meters at scale 1.
	// `h`: the height (model y) of each triangle corner, for surfaceAt. `id`: the object ID.
	object(t: ArrayLike<number>, i: number, tris: number[][][], radius: number, h?: number[][], id = -1) {
		const r = radius * Math.hypot(t[i], t[i + 1], t[i + 2]);
		const [x, y] = [t[i + 9], t[i + 11]];
		this.put({ t: Array.from({ length: 12 }, (_, k) => t[i + k]), tris, h, id }, x - r, y - r, x + r, y + r);
	}

	// The height of the highest roadway surface at a point (local meters), or null. The objects in `skip` do not count.
	// shortcut: the point goes into model space as for an upright object; a tilted object gives a small error. Good for snapping.
	surfaceAt(x: number, y: number, skip?: Set<number>): number | null {
		let best: number | null = null;
		for (const p of this.grid.get(Math.floor(x / BUCKET) * 65536 + Math.floor(y / BUCKET)) ?? []) {
			if ("seg" in p || !p.h || skip?.has(p.id)) continue;
			const t = p.t;
			const [dx, dy] = [x - t[9], y - t[11]];
			const mx = (dx * t[0] + dy * t[2]) / (t[0] * t[0] + t[2] * t[2] || 1);
			const mz = (dx * t[6] + dy * t[8]) / (t[6] * t[6] + t[8] * t[8] || 1);
			const g = triGrid(p.tris);
			const [ci, cj] = [Math.floor((mx - g.x0) / TRI_CELL), Math.floor((mz - g.z0) / TRI_CELL)];
			if (ci < 0 || cj < 0 || ci >= g.nx || cj >= g.nz) continue;
			for (const k of g.cells[ci * g.nz + cj]) {
				const w = barycentric(p.tris[k], mx, mz);
				if (!w) continue;
				const my = w[0] * p.h[k][0] + w[1] * p.h[k][1] + w[2] * p.h[k][2];
				const z = t[10] + t[1] * mx + t[4] * my + t[7] * mz;
				if (best === null || z > best) best = z;
			}
		}
		return best;
	}

	// True when the point is on a road band or a roadway triangle. With `ground` (the terrain height there), a roadway triangle that is
	// more than CUT_BELOW meters under the ground does not count: the buried part of a rock (cliff tool) is not a surface, and the game
	// shows the clutter on the terrain above it.
	has(x: number, y: number, ground?: number | null): boolean {
		const list = this.grid.get(Math.floor(x / BUCKET) * 65536 + Math.floor(y / BUCKET));
		if (!list) return false;
		for (const p of list) {
			if ("seg" in p) {
				if (segDist(x, y, p.seg[0], p.seg[1]) <= p.r) return true;
			} else {
				// Model x and z from above: the side axis (t 0, 2) and the front axis (t 6, 8), each divided by its length squared.
				const t = p.t;
				const [dx, dy] = [x - t[9], y - t[11]];
				const mx = (dx * t[0] + dy * t[2]) / (t[0] * t[0] + t[2] * t[2] || 1);
				const mz = (dx * t[6] + dy * t[8]) / (t[6] * t[6] + t[8] * t[8] || 1);
				const g = triGrid(p.tris);
				const [ci, cj] = [Math.floor((mx - g.x0) / TRI_CELL), Math.floor((mz - g.z0) / TRI_CELL)];
				if (ci < 0 || cj < 0 || ci >= g.nx || cj >= g.nz) continue;
				for (const k of g.cells[ci * g.nz + cj]) {
					const tri = p.tris[k];
					if (ground == null || !p.h) {
						if (inTriangle(tri, mx, mz)) return true;
						continue;
					}
					const w = barycentric(tri, mx, mz);
					if (!w) continue;
					const my = w[0] * p.h[k][0] + w[1] * p.h[k][1] + w[2] * p.h[k][2];
					if (t[10] + t[1] * mx + t[4] * my + t[7] * mz >= ground - CUT_BELOW) return true;
				}
			}
		}
		return false;
	}
}

// The weights of the corners for a point inside the triangle (or on its edge), else null.
export function barycentric([a, b, c]: number[][], x: number, y: number): number[] | null {
	const d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
	if (Math.abs(d) < 1e-12) return null;
	const u = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / d;
	const v = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / d;
	const e = -1e-9;
	return u >= e && v >= e && 1 - u - v >= e ? [u, v, 1 - u - v] : null;
}

// The point is inside the triangle or on its edge (either winding).
export function inTriangle([a, b, c]: number[][], x: number, y: number): boolean {
	const d1 = (x - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (y - b[1]);
	const d2 = (x - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (y - c[1]);
	const d3 = (x - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (y - a[1]);
	return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}
