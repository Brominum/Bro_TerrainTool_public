// The layout of a village of walled compounds (pure part of the settlement generator): the alleys from the roads into the land, the
// outlines of the compounds, and the fields next to them. World meters, yaw in degrees clockwise from north.
import { nearest, pointAt, type Road } from "./buildings";
import { gateWidth, panel, type Item, type PlotPlan } from "./plot";
import { byWeight, choose, range, rows, type Rnd } from "./plotframe";
import type { Kit, WallKit } from "./settlestyles";
import type { Join } from "./walled";

// The smallest distance between two alleys: two compounds have space between them.
const APART = 38;
// The distance from a blunt corner to the first panel of a mud wall: its foot is longer than its top.
export const BLUNT = 0.35;

// The alleys: lines that go from the roads into the land, with bends. The compounds stand along them, so that a village is some rows deep.
// `from`: the parts of the roads that get alleys. `reach`: the usual length. `take`: an alley can start here (a chance), `clear`: the
// ground at a point is free, `rise`: the ground between two points is not too steep.
export function alleys(from: { road: Road; a0: number; a1: number }[], roads: Road[], reach: number, size: number, take: (q: number[]) => boolean, clear: (q: number[]) => boolean, rise: (a: number[], b: number[]) => boolean, rnd: Rnd): (Road & { through?: boolean })[] {
	const out: (Road & { through?: boolean })[] = [];
	const STEP = 4;
	// One alley from q in the direction `yaw` (radians). `start`: the line that it starts from.
	const walk = (q: number[], yaw: number, length: number, start: Road, width: number, deep: number) => {
		const line = [q];
		const own: Road & { through?: boolean } = { line, width };
		const side: { q: number[]; yaw: number }[] = [];
		let next = range(rnd, 18, 34);
		for (let l = STEP; l <= length; l += STEP) {
			const e = line[line.length - 1];
			if (l > next && l < length - 12) {
				side.push({ q: e, yaw });
				// A bend, or a small change of the direction.
				yaw += (rnd() < 0.5 ? -1 : 1) * (rnd() < 0.55 ? range(rnd, 0.2, 0.5) : 0.06);
				next = l + range(rnd, 18, 34);
			}
			const n = [e[0] + Math.sin(yaw) * STEP, e[1] + Math.cos(yaw) * STEP];
			if (!clear(n) || !rise(e, n)) break;
			// Another road that is near: the alley goes to it.
			const far = nearest(roads.filter((r) => r !== start), n);
			if (far && far.dist < 24) {
				if (l > 16 && rise(n, far.q)) own.through = line.push(n, far.q) > 0;
				break;
			}
			const other = nearest(out.filter((r) => r !== start), n);
			// Not the start of an alley at the other side of the same road.
			if (other && other.dist < APART && other.at > 1) {
				if (l > 16 && rnd() < 0.4 && rise(n, other.q)) own.through = line.push(n, other.q) > 0;
				break;
			}
			const back = l > 24 ? nearest([start], n) : null;
			if (back && back.dist < 20) break;
			line.push(n);
		}
		if (line.length < 7) return;
		out.push(own);
		if (deep) for (const s of side) if (rnd() < 0.5) walk(s.q, s.yaw + (rnd() < 0.5 ? -1 : 1) * range(rnd, 1.35, 1.75), reach * range(rnd, 0.6, 1), own, range(rnd, 2.4, 3.4), deep - 1);
	};
	for (const { road, a0, a1 } of from) for (const side of [1, -1]) {
		for (let a = a0 + range(rnd, 8, 40) * size; a < a1 - 6; a += range(rnd, 44, 62) * size) {
			const { q, dir } = pointAt(road.line, a);
			if (!take(q)) continue;
			walk(q, Math.atan2(-dir[1] * side, dir[0] * side) + range(rnd, -0.2, 0.2), reach * range(rnd, 0.7, 1.4), road, range(rnd, 2.8, 4), 1);
		}
	}
	return out;
}

