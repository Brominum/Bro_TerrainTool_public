// Shapes: polylines, polygons, and points in local meters (x east, y north). A polyline can be a spline that generates objects.
// The shapes are in the object store and in the project file. Pure functions here; the 3D editing is in shapeview.ts.
import type { PowerSettings } from "./powerline";

export type ShapeKind = "line" | "polygon" | "point";

// Objects along a polyline. Spacing in meters; `useLength`: the spacing is the model length (fences, walls).
export interface SplineSettings {
	preset: string;
	model: string;
	spacing: number;
	useLength: boolean;
	// Yaw offset in degrees, side offset in meters, and a second row on the other side (runway lights).
	yaw: number;
	side: number;
	twoRows: boolean;
	// Random position change in meters (along and across the line).
	jitter: number;
	// Pitch follows the terrain along the line.
	conform: boolean;
	seed: number;
}

export interface Shape {
	id: number;
	kind: ShapeKind;
	name: string;
	// The SHP export writes one file for each group (for example "roads" gives roads.shp).
	group: string;
	points: number[][];
	// Properties for the DBF (for example ID = 1 for a road of RoadsLib.cfg).
	props: [string, string][];
	// A smooth curve (Catmull-Rom) through the points. A closed polyline joins its last point to its first.
	smooth: boolean;
	closed: boolean;
	// Rows of objects along the line (for example street lights and mile markers). Each row has its own settings.
	splines?: SplineSettings[];
	// Power lines: poles along the line and wires between them (see powerline.ts). A line can have rows and power lines together.
	powers?: PowerSettings[];
	// Old project files: one row and one power line. upgradeShape moves them to splines and powers.
	spline?: SplineSettings;
	power?: PowerSettings;
	// The fill entry (ObjectStore.fills) of the generated objects.
	fill?: number;
	deleted?: boolean;
}

export const PRESETS: Record<string, Partial<SplineSettings>> = {
	Fence: { spacing: 4, useLength: true, yaw: 0, side: 0, twoRows: false, jitter: 0, conform: true },
	"Runway lights": { spacing: 30, useLength: false, yaw: 0, side: 23, twoRows: true, jitter: 0, conform: false },
	"Runway line": { spacing: 1, useLength: false, yaw: 0, side: 0, twoRows: false, jitter: 0, conform: true },
	"Street lights": { spacing: 35, useLength: false, yaw: 0, side: 5, twoRows: false, jitter: 0, conform: false },
	// One mile is 1609.344 m.
	"Mile markers": { spacing: 1609.344, useLength: false, yaw: 0, side: 4, twoRows: false, jitter: 0, conform: false },
	Custom: {},
};

export function newSpline(preset = "Fence", model = ""): SplineSettings {
	return { preset, model, spacing: 4, useLength: true, yaw: 0, side: 0, twoRows: false, jitter: 0, conform: true, seed: 1, ...PRESETS[preset] };
}

// Move the old single row and power line of a shape (project files before Nov 2026) to the lists. Changes the shape and returns it.
export function upgradeShape(s: Shape): Shape {
	if (s.spline) s.splines = [...(s.splines ?? []), s.spline];
	if (s.power) s.powers = [...(s.powers ?? []), s.power];
	delete s.spline;
	delete s.power;
	return s;
}

// A point (local meters) as a pixel position of an image of the full map (row 0 is the north row). `map`: the map size in meters.
// The mask and the satellite image can have different sizes: use the size of the image that gets the paint.
export function toPixel(p: number[], map: [number, number], image: { width: number; height: number }): number[] {
	return [(p[0] / map[0]) * image.width, ((map[1] - p[1]) / map[1]) * image.height];
}

