// One plot of a settlement (pure part): the main building, the outbuildings, the drive, the prop scenes, the plants, and the fences.
// The frame of a plot: the origin is in the middle of the front side, u goes to the right (seen from the road), and v goes into the plot.
// Local angles are degrees clockwise from v: 180 looks to the road. The world is in local meters of the map (x east, y north), and a yaw
// is in degrees clockwise from north.
import { ringArea, type Boundary } from "./boundary";
import { PAST, TEE } from "./fences";
import { grow, nearest, overlap, toWorld, type Placement, type Road } from "./buildings";
import { across, band, byWeight, choose, deg, Frame, inset, norm, notch, range, rows, stand, type Rnd } from "./plotframe";
import { FACE, SCENES, type Anchor, type Job, type Scene, type Use } from "./settlescenes";
import type { Kit, Part, Pick, WallKit } from "./settlestyles";
import { doorSides, enclose, type Join, type Line } from "./walled";
import { inside, segDist } from "./shapes";

export interface Item {
	model: string;
	x: number;
	y: number;
	yaw: number;
	// Turn it to the slope of the terrain: a flat object (across `reach` meters), or a fence panel along its length only.
	fit?: "flat" | "along";
	reach?: number;
	scale?: number;
}

export interface PlotSettings {
	// The number of props and plants (1: the usual number).
	props: number;
	plants: number;
	decals: boolean;
	lamps: boolean;
	// The largest turn of a house that is not parallel to the plot (degrees).
	turn: number;
}

// The plan of a plot before it has a place: its use, its main building with the side of its entrance, and its size.
export interface Spec {
	use: Use;
	main?: Pick;
	// The buildings of a walled compound (see walled.ts).
	family?: Pick[];
	// The local angle of the entrance.
	face: number;
	width: number;
	depth: number;
	wall?: WallKit;
	wealth: number;
	condition: number;
	job: Job;
	setback: number;
	verge: number;
	// The road or the alley of the plot: the drive and the path go up to its middle.
	street?: Road;
	// The drive is a road shape, with this width (meters). Else it is worn ground, and 0.
	roadway: number;
	// The thickness of the wall of the neighbor (see thick).
	beside: number;
	// A walled compound: the side that the last plot has too, and the wall there.
	last?: { side: Join; wall?: WallKit };
	// A drawn compound (see drawn.ts): its outline. The quad is then a box around it, and the gate is on the first side of the ring.
	shape?: Boundary;
	// A grid wall: the distance from the left and from the right end of the front side to the first piece, and the side that the last plot
	// has (1: right, 3: left).
	ends?: [number, number];
	shared?: number;
	// An outline with a part that stands out (see bump): the ground of the quad that is not in it. `pass`: at a corner that goes into the
	// ring, there is no corner piece: one wall goes past the other one. These are the corners where it is the side after the corner, at the
	// others it is the side before it.
	blocked?: number[][][];
	pass?: number[];
}

export interface PlotPlan {
	spec: Spec;
	// The corners in world meters: front left, front right, back right, back left (counterclockwise).
	quad: number[][];
	// The line of the walls: the quad, or the quad with a step at a corner (counterclockwise).
	ring: number[][];
	// The parts of the wall line that are buildings.
	joins: Join[];
	houses: Placement[];
	sheds: Placement[];
	props: Item[];
	plants: Item[];
	decals: Item[];
	// The worn ground (drive, path, in front of the sheds), for the mask.
	worn: number[][][];
	// The parts of it between the front line and the middle of the road, and the line of the drive that is a road (from the middle of the
	// road to the gate).
	drives: number[][][];
	roadway?: number[][];
	// The gardens (for the mask), and the low walls in the yard with their opening (meters from a).
	beds: number[][][];
	inner: { a: number[]; b: number[]; wall: WallKit; gap: [number, number] | null }[];
	// The gaps in the front fence (gate and door): the start and the end along the front side in meters from the left corner, and the models.
	gaps: { from: number; to: number; models: Pick[] }[];
	// The two ends of the front side.
	front: number[][];
	// A grid wall: the length by which its pieces do not fit (see enclose).
	misfit: number;
}

// For each corner of a counterclockwise ring: it goes into the ring.
export const inward = (ring: number[][]): boolean[] => ring.map((c, i) => {
	const [p, e] = [ring[(i + ring.length - 1) % ring.length], ring[(i + 1) % ring.length]];
	return (c[0] - p[0]) * (e[1] - c[1]) - (c[1] - p[1]) * (e[0] - c[0]) < 0;
});

const stem = (model: string) => model.split(/[\\/]/).pop()!.replace(/\.p3d$/i, "").toLowerCase();

// The side of a prop that looks away from the wall behind it (see FACE).
export function faceOf(p: Pick): number {
	const f = p.info!.footprint;
	return FACE[stem(p.model)] ?? (f[3] - f[1] > (f[2] - f[0]) * 1.15 ? 90 : 180);
}

// The distance of the footprint center of a damaged panel from the wall line. A panel with debris next to it (a thick footprint) has the
// same origin as a good panel, the others stand in the plane of the wall.
export function debris(p: Pick, good: Pick): number {
	const [f, g] = [p.info!.footprint, good.info!.footprint];
	return f[3] - f[1] > 0.8 ? (f[1] + f[3] - g[1] - g[3]) / 2 : 0;
}

// How far a wall family goes from its line into the yard (meters), with its poles and its damaged panels (debris: 0.6 m at most).
export function thick(w: WallKit | undefined): number {
	if (!w) return 0;
	const half = (p: Pick) => Math.min(p.info!.footprint[2] - p.info!.footprint[0], p.info!.footprint[3] - p.info!.footprint[1]) / 2;
	return Math.max(...[...w.panels, ...(w.pole ? [w.pole] : [])].map(half), ...w.bad.map((p) => Math.min(0.6, half(p) + Math.abs(debris(p, w.panels[0])))));
}

// The shortest part of a wall (one panel).
export const panel = (w: WallKit | undefined): number => (w ? (w.short?.length ?? w.pitch) : 1);

