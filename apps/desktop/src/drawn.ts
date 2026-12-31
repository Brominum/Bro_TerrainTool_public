// Drawn compounds (pure part of the settlement generator): a polygon of the user is the outline of one walled compound. The outline gets
// sides that are long enough for the panels, the gate goes to the side that looks to the nearest road, and the size gives the buildings.
// plot.ts and walled.ts then fill it as each other compound.
import { Boundary, crossing, ringArea, signed } from "./boundary";
import { nearest, type Road } from "./buildings";
import { PAST, TEE } from "./fences";
import { gateWidth, inward, panel } from "./plot";
import { across, byWeight, type Rnd } from "./plotframe";
import type { Kit, Pick, WallKit } from "./settlestyles";
import { segDist, simplifyRing } from "./shapes";

export interface Drawn {
	id: number;
	ring: number[][];
	// A different settlement has objects in it.
	full?: boolean;
}

// Two outlines go into each other by more than 1 m. Compounds that share a side do not.
export function clash(a: Boundary, b: Boundary): boolean {
	return [[a, b], [b, a]].some(([x, y]) => x.sides.some(([p, q]) => {
		const n = Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / 2);
		return Array.from({ length: n }, (_, i) => p.map((v, k) => v + ((q[k] - v) * i) / n)).some((e) => y.deep(e, 1));
	}));
}

// The gate looks to a road that is not farther than this. Else it has no drive (meters).
const REACH = 150;
// The largest distance between a drawn outline and its outline for a grid wall (meters).
const NEAR = 3;

// The outline for a wall family: counterclockwise, and each side holds a panel between two corner pieces. Null: the ring crosses itself, or
// it is too small.
export function outline(ring: number[][], wall: WallKit): number[][] | null {
	const least = panel(wall) + 2 * Math.max(0, ...(wall.corner?.arms ?? []));
	const open = ring.filter((q, i) => Math.hypot(q[0] - ring[(i + 1) % ring.length][0], q[1] - ring[(i + 1) % ring.length][1]) > 0.01);
	if (open.length < 3) return null;
	const out = simplifyRing(signed(open) < 0 ? [...open].reverse() : open, 0.5).slice();
	const length = (i: number) => Math.hypot(out[(i + 1) % out.length][0] - out[i][0], out[(i + 1) % out.length][1] - out[i][1]);
	// The area that goes away or comes in without the corner i.
	const loss = (i: number) => ringArea([out[(i + out.length - 1) % out.length], out[i], out[(i + 1) % out.length]]);
	while (out.length > 3) {
		const short = out.reduce((k, _, i) => (length(i) < length(k) ? i : k), 0);
		if (length(short) >= least) break;
		const next = (short + 1) % out.length;
		out.splice(loss(short) < loss(next) ? short : next, 1);
	}
	const n = out.length;
	const bad = out.some((a, i) => out.some((c, k) => k > i && crossing(a, out[(i + 1) % n], c, out[(k + 1) % n])));
	return bad || out.some((_, i) => length(i) < least) ? null : out;
}