// The quad of a walled compound. The sides lean by `lean` degrees (positive: the back is narrower), and are `more` meters longer than
// `depth`. `shared`: the side line of the last plot, for the side `at` (0: left, 1: right).
export function leaning(quad: number[][], depth: number, lean: number[], more: number[], at: number, shared?: Join): number[][] {
	const [l, r] = quad;
	const w = Math.hypot(r[0] - l[0], r[1] - l[1]) || 1;
	const x = [(r[0] - l[0]) / w, (r[1] - l[1]) / w];
	const make = (k: number) => {
		const back = [l, r].map((c, i) => {
			const a = ((lean[i] * k * Math.PI) / 180) * (i ? -1 : 1);
			let d = [x[0] * Math.sin(a) - x[1] * Math.cos(a), x[1] * Math.sin(a) + x[0] * Math.cos(a)];
			if (shared && at === i) {
				const [p, q] = shared;
				const m = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
				d = [(q[0] - p[0]) / m, (q[1] - p[1]) / m];
			}
			const h = depth + (k > 0.5 ? more[i] : 0);
			return [c[0] + d[0] * h, c[1] + d[1] * h];
		});
		return [l, r, back[1], back[0]];
	};
	// The corner pieces fit angles of 72 to 108 degrees.
	const good = (q: number[][]) => q.every((c, i) => {
		const [p, e] = [q[(i + 3) % 4], q[(i + 1) % 4]];
		const [a, b] = [[p[0] - c[0], p[1] - c[1]], [e[0] - c[0], e[1] - c[1]]];
		return Math.abs(a[0] * b[0] + a[1] * b[1]) < 0.3 * Math.hypot(a[0], a[1]) * Math.hypot(b[0], b[1]);
	});
	return [1, 0.5].map(make).find(good) ?? make(0);
}

// A quad with a step or a cut at one of the `free` corners (0: front left, counterclockwise), or the quad. `r`: a random number for each
// corner. The first side of the ring is on the front side.
export function stepped(quad: number[][], wall: WallKit, r: number[], free: number[]): number[][] {
	const c = free.find((k) => r[k] < (k < 2 ? 0.2 : 0.4));
	if (c === undefined) return quad;
	const [p, o, e] = [quad[(c + 3) % 4], quad[c], quad[(c + 1) % 4]];
	const least = panel(wall);
	const arm = Math.max(0, ...(wall.corner?.arms ?? []));
	const toward = (q: number[], d: number) => o.map((v, i) => v + ((q[i] - v) * d) / Math.hypot(q[0] - o[0], q[1] - o[1]));
	const room = (q: number[]) => Math.hypot(q[0] - o[0], q[1] - o[1]) - 2 * arm - gateWidth(wall) - least;
	const more = (k: number) => (r[(c + k) % 4] * 7) % 1;
	const set = (l: number[][]) => (c ? [...quad.slice(0, c), ...l, ...quad.slice(c + 1)] : [l[l.length - 1], ...quad.slice(1), ...l.slice(0, -1)]);
	// A cut corner (one or two panels at 45 degrees): it looks like the round corners of old walls.
	if (more(3) < 0.4) {
		// With some space for the foot of a mud wall at the two ends (see BLUNT).
		const d = (wall.pitch * (more(1) < 0.5 ? 1 : 2) + BLUNT * 2) / Math.SQRT2;
		return Math.min(room(p), room(e)) > d ? set([toward(p, d), toward(e, d)]) : quad;
	}
	// A step: whole panels between the corner pieces, up to 45 % of a side. The rest of the side holds a gate and a panel.
	const cut = (q: number[], k: number) => {
		const n = Math.floor(Math.min(Math.hypot(q[0] - o[0], q[1] - o[1]) * 0.45, room(q)) / least - (2 * arm) / least);
		return n < 1 ? 0 : Math.max(1, Math.round(n * k)) * least + 2 * arm;
	};
	const [a, b] = [cut(p, more(1)), cut(e, more(2))];
	if (!a || !b) return quad;
	const [u, v] = [toward(p, a), toward(e, b)];
	return set([u, u.map((x, i) => x + v[i] - o[i]), v]);
}

