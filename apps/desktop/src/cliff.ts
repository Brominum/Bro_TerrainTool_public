// Cliff tool (pure part): the steep ground near a point (the zone), cliff rocks on it, and scree stones below it.
// The cliff rocks are the classes with the display names "Long Rock (type)", "Tall Rock (type)", "Rock (type)", and "Flat Rock (type)".
// The scree stones are the stones and the stone clusters of the same type (for example "Medium Stone (Limestone)").
// Local meters (x east, y north), yaw in degrees clockwise from north. Node (c, r) of the terrain is at (c * cell, r * cell); row 0 is
// the south row. A zone is a list of node indices (r * ncols + c). The same seed gives the same result.
import type { Terrain } from "./data";
import { weighted } from "./settlement";
import { random } from "./shapes";
import { axes, upAngles } from "./transform";

export type CliffKind = "long" | "tall" | "rock" | "flat";
export const CLIFF_KINDS: CliffKind[] = ["long", "tall", "rock", "flat"];
export const KIND_LABEL: Record<CliffKind, string> = { long: "Long Rock", tall: "Tall Rock", rock: "Rock", flat: "Flat Rock" };
const KIND_OF: Record<string, CliffKind> = { "long rock": "long", "tall rock": "tall", rock: "rock", "flat rock": "flat" };
const CLIFF_NAME = /^(Long Rock|Tall Rock|Rock|Flat Rock) \((.+)\)$/i;
const SCREE_NAME = /^(?:Cluster of (?:Big|Small) Stones|(?:Big|Medium|Small|Large|Tiny) Stone|(?:Small|Large) Boulders) \((.+)\)$/i;

// Models are the keys of the model list (see modeltree.ts): the file name, or the game path when the file name is in more than one
// folder. A model that is not in the model list (or no model scan yet) has its game path in lower case.
export interface RockSet {
	cliffs: { model: string; kind: CliffKind }[];
	scree: string[];
}

// A rock model at scale 1: the size (x, y, z: right, up, forward) and the height of its lowest point above the TB text position.
export interface RockModel {
	model: string;
	weight: number;
	size: number[];
	base: number;
}

export interface CliffSettings {
	// The rock type (the text in the brackets of the display name).
	type: string;
	// The zone: the nodes within the radius with this slope (degrees) or more. Connected: only the steep area at the point.
	// Whole: all the steep ground of the map (no point, no radius). Each steep area must be minArea m² or more.
	radius: number;
	minSlope: number;
	connected: boolean;
	whole: boolean;
	minArea: number;
	// The weight of each rock kind (0: not used).
	weights: Record<CliffKind, number>;
	// A rock covers its footprint times this value (less than 1: the rocks overlap more).
	spacing: number;
	scale: [number, number];
	// Random turn (degrees). The long axis of a rock goes along the slope contour; the front (z axis) looks down the slope.
	turn: number;
	// Turn the front by 180 degrees (to the slope), and a random turn of 180 degrees for each rock.
	flip: boolean;
	randomFlip: boolean;
	// The rock bottom goes below the lowest ground under its footprint by this part of its height (plus or minus the random part).
	sink: number;
	sinkVary: number;
	// The part (0 to 1) of the slope that the rocks lean with (the bottom goes onto the ground).
	tilt: number;
	// The part (0 to 1) of the way that the rocks lean back into the slope (1: the uphill side of the rock is on the ground), plus
	// or minus the random part. Tilt and lean add.
	lean: number;
	leanVary: number;
	// Roll (degrees) around the front axis of each rock after the lean, plus or minus the random part. Positive lowers the right side.
	roll: number;
	rollVary: number;
	// Scree: stones on the lower ground within `screeWidth` meters of the zone, `screeDensity` stones for each 100 m² at the zone
	// (fewer to the far edge).
	scree: boolean;
	screeWidth: number;
	screeDensity: number;
	screeScale: [number, number];
	screeSink: number;
	// Mask: the palette index of the zone and of the scree area (-1: no paint), the margin around them (meters), and the satellite
	// image from the mask under them.
	cliffColor: number;
	screeColor: number;
	margin: number;
	sat: boolean;
	seed: number;
}