// The line through the points of a shape. Smooth: centripetal Catmull-Rom with about `step` meters between the samples. Closed: back to
// the start. The centripetal form does not make loops or spikes where long and short segments meet (imported roads have both).
// `seg` (optional) gets the number of the point segment of each sample (the last sample is in the last segment).
export function curve(s: Pick<Shape, "points" | "smooth" | "closed" | "kind">, step = 2, seg?: number[]): number[][] {
	const p = s.points;
	const closed = s.closed || s.kind === "polygon";
	if (!s.smooth || p.length < 3) {
		const out = closed && s.kind === "line" && p.length > 2 ? [...p, p[0]] : p.slice();
		seg?.push(...out.map((_, i) => Math.max(0, Math.min(i, out.length - 2))));
		return out;
	}
	const n = p.length;
	// An open line continues straight past its ends.
	const at = (i: number): number[] => {
		if (closed) return p[(i + n) % n];
		if (i < 0) return [2 * p[0][0] - p[1][0], 2 * p[0][1] - p[1][1]];
		if (i > n - 1) return [2 * p[n - 1][0] - p[n - 2][0], 2 * p[n - 1][1] - p[n - 2][1]];
		return p[i];
	};
	const knot = (a: number[], b: number[]) => Math.max(1e-4, Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1])));
	const lerp = (a: number[], b: number[], ta: number, tb: number, t: number) => [0, 1].map((q) => ((tb - t) * a[q] + (t - ta) * b[q]) / (tb - ta));
	const out: number[][] = [];
	const segs = closed ? n : n - 1;
	for (let i = 0; i < segs; i++) {
		const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
		const t1 = knot(a, b);
		const t2 = t1 + knot(b, c);
		const t3 = t2 + knot(c, d);
		const k = Math.max(1, Math.ceil(Math.hypot(c[0] - b[0], c[1] - b[1]) / step));
		for (let j = 0; j < k; j++) {
			const t = t1 + ((t2 - t1) * j) / k;
			const [a1, a2, a3] = [lerp(a, b, 0, t1, t), lerp(b, c, t1, t2, t), lerp(c, d, t2, t3, t)];
			out.push(lerp(lerp(a1, a2, 0, t2, t), lerp(a2, a3, t1, t3, t), t1, t2, t));
			seg?.push(i);
		}
	}
	// A polygon stays open (the ring closes itself). A closed polyline ends at its start.
	out.push(closed ? (s.kind === "line" ? out[0] : out[out.length - 1]) : p[n - 1]);
	seg?.push(segs - 1);
	if (s.kind === "polygon") (out.pop(), seg?.pop());
	return out;
}

// Points along a line, each `spacing` meters, with the direction (unit vector) of the line there. The first point is at the start.
export function along(line: number[][], spacing: number): { x: number; y: number; dx: number; dy: number }[] {
	const out: { x: number; y: number; dx: number; dy: number }[] = [];
	if (line.length < 2 || spacing <= 0) return out;
	let next = 0;
	let s0 = 0;
	for (let i = 0; i + 1 < line.length; i++) {
		const [a, b] = [line[i], line[i + 1]];
		const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (len === 0) continue;
		const [dx, dy] = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
		while (next <= s0 + len + 1e-9) {
			const t = (next - s0) / len;
			out.push({ x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, dx, dy });
			next += spacing;
		}
		s0 += len;
	}
	return out;
}