// The ground of the alley between two compounds, up to the back of the shorter one. `first`: the second one is on the right.
export function between(a: number[][], b: number[][], first: boolean): number[][] {
	const [l, r] = first ? [a, b] : [b, a];
	const size = (p: number[], q: number[]) => Math.hypot(q[0] - p[0], q[1] - p[1]);
	const d = Math.min(size(l[1], l[2]), size(r[0], r[3]));
	const to = (p: number[], q: number[]) => p.map((v, i) => v + ((q[i] - v) * d) / size(p, q));
	return [l[1], r[0], to(r[0], r[3]), to(l[1], l[2])];
}

export interface Field {
	ring: number[][];
	walls: Item[];
	plants: Item[];
}

// The fields: each one lies against the wall of a compound, with low walls at its other sides. `count`: the number of fields. `fits` tests a
// quad, `run` makes the wall from a to b with a gap.
export function fields(compounds: PlotPlan[], count: number, kit: Kit, plants: number, fits: (quad: number[][]) => boolean, run: (a: number[], b: number[], wall: WallKit, gap: [number, number] | null) => Item[], rnd: Rnd): Field[] {
	const out: Field[] = [];
	// The sides of the compounds in a random order. The front sides look to a road.
	const list = compounds.flatMap(({ quad }) => [1, 2, 3].map((i) => ({ a: quad[i], b: quad[(i + 1) % 4], key: rnd() * (i === 2 ? 0.7 : 1) }))).sort((x, y) => x.key - y.key);
	for (const { a, b } of list) {
		if (out.length >= count) break;
		const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
		const d = [(a[0] - b[0]) / l, (a[1] - b[1]) / l];
		const n = [-d[1], d[0]];
		const [w, h] = [range(rnd, 26, 52), range(rnd, 24, 50)];
		// From the one or the other end of the side.
		const at = rnd() < 0.5 ? 0 : 1;
		const bend = [0, 1].map(() => range(rnd, -5, 5));
		const quad = [1, 0.75, 0.55, 0.4].map((k) => {
			const [x0, x1] = at ? [0, w * k] : [l - w * k, l];
			const p = (x: number, y: number) => [b[0] + d[0] * x + n[0] * y, b[1] + d[1] * x + n[1] * y];
			return [p(x0, 1), p(x1, 1), p(x1 + bend[0] * k, h * k + bend[1] * k), p(x0 + bend[1] * k, h * k)];
		}).find(fits);
		if (!quad) continue;
		const wall = byWeight(kit.field, rnd);
		const field: Field = { ring: quad, walls: [], plants: crops(quad, kit, plants, rnd) };
		const open = 1 + Math.floor(rnd() * 3);
		if (wall) for (let i = 1; i < 4; i++) {
			const [p, q] = [quad[i], quad[(i + 1) % 4]];
			const s = Math.hypot(q[0] - p[0], q[1] - p[1]);
			// The way into the field: a gap, or a side without a wall.
			if (i === open && rnd() < 0.4) continue;
			const g = range(rnd, 0.15, 0.7) * s;
			field.walls.push(...run(p, q, wall, i === open ? [g, g + 4] : null));
		}
		out.push(field);
	}
	return out;
}

// The plants of a field: rows along one of its sides. Some fields have fruit trees, and some have no plants.
function crops(quad: number[][], kit: Kit, amount: number, rnd: Rnd): Item[] {
	const crop = choose([...kit.crops.map((p) => ({ p, step: 3, weight: p.weight })), ...kit.fruit.slice(0, 1).map((p) => ({ p, step: 6, weight: 2 })), { p: undefined, step: 3, weight: 2 }], (x) => x.weight, rnd);
	return crop?.p ? rows(quad, crop.step, crop.step, crop.step > 5 ? kit.fruit : [crop.p], Math.min(1, amount) * 0.85, crop.step > 5 ? [0.9, 1.1] : [0.9, 1.15], rnd) : [];
}
