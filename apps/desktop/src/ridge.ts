// Ridge tool (pure part): the crest lines of steep ridges near a point (or on the whole map), the zone around them, and the rocks on it
// (the rock placement and the scree of cliff.ts). A crest node is the highest point across its ridge, and the ground at `reach` meters
// on the two sides across the ridge is lower by the min flank slope or more. Local meters (x east, y north), yaw in degrees clockwise
// from north. Nodes as in cliff.ts. The same seed gives the same result.
import type { Terrain } from "./data";
import { DEFAULT_CLIFF, heightAt, placeRocks, type CliffKind, type CliffPlan, type CliffSettings, type RockModel, type ZoneFacing } from "./cliff";

export interface RidgeSettings extends CliffSettings {
	// The flank distance (meters). The ground at this distance on the two sides across the crest must be lower by tan(minSlope)
	// times this distance. `minSlope` is the min flank slope.
	reach: number;
	// The width (meters) of the zone around the crest line.
	width: number;
	// A ridge with a crest line shorter than this (meters, about) gets no rocks.
	minLength: number;
}

// The zone values come from tests on the Oregon map (4 m cells, rounded ridges between steep gullies): with 15 degrees at 60 m, the
// crest lines follow the spurs. With a larger slope or a shorter flank distance, only the short, sharp parts are found. With 10
// degrees at 30 m, the crest lines become wide.
export const DEFAULT_RIDGE: RidgeSettings = { ...DEFAULT_CLIFF, weights: { ...DEFAULT_CLIFF.weights }, radius: 150, minSlope: 15, reach: 60, width: 6, minLength: 50, screeWidth: 10 };

export interface RidgeZone {
	// The crest nodes and the zone nodes (the crest nodes are zone nodes too).
	crest: number[];
	zone: number[];
	// For each zone node: the yaw (degrees, 0 to 180) of the direction across the ridge, and the distance (meters) to its crest node.
	across: Map<number, number>;
	dist: Map<number, number>;
}

const rad = Math.PI / 180;
// The quick test uses 4 directions on the grid. The best of them is 22.5 degrees or less from the true direction across the ridge,
// so the measured slope is 0.92 times the true slope or more (cos 22.5 degrees).
const STEPS = [[1, 0], [1, 1], [0, 1], [-1, 1]];
const QUICK = 0.9;
// The directions across the ridge that the full test tries (in 180 degrees).
const TURNS = 16;

