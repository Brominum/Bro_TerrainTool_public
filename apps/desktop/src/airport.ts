// Runway and taxiway sizes of an airport (Config tab). The game config has no sizes: the tool keeps them in the project file
// (settings.airports, by airport key). They give the runway area and the taxiway bands in the 3D view, and the area to paint on the
// mask and the satellite image.
import type { Airport } from "./mapconfig";

export interface AirportDims {
	// Runway width and length (meters). The runway starts `before` meters before the touchdown point, in the landing direction.
	width: number;
	length: number;
	before: number;
	// Taxiway width (meters), for both taxi paths.
	taxi: number;
}

// The default length: to the first taxi off point along the landing direction (the end of the landing), at least 400 m.
export function defaultDims(a: Airport): AirportDims {
	const f = landing(a);
	const ahead = f && a.pos && a.taxiOff.length ? (a.taxiOff[0][0] - a.pos[0]) * f[0] + (a.taxiOff[0][1] - a.pos[1]) * f[1] : 0;
	return { width: 30, length: Math.round(Math.max(400, ahead + 100)), before: 0, taxi: 15 };
}

// The landing direction (unit x, y), or undefined.
export function landing(a: Airport): number[] | undefined {
	if (!a.dir) return undefined;
	const len = Math.hypot(a.dir[0], a.dir[2]);
	return len > 1e-9 ? [-a.dir[0] / len, -a.dir[2] / len] : undefined;
}

// The start and the end of the runway center line.
export function runwayLine(a: Airport, d: AirportDims): number[][] | undefined {
	const f = landing(a);
	if (!f || !a.pos) return undefined;
	const s = [a.pos[0] - f[0] * d.before, a.pos[1] - f[1] * d.before];
	return [s, [s[0] + f[0] * d.length, s[1] + f[1] * d.length]];
}

// The runway rectangle (4 corners).
export function runwayRing(a: Airport, d: AirportDims): number[][] | undefined {
	const l = runwayLine(a, d);
	if (!l) return undefined;
	const f = landing(a)!;
	const h = d.width / 2;
	const n = [-f[1] * h, f[0] * h];
	const [s, e] = l;
	return [
		[s[0] + n[0], s[1] + n[1]],
		[e[0] + n[0], e[1] + n[1]],
		[e[0] - n[0], e[1] - n[1]],
		[s[0] - n[0], s[1] - n[1]],
	];
}

// A band of the width along a path: one quad for each part, and a 16 corner disk at each inner point (the joints).
export function bandRings(points: number[][], width: number): number[][][] {
	const h = width / 2;
	const out: number[][][] = [];
	for (let i = 0; i + 1 < points.length; i++) {
		const [p, q] = [points[i], points[i + 1]];
		const L = Math.hypot(q[0] - p[0], q[1] - p[1]);
		if (L < 1e-6) continue;
		const n = [(-(q[1] - p[1]) / L) * h, ((q[0] - p[0]) / L) * h];
		out.push([
			[p[0] + n[0], p[1] + n[1]],
			[q[0] + n[0], q[1] + n[1]],
			[q[0] - n[0], q[1] - n[1]],
			[p[0] - n[0], p[1] - n[1]],
		]);
	}
	for (let i = 1; i + 1 < points.length; i++) out.push(Array.from({ length: 16 }, (_, k) => [points[i][0] + h * Math.cos((k / 16) * Math.PI * 2), points[i][1] + h * Math.sin((k / 16) * Math.PI * 2)]));
	return out;
}

// The two side lines of a band (for the outline in the 3D view): the points moved by half the width, with the mean normal at a joint.
export function bandSides(points: number[][], width: number): number[][][] {
	const h = width / 2;
	const left: number[][] = [];
	const right: number[][] = [];
	points.forEach((p, i) => {
		const a = points[Math.max(0, i - 1)];
		const b = points[Math.min(points.length - 1, i + 1)];
		const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
		const n = [(-(b[1] - a[1]) / L) * h, ((b[0] - a[0]) / L) * h];
		left.push([p[0] + n[0], p[1] + n[1]]);
		right.push([p[0] - n[0], p[1] - n[1]]);
	});
	return [left, right];
}

// All areas of an airport to paint: the runway, and the bands of both taxi paths.
export function airportRings(a: Airport, d: AirportDims, parts: { runway: boolean; taxi: boolean }): number[][][] {
	const out: number[][][] = [];
	const r = runwayRing(a, d);
	if (parts.runway && r) out.push(r);
	if (parts.taxi) for (const p of [a.taxiIn, a.taxiOff]) out.push(...bandRings(p, d.taxi));
	return out;
}
