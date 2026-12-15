// Compound templates for the composition placement (see compositiontool.ts): split a composition (.ttcomp) with many compounds into one template for each compound.
// A compound is a ring of wall or fence pieces with the objects in it, or a house plot without a fence (houses and the objects near them).
// Local meters (x east, y north), yaw in degrees clockwise from north. The front of each template (the gate, else the largest gap in the
// ring, or the front of the house) points to the south (-y). Street lamps and the objects that are not near a compound are not used.
import type { CompItem } from "./editor";

export interface Compound {
	name: string;
	// The objects relative to the center of the compound.
	items: CompItem[];
	// The fence ring (or the box of a house plot), in the same frame.
	ring: number[][];
	// Width (x) and depth (y) of the ring in meters.
	size: number[];
	houses: number;
	fenced: boolean;
}

export type Kind = "wall" | "lamp" | "house" | "ground" | "prop";

// The kind of a model from its path. Ground objects (decals, panels, pavements) and walls follow the slope of the terrain.
export function kindOf(model: string): Kind {
	const m = model.toLowerCase();
	if (/\\lamps\\/.test(m)) return "lamp";
	if (/\\walls\\|fence|windbreak/.test(m)) return "wall";
	if (/\\houses\\|\\camps\\|workshop_|barn_|villagestore|i_garage|shed_big/.test(m)) return "house";
	if (/\\decals\\|concretepanels|\\pavements\\|dirtpatch|oil_spill/.test(m)) return "ground";
	return "prop";
}

// Pieces nearer than RING_LINK meters are in the same ring. A ring has RING_MIN pieces or more, and its box is RING_WIDTH meters wide
// or more (a narrower group is a fence line: its pieces can go into a house plot).
const RING_LINK = 7;
const RING_MIN = 8;
const RING_WIDTH = 8;
// Objects nearer than PLOT_LINK meters are in the same house plot. A plot has PLOT_MIN objects or more (a house alone is not a
// compound). The plot box is PLOT_MARGIN meters larger than the centers of its objects.
const PLOT_LINK = 9;
const PLOT_MIN = 3;
const PLOT_MARGIN = 3;

// Turn a point around the origin by `deg` degrees clockwise (the same direction as a yaw).
export function turn(x: number, y: number, deg: number): number[] {
	const a = (deg * Math.PI) / 180;
	return [x * Math.cos(a) + y * Math.sin(a), -x * Math.sin(a) + y * Math.cos(a)];
}

const norm = (deg: number) => ((deg % 360) + 360) % 360;

// The groups of points that are linked by distances below `link` meters (a grid keeps each test near the point).
export function clusters(pts: number[][], link: number): number[][] {
	const up = pts.map((_, i) => i);
	const root = (i: number) => {
		while (up[i] !== i) i = up[i] = up[up[i]];
		return i;
	};
	const cell = (x: number, y: number) => `${Math.floor(x / link)},${Math.floor(y / link)}`;
	const grid = new Map<string, number[]>();
	pts.forEach((p, i) => {
		const k = cell(p[0], p[1]);
		(grid.get(k) ?? grid.set(k, []).get(k)!).push(i);
	});
	pts.forEach((p, i) => {
		const [cx, cy] = [Math.floor(p[0] / link), Math.floor(p[1] / link)];
		for (let dx = -1; dx <= 1; dx++)
			for (let dy = -1; dy <= 1; dy++)
				for (const j of grid.get(`${cx + dx},${cy + dy}`) ?? []) if (j > i && Math.hypot(p[0] - pts[j][0], p[1] - pts[j][1]) < link) up[root(i)] = root(j);
	});
	const out = new Map<number, number[]>();
	pts.forEach((_, i) => {
		const r = root(i);
		(out.get(r) ?? out.set(r, []).get(r)!).push(i);
	});
	return [...out.values()];
}

// The file name of a model without the folder and the extension.
const base = (model: string) => model.split(/[\\/]/).pop()!.replace(/\.p3d$/i, "");

