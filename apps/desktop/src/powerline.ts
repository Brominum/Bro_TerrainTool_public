// Power lines (pure part): poles along a line shape and the wires between them. Local meters (x east, y north), yaw in degrees
// clockwise from north. The shape editor (shapeview.ts) makes the objects again when the line or its settings change.
// The sets use the scaled wires of Tanoa and Livonia: one 50 m wire model, turned and pitched from attach point to attach point,
// with a uniform scale of length / 50. The attach points come from the object matrices of Tanoa.wrp and enoch.wrp.
import { axes } from "./transform";
import { curve, type Shape } from "./shapes";

// Settings of a power line on a line shape.
export interface PowerSettings {
	// Key of POWER_SETS.
	set: string;
	// Largest distance between two poles (meters). Each run of the line gets the smallest number of equal spans not longer than this.
	spacing: number;
	// Distance from the line to the right side, in meters (for example from a road center line).
	side: number;
	// Turn all poles 180 degrees (the arms of an asymmetric pole go to the other side).
	flip: boolean;
	// End poles at the two ends of the line, when the set has an end pole.
	ends: boolean;
	// Each Nth pole is the alternative pole of the set (for example a lamp pole), from the first pole. 1: all poles. 0: none.
	// An end pole stays an end pole.
	altEvery: number;
	// The first and the last pole are this distance (meters, along the line) from the start and the end of the line.
	trimStart: number;
	trimEnd: number;
}

// A pole model and its attach points: (x, y, z) in the model frame (x right, y up, z front, centered origin as in the WRP).
// `inset`: the wire ends this distance before the attach point, toward the other pole (the wire stops at the face of the arm).
// `yaw`: added to the yaw of the pole, for a model with its arm along its z axis (the line then goes along the x axis).
export interface PoleType {
	model: string;
	slots: number[][];
	inset: number;
	yaw?: number;
}

// A set of poles and wires. All pole types of a set have the same number of slots, in the same order. `wires[i]` is the wire model
// of slot i. `endY`: the height of the wire ends above the wire origin, at scale 1. `length`: the wire length at scale 1.
export interface PowerSet {
	label: string;
	pole: PoleType;
	end?: PoleType;
	alt?: PoleType;
	altLabel?: string;
	wires: string[];
	length: number;
	endY: number;
	spacing: number;
}

const W = "powerline_01_wire_50m_f";
const WM = "powerline_01_wire_50m_main_f";
const WT = "telephoneline_01_wire_50m_main_f";
// The three phases: the left wire, the center wire (with the map icon), and the right wire.
const PHASES = [W, WM, W];
const row = (xs: number[], y: number, z: number) => xs.map((x) => [x, y, z]);

export const POWER_SETS: Record<string, PowerSet> = {
	// Altis has these poles without wires. The slots are on the insulators of the visual LOD. The arm is along the model z axis
	// (+z: right side of the line). The lamp pole is the same pole with a lamp at -z: its slots move by the shift of the bounding center.
	altisWooden: {
		label: "Altis: wooden pole",
		pole: { model: "powerpolewooden_f", slots: [[0, 6.45, -1.05], [0, 6.45, 0.15], [0, 6.45, 1.05]], inset: 0, yaw: 90 },
		alt: { model: "powerpolewooden_l_f", slots: [[0, 5.94, -0.75], [0, 5.94, 0.45], [0, 5.94, 1.35]], inset: 0, yaw: 90 },
		altLabel: "lamp pole",
		wires: PHASES,
		length: 50,
		endY: 0.394,
		spacing: 45,
	},
	tanoaSmall: {
		label: "Tanoa: small concrete pole",
		pole: { model: "powerline_01_pole_small_f", slots: row([-0.85, 0, 0.8], 3.55, 0), inset: 0.2 },
		alt: { model: "powerline_01_pole_lamp_f", slots: row([-1.85, -0.95, -0.15], 3.55, 0), inset: 0.2 },
		altLabel: "lamp pole",
		wires: PHASES,
		length: 50,
		endY: 0.394,
		spacing: 50,
	},
	tanoaTall: {
		label: "Tanoa: tall concrete pole",
		pole: { model: "powerline_01_pole_tall_f", slots: row([-0.85, 0, 0.8], 7.08, 0), inset: 0.2 },
		wires: PHASES,
		length: 50,
		endY: 0.394,
		spacing: 50,
	},
	tanoaTransformer: {
		label: "Tanoa: small pole, transformers",
		pole: { model: "powerline_01_pole_small_f", slots: row([-0.85, 0, 0.8], 3.55, 0), inset: 0.2 },
		alt: { model: "powerline_01_pole_transformer_f", slots: row([-0.9, 0, 0.8], 5.25, -0.15), inset: 0 },
		altLabel: "transformer pole",
		wires: PHASES,
		length: 50,
		endY: 0.394,
		spacing: 50,
	},
	livoniaLarge: {
		label: "Livonia: concrete pole, wide arm",
		pole: { model: "powerline_03_pole_f", slots: row([-1.4, 0, 1.4], 4.58, 0.1), inset: 0 },
		end: { model: "powerline_03_pole_end_f", slots: row([-1.4, 0, 1.4], 4.6, 0.45), inset: 0 },
		wires: PHASES,
		length: 50,
		endY: 0.394,
		spacing: 50,
	},
	livoniaSmall: {
		label: "Livonia: wooden pole, small arm",
		pole: { model: "powerline_02_pole_small_f", slots: [[-0.85, 5.3, 0.15], [0, 5.4, 0.15], [0.8, 5.3, 0.15]], inset: 0 },
		// shortcut: not on Livonia. The slots are those of the end pole with the "A" arm, moved by the shift of the bounding center.
		end: { model: "powerline_02_pole_small_end_f", slots: [[-0.85, 5.3, 0.05], [0, 5.4, 0.05], [0.8, 5.3, 0.05]], inset: 0 },
		// shortcut: not on Livonia. The slots of the small pole, moved by the shift of the bounding center (x -0.12).
		alt: { model: "powerline_02_pole_small_lamp_f", slots: [[-0.97, 5.3, 0.15], [-0.12, 5.4, 0.15], [0.68, 5.3, 0.15]], inset: 0 },
		altLabel: "lamp pole",
		wires: PHASES,
		length: 50,
		endY: 0.394,
		spacing: 50,
	},
	livoniaPhone: {
		label: "Livonia: telephone line",
		pole: { model: "powerline_02_pole_small_hook_f", slots: [[0.15, 4.67, 0]], inset: 0 },
		end: { model: "powerline_02_pole_small_hook_end_f", slots: [[-0.05, 4.6, 0]], inset: 0 },
		wires: [WT],
		length: 50,
		endY: 0.39,
		spacing: 44,
	},
};

