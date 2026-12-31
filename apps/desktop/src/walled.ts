// The buildings of a walled compound (pure part of the settlement generator): each building stands in the line of the wall with a closed
// side to the outside, and its entrance looks into the yard. The wall has a gap there, and joins the sides of the building.
// Directions are degrees clockwise. In a model: from +z. In the world: from north.
import type { Boundary } from "./boundary";
import { overlap, type Placement } from "./buildings";
import type { BuildingInfo } from "./data";
import { INTO, SLACK } from "./fences";
import { across, deg, Frame, inset, insetTest, norm, range, stand, type Rnd } from "./plotframe";
import type { Pick } from "./settlestyles";

// A side of a building that can be a part of a wall: its direction, the distance from the edge of the footprint to the face of the
// building there, and the two ends of the face along the wall (meters from the center of the footprint, in the direction of the wall:
// counterclockwise around the yard).
export interface Face {
	out: number;
	depth: number;
	from: number;
	to: number;
}

// A part of a wall line that is a building (world meters).
export type Join = [number[], number[]];

// The smallest free width between a building and a wall or a different building (meters).
const PASS = 0.9;
// The free distance in front of an entrance (meters).
const ROOM = 3;

// The outer doors of a building: the point on the side of the footprint, and the direction of the side. A door that is far from the
// sides is in the building.
export function doorSides(i: BuildingInfo): { x: number; z: number; a: number }[] {
	const f = i.footprint;
	return i.doors.flatMap(([x, z]) => {
		// The front side when it is near, else the nearest side.
		const list = [[0, f[3] - z], [90, f[2] - x], [180, z - f[1]], [270, x - f[0]]].sort((q, r) => q[1] - r[1]);
		const [a, l] = list.find((q) => q[0] === norm(i.front) && q[1] < 2.1) ?? list[0];
		return l < 2.1 ? [{ x: a === 90 ? f[2] : a === 270 ? f[0] : x, z: a === 0 ? f[3] : a === 180 ? f[1] : z, a }] : [];
	});
}

// The distance along a ray (origin o, unit direction d) to the first solid part (planes [nx, ny, nz, d]), or Infinity.
function hit(solids: number[][][], o: number[], d: number[]): number {
	let best = Infinity;
	for (const part of solids) {
		let [a, b] = [0, Infinity];
		for (const [x, y, z, w] of part) {
			const n = x * d[0] + y * d[1] + z * d[2];
			const e = w - (x * o[0] + y * o[1] + z * o[2]);
			if (Math.abs(n) < 1e-9) b = e < 0 ? -1 : b;
			else if (n > 0) b = Math.min(b, e / n);
			else a = Math.max(a, e / n);
			if (a > b) break;
		}
		if (a <= b) best = Math.min(best, a);
	}
	return best;
}

const known = new WeakMap<BuildingInfo, Face[]>();
// The sides of a building that can be a part of a wall: closed at 0.8 m above the ground, without an entrance. The first one is the side
// away from the entrance when it can be.
export function faces(i: BuildingInfo): Face[] {
	const old = known.get(i);
	if (old) return old;
	const f = i.footprint;
	const doors = new Set(doorSides(i).map((d) => d.a));
	const list = [180, 90, 270].map((t) => norm(i.front + t)).filter((a) => !doors.has(a)).flatMap((out): Face[] => {
		const [s, c] = [Math.round(Math.sin(out / deg)), Math.round(Math.cos(out / deg))];
		const half = (s ? f[2] - f[0] : f[3] - f[1]) / 2;
		const wide = (s ? f[3] - f[1] : f[2] - f[0]) / 2;
		if (!i.solids?.length) return [{ out, depth: 0, from: -wide, to: wide }];
		const n = Math.max(8, Math.round(wide / 0.125));
		const at = (k: number) => ((k + 0.5) / n) * 2 * wide - wide;
		const d = Array.from({ length: n }, (_, k) => hit(i.solids!, [(f[0] + f[2]) / 2 + s * half - c * at(k), (i.ground ?? 0) + 0.8, (f[1] + f[3]) / 2 + c * half + s * at(k)], [-s, 0, -c]));
		const depth = [...d].sort((x, y) => x - y)[Math.floor(n * 0.2)];
		const on = d.flatMap((x, k) => (x < depth + 0.6 ? [k] : []));
		const [from, to] = [at(on[0] - 0.5), at(on[on.length - 1] + 0.5)];
		// A short face, a face with a large opening, and a face that is far in the footprint are not a wall.
		return depth < 1.1 && to - from > Math.min(4, wide) && on.length > (on[on.length - 1] - on[0] + 1) * 0.75 ? [{ out, depth, from, to }] : [];
	});
	known.set(i, list);
	return list;
}