// The width of the gate of a wall family. Without a gate model, the gate is a gap of 3.6 m.
export const gateWidth = (w: WallKit | undefined): number => (w?.gate.length && w.opening ? w.opening : w?.gate.length ? w.gate.reduce((t, p) => t + p.info!.footprint[2] - p.info!.footprint[0], 0) : 3.6);

// A side where props can stand: from a to b in the local frame, and the local angle away from the wall.
interface Side {
	a: number[];
	b: number[];
	out: number;
	at: Anchor;
}

// Make the content of a plot. Null: the main building has no place. `ok` tests the ground under a building, `offRoad` tests a prop at the
// street. `ring`: the line of the walls. `joins`: the buildings of the neighbors in it. `near`: the
// buildings of the neighbors.
export function buildPlot(spec: Spec, quad: number[][], ring: number[][], joins: Join[], near: number[][][], kit: Kit, s: PlotSettings, streams: (layer: string) => Rnd, extra: Pick[], ok: (ring: number[][]) => boolean, offRoad: (ring: number[][]) => boolean): PlotPlan | null {
	const f = new Frame(quad);
	const [W, D] = [f.width, spec.depth];
	const { shape } = spec;
	// The area of the plot, and the place of its front side in the frame.
	const land = shape ? ringArea(ring) : W * D;
	const fv = shape ? f.local(ring[0])[1] : 0;
	// How far a point is from the edge of the plot: `m` meters or more in it.
	const within = (q: number[], m: number) => (shape ? shape.deep(q, m) : inset(quad, q) >= m);
	const out: PlotPlan = { spec, quad, ring, joins: [], houses: [], sheds: [], props: [], plants: [], decals: [], worn: [], drives: [], beds: [], inner: [], gaps: [], front: shape ? ring.slice(0, 2) : quad.slice(0, 2), misfit: 0 };
	// The ground that is not free: buildings and props, and the ways (drive, path, in front of a door) that stay open.
	const taken: number[][][] = [...near];
	const ways: number[][][] = [];
	const free = (ring: number[][], edge: number) => ring.every((c) => within(c, edge)) && (!shape || shape.holds(ring)) && !taken.some((t) => overlap(t, ring)) && !ways.some((t) => overlap(t, ring));
	const build = streams("build");
	const jitter = (r: number, rnd: Rnd) => (rnd() + rnd() - 1) * r;
	// A building with its entrance to the local angle `face`, when the place is free (`edge`: the distance to the fence, `room`: the free
	// distance in front of the entrance).
	const put = (p: Pick, u: number, v: number, face: number, list: Placement[], edge: number, turn = 0, room = 0): boolean => {
		const { width, depth } = across(p.info!, p.info!.front);
		const a = face + turn;
		if (!free(f.box(u, v, a, width / 2 + 0.3, depth / 2 + 0.3), edge)) return false;
		const r = (depth + room) / 2;
		if (room && taken.some((t) => overlap(t, f.box(u + Math.sin(a / deg) * r, v + Math.cos(a / deg) * r, a, width / 2, room / 2)))) return false;
		const pl = stand(p, f.at(u, v), f.yaw + a - p.info!.front, p.info!.front);
		if (!ok(pl.ring)) return false;
		list.push(pl);
		taken.push(f.box(u, v, a, width / 2 + 0.15, depth / 2 + 0.15));
		return true;
	};
	const { use, main, wall } = spec;
	const open = !spec.family && (use === "block" || use === "shop");
	const fat = Math.max(thick(wall), spec.beside, open ? 0.3 : 0);
	// The gate is on the left (-1) or on the right (1). An entrance at a side of the house looks to the gate, not to the fence.
	const pickG = build() < 0.5 ? -1 : 1;
	const g = main && norm(spec.face) === 90 ? 1 : main && norm(spec.face) === 270 ? -1 : pickG;
	const gateW = gateWidth(wall);
	// The arm of a corner piece is between the corner and the gate.
	const arms = spec.ends ? [spec.ends[1], spec.ends[0]] : (wall?.corner?.arms ?? [0, 0]);
	const arm = arms[g < 0 ? 1 : 0];
	let edge = wall && W > 24 && build() < 0.6 ? wall.pitch : 0.15;
	if (use === "hall" && W > 34) edge = W * 0.3 - gateW / 2;
	if (use === "civic") edge = (W - gateW) / 2;
	// Whole panels between the gate and the corner.
	if (wall && edge > 0.15) edge = Math.max(1, Math.min(Math.floor((W - gateW - arms[0] - arms[1]) / wall.pitch), Math.round((edge - arm) / wall.pitch))) * wall.pitch + arm;
	edge = Math.max(edge, arm);
	if (wall?.grid) edge = arm + Math.max(0, Math.min(Math.round((W - gateW - arms[0] - arms[1]) / panel(wall)), Math.round((edge - arm) / panel(wall)))) * panel(wall);
	let gu = g * (W / 2 - gateW / 2 - Math.min(edge, W - gateW));
	let house: Placement | undefined;
	let size = { width: 0, depth: 0 };
	// The house does not stand behind the gate.
	if (wall && !spec.family && (use === "home" || use === "farm")) {
		const l = Math.min(10, D);
		ways.push(f.box(gu, 1.2, 0, gateW / 2, 1.2), f.box(gu, l / 2, 0, 1.5, l / 2));
	}
	if (spec.family) {
		if (!family(spec.family)) return null;
	} else if (main) {
		size = across(main.info!, spec.face - 180 + main.info!.front);
		const turn = use === "block" ? 0 : build() < 0.8 ? jitter(2.5, build) : jitter(s.turn, build);
		const room = W - size.width;
		const tries: number[][] = [];
		for (let i = 0; i < 6; i++) {
			if (use === "block" || use === "shop") tries.push([-g * Math.max(0, room / 2 - 0.4) * (i ? build() : 1), spec.setback + size.depth / 2 + i * 0.4]);
			else if (use === "civic") tries.push([0, spec.setback + size.depth / 2 + i]);
			else if (use === "hall") tries.push([-g * Math.max(0, room / 2 - 1.2) * (i ? build() : 1), D - size.depth / 2 - 1.2 - i * 0.8]);
			// The house stands on the side away from the gate.
			else tries.push([-g * Math.max(0, room / 2 - 1 - build() * Math.max(0, room - Math.max(5.5, gateW + 1.4)) * 0.6 - i * 0.2), spec.setback + size.depth / 2 + i * 0.5]);
		}
		if (!tries.some(([u, v]) => put(main, u, v, spec.face, out.houses, use === "block" ? 0 : 0.35, turn))) return null;
		house = out.houses[0];
		// A plot that is too small for the entrance: the fence is next to it.
		const [c, t] = house.tip;
		const l = Math.hypot(t[0] - c[0], t[1] - c[1]) || 1;
		if (wall && inset(quad, t.map((v, i) => v + ((v - c[i]) / l) * 1.5)) < fat) return null;
	}
	const hv = house ? f.local(house.tip[0])[1] : 0;
	if (house) doorways(house, main!, use === "hall" ? 1.8 : 0.9);
	// The drive: from the gate into the yard, up to the garage or next to the house.
	let driveEnd = 0;
	let gapW = gateW;
	const drive = (to: number, w = 3) => {
		driveEnd = to;
		ways.push(f.box(gu, to / 2, 0, w / 2, to / 2));
		// All of the gate opens: the ground behind it is free.
		if (to > 1) ways.push(f.box(gu, 1.2, 0, gapW / 2, 1.2));
	};
	if (spec.family) {
		// The drives of the compounds are paths (see family).
	} else if (use === "home" || use === "farm") {
		const garage = byWeight(kit.roles.garage, build);
		const chance = use === "home" ? 0.15 + spec.wealth * 0.5 + (spec.job === "repair" ? 0.3 : 0) : 0.2;
		if (garage && build() < chance) {
			const q = across(garage.info!, garage.info!.front);
			const u = Math.sign(gu) * Math.min(Math.abs(gu), W / 2 - q.width / 2 - 0.5);
			for (let v = build() < 0.15 ? 0.4 : range(build, 5.5, Math.max(6, hv)); v < D - q.depth - 0.4; v += 1.5) {
				if (!put(garage, u, v + q.depth / 2, 180, out.sheds, 0.3, 0, 3)) continue;
				// A garage at the street is a part of the fence, and its door is the gate.
				if (v < 1) [gu, gapW] = [u, q.width];
				drive(Math.max(0.3, v - 0.1));
				doorways(out.sheds[0], garage, 1.8);
				break;
			}
		}
		if (!driveEnd) drive(Math.min(D - 2, Math.max(6, hv + range(build, -2, size.depth / 2))));
	} else if (use === "hall") drive(D * 0.7, 4.5);
	else if (use === "civic") drive(Math.max(1, hv - size.depth / 2 - 1.5), 2);
	else if (use === "shop" || (use === "block" && W - size.width > 4)) drive(Math.min(D - 3, hv + size.depth / 2 + 2), 3);
	// The door of the main building, and the path from it to the drive or to a door in the fence.
	const paths: number[][] = [];
	if (house && main && !spec.family && use !== "hall") {
		const a = f.yaw + spec.face;
		const dir = [Math.sin(a / deg), Math.cos(a / deg)];
		const doors = main.info!.doors.map((d) => toWorld(d, [house!.x, house!.y], house!.yaw)).map((q) => ({ q, d: (q[0] - house!.tip[0][0]) * dir[0] + (q[1] - house!.tip[0][1]) * dir[1] })).sort((x, y) => y.d - x.d);
		const half = across(main.info!, main.info!.front).depth / 2;
		const door = doors[0] ? [doors[0].q[0] + dir[0] * (half - doors[0].d), doors[0].q[1] + dir[1] * (half - doors[0].d)] : house.tip[1];
		const [du, dv] = f.local(door);
		const [ou, ov] = [du + Math.sin(spec.face / deg), dv + Math.cos(spec.face / deg)];
		ways.push(f.box(du + Math.sin(spec.face / deg) * 0.9, dv + Math.cos(spec.face / deg) * 0.9, spec.face, 1.1, 0.85));
		const kd = wall?.door;
		if (norm(spec.face) === 180 && !open && use !== "civic" && kd && Math.abs(du - gu) > gateW / 2 + wall.pitch * 0.8 + 1 && Math.abs(du) < W / 2 - wall.pitch * 0.8 - 1) {
			const w = kd.info!.footprint[2] - kd.info!.footprint[0];
			out.gaps.push({ from: du + W / 2 - w / 2, to: du + W / 2 + w / 2, models: [kd] });
			paths.push([du, dv, du, 0]);
		} else if (use === "home" || use === "farm") {
			// To the drive: straight to the side, at the door or in front of the house. A drive that ends before the door (at a garage, for
			// example): along the side of the house to the end of the drive.
			const v = norm(spec.face) === 0 ? ov : Math.max(0.8, ov);
			const end = Math.max(0.8, driveEnd - 1);
			const us = house.ring.map((c) => f.local(c)[0]);
			const lane = gu > (us[0] + us[2]) / 2 ? Math.max(...us) + 0.8 : Math.min(...us) - 0.8;
			paths.push([du, dv, ou, v]);
			if (v <= driveEnd) paths.push([ou, v, gu, v]);
			else paths.push([ou, v, lane, v], [lane, v, lane, end], [lane, end, gu, end]);
		}
		for (const [u0, v0, u1, v1] of paths) ways.push(f.box((u0 + u1) / 2, (v0 + v1) / 2, 0, Math.abs(u1 - u0) / 2 + 0.6, Math.abs(v1 - v0) / 2 + 0.6));
	}
	if (!open && !spec.family && (wall || use === "hall")) out.gaps.push({ from: gu + W / 2 - gapW / 2, to: gu + W / 2 + gapW / 2, models: driveEnd > 0.3 || use === "civic" ? (wall?.gate ?? []) : [] });
	if (spec.family) zones();
	// The outbuildings: at the back fence or at a side fence, with the entrance to the yard.
	const shedAt = (list: Pick[], gap: () => number, tries = 16): boolean => {
		const p = byWeight(list, build);
		if (!p) return false;
		const q = across(p.info!, p.info!.front);
		const walls = shape && sides().filter((x) => x.at === "fence");
		for (let i = 0; i < tries * (shape ? 2 : 1); i++) {
			const k = gap();
			const room = list === kit.roles.shed ? 1 : 3;
			const side = build();
			const u = range(build, -(W / 2 - q.width / 2 - 0.6), W / 2 - q.width / 2 - 0.6);
			const v = range(build, Math.min(D * 0.35, D - q.width - 1), D - q.width / 2 - 0.6);
			if (walls) {
				const s = choose(walls, (x) => Math.hypot(x.b[0] - x.a[0], x.b[1] - x.a[1]) - q.width - 1, build);
				if (!s) return false;
				const [a, b] = along(s, range(build, q.width / 2 + 0.5, Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]) - q.width / 2 - 0.5), k + fat + q.depth / 2);
				if (!put(p, a, b, s.out, out.sheds, 0.3, jitter(2, build), room)) continue;
			} else if (!(side < 0.5 ? put(p, u, D - q.depth / 2 - k, 180, out.sheds, 0.3, jitter(2, build), room) : put(p, (side < 0.75 ? -1 : 1) * (W / 2 - q.depth / 2 - k), v, side < 0.75 ? 90 : 270, out.sheds, 0.3, jitter(2, build), room))) continue;
			// The ground in front of an outbuilding stays open.
			doorways(out.sheds[out.sheds.length - 1], p, list === kit.roles.shed ? 0.9 : 1.8);
			return true;
		}
		return false;
	};
	if (use === "home") {
		const n = 1 + (build() < 0.15 + (spec.job === "animals" || spec.job === "garden" ? 0.15 : 0) ? 1 : 0) + (land > 1100 && build() < 0.3 ? 1 : 0) + (shape ? Math.min(4, Math.floor(land / 1200)) : 0);
		for (let i = build() < 0.2 ? 1 : 0; i < n; i++) shedAt(kit.roles.shed, () => range(build, 0.45, 1.4));
	} else if (use === "farm") {
		const n = 1 + (W * D > 2200 ? 1 : 0);
		for (let i = 0; i < n; i++) shedAt(kit.roles.barn, () => range(build, 0.6, 3), 40);
		shedAt(kit.roles.shed, () => range(build, 0.45, 1.4));
	} else if (use === "hall") {
		if (W * D > 1300) shedAt(kit.roles.hall, () => range(build, 0.8, 2), 24);
		if (build() < 0.5) shedAt(kit.roles.garage, () => range(build, 0.6, 1.5));
	} else if (use === "block" && build() < 0.4) shedAt(kit.roles.shed, () => range(build, 0.45, 1.2));
	if (use !== "orchard") scenes();
	plants();
	ground();
	return out;

	// The buildings of a walled compound in the line of the wall, the gate between them, and the paths from the gate to the entrances.
	function family(list: Pick[]): boolean {
		// A step in the outline is not a part of the yard.
		const blocked = shape ? [] : (spec.blocked ?? notch(quad, ring));
		taken.push(...blocked.map((b) => grow(b, fat)));
		// The gate: at one end of the front side, or one panel or more from it.
		const [c0, c1] = [ring[0], ring[1]].map((c) => f.local(c)[0]);
		const l = c1 - c0 - gateW;
		const least = panel(wall);
		const arm0 = Math.max(...arms);
		const free = Math.floor((l - arms[0] - arms[1]) / least + (wall?.grid ? 0.01 : 0));
		let k = build() < 0.25 ? 0 : Math.max(0, Math.min(free, Math.round(range(build, 1, free * 0.6))));
		// The side of a drawn compound is not a number of whole panels: a part that is too short for a panel is not next to the gate.
		const left = l - k * least - arms[0] - arms[1];
		if (shape && left < least && !(wall?.grid && Math.abs(left) < 0.1)) k = 0;
		const at = Math.min(l, k * least + arm);
		gu = g < 0 ? c0 + at + gateW / 2 : c1 - at - gateW / 2;
		const lane = f.box(gu, fv + 1.2, 0, gateW / 2, 1.6);
		const gate: [number, number] = [gu - gateW / 2 - c0, gu + gateW / 2 - c0];
		// The best of some tries: each house has a place.
		const line: Line = { ring, joins, gate, least, arm: arm0, shape, last: spec.last && { side: spec.last.side, least: panel(spec.last.wall), arm: Math.max(...(spec.last.wall?.corner?.arms ?? [0])) } };
		// The ends of the sides of a grid wall: a corner piece, or the wall of the last plot.
		if (wall?.grid) {
			const near = (c: number[]) => spec.shared !== undefined && segDist(c[0], c[1], quad[spec.shared], quad[(spec.shared + 1) % 4]) < 0.01;
			const own = wall.corner?.arms ?? [0, 0];
			const inner = inward(ring);
			line.grid = ring.map((c, i) => {
				const k = (i + 1) % ring.length;
				const both = near(c) && near(ring[k]);
				const end = (e: number, arm: number) => (spec.pass && inner[e] ? (spec.pass.includes(e) === (e === i) ? -PAST : TEE) : near(ring[e]) && !both ? TEE : arm);
				return [end(i, own[1]), end(k, own[0])];
			});
		}
		const run = () => enclose(list, quad, line, blocked, lane, build, (r) => ok(r) && !near.some((o) => overlap(grow(o, -0.25), grow(r, -0.25))));
		let made = run();
		for (let i = 0; i < 5 && (made.houses.length < list.length || made.misfit > 0.01); i++) {
			const next = run();
			if (next.houses.length > made.houses.length || (next.houses.length === made.houses.length && next.misfit < made.misfit)) made = next;
		}
		out.misfit = made.misfit;
		if (!made.houses.length) return false;
		for (const { place, pick } of made.houses) {
			const { width, depth } = across(pick.info!, pick.info!.front);
			const c = f.local(place.tip[0]);
			out.houses.push(place);
			taken.push(f.box(c[0], c[1], place.yaw + pick.info!.front - f.yaw, width / 2 + 0.15, depth / 2 + 0.15));
		}
		for (const h of made.houses) {
			doorways(h.place, h.pick, 0.9);
			// More space in front of the entrance, also for the low walls.
			const [c, t] = h.place.tip.map((q) => f.local(q));
			const a = Math.atan2(t[0] - c[0], t[1] - c[1]);
			ways.push(f.box(t[0] + Math.sin(a), t[1] + Math.cos(a), a * deg, 0.9, 1));
		}
		house = out.houses[0];
		out.joins = made.joins;
		const from = shape ? -c0 : W / 2;
		out.gaps.push({ from: gu + from - gateW / 2, to: gu + from + gateW / 2, models: wall?.gate ?? [] });
		ways.push(lane);
		out.worn.push(f.box(gu, fv + 1, 0, 1.4, 1));
		toStreet(gu, 2.2);
		for (const path of made.paths) for (let i = 0; i + 1 < path.length; i++) {
			const [p, q] = [f.local(path[i]), f.local(path[i + 1])];
			const [x, y] = [q[0] - p[0], q[1] - p[1]];
			const [a, r] = [Math.atan2(x, y) * deg, Math.hypot(x, y) / 2];
			ways.push(f.box((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, a, 0.6, r));
			out.worn.push(f.box((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, a, 0.8, r + 0.5));
		}
		return true;
	}

	// A garden or a pen for animals in the corners of a compound: a low wall with an opening, and rows of plants or some things for the
	// animals.
	function zones() {
		const plants = streams("garden");
		const area = land;
		const list = (["garden", "pen", "garden"] as const).filter((z, i) => area > [280, 420, 900][i] && build() < (z === "garden" ? (spec.job === "garden" ? 0.95 : i ? 0.4 : 0.55) : spec.job === "animals" ? 0.9 : 0.3));
		const n = ring.length;
		for (const z of list) {
			// A garden can also be open.
			const wall = z === "garden" && build() < 0.25 ? undefined : byWeight(kit.inner, build);
			const unit = wall?.pitch ?? 2.5;
			const open = 1.6;
			const tries = ring.flatMap((c, i) => {
				const [p, e] = [ring[(i + n - 1) % n], ring[(i + 1) % n]];
				const [l1, l2] = [p, e].map((q) => Math.hypot(q[0] - c[0], q[1] - c[1]));
				const [u, v] = [p.map((x, k) => (x - c[k]) / l1), e.map((x, k) => (x - c[k]) / l2)];
				if (Math.abs(u[0] * v[0] + u[1] * v[1]) > 0.35 || v[0] * u[1] - v[1] * u[0] < 0) return [];
				const out: { q: number[][]; first: boolean; size: number }[] = [];
				for (const first of [true, false]) for (let a = unit; a < 16; a += unit) for (let b = unit; b < 16; b += unit) {
					// The side with the opening is longer.
					const [x, y] = [fat + a + (first ? open : 0), fat + b + (first ? 0 : open)];
					if (Math.min(x, y) < 4 || x > l1 * 0.8 || y > l2 * 0.8 || x * y > area * 0.3 || x * y > (z === "pen" ? 60 : 150)) continue;
					const at = (s: number, t: number) => [c[0] + u[0] * s + v[0] * t, c[1] + u[1] * s + v[1] * t];
					out.push({ q: [at(fat, fat), at(fat, y), at(x, y), at(x, fat)], first, size: x * y });
				}
				return out;
			}).map((x) => ({ ...x, key: x.size * range(build, 0.6, 1) })).sort((a, b) => b.key - a.key);
			const spot = tries.find(({ q, first }) => {
				// With the thickness of the low walls.
				const large = grow(q, 0.4);
				if ([...taken, ...ways].some((t) => overlap(t, large)) || (shape && !shape.holds(q))) return false;
				const door = opening(q, first);
				return !taken.some((t) => overlap(t, door));
			});
			if (!spot) continue;
			const { q, first } = spot;
			if (wall) {
				const l1 = Math.hypot(q[2][0] - q[1][0], q[2][1] - q[1][1]);
				out.inner.push({ a: q[1], b: q[2], wall, gap: first ? [l1 - open, l1] : null }, { a: q[2], b: q[3], wall, gap: first ? null : [0, open] });
				ways.push(opening(q, first));
			}
			if (z === "garden") {
				out.beds.push(q);
				const inn = grow(q, -0.5);
				const trees = plants() < 0.3;
				if (s.plants > 0) out.plants.push(...(trees ? rows(inn, 3.4, 3.4, kit.fruit, 0.9, [0.6, 0.85], plants) : rows(inn, 1.9, 1.5, plants() < 0.5 || !kit.crops.length ? kit.bushes : kit.crops, 0.85 * Math.min(1, s.plants), [0.55, 0.8], plants)));
			} else if (s.props > 0) {
				// The things stand at the outer walls of the pen.
				const things = streams("pen");
				const c = f.local(q[0]);
				const m = f.local([0, 1].map((k) => (q[0][k] + q[2][k]) / 2));
				for (const part of ["shade", "crate", "barrel"] as Part[]) {
					const p = byWeight(kit.parts[part] ?? [], things);
					const t = part === "shade" ? 0.55 : range(things, 0.2, 0.9);
					if (p) prop(p, c[0] + (m[0] - c[0]) * t + (part === "shade" ? 0 : jitter(1, things)), c[1] + (m[1] - c[1]) * t + (part === "shade" ? 0 : jitter(1, things)), 180, things);
				}
			}
			taken.push(q);
		}

		// The ground on the two sides of the opening of a zone: at its inner corner, on the first or on the second inner side.
		function opening(q: number[][], first: boolean): number[][] {
			const o = first ? q[1] : q[3];
			const l = Math.hypot(o[0] - q[2][0], o[1] - q[2][1]);
			const [c, w] = [f.local(q[2]), f.local(o)];
			const d = [(w[0] - c[0]) / l, (w[1] - c[1]) / l];
			return f.box(c[0] + d[0] * 0.8, c[1] + d[1] * 0.8, Math.atan2(d[0], d[1]) * deg, 0.9, 0.7);
		}
	}

	// The free ground in front of the entrance of a building and of its other outer doors, `d` meters from the wall. Without door data, the
	// entrance is in the middle of the front side.
	function doorways(h: Placement, p: Pick, d: number) {
		const i = p.info!.footprint;
		const m = [(i[0] + i[2]) / 2, (i[1] + i[3]) / 2];
		const at = (x: number, z: number, a: number, half: number) => {
			const q = f.local(toWorld([x + Math.sin(a / deg) * (d / 2 + 0.05), z + Math.cos(a / deg) * (d / 2 + 0.05)], [h.x, h.y], h.yaw));
			ways.push(f.box(q[0], q[1], h.yaw - f.yaw + a, half, d / 2));
		};
		const front = p.info!.front;
		const { width, depth } = across(p.info!, front);
		const doors = doorSides(p.info!);
		for (const q of doors) at(q.x, q.z, q.a, 0.6);
		// A wide door (a garage, a barn, a hall): the full front side.
		if (d > 1 || !doors.some((q) => q.a === norm(front))) at(m[0] + (Math.sin(front / deg) * depth) / 2, m[1] + (Math.cos(front / deg) * depth) / 2, front, d > 1 ? Math.max(1, width / 2 - 0.4) : 1);
	}

	function sides(): Side[] {
		const list: Side[] = [];
		const around = (h: Placement, at: Anchor) => {
			const r = h.ring.map((q) => f.local(q));
			const c = f.local(h.tip[0]);
			r.forEach((a, i) => {
				const b = r[(i + 1) % 4];
				const m = [(a[0] + b[0]) / 2 - c[0], (a[1] + b[1]) / 2 - c[1]];
				list.push({ a, b, out: Math.atan2(m[0], m[1]) * deg, at });
			});
		};
		out.houses.forEach((h) => around(h, use === "hall" ? "shed" : "house"));
		out.sheds.forEach((h) => around(h, "shed"));
		const q = ring.map((c) => f.local(c));
		// The front side is the last one.
		for (let i = 1; i <= q.length; i++) {
			const [a, b] = [q[i % q.length], q[(i + 1) % q.length]];
			const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
			const inn = Math.atan2(-(b[1] - a[1]) / l, (b[0] - a[0]) / l) * deg;
			if (!open) list.push({ a, b, out: inn, at: "fence" });
			if (i === q.length && !shape) list.push({ a, b, out: 180, at: "street" });
		}
		return list;
	}

	function scenes() {
		const rnd = streams("props");
		const all = sides();
		const used = new Map<Scene, number>();
		const hit = (s: [number, number] | undefined, v: number) => !s || (v >= s[0] && v <= s[1]);
		const list = SCENES.filter((c) => (!c.uses || c.uses.includes(use)) && hit(c.wealth, spec.wealth) && hit(c.condition, spec.condition) && kit.parts[c.main]?.length);
		const weight = (c: Scene) => ((used.get(c) ?? 0) < (c.max ?? 1) ? c.weight * (c.jobs ? (c.jobs.includes(spec.job) && (use === "home" || use === "farm") ? 4 : 0.6) : 1) : 0);
		const count = Math.round(s.props * { home: 4 + (shape ? Math.min(land, 1500) + Math.max(0, land - 1500) / 3 : land) / 200, farm: 9, hall: 9, shop: 6, block: 3, civic: 2, orchard: 0 }[use] * range(rnd, 0.8, 1.2));
		for (let i = 0, done = 0; done < count && i < count * 3; i++) {
			const c = choose(list, weight, rnd);
			if (!c) break;
			used.set(c, (used.get(c) ?? 0) + 1);
			if (place(c, all, rnd)) done++;
		}
		// The props of the user: each one stands alone at a wall.
		for (const p of extra) if (rnd() < 0.5 * s.props) atWall(p, all.filter((x) => x.at !== "street"), rnd);
		const lamp = s.lamps && (use === "shop" || use === "civic") ? byWeight(kit.parts.lamp ?? [], rnd) : undefined;
		if (lamp) atWall(lamp, all.filter((x) => x.at === "street"), rnd);
	}

	// One prop: a box of half size (across, along) with the local angle `a` of the side that looks away. Returns its box when it is free.
	function prop(p: Pick, u: number, v: number, a: number, rnd: Rnd, street = false): boolean {
		const q = across(p.info!, faceOf(p));
		const small = Math.max(q.width, q.depth) < 1.3;
		const t = a + jitter(small ? 14 : 2, rnd);
		const ring = f.box(u, v, t, q.width / 2 + 0.04, q.depth / 2 + 0.04);
		if (street ? !ring.every((c) => inset(quad, c) < -fat - 0.02 && f.local(c)[1] > -spec.verge + 0.15 && Math.abs(f.local(c)[0]) < W / 2) || taken.some((x) => overlap(x, ring)) || inGap(ring) || !offRoad(ring) : !free(ring, fat + 0.06)) return false;
		const pl = stand(p, f.at(u, v), f.yaw + t - faceOf(p), faceOf(p));
		out.props.push({ model: p.model, x: pl.x, y: pl.y, yaw: pl.yaw });
		taken.push(ring);
		return true;
	}

	// True when a box is in front of a gap of the front fence.
	function inGap(ring: number[][]): boolean {
		const us = ring.map((c) => f.local(c)[0] + W / 2);
		const [a, b] = [Math.min(...us), Math.max(...us)];
		return out.gaps.some((x) => b > x.from - 0.2 && a < x.to + 0.2);
	}

	// A prop with its back to a random side. Returns where it stands: the side, the position along it, and its half width.
	function atWall(p: Pick, all: Side[], rnd: Rnd): { side: Side; t: number; half: number; gap: number } | null {
		const q = across(p.info!, faceOf(p));
		for (let i = 0; i < 9; i++) {
			const side = choose(all, (x) => Math.hypot(x.b[0] - x.a[0], x.b[1] - x.a[1]) - q.width, rnd);
			if (!side) return null;
			const l = Math.hypot(side.b[0] - side.a[0], side.b[1] - side.a[1]);
			const t = range(rnd, q.width / 2 + 0.1, l - q.width / 2 - 0.1);
			const gap = 0.12 + 0.35 * rnd() ** 2 + (side.at === "house" || side.at === "shed" ? 0.16 : Math.max(0.16, fat));
			const [u, v] = along(side, t, gap + q.depth / 2);
			if (prop(p, u, v, side.out, rnd, side.at === "street")) return { side, t, half: q.width / 2, gap };
		}
		return null;
	}

	function along(side: Side, t: number, off: number): number[] {
		const l = Math.hypot(side.b[0] - side.a[0], side.b[1] - side.a[1]) || 1;
		const a = side.out / deg;
		return [side.a[0] + ((side.b[0] - side.a[0]) / l) * t + Math.sin(a) * off, side.a[1] + ((side.b[1] - side.a[1]) / l) * t + Math.cos(a) * off];
	}

	function place(c: Scene, all: Side[], rnd: Rnd): boolean {
		const part = (p: Part) => byWeight(kit.parts[p] ?? [], rnd);
		const main = part(c.main)!;
		const n = c.count ? c.count[0] + Math.floor(rnd() * (c.count[1] - c.count[0] + 1)) : 0;
		const walls = all.filter((x) => c.at.includes(x.at));
		const q = across(main.info!, faceOf(main));
		if (c.at.includes("yard") && (!walls.length || rnd() < 0.6)) {
			for (let i = 0; i < 12; i++) {
				// Large props are parallel to the plot.
				const a = Math.max(q.width, q.depth) > 2.4 ? [0, 90, 180, 270][Math.floor(rnd() * 4)] : rnd() * 360;
				const [u, v] = [range(rnd, -W / 2 + 1.5, W / 2 - 1.5), range(rnd, 1.5, D - 1.5)];
				// The room for the props around it.
				if (c.around && !free(f.box(u, v, a, q.width / 2 + 1, q.depth / 2 + 1), 0.3)) continue;
				if (!prop(main, u, v, a, rnd)) continue;
				if (c.around) circle(u, v, a);
				return true;
			}
			return false;
		}
		const at = atWall(main, walls, rnd);
		if (!at) return false;
		if (c.around) {
			const [u, v] = along(at.side, at.t, at.gap + q.depth / 2);
			circle(u, v, at.side.out, true);
			return true;
		}
		const ends = [at.t - at.half, at.t + at.half];
		let k = rnd() < 0.5 ? 0 : 1;
		for (let i = 0; i < n; i++, k = 1 - k) {
			const p = part(c.more![Math.floor(rnd() * c.more!.length)]);
			if (!p) continue;
			const z = across(p.info!, faceOf(p));
			for (const e of [k, 1 - k]) {
				const t = ends[e] + (e ? 1 : -1) * (z.width / 2 + range(rnd, 0.12, 0.5));
				const l = Math.hypot(at.side.b[0] - at.side.a[0], at.side.b[1] - at.side.a[1]);
				if (t < 0.2 || t > l - 0.2) continue;
				const [u, v] = along(at.side, t, at.gap + z.depth / 2 + 0.15 * rnd());
				if (!prop(p, u, v, at.side.out, rnd, at.side.at === "street")) continue;
				ends[e] = t + (e ? 1 : -1) * (z.width / 2);
				break;
			}
		}
		return true;

		// The other props around the main prop: each one looks at it. At a wall, not on the side of the wall.
		function circle(u: number, v: number, a: number, wall = false) {
			const order = (wall ? [0, 90, 270] : [0, 90, 180, 270]).sort(() => rnd() - 0.5);
			for (const b of order.slice(0, n)) {
				const p = part(c.more![Math.floor(rnd() * c.more!.length)]);
				if (!p) continue;
				const z = across(p.info!, faceOf(p));
				const r = (b % 180 === 0 ? q.depth : q.width) / 2 + z.depth / 2 + range(rnd, 0.1, c.main === "fire" ? 0.9 : 0.35);
				const x = (a + b) / deg;
				prop(p, u + Math.sin(x) * r, v + Math.cos(x) * r, a + b + 180, rnd);
			}
		}
	}

	function plants() {
		const rnd = streams("plants");
		if (s.plants <= 0) return;
		const trunks: number[][] = [];
		const houses = [...out.houses, ...out.sheds];
		const grown = (h: Placement, m: number) => {
			const c = f.local(h.tip[0]);
			const r = h.ring.map((q) => f.local(q));
			const [w, d] = [Math.hypot(r[1][0] - r[0][0], r[1][1] - r[0][1]), Math.hypot(r[2][0] - r[1][0], r[2][1] - r[1][1])];
			return f.box(c[0], c[1], h.yaw - f.yaw, w / 2 + m, d / 2 + m);
		};
		const plant = (l: Pick[], u: number, v: number, wall: number, trunk: number): boolean => {
			const p = byWeight(l, rnd);
			const q = f.at(u, v);
			if (!p || !within(q, trunk + 0.35) || !free(f.box(u, v, 0, trunk, trunk), 0.1) || houses.some((h) => inside(grown(h, wall), q[0], q[1]))) return false;
			out.plants.push({ model: p.model, x: q[0], y: q[1], yaw: rnd() * 360, scale: range(rnd, 0.9, 1.1) });
			return true;
		};
		const tree = (l: Pick[], u: number, v: number, wall: number, space: number) => {
			if (trunks.some((t) => Math.hypot(t[0] - u, t[1] - v) < space) || !plant(l, u, v, wall, 0.5)) return false;
			trunks.push([u, v]);
			return true;
		};
		if (use === "orchard") {
			// Rows of fruit trees.
			const step = range(rnd, 5.5, 7);
			for (let u = -W / 2 + 2.5; u < W / 2 - 1.5; u += step) for (let v = 2.5; v < D - 1.5; v += step) if (rnd() < 0.85 * Math.min(1, s.plants)) tree(kit.fruit, u + jitter(0.5, rnd), v + jitter(0.5, rnd), 3, 3);
			return;
		}
		const area = land / 750;
		const tries = (n: number, run: () => boolean) => {
			for (let i = 0, done = 0; done < n && i < n * 8; i++) if (run()) done++;
		};
		const round = (x: number) => Math.floor(x + rnd());
		const fruit = use === "home" || use === "farm" ? round(s.plants * area * (spec.job === "garden" ? 3 : 1.6)) : 0;
		tries(fruit, () => tree(kit.fruit, range(rnd, -W / 2, W / 2), range(rnd, D * 0.3, D), 2.8, 3.6));
		const edge = sides().filter((x) => x.at !== "street");
		tries(round(s.plants * (use === "civic" ? 4 : use === "hall" ? 0.8 : 0.7)), () => {
			// A large tree stands near the edge of the plot.
			if (shape) {
				const side = choose(edge, (x) => (x.at === "fence" ? Math.hypot(x.b[0] - x.a[0], x.b[1] - x.a[1]) : 0), rnd)!;
				const [u, v] = along(side, rnd() * Math.hypot(side.b[0] - side.a[0], side.b[1] - side.a[1]), range(rnd, 0.9, 3));
				return tree(kit.trees, u, v, 3.6, 5);
			}
			const [u, v] = rnd() < 0.5 ? [range(rnd, -W / 2, W / 2), D - range(rnd, 0.9, 3)] : [(rnd() < 0.5 ? -1 : 1) * (W / 2 - range(rnd, 0.9, 2.5)), range(rnd, 1, D)];
			return tree(kit.trees, u, v, 3.6, 5);
		});
		const green = s.plants * kit.style.green * area * { home: 1, farm: 0.5, hall: 0.35, shop: 0.4, block: 0.4, civic: 0.7 }[use] * (1.25 - spec.condition * 0.5) * range(rnd, 0.6, 1.3);
		// Bushes in groups of 1 to 3, at the fences (more) and at the walls.
		for (let i = 0, done = 0; done < green && i < green * 6; i++) {
			const side = choose(edge, (x) => Math.hypot(x.b[0] - x.a[0], x.b[1] - x.a[1]) * (x.at === "fence" ? 1.6 : 0.6), rnd);
			if (!side) break;
			const [u, v] = along(side, rnd() * Math.hypot(side.b[0] - side.a[0], side.b[1] - side.a[1]), range(rnd, 0.8, 2));
			for (let k = 1 + Math.floor(rnd() * 3); k > 0; k--) if (plant(kit.bushes, u + jitter(1.8, rnd), v + jitter(1.8, rnd), 0.7, 0.35)) done++;
		}
	}

	// The worn ground from the front line at u to the middle of the road, so that no gap stays between the mask and the road. Gives the
	// point at the road edge (local).
	// A drive that is a road has no decals, and no path next to it.
	function toStreet(u: number, width: number, path = false): number[] {
		const a = f.at(u, fv);
		const n = spec.street && nearest([spec.street], a);
		if (!n) return [u, -spec.verge];
		if (spec.roadway) {
			if (!path) {
				out.drives.push(band(a, n.q, spec.roadway));
				out.roadway = [n.q, a];
			}
			return [u, 0];
		}
		out.drives.push(band(a, n.q, width));
		const t = Math.max(0, 1 - spec.street!.width / 2 / (n.dist || 1));
		return f.local(a.map((v, i) => v + (n.q[i] - v) * t));
	}

	// The decals of the drive and the path, and the worn ground for the mask.
	function ground() {
		const rnd = streams("ground");
		const strip = (u0: number, v0: number, u1: number, v1: number, list: Kit["drive"], step: number) => {
			const l = Math.hypot(u1 - u0, v1 - v0);
			const a = Math.atan2(u1 - u0, v1 - v0) * deg;
			const flat = list[0];
			if (!s.decals || !flat || l < flat.length * 0.5) return;
			const n = Math.max(1, Math.round(l / (flat.length * step)));
			for (let i = 0; i < n; i++) {
				const d = list[Math.floor(rnd() * list.length)];
				const q = f.at(u0 + ((u1 - u0) * (i + 0.5)) / n, v0 + ((v1 - v0) * (i + 0.5)) / n);
				out.decals.push({ model: d.model, x: q[0], y: q[1], yaw: norm(f.yaw + a + (rnd() < 0.5 ? 180 : 0) + jitter(2, rnd)), fit: "flat", reach: d.length / 2 });
			}
		};
		const half = use === "hall" ? 2.8 : use === "civic" ? 1.1 : 1.7;
		// A garage at the street has no drive in the yard, but it has one to the road.
		const start = driveEnd > 0 ? toStreet(gu, half * 2 - 0.6) : [gu, 0];
		if (driveEnd > 1) {
			if (use !== "civic") strip(gu, start[1], gu, driveEnd, kit.drive, 0.85);
			out.worn.push(f.box(gu, driveEnd / 2, 0, half, driveEnd / 2));
		}
		for (const [u0, v0, u1, v1] of paths) {
			// Stones on the path of a home with money.
			if (spec.wealth > 0.4) strip(u0, v0, u1, v1, kit.path, 1.02);
			out.worn.push(f.box((u0 + u1) / 2, (v0 + v1) / 2, 0, Math.abs(u1 - u0) / 2 + 0.7, Math.abs(v1 - v0) / 2 + 0.7));
			// A path to a door in the front fence.
			if (v1 === 0) toStreet(u1, 0.8, true);
		}
		for (const h of out.sheds) {
			const [c, t] = h.tip.map((q) => f.local(q));
			const l = Math.hypot(t[0] - c[0], t[1] - c[1]) || 1;
			const e = [(t[0] - c[0]) / l, (t[1] - c[1]) / l];
			out.worn.push(f.box(t[0] + e[0] * 0.9, t[1] + e[1] * 0.9, Math.atan2(e[0], e[1]) * deg, l * 0.8, 1.2));
		}
	}
}