export const DEFAULT_CLIFF: CliffSettings = {
	type: "Limestone",
	radius: 100,
	minSlope: 40,
	connected: true,
	whole: false,
	minArea: 0,
	weights: { long: 3, tall: 2, rock: 2, flat: 1 },
	spacing: 0.8,
	scale: [0.8, 1.2],
	turn: 15,
	flip: false,
	randomFlip: false,
	sink: 0.15,
	sinkVary: 0.05,
	tilt: 0,
	lean: 0,
	leanVary: 0,
	roll: 0,
	rollVary: 0,
	scree: true,
	screeWidth: 15,
	screeDensity: 3,
	screeScale: [0.7, 1.3],
	screeSink: 0.2,
	cliffColor: -1,
	screeColor: -1,
	margin: 2,
	sat: true,
	seed: 1,
};

// One rock or stone. z is the height of the TB text position above the terrain at (x, y). ring: the footprint corners.
export interface RockPlace {
	model: string;
	x: number;
	y: number;
	yaw: number;
	pitch: number;
	roll: number;
	scale: number;
	z: number;
	ring: number[][];
}

export interface CliffPlan {
	zone: number[];
	// The crest line of a ridge plan (see ridge.ts).
	crest?: number[];
	scree: number[];
	rocks: RockPlace[];
	stones: RockPlace[];
	// True when the plan stopped at the object limit.
	truncated: boolean;
}