// The wall line around a yard: its corners (counterclockwise), and for each side the parts that a building of a neighbor fills.
export interface Line {
	ring: number[][];
	joins: Join[];
	// The place of the gate on the side 0 (meters from its first corner).
	gate: [number, number];
	// The shortest part of a wall (one panel), and the length of a corner piece.
	least: number;
	arm: number;
	// The side line of the last plot, with the same two values of its wall.
	last?: { side: [number[], number[]]; least: number; arm: number };
	// A drawn compound: its outline. The quad is then only a box around it.
	shape?: Boundary;
	// The cells of the grid of the ways that are in the yard (1) or not (-1). The tries of one compound share them.
	cells?: Int8Array;
	// A grid wall: for each side, the distance from its two ends to the first and to the last piece.
	grid?: [number, number][];
}

// The two ends of a join along the side a to b, or null when it is not on this side. `over`: how far the side goes on at its two ends.
export function onSide(a: number[], b: number[], j: Join, over = [0, 0]): [number, number] | null {
	const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
	const d = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
	const [p, q] = j.map((e) => [(e[0] - a[0]) * d[0] + (e[1] - a[1]) * d[1], (e[1] - a[1]) * d[0] - (e[0] - a[0]) * d[1]]);
	if (Math.abs(p[1]) > 0.35 || Math.abs(q[1]) > 0.35) return null;
	const [from, to] = [Math.max(-over[0], Math.min(p[0], q[0])), Math.min(l + over[1], Math.max(p[0], q[0]))];
	return to - from > 0.2 ? [from, to] : null;
}

// Joined intervals.
export function merged(list: [number, number][]): [number, number][] {
	const out: [number, number][] = [];
	for (const [a, b] of [...list].sort((x, y) => x[0] - y[0])) {
		const last = out[out.length - 1];
		if (last && a < last[1] + 0.05) last[1] = Math.max(last[1], b);
		else out.push([a, b]);
	}
	return out;
}

interface Built {
	place: Placement;
	box: number[][];
	// The box without the edge of the roof and the foot of the walls: two buildings that touch.
	core: number[][];
	room: number[][];
	sides: number[];
	door: number[];
}

