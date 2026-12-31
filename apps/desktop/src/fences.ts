// The fences and walls of a settlement (pure part): the panels along a line, the corner pieces, and the poles. World meters.
import { toWorld } from "./buildings";
import { Grid } from "./footprints";
import { debris, panel, type Item } from "./plot";
import { across, byWeight, stand } from "./plotframe";
import type { Pick, WallKit } from "./settlestyles";

// A grid wall (Wall.grid): a gap that does not show, and how far a piece goes into a building (meters).
export const SLACK = 0.12;
export const INTO = 0.9;
// The distance from the middle of a wall to the end of a grid wall that comes to its side.
export const TEE = 0.3;
// The end of a grid wall that goes past the wall that comes to its side: at a part that stands out of the outline (see bump), the two
// ends of the main wall have the 0.56 m between them that the corner pieces are longer than whole pieces.
export const PAST = 0.282;
type End = "corner" | "gate" | "building";

// The panels of a wall family from a to b (world meters). The yard is on the left side of the direction. `gaps` are the parts without
// panels, with the models of the gate or the door that stands there. The panels have the usual distance of the family: when the
// length is not a number of whole panels, they stand a little closer. `trim`: the lengths at the two ends that corner pieces fill.
export function fenceRun(a: number[], b: number[], kit: WallKit, gaps: { from: number; to: number; models: Pick[]; soft?: boolean }[], condition: number, rnd: () => number, trim = [0, 0]): Item[] {
	const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
	const items: Item[] = [];
	if (len < 0.5) return items;
	const d = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
	const line = (Math.atan2(d[0], d[1]) * 180) / Math.PI;
	const put = (p: Pick, at: number, side = 0, out = false) => {
		// The long axis of a panel is along the fence, and the +z side of a panel looks into the yard (as on the official maps), or outside
		// with `out`.
		const f = p.info!.footprint;
		const xLong = f[2] - f[0] >= f[3] - f[1];
		const front = xLong ? 90 : 180;
		const c = [a[0] + d[0] * at - d[1] * side, a[1] + d[1] * at + d[0] * side];
		const pl = stand(p, c, line - (xLong ? 90 : 0) + (out ? 180 : 0), front);
		items.push({ model: p.model, x: pl.x, y: pl.y, yaw: pl.yaw, fit: "along", reach: across(p.info!, front).depth / 2 });
	};
	// A damaged panel in the place of a panel. It is often shorter: it joins the panel before it, and the hole is at its other end (as on
	// the official maps). Two short pieces fill the place when they have the length of a panel.
	const broken = (p: Pick, at: number) => {
		const w = across(p.info!, 180).width;
		const n = Math.max(1, Math.floor((kit.pitch + 0.2) / w));
		for (let i = 0; i < n; i++) put(p, at - kit.pitch / 2 + w * (i + 0.5), debris(p, kit.panels[0]));
	};
	const pole = (at: number) => kit.pole && put(kit.pole, at, 0, kit.out);
	const wide = Math.max(...kit.panels.map((p) => Math.max(p.info!.footprint[2] - p.info!.footprint[0], p.info!.footprint[3] - p.info!.footprint[1])));
	let pos = trim[0];
	const cuts = [...gaps].sort((x, y) => x.from - y.from).map((g) => ({ ...g, from: Math.max(0, g.from), to: Math.min(len, g.to) }));
	const run = (from: number, to: number, soft: End[] = ["corner", "corner"]) => {
		const l = to - from;
		if (l <= 0) return;
		if (kit.grid) return gridRun(from, to, soft);
		const unit = kit.short?.length ?? kit.pitch;
		// A panel that is much longer than the space goes into the gate. There, a pole stands at the gate.
		if (l < unit * (kit.short ? 0.3 : 0.6)) return void (l > 0.25 && pole(from > trim[0] ? from : to));
		// Short panels at one end, when the length needs them.
		const units = Math.max(1, Math.ceil(l / unit - 0.08));
		const per = Math.round(kit.pitch / unit);
		const rest = units % per;
		const n = Math.floor(units / per) + rest;
		const first = rest > 0 && rnd() < 0.5;
		// How far two panels go into each other.
		const over = n > 1 ? (units * unit - l) / (n - 1) : 0;
		let start = n > 1 ? from : from + (l - units * unit) / 2;
		let last = 0;
		for (let i = 0; i < n; i++) {
			const short = rest > 0 && (first ? i < rest : i >= n - rest);
			const size = short ? unit : kit.pitch;
			const at = start + size / 2;
			const bad = !short && kit.bad.length && rnd() < Math.max(0, 0.75 - condition) * 0.6;
			if (bad) broken(byWeight(kit.bad, rnd)!, at);
			// Two panels that overlap do not have the same plane.
			else put(short ? kit.short! : byWeight(kit.panels, rnd)!, at, over > 0.03 && i % 2 ? 0.02 : 0, kit.out);
			// A wooden panel is shorter than its distance to the next one: a pole closes the gap.
			if (i && wide < at - last - 0.1) pole((at + last) / 2);
			last = at;
			start += size - over;
		}
		// A corner piece needs no pole.
		if (from > trim[0] || !trim[0]) pole(from);
		if (to < len - trim[1] || !trim[1]) pole(to);
	};
	// The pieces of a grid wall have no gap and no overlap. A length that is not a number of whole pieces: the rest goes into the building at
	// a `soft` end (up to INTO). What is left is one overlap, next to the last piece at that end, or at a corner. The pieces next to a gate
	// do not move: their foot would go into the doorway.
	const gridRun = (from: number, to: number, ends: End[]) => {
		const soft = ends.map((e) => e === "building");
		// The end that can move more: a building, then a corner.
		const [a, b] = soft[0] === soft[1] && ends[0] !== ends[1] ? ends.map((e) => e !== "gate") : soft;
		const unit = panel(kit);
		const l = to - from;
		if (l < SLACK) return;
		const n = Math.max(1, Math.ceil((l - SLACK) / unit));
		let rest = n * unit - l;
		// A small gap stays at the soft end, or half of it at each end.
		if (rest <= 0) [from, to] = a === b ? [from - rest / 2, to + rest / 2] : a ? [from - rest, to] : [from, to + rest];
		else {
			const at = soft.map((s) => (s ? Math.min(INTO, rest / (soft[0] && soft[1] ? 2 : 1)) : 0));
			[from, to] = [from - at[0], to + at[1]];
			rest = Math.max(0, rest - at[0] - at[1]);
			// One piece between two ends that do not move.
			if (n === 1 && rest > 0) [from, to] = a === b ? [from - rest / 2, to + rest / 2] : a ? [from - rest, to] : [from, to + rest];
		}
		if (!(rest > 0.01) || n === 1) rest = 0;
		// The overlap is at the last piece: at the end of the run, or at its start. That piece is a short one.
		const back = a && !b;
		const free = rest ? n - 1 : n;
		const per = Math.round(kit.pitch / unit);
		const list = [...Array.from({ length: Math.floor(free / per) }, () => per), ...Array.from({ length: free % per }, () => 1)];
		if (rnd() < 0.5) list.reverse();
		let at = back ? to : from;
		const place = (k: number, c: number) => put(k > 1 || !kit.short ? byWeight(kit.panels, rnd)! : kit.short, c, 0, kit.out);
		for (const k of list) {
			place(k, at + ((back ? -1 : 1) * k * unit) / 2);
			at += (back ? -1 : 1) * k * unit;
		}
		if (rest) place(1, back ? from + unit / 2 : to - unit / 2);
	};
	let before: End = "corner";
	for (const g of cuts) {
		const end = g.soft ? "building" : "gate";
		run(pos, g.from, [before, end]);
		before = end;
		const total = g.models.reduce((t, m) => t + m.info!.footprint[2] - m.info!.footprint[0], 0);
		let at = (g.from + g.to - total) / 2;
		for (const m of g.models) {
			const w = m.info!.footprint[2] - m.info!.footprint[0];
			put(m, at + w / 2);
			at += w;
		}
		pos = Math.max(pos, g.to);
	}
	run(pos, len - trim[1], [before, "corner"]);
	return items;
}