// The model name of a game path: the path in lower case, with the .p3d extension.
const key = (path: string) => path.replace(/\//g, "\\").replace(/^\\+/, "").toLowerCase().replace(/(\.p3d)?$/, ".p3d");

// The rock sets by type from catalog entries (class, display name, category, subcategory, model path). Only the types with cliff rocks.
// `find` gives the model list key of a model path (keyFinder in modeltree.ts), so that the rocks of the tool and the rocks from the
// model list are the same models in the object store.
export function rockSets(entries: string[][], find?: (path: string) => string | undefined): Map<string, RockSet> {
	const name = (path: string) => find?.(path) ?? key(path);
	const out = new Map<string, RockSet>();
	const get = (type: string) => out.get(type) ?? out.set(type, { cliffs: [], scree: [] }).get(type)!;
	for (const [, label, , , path] of entries) {
		if (!label || !path) continue;
		const c = CLIFF_NAME.exec(label);
		if (c) {
			const set = get(c[2]);
			if (!set.cliffs.some((x) => x.model === name(path))) set.cliffs.push({ model: name(path), kind: KIND_OF[c[1].toLowerCase()] });
			continue;
		}
		const s = SCREE_NAME.exec(label);
		if (s && !get(s[1]).scree.includes(name(path))) get(s[1]).scree.push(name(path));
	}
	return new Map([...out].filter(([, v]) => v.cliffs.length).sort((a, b) => a[0].localeCompare(b[0])));
}

const nodeH = (t: Terrain, c: number, r: number) => t.heights[(t.nrows - 1 - r) * t.ncols + c];

// The terrain gradient (height change for each meter to the east and to the north) at a node.
export function gradient(t: Terrain, c: number, r: number): number[] {
	const [c0, c1] = [Math.max(0, c - 1), Math.min(t.ncols - 1, c + 1)];
	const [r0, r1] = [Math.max(0, r - 1), Math.min(t.nrows - 1, r + 1)];
	return [(nodeH(t, c1, r) - nodeH(t, c0, r)) / ((c1 - c0) * t.cell || 1), (nodeH(t, c, r1) - nodeH(t, c, r0)) / ((r1 - r0) * t.cell || 1)];
}

// The mean gradient of the nodes within n nodes of a node (a smooth direction down the slope).
function meanGradient(t: Terrain, c: number, r: number, n: number): number[] {
	let [gx, gy] = [0, 0];
	for (let dr = -n; dr <= n; dr++) {
		for (let dc = -n; dc <= n; dc++) {
			const [cc, rr] = [c + dc, r + dr];
			if (cc < 0 || rr < 0 || cc >= t.ncols || rr >= t.nrows) continue;
			const g = gradient(t, cc, rr);
			gx += g[0];
			gy += g[1];
		}
	}
	return [gx, gy];
}

// The terrain height at a point (bilinear, as Viewer.heightAt), or null outside.
export function heightAt(t: Terrain, x: number, y: number): number | null {
	const [fx, fy] = [x / t.cell, y / t.cell];
	if (fx < 0 || fy < 0 || fx > t.ncols - 1 || fy > t.nrows - 1) return null;
	const x0 = Math.min(Math.floor(fx), t.ncols - 2);
	const y0 = Math.min(Math.floor(fy), t.nrows - 2);
	const [ax, ay] = [fx - x0, fy - y0];
	return (nodeH(t, x0, y0) * (1 - ax) + nodeH(t, x0 + 1, y0) * ax) * (1 - ay) + (nodeH(t, x0, y0 + 1) * (1 - ax) + nodeH(t, x0 + 1, y0 + 1) * ax) * ay;
}

// The nodes within `radius` of p (or of the whole map when p is null) with a slope of `minSlope` degrees or more, in steep areas
// (8 neighbors touch) of `minArea` m² or more. Connected: only the steep area of the steep node nearest to p.
export function steepZone(t: Terrain, p: number[] | null, radius: number, minSlope: number, connected: boolean, minArea = 0): number[] {
	const k = Math.tan((Math.min(89.9, Math.max(0, minSlope)) * Math.PI) / 180);
	let [c0, r0, c1, r1] = [0, 0, t.ncols - 1, t.nrows - 1];
	if (p) {
		const n = Math.ceil(radius / t.cell);
		const [pc, pr] = [Math.round(p[0] / t.cell), Math.round(p[1] / t.cell)];
		[c0, r0, c1, r1] = [Math.max(0, pc - n), Math.max(0, pr - n), Math.min(t.ncols - 1, pc + n), Math.min(t.nrows - 1, pr + n)];
	}
	// 1: steep, 2: in an area that is done.
	const w = c1 - c0 + 1;
	const flag = new Uint8Array(Math.max(0, w * (r1 - r0 + 1)));
	let [start, best] = [-1, Infinity];
	for (let r = r0; r <= r1; r++) {
		for (let c = c0; c <= c1; c++) {
			const d = p ? Math.hypot(c * t.cell - p[0], r * t.cell - p[1]) : 0;
			if (p && d > radius) continue;
			if (Math.hypot(...gradient(t, c, r)) < k) continue;
			flag[(r - r0) * w + c - c0] = 1;
			if (d < best) [start, best] = [(r - r0) * w + c - c0, d];
		}
	}
	const out: number[] = [];
	if (start < 0) return out;
	const minNodes = minArea / (t.cell * t.cell);
	const area: number[] = [];
	// Flood fill one steep area from the local index j. Keep it when it is large enough.
	const fill = (j: number) => {
		area.length = 0;
		area.push(j);
		flag[j] = 2;
		for (let q = 0; q < area.length; q++) {
			const [c, r] = [area[q] % w, Math.floor(area[q] / w)];
			for (let dr = -1; dr <= 1; dr++) {
				for (let dc = -1; dc <= 1; dc++) {
					const [cc, rr] = [c + dc, r + dr];
					const i = rr * w + cc;
					if (cc < 0 || rr < 0 || cc >= w || i >= flag.length || flag[i] !== 1) continue;
					flag[i] = 2;
					area.push(i);
				}
			}
		}
		if (area.length >= minNodes) for (const i of area) out.push((Math.floor(i / w) + r0) * t.ncols + (i % w) + c0);
	};
	if (connected && p) fill(start);
	else for (let j = 0; j < flag.length; j++) if (flag[j] === 1) fill(j);
	return out;
}

const rad = Math.PI / 180;

// A rock at (x, y): its footprint, the lean, and the height. tilt: the part of the slope that the rock leans with (down the slope);
// lean: the part of the way to lean back into the slope (up the slope). The bottom corners go `sink` times the rock height below the
// ground under them. turn: a roll (degrees) around the front axis after the lean. Null outside the terrain.
function put(t: Terrain, m: RockModel, x: number, y: number, yaw: number, scale: number, tilt: number, lean: number, sink: number, turn = 0): RockPlace | null {
	const a = yaw * rad;
	const [aside, dir] = [[Math.cos(a), -Math.sin(a)], [Math.sin(a), Math.cos(a)]];
	const [hx, hz] = [(m.size[0] / 2) * scale, (m.size[2] / 2) * scale];
	// shortcut: the footprint does not include the lean. Use the rotated box if leaning rocks get too much or too little space.
	const ring = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => [x + aside[0] * hx * u + dir[0] * hz * v, y + aside[1] * hx * u + dir[1] * hz * v]);
	const h0 = heightAt(t, x, y);
	if (h0 === null) return null;
	let [pitch, roll] = [0, 0];
	const [gx, gy] = gradient(t, Math.round(x / t.cell), Math.round(y / t.cell));
	const g = Math.hypot(gx, gy);
	if ((tilt > 0 || lean > 0) && g > 1e-6) {
		// The up axis turns in the vertical plane of the slope: up the slope by phi (lean back), down the slope by the slope angle (tilt).
		const slope = Math.atan(g);
		const phi = Math.max(-85 * rad, Math.min(85 * rad, lean * (Math.PI / 2 - slope) - tilt * slope));
		const u = upAngles(yaw, [(gx / g) * Math.sin(phi), Math.cos(phi), (gy / g) * Math.sin(phi)]);
		[pitch, roll] = [u.pitch, u.roll];
	}
	roll += turn;
	// The bottom corners of the turned box (x east, up, north from the TB text position). The lowest height of the TB text position
	// that puts all of them on or below the ground.
	const ax = axes(yaw, pitch, roll, scale);
	let top = Infinity;
	for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, 0]]) {
		const o = [0, 1, 2].map((k) => ax[k] * (m.size[0] / 2) * u + ax[3 + k] * m.base + ax[6 + k] * (m.size[2] / 2) * v);
		const h = heightAt(t, x + o[0], y + o[2]);
		if (h === null) return null;
		top = Math.min(top, h - o[1]);
	}
	const z = top - Math.max(0, sink) * m.size[1] * scale - h0;
	return { model: m.model, x, y, yaw: ((yaw % 360) + 360) % 360, pitch, roll, scale, z, ring };
}