// The crest nodes within `radius` of p (or on the whole map when p is null), in ridges with a crest line of `minLength` meters or
// more (crest nodes up to 2 cells apart are one ridge). Connected: only the ridge of the crest node nearest to p. The zone is the
// nodes within half of `width` of the crest nodes.
export function ridgeZone(t: Terrain, p: number[] | null, s: RidgeSettings): RidgeZone {
	const out: RidgeZone = { crest: [], zone: [], across: new Map(), dist: new Map() };
	const k = Math.tan((Math.min(89.9, Math.max(0, s.minSlope)) * Math.PI) / 180);
	const n = Math.max(1, Math.round(s.reach / t.cell));
	const w = n * t.cell;
	const H = (c: number, r: number) => t.heights[(t.nrows - 1 - r) * t.ncols + c];
	let [c0, r0, c1, r1] = [0, 0, t.ncols - 1, t.nrows - 1];
	if (p) {
		const m = Math.ceil(s.radius / t.cell);
		const [pc, pr] = [Math.round(p[0] / t.cell), Math.round(p[1] / t.cell)];
		[c0, r0, c1, r1] = [Math.max(0, pc - m), Math.max(0, pr - m), Math.min(t.ncols - 1, pc + m), Math.min(t.nrows - 1, pr + m)];
	}
	// The crest nodes, with the yaw across the ridge.
	const crest = new Map<number, number>();
	for (let r = r0; r <= r1; r++) {
		for (let c = c0; c <= c1; c++) {
			const [x, y] = [c * t.cell, r * t.cell];
			if (p && Math.hypot(x - p[0], y - p[1]) > s.radius) continue;
			const h0 = H(c, r);
			let best = -Infinity;
			for (const [dx, dy] of STEPS) {
				const [ca, ra, cb, rb] = [c + dx * n, r + dy * n, c - dx * n, r - dy * n];
				if (Math.min(ca, cb, ra, rb) < 0 || Math.max(ca, cb) >= t.ncols || Math.max(ra, rb) >= t.nrows) continue;
				best = Math.max(best, Math.min(h0 - H(ca, ra), h0 - H(cb, rb)) / (Math.hypot(dx, dy) * w));
			}
			if (best < k * QUICK) continue;
			// The full test: the direction across the ridge with the largest drop on the two sides.
			let [score, yaw] = [-Infinity, 0];
			for (let a = 0; a < TURNS; a++) {
				const [ux, uy] = [Math.sin((a * Math.PI) / TURNS), Math.cos((a * Math.PI) / TURNS)];
				const [ha, hb] = [heightAt(t, x + ux * w, y + uy * w), heightAt(t, x - ux * w, y - uy * w)];
				if (ha === null || hb === null) continue;
				const v = Math.min(h0 - ha, h0 - hb) / w;
				if (v > score) [score, yaw] = [v, (a * 180) / TURNS];
			}
			if (score < k) continue;
			// A thin line: the node is the highest point across the ridge (one cell to each side).
			const [ux, uy] = [Math.sin(yaw * rad) * t.cell, Math.cos(yaw * rad) * t.cell];
			const [ha, hb] = [heightAt(t, x + ux, y + uy), heightAt(t, x - ux, y - uy)];
			if ((ha !== null && ha > h0) || (hb !== null && hb > h0)) continue;
			crest.set(r * t.ncols + c, yaw);
		}
	}
	// The ridges: crest nodes up to 2 cells apart (a gap of one node) are one ridge.
	const ridges: number[][] = [];
	const done = new Set<number>();
	for (const i of crest.keys()) {
		if (done.has(i)) continue;
		const g = [i];
		done.add(i);
		for (let q = 0; q < g.length; q++) {
			const [c, r] = [g[q] % t.ncols, Math.floor(g[q] / t.ncols)];
			for (let dr = -2; dr <= 2; dr++) {
				for (let dc = -2; dc <= 2; dc++) {
					const [cc, rr] = [c + dc, r + dr];
					const j = rr * t.ncols + cc;
					if (cc < 0 || rr < 0 || cc >= t.ncols || rr >= t.nrows || done.has(j) || !crest.has(j)) continue;
					done.add(j);
					g.push(j);
				}
			}
		}
		if (g.length * t.cell >= s.minLength) ridges.push(g);
	}
	let keep = ridges;
	if (p && s.connected && ridges.length) {
		const d = (i: number) => Math.hypot((i % t.ncols) * t.cell - p[0], Math.floor(i / t.ncols) * t.cell - p[1]);
		const near = ridges.map((g) => Math.min(...g.map(d)));
		keep = [ridges[near.indexOf(Math.min(...near))]];
	}
	// The zone: the nodes within half of the width of a crest node. Each node keeps its crest node.
	const half = Math.max(0, s.width / 2);
	const src = new Map<number, number>();
	const queue: number[] = [];
	for (const g of keep) {
		for (const i of g) {
			src.set(i, i);
			queue.push(i);
			out.crest.push(i);
		}
	}
	for (let q = 0; q < queue.length; q++) {
		const s0 = src.get(queue[q])!;
		const [c, r] = [queue[q] % t.ncols, Math.floor(queue[q] / t.ncols)];
		const [sc, sr] = [s0 % t.ncols, Math.floor(s0 / t.ncols)];
		for (let dr = -1; dr <= 1; dr++) {
			for (let dc = -1; dc <= 1; dc++) {
				const [cc, rr] = [c + dc, r + dr];
				const j = rr * t.ncols + cc;
				if (cc < 0 || rr < 0 || cc >= t.ncols || rr >= t.nrows || src.has(j) || Math.hypot(cc - sc, rr - sr) * t.cell > half) continue;
				src.set(j, s0);
				queue.push(j);
			}
		}
	}
	for (const [i, s0] of src) {
		out.zone.push(i);
		out.across.set(i, crest.get(s0)!);
		out.dist.set(i, Math.hypot((i % t.ncols) - (s0 % t.ncols), Math.floor(i / t.ncols) - Math.floor(s0 / t.ncols)) * t.cell);
	}
	return out;
}

// The ridge zone: the nodes near the crest first (with a random part, so that the rocks do not make lines). The long side of a rock
// goes along the ridge, and the front looks across the ridge to the lower side (on the crest: a random side). Scree on the two sides.
function ridgeFacing(t: Terrain, rz: RidgeZone): ZoneFacing {
	return {
		order: (rnd) => rz.zone.map((i) => [i, rz.dist.get(i)! + rnd() * t.cell]).sort((a, b) => a[1] - b[1]).map((x) => x[0]),
		face: (i, rnd) => {
			const yaw = rz.across.get(i)!;
			const [x, y] = [(i % t.ncols) * t.cell, Math.floor(i / t.ncols) * t.cell];
			const [ux, uy] = [Math.sin(yaw * rad) * t.cell, Math.cos(yaw * rad) * t.cell];
			const [ha, hb] = [heightAt(t, x + ux, y + uy), heightAt(t, x - ux, y - uy)];
			if (ha === null || hb === null || Math.abs(ha - hb) < 0.05) return yaw + (rnd() < 0.5 ? 180 : 0);
			return ha < hb ? yaw : yaw + 180;
		},
		screeAll: true,
	};
}

// The ridge plan at the point (null: the whole map). `rocks` and `stones` as in plan (cliff.ts).
export function ridgePlan(t: Terrain, p: number[] | null, s: RidgeSettings, rocks: (RockModel & { kind: CliffKind })[], stones: RockModel[], limit = 5000): CliffPlan {
	const rz = ridgeZone(t, s.whole ? null : p, s);
	return { ...placeRocks(t, rz.zone, ridgeFacing(t, rz), s, rocks, stones, limit), crest: rz.crest };
}
