// Road decals: the vanilla decals of structures_f_enoch\Decals\Horizontal (cracks, crack seal, patches, oil, dirt road sets) along a road line.
// Each decal lies along the road, at a random position inside the road width, and can turn 180 degrees. Pure functions here; the tool is in roaddecaltool.ts.
import { random } from "./shapes";

// A decal set: a checkbox in the panel. `name` finds the models by their display name (vanilla.json).
export interface DecalSet {
	id: string;
	label: string;
	name: RegExp;
	on: boolean;
}

export const DECAL_SETS: DecalSet[] = [
	{ id: "grass", label: "Grass cracks", name: /^Road Crack \(v\d+\)$/, on: true },
	{ id: "seal", label: "Crack seal", name: /^Road Crack Seal \(/, on: true },
	{ id: "long", label: "Long cracks", name: /^Road Cracks \(Long/, on: true },
	{ id: "medium", label: "Medium cracks", name: /^Road Cracks \(Medium/, on: true },
	{ id: "patch", label: "Patches", name: /^Road Patch \(/, on: false },
	{ id: "oil", label: "Oil stains", name: /^Oil Stain \(/, on: false },
	{ id: "dirtLong", label: "Dirt road cracks", name: /^Dirt Road Cracks \(Long/, on: false },
	{ id: "dirtRocks", label: "Dirt road rocks", name: /^Dirt Road Rocks \(/, on: false },
];

const key = (path: string) => path.replace(/\//g, "\\").replace(/^\\+/, "").toLowerCase().replace(/(\.p3d)?$/, ".p3d");

// The models of each set (store model names) from the vanilla entries [class, display name, category, subcategory, model path].
export function decalModels(entries: string[][]): Map<string, string[]> {
	const out = new Map<string, string[]>(DECAL_SETS.map((s) => [s.id, []]));
	for (const [, name, , , path] of entries) {
		if (!name || !path) continue;
		const set = DECAL_SETS.find((s) => s.name.test(name));
		const list = set && out.get(set.id)!;
		if (list && !list.includes(key(path))) list.push(key(path));
	}
	for (const list of out.values()) list.sort();
	return out;
}

export interface DecalSettings {
	// The set IDs with a checkmark.
	sets: Record<string, boolean>;
	// The mean distance between two decals along the road, in meters. Each step is 0.5 to 1.5 times this.
	spacing: number;
	// How far from the centre line a decal can go: 1 is to the road edge (the decal stays inside the road width), 0 is on the centre line.
	spread: number;
	// Each decal can turn 180 degrees (random).
	flip: boolean;
	// The decals turn to the slope of the terrain under them.
	conform: boolean;
	seed: number;
}

export const DEFAULT_DECALS: Omit<DecalSettings, "seed"> = {
	sets: Object.fromEntries(DECAL_SETS.map((s) => [s.id, s.on])),
	spacing: 12,
	spread: 0.8,
	flip: true,
	conform: true,
};

// A decal model with its size: the length along its long axis, the width across it, and true when the long axis is the model x axis.
export interface DecalModel {
	model: string;
	length: number;
	width: number;
	xLong: boolean;
}

export interface DecalPlace {
	model: string;
	x: number;
	y: number;
	yaw: number;
	pitch: number;
	roll: number;
}

// The decals along a road line (local meters) of `width` meters. `pool` has the models of each set with a checkmark: a decal gets a
// random set, then a random model of that set (so that a set with many models does not win). `height` gives the terrain.
export function decalPlaces(line: number[][], width: number, pool: DecalModel[][], s: DecalSettings, height: (x: number, y: number) => number): DecalPlace[] {
	const sets = pool.filter((p) => p.length);
	const out: DecalPlace[] = [];
	if (line.length < 2 || !sets.length) return out;
	// The distance from the start at each point of the line.
	const dist = [0];
	for (let i = 1; i < line.length; i++) dist.push(dist[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
	const total = dist[dist.length - 1];
	const rnd = random(s.seed);
	const spacing = Math.max(0.5, s.spacing);
	let seg = 0;
	for (let d = spacing * rnd(); d < total; d += spacing * (0.5 + rnd())) {
		const set = sets[Math.floor(rnd() * sets.length)];
		const m = set[Math.floor(rnd() * set.length)];
		// The decal stays on the road: its centre is half its length from the road ends.
		if (d < m.length / 2 || d > total - m.length / 2) continue;
		while (seg < line.length - 2 && dist[seg + 1] < d) seg++;
		const [a, b] = [line[seg], line[seg + 1]];
		const len = dist[seg + 1] - dist[seg] || 1;
		const t = (d - dist[seg]) / len;
		const [dx, dy] = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
		// The right side of the line is (dy, -dx). The decal edge stays inside the road edge.
		const free = Math.max(0, width / 2 - m.width / 2) * Math.min(1, Math.max(0, s.spread));
		const side = (rnd() * 2 - 1) * free;
		const [x, y] = [a[0] + (b[0] - a[0]) * t + dy * side, a[1] + (b[1] - a[1]) * t - dx * side];
		let yaw = (Math.atan2(dx, dy) * 180) / Math.PI - (m.xLong ? 90 : 0);
		if (s.flip && rnd() < 0.5) yaw += 180;
		yaw = ((yaw % 360) + 360) % 360;
		const [pitch, roll] = s.conform ? slope(x, y, yaw, height) : [0, 0];
		out.push({ model: m.model, x, y, yaw, pitch, roll });
	}
	return out;
}

// The pitch and the roll (degrees) that put a model with this yaw flat on the terrain. The model z axis (front) points to the yaw and the
// model x axis (right) 90 degrees clockwise from it. Positive pitch lifts the front, positive roll lowers the right side (see axes() in transform.ts).
export function slope(x: number, y: number, yaw: number, height: (x: number, y: number) => number, d = 1): number[] {
	const r = (yaw * Math.PI) / 180;
	const [fx, fy] = [Math.sin(r), Math.cos(r)];
	const [rx, ry] = [Math.cos(r), -Math.sin(r)];
	const rise = (ux: number, uy: number) => (height(x + ux * d, y + uy * d) - height(x - ux * d, y - uy * d)) / (2 * d);
	const deg = (v: number) => (Math.atan(v) * 180) / Math.PI;
	return [deg(rise(fx, fy)), -deg(rise(rx, ry))];
}