// One template: the objects turned by `deg` around the world point `c`. Walls and ground objects without their own tilt get `fit`.
function template(name: string, objs: CompItem[], c: number[], deg: number, ring: number[][], fenced: boolean): Compound {
	const items = objs.map((o) => {
		const [x, y] = turn(o.x - c[0], o.y - c[1], deg);
		const k = kindOf(o.model);
		const it: CompItem = { model: o.model, x, y, z: o.z, yaw: norm(o.yaw + deg), pitch: o.pitch, roll: o.roll, scale: o.scale };
		if ((k === "wall" || k === "ground") && !o.pitch && !o.roll) it.fit = true;
		return it;
	});
	const xs = ring.map((p) => p[0]);
	const ys = ring.map((p) => p[1]);
	const size = [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
	return { name, items, ring, size, houses: objs.filter((o) => kindOf(o.model) === "house").length, fenced };
}

// The box corners [u0, v0, u1, v1] as a ring (counterclockwise), relative to the box center, turned by `deg`.
function boxRing(b: number[], deg: number): number[][] {
	const [cu, cv] = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
	return [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].map(([u, v]) => turn(u - cu, v - cv, deg));
}

// Split a composition into compounds: the wall rings first (largest first), then the house plots without a fence.
export function splitCompounds(objs: CompItem[]): Compound[] {
	const out: Compound[] = [];
	const used = new Set<number>();
	const walls = objs.map((_, i) => i).filter((i) => kindOf(objs[i].model) === "wall");
	const rings = clusters(walls.map((i) => [objs[i].x, objs[i].y]), RING_LINK).filter((g) => g.length >= RING_MIN).map((g) => g.map((k) => walls[k]));
	const found: { area: number; c: Compound }[] = [];
	for (const ring of rings) {
		// The ring axes: the median yaw of the pieces (modulo 90). In the frame turned by -a the ring is a box.
		const ys = ring.map((i) => norm(objs[i].yaw) % 90).sort((p, q) => p - q);
		const a = ys[Math.floor(ys.length / 2)];
		const loc = (o: CompItem) => turn(o.x, o.y, -a);
		const uv = ring.map((i) => loc(objs[i]));
		const b = [Math.min(...uv.map((p) => p[0])), Math.min(...uv.map((p) => p[1])), Math.max(...uv.map((p) => p[0])), Math.max(...uv.map((p) => p[1]))];
		if (Math.min(b[2] - b[0], b[3] - b[1]) < RING_WIDTH) continue;
		// The objects in the box (not walls of other rings, not lamps).
		const inBox = objs.map((_, i) => i).filter((i) => {
			if (used.has(i) || ring.includes(i)) return false;
			const k = kindOf(objs[i].model);
			if (k === "lamp" || k === "wall") return false;
			const [u, v] = loc(objs[i]);
			return u >= b[0] - 0.5 && u <= b[2] + 0.5 && v >= b[1] - 0.5 && v <= b[3] + 0.5;
		});
		// The sides as [outward yaw in the turned frame, distance of a point to the side, position along the side, side start, side end].
		const sides: [number, (p: number[]) => number, (p: number[]) => number, number, number][] = [
			[180, (p) => Math.abs(p[1] - b[1]), (p) => p[0], b[0], b[2]],
			[0, (p) => Math.abs(p[1] - b[3]), (p) => p[0], b[0], b[2]],
			[270, (p) => Math.abs(p[0] - b[0]), (p) => p[1], b[1], b[3]],
			[90, (p) => Math.abs(p[0] - b[2]), (p) => p[1], b[1], b[3]],
		];
		// The front: the side nearest the gate pieces, else the side with the largest gap between the piece centers.
		const gates = ring.filter((i) => /gate/i.test(objs[i].model)).map((i) => loc(objs[i]));
		let front = sides[0];
		if (gates.length) {
			const g = [gates.reduce((s, p) => s + p[0], 0) / gates.length, gates.reduce((s, p) => s + p[1], 0) / gates.length];
			front = sides.reduce((m, s) => (s[1](g) < m[1](g) ? s : m));
		} else {
			const gap = (s: (typeof sides)[number]) => {
				const at = [s[3], ...uv.filter((p) => s[1](p) < 1.5).map(s[2]), s[4]].sort((p, q) => p - q);
				return Math.max(...at.slice(1).map((v, i) => v - at[i]));
			};
			front = sides.reduce((m, s) => (gap(s) > gap(m) + 0.5 ? s : m));
		}
		// Turn the front to the south: first by -a (box frame), then by 180 - the front yaw.
		const extra = 180 - front[0];
		const c = turn((b[0] + b[2]) / 2, (b[1] + b[3]) / 2, a);
		const members = [...ring, ...inBox];
		members.forEach((i) => used.add(i));
		const model = [...ring.reduce((m, i) => m.set(base(objs[i].model), (m.get(base(objs[i].model)) ?? 0) + 1), new Map<string, number>())].sort((p, q) => q[1] - p[1])[0][0];
		found.push({ area: (b[2] - b[0]) * (b[3] - b[1]), c: template(model, members.map((i) => objs[i]), c, norm(extra - a), boxRing(b, extra), true) });
	}
	out.push(...found.sort((p, q) => q.area - p.area).map((f) => f.c));
	// House plots: the groups of the other objects (not lamps) with a house. The front of the first house points to the south.
	const rest = objs.map((_, i) => i).filter((i) => !used.has(i) && kindOf(objs[i].model) !== "lamp");
	for (const g of clusters(rest.map((i) => [objs[i].x, objs[i].y]), PLOT_LINK)) {
		const members = g.map((k) => objs[rest[k]]);
		const house = members.find((o) => kindOf(o.model) === "house");
		if (!house || members.length < PLOT_MIN) continue;
		const deg = norm(-house.yaw);
		const uv = members.map((o) => turn(o.x, o.y, deg));
		const b = [Math.min(...uv.map((p) => p[0])) - PLOT_MARGIN, Math.min(...uv.map((p) => p[1])) - PLOT_MARGIN, Math.max(...uv.map((p) => p[0])) + PLOT_MARGIN, Math.max(...uv.map((p) => p[1])) + PLOT_MARGIN];
		const c = turn((b[0] + b[2]) / 2, (b[1] + b[3]) / 2, -deg);
		out.push(template(`plot ${base(house.model)}`, members, c, deg, boxRing(b, 0), false));
	}
	return out;
}

// The compound mirrored on its x axis (left and right change). Models do not flip: each model turns to the mirrored direction.
export function mirrored(c: Compound): Compound {
	return {
		...c,
		items: c.items.map((it) => ({ ...it, x: -it.x, yaw: norm(-it.yaw), roll: -it.roll })),
		ring: c.ring.map((p) => [-p[0], p[1]]).reverse(),
	};
}

// The ring of a placed compound in world meters: turned by the yaw of the ghost, at its center point.
export function worldRing(ring: number[][], at: { x: number; y: number }, yaw: number): number[][] {
	return ring.map((p) => {
		const [x, y] = turn(p[0], p[1], yaw);
		return [at.x + x, at.y + y];
	});
}