export function newPower(set = "livoniaLarge"): PowerSettings {
	return { set, spacing: POWER_SETS[set].spacing, side: 0, flip: false, ends: true, altEvery: 0, trimStart: 0, trimEnd: 0 };
}

// One pole: the position, the yaw (the front of the pole points along the line), and its type.
export interface PolePlace {
	x: number;
	y: number;
	yaw: number;
	type: PoleType;
}

// The pole positions along the line. A sharp line has a pole at each point, and equal spans between the points. A smooth line has
// equal spans along the curve. The yaw of a pole is the mean of the directions of its two spans.
// `closed`: the last pole connects to the first pole.
export function polePlaces(s: Pick<Shape, "points" | "smooth" | "closed" | "kind">, ps: PowerSettings): { poles: PolePlace[]; closed: boolean } {
	const set = POWER_SETS[ps.set];
	const none = { poles: [], closed: false };
	if (!set || s.points.length < 2) return none;
	const max = Math.max(5, ps.spacing);
	// A closed line has no ends to trim.
	const line = s.closed ? curve(s, 2) : trim(curve(s, 2), ps.trimStart ?? 0, ps.trimEnd ?? 0);
	if (line.length < 2) return none;
	// The runs: each segment of a sharp line, or all of the curve of a smooth line.
	const runs = s.smooth && s.points.length > 2 ? [line] : line.slice(1).map((b, i) => [line[i], b]);
	const pts: number[][] = [];
	for (const run of runs) {
		const lens = run.slice(1).map((b, i) => Math.hypot(b[0] - run[i][0], b[1] - run[i][1]));
		const total = lens.reduce((a, b) => a + b, 0);
		if (total < 0.01) continue;
		const n = Math.max(1, Math.ceil(total / max - 1e-6));
		if (!pts.length) pts.push(run[0]);
		// The points at distance total * k / n along the run.
		let seg = 0;
		let s0 = 0;
		for (let k = 1; k <= n; k++) {
			const d = (total * k) / n;
			while (seg < lens.length - 1 && s0 + lens[seg] < d) s0 += lens[seg++];
			const t = lens[seg] > 0 ? Math.min(1, (d - s0) / lens[seg]) : 0;
			const [a, b] = [run[seg], run[seg + 1]];
			pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
		}
	}
	const closed = s.closed && pts.length > 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 0.01;
	if (closed) pts.pop();
	const n = pts.length;
	if (n < 2) return none;
	const unit = (a: number[], b: number[]) => {
		const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
		return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
	};
	const out: PolePlace[] = [];
	for (let i = 0; i < n; i++) {
		const prev = i > 0 ? pts[i - 1] : closed ? pts[n - 1] : undefined;
		const next = i < n - 1 ? pts[i + 1] : closed ? pts[0] : undefined;
		const din = prev ? unit(prev, pts[i]) : undefined;
		const dout = next ? unit(pts[i], next) : undefined;
		let d = din && dout ? [din[0] + dout[0], din[1] + dout[1]] : (din ?? dout)!;
		// A turn back (180 degrees) has no mean direction: use the direction in.
		if (Math.hypot(d[0], d[1]) < 1e-6) d = din!;
		const l = Math.hypot(d[0], d[1]);
		const [dx, dy] = [d[0] / l, d[1] / l];
		// The right side of the line is (dy, -dx). The side offset is perpendicular to the mean direction, so that both spans keep
		// the same distance to the line at a turn.
		const k = din && dout ? 1 / Math.max(0.25, din[0] * dx + din[1] * dy) : 1;
		const [x, y] = [pts[i][0] + dy * ps.side * k, pts[i][1] - dx * ps.side * k];
		const end = !closed && (i === 0 || i === n - 1);
		let type = set.pole;
		if (end && ps.ends && set.end) type = set.end;
		else if (set.alt && ps.altEvery > 0 && i % ps.altEvery === 0) type = set.alt;
		let yaw = (Math.atan2(dx, dy) * 180) / Math.PI + (ps.flip ? 180 : 0) + (type.yaw ?? 0);
		yaw = ((yaw % 360) + 360) % 360;
		out.push({ x, y, yaw, type });
	}
	return { poles: out, closed };
}