// Put the buildings in the wall line. A building without a closed side stands free in the yard, and one without a place is left out.
// `blocked`: the ground that is not in the yard. `lane`: the ground behind the gate. `ok` tests the ground under a building. The result
// has a path from the gate to each entrance (world points).
export function enclose(list: Pick[], quad: number[][], line: Line, blocked: number[][][], lane: number[][], rnd: Rnd, ok: (ring: number[][]) => boolean): { houses: { place: Placement; pick: Pick }[]; joins: Join[]; paths: number[][][]; misfit: number } {
	const { ring, gate, least, arm, shape, grid } = line;
	const n = ring.length;
	const sides = ring.map((a, i) => {
		const b = ring[(i + 1) % n];
		const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
		const d = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
		// Two plots have one wall between them: the longer side, with the buildings of the two plots.
		const own = line.last && onSide(a, b, line.last.side) ? line.last : { least, arm };
		const ends = [line.last?.side ?? []].flatMap((q) => (own === line.last ? q.map((e) => (e[0] - a[0]) * d[0] + (e[1] - a[1]) * d[1]) : []));
		const over = [Math.max(0, -Math.min(0, ...ends)), Math.max(l, ...ends) - l];
		return { a, l, d, over, least: Math.max(own.least, least), arm: Math.max(own.arm, arm), out: norm(Math.atan2(d[1], -d[0]) * deg), next: line.joins.flatMap((j) => [onSide(a, b, j, over) ?? []]).filter((o): o is [number, number] => o.length > 0), own: [] as [number, number][] };
	});
	// A corner of about 90 degrees (at the start of a side): a building can fill it.
	const square = sides.map((s, i) => {
		const p = sides[(i + n - 1) % n];
		return Math.abs(p.d[0] * s.d[0] + p.d[1] * s.d[1]) < 0.04 && p.d[0] * s.d[1] - p.d[1] * s.d[0] > 0;
	});
	// The two sides at a step of the outline.
	const step = sides.findIndex((s, i) => {
		const p = sides[(i + n - 1) % n];
		return p.d[0] * s.d[1] - p.d[1] * s.d[0] < 0;
	});
	const inner = step < 0 ? [] : [step, (step + n - 1) % n];
	const built: Built[] = [];
	const result: { place: Placement; pick: Pick }[] = [];
	const joins: Join[] = [];
	const at = (i: number, t: number, v = 0) => [sides[i].a[0] + sides[i].d[0] * t - sides[i].d[1] * v, sides[i].a[1] + sides[i].d[1] * t + sides[i].d[0] * v];
	// The free parts of a wall line hold one panel or more, and the corner pieces. Between a corner and a gate, the corner piece is enough.
	const fits = (i: number, own: [number, number][]) => {
		const { least, arm, over } = sides[i];
		if (grid) return parts(i, own).every((f) => Math.abs(f) < SLACK || f > least - INTO);
		const l = sides[i].l + over[1];
		const cuts = merged([...own, ...sides[i].next, ...(i ? [] : [gate])]);
		return [...cuts, [l, l]].every(([from], k) => {
			const free = from - (k ? cuts[k - 1][1] : -over[0]);
			return free < 0.05 || (k === 0 && Math.abs(free - arm) < 0.05) || (k === cuts.length && Math.abs(free - arm) < 0.05) || free > least + (k ? 0 : arm) + (k === cuts.length ? arm : 0) - 0.01;
		});
	};
	// A grid wall: the lengths of the free parts of a side, without the corner pieces.
	const parts = (i: number, own: [number, number][], cuts = merged([...own, ...sides[i].next, ...(i ? [] : [gate])])) => {
		const { l, over } = sides[i];
		// A building in the corner has no corner piece.
		return [...cuts, [l + over[1], l + over[1]]].map(([from], k) => from - (k ? cuts[k - 1][1] : -over[0]) - (k || from < 0.05 - over[0] ? 0 : grid![i][0]) - (k < cuts.length || (k && cuts[k - 1][1] > l + over[1] - 0.05) ? 0 : grid![i][1]));
	};
	// The length by which the pieces do not fit, for the whole side: two pieces overlap there, and this shows. A building hides a part of it.
	const misfit = (i: number, own: [number, number][]) => {
		const cuts = merged([...own, ...sides[i].next, ...(i ? [] : [gate])]);
		const list = parts(i, own, cuts);
		const house = (c?: [number, number]) => (c && (i || Math.abs(c[0] - gate[0]) > 0.01 || c[1] > gate[1] + 0.01) ? 1 : 0);
		return list.reduce((t, f, k) => t + (f < SLACK ? 0 : Math.max(0, Math.ceil((f - SLACK) / least) * least - f - INTO * (house(cuts[k - 1]) + house(cuts[k])) - 0.02)), 0);
	};
	const go = at(0, (gate[0] + gate[1]) / 2, 1.2);
	// Test a building that has its center at c and its model yaw. `used`: its sides of the ring.
	const test = (p: Pick, c: number[], yaw: number, used: number[]): Built | null => {
		const { width, depth } = across(p.info!, p.info!.front);
		const place = stand(p, c, yaw, p.info!.front);
		const f = new Frame([[c[0], c[1]], [c[0] + Math.cos((yaw + p.info!.front) / deg), c[1] - Math.sin((yaw + p.info!.front) / deg)]]);
		const about = f.local(c);
		const box = (w: number, d0: number, d1: number) => f.box(about[0], about[1] + (d0 + d1) / 2, 0, w / 2, (d1 - d0) / 2);
		const small = box(width - 0.1, -depth / 2 + 0.05, depth / 2 - 0.05);
		const core = box(width - 0.9, -depth / 2 + 0.45, depth / 2 - 0.45);
		const large = box(width + PASS * 2, -depth / 2 - PASS, depth / 2 + PASS);
		const room = box(Math.min(width, 3), depth / 2, depth / 2 + ROOM);
		// In a drawn compound: only the sides that the building is a part of are near it.
		if (shape && !(shape.deep(c, 0.5) && shape.holds(room) && !ring.some((q, i) => !used.includes(i) && overlap([q, ring[(i + 1) % n]], large)))) return null;
		if (!shape && sides.some((s, i) => !used.includes(i) && [...small, ...room].some((q, k) => (q[1] - s.a[1]) * s.d[0] - (q[0] - s.a[0]) * s.d[1] < (k < 4 ? PASS : 0.3) && inset(quad, q) < PASS))) return null;
		if (overlap(lane, small) || blocked.some((b) => overlap(b, room) || overlap(b, used.some((i) => inner.includes(i)) ? small : large))) return null;
		if (built.some((b) => overlap(b.box, room) || overlap(b.room, small) || (b.sides.some((i) => used.includes(i)) ? overlap(b.core, core) : overlap(b.box, large)))) return null;
		if (!ok(place.ring)) return null;
		const tip = place.tip[1];
		return { place, box: small, core, room, sides: used, door: tip.map((v, k) => v + ((v - c[k]) / (depth / 2)) * 1.1) };
	};
	const add = (p: Pick, b: Built | null, cuts: [number, number, number][]): boolean => {
		if (!b) return false;
		built.push(b);
		// Each entrance has a way to the gate.
		if (!ways()) {
			built.pop();
			return false;
		}
		result.push({ place: b.place, pick: p });
		for (const [i, from, to] of cuts) {
			sides[i].own.push([from, to]);
			joins.push([at(i, from), at(i, to)]);
		}
		return true;
	};
	let paths: number[][][] = [];
	const yard = shape ? (q: number[]) => shape.deep(q, 0.5) : insetTest(quad, 0.5);
	// The widest ones first. One building of 16 stands free in the yard, as on the official maps, and each one without a closed side.
	const all = [...list].sort((a, b) => across(b.info!, b.info!.front).width - across(a.info!, a.info!.front).width).map((p) => ({ p, wall: faces(p.info!).length > 0 && rnd() < 0.94 }));
	const out = all.filter((x) => !x.wall || !inWall(x.p));
	// A drawn compound can have sides that are shorter than a house: the houses without a place in the wall stand behind it.
	for (const { p, wall } of out) if (!wall || shape || !built.length) free(p);
	ways(true);
	return { houses: result, joins, paths, misfit: grid ? sides.reduce((t, s, i) => t + misfit(i, s.own), 0) : 0 };

	function inWall(p: Pick): boolean {
		const info = p.info!;
		const all = faces(info);
		const tries: { i: number; face: Face; t: number; side?: Face; w: number; touch?: boolean }[] = [];
		// Two of 3 buildings go next to a building that is there, without a gap: the next generation builds there.
		const next = rnd() < 0.67;
		sides.forEach((s, i) => {
			for (const face of all) {
				const wide = across(info, face.out).width / 2;
				const w = (norm(face.out - info.front) === 180 ? 1 : 0.4) * (i ? 1 : 0.5);
				const [e0, e1] = [square[i], square[(i + 1) % n]];
				// In a corner: the next side of the building is closed too.
				const [before, after] = [90, -90].map((t) => all.find((x) => x.out === norm(face.out + t)));
				const into = across(info, face.out).depth / 2 - face.depth;
				// The two faces go up to the corner.
				if (e0 && before && wide - before.depth + face.from < 0.6 && into - before.to < 0.6) tries.push({ i, face, side: before, t: wide - before.depth, w: w * 4 });
				if (e1 && after && wide - after.depth - face.to < 0.6 && into + after.from < 0.6) tries.push({ i, face, side: after, t: s.l - wide + after.depth, w: w * 4 });
				for (const [a, b] of s.own) tries.push({ i, face, t: a - face.to, w, touch: next }, { i, face, t: b - face.from, w, touch: next });
				if (!i) tries.push({ i, face, t: gate[0] - face.to, w: w * 1.5 }, { i, face, t: gate[1] - face.from, w: w * 1.5 });
				// Whole panels from a corner to the building.
				if (grid) {
					const [p, q] = grid[i];
					for (let l = 0; l + face.to - face.from < s.l; l += least) tries.push({ i, face, t: p + l - face.from, w }, { i, face, t: s.l - q - l - face.to, w });
				} else for (let l = s.arm + s.least; l + face.to - face.from < s.l; l += s.least) tries.push({ i, face, t: l - face.from, w }, { i, face, t: s.l - l - face.to, w });
			}
		});
		// The places where the pieces of a grid wall fit come first.
		const good = ({ i, face, side, t }: (typeof tries)[number]) => {
			if (!grid) return 0;
			const s = sides[i];
			const low = t < s.l / 2;
			const cut: [number, number] = [side && low ? 0 : t + face.from, side && !low ? s.l : t + face.to];
			// Not a possible place: see below.
			if (cut[0] < -0.01 || cut[1] > s.l + 0.01 || [...s.own, ...(i ? [] : [gate])].some(([a, b]) => cut[0] < b - 0.01 && cut[1] > a + 0.01)) return 0;
			let sum = misfit(i, [...s.own, cut]);
			if (side) {
				const k = low ? (i + n - 1) % n : (i + 1) % n;
				const into = across(info, face.out).depth / 2 - face.depth;
				sum += misfit(k, [...sides[k].own, low ? [sides[k].l - into + side.from, sides[k].l] : [0, into + side.to]]);
			}
			return sum < 0.01 ? 3 : 0;
		};
		const order = tries.map((x) => ({ ...x, key: rnd() ** (1 / x.w) + (x.touch ? 1 : 0) + good(x) })).sort((a, b) => b.key - a.key);
		return order.some(({ i, face, side, t }) => {
			const s = sides[i];
			const low = side && t < s.l / 2;
			const cut: [number, number] = [side && low ? 0 : t + face.from, side && !low ? s.l : t + face.to];
			if (cut[0] < -0.01 || cut[1] > s.l + 0.01 || [...s.own, ...(i ? [] : [gate])].some(([a, b]) => cut[0] < b - 0.01 && cut[1] > a + 0.01) || !fits(i, [...s.own, cut])) return false;
			const into = across(info, face.out).depth / 2 - face.depth;
			const cuts: [number, number, number][] = [[i, ...cut]];
			if (side) {
				// The wall of the other side of the corner. The center of the building is `into` meters from the corner there.
				const k = low ? (i + n - 1) % n : (i + 1) % n;
				const l = sides[k].l;
				const c2: [number, number] = low ? [l - into + side.from, l] : [0, into + side.to];
				if (c2[0] < 0 || c2[1] > l || [...sides[k].own, ...(k ? [] : [gate])].some(([a, b]) => c2[0] < b && c2[1] > a) || !fits(k, [...sides[k].own, c2])) return false;
				cuts.push([k, ...c2]);
			}
			// The face is a little out of the middle of the wall. Back to back with a building of the neighbor, the two faces touch.
			const shift = s.next.some(([a, b]) => cut[0] < b && cut[1] > a) ? 0.15 : -0.15;
			return add(p, test(p, at(i, t, into + shift), s.out - face.out, cuts.map((c) => c[0])), cuts);
		});
	}

	function free(p: Pick): boolean {
		const { width, depth } = across(p.info!, p.info!.front);
		const f = new Frame(quad);
		for (let k = 0; k < (shape ? 80 : 24); k++) {
			if (shape) {
				// The back is to a side of the outline, mostly near it.
				const s = sides[Math.floor(rnd() * n)];
				const c = at(sides.indexOf(s), rnd() * s.l, depth / 2 + 1.1 + 8 * rnd() ** 3);
				if (add(p, test(p, c, s.out + 180 - p.info!.front, []), [])) return true;
				continue;
			}
			// The entrance looks to the gate or to a side of the yard.
			const face = [180, 180, 90, 270][Math.floor(rnd() * 4)];
			const [w, d] = face === 180 ? [width, depth] : [depth, width];
			const D = Math.max(...quad.map((q) => f.local(q)[1]));
			const [u, v] = [range(rnd, -1, 1) * Math.max(0, f.width / 2 - w / 2 - 1.1), D - d / 2 - range(rnd, 1.1, Math.max(1.2, D * 0.35))];
			if (add(p, test(p, f.at(u, v), f.yaw + face - p.info!.front, []), [])) return true;
		}
		return false;
	}

	// The paths from the gate to the entrances, in steps of 0.7 m around the buildings. False: an entrance has no way to the gate.
	// `last`: keep the paths too, only for the result.
	function ways(last = false): boolean {
		const STEP = 0.7;
		const xs = ring.map((q) => q[0]);
		const ys = ring.map((q) => q[1]);
		const [x0, y0] = [Math.min(...xs), Math.min(...ys)];
		const [nx, ny] = [Math.ceil((Math.max(...xs) - x0) / STEP) + 1, Math.ceil((Math.max(...ys) - y0) / STEP) + 1];
		const cell = (q: number[]) => Math.round((q[1] - y0) / STEP) * nx + Math.round((q[0] - x0) / STEP);
		const point = (c: number) => [x0 + (c % nx) * STEP, y0 + Math.floor(c / nx) * STEP];
		const known = (line.cells ??= new Int8Array(nx * ny));
		const shut = [...blocked.map((b) => insetTest(b, -0.5)), ...built.map((b) => insetTest(b.box, -0.4))];
		const open = (q: number[]) => !shut.some((t) => t(q)) && yard(q);
		const from = new Int32Array(nx * ny).fill(-2);
		const root = cell(go);
		from[root] = -1;
		// The yard stays the same, the buildings do not.
		const enter = (e: number) => {
			const q = point(e);
			known[e] ||= yard(q) ? 1 : -1;
			return known[e] > 0 && !shut.some((t) => t(q));
		};
		// The cells in front of the entrances. The search stops when it has them all.
		const doors = new Set(built.map((b) => cell(b.door)));
		for (const c of doors) if (c !== root && !(c >= 0 && c < from.length && enter(c))) return false;
		doors.delete(root);
		const queue = [root];
		const step = (e: number, c: number) => {
			if (e < 0 || e >= from.length || from[e] !== -2) return;
			if (!enter(e)) return void (from[e] = -3);
			from[e] = c;
			doors.delete(e);
			queue.push(e);
		};
		for (let k = 0; k < queue.length && doors.size; k++) {
			const c = queue[k];
			const x = c % nx;
			if (x > 0) step(c - 1, c);
			if (x < nx - 1) step(c + 1, c);
			step(c - nx, c);
			step(c + nx, c);
		}
		if (doors.size) return false;
		if (!last) return true;
		const out: number[][][] = [];
		for (const b of built) {
			let c = cell(b.door);
			const steps = [b.door];
			for (; c >= 0; c = from[c]) steps.push(point(c));
			steps.push(go);
			// Only the points where the way turns around a building.
			const path = [steps[0]];
			for (let k = 0; k < steps.length - 1; ) {
				let e = steps.length - 1;
				const clear = (q: number[], r: number[]) => {
					const m = Math.ceil(Math.hypot(r[0] - q[0], r[1] - q[1]) / 0.4);
					return Array.from({ length: Math.max(0, m - 1) }, (_, j) => q.map((v, h) => v + ((r[h] - v) * (j + 1)) / m)).every(open);
				};
				while (e > k + 1 && !clear(steps[k], steps[e])) e--;
				path.push(steps[(k = e)]);
			}
			out.push(path);
		}
		paths = out;
		return true;
	}
}