// Mark the zone nodes under the footprint of a rock (times `spacing`) as covered.
function cover(t: Terrain, pl: RockPlace, m: RockModel, spacing: number, zone: Set<number>, covered: Set<number>) {
	const a = pl.yaw * rad;
	const [aside, dir] = [[Math.cos(a), -Math.sin(a)], [Math.sin(a), Math.cos(a)]];
	const [hx, hz] = [(m.size[0] / 2) * pl.scale * spacing, (m.size[2] / 2) * pl.scale * spacing];
	const n = Math.ceil(Math.hypot(hx, hz) / t.cell);
	const [c0, r0] = [Math.round(pl.x / t.cell), Math.round(pl.y / t.cell)];
	for (let r = r0 - n; r <= r0 + n; r++) {
		for (let c = c0 - n; c <= c0 + n; c++) {
			const i = r * t.ncols + c;
			if (c < 0 || r < 0 || c >= t.ncols || r >= t.nrows || !zone.has(i)) continue;
			const [dx, dy] = [c * t.cell - pl.x, r * t.cell - pl.y];
			if (Math.abs(dx * aside[0] + dy * aside[1]) <= hx && Math.abs(dx * dir[0] + dy * dir[1]) <= hz) covered.add(i);
		}
	}
}

// How the rocks of a zone face, and the order of the zone nodes. A cliff zone uses the slope; a ridge zone uses the ridge (see ridge.ts).
export interface ZoneFacing {
	// The zone nodes in the order that they get rocks.
	order: (rnd: () => number) => number[];
	// The yaw (degrees) that the front of a rock at the node looks to, before the flips and the random turn.
	face: (i: number, rnd: () => number) => number;
	// Scree. False: only down the slope of the zone node, and not on steep ground (a cliff). True: to all lower ground, also on steep
	// ground (the two sides of a ridge).
	screeAll: boolean;
}