// The part of a polyline from `a` meters after its start to `b` meters before its end. Empty when nothing stays.
export function trim(line: number[][], a: number, b: number): number[][] {
	const lens = line.slice(1).map((q, i) => Math.hypot(q[0] - line[i][0], q[1] - line[i][1]));
	const total = lens.reduce((x, y) => x + y, 0);
	const [from, to] = [Math.max(0, a), total - Math.max(0, b)];
	if (to - from < 0.01) return [];
	if (from <= 0 && to >= total) return line;
	const at = (d: number) => {
		let s0 = 0;
		for (let i = 0; i < lens.length; i++) {
			if (s0 + lens[i] >= d || i === lens.length - 1) {
				const t = lens[i] > 0 ? Math.max(0, Math.min(1, (d - s0) / lens[i])) : 0;
				return [line[i][0] + (line[i + 1][0] - line[i][0]) * t, line[i][1] + (line[i + 1][1] - line[i][1]) * t];
			}
			s0 += lens[i];
		}
		return line[0];
	};
	const out = [at(from)];
	let s0 = 0;
	for (let i = 1; i < line.length - 1; i++) {
		s0 += lens[i - 1];
		if (s0 > from + 0.01 && s0 < to - 0.01) out.push(line[i]);
	}
	out.push(at(to));
	return out;
}

// The world point (x, up, y) of a local point (x right, y up, z front) of transform t.
export function worldPoint(t: ArrayLike<number>, p: number[]): number[] {
	return [0, 1, 2].map((k) => t[9 + k] + t[k] * p[0] + t[3 + k] * p[1] + t[6 + k] * p[2]);
}

// The transform of a wire from the attach point a to the attach point b (world points: x east, up, y north).
// The wire end at +z (end1) is at b. The scale is the distance / `length`. The wire ends are `endY` above its origin.
export function wireTransform(a: number[], b: number[], length: number, endY: number): Float32Array {
	const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
	const len = Math.hypot(d[0], d[1], d[2]);
	const scale = Math.max(1e-3, len / length);
	const yaw = (Math.atan2(d[0], d[2]) * 180) / Math.PI;
	const pitch = (Math.asin(Math.max(-1, Math.min(1, d[1] / Math.max(1e-6, len)))) * 180) / Math.PI;
	const ax = axes(yaw, pitch, 0, scale);
	// The up axis (ax[3..5]) has the scale in it already.
	const pos = [0, 1, 2].map((k) => (a[k] + b[k]) / 2 - ax[3 + k] * endY);
	return Float32Array.from([...ax, ...pos]);
}

// The attach points (world) of a placed pole, for the span toward the pole at `to` (x, y local meters).
export function attachPoints(t: ArrayLike<number>, type: PoleType, to: number[]): number[][] {
	return type.slots.map((p) => {
		const w = worldPoint(t, p);
		const [dx, dy] = [to[0] - w[0], to[1] - w[2]];
		const l = Math.hypot(dx, dy) || 1;
		return [w[0] + (dx / l) * type.inset, w[1], w[2] + (dy / l) * type.inset];
	});
}

// The wires between the placed poles (transforms in the order of `poles`). Each slot of a pole connects to the same slot of the next.
// `closed`: a last span from the last pole to the first pole.
export function wirePlaces(set: PowerSet, poles: PolePlace[], t: Float32Array[], closed = false): { model: string; t: Float32Array }[] {
	const out: { model: string; t: Float32Array }[] = [];
	const m = poles.length;
	for (let i = 0; i < (closed ? m : m - 1); i++) {
		const j = (i + 1) % m;
		const [p, q] = [poles[i], poles[j]];
		const a = attachPoints(t[i], p.type, [q.x, q.y]);
		const b = attachPoints(t[j], q.type, [p.x, p.y]);
		const n = Math.min(a.length, b.length, set.wires.length);
		for (let k = 0; k < n; k++) out.push({ model: set.wires[k], t: wireTransform(a[k], b[k], set.length, set.endY) });
	}
	return out;
}

// The spans (2D pole to pole distance) of the poles, for the information in the panel.
export function spans(poles: PolePlace[], closed = false): number[] {
	const out = poles.slice(1).map((q, i) => Math.hypot(q.x - poles[i].x, q.y - poles[i].y));
	if (closed && poles.length > 2) out.push(Math.hypot(poles[0].x - poles[poles.length - 1].x, poles[0].y - poles[poles.length - 1].y));
	return out;
}