// Seeded random numbers from 0 to 1 (mulberry32).
export function random(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

// Positions and yaw (compass degrees) of the spline objects. `length`: the model length along its long axis, and true when the
// long axis is the model x axis (then the yaw turns the x axis along the line). `height` gives the terrain for the pitch.
export function splinePlaces(s: Shape, sp: SplineSettings, length: number, xLong: boolean, height: (x: number, y: number) => number): { x: number; y: number; yaw: number; pitch: number; roll: number }[] {
	const spacing = sp.useLength ? Math.max(0.1, length) : Math.max(0.1, sp.spacing);
	const line = curve(s, Math.min(2, spacing / 2));
	const rnd = random(sp.seed);
	const out: { x: number; y: number; yaw: number; pitch: number; roll: number }[] = [];
	// A model placed by its length is centred on its part of the line.
	const pts = along(line, spacing).map((p) => (sp.useLength ? { ...p, x: p.x + (p.dx * spacing) / 2, y: p.y + (p.dy * spacing) / 2 } : p));
	if (sp.useLength && pts.length) pts.pop();
	for (const p of pts) {
		for (const side of sp.twoRows ? [sp.side, -sp.side] : [sp.side]) {
			const j = () => (rnd() * 2 - 1) * sp.jitter;
			// The right side of the line is (dy, -dx).
			const [x, y] = [p.x + p.dy * side + p.dx * j(), p.y - p.dx * side + p.dy * j()];
			let yaw = (Math.atan2(p.dx, p.dy) * 180) / Math.PI - (xLong ? 90 : 0) + sp.yaw;
			yaw = ((yaw % 360) + 360) % 360;
			let [pitch, roll] = [0, 0];
			if (sp.conform) {
				const d = Math.max(0.5, Math.min(spacing / 2, 4));
				const rise = (height(x + p.dx * d, y + p.dy * d) - height(x - p.dx * d, y - p.dy * d)) / (2 * d);
				const a = (Math.atan(rise) * 180) / Math.PI;
				// Positive pitch lifts the front (z axis), positive roll lowers the right side (x axis). See axes() in transform.ts.
				if (xLong) roll = -a;
				else pitch = a;
			}
			out.push({ x, y, yaw, pitch, roll });
		}
	}
	return out;
}

// Even-odd point in polygon.
export function inside(ring: number[][], x: number, y: number): boolean {
	let c = false;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		const [a, b] = [ring[i], ring[j]];
		if (a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
	}
	return c;
}

// The shape has an inside: a polygon, a closed line, or a line that ends at its first point (for example from an SHP file).
export function hasInside(s: Pick<Shape, "kind" | "closed" | "points">): boolean {
	const p = s.points;
	if (s.kind === "point" || p.length < 3) return false;
	return s.kind === "polygon" || s.closed || (p.length > 3 && Math.hypot(p[0][0] - p[p.length - 1][0], p[0][1] - p[p.length - 1][1]) < 0.01);
}

// Distance from a point to the segment a-b.
// A closed ring with fewer points (Douglas-Peucker): no point moves more than `tol` from the result. The ring splits at its first point
// and at the point furthest from it, and each half is simplified.
export function simplifyRing(ring: number[][], tol: number): number[][] {
	if (ring.length <= 4) return ring;
	const keep = new Uint8Array(ring.length);
	const run = (a: number, b: number) => {
		let [far, best] = [-1, tol];
		for (let i = a + 1; i < b; i++) {
			const d = segDist(ring[i][0], ring[i][1], ring[a], ring[b % ring.length]);
			if (d > best) [far, best] = [i, d];
		}
		if (far < 0) return;
		keep[far] = 1;
		run(a, far);
		run(far, b);
	};
	let mid = 1;
	for (let i = 1; i < ring.length; i++) if (Math.hypot(ring[i][0] - ring[0][0], ring[i][1] - ring[0][1]) > Math.hypot(ring[mid][0] - ring[0][0], ring[mid][1] - ring[0][1])) mid = i;
	keep[0] = keep[mid] = 1;
	run(0, mid);
	run(mid, ring.length);
	return ring.filter((_, i) => keep[i]);
}

export function segDist(x: number, y: number, a: number[], b: number[]): number {
	const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
	const l2 = dx * dx + dy * dy;
	const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2)) : 0;
	return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
}

// A property of a shape (the key ignores case).
export function prop(s: Shape, key: string): string | undefined {
	return s.props.find((p) => p[0].toLowerCase() === key.toLowerCase())?.[1];
}

// The road type of a line: its numeric ID property.
export function roadId(s: Shape): number | undefined {
	const v = prop(s, "ID");
	return v !== undefined && /^\s*\d+\s*$/.test(v) ? Number(v) : undefined;
}

// The road lines as the core gets them, with the width of their road type (6 m without one). See ShapeEditor.roadLines.
export const roadBeds = (lines: Shape[], types: Map<number, { width: number }>) => lines.filter((s) => s.points.length > 1).map((s) => ({ line: curve(s, 2), width: types.get(roadId(s) ?? -1)?.width ?? 6 }));

// The indexes of the points outside the map (0 to w meters east, 0 to h meters north).
export const pointsOutside = (s: Shape, w: number, h: number) => s.points.flatMap((p, i) => (p[0] < 0 || p[0] > w || p[1] < 0 || p[1] > h ? [i] : []));

// Move the points outside the map to `pad` meters inside the edge. A moved point at the same place as the point before it goes away
// (an end with more points outside the map), but the line keeps 2 points. Changes the shape. Returns the number of moved points.
export function moveInside(s: Shape, w: number, h: number, pad: number): number {
	const out = new Set(pointsOutside(s, w, h));
	const c = (v: number, max: number) => Math.min(max - pad, Math.max(pad, v));
	const p = s.points.map((q, i) => (out.has(i) ? [c(q[0], w), c(q[1], h), ...q.slice(2)] : q));
	const kept = p.filter((q, i) => i === 0 || q[0] !== p[i - 1][0] || q[1] !== p[i - 1][1]);
	s.points = kept.length >= 2 ? kept : p;
	return out.size;
}