// The outline for a grid wall (Wall.grid): a ring near it with corners of 90 degrees and sides of whole pieces. At a corner that goes into
// the ring, one of the two walls goes past the other one (see Spec.pass). Null: no such ring is near it, for example for a triangle, a
// circle, and most outlines with one step.
export function onGrid(ring: number[][], wall: WallKit): { ring: number[][]; pass: number[] } | null {
	const unit = panel(wall);
	const arm = Math.max(0, ...(wall.corner?.arms ?? []));
	// The main direction of the sides, modulo 90 degrees.
	let [s, c] = [0, 0];
	ring.forEach((a, i) => {
		const b = ring[(i + 1) % ring.length];
		const [l, w] = [Math.hypot(b[0] - a[0], b[1] - a[1]), Math.atan2(b[1] - a[1], b[0] - a[0]) * 4];
		[s, c] = [s + Math.sin(w) * l, c + Math.cos(w) * l];
	});
	const turn = Math.atan2(s, c) / 4;
	const rot = (q: number[], w: number) => [q[0] * Math.cos(w) - q[1] * Math.sin(w), q[0] * Math.sin(w) + q[1] * Math.cos(w)];
	const flat = ring.map((q) => rot(q, -turn));
	// The sides along x (0) and along y (1), one after the other: sides in the same direction become one, at their mean place.
	const sides: { axis: number; at: number; l: number }[] = [];
	const add = (x: (typeof sides)[number], first = false) => {
		const last = first ? sides[0] : sides[sides.length - 1];
		if (last?.axis === x.axis) [last.at, last.l] = [(last.at * last.l + x.at * x.l) / (last.l + x.l), last.l + x.l];
		else sides.push(x);
	};
	flat.forEach((a, i) => {
		const b = flat[(i + 1) % flat.length];
		const [dx, dy] = [Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])];
		add(dx > dy ? { axis: 0, at: (a[1] + b[1]) / 2, l: Math.hypot(dx, dy) } : { axis: 1, at: (a[0] + b[0]) / 2, l: Math.hypot(dx, dy) });
	});
	if (sides.length > 1 && sides[0].axis === sides[sides.length - 1].axis) add(sides.pop()!, true);
	const n = sides.length;
	if (n < 4 || n > 12) return null;
	// The corner at the start of each side.
	const corners = sides.map((x, i) => {
		const p = sides[(i + n - 1) % n];
		return x.axis ? [x.at, p.at] : [p.at, x.at];
	});
	const inner = inward(corners);
	const reflex = inner.flatMap((v, i) => (v ? [i] : []));
	const step = sides.map((x, i) => corners[(i + 1) % n][x.axis ? 1 : 0] - corners[i][x.axis ? 1 : 0]);
	let best: { cost: number; len: number[]; pass: number[] } | null = null;
	for (let bits = 0; bits < 1 << reflex.length; bits++) {
		const pass = reflex.filter((_, k) => bits & (1 << k));
		// What the two ends of each side add to its whole pieces.
		const end = (corner: number, side: number) => (!inner[corner] ? arm : pass.includes(corner) === (corner === side) ? -PAST : TEE);
		const fix = sides.map((_, i) => end(i, i) + end((i + 1) % n, i));
		const count = step.map((d, i) => Math.max(1, Math.round((Math.abs(d) - fix[i]) / unit)));
		const good = [0, 1].every((axis) => {
			const own = sides.flatMap((x, i) => (x.axis === axis ? [i] : []));
			const off = () => own.reduce((t, i) => t + Math.sign(step[i]) * (fix[i] + count[i] * unit), 0);
			// The sides in the two directions must have the same length: take or give a piece where it changes the least.
			for (let k = 0; k < 20 && Math.abs(off()) > unit / 2; k++) {
				const e = Math.sign(off());
				const costs = own.map((i) => {
					const next = count[i] - e * Math.sign(step[i]);
					return next < 1 ? Infinity : Math.abs(fix[i] + next * unit - Math.abs(step[i])) - Math.abs(fix[i] + count[i] * unit - Math.abs(step[i]));
				});
				const k = costs.indexOf(Math.min(...costs));
				if (costs[k] === Infinity) return false;
				count[own[k]] -= e * Math.sign(step[own[k]]);
			}
			return Math.abs(off()) < 0.03;
		});
		if (!good) continue;
		const len = fix.map((f, i) => f + count[i] * unit);
		const cost = len.reduce((t, l, i) => t + Math.abs(l - Math.abs(step[i])), 0);
		if (!best || cost < best.cost) best = { cost, len, pass };
	}
	if (!best) return null;
	const out = [[0, 0]];
	for (let i = 0; i < n - 1; i++) {
		const d = Math.sign(step[i]) * best.len[i];
		out.push([out[i][0] + (sides[i].axis ? 0 : d), out[i][1] + (sides[i].axis ? d : 0)]);
	}
	// The middle stays where it is.
	const box = (r: number[][], k: number) => (Math.min(...r.map((q) => q[k])) + Math.max(...r.map((q) => q[k]))) / 2;
	const move = [0, 1].map((k) => box(flat, k) - box(out, k));
	const made = out.map((q) => rot([q[0] + move[0], q[1] + move[1]], turn));
	const edge = (r: number[][], q: number[]) => Math.min(...r.map((a, i) => segDist(q[0], q[1], a, r[(i + 1) % r.length])));
	const far = made.some((q) => edge(ring, q) > NEAR) || ring.some((q) => edge(made, q) > NEAR);
	const bad = made.some((a, i) => made.some((p, k) => k > i && crossing(a, made[(i + 1) % n], p, made[(k + 1) % n])));
	return far || bad || signed(made) < 0 ? null : { ring: made, pass: best.pass };
}