// The cliff zone: the steepest nodes first (with a random part, so that the rocks do not make lines), and the front down the slope.
function cliffFacing(t: Terrain, zone: number[]): ZoneFacing {
	return {
		order: (rnd) => zone.map((i) => [i, Math.hypot(...gradient(t, i % t.ncols, Math.floor(i / t.ncols))) * (0.85 + 0.3 * rnd())]).sort((a, b) => b[1] - a[1]).map((x) => x[0]),
		face: (i, rnd) => {
			const [gx, gy] = meanGradient(t, i % t.ncols, Math.floor(i / t.ncols), 2);
			return gx || gy ? Math.atan2(-gx, -gy) / rad : rnd() * 360;
		},
		screeAll: false,
	};
}

// The cliff plan at the point (null: the whole map). `rocks`: the cliff rocks of the type with their kind; `stones`: the scree stones of the type.
export function plan(t: Terrain, p: number[] | null, s: CliffSettings, rocks: (RockModel & { kind: CliffKind })[], stones: RockModel[], limit = 5000): CliffPlan {
	const zone = steepZone(t, s.whole ? null : p, s.radius, s.minSlope, s.connected, s.minArea);
	return placeRocks(t, zone, cliffFacing(t, zone), s, rocks, stones, limit);
}

// The rocks on the zone, and the scree stones below it.
export function placeRocks(t: Terrain, zone: number[], f: ZoneFacing, s: CliffSettings, rocks: (RockModel & { kind: CliffKind })[], stones: RockModel[], limit = 5000): CliffPlan {
	const rnd = random(s.seed);
	const out: CliffPlan = { zone, scree: [], rocks: [], stones: [], truncated: false };
	const inZone = new Set(zone);
	const between = (v: [number, number]) => v[0] + (v[1] - v[0]) * rnd();
	// The weight of a kind goes to its models in equal parts.
	const list = rocks.map((m) => ({ model: m.model, weight: (s.weights[m.kind] ?? 0) / rocks.filter((x) => x.kind === m.kind).length, info: m })).filter((w) => w.weight > 0);
	if (list.length && zone.length) {
		const order = f.order(rnd);
		const covered = new Set<number>();
		for (const i of order) {
			if (covered.has(i)) continue;
			if (out.rocks.length >= limit) {
				out.truncated = true;
				break;
			}
			covered.add(i);
			const m = weighted(list, rnd)!.info;
			const [c, r] = [i % t.ncols, Math.floor(i / t.ncols)];
			const face = f.face(i, rnd);
			const flip = s.flip !== (s.randomFlip && rnd() < 0.5);
			const yaw = face + (m.size[0] >= m.size[2] ? 0 : 90) + (flip ? 180 : 0) + (rnd() * 2 - 1) * s.turn;
			const scale = between(s.scale);
			const sink = s.sink + (rnd() * 2 - 1) * s.sinkVary;
			const lean = Math.max(0, Math.min(1, s.lean + (rnd() * 2 - 1) * s.leanVary));
			// The random part of the roll uses the random numbers only when it is on, so that the plans without it do not change.
			const roll = s.roll + (s.rollVary ? (rnd() * 2 - 1) * s.rollVary : 0);
			const pl = put(t, m, (c + rnd() - 0.5) * t.cell, (r + rnd() - 0.5) * t.cell, yaw, scale, s.tilt, lean, sink, roll);
			if (!pl) continue;
			out.rocks.push(pl);
			cover(t, pl, m, Math.max(0.1, s.spacing), inZone, covered);
		}
	}
	const sl = stones.filter((m) => m.weight > 0).map((m) => ({ model: m.model, weight: m.weight, info: m }));
	if (s.scree && sl.length && zone.length && s.screeWidth > 0) {
		// From the zone to the nodes below it that are not steep, up to the scree width. Each node keeps the zone node that it came from.
		const steep = Math.tan((Math.min(89.9, Math.max(0, s.minSlope)) * Math.PI) / 180);
		const from = new Map<number, number>(zone.map((i) => [i, i]));
		const queue = [...zone];
		const dist = new Map<number, number>();
		for (let q = 0; q < queue.length; q++) {
			const src = from.get(queue[q])!;
			const [c, r] = [queue[q] % t.ncols, Math.floor(queue[q] / t.ncols)];
			const [sc, sr] = [src % t.ncols, Math.floor(src / t.ncols)];
			for (let dr = -1; dr <= 1; dr++) {
				for (let dc = -1; dc <= 1; dc++) {
					const [cc, rr] = [c + dc, r + dr];
					const j = rr * t.ncols + cc;
					if (cc < 0 || rr < 0 || cc >= t.ncols || rr >= t.nrows || from.has(j)) continue;
					// Not higher than the zone node. A cliff: only down the slope of the zone node (not over the top edge), and not on the steep face.
					const d = Math.hypot(cc - sc, rr - sr) * t.cell;
					if (d > s.screeWidth || nodeH(t, cc, rr) > nodeH(t, sc, sr) + 0.1) continue;
					if (!f.screeAll) {
						const [gx, gy] = gradient(t, sc, sr);
						if ((cc - sc) * -gx + (rr - sr) * -gy <= 0 || Math.hypot(...gradient(t, cc, rr)) >= steep) continue;
					}
					from.set(j, src);
					dist.set(j, d);
					queue.push(j);
					out.scree.push(j);
				}
			}
		}
		const area = t.cell * t.cell;
		for (const j of out.scree) {
			// Twice the density at the zone, none at the far edge: the mean is the density.
			const e = (s.screeDensity / 100) * area * 2 * (1 - dist.get(j)! / s.screeWidth);
			const [c, r] = [j % t.ncols, Math.floor(j / t.ncols)];
			for (let n = Math.floor(e + rnd()); n > 0; n--) {
				if (out.stones.length >= limit * 4) {
					out.truncated = true;
					break;
				}
				const m = weighted(sl, rnd)!.info;
				const pl = put(t, m, (c + rnd() - 0.5) * t.cell, (r + rnd() - 0.5) * t.cell, rnd() * 360, between(s.screeScale), 1, 0, s.screeSink);
				if (pl) out.stones.push(pl);
			}
		}
	}
	return out;
}