// The SHP points of a shape in TB coordinates. TB makes a smooth curve through the points of a road itself, so a smooth road gives its points, not the curve.
export function shpPoints(s: Shape, xll: number, yll: number): number[][] {
	const p = s.kind === "point" ? s.points.slice(0, 1) : s.smooth && roadId(s) !== undefined ? s.points : curve(s, 2);
	return p.map((q) => [q[0] + xll, q[1] + yll]);
}

// A road end near another road line, but not on one of its points. Arma connects two road lines only where they have a point at the same place.
// `id` and `end` (point index): the end. `to`: the other line. `gap`: the distance in meters. `at`: the point for the end.
// `insert`: when the other line has no point near, `at` is a new point of that line at this index.
export interface Junction {
	id: number;
	end: number;
	to: number;
	gap: number;
	at: number[];
	insert?: number;
}

// The road ends (open lines) from `minGap` to `maxGap` meters from another road line. An end nearer than `minGap` is connected (Arma joins
// points that are very near; files from TB have ends that differ by about 1e-12 m).
// The end goes to the nearest point of the other curve. A point of the other line that is not more than `near` meters from there is used instead.
export function junctions(lines: Shape[], maxGap: number, minGap = 0.01, near = 1): Junction[] {
	const roads = lines.filter((s) => !s.deleted && s.kind === "line" && !s.closed && s.points.length > 1);
	// Each curve one time, and its segments in a grid, so that an end looks only at the segments near it.
	const cellSize = Math.max(maxGap, 32);
	const cell = (i: number, j: number) => i * 1048576 + j;
	const grid = new Map<number, [Shape, number[][], number[], number][]>();
	for (const b of roads) {
		const seg: number[] = [];
		// Samples 2 m apart, as the road bands: the chord is less than 1 cm from the curve of a road.
		const c = curve(b, 2, seg);
		for (let m = 0; m + 1 < c.length; m++) {
			const [x0, x1] = [Math.min(c[m][0], c[m + 1][0]), Math.max(c[m][0], c[m + 1][0])];
			const [y0, y1] = [Math.min(c[m][1], c[m + 1][1]), Math.max(c[m][1], c[m + 1][1])];
			for (let i = Math.floor(x0 / cellSize); i <= Math.floor(x1 / cellSize); i++) {
				for (let j = Math.floor(y0 / cellSize); j <= Math.floor(y1 / cellSize); j++) {
					const k = cell(i, j);
					if (!grid.has(k)) grid.set(k, []);
					grid.get(k)!.push([b, c, seg, m]);
				}
			}
		}
	}
	// An end on a point of another line is connected (also with a minimum gap of 0).
	const vertex = new Map<string, Set<number>>();
	for (const b of roads) for (const p of b.points) vertex.set(`${p[0]},${p[1]}`, (vertex.get(`${p[0]},${p[1]}`) ?? new Set()).add(b.id));
	const out: Junction[] = [];
	for (const a of roads) {
		for (const end of [0, a.points.length - 1]) {
			const e = a.points[end];
			if ([...(vertex.get(`${e[0]},${e[1]}`) ?? [])].some((id) => id !== a.id)) continue;
			let best: { b: Shape; gap: number; q: number[]; seg: number } | undefined;
			for (let i = Math.floor((e[0] - maxGap) / cellSize); i <= Math.floor((e[0] + maxGap) / cellSize); i++) {
				for (let j = Math.floor((e[1] - maxGap) / cellSize); j <= Math.floor((e[1] + maxGap) / cellSize); j++) {
					for (const [b, c, seg, m] of grid.get(cell(i, j)) ?? []) {
						if (b === a) continue;
						const gap = segDist(e[0], e[1], c[m], c[m + 1]);
						if (gap > maxGap || (best && gap >= best.gap)) continue;
						const [dx, dy] = [c[m + 1][0] - c[m][0], c[m + 1][1] - c[m][1]];
						const l2 = dx * dx + dy * dy;
						const t = l2 > 0 ? Math.max(0, Math.min(1, ((e[0] - c[m][0]) * dx + (e[1] - c[m][1]) * dy) / l2)) : 0;
						best = { b, gap, q: [c[m][0] + t * dx, c[m][1] + t * dy], seg: seg[m] };
					}
				}
			}
			if (!best || best.gap < minGap) continue;
			const { b, gap, q } = best;
			const k = b.points.reduce((bi, p, i) => (Math.hypot(p[0] - q[0], p[1] - q[1]) < Math.hypot(b.points[bi][0] - q[0], b.points[bi][1] - q[1]) ? i : bi), 0);
			const pk = b.points[k];
			out.push(Math.hypot(pk[0] - q[0], pk[1] - q[1]) <= near ? { id: a.id, end, to: b.id, gap, at: [pk[0], pk[1]] } : { id: a.id, end, to: b.id, gap, at: q, insert: best.seg + 1 });
		}
	}
	return out;
}