// The place of the gate. `ring`: the outline that starts with the side of the gate. `quad`: the box around it in the direction of that side
// (front left, front right, back right, back left). `road`: the road of the drive, if there is one, at the distance `dist` from the middle
// of the side. `clear`: a drive can go from the one point to the other one. Null: no side is long enough for the gate.
export function entrance<R extends Road>(ring: number[][], wall: WallKit, roads: R[], clear: (a: number[], b: number[]) => boolean): { ring: number[][]; quad: number[][]; road?: R; dist: number } | null {
	const shape = new Boundary(ring, true);
	const need = gateWidth(wall) + (wall.corner ? wall.corner.arms[0] + wall.corner.arms[1] : 0) + 0.1;
	const whole = need + panel(wall);
	const inner = inward(ring);
	const sides = ring.flatMap((a, i) => {
		const b = ring[(i + 1) % ring.length];
		const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (l < need) return [];
		const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
		const out = [(b[1] - a[1]) / l, (a[0] - b[0]) / l];
		const near = nearest(roads, m);
		const from = m.map((v, k) => v + out[k] * 0.5);
		// How much the side looks to the road (1: straight to it).
		const look = near ? ((near.q[0] - m[0]) * out[0] + (near.q[1] - m[1]) * out[1]) / (near.dist || 1) : 0;
		const good = near && near.dist < REACH && look > 0.25 && !shape.crosses(from, near.q) && clear(from, near.q);
		// A side without the length for a panel next to the gate has a hole there: only when there is no other one.
		return [{ i, road: good ? roads[near.road] : undefined, dist: near?.dist ?? 0, cost: (l < whole ? 1e3 : 0) + (wall.grid && (inner[i] || inner[(i + 1) % ring.length]) ? 2e3 : 0) + (good ? near.dist + (1 - look) * 15 : 1e6 - l) }];
	});
	if (!sides.length) return null;
	const best = sides.reduce((x, y) => (y.cost < x.cost ? y : x));
	const turned = [...ring.slice(best.i), ...ring.slice(0, best.i)];
	const [a, b] = turned;
	const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
	const x = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
	const us = turned.map((q) => (q[0] - a[0]) * x[0] + (q[1] - a[1]) * x[1]);
	const vs = turned.map((q) => (q[1] - a[1]) * x[0] - (q[0] - a[0]) * x[1]);
	const at = (u: number, v: number) => [a[0] + x[0] * u - x[1] * v, a[1] + x[1] * u + x[0] * v];
	const [u0, u1, v0, v1] = [Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)];
	return { ring: turned, quad: [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)], road: best.road, dist: best.dist };
}

// The main buildings of a drawn compound. A small one has about as many as each other compound: they fill 42 % of the wall line. A large one
// has more open ground. `amount`: 1 is the usual number.
export function households(ring: number[][], kit: Kit, amount: number, rnd: Rnd): Pick[] {
	const around = ring.reduce((t, a, i) => t + Math.hypot(ring[(i + 1) % ring.length][0] - a[0], ring[(i + 1) % ring.length][1] - a[1]), 0);
	const land = ringArea(ring);
	const wide = 0.42 * around * Math.min(1, 100 / around) ** 0.35 * amount;
	const out: Pick[] = [];
	let [line, floor] = [0, 0];
	const add = (l: Pick[]) => {
		const p = byWeight(l, rnd);
		if (!p) return false;
		const q = across(p.info!, p.info!.front);
		if (out.length && (floor + q.width * q.depth > land * 0.45 || line + q.width / 2 > wide)) return false;
		out.push(p);
		[line, floor] = [line + q.width, floor + q.width * q.depth];
		return true;
	};
	add(kit.roles.house);
	if (land > 1000 && rnd() < 0.6) add(kit.roles.barn);
	for (let miss = 0; miss < 3 && out.length < 40; ) if (!add(kit.roles.house)) miss++;
	return out;
}