// Rectangles (local meters) that cover the cells of the nodes, one for each run of nodes in a row, grown by the margin.
export function nodeRuns(t: Terrain, nodes: number[], margin: number): number[][][] {
	const rows = new Map<number, number[]>();
	for (const i of nodes) {
		const r = Math.floor(i / t.ncols);
		(rows.get(r) ?? rows.set(r, []).get(r)!).push(i % t.ncols);
	}
	const out: number[][][] = [];
	for (const [r, cs] of rows) {
		cs.sort((a, b) => a - b);
		const [y0, y1] = [(r - 0.5) * t.cell - margin, (r + 0.5) * t.cell + margin];
		for (let k = 0; k < cs.length; ) {
			let e = k;
			while (e + 1 < cs.length && cs[e + 1] === cs[e] + 1) e++;
			const [x0, x1] = [(cs[k] - 0.5) * t.cell - margin, (cs[e] + 0.5) * t.cell + margin];
			out.push([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]);
			k = e + 1;
		}
	}
	return out;
}

// The outline of the cells of the nodes: the cell sides without a node of the set on the other side (line segments, local meters).
export function nodeEdges(t: Terrain, nodes: number[]): number[][][] {
	const set = new Set(nodes);
	const h = t.cell / 2;
	const out: number[][][] = [];
	for (const i of nodes) {
		const [c, r] = [i % t.ncols, Math.floor(i / t.ncols)];
		const [x, y] = [c * t.cell, r * t.cell];
		if (c === 0 || !set.has(i - 1)) out.push([[x - h, y - h], [x - h, y + h]]);
		if (c === t.ncols - 1 || !set.has(i + 1)) out.push([[x + h, y - h], [x + h, y + h]]);
		if (r === 0 || !set.has(i - t.ncols)) out.push([[x - h, y - h], [x + h, y - h]]);
		if (r === t.nrows - 1 || !set.has(i + t.ncols)) out.push([[x - h, y + h], [x + h, y + h]]);
	}
	return out;
}