// Move each road end of `junctions` to the exact point of the other line (add the point to that line when necessary).
// Changes the shapes. Returns the number of ends that moved. `only`: the lines (Shape.id) whose ends can move.
export function snapEnds(lines: Shape[], maxGap: number, minGap = 0.01, near = 1, only?: Set<number>): number {
	let n = 0;
	// In rounds. A new point changes the curve of its line a little, so all ends of a round use the curves from the start of the round:
	// each line gets all its new points at one time. The ends of a line that gets new points in this round move in the next round.
	// Each round connects at least one end, so the rounds end.
	const find = () => junctions(lines, maxGap, minGap, near).filter((j) => !only || only.has(j.id));
	for (let js = find(); js.length; js = find()) {
		const targets = new Set(js.map((j) => j.to));
		const move = js.filter((j) => !targets.has(j.id));
		const round = move.length ? move : [js[0]];
		const line = (id: number) => lines.find((s) => s.id === id)!;
		// New points from the end of each line, so that the point numbers before them do not change.
		const order = (j: Junction) => {
			const p = line(j.to).points[j.insert! - 1];
			return j.insert! * 1e9 + Math.hypot(j.at[0] - p[0], j.at[1] - p[1]);
		};
		for (const j of round.filter((x) => x.insert !== undefined).sort((x, y) => (x.to - y.to) || order(y) - order(x))) line(j.to).points.splice(j.insert!, 0, [j.at[0], j.at[1]]);
		for (const j of round) line(j.id).points[j.end] = [j.at[0], j.at[1]];
		n += round.length;
	}
	return n;
}

// Join two open lines at one end of each (`ea`, `eb`: point index 0 or the last). The two end points become one point at their middle.
// Returns the points of the new line: from the free end of a, through the join, to the free end of b.
export function joinPoints(a: number[][], ea: number, b: number[][], eb: number): number[][] {
	const pa = ea === 0 ? [...a].reverse() : a.slice();
	const pb = eb === 0 ? b.slice() : [...b].reverse();
	const [p, q] = [pa[pa.length - 1], pb[0]];
	return [...pa.slice(0, -1), [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], ...pb.slice(1)];
}

// The properties of two shapes that are not the same (the key ignores case). A value is undefined when the shape does not have the property.
export function propConflicts(a: Shape, b: Shape): { key: string; a?: string; b?: string }[] {
	const keys = [...new Map([...a.props, ...b.props].map(([k]) => [k.toLowerCase(), k])).values()];
	return keys.map((key) => ({ key, a: prop(a, key), b: prop(b, key) })).filter((c) => c.a !== c.b);
}

// The properties of a joined line: the properties of a, with the chosen value for each key in `pick` (undefined removes the key).
export function joinProps(a: Shape, pick: Record<string, string | undefined>): [string, string][] {
	const out = a.props.filter(([k]) => !(k.toLowerCase() in lower(pick))).map(([k, v]) => [k, v] as [string, string]);
	for (const [k, v] of Object.entries(pick)) if (v !== undefined) out.push([a.props.find((p) => p[0].toLowerCase() === k.toLowerCase())?.[0] ?? k, v]);
	return out;
}

function lower<T>(r: Record<string, T>): Record<string, T> {
	return Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v]));
}