// The corner piece of a wall family at the corner c, between the corners before and after it (counterclockwise). Null: the angle is not
// near 90 degrees. At an inner corner (a step in the outline), the piece stands the other way around.
export function cornerPiece(before: number[], c: number[], after: number[], kit: WallKit): { item: Item; arms: number[] } | null {
	const p = kit.corner!;
	const to = (q: number[]) => (Math.atan2(q[0] - c[0], q[1] - c[1]) * 180) / Math.PI;
	const angle = ((((to(after) - to(before)) % 360) + 540) % 360) - 180;
	const x = to(angle < 0 ? after : before);
	const open = Math.abs(angle) - 90;
	if (Math.abs(open) > 20) return null;
	// The longer arm gets the smaller part of the error of the angle.
	const yaw = x + (open * p.arms[1]) / (p.arms[0] + p.arms[1]) - p.first;
	const o = toWorld(p.at, [0, 0], yaw);
	const item = { model: p.model, x: c[0] - o[0], y: c[1] - o[1], yaw: ((yaw % 360) + 360) % 360 };
	return { item, arms: angle < 0 ? [p.arms[1], p.arms[0]] : p.arms };
}

// The poles without the ones that stand in a corner piece (at its corner point) or in a different pole. The thickest pole stays.
export function onePole(fences: Item[], corners: number[][], kits: WallKit[]): Item[] {
	const size = new Map(kits.flatMap((k) => (k.pole ? [[k.pole.model, across(k.pole.info!, 0).width] as const] : [])));
	const taken = new Grid<number[]>(4);
	const near = (x: number, y: number) => [...taken.near([x - 0.3, y - 0.3, x + 0.3, y + 0.3])].some((q) => Math.hypot(q[0] - x, q[1] - y) < 0.3);
	for (const c of corners) taken.add([...c, ...c], c);
	const poles = fences.filter((f) => size.has(f.model)).sort((a, b) => size.get(b.model)! - size.get(a.model)!);
	return [...fences.filter((f) => !size.has(f.model)), ...poles.filter((f) => !near(f.x, f.y) && (taken.add([f.x, f.y, f.x, f.y], [f.x, f.y]), true))];
}

// The length of a side with whole panels (`least` of them or more) between its corner pieces, and with `more` meters for a gate.
export function whole(length: number, w: WallKit, more = 0, least = 1): number {
	const fixed = more + (w.corner ? w.corner.arms[0] + w.corner.arms[1] : 0);
	return Math.max(least, Math.ceil((length - fixed) / w.pitch - 1e-6)) * w.pitch + fixed;
}