// Cut a shape at the selected points (indices in `sel`). Each run of selected points that touch becomes its own piece, and each part
// between the runs becomes a piece too. Two pieces next to each other both have the point where they touch, so the ends stay connected.
// One selected point alone is a cut at that point. A closed line or a polygon opens at the cuts. Returns the pieces in the order of the
// line, or null when nothing changes (no cut, or all points are selected).
export function splitPieces(points: number[][], closed: boolean, sel: Set<number>): { points: number[][]; selected: boolean }[] | null {
	const n = points.length;
	const on = (i: number) => sel.has(((i % n) + n) % n);
	const cuts = new Set<number>();
	for (let i = 0; i < n; i++) {
		if (!on(i)) continue;
		// The first and the last point of each run are cuts. An open line has no run across its ends.
		if (closed ? !on(i - 1) : i === 0 || !on(i - 1)) cuts.add(i);
		if (closed ? !on(i + 1) : i === n - 1 || !on(i + 1)) cuts.add(i);
	}
	if (!closed) {
		cuts.delete(0);
		cuts.delete(n - 1);
	}
	if (!cuts.size || sel.size >= n) return null;
	const c = [...cuts].sort((a, b) => a - b);
	// Open: from the start to the end through the cuts. Closed: from the first cut once around the ring back to it.
	const at = closed ? [...c, c[0] + n] : [0, ...c, n - 1];
	const pieces: { points: number[][]; selected: boolean }[] = [];
	for (let k = 0; k + 1 < at.length; k++) {
		const idx: number[] = [];
		for (let i = at[k]; i <= at[k + 1]; i++) idx.push(i % n);
		pieces.push({ points: idx.map((i) => [...points[i]]), selected: idx.every((i) => sel.has(i)) });
	}
	return pieces;
}

// The turn at point b (degrees) from the direction a-b to the direction b-c. 0: straight on. A zero-length side gives 0.
export function turnAngle(a: number[], b: number[], c: number[]): number {
	const [ux, uy, vx, vy] = [b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]];
	const l = Math.hypot(ux, uy) * Math.hypot(vx, vy);
	if (l < 1e-12) return 0;
	return (Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / l))) * 180) / Math.PI;
}

// Remove the points where the line turns less than `maxDeg` degrees. The point with the smallest turn goes first, then the turns of its
// two neighbors are calculated again, until no point turns less than `maxDeg`. An open line keeps its two ends; a closed line or a polygon
// keeps 3 points at least. `only` (optional): only these point indices can go. Returns the indices of the points that stay, in order.
export function simplifyAngle(points: number[][], closed: boolean, maxDeg: number, only?: Set<number>): number[] {
	const n = points.length;
	const min = closed ? 3 : 2;
	if (n <= min || maxDeg <= 0) return points.map((_, i) => i);
	// A ring of the points that stay: the previous and the next index.
	const prev = Int32Array.from({ length: n }, (_, i) => (i - 1 + n) % n);
	const next = Int32Array.from({ length: n }, (_, i) => (i + 1) % n);
	const gone = new Uint8Array(n);
	const can = (i: number) => (closed || (i > 0 && i < n - 1)) && (!only || only.has(i));
	// A heap of [turn, index, stamp]. A new turn of a point gives a new stamp; old entries of the point are skipped.
	const stamp = new Int32Array(n);
	const heap: [number, number, number][] = [];
	const push = (e: [number, number, number]) => {
		heap.push(e);
		for (let k = heap.length - 1; k > 0; ) {
			const p = (k - 1) >> 1;
			if (heap[p][0] <= heap[k][0]) break;
			[heap[p], heap[k]] = [heap[k], heap[p]];
			k = p;
		}
	};
	const pop = (): [number, number, number] => {
		const top = heap[0];
		const last = heap.pop()!;
		if (heap.length) {
			heap[0] = last;
			for (let k = 0; ; ) {
				const [l, r] = [2 * k + 1, 2 * k + 2];
				let m = k;
				if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
				if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
				if (m === k) break;
				[heap[m], heap[k]] = [heap[k], heap[m]];
				k = m;
			}
		}
		return top;
	};
	const add = (i: number) => {
		stamp[i]++;
		if (!gone[i] && can(i)) push([turnAngle(points[prev[i]], points[i], points[next[i]]), i, stamp[i]]);
	};
	for (let i = 0; i < n; i++) add(i);
	let left = n;
	while (heap.length && left > min) {
		const [a, i, st] = pop();
		if (st !== stamp[i] || gone[i]) continue;
		if (a >= maxDeg) break;
		gone[i] = 1;
		left--;
		const [p, q] = [prev[i], next[i]];
		next[p] = q;
		prev[q] = p;
		add(p);
		add(q);
	}
	const keep: number[] = [];
	for (let i = 0; i < n; i++) if (!gone[i]) keep.push(i);
	return keep;
}
